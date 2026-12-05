/* Software bill of materials in CycloneDX 1.5 JSON, from what the
   inventory agents, the GitHub integration and people recorded on each
   asset. One asset: its software as the BOM's components. The whole
   company: one component per asset with its software nested inside.

   Package URLs (purl) are built where the source says what the package
   is: distro packages from the agents ("Debian:13|openssl") and
   repository dependencies ("npm|express|4.17.1"). Hand-entered software
   gets a CPE when the stack row has one ("vendor:product"). */

import crypto from 'crypto';
import type { AssetRow } from '../../db/schema';
import type { InstalledSoftware } from '../../repositories/assetRepository';

export const SBOM_MEDIA_TYPE = 'application/vnd.cyclonedx+json';

type ComponentType = 'application' | 'library' | 'container' | 'device' | 'operating-system' | 'platform';

interface Component {
  type: ComponentType;
  'bom-ref': string;
  name: string;
  version?: string;
  group?: string;
  purl?: string;
  cpe?: string;
  supplier?: { name: string };
  properties?: Array<{ name: string; value: string }>;
  components?: Component[];
}

/* purl type and namespace for the agents' distro ecosystems. */
function distro(eco: string): { type: string; ns: string; distro: string } | null {
  const [name, release] = eco.split(':');
  const rel = (release ?? '').replace(/^v/, '');
  if (name === 'Debian') return { type: 'deb', ns: 'debian', distro: `debian-${rel}` };
  if (name === 'Ubuntu') return { type: 'deb', ns: 'ubuntu', distro: `ubuntu-${rel}` };
  if (name === 'Alpine') return { type: 'apk', ns: 'alpine', distro: `alpine-${rel}` };
  return null;
}

const LANG_PURL: Record<string, string> = {
  npm: 'npm', PyPI: 'pypi', Go: 'golang', Packagist: 'composer', 'crates.io': 'cargo',
  RubyGems: 'gem', Maven: 'maven', NuGet: 'nuget', 'GitHub Actions': 'github',
};

const enc = (s: string) => encodeURIComponent(s).replace(/%2F/g, '/');

/* pkg:type/namespace/name@version?qualifiers, or null when unknown. */
export function purlOf(pkg: string | null, version: string | null): string | null {
  if (!pkg) return null;
  const parts = pkg.split('|');
  if (parts.length < 2 || !parts[1]) return null;
  const v = version ? `@${enc(version)}` : '';
  const d = distro(parts[0]);
  if (d) return `pkg:${d.type}/${d.ns}/${enc(parts[1])}${v}?distro=${enc(d.distro)}`;
  const type = LANG_PURL[parts[0]];
  if (!type) return null;
  const ver = version || parts[2] || null;
  const vv = ver ? `@${enc(ver)}` : '';
  const name = parts[1];
  /* Namespaced ecosystems: Maven group:artifact, npm @scope/name,
     Packagist vendor/name, Go module path, GitHub owner/repo. */
  if (type === 'maven' && name.includes(':')) {
    const [g, a] = name.split(':');
    return `pkg:maven/${enc(g)}/${enc(a)}${vv}`;
  }
  if (type === 'npm' && name.startsWith('@') && name.includes('/')) {
    const [scope, n] = name.split('/');
    return `pkg:npm/${encodeURIComponent(scope)}/${encodeURIComponent(n)}${vv}`;
  }
  if (type === 'pypi') return `pkg:pypi/${enc(name.toLowerCase().replace(/[-_.]+/g, '-'))}${vv}`;
  return `pkg:${type}/${enc(name)}${vv}`;
}

/* "vendor:product" → CPE 2.3 for the installed version. */
export function cpeOf(cpe: string | null, version: string | null): string | null {
  if (!cpe || !/^[^:\s]+:[^:\s]+$/.test(cpe)) return null;
  const [vendor, product] = cpe.toLowerCase().split(':');
  const v = version && /^[\w.+-]+$/.test(version) ? version : '*';
  return `cpe:2.3:a:${vendor}:${product}:${v}:*:*:*:*:*:*:*`;
}

function assetType(a: Pick<AssetRow, 'type'>): ComponentType {
  if (a.type === 'container') return 'container';
  if (a.type === 'repository' || a.type === 'application' || a.type === 'saas') return 'application';
  return 'device';
}

function softwareComponent(s: InstalledSoftware, assetRef: string): Component {
  const purl = purlOf(s.package, s.version);
  const cpe = purl ? null : cpeOf(s.cpe, s.version);
  /* Distro packages and repository dependencies are libraries; what a
     person or the app catalog names (Node.js, PostgreSQL) is an app. */
  const type: ComponentType = s.package ? 'library' : 'application';
  const parts = s.package?.split('|') ?? [];
  const name = s.source === 'github' && parts[1] ? parts[1] : s.technology;
  const c: Component = {
    type,
    'bom-ref': `${assetRef}:${crypto.createHash('sha1').update(`${s.technology}|${s.package ?? ''}|${s.version ?? ''}`).digest('hex').slice(0, 12)}`,
    name,
    ...(s.version ? { version: s.version } : {}),
    ...(purl ? { purl } : {}),
    ...(cpe ? { cpe } : {}),
    ...(s.vendor ? { supplier: { name: s.vendor } } : {}),
    properties: [{ name: 'cyberpulse:source', value: s.source }],
  };
  if (name !== s.technology) c.properties!.push({ name: 'cyberpulse:technology', value: s.technology });
  return c;
}

function assetComponents(asset: AssetRow, software: InstalledSoftware[]): { ref: string; os: Component | null; items: Component[] } {
  const ref = `asset-${asset.id}`;
  const os: Component | null = asset.osName
    ? { type: 'operating-system', 'bom-ref': `${ref}:os`, name: asset.osName, ...(asset.osVersion ? { version: asset.osVersion } : {}) }
    : null;
  /* The same package can be linked twice (two stack rows): keep one. */
  const seen = new Set<string>();
  const items: Component[] = [];
  for (const s of software) {
    const c = softwareComponent(s, ref);
    if (seen.has(c['bom-ref'])) continue;
    seen.add(c['bom-ref']);
    items.push(c);
  }
  return { ref, os, items };
}

function assetProps(a: AssetRow): Array<{ name: string; value: string }> {
  const p: Array<{ name: string; value: string }> = [
    { name: 'cyberpulse:asset:type', value: a.type },
    { name: 'cyberpulse:asset:criticality', value: a.criticality },
  ];
  if (a.environment) p.push({ name: 'cyberpulse:asset:environment', value: a.environment });
  if (a.hostname) p.push({ name: 'cyberpulse:asset:hostname', value: a.hostname });
  if (a.lastReportAt) p.push({ name: 'cyberpulse:agent:last-report', value: a.lastReportAt });
  return p;
}

function envelope(subject: Component, components: Component[], now: Date, appVersion: string) {
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.5.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      tools: { components: [{ type: 'application', name: 'CyberPulse', version: appVersion, publisher: 'Hacker-Do' }] },
      component: subject,
    },
    components,
  };
}

/* One asset: the asset is the subject, its OS and software the components. */
export function assetSbom(asset: AssetRow, software: InstalledSoftware[], appVersion: string, now = new Date()) {
  const { ref, os, items } = assetComponents(asset, software);
  const subject: Component = { type: assetType(asset), 'bom-ref': ref, name: asset.name, properties: assetProps(asset) };
  return envelope(subject, os ? [os, ...items] : items, now, appVersion);
}

/* The whole company: one component per asset, its software nested. */
export function companySbom(company: string, list: AssetRow[], software: InstalledSoftware[], appVersion: string, now = new Date()) {
  const byAsset = new Map<number, InstalledSoftware[]>();
  for (const s of software) {
    const l = byAsset.get(s.assetId);
    if (l) l.push(s);
    else byAsset.set(s.assetId, [s]);
  }
  const components: Component[] = list.map((a) => {
    const { ref, os, items } = assetComponents(a, byAsset.get(a.id) ?? []);
    const nested = os ? [os, ...items] : items;
    return { type: assetType(a), 'bom-ref': ref, name: a.name, properties: assetProps(a), ...(nested.length ? { components: nested } : {}) };
  });
  const subject: Component = { type: 'platform', 'bom-ref': 'company', name: company };
  return envelope(subject, components, now, appVersion);
}

export function sbomFilename(name: string, suffix = 'sbom'): string {
  const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'asset';
  return `${slug}.${suffix}.cdx.json`;
}
