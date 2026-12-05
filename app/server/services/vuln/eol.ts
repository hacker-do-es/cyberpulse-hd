/* End of life: software its maker no longer patches (Node.js 20, Debian 10,
   PHP 8.1…) is a finding of its own, whatever CVEs are known today, because
   the next one will not be fixed. Release cycles come from endoflife.date
   (free, no key), refreshed daily and cached in eol_products.

   What is checked, to avoid false alarms:
   - the operating system of each asset and container (os-release);
   - software detected or entered without a distro package (the app
     catalog: Node.js, PostgreSQL, nginx…), by its version;
   - a few frameworks among repository dependencies (Angular, Django…).
   Distro packages are NOT checked one by one: Debian, Ubuntu and Alpine
   backport fixes into versions upstream abandoned (Debian 12's OpenSSL 3.0),
   so their lifetime is the OS's.

   A finding: vulnId "EOL-<product>-<cycle>", severity high, no CVSS, the
   upgrade target in fixedIn (the latest version of the oldest cycle still
   supported). Best effort: a fetch failure keeps the cached data. */

import { inArray } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { eolProducts } from '../../db/schema';
import { assetRepository } from '../../repositories/assetRepository';
import { toSqlUtc } from '../schedule';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let doFetch: Fetch = (url, init) => fetch(url, init);

/* Tests swap the network. */
export function setEolTransport(f: Fetch | null): void {
  doFetch = f ?? ((url, init) => fetch(url, init));
}

export const EOL_API = 'https://endoflife.date/api';
const TIMEOUT_MS = 30_000;

/* Catalog / hand-entered technology name (lower case) → product. */
const TECH_PRODUCTS: Record<string, string> = {
  'node.js': 'nodejs', nodejs: 'nodejs', node: 'nodejs',
  php: 'php', python: 'python', ruby: 'ruby', go: 'go', golang: 'go', '.net': 'dotnet', dotnet: 'dotnet',
  postgresql: 'postgresql', postgres: 'postgresql', mysql: 'mysql', mariadb: 'mariadb', redis: 'redis', mongodb: 'mongodb',
  elasticsearch: 'elasticsearch',
  nginx: 'nginx', 'apache http server': 'apache-http-server', apache: 'apache-http-server', tomcat: 'tomcat', haproxy: 'haproxy',
  traefik: 'traefik', squid: 'squid', samba: 'samba', postfix: 'postfix',
  'docker engine': 'docker-engine', containerd: 'containerd', kubernetes: 'kubernetes',
  gitlab: 'gitlab', grafana: 'grafana', jenkins: 'jenkins', wordpress: 'wordpress', moodle: 'moodle', redmine: 'redmine',
  openssl: 'openssl',
};

/* Repository dependency "ecosystem|name" → product (frameworks only). */
const LIBRARY_PRODUCTS: Record<string, string> = {
  'npm|@angular/core': 'angular', 'npm|vue': 'vue', 'npm|react': 'react', 'npm|next': 'nextjs', 'npm|express': 'express',
  'PyPI|django': 'django', 'PyPI|Django': 'django',
  'Packagist|laravel/framework': 'laravel', 'Packagist|symfony/http-kernel': 'symfony',
  'Maven|org.springframework.boot:spring-boot': 'spring-boot',
  'RubyGems|rails': 'rails',
};

/* os-release PRETTY_NAME → product. */
const OS_PRODUCTS: Array<[RegExp, string]> = [
  [/^debian/i, 'debian'], [/^ubuntu/i, 'ubuntu'], [/^alpine/i, 'alpine-linux'],
  [/^red hat enterprise linux/i, 'rhel'], [/^rocky linux/i, 'rocky-linux'], [/^almalinux/i, 'almalinux'],
  [/^centos/i, 'centos'], [/^fedora/i, 'fedora'], [/^opensuse leap/i, 'opensuse'],
];

const LABEL: Record<string, string> = {
  nodejs: 'Node.js', php: 'PHP', python: 'Python', ruby: 'Ruby', go: 'Go', dotnet: '.NET', postgresql: 'PostgreSQL',
  mysql: 'MySQL', mariadb: 'MariaDB', redis: 'Redis', mongodb: 'MongoDB', elasticsearch: 'Elasticsearch', nginx: 'nginx',
  'apache-http-server': 'Apache HTTP Server', tomcat: 'Tomcat', haproxy: 'HAProxy', traefik: 'Traefik', squid: 'Squid',
  samba: 'Samba', postfix: 'Postfix', 'docker-engine': 'Docker Engine', containerd: 'containerd', kubernetes: 'Kubernetes',
  gitlab: 'GitLab', grafana: 'Grafana', jenkins: 'Jenkins', wordpress: 'WordPress', moodle: 'Moodle', redmine: 'Redmine',
  openssl: 'OpenSSL', angular: 'Angular', vue: 'Vue', react: 'React', nextjs: 'Next.js', express: 'Express', django: 'Django',
  laravel: 'Laravel', symfony: 'Symfony', 'spring-boot': 'Spring Boot', rails: 'Ruby on Rails', debian: 'Debian',
  ubuntu: 'Ubuntu', 'alpine-linux': 'Alpine Linux', rhel: 'Red Hat Enterprise Linux', 'rocky-linux': 'Rocky Linux',
  almalinux: 'AlmaLinux', centos: 'CentOS', fedora: 'Fedora', opensuse: 'openSUSE Leap',
};

export const EOL_PRODUCTS = Array.from(new Set([...Object.values(TECH_PRODUCTS), ...Object.values(LIBRARY_PRODUCTS), ...OS_PRODUCTS.map(([, p]) => p)])).sort();

export interface Cycle {
  cycle: string;
  /* true / false, or the date support ends (YYYY-MM-DD). */
  eol: boolean | string;
  latest: string | null;
}

export function parseCycles(json: unknown): Cycle[] {
  if (!Array.isArray(json)) throw new Error('endoflife.date: expected a list of cycles');
  const out: Cycle[] = [];
  for (const item of json) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const cycle = String(r.cycle ?? '').trim();
    const eol = r.eol;
    if (!cycle) continue;
    if (typeof eol !== 'boolean' && !(typeof eol === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(eol))) continue;
    const latest = r.latest;
    out.push({ cycle, eol, latest: typeof latest === 'string' && latest ? latest : null });
  }
  if (!out.length) throw new Error('endoflife.date: no usable cycles');
  return out;
}

export function isEol(c: Cycle, today: string): boolean {
  return c.eol === true || (typeof c.eol === 'string' && c.eol <= today);
}

/* The release cycle a version belongs to: the longest of "1.2.3", "1.2",
   "1" that the product has ("20.20.2" → "20"; "8.4.7" → "8.4"). */
export function cycleOf(version: string | null, cycles: Cycle[]): Cycle | null {
  const m = version?.match(/\d+(?:\.\d+)*/);
  if (!m) return null;
  const parts = m[0].split('.');
  const byName = new Map(cycles.map((c) => [c.cycle, c]));
  for (let n = Math.min(parts.length, 3); n >= 1; n--) {
    const hit = byName.get(parts.slice(0, n).join('.'));
    if (hit) return hit;
  }
  return null;
}

/* Upgrade target: the oldest cycle still supported (smallest jump). */
export function upgradeTarget(cycles: Cycle[], today: string): Cycle | null {
  const alive = cycles.filter((c) => !isEol(c, today));
  return alive.length ? alive[alive.length - 1] : null;
}

/* ------------------------------------------------------------------ */
/*  Cache                                                              */
/* ------------------------------------------------------------------ */

export function cachedCycles(products: string[]): Map<string, Cycle[]> {
  if (!products.length) return new Map();
  const rows = getDb().select().from(eolProducts).where(inArray(eolProducts.product, products)).all();
  const out = new Map<string, Cycle[]>();
  for (const r of rows) {
    try {
      out.set(r.product, parseCycles(JSON.parse(r.data)));
    } catch {
      /* A bad row is refetched by the next job. */
    }
  }
  return out;
}

/* Downloads every product's cycles (one request each). Returns how many
   were refreshed; failures keep the previous data. */
export async function runEolJob(now = new Date()): Promise<{ updated: number; failed: string[] }> {
  const failed: string[] = [];
  let updated = 0;
  for (const product of EOL_PRODUCTS) {
    try {
      const res = await doFetch(`${EOL_API}/${product}.json`, {
        headers: { Accept: 'application/json', 'User-Agent': 'CyberPulse/1.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const cycles = parseCycles(await res.json());
      const data = JSON.stringify(cycles);
      const fetchedAt = toSqlUtc(now);
      getDb().insert(eolProducts).values({ product, data, fetchedAt })
        .onConflictDoUpdate({ target: eolProducts.product, set: { data, fetchedAt } }).run();
      updated++;
    } catch (err) {
      failed.push(`${product}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed.length) console.warn(`[EOL] ${failed.length} product(s) not refreshed: ${failed.slice(0, 5).join('; ')}`);
  console.log(`[EOL] ${updated}/${EOL_PRODUCTS.length} products refreshed`);
  return { updated, failed };
}

/* ------------------------------------------------------------------ */
/*  Matching                                                           */
/* ------------------------------------------------------------------ */

export interface EolHit {
  assetId: number;
  vulnId: string;
  product: string;
  technology: string;
  version: string;
  cycle: string;
  eolDate: string | null;
  fixedIn: string | null;
  url: string;
}

interface Candidate {
  assetId: number;
  product: string;
  version: string;
  /* For OS: the cycle comes from VERSION_ID ("12", "24.04", "3.18.4"). */
}

function candidates(tenantId: number): Candidate[] {
  const out: Candidate[] = [];
  for (const a of assetRepository.listByTenant(tenantId)) {
    if (!a.osName || !a.osVersion) continue;
    const hit = OS_PRODUCTS.find(([re]) => re.test(a.osName!));
    if (hit) out.push({ assetId: a.id, product: hit[1], version: a.osVersion });
  }
  for (const s of assetRepository.software(tenantId)) {
    if (!s.version) continue;
    if (s.package) {
      const [eco, name] = s.package.split('|');
      const product = LIBRARY_PRODUCTS[`${eco}|${name}`];
      if (product) out.push({ assetId: s.assetId, product, version: s.version });
      /* Distro packages: covered by the OS (see the header). */
      continue;
    }
    const product = TECH_PRODUCTS[s.technology.trim().toLowerCase()];
    if (product) out.push({ assetId: s.assetId, product, version: s.version });
  }
  return out;
}

/* One technology seen from outside (a "Server: nginx/1.18.0" banner): its
   end of life, when known and past. */
export function eolOfTechnology(technology: string, version: string, now = new Date()): Omit<EolHit, 'assetId'> | null {
  const product = TECH_PRODUCTS[technology.trim().toLowerCase()];
  if (!product) return null;
  const all = cachedCycles([product]).get(product);
  if (!all) return null;
  const today = now.toISOString().slice(0, 10);
  const cyc = cycleOf(version, all);
  if (!cyc || !isEol(cyc, today)) return null;
  const target = upgradeTarget(all, today);
  return {
    vulnId: `EOL-${product}-${cyc.cycle}`,
    product,
    technology: LABEL[product] ?? product,
    version,
    cycle: cyc.cycle,
    eolDate: typeof cyc.eol === 'string' ? cyc.eol : null,
    fixedIn: target ? target.latest ?? target.cycle : null,
    url: `https://endoflife.date/${product}`,
  };
}

/* The company's software past its end of life, from the cached cycles. */
export function eolFindings(tenantId: number, now = new Date()): EolHit[] {
  const today = now.toISOString().slice(0, 10);
  const list = candidates(tenantId);
  const cycles = cachedCycles(Array.from(new Set(list.map((c) => c.product))));
  const out = new Map<string, EolHit>();
  for (const c of list) {
    const all = cycles.get(c.product);
    if (!all) continue;
    const cyc = cycleOf(c.version, all);
    if (!cyc || !isEol(cyc, today)) continue;
    const vulnId = `EOL-${c.product}-${cyc.cycle}`;
    const key = `${c.assetId}|${vulnId}`;
    if (out.has(key)) continue;
    const target = upgradeTarget(all, today);
    out.set(key, {
      assetId: c.assetId,
      vulnId,
      product: c.product,
      technology: LABEL[c.product] ?? c.product,
      version: c.version,
      cycle: cyc.cycle,
      eolDate: typeof cyc.eol === 'string' ? cyc.eol : null,
      fixedIn: target ? (target.latest && !OS_PRODUCTS.some(([, p]) => p === c.product) ? target.latest : target.cycle) : null,
      url: `https://endoflife.date/${c.product}`,
    });
  }
  return Array.from(out.values());
}
