import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

import { matchesRoute } from './route-rules'

interface Upstream {
  secure: boolean
  host: string
  port: number
  auth?: string
}

function parseUpstream(raw: string): Upstream {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('split proxy requires http or https proxies')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('split proxy requires http or https proxies')
  const secure = u.protocol === 'https:'
  const user = decodeURIComponent(u.username)
  const auth = user ? `Basic ${Buffer.from(`${user}:${decodeURIComponent(u.password)}`).toString('base64')}` : undefined
  return { secure, host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : secure ? 443 : 80, auth }
}

function connectHost(target: string): string {
  const v6 = /^\[([^\]]+)\]/.exec(target)
  return v6 ? v6[1] : target.replace(/:\d+$/, '')
}

function dial(up: Upstream): Duplex {
  return up.secure
    ? tls.connect({ host: up.host, port: up.port, servername: net.isIP(up.host) ? undefined : up.host })
    : net.connect(up.port, up.host)
}

/**
 * A local HTTP proxy that sends `hosts` through `split` and everything else
 * through `main`, injecting each upstream's own credentials: the kernel can
 * only hold one set, so it is pointed here without any. Failures answer 502
 * and never fall over to the other upstream.
 */
export function startSplitProxy(opts: { main: string; split: string; hosts: string[] }): Promise<{ port: number; close: () => void }> {
  let main: Upstream
  let split: Upstream
  try {
    main = parseUpstream(opts.main)
    split = parseUpstream(opts.split)
  } catch (e) {
    return Promise.reject(e)
  }
  const pick = (host: string) => (matchesRoute(host, opts.hosts) ? split : main)
  // Upgraded CONNECT sockets leave the server's own connection tracking.
  const tunnels = new Set<Duplex>()

  const server = http.createServer((req, res) => {
    let target: URL
    try {
      target = new URL(req.url ?? '')
    } catch {
      res.writeHead(400, { connection: 'close' }).end()
      return
    }
    const up = pick(target.hostname)
    const headers = { ...req.headers }
    delete headers['proxy-authorization']
    delete headers['proxy-connection']
    // One request per connection: a reused socket must not carry the next
    // request to the upstream chosen for this one.
    headers.connection = 'close'
    if (up.auth) headers['proxy-authorization'] = up.auth
    const out = (up.secure ? https : http).request({
      host: up.host, port: up.port, method: req.method, path: req.url, headers, agent: false,
    }, (upRes) => {
      // The kernel holds no credentials here, so a 407 would only open a login
      // prompt whose answer this forwarder strips anyway.
      if (upRes.statusCode === 407) {
        upRes.resume()
        res.writeHead(502, { connection: 'close' }).end()
        return
      }
      res.writeHead(upRes.statusCode ?? 502, { ...upRes.headers, connection: 'close' })
      upRes.pipe(res)
      // A body cut short must fail, not end cleanly and pass as complete.
      upRes.on('aborted', () => res.destroy())
      upRes.on('close', () => { if (!upRes.complete) res.destroy() })
    })
    out.on('error', () => {
      if (res.headersSent) res.destroy()
      else res.writeHead(502, { connection: 'close' }).end()
    })
    // A browser that gave up should stop the upstream download too.
    res.on('close', () => { if (!res.writableFinished) out.destroy() })
    req.pipe(out)
  })

  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    const target = req.url ?? ''
    const up = pick(connectHost(target))
    const upstream = dial(up)
    tunnels.add(client).add(upstream)
    client.once('close', () => tunnels.delete(client))
    upstream.once('close', () => tunnels.delete(upstream))
    const fail = () => {
      if (client.writable) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      upstream.destroy()
    }
    let buf = Buffer.alloc(0)
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) {
        if (buf.length > 16384) fail()
        return
      }
      upstream.off('data', onData)
      if (!/^HTTP\/1\.\d 200/.test(buf.subarray(0, end).toString('latin1'))) return fail()
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      const rest = buf.subarray(end + 4)
      if (rest.length) client.write(rest)
      if (head?.length) upstream.write(head)
      upstream.pipe(client)
      client.pipe(upstream)
    }
    upstream.on('data', onData)
    upstream.on('error', fail)
    upstream.on('close', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.on('close', () => upstream.destroy())
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`]
    if (up.auth) lines.push(`Proxy-Authorization: ${up.auth}`)
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => {
          if (!server.listening) return
          server.closeAllConnections()
          server.close()
          for (const s of tunnels) s.destroy()
        },
      })
    })
  })
}
