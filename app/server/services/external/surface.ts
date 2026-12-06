/* External attack surface: what anyone on the internet sees of a company's
   domains, checked once a day without scanning anything.

   - Discovery: host names from certificate transparency (crt.sh, expired
     certificates included: forgotten hosts are the point) under each
     verified domain, the hostnames of the company's assets under it, plus
     the domain itself and www, resolved by DNS.
   - Per live host, what a browser visit sees: one TLS handshake and one GET
     on 443, one GET on 80. No port scan, no paths beyond "/", no payloads.
   - Per domain: SPF, DMARC and CAA records.

   Only domains the company proved it controls are checked (a TXT record
   "cyberpulse-verify=<token>"), so the tool cannot be pointed at someone
   else's domain. Only public addresses are ever contacted: a CT name that
   resolves to 10.x is listed but never touched.

   What is seen is stored per host (ext_hosts.state); the findings are
   derived from it when findings are refreshed (externalFindings), so a
   certificate that expires between two checks still raises its finding. */

import { tenantHas } from '../plan';
import crypto from 'crypto';
import dnsp from 'dns/promises';
import http from 'http';
import https from 'https';
import tls from 'tls';
import type { ExtDomainRow, ExtHostRow } from '../../db/schema';
import { assetRepository } from '../../repositories/assetRepository';
import { externalRepository } from '../../repositories/externalRepository';
import { toSqlUtc } from '../schedule';
import { eolOfTechnology } from '../vuln/eol';
import { isPublicAddress } from '../webhooks/address';

export const VERIFY_PREFIX = 'cyberpulse-verify=';
export const MAX_DOMAINS = 10;
export const MAX_HOSTS = 150;
const EXPIRING_DAYS = 21;
const DAY = 86_400_000;
const TIMEOUT_MS = 10_000;
const CONCURRENCY = 5;
const USER_AGENT = 'CyberPulse-EASM/1.0 (passive check; +https://cyberpulse.hacker-do.es)';

/* ------------------------------------------------------------------ */
/*  Network (swappable in tests)                                       */
/* ------------------------------------------------------------------ */

export interface Resolved {
  ips: string[];
  cname: string | null;
  /* The name does not exist (NXDOMAIN) or has no address. */
  missing: boolean;
}

export interface TlsSeen {
  ok: boolean;
  error?: string;
  authorized?: boolean;
  authError?: string | null;
  validTo?: string | null;
  issuer?: string | null;
  subject?: string | null;
  protocol?: string | null;
}

export interface HttpSeen {
  ok: boolean;
  error?: string;
  status?: number;
  location?: string | null;
  headers?: Record<string, string>;
}

export interface SurfaceNet {
  ctNames(domain: string): Promise<string[]>;
  txt(name: string): Promise<string[] | null>;
  caa(name: string): Promise<boolean | null>;
  resolve(host: string): Promise<Resolved>;
  tls(host: string, ip: string): Promise<TlsSeen>;
  get(scheme: 'http' | 'https', host: string, ip: string): Promise<HttpSeen>;
}

const NO_NAME = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

async function lookupList<T>(fn: () => Promise<T[]>): Promise<T[] | null> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (NO_NAME.has(code)) return [];
    return null;
  }
}

function pinnedLookup(ip: string) {
  const family = ip.includes(':') ? 6 : 4;
  return (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
    if (opts?.all) cb(null, [{ address: ip, family }]);
    else cb(null, ip, family);
  };
}

const realNet: SurfaceNet = {
  async ctNames(domain) {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://crt.sh/?q=${encodeURIComponent(`%.${domain}`)}&output=json`, {
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(60_000),
        });
        if (!res.ok) throw new Error(`crt.sh HTTP ${res.status}`);
        const json = await res.json() as Array<{ name_value?: string; common_name?: string }>;
        if (!Array.isArray(json)) throw new Error('crt.sh: unexpected answer');
        return json.flatMap((r) => `${r.name_value ?? ''}\n${r.common_name ?? ''}`.split('\n'));
      } catch (err) {
        last = err;
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  },

  async txt(name) {
    const r = await lookupList(() => dnsp.resolveTxt(name));
    return r === null ? null : r.map((chunks) => chunks.join(''));
  },

  async caa(name) {
    const r = await lookupList(() => dnsp.resolveCaa(name));
    return r === null ? null : r.length > 0;
  },

  async resolve(host) {
    const cn = await lookupList(() => dnsp.resolveCname(host));
    const v4 = await lookupList(() => dnsp.resolve4(host));
    const v6 = await lookupList(() => dnsp.resolve6(host));
    const ips = [...(v4 ?? []), ...(v6 ?? [])];
    return { ips, cname: cn?.[0]?.toLowerCase().replace(/\.$/, '') ?? null, missing: ips.length === 0 && v4 !== null && v6 !== null };
  },

  tls(host, ip) {
    return new Promise((resolve) => {
      const sock = tls.connect({ host: ip, port: 443, servername: host, rejectUnauthorized: false, timeout: TIMEOUT_MS }, () => {
        const cert = sock.getPeerCertificate();
        const name = (o: unknown) => {
          const v = (o as Record<string, unknown> | undefined)?.CN ?? (o as Record<string, unknown> | undefined)?.O;
          return Array.isArray(v) ? String(v[0]) : v ? String(v) : null;
        };
        resolve({
          ok: true,
          authorized: sock.authorized,
          authError: sock.authorizationError ? String(sock.authorizationError) : null,
          validTo: cert?.valid_to ? new Date(cert.valid_to).toISOString() : null,
          issuer: name(cert?.issuer),
          subject: name(cert?.subject),
          protocol: sock.getProtocol(),
        });
        sock.end();
      });
      sock.on('timeout', () => { sock.destroy(); resolve({ ok: false, error: 'timeout' }); });
      sock.on('error', (err: NodeJS.ErrnoException) => resolve({ ok: false, error: err.code || err.message }));
    });
  },

  get(scheme, host, ip) {
    return new Promise((resolve) => {
      const mod = scheme === 'https' ? https : http;
      const req = mod.request({
        host, path: '/', method: 'GET', port: scheme === 'https' ? 443 : 80,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,*/*' },
        lookup: pinnedLookup(ip) as never,
        timeout: TIMEOUT_MS,
        rejectUnauthorized: false,
      }, (res) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
        resolve({ ok: true, status: res.statusCode ?? 0, location: res.headers.location ?? null, headers });
        res.destroy();
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
      req.on('error', (err: NodeJS.ErrnoException) => resolve({ ok: false, error: err.code || err.message }));
      req.end();
    });
  },
};

let net: SurfaceNet = realNet;

/* Tests swap the network (any part of it). */
export function setSurfaceNet(n: Partial<SurfaceNet> | null): void {
  net = n ? { ...realNet, ...n } : realNet;
}

/* ------------------------------------------------------------------ */
/*  Domains                                                            */
/* ------------------------------------------------------------------ */

/* "https://www.Example.com/x" → "www.example.com"; null when not a name. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (s.startsWith('*.')) s = s.slice(2);
  if (!s || s.length > 253 || /^[\d.]+$/.test(s) || s.includes(':')) return null;
  const labels = s.split('.');
  if (labels.length < 2) return null;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  if (!/[a-z]/.test(labels[labels.length - 1])) return null;
  return s;
}

export function newToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

export type VerifyResult = 'verified' | 'missing' | 'dns-error';

/* The TXT record, on the domain or on _cyberpulse.<domain>. */
export async function checkOwnership(d: Pick<ExtDomainRow, 'domain' | 'token'>): Promise<VerifyResult> {
  const want = `${VERIFY_PREFIX}${d.token}`;
  let failed = false;
  for (const name of [d.domain, `_cyberpulse.${d.domain}`]) {
    const records = await net.txt(name);
    if (records === null) failed = true;
    else if (records.some((r) => r.trim() === want)) return 'verified';
  }
  return failed ? 'dns-error' : 'missing';
}

/* The asset the domain's findings hang from; created on verification. */
function ensureAsset(d: ExtDomainRow): number {
  if (d.assetId && assetRepository.findInTenant(d.assetId, d.tenantId)) return d.assetId;
  const existing = assetRepository.findByName(d.tenantId, d.domain);
  const asset = existing ?? assetRepository.create(d.tenantId, {
    name: d.domain, type: 'dns', criticality: 'high', environment: 'production', hostname: d.domain, ip: null,
    brand: null, model: null, owner: null,
    notes: 'External attack surface: findings of the daily check of this domain and its hosts.',
  });
  externalRepository.updateDomain(d.id, { assetId: asset.id });
  return asset.id;
}

export async function verifyDomain(d: ExtDomainRow, now = new Date()): Promise<{ result: VerifyResult; domain: ExtDomainRow }> {
  const result = await checkOwnership(d);
  if (result === 'verified' && !d.verifiedAt) {
    externalRepository.updateDomain(d.id, { verifiedAt: toSqlUtc(now), lastError: null });
    ensureAsset({ ...d, verifiedAt: toSqlUtc(now) });
  }
  return { result, domain: externalRepository.byId(d.id)! };
}

/* ------------------------------------------------------------------ */
/*  Checks                                                             */
/* ------------------------------------------------------------------ */

/* Services whose dangling CNAME someone else can claim. */
const TAKEOVER_SERVICES: Array<[RegExp, string]> = [
  [/\.herokuapp\.com$|\.herokudns\.com$/, 'Heroku'],
  [/\.github\.io$/, 'GitHub Pages'],
  [/\.azurewebsites\.net$|\.cloudapp\.net$|\.cloudapp\.azure\.com$|\.trafficmanager\.net$|\.blob\.core\.windows\.net$|\.azureedge\.net$/, 'Azure'],
  [/\.s3[.-][a-z0-9.-]*amazonaws\.com$|\.s3\.amazonaws\.com$|\.elasticbeanstalk\.com$/, 'AWS'],
  [/\.cloudfront\.net$/, 'CloudFront'],
  [/\.netlify\.app$|\.netlify\.com$/, 'Netlify'],
  [/\.vercel\.app$|\.now\.sh$/, 'Vercel'],
  [/\.pantheonsite\.io$/, 'Pantheon'],
  [/\.myshopify\.com$/, 'Shopify'],
  [/\.ghost\.io$/, 'Ghost'],
  [/\.wpengine\.com$/, 'WP Engine'],
  [/\.zendesk\.com$/, 'Zendesk'],
  [/\.surge\.sh$/, 'Surge'],
  [/\.fly\.dev$/, 'Fly.io'],
  [/\.web\.app$|\.firebaseapp\.com$/, 'Firebase'],
];

export interface HostState {
  ips: string[];
  cname: string | null;
  /* Resolves to a private/reserved address: listed, never contacted. */
  private?: boolean;
  takeover?: { service: string; target: string } | null;
  tls?: TlsSeen | null;
  https?: HttpSeen | null;
  http?: HttpSeen | null;
}

export async function checkHost(host: string): Promise<{ live: boolean; state: HostState }> {
  const r = await net.resolve(host);
  const state: HostState = { ips: r.ips, cname: r.cname };
  if (r.cname) {
    const svc = TAKEOVER_SERVICES.find(([re]) => re.test(r.cname!));
    if (svc) {
      const target = await net.resolve(r.cname);
      if (target.missing) state.takeover = { service: svc[1], target: r.cname };
    }
  }
  if (!r.ips.length) return { live: false, state };
  if (!r.ips.every(isPublicAddress)) {
    state.private = true;
    return { live: false, state };
  }
  const ip = r.ips.find((a) => !a.includes(':')) ?? r.ips[0];
  state.tls = await net.tls(host, ip);
  state.https = state.tls.ok ? await net.get('https', host, ip) : null;
  state.http = await net.get('http', host, ip);
  const live = !!(state.tls.ok || state.http.ok);
  return { live, state };
}

export interface DnsPosture {
  spf: string | null;
  dmarc: string | null;
  caa: boolean | null;
  /* The lookups failed (not "no record"): nothing is concluded. */
  error?: boolean;
}

export async function dnsPosture(domain: string): Promise<DnsPosture> {
  const txt = await net.txt(domain);
  const dm = await net.txt(`_dmarc.${domain}`);
  const caa = await net.caa(domain);
  return {
    spf: txt?.find((t) => /^v=spf1(\s|$)/i.test(t.trim())) ?? null,
    dmarc: dm?.find((t) => /^v=dmarc1/i.test(t.trim())) ?? null,
    caa,
    ...(txt === null || dm === null ? { error: true } : {}),
  };
}

/* Names under the domain from CT, plus apex and www; wildcards dropped. */
export function hostsFromCt(domain: string, names: string[]): string[] {
  const out = new Set<string>([domain, `www.${domain}`]);
  for (const raw of names.flatMap((x) => x.split('\n'))) {
    const n = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!n || n.includes('*') || n.includes(' ') || n.includes('@')) continue;
    if (n === domain || n.endsWith(`.${domain}`)) {
      if (normalizeDomain(n) === n) out.add(n);
    }
  }
  return Array.from(out).sort((a, b) => a.split('.').length - b.split('.').length || a.localeCompare(b)).slice(0, MAX_HOSTS);
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const running = new Set<number>();

export function isChecking(domainId: number): boolean {
  return running.has(domainId);
}

/* Full check of one verified domain: re-verify, discover, check hosts. */
export async function checkDomain(domainId: number, now = new Date()): Promise<{ status: 'done' | 'skipped' | 'unverified'; hosts: number; live: number; error?: string }> {
  const d = externalRepository.byId(domainId);
  if (!d || !d.verifiedAt) return { status: 'skipped', hosts: 0, live: 0 };
  if (running.has(domainId)) return { status: 'skipped', hosts: 0, live: 0 };
  running.add(domainId);
  try {
    const stamp = toSqlUtc(now);
    /* The record must still be there: removing it withdraws the consent.
       A DNS failure is not a removal. */
    const own = await checkOwnership(d);
    if (own === 'missing') {
      externalRepository.updateDomain(d.id, { verifiedAt: null, lastCheckAt: stamp, lastError: 'The verification TXT record is gone: checks stopped until it is back.' });
      return { status: 'unverified', hosts: 0, live: 0 };
    }
    ensureAsset(d);
    let ctError: string | null = null;
    let names: string[] = [];
    try {
      names = await net.ctNames(d.domain);
    } catch (err) {
      ctError = `Certificate transparency (crt.sh) unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    /* Wildcard certificates (Cloudflare's "*.example.com") hide the names
       from CT: the hostnames already on the company's assets fill in. */
    const known = assetRepository.listByTenant(d.tenantId).filter((a) => !a.retiredAt).flatMap((a) => (a.hostname ?? '').split(/[\s,;]+/));
    externalRepository.upsertHosts(d.tenantId, d.id, hostsFromCt(d.domain, [...names, ...known]), stamp);
    const hosts = externalRepository.hosts(d.id).slice(0, MAX_HOSTS);
    let live = 0;
    await pool(hosts, CONCURRENCY, async (h) => {
      try {
        const r = await checkHost(h.host);
        if (r.live) live++;
        externalRepository.saveHost(h.id, r.live, r.state, stamp);
      } catch (err) {
        console.warn(`[EXT] ${h.host}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    const posture = await dnsPosture(d.domain);
    externalRepository.updateDomain(d.id, { lastCheckAt: stamp, lastError: ctError, dns: JSON.stringify(posture) });
    return { status: 'done', hosts: hosts.length, live, ...(ctError ? { error: ctError } : {}) };
  } finally {
    running.delete(domainId);
  }
}

/* Daily: every verified domain of every active company. Returns the
   companies checked, for the findings refresh. */
export async function runExternalJob(now = new Date()): Promise<number[]> {
  const tenants = new Set<number>();
  for (const { id, tenantId } of externalRepository.verifiedIds()) {
    if (!tenantHas(tenantId, 'external')) continue;
    try {
      const r = await checkDomain(id, now);
      console.log(`[EXT] domain ${id}: ${r.status}, ${r.live}/${r.hosts} hosts live${r.error ? ` (${r.error})` : ''}`);
      tenants.add(tenantId);
    } catch (err) {
      console.error(`[EXT] domain ${id} failed:`, err);
    }
  }
  return Array.from(tenants);
}

/* ------------------------------------------------------------------ */
/*  Findings                                                           */
/* ------------------------------------------------------------------ */

export type IssueKind =
  | 'takeover' | 'tls-expired' | 'tls-expiring' | 'tls-invalid' | 'no-https' | 'no-redirect' | 'no-hsts'
  | 'headers' | 'banner' | 'nonprod' | 'spf-missing' | 'spf-permissive' | 'dmarc-missing' | 'dmarc-none' | 'caa-missing';

export interface Issue {
  kind: IssueKind;
  host: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  detail: string;
}

const NONPROD_RE = /^(?:[a-z0-9-]*[.-])?(dev|devel|develop|development|test|testing|staging|stage|stg|qa|uat|preprod|pre|demo|sandbox|beta)(?:\d*)(?:[.-]|$)/;
const VERSION_RE = /([A-Za-z][\w.-]*?)\/(\d+(?:\.\d+)+)/;

const header = (s: HttpSeen | null | undefined, name: string) => s?.headers?.[name] ?? null;

/* "nginx/1.18.0 (Ubuntu)" → { nginx, 1.18.0 } */
export function bannerVersion(value: string | null): { product: string; version: string } | null {
  const m = value ? VERSION_RE.exec(value) : null;
  return m ? { product: m[1], version: m[2] } : null;
}

export function hostIssues(host: string, s: HostState, now = new Date()): Issue[] {
  const out: Issue[] = [];
  const add = (kind: IssueKind, severity: Issue['severity'], detail: string) => out.push({ kind, host, severity, detail });
  if (s.takeover) add('takeover', 'critical', `CNAME ${s.takeover.target} (${s.takeover.service}) does not exist`);
  if (s.private || !s.ips.length) return out;

  const t = s.tls;
  if (t?.ok && t.validTo) {
    const left = (new Date(t.validTo).getTime() - now.getTime()) / DAY;
    if (left < 0) add('tls-expired', 'high', `expired ${t.validTo.slice(0, 10)}`);
    else if (left < EXPIRING_DAYS) add('tls-expiring', 'medium', `expires ${t.validTo.slice(0, 10)}`);
    if (left >= 0 && t.authorized === false) add('tls-invalid', 'high', t.authError ?? 'untrusted certificate');
  }
  const httpsUp = !!(t?.ok && s.https?.ok);
  const httpUp = !!s.http?.ok;
  const httpServes = httpUp && (s.http!.status ?? 0) < 300;
  const redirects = httpUp && /^https:\/\//i.test(s.http!.location ?? '') && (s.http!.status ?? 0) >= 300 && (s.http!.status ?? 0) < 400;
  if (!httpsUp && httpServes) add('no-https', 'medium', 'served over plain HTTP only');
  if (httpsUp && httpServes && !redirects) add('no-redirect', 'low', `http:// answers ${s.http!.status} without redirecting to https://`);

  if (httpsUp) {
    const status = s.https!.status ?? 0;
    if (!header(s.https, 'strict-transport-security')) add('no-hsts', 'low', 'no Strict-Transport-Security');
    /* Security headers matter on pages, not on redirects or errors. */
    if (status >= 200 && status < 300) {
      const missing: string[] = [];
      const csp = header(s.https, 'content-security-policy');
      if (!csp) missing.push('Content-Security-Policy');
      if (!header(s.https, 'x-frame-options') && !/frame-ancestors/i.test(csp ?? '')) missing.push('X-Frame-Options');
      if (!/nosniff/i.test(header(s.https, 'x-content-type-options') ?? '')) missing.push('X-Content-Type-Options');
      if (missing.length) add('headers', 'low', `missing ${missing.join(', ')}`);
    }
  }
  const page = httpsUp ? s.https : s.http;
  for (const h of ['server', 'x-powered-by']) {
    const v = header(page, h);
    if (bannerVersion(v)) {
      add('banner', 'low', `${h === 'server' ? 'Server' : 'X-Powered-By'}: ${v}`);
      break;
    }
  }
  const status = (httpsUp ? s.https?.status : s.http?.status) ?? 0;
  /* Only the labels under the registered domain: "extco.test" is not a test host. */
  if (NONPROD_RE.test(host.split('.').slice(0, -2).join('.')) && (httpsUp || httpUp) && status > 0 && status < 400) {
    add('nonprod', 'medium', `answers ${status} from the internet`);
  }
  return out;
}

export function dnsIssues(domain: string, p: DnsPosture | null): Issue[] {
  if (!p || p.error) return [];
  const out: Issue[] = [];
  const add = (kind: IssueKind, severity: Issue['severity'], detail: string) => out.push({ kind, host: domain, severity, detail });
  if (!p.spf) add('spf-missing', 'medium', 'no SPF record: anyone can send mail as this domain');
  else if (/[+]all\b/i.test(p.spf)) add('spf-permissive', 'high', p.spf);
  else if (/\?all\b/i.test(p.spf) || !/[-~]all\b|redirect=/i.test(p.spf)) add('spf-permissive', 'medium', p.spf);
  if (!p.dmarc) add('dmarc-missing', 'medium', 'no DMARC record');
  else if (/\bp\s*=\s*none\b/i.test(p.dmarc)) add('dmarc-none', 'low', p.dmarc);
  if (p.caa === false) add('caa-missing', 'low', 'no CAA record: any certificate authority may issue');
  return out;
}

export const ISSUE_URL: Record<IssueKind, string> = {
  takeover: 'https://github.com/EdOverflow/can-i-take-over-xyz',
  'tls-expired': 'https://developer.mozilla.org/en-US/docs/Web/Security/Transport_Layer_Security',
  'tls-expiring': 'https://letsencrypt.org/docs/expiration-emails/',
  'tls-invalid': 'https://developer.mozilla.org/en-US/docs/Web/Security/Transport_Layer_Security',
  'no-https': 'https://developer.mozilla.org/en-US/docs/Web/Security/Transport_Layer_Security',
  'no-redirect': 'https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Strict_Transport_Security_Cheat_Sheet.html',
  'no-hsts': 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Strict-Transport-Security',
  headers: 'https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html',
  banner: 'https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html#server',
  nonprod: 'https://owasp.org/www-project-web-security-testing-guide/latest/4-Web_Application_Security_Testing/02-Configuration_and_Deployment_Management_Testing/',
  'spf-missing': 'https://www.cloudflare.com/learning/dns/dns-records/dns-spf-record/',
  'spf-permissive': 'https://www.cloudflare.com/learning/dns/dns-records/dns-spf-record/',
  'dmarc-missing': 'https://www.cloudflare.com/learning/dns/dns-records/dns-dmarc-record/',
  'dmarc-none': 'https://www.cloudflare.com/learning/dns/dns-records/dns-dmarc-record/',
  'caa-missing': 'https://letsencrypt.org/docs/caa/',
};

const parse = <T>(json: string | null): T | null => {
  try {
    return json ? JSON.parse(json) as T : null;
  } catch {
    return null;
  }
};

export function hostState(h: Pick<ExtHostRow, 'state'>): HostState | null {
  return parse<HostState>(h.state);
}

export function domainPosture(d: Pick<ExtDomainRow, 'dns'>): DnsPosture | null {
  return parse<DnsPosture>(d.dns);
}

export interface ExternalHit {
  assetId: number;
  vulnId: string;
  technology: string;
  version: string | null;
  severity: string;
  fixedIn: string | null;
  url: string;
}

/* What the last checks of the company's verified domains found:
   "EXT-TLS-EXPIRED@shop.example.com", and the end of life of software a
   banner gives away ("EOL-nginx-1.18", on the domain's asset). */
export function externalFindings(tenantId: number, now = new Date()): ExternalHit[] {
  const out: ExternalHit[] = [];
  for (const d of externalRepository.domains(tenantId)) {
    if (!d.verifiedAt || !d.assetId) continue;
    for (const i of dnsIssues(d.domain, domainPosture(d))) {
      out.push({ assetId: d.assetId, vulnId: `EXT-${i.kind.toUpperCase()}@${i.host}`, technology: i.host, version: i.detail.slice(0, 200), severity: i.severity, fixedIn: null, url: ISSUE_URL[i.kind] });
    }
    for (const h of externalRepository.hosts(d.id)) {
      const s = hostState(h);
      if (!s) continue;
      for (const i of hostIssues(h.host, s, now)) {
        out.push({ assetId: d.assetId, vulnId: `EXT-${i.kind.toUpperCase()}@${i.host}`, technology: i.host, version: i.detail.slice(0, 200), severity: i.severity, fixedIn: null, url: ISSUE_URL[i.kind] });
        if (i.kind === 'banner') {
          const b = bannerVersion(i.detail.replace(/^[^:]+:\s*/, ''));
          const eol = b ? eolOfTechnology(b.product, b.version, now) : null;
          if (eol) out.push({ assetId: d.assetId, vulnId: eol.vulnId, technology: `${eol.technology} (${h.host})`, version: b!.version, severity: 'high', fixedIn: eol.fixedIn, url: eol.url });
        }
      }
    }
  }
  return out;
}
