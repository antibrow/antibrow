import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { startSplitProxy } from '../../src/engine/split-proxy'

interface Seen { kind: 'connect' | 'request'; target: string; auth?: string }

/** A fake upstream proxy: records what reached it, answers CONNECT then echoes. */
function fakeUpstream(opts: { status?: number; httpStatus?: number; dropMidBody?: boolean } = {}): Promise<{ url: (auth?: string) => string; seen: Seen[]; close: () => void }> {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    seen.push({ kind: 'request', target: req.url ?? '', auth: req.headers['proxy-authorization'] })
    res.setHeader('x-upstream-target', req.url ?? '')
    if (opts.httpStatus === 407) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="x"' }).end('denied')
      return
    }
    if (opts.dropMidBody) {
      res.writeHead(200, { 'content-length': '100' })
      res.write('partial')
      setTimeout(() => res.socket?.destroy(), 20)
      return
    }
    res.end('ok')
  })
  server.on('connect', (req, socket) => {
    seen.push({ kind: 'connect', target: req.url ?? '', auth: req.headers['proxy-authorization'] })
    if (opts.status && opts.status !== 200) {
      socket.end(`HTTP/1.1 ${opts.status} Nope\r\n\r\n`)
      return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.on('data', (d) => socket.write(d))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as AddressInfo).port
    resolve({
      url: (auth) => `http://${auth ? `${auth}@` : ''}127.0.0.1:${port}`,
      seen,
      close: () => { server.closeAllConnections(); server.close() },
    })
  }))
}

function basic(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

/** CONNECT through the forwarder; resolves with the status line and an echo round trip. */
function connectVia(port: number, target: string): Promise<{ status: number; echo?: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
    let buf = ''
    let status = 0
    sock.on('data', (d) => {
      buf += d.toString()
      if (!status) {
        const m = /^HTTP\/1\.\d (\d{3})/.exec(buf)
        if (!m || !buf.includes('\r\n\r\n')) return
        status = Number(m[1])
        buf = buf.slice(buf.indexOf('\r\n\r\n') + 4)
        if (status !== 200) { sock.destroy(); resolve({ status }); return }
        sock.write('ping')
        return
      }
      if (buf.includes('ping')) { sock.destroy(); resolve({ status, echo: buf }) }
    })
    sock.on('error', reject)
    sock.on('close', () => { if (!status) resolve({ status: 0 }) })
  })
}

function getVia(port: number, url: string, agent: http.Agent): Promise<{ target: string; connection?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method: 'GET', agent, headers: { host: new URL(url).host } }, (res) => {
      res.resume()
      res.on('end', () => resolve({ target: String(res.headers['x-upstream-target']), connection: res.headers.connection }))
    })
    req.on('error', reject)
    req.end()
  })
}

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

async function setup(opts: { bStatus?: number; bAuth?: string; bHttpStatus?: number; bDrop?: boolean } = {}) {
  const a = await fakeUpstream()
  const b = await fakeUpstream({ status: opts.bStatus, httpStatus: opts.bHttpStatus, dropMidBody: opts.bDrop })
  cleanups.push(a.close, b.close)
  const fwd = await startSplitProxy({ main: a.url('ua:pa'), split: b.url(opts.bAuth ?? 'ub:pb'), hosts: ['*.split.test', '2001:db8::/32'] })
  cleanups.push(fwd.close)
  return { a, b, fwd }
}

describe('split proxy forwarder', () => {
  it('routes CONNECT by target host with each upstream credentials', async () => {
    const { a, b, fwd } = await setup()
    expect(await connectVia(fwd.port, 'a.split.test:443')).toMatchObject({ status: 200 })
    expect(await connectVia(fwd.port, 'other.test:443')).toMatchObject({ status: 200 })
    expect(b.seen).toEqual([{ kind: 'connect', target: 'a.split.test:443', auth: basic('ub', 'pb') }])
    expect(a.seen).toEqual([{ kind: 'connect', target: 'other.test:443', auth: basic('ua', 'pa') }])
  })

  it('tunnels bytes both ways after CONNECT', async () => {
    const { fwd } = await setup()
    const r = await connectVia(fwd.port, 'other.test:443')
    expect(r.echo).toContain('ping')
  })

  it('serves one plain http request per connection', async () => {
    const { a, b, fwd } = await setup()
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    cleanups.push(() => agent.destroy())
    const r1 = await getVia(fwd.port, 'http://a.split.test/x', agent)
    const r2 = await getVia(fwd.port, 'http://other.test/y', agent)
    expect(r1.target).toBe('http://a.split.test/x')
    expect(r2.target).toBe('http://other.test/y')
    expect(r1.connection).toBe('close')
    expect(b.seen.map((s) => s.target)).toEqual(['http://a.split.test/x'])
    expect(a.seen.map((s) => s.target)).toEqual(['http://other.test/y'])
    expect(b.seen[0].auth).toBe(basic('ub', 'pb'))
  })

  it('decodes upstream credentials exactly once', async () => {
    const { b, fwd } = await setup({ bAuth: 'u%40x:p%3A%25w' })
    await connectVia(fwd.port, 'a.split.test:443')
    expect(b.seen[0].auth).toBe(basic('u@x', 'p:%w'))
  })

  it('answers 502 when the chosen upstream refuses, never trying the other', async () => {
    const { a, fwd } = await setup({ bStatus: 407 })
    expect((await connectVia(fwd.port, 'a.split.test:443')).status).toBe(502)
    expect(a.seen).toEqual([])
  })

  it('answers 502 when the chosen upstream is down', async () => {
    const { a, b, fwd } = await setup()
    b.close()
    await new Promise((r) => setTimeout(r, 20))
    expect((await connectVia(fwd.port, 'a.split.test:443')).status).toBe(502)
    expect(a.seen).toEqual([])
  })

  it('turns an upstream 407 on plain http into 502, so the browser never prompts', async () => {
    const { fwd } = await setup({ bHttpStatus: 407 })
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: fwd.port, path: 'http://a.split.test/x', headers: { host: 'a.split.test' } }, (res) => {
        res.resume()
        expect(res.headers['proxy-authenticate']).toBeUndefined()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end()
    })
    expect(status).toBe(502)
  })

  it('fails the browser request when the upstream drops mid-body instead of hanging', async () => {
    const { fwd } = await setup({ bDrop: true })
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('hang'), 2000)
      const req = http.request({ host: '127.0.0.1', port: fwd.port, path: 'http://a.split.test/x', headers: { host: 'a.split.test' } }, (res) => {
        res.on('data', () => {})
        res.on('end', () => { clearTimeout(timer); resolve('complete') })
        res.on('error', () => { clearTimeout(timer); resolve('error') })
        res.on('aborted', () => { clearTimeout(timer); resolve('error') })
      })
      req.on('error', () => { clearTimeout(timer); resolve('error') })
      req.end()
    })
    expect(outcome).toBe('error')
  })

  it('routes an IPv6 CONNECT target by CIDR', async () => {
    const { b, fwd } = await setup()
    await connectVia(fwd.port, '[2001:db8::1]:443')
    expect(b.seen[0].target).toBe('[2001:db8::1]:443')
  })

  it('refuses non-http upstreams', async () => {
    await expect(startSplitProxy({ main: 'socks5://h:1', split: 'http://h:2', hosts: ['a.com'] })).rejects.toThrow('split proxy requires http or https proxies')
    await expect(startSplitProxy({ main: 'http://h:1', split: 'relay://k:t@h', hosts: ['a.com'] })).rejects.toThrow('split proxy requires http or https proxies')
  })

  it('stops listening on close', async () => {
    const { fwd } = await setup()
    fwd.close()
    await new Promise((r) => setTimeout(r, 20))
    await expect(new Promise((resolve, reject) => {
      const s = net.connect(fwd.port, '127.0.0.1', () => { s.destroy(); resolve(null) })
      s.on('error', reject)
    })).rejects.toThrow(/ECONNREFUSED/)
  })
})
