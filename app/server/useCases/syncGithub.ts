import { tenantHas } from '../services/plan';
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import { assets, githubAlerts, stackItemAssets, techStack, type AssetRow, type GithubConnectionRow } from '../db/schema';
import { decryptSecret } from '../lib/crypto';
import { githubRepository } from '../repositories/githubRepository';
import { GithubClient, GithubError, type GithubAuth } from '../services/github/client';
import { analyzeRepository, isRelevantPath, type Ecosystem, type RepoFindings } from '../services/github/manifests';
import { CATALOG } from '../services/inventory/catalog';
import { mapImageRef } from '../services/inventory/report';
import { runOsvJob } from '../services/vuln/osv';
import { refreshFindingsSoon } from '../services/vuln/findings';

/* Reads every repository a GitHub connection can see and keeps one asset
   per repository (type 'repository') up to date: its direct dependencies,
   base images and runtimes become technologies linked with their exact
   version (checked against OSV), and its open Dependabot alerts are
   stored. Read-only on GitHub's side. */

export const MAX_REPOS = 200;
const MAX_FILES_PER_REPO = 150;
const MAX_FILE_BYTES = 1_000_000;
const MAX_DEPS_PER_REPO = 400;
const MAX_ALERTS_PER_REPO = 500;
const MISSING_SYNCS_TO_REMOVE = 2;

export const ECOSYSTEM_LABEL: Record<Ecosystem, string> = {
  npm: 'npm',
  PyPI: 'PyPI',
  Go: 'Go',
  Packagist: 'Composer',
  'crates.io': 'Cargo',
  RubyGems: 'RubyGems',
  Maven: 'Maven',
  NuGet: 'NuGet',
  'GitHub Actions': 'GitHub Actions',
};

/* Stack category of a repository dependency ("Library (npm)"). */
export function libraryCategory(e: Ecosystem): string {
  return `Library (${ECOSYSTEM_LABEL[e]})`;
}

export function isLibraryCategory(category: string | null | undefined): boolean {
  return !!category && /^Library \(/.test(category);
}

export function authOf(row: Pick<GithubConnectionRow, 'kind' | 'secret' | 'appId' | 'installationId'>): GithubAuth {
  const secret = decryptSecret(row.secret);
  return row.kind === 'app'
    ? { kind: 'app', appId: row.appId ?? '', privateKey: secret, installationId: row.installationId ?? '' }
    : { kind: 'pat', token: secret };
}

export interface GithubRepo {
  id: number;
  full_name: string;
  name: string;
  html_url: string;
  default_branch: string;
  fork: boolean;
  archived: boolean;
  disabled?: boolean;
  private: boolean;
  language: string | null;
  owner: { login: string };
}

/* ------------------------------------------------------------------ */
/*  Reading GitHub                                                     */
/* ------------------------------------------------------------------ */

const AFFILIATION = 'affiliation=owner,collaborator,organization_member';

export async function listRepositories(client: GithubClient, conn: Pick<GithubConnectionRow, 'kind' | 'owner' | 'includeForks' | 'includeArchived'>): Promise<GithubRepo[]> {
  const owner = conn.owner?.trim() || null;
  let repos: GithubRepo[];
  if (conn.kind === 'app') {
    repos = await client.paginate<GithubRepo>('/installation/repositories', 'repositories');
  } else if (owner) {
    try {
      repos = await client.paginate<GithubRepo>(`/orgs/${encodeURIComponent(owner)}/repos?type=all`);
    } catch (err) {
      if (!(err instanceof GithubError) || err.status !== 404) throw err;
      /* A user, not an organization: the token's own view includes private repos. */
      repos = await client.paginate<GithubRepo>(`/user/repos?${AFFILIATION}`);
    }
  } else {
    repos = await client.paginate<GithubRepo>(`/user/repos?${AFFILIATION}`);
  }
  return repos
    .filter((r) => !owner || r.owner?.login?.toLowerCase() === owner.toLowerCase())
    .filter((r) => (conn.includeForks || !r.fork) && (conn.includeArchived || !r.archived) && !r.disabled)
    .slice(0, MAX_REPOS);
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

export async function readRepositoryFiles(client: GithubClient, repo: GithubRepo): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let tree: any;
  try {
    tree = await client.json(`/repos/${repo.full_name}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`);
  } catch (err) {
    /* 409: empty repository; 404: no default branch yet. */
    if (err instanceof GithubError && (err.status === 409 || err.status === 404)) return files;
    throw err;
  }
  const entries = (Array.isArray(tree?.tree) ? tree.tree : [])
    .filter((e: any) => e?.type === 'blob' && typeof e.path === 'string' && typeof e.sha === 'string'
      && (e.size ?? 0) <= MAX_FILE_BYTES && isRelevantPath(e.path))
    .slice(0, MAX_FILES_PER_REPO);
  await pool(entries, 4, async (e: any) => {
    files.set(e.path, await client.blobText(repo.full_name, e.sha));
  });
  return files;
}

export interface DependabotAlert {
  number: number;
  ghsaId: string | null;
  cveId: string | null;
  ecosystem: string | null;
  package: string | null;
  manifest: string | null;
  severity: string | null;
  relationship: string | null;
  summary: string | null;
  vulnerableRange: string | null;
  fixedIn: string | null;
  url: string | null;
  openedAt: string | null;
}

/* Open alerts, or null when they cannot be read (Dependabot alerts off for
   the repository, or the token lacks "Dependabot alerts: Read"). */
export async function readDependabotAlerts(client: GithubClient, repo: GithubRepo): Promise<DependabotAlert[] | null> {
  let raw: any[];
  try {
    raw = await client.paginate(`/repos/${repo.full_name}/dependabot/alerts?state=open`);
  } catch (err) {
    if (err instanceof GithubError && [403, 404, 422].includes(err.status)) return null;
    throw err;
  }
  const s = (v: unknown, max = 300) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, max));
  return raw.slice(0, MAX_ALERTS_PER_REPO).map((a) => ({
    number: Number(a?.number) || 0,
    ghsaId: s(a?.security_advisory?.ghsa_id, 40),
    cveId: s(a?.security_advisory?.cve_id, 40),
    ecosystem: s(a?.dependency?.package?.ecosystem, 40),
    package: s(a?.dependency?.package?.name, 200),
    manifest: s(a?.dependency?.manifest_path, 300),
    severity: s(a?.security_advisory?.severity ?? a?.security_vulnerability?.severity, 20)?.toLowerCase() ?? null,
    relationship: s(a?.dependency?.relationship, 20),
    summary: s(a?.security_advisory?.summary, 300),
    vulnerableRange: s(a?.security_vulnerability?.vulnerable_version_range, 100),
    fixedIn: s(a?.security_vulnerability?.first_patched_version?.identifier, 60),
    url: /^https:\/\/github\.com\//.test(String(a?.html_url ?? '')) ? String(a.html_url).slice(0, 300) : null,
    openedAt: s(a?.created_at, 40),
  })).filter((a) => a.number > 0);
}

/* ------------------------------------------------------------------ */
/*  Findings → technologies                                            */
/* ------------------------------------------------------------------ */

export interface RepoTech {
  tech: string;
  vendor: string;
  category: string;
  version: string | null;
  /* "npm|express|4.21.2": judged by OSV for this exact version. */
  package: string | null;
  library: boolean;
}

const GO_RUNTIME = { tech: 'Go', vendor: 'Google', category: 'Runtime' };

function catalogEntry(tech: string) {
  return CATALOG.find((e) => e.tech === tech) ?? (tech === 'Go' ? GO_RUNTIME : null);
}

export function technologiesOf(f: RepoFindings): RepoTech[] {
  /* "express (npm)": the ecosystem in the name keeps the npm "redis"
     client apart from a "Redis" server row, and is stripped for matching. */
  const out: RepoTech[] = f.deps.slice(0, MAX_DEPS_PER_REPO).map((d) => ({
    tech: `${d.name.slice(0, 80)} (${ECOSYSTEM_LABEL[d.ecosystem]})`,
    vendor: ECOSYSTEM_LABEL[d.ecosystem],
    category: libraryCategory(d.ecosystem),
    version: d.version,
    package: d.version ? `${d.ecosystem}|${d.name}|${d.version}` : null,
    library: true,
  }));
  /* Images and runtimes: one entry per technology, an exact version wins. */
  const byTech = new Map<string, RepoTech>();
  const put = (t: RepoTech) => {
    const prev = byTech.get(t.tech);
    if (!prev || (!prev.version && t.version)) byTech.set(t.tech, t);
  };
  for (const i of f.images) {
    const m = mapImageRef(i.ref);
    if (m) put({ tech: m.entry.tech, vendor: m.entry.vendor, category: m.entry.category, version: m.version, package: null, library: false });
  }
  for (const r of f.runtimes) {
    const e = catalogEntry(r.tech);
    if (e) put({ tech: e.tech, vendor: e.vendor, category: e.category, version: r.version, package: null, library: false });
  }
  return [...out, ...byTech.values()];
}

/* ------------------------------------------------------------------ */
/*  Writing the inventory                                              */
/* ------------------------------------------------------------------ */

function techKey(s: string): string {
  return s.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

type StackRef = { id: number; technology: string; category: string | null };

/* A library only matches a row of the same ecosystem (the npm "redis"
   client is not the Redis server); anything else matches like agents do,
   but never a library row. */
function findRow(rows: StackRef[], t: RepoTech): number | undefined {
  const k = techKey(t.tech);
  if (t.library) {
    const cat = t.category.toLowerCase();
    return rows.find((r) => r.category?.toLowerCase() === cat && r.technology.toLowerCase() === t.tech.toLowerCase())?.id
      ?? rows.find((r) => r.technology.toLowerCase() === t.tech.toLowerCase())?.id;
  }
  const others = rows.filter((r) => !isLibraryCategory(r.category));
  return others.find((r) => techKey(r.technology) === k)?.id ?? others.find((r) => techKey(r.technology).startsWith(`${k} `))?.id;
}

export interface RepoSyncResult {
  repo: string;
  assetId?: number;
  created?: boolean;
  technologies?: number;
  removed?: number;
  alerts?: number | null;
  error?: string;
}

export function applyRepository(tenantId: number, repo: GithubRepo, techs: RepoTech[], alerts: DependabotAlert[] | null): RepoSyncResult {
  const db = getDb();
  return db.transaction((tx) => {
    const agentId = `github:${repo.id}`;
    let asset: AssetRow | undefined = tx.select().from(assets).where(and(eq(assets.tenantId, tenantId), eq(assets.agentId, agentId))).get();
    if (!asset) {
      /* An asset someone already created by hand for this repository. */
      asset = tx.select().from(assets).where(and(
        eq(assets.tenantId, tenantId),
        sql`${assets.agentId} IS NULL`,
        sql`(${assets.name} = ${repo.full_name} COLLATE NOCASE OR (${assets.name} = ${repo.name} COLLATE NOCASE AND ${assets.type} IN ('repository', 'application')))`,
      )).get();
    }
    const fields = {
      agentId,
      agentVersion: 'github',
      osName: repo.language?.slice(0, 100) ?? null,
      osVersion: repo.default_branch.slice(0, 50),
      lastReportAt: sql`CURRENT_TIMESTAMP`,
      updatedAt: sql`CURRENT_TIMESTAMP`,
    };
    let created = false;
    if (asset) {
      tx.update(assets).set({
        ...fields,
        ...(asset.model ? {} : { model: repo.full_name.slice(0, 100) }),
        ...(asset.brand ? {} : { brand: 'GitHub' }),
      }).where(eq(assets.id, asset.id)).run();
    } else {
      const base = repo.full_name.slice(0, 96);
      let name = base;
      for (let i = 2; tx.select({ id: assets.id }).from(assets).where(and(eq(assets.tenantId, tenantId), sql`${assets.name} = ${name} COLLATE NOCASE`)).get(); i++) {
        name = `${base}-${i}`;
      }
      asset = tx.insert(assets).values({
        tenantId,
        name,
        type: 'repository',
        criticality: 'medium',
        brand: 'GitHub',
        model: repo.full_name.slice(0, 100),
        notes: `GitHub repository ${repo.html_url}${repo.private ? ' (private)' : ''}. Created by the CyberPulse GitHub integration.`,
        ...fields,
      }).returning().get();
      created = true;
    }
    const assetId = asset!.id;

    /* ---- technologies ---- */
    const rows: StackRef[] = tx.select({ id: techStack.id, technology: techStack.technology, category: techStack.category })
      .from(techStack).where(eq(techStack.tenantId, tenantId)).all();
    const existing = new Map(tx.select().from(stackItemAssets).where(eq(stackItemAssets.assetId, assetId)).all().map((l) => [l.stackItemId, l]));
    const seen = new Set<number>();
    for (const t of techs) {
      let rowId = findRow(rows, t);
      if (rowId === undefined) {
        rowId = tx.insert(techStack).values({ tenantId, technology: t.tech, vendor: t.vendor, category: t.category })
          .returning({ id: techStack.id }).get().id;
        rows.push({ id: rowId, technology: t.tech, category: t.category });
      }
      if (seen.has(rowId)) continue;
      seen.add(rowId);
      const prev = existing.get(rowId);
      if (prev) {
        const changed = prev.version !== t.version || prev.package !== t.package;
        tx.update(stackItemAssets).set({
          version: t.version,
          package: t.package,
          lastSeenAt: sql`CURRENT_TIMESTAMP`,
          missingCount: 0,
          ...(changed ? { updatedAt: sql`CURRENT_TIMESTAMP`, osvCves: null, osvCheckedAt: null } : {}),
        }).where(and(eq(stackItemAssets.stackItemId, rowId), eq(stackItemAssets.assetId, assetId))).run();
      } else {
        tx.insert(stackItemAssets).values({
          stackItemId: rowId, assetId, version: t.version, package: t.package, source: 'github',
          lastSeenAt: sql`CURRENT_TIMESTAMP`, updatedAt: sql`CURRENT_TIMESTAMP`,
        }).run();
      }
    }
    /* What the repository no longer declares (only links this integration made). */
    let removed = 0;
    for (const [rowId, l] of existing) {
      if (seen.has(rowId) || l.source !== 'github') continue;
      if (l.missingCount + 1 >= MISSING_SYNCS_TO_REMOVE) {
        tx.delete(stackItemAssets).where(and(eq(stackItemAssets.stackItemId, rowId), eq(stackItemAssets.assetId, assetId))).run();
        removed++;
      } else {
        tx.update(stackItemAssets).set({ missingCount: l.missingCount + 1 })
          .where(and(eq(stackItemAssets.stackItemId, rowId), eq(stackItemAssets.assetId, assetId))).run();
      }
    }

    /* ---- Dependabot (null = could not read: keep what we had) ---- */
    if (alerts) {
      tx.delete(githubAlerts).where(eq(githubAlerts.assetId, assetId)).run();
      for (const a of alerts) {
        tx.insert(githubAlerts).values({ tenantId, assetId, ...a, syncedAt: sql`CURRENT_TIMESTAMP` }).run();
      }
    }

    return { repo: repo.full_name, assetId, created, technologies: seen.size, removed, alerts: alerts ? alerts.length : null };
  });
}

/* ------------------------------------------------------------------ */
/*  One connection                                                     */
/* ------------------------------------------------------------------ */

const running = new Set<number>();

export function isSyncing(id: number): boolean {
  return running.has(id);
}

export interface SyncSummary {
  status: 'ok' | 'partial' | 'error';
  repos: number;
  failed: number;
  technologies: number;
  alerts: number;
  dependabotUnavailable: number;
  error: string | null;
  results: RepoSyncResult[];
}

export async function syncGithubConnection(id: number): Promise<SyncSummary | null> {
  if (running.has(id)) return null;
  const conn = githubRepository.get(id);
  if (!conn) return null;
  running.add(id);
  try {
    const client = new GithubClient(authOf(conn));
    let repos: GithubRepo[];
    try {
      repos = await listRepositories(client, conn);
    } catch (err) {
      const error = (err as Error).message.slice(0, 300);
      githubRepository.saveSync(id, { status: 'error', lastError: error, repoCount: conn.repoCount });
      return { status: 'error', repos: 0, failed: 0, technologies: 0, alerts: 0, dependabotUnavailable: 0, error, results: [] };
    }
    /* Repositories the company chose to ignore are never read. */
    const ignored = githubRepository.ignoredNames(conn.tenantId);
    repos = repos.filter((r) => !ignored.has(r.full_name.toLowerCase()));
    const results = await pool(repos, 3, async (repo): Promise<RepoSyncResult> => {
      try {
        const files = await readRepositoryFiles(client, repo);
        const techs = technologiesOf(analyzeRepository(files));
        const alerts = conn.dependabot ? await readDependabotAlerts(client, repo) : [];
        return applyRepository(conn.tenantId, repo, techs, alerts);
      } catch (err) {
        return { repo: repo.full_name, error: (err as Error).message.slice(0, 200) };
      }
    });
    const failed = results.filter((r) => r.error);
    const unavailable = conn.dependabot ? results.filter((r) => !r.error && r.alerts === null).length : 0;
    const notes: string[] = [];
    if (failed.length) notes.push(`${failed.length} repositor${failed.length === 1 ? 'y' : 'ies'} failed (${failed[0].repo}: ${failed[0].error})`);
    if (unavailable) notes.push(`Dependabot alerts not readable on ${unavailable} repositor${unavailable === 1 ? 'y' : 'ies'} (alerts off, or the token lacks "Dependabot alerts: Read")`);
    const status = failed.length === repos.length && repos.length ? 'error' : notes.length ? 'partial' : 'ok';
    const error = notes.length ? notes.join('; ').slice(0, 500) : null;
    githubRepository.saveSync(id, { status, lastError: error, repoCount: repos.length });
    pruneRepositories(conn.tenantId);
    /* Exact dependency versions are checked against OSV in the background,
       then the company's findings are recomputed (new Dependabot alerts and
       fixed dependencies show within a minute). */
    const tenantId = conn.tenantId;
    setImmediate(() => void runOsvJob().then(() => refreshFindingsSoon(tenantId)));
    return {
      status,
      repos: repos.length,
      failed: failed.length,
      technologies: results.reduce((n, r) => n + (r.technologies ?? 0), 0),
      alerts: results.reduce((n, r) => n + (r.alerts ?? 0), 0),
      dependabotUnavailable: unavailable,
      error,
      results,
    };
  } finally {
    running.delete(id);
  }
}

/* Repository assets whose owner no connection of the company covers any
   more (owner changed, connection narrowed), and library rows nothing uses.
   Skipped while some connection has no owner (a GitHub App installation
   without one): its scope cannot be told from the repository name. */
export function pruneRepositories(tenantId: number): { assets: number; libraries: number } {
  const db = getDb();
  const conns = githubRepository.list(tenantId);
  let removedAssets = 0;
  if (conns.length && conns.every((c) => c.owner)) {
    const owners = new Set(conns.map((c) => c.owner!.toLowerCase()));
    const repos = db.select({ id: assets.id, model: assets.model }).from(assets)
      .where(and(eq(assets.tenantId, tenantId), eq(assets.type, 'repository'), sql`${assets.agentId} LIKE 'github:%'`)).all();
    for (const r of repos) {
      const owner = (r.model ?? '').split('/')[0].toLowerCase();
      if (owner && !owners.has(owner)) {
        db.delete(assets).where(eq(assets.id, r.id)).run();
        removedAssets++;
      }
    }
  }
  const libraries = db.delete(techStack).where(and(
    eq(techStack.tenantId, tenantId),
    sql`${techStack.category} LIKE 'Library (%'`,
    sql`NOT EXISTS (SELECT 1 FROM ${stackItemAssets} WHERE ${stackItemAssets.stackItemId} = ${techStack.id})`,
  )).run().changes;
  return { assets: removedAssets, libraries };
}

/* Removes a repository asset (links and alerts go with it) and keeps it
   out of later syncs. */
export function ignoreRepository(tenantId: number, asset: { id: number; model: string | null; name: string }, userId: number | null): string {
  const fullName = (asset.model || asset.name).toLowerCase();
  githubRepository.ignore(tenantId, fullName, userId);
  getDb().delete(assets).where(and(eq(assets.id, asset.id), eq(assets.tenantId, tenantId))).run();
  pruneRepositories(tenantId);
  return fullName;
}

/* Daily: every connection, one after the other. */
export async function syncAllGithub(): Promise<void> {
  for (const c of githubRepository.all()) {
    /* A company moved down to free keeps what was synced; it is not refreshed. */
    if (!tenantHas(c.tenantId, 'github')) continue;
    try {
      const s = await syncGithubConnection(c.id);
      if (s) console.log(`[GITHUB] connection ${c.id}: ${s.status} repos=${s.repos} failed=${s.failed} tech=${s.technologies} alerts=${s.alerts}`);
    } catch (err) {
      console.error(`[GITHUB] connection ${c.id} failed:`, err);
    }
  }
}
