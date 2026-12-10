import { BlockList, isIP } from 'node:net'

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?'
const HOST_RE = new RegExp(`^(\\*\\.)?${LABEL}(\\.${LABEL})*(:\\d{1,5})?$`, 'i')

function parseCidr(entry: string): { ip: string; prefix: number; family: 'ipv4' | 'ipv6' } | null {
  const m = /^\[?([^\]/]+)\]?\/(\d{1,3})$/.exec(entry)
  if (!m) return null
  const family = isIP(m[1])
  const prefix = Number(m[2])
  if (!family || prefix > (family === 4 ? 32 : 128)) return null
  return { ip: m[1], prefix, family: family === 4 ? 'ipv4' : 'ipv6' }
}

function stripPort(entry: string): string {
  const v6 = /^\[([^\]]+)\](:\d{1,5})?$/.exec(entry)
  if (v6) return v6[1]
  return entry.replace(/:\d{1,5}$/, '')
}

/** One entry of a routing list, in Chromium's proxy bypass syntax. */
export function isValidRouteEntry(entry: string): boolean {
  if (!entry || /[\s;]/.test(entry)) return false
  if (entry === '<local>') return true
  if (entry.includes('/')) return parseCidr(entry) !== null
  if (isIP(stripPort(entry))) return true
  return HOST_RE.test(entry)
}

/** Trimmed, lowercased, empty lines dropped; throws on the first invalid entry. */
export function normalizeRouteEntries(entries: string[]): string[] {
  const out: string[] = []
  for (const raw of entries) {
    const e = raw.trim().toLowerCase()
    if (!e) continue
    if (!isValidRouteEntry(e)) throw new Error(`invalid route entry: ${raw.trim()}`)
    out.push(e)
  }
  return out
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/** Whether `host` falls under any entry. A port on a rule is ignored. */
export function matchesRoute(host: string, entries: string[]): boolean {
  const h = normalizeHost(host)
  const family = isIP(h)
  for (const raw of entries) {
    const e = raw.toLowerCase()
    if (e === '<local>') {
      if (!h.includes('.') && !family) return true
      if (h === '127.0.0.1' || h === '::1') return true
      continue
    }
    const cidr = parseCidr(e)
    if (cidr) {
      if (!family || (family === 4) !== (cidr.family === 'ipv4')) continue
      const list = new BlockList()
      list.addSubnet(cidr.ip, cidr.prefix, cidr.family)
      if (list.check(h, cidr.family)) return true
      continue
    }
    const rule = normalizeHost(stripPort(e))
    if (rule.startsWith('*.')) {
      if (h.endsWith(rule.slice(1))) return true
    } else if (h === rule) {
      return true
    }
  }
  return false
}

const isHttpProxy = (url?: string) => !!url && /^https?:\/\//i.test(url)

/**
 * Throws on a routing setup that cannot be honored. Split hosts with no usable
 * main proxy are refused rather than dropped: dropping them would send hosts
 * the user routed through another proxy out on this machine's own IP.
 */
export function assertProxyRouting(opts: { proxyUrl?: string; proxyBypass?: string[]; splitProxy?: { url: string; hosts: string[] } }): void {
  const bypass = normalizeRouteEntries(opts.proxyBypass ?? [])
  const splitHosts = normalizeRouteEntries(opts.splitProxy?.hosts ?? [])
  if (!splitHosts.length) return
  if (bypass.length) throw new Error('proxyBypass and splitProxy are mutually exclusive')
  if (!isHttpProxy(opts.proxyUrl) || !isHttpProxy(opts.splitProxy?.url)) {
    throw new Error('split proxy requires http or https proxies')
  }
  if (process.env.ANTIBROW_PROXY_AUTH === 'extension') {
    throw new Error('splitProxy is not supported with ANTIBROW_PROXY_AUTH=extension')
  }
}
