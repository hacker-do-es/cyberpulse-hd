import { describe, expect, it } from 'vitest';
import { bannerVersion, dnsIssues, hostIssues, hostsFromCt, normalizeDomain, type HostState } from '../services/external/surface';

const NOW = new Date('2026-12-05T12:00:00Z');
const GOOD_HEADERS = {
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
};

function host(over: Partial<HostState> = {}): HostState {
  return {
    ips: ['203.0.113.10'],
    cname: null,
    tls: { ok: true, authorized: true, validTo: '2027-03-01T00:00:00.000Z', issuer: "Let's Encrypt" },
    https: { ok: true, status: 200, headers: GOOD_HEADERS },
    http: { ok: true, status: 301, location: 'https://x/', headers: {} },
    ...over,
  };
}

const kinds = (h: string, s: HostState) => hostIssues(h, s, NOW).map((i) => i.kind);

describe('external surface: domains and discovery', () => {
  it('normalizes what people type as a domain', () => {
    expect(normalizeDomain(' https://WWW.Hacker-Do.es/path?x ')).toBe('www.hacker-do.es');
    expect(normalizeDomain('*.example.com')).toBe('example.com');
    expect(normalizeDomain('example.com.')).toBe('example.com');
    expect([normalizeDomain('localhost'), normalizeDomain('10.0.0.1'), normalizeDomain('a_b.com'), normalizeDomain('x.123'), normalizeDomain(7)]).toEqual([null, null, null, null, null]);
  });

  it('keeps the domain, www and CT names under it, without wildcards or strangers', () => {
    const names = ['*.hacker-do.es', 'api.hacker-do.es\nmail.hacker-do.es', 'API.hacker-do.es.', 'evil-hacker-do.es', 'x.other.com', 'bad name.hacker-do.es', 'a@hacker-do.es'];
    expect(hostsFromCt('hacker-do.es', names)).toEqual(['hacker-do.es', 'api.hacker-do.es', 'mail.hacker-do.es', 'www.hacker-do.es']);
  });
});

describe('external surface: what a host shows', () => {
  it('finds nothing wrong on a well configured host', () => {
    expect(kinds('www.example.com', host())).toEqual([]);
  });

  it('flags certificates expired, about to expire or untrusted', () => {
    expect(kinds('a.example.com', host({ tls: { ok: true, authorized: false, validTo: '2026-11-30T00:00:00.000Z' } }))).toContain('tls-expired');
    expect(kinds('a.example.com', host({ tls: { ok: true, authorized: true, validTo: '2026-12-20T00:00:00.000Z' } }))).toEqual(['tls-expiring']);
    expect(kinds('a.example.com', host({ tls: { ok: true, authorized: false, authError: 'ERR_TLS_CERT_ALTNAME_INVALID', validTo: '2027-06-01T00:00:00.000Z' } }))).toEqual(['tls-invalid']);
  });

  it('flags plain HTTP, missing redirects, HSTS and headers', () => {
    expect(kinds('a.example.com', host({ tls: { ok: false, error: 'ECONNREFUSED' }, https: null, http: { ok: true, status: 200, headers: {} } }))).toEqual(['no-https']);
    expect(kinds('a.example.com', host({ http: { ok: true, status: 200, headers: {} } }))).toEqual(['no-redirect']);
    const bare = kinds('a.example.com', host({ https: { ok: true, status: 200, headers: { server: 'nginx' } } }));
    expect(bare).toEqual(['no-hsts', 'headers']);
    const detail = hostIssues('a.example.com', host({ https: { ok: true, status: 200, headers: { 'strict-transport-security': 'max-age=1', 'x-frame-options': 'DENY' } } }), NOW)[0].detail;
    expect(detail).toBe('missing Content-Security-Policy, X-Content-Type-Options');
    /* A redirect or an error page is not judged on page headers. */
    expect(kinds('a.example.com', host({ https: { ok: true, status: 302, location: '/login', headers: { 'strict-transport-security': 'x' } } }))).toEqual([]);
  });

  it('flags version banners and exposed non-production hosts', () => {
    expect(bannerVersion('nginx/1.18.0 (Ubuntu)')).toEqual({ product: 'nginx', version: '1.18.0' });
    expect(bannerVersion('cloudflare')).toBeNull();
    expect(kinds('a.example.com', host({ https: { ok: true, status: 200, headers: { ...GOOD_HEADERS, server: 'Apache/2.4.41 (Ubuntu)' } } }))).toEqual(['banner']);
    expect(kinds('academia-dev.example.com', host())).toEqual(['nonprod']);
    expect(kinds('staging.example.com', host())).toEqual(['nonprod']);
    expect(kinds('dev2.api.example.com', host())).toEqual(['nonprod']);
    expect(kinds('devices.example.com', host())).toEqual([]);
    expect(kinds('latest.example.com', host())).toEqual([]);
    expect(kinds('example.test', host())).toEqual([]);
    expect(kinds('www.dev.example.com', host())).toEqual(['nonprod']);
    /* Behind a login: not "exposed". */
    expect(kinds('test.example.com', host({ https: { ok: true, status: 401, headers: GOOD_HEADERS } }))).toEqual([]);
  });

  it('flags a dangling CNAME and never looks further at private hosts', () => {
    expect(kinds('old.example.com', { ips: [], cname: 'gone.herokuapp.com', takeover: { service: 'Heroku', target: 'gone.herokuapp.com' } })).toEqual(['takeover']);
    expect(kinds('intra.example.com', { ips: ['10.0.0.5'], cname: null, private: true })).toEqual([]);
  });
});

describe('external surface: mail and CA records', () => {
  it('judges SPF, DMARC and CAA', () => {
    const k = (p: Parameters<typeof dnsIssues>[1]) => dnsIssues('example.com', p).map((i) => `${i.kind}:${i.severity}`);
    expect(k({ spf: 'v=spf1 include:_spf.google.com ~all', dmarc: 'v=DMARC1; p=reject', caa: true })).toEqual([]);
    expect(k({ spf: null, dmarc: null, caa: false })).toEqual(['spf-missing:medium', 'dmarc-missing:medium', 'caa-missing:low']);
    expect(k({ spf: 'v=spf1 +all', dmarc: 'v=DMARC1; p=none; rua=mailto:x@example.com', caa: true })).toEqual(['spf-permissive:high', 'dmarc-none:low']);
    expect(k({ spf: 'v=spf1 a mx ?all', dmarc: 'v=DMARC1; p=quarantine', caa: true })).toEqual(['spf-permissive:medium']);
    expect(k({ spf: 'v=spf1 redirect=_spf.example.net', dmarc: 'v=DMARC1; p=reject', caa: true })).toEqual([]);
    /* Failed lookups conclude nothing. */
    expect(k({ spf: null, dmarc: null, caa: null, error: true })).toEqual([]);
  });
});
