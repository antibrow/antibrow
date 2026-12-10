import { describe, expect, it } from 'vitest'

import { isValidRouteEntry, matchesRoute, normalizeRouteEntries } from '../../src/engine/route-rules'

describe('route rules', () => {
  it('accepts Chromium bypass entries', () => {
    for (const e of ['example.com', '*.example.com', '10.0.0.0/8', '<local>', '192.168.1.5', '[::1]', 'example.com:8443', '2001:db8::/32']) {
      expect(isValidRouteEntry(e), e).toBe(true)
    }
  })

  it('rejects malformed entries', () => {
    for (const e of ['', 'a b.com', 'a.com;b.com', 'http://a.com', 'a.com/path', '*', '10.0.0.0/33']) {
      expect(isValidRouteEntry(e), e).toBe(false)
    }
  })

  it('normalizes and refuses invalid lists', () => {
    expect(normalizeRouteEntries([' A.com ', '', '*.b.com'])).toEqual(['a.com', '*.b.com'])
    expect(() => normalizeRouteEntries(['ok.com', 'bad host'])).toThrow('invalid route entry: bad host')
  })

  it('matches exact and wildcard hosts with Chromium semantics', () => {
    expect(matchesRoute('example.com', ['example.com'])).toBe(true)
    expect(matchesRoute('www.example.com', ['example.com'])).toBe(false)
    expect(matchesRoute('www.example.com', ['*.example.com'])).toBe(true)
    expect(matchesRoute('example.com', ['*.example.com'])).toBe(false)
  })

  it('ignores case and a trailing dot', () => {
    expect(matchesRoute('WWW.Example.COM.', ['*.example.com'])).toBe(true)
  })

  it('matches CIDR ranges for both families', () => {
    expect(matchesRoute('10.2.3.4', ['10.0.0.0/8'])).toBe(true)
    expect(matchesRoute('11.0.0.1', ['10.0.0.0/8'])).toBe(false)
    expect(matchesRoute('2001:db8::1', ['2001:db8::/32'])).toBe(true)
    expect(matchesRoute('[2001:db8::1]', ['2001:db8::/32'])).toBe(true)
  })

  it('treats <local> as dotless names and loopback', () => {
    expect(matchesRoute('localhost', ['<local>'])).toBe(true)
    expect(matchesRoute('intranet', ['<local>'])).toBe(true)
    expect(matchesRoute('a.com', ['<local>'])).toBe(false)
  })

  it('ignores a port on the rule', () => {
    expect(matchesRoute('example.com', ['example.com:8443'])).toBe(true)
  })
})
