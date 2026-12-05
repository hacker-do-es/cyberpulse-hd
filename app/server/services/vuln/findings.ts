/* Known vulnerabilities on each asset of a company, from five sources:

     osv         agent packages and repository dependencies OSV says are affected
     dependabot  open Dependabot alerts of the company's repositories
     news        news whose CVE is confirmed for the installed version (My Stack)
     eol         software past its end of life (vuln/eol.ts): "EOL-nodejs-20"
     external    what the internet sees of verified domains (external/surface.ts):
                 "EXT-TLS-EXPIRED@shop.example.com", on the domain's asset

   One finding per asset and CVE (or GHSA id when the advisory has no CVE),
   whatever the number of sources. Stored in asset_findings by refreshFindings;
   the risk of each one is computed when read (threat intel changes daily). */

import { config } from '../../config';
import type { AssetFindingRow } from '../../db/schema';
import { cveRepository } from '../../repositories/cveRepository';
import { findingRepository, type FindingDraft, type OpenFinding, type RetiredInfo } from '../../repositories/findingRepository';
import { fromSqlUtc, toSqlUtc } from '../schedule';
import { getStackNewsWithAssets } from '../stackNews';
import { requestCves } from './cveSync';
import { eolFindings } from './eol';
import { externalFindings } from '../external/surface';
import { PRIORITIES, priorityOf, priorityRank, riskScore, severityFromCvss, type Priority } from './risk';
import { deadline, isActionable, slaInfo, type SlaInfo, type SlaPolicy } from './sla';

const CVE_RE = /^CVE-\d{4}-\d{4,7}$/;

export function vulnUrl(vulnId: string): string {
  return CVE_RE.test(vulnId)
    ? `https://nvd.nist.gov/vuln/detail/${vulnId}`
    : `https://github.com/advisories/${encodeURIComponent(vulnId)}`;
}

/* osv_detail: CVE → { fix, prio } from the distro tracker. */
function parseDetail(json: string | null): Record<string, { fix?: unknown; prio?: unknown }> {
  try {
    const v = JSON.parse(json ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

const VENDOR_ORDER = ['critical', 'high', 'medium', 'low', 'negligible'];

function worseVendor(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return VENDOR_ORDER.indexOf(a) <= VENDOR_ORDER.indexOf(b) ? a : b;
}

function parseCves(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? '[]');
    return Array.isArray(v) ? v.map(String).filter((c) => CVE_RE.test(c)) : [];
  } catch {
    return [];
  }
}

const SEV_ORDER = ['critical', 'high', 'medium', 'low'];

function worseSeverity(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return SEV_ORDER.indexOf(a) <= SEV_ORDER.indexOf(b) ? a : b;
}

/* "Debian:13|openssl" → "openssl"; "npm|express|4.17.1" → "express". */
function packageName(pkg: string | null): string | null {
  if (!pkg) return null;
  const parts = pkg.split('|');
  return parts[1] || null;
}

interface Collected {
  drafts: FindingDraft[];
  unsettled: Set<number>;
  /* Retired asset id → who and why, noted on the findings that resolve. */
  retired: Map<number, RetiredInfo>;
}

/* Gathers the current findings of a company (no writes). */
export async function collectFindings(tenantId: number): Promise<Collected> {
  const byKey = new Map<string, FindingDraft & { techs: Set<string> }>();
  const unsettled = new Set<number>();

  type Add = Omit<FindingDraft, 'sources' | 'technology' | 'cvss' | 'noFix' | 'vendorPriority'>
    & { source: string; technology: string | null; noFix?: boolean; vendorPriority?: string | null };
  const add = (d: Add) => {
    const key = `${d.assetId}|${d.vulnId}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, {
        assetId: d.assetId, vulnId: d.vulnId, cveId: d.cveId, technology: null, version: d.version,
        sources: d.source, fixedIn: d.fixedIn, severity: d.severity, cvss: null, url: d.url,
        noFix: !!d.noFix, vendorPriority: d.vendorPriority ?? null,
        techs: new Set(d.technology ? [d.technology] : []),
      });
      return;
    }
    if (!prev.sources.split(',').includes(d.source)) prev.sources = `${prev.sources},${d.source}`;
    if (d.technology) prev.techs.add(d.technology);
    prev.version ??= d.version;
    prev.fixedIn ??= d.fixedIn;
    prev.noFix ||= !!d.noFix;
    prev.vendorPriority = worseVendor(prev.vendorPriority, d.vendorPriority ?? null);
    prev.severity = worseSeverity(prev.severity, d.severity);
    /* The Dependabot alert page beats a generic NVD link. */
    if (d.source === 'dependabot' && d.url) prev.url = d.url;
  };

  for (const l of findingRepository.osvLinks(tenantId)) {
    if (!l.osvCheckedAt) {
      unsettled.add(l.assetId);
      continue;
    }
    const name = packageName(l.package) ?? l.technology;
    const detail = parseDetail(l.osvDetail);
    for (const cve of parseCves(l.osvCves)) {
      /* The distro tracker tells whether a fixed build exists (then the
         update fixes it) or not yet (updating does not help). */
      const dt = detail[cve];
      const fix = typeof dt?.fix === 'string' && dt.fix ? dt.fix.slice(0, 100) : null;
      const prio = typeof dt?.prio === 'string' && VENDOR_ORDER.includes(dt.prio) ? dt.prio : null;
      add({
        assetId: l.assetId, vulnId: cve, cveId: cve, technology: name, version: l.version || l.stackVersion || null, source: 'osv',
        fixedIn: fix, severity: null, url: null, noFix: !!dt && !fix, vendorPriority: prio,
      });
    }
  }

  for (const a of findingRepository.dependabotAlerts(tenantId)) {
    const vulnId = a.cveId && CVE_RE.test(a.cveId) ? a.cveId : a.ghsaId;
    if (!vulnId) continue;
    add({
      assetId: a.assetId, vulnId, cveId: a.cveId && CVE_RE.test(a.cveId) ? a.cveId : null, technology: a.package, version: null,
      source: 'dependabot', fixedIn: a.fixedIn, severity: SEV_ORDER.includes(a.severity ?? '') ? a.severity : null, url: a.url,
    });
  }

  /* News verdicts: only "affected" units on an asset. */
  const news = await getStackNewsWithAssets(tenantId, Math.min(1000, config.maxNews));
  for (const n of news.news) {
    if (n.vuln.status !== 'affected') continue;
    for (const u of n.vuln.units) {
      if (u.status !== 'affected' || u.assetId === null || !u.cve) continue;
      add({ assetId: u.assetId, vulnId: u.cve, cveId: u.cve, technology: u.technology, version: u.version, source: 'news', fixedIn: u.fixedIn ?? null, severity: null, url: null });
    }
  }

  /* Software past its end of life (no more patches): one finding per
     asset and release cycle, worded by the cycle. */
  for (const e of eolFindings(tenantId)) {
    add({ assetId: e.assetId, vulnId: e.vulnId, cveId: null, technology: e.technology, version: e.version, source: 'eol', fixedIn: e.fixedIn, severity: 'high', url: e.url });
  }

  /* External attack surface of the verified domains (last daily check). */
  for (const e of externalFindings(tenantId)) {
    add({ assetId: e.assetId, vulnId: e.vulnId, cveId: null, technology: e.technology, version: e.version, source: 'external', fixedIn: e.fixedIn, severity: e.severity, url: e.url });
  }

  /* CVSS from the cached CVE records; missing ones are fetched in the
     background and picked up by the next refresh. */
  const cves = Array.from(new Set(Array.from(byKey.values()).map((d) => d.cveId).filter((c): c is string => !!c)));
  const records = cveRepository.getMany(cves);
  const missing = cves.filter((c) => !records.has(c));
  if (missing.length) requestCves(missing);

  /* Retired assets no longer exist: whatever the sources still say about
     them is dropped, so their open findings resolve (with the reason). */
  const retired = findingRepository.retiredAssets(tenantId);
  for (const id of retired.keys()) unsettled.delete(id);

  const drafts: FindingDraft[] = [];
  for (const d of byKey.values()) {
    if (retired.has(d.assetId)) continue;
    const cvss = d.cveId ? records.get(d.cveId)?.data?.cvss ?? null : null;
    const { techs, ...rest } = d;
    drafts.push({
      ...rest,
      /* Any source that knows a fixed version wins over "no fix". */
      noFix: rest.noFix && !rest.fixedIn,
      technology: Array.from(techs).slice(0, 5).join(', ').slice(0, 200) || null,
      cvss,
      severity: rest.severity ?? severityFromCvss(cvss),
      url: rest.url ?? vulnUrl(rest.vulnId),
    });
  }
  return { drafts, unsettled, retired };
}

/* A refresh of one company soon, coalescing bursts (every host of a fleet
   reporting at 9:00 makes one refresh, not one per host). */
let refreshSoonMs = 5_000;
const soon = new Map<number, ReturnType<typeof setTimeout>>();

/* Tests shorten the wait. */
export function setRefreshSoonDelay(ms: number): void {
  refreshSoonMs = ms;
}

export function refreshFindingsSoon(tenantId: number): void {
  if (soon.has(tenantId)) return;
  soon.set(tenantId, setTimeout(() => {
    soon.delete(tenantId);
    refreshFindings(tenantId)
      .then((r) => { if (r.added || r.resolved) console.log(`[FINDINGS] company ${tenantId}: +${r.added} -${r.resolved} after an agent report`); })
      .catch((err) => console.error(`[FINDINGS] refresh of company ${tenantId} failed:`, err));
  }, refreshSoonMs).unref());
}

export async function refreshFindings(tenantId: number, now = new Date()): Promise<{ open: number; added: number; resolved: number }> {
  const { drafts, unsettled, retired } = await collectFindings(tenantId);
  const r = findingRepository.apply(tenantId, drafts, toSqlUtc(now), unsettled, retired);
  return { open: drafts.length, ...r };
}

/* ------------------------------------------------------------------ */
/*  Reading with risk                                                  */
/* ------------------------------------------------------------------ */

export interface RankedFinding extends AssetFindingRow {
  asset: OpenFinding['asset'];
  kev: boolean;
  kevAdded: string | null;
  kevDue: string | null;
  kevRansomware: boolean;
  epss: number | null;
  epssPercentile: number | null;
  score: number;
  priority: Priority;
}

export function rank(f: OpenFinding): RankedFinding {
  const kev = !!f.intel?.kev;
  const epss = f.intel?.epss ?? null;
  const score = riskScore({ cvss: f.cvss, severity: f.severity, criticality: f.asset.criticality, kev, epss });
  const { intel, ...rest } = f;
  return {
    ...rest,
    kev,
    kevAdded: intel?.kevAdded ?? null,
    kevDue: intel?.kevDue ?? null,
    kevRansomware: !!intel?.kevRansomware,
    epss,
    epssPercentile: intel?.epssPercentile ?? null,
    score,
    priority: vendorCapped(f, kev) ? 'low' : priorityOf(score, kev, f.asset.criticality),
  };
}

/* No fix from the vendor, who rates it low or negligible, and nobody is
   exploiting it (not in KEV): it waits at the bottom of the list instead
   of crowding out what an update can fix today. */
export function vendorCapped(f: Pick<OpenFinding, 'noFix' | 'vendorPriority'>, kev: boolean): boolean {
  return !!f.noFix && !kev && (f.vendorPriority === 'low' || f.vendorPriority === 'negligible');
}

/* Most urgent first: priority, then score, KEV, EPSS, CVSS. */
export function compareRanked(a: RankedFinding, b: RankedFinding): number {
  return priorityRank(a.priority) - priorityRank(b.priority)
    || b.score - a.score
    || Number(b.kev) - Number(a.kev)
    || (b.epss ?? -1) - (a.epss ?? -1)
    || (b.cvss ?? -1) - (a.cvss ?? -1)
    || a.vulnId.localeCompare(b.vulnId);
}

export function rankedFindings(list: OpenFinding[]): RankedFinding[] {
  return list.map(rank).sort(compareRanked);
}

export interface AssetRisk {
  asset: OpenFinding['asset'];
  score: number;
  priority: Priority;
  findings: number;
  kev: number;
  byPriority: Record<Priority, number>;
  top: Pick<RankedFinding, 'vulnId' | 'technology' | 'version' | 'fixedIn' | 'noFix' | 'kev' | 'epss' | 'cvss' | 'score'> | null;
}

/* One row per asset with open findings, riskiest first. */
export function assetRisks(ranked: RankedFinding[]): AssetRisk[] {
  const by = new Map<number, AssetRisk>();
  for (const f of ranked) {
    let r = by.get(f.assetId);
    if (!r) {
      r = { asset: f.asset, score: 0, priority: 'low', findings: 0, kev: 0, byPriority: { critical: 0, high: 0, medium: 0, low: 0 }, top: null };
      by.set(f.assetId, r);
    }
    r.findings++;
    if (f.kev) r.kev++;
    r.byPriority[f.priority]++;
    /* `ranked` is sorted: the first finding seen is the asset's worst. */
    if (!r.top) {
      r.top = { vulnId: f.vulnId, technology: f.technology, version: f.version, fixedIn: f.fixedIn, noFix: f.noFix, kev: f.kev, epss: f.epss, cvss: f.cvss, score: f.score };
      r.score = f.score;
      r.priority = f.priority;
    }
  }
  return Array.from(by.values()).sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || b.score - a.score || b.kev - a.kev || b.findings - a.findings);
}

/* ------------------------------------------------------------------ */
/*  Remediation SLA                                                    */
/* ------------------------------------------------------------------ */

export type TrackedFinding = RankedFinding & { sla: SlaInfo };

export function withSla(ranked: RankedFinding[], policy: SlaPolicy, now = new Date()): TrackedFinding[] {
  return ranked.map((f) => ({ ...f, sla: slaInfo(f, policy, now) }));
}

/* Findings someone has to fix (open or in progress). */
export function actionable<T extends Pick<RankedFinding, 'status' | 'resolvedAt'>>(list: T[]): T[] {
  return list.filter(isActionable);
}

export interface SlaMetrics {
  /* Open / in progress with a deadline, and how many of those are late. */
  tracked: number;
  overdue: number;
  soon: number;
  /* Share of tracked findings not overdue (null with none tracked). */
  withinSla: number | null;
  /* Over the window: resolved findings and the share fixed in time. */
  resolved: number;
  resolvedOnTime: number | null;
  /* Mean days from detection to resolution, overall and per priority. */
  mttrDays: number | null;
  mttrByPriority: Record<Priority, number | null>;
  windowDays: number;
}

const DAY = 86_400_000;
const round1 = (n: number) => Math.round(n * 10) / 10;

export function slaMetrics(open: TrackedFinding[], resolved: RankedFinding[], policy: SlaPolicy, windowDays: number): SlaMetrics {
  const tracked = open.filter((f) => f.sla.state !== 'none');
  const overdue = tracked.filter((f) => f.sla.state === 'overdue').length;
  /* Accepted risks and false positives that later disappeared say nothing
     about how fast the team fixes things. */
  const fixed = resolved.filter((f) => f.status === 'open' || f.status === 'in_progress');
  let judged = 0;
  let onTime = 0;
  const spans: Record<Priority, number[]> = { critical: [], high: [], medium: [], low: [] };
  for (const f of fixed) {
    const at = fromSqlUtc(f.resolvedAt!);
    const first = fromSqlUtc(f.firstSeenAt);
    spans[f.priority].push(Math.max(0, at.getTime() - first.getTime()) / DAY);
    const d = deadline(f, policy);
    if (d) {
      judged++;
      if (at <= d.due) onTime++;
    }
  }
  const all = PRIORITIES.flatMap((p) => spans[p]);
  const mean = (xs: number[]) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  return {
    tracked: tracked.length,
    overdue,
    soon: tracked.filter((f) => f.sla.state === 'soon').length,
    withinSla: tracked.length ? round1(((tracked.length - overdue) / tracked.length) * 100) : null,
    resolved: fixed.length,
    resolvedOnTime: judged ? round1((onTime / judged) * 100) : null,
    mttrDays: mean(all),
    mttrByPriority: { critical: mean(spans.critical), high: mean(spans.high), medium: mean(spans.medium), low: mean(spans.low) },
    windowDays,
  };
}
