import { afterEach, describe, expect, it } from 'vitest'

import { assertProxyRouting, proxyLaunchArgs } from '../../src/engine/launcher'

const closers: (() => void)[] = []
afterEach(() => { while (closers.length) closers.pop()!() })

async function argsFor(opts: Parameters<typeof proxyLaunchArgs>[0]) {
  const r = await proxyLaunchArgs(opts)
  if (r.close) closers.push(r.close)
  return r
}

describe('proxy routing launch args', () => {
  it('passes the proxy and a bypass list', async () => {
    const r = await argsFor({ proxyUrl: 'http://u:p@h:1', proxyBypass: ['a.com', ' *.B.com '] })
    expect(r.args).toEqual(['--proxy-server=http://u:p@h:1', '--proxy-bypass-list=a.com;*.b.com'])
    expect(r.close).toBeUndefined()
  })

  it('refuses split hosts with no main proxy instead of sending them direct', async () => {
    await expect(proxyLaunchArgs({ splitProxy: { url: 'http://h2:2', hosts: ['a.com'] } })).rejects.toThrow('split proxy requires http or https proxies')
  })

  it('drops the bypass list when there is no proxy', async () => {
    const r = await argsFor({ proxyBypass: ['a.com'] })
    expect(r.args).toEqual([])
  })

  it('points the kernel at a local forwarder without credentials in split mode', async () => {
    const r = await argsFor({ proxyUrl: 'http://u:p@h:1', splitProxy: { url: 'https://u2:p2@h2:2', hosts: ['a.com'] } })
    expect(r.args).toHaveLength(1)
    expect(r.args[0]).toMatch(/^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/)
    expect(r.args.join(' ')).not.toContain('p2')
    expect(r.close).toBeTypeOf('function')
  })

  it.each([
    ['socks5 main', { proxyUrl: 'socks5://u:p@h:1', splitProxy: { url: 'http://h2:2', hosts: ['a.com'] } }],
    ['relay main', { proxyUrl: 'relay://k:t@proxy.example', splitProxy: { url: 'http://h2:2', hosts: ['a.com'] } }],
    ['no main', { splitProxy: { url: 'http://h2:2', hosts: ['a.com'] } }],
    ['socks5 split', { proxyUrl: 'http://h:1', splitProxy: { url: 'socks5://h2:2', hosts: ['a.com'] } }],
  ])('refuses split mode with %s', (_name, opts) => {
    expect(() => assertProxyRouting(opts)).toThrow('split proxy requires http or https proxies')
  })

  it('refuses both modes at once', () => {
    expect(() => assertProxyRouting({ proxyUrl: 'http://h:1', proxyBypass: ['a.com'], splitProxy: { url: 'http://h2:2', hosts: ['b.com'] } }))
      .toThrow('proxyBypass and splitProxy are mutually exclusive')
  })

  it('refuses an invalid entry', () => {
    expect(() => assertProxyRouting({ proxyUrl: 'http://h:1', proxyBypass: ['bad host'] })).toThrow('invalid route entry')
    expect(() => assertProxyRouting({ proxyUrl: 'http://h:1', splitProxy: { url: 'http://h2:2', hosts: ['a;b'] } })).toThrow('invalid route entry')
  })

  it('refuses split mode on the legacy extension auth path', () => {
    process.env.ANTIBROW_PROXY_AUTH = 'extension'
    try {
      expect(() => assertProxyRouting({ proxyUrl: 'http://h:1', splitProxy: { url: 'http://h2:2', hosts: ['a.com'] } }))
        .toThrow('ANTIBROW_PROXY_AUTH=extension')
    } finally {
      delete process.env.ANTIBROW_PROXY_AUTH
    }
  })

  it('treats an empty split host list as no split', async () => {
    const r = await argsFor({ proxyUrl: 'http://u:p@h:1', splitProxy: { url: 'socks5://h2:2', hosts: [] } })
    expect(r.args).toEqual(['--proxy-server=http://u:p@h:1'])
  })
})
