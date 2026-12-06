/* Monthly risk report of a company: what was open at the end of the month,
   what appeared and what got fixed during it, how the SLA went, and the
   trend of the last months.

   Past months are rebuilt from each finding's first_seen_at / resolved_at:
   a finding was open at instant T when it was first seen before T and not
   resolved by then. Two things are today's values, not the month's: the
   risk priority (KEV and EPSS change daily) and the workflow status
   (accepted risks and false positives are left out whenever they were
   decided). The report says so in its footnote. */

import type { TenantRow } from '../../db/schema';
import { assetRepository } from '../../repositories/assetRepository';
import { findingRepository } from '../../repositories/findingRepository';
import { fromSqlUtc, zonedTimeToUtc } from '../schedule';
import { assetRisks, rankedFindings, type RankedFinding } from '../vuln/findings';
import { PRIORITIES, type Priority } from '../vuln/risk';
import { deadline, slaOf, type SlaPolicy } from '../vuln/sla';

const DAY = 86_400_000;
export const TREND_MONTHS = 6;
const TOP_FINDINGS = 10;
const OVERDUE_ITEMS = 15;
const TOP_ASSETS = 5;
/* An agent that reported in the last week counts as reporting. */
const AGENT_FRESH_DAYS = 7;

export interface Month {
  year: number;
  /* 1-12 */
  month: number;
}

/* "2026-11" → { 2026, 11 }; null when malformed or out of range. */
export function parseMonth(value: unknown): Month | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  return { year, month };
}

export function monthKey(m: Month): string {
  return `${m.year}-${String(m.month).padStart(2, '0')}`;
}

export function shiftMonth(m: Month, delta: number): Month {
  const i = m.year * 12 + (m.month - 1) + delta;
  return { year: Math.floor(i / 12), month: (i % 12) + 1 };
}

/* The month `now` falls in, in the company's time zone. */
export function monthOf(now: Date, tz: string): Month {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit' }).formatToParts(now);
  return { year: Number(parts.find((p) => p.type === 'year')!.value), month: Number(parts.find((p) => p.type === 'month')!.value) };
}

/* [start, end) of a month in the company's time zone. */
export function monthRange(m: Month, tz: string): { start: Date; end: Date } {
  const next = shiftMonth(m, 1);
  return { start: zonedTimeToUtc(m.year, m.month, 1, 0, 0, tz), end: zonedTimeToUtc(next.year, next.month, 1, 0, 0, tz) };
}

type F = RankedFinding & { first: Date; resolved: Date | null };

const settled = (f: F) => f.status === 'accepted' || f.status === 'false_positive';
const openAt = (f: F, t: Date) => !settled(f) && f.first < t && (!f.resolved || f.resolved >= t);
const resolvedIn = (f: F, a: Date, b: Date) => !!f.resolved && f.resolved >= a && f.resolved < b && !settled(f);
const appearedIn = (f: F, a: Date, b: Date) => f.first >= a && f.first < b && f.status !== 'false_positive';

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number) => (whole ? round1((part / whole) * 100) : null);

export interface ReportFinding {
  vulnId: string;
  asset: string;
  assetCriticality: string;
  technology: string | null;
  version: string | null;
  fixedIn: string | null;
  priority: Priority;
  score: number;
  kev: boolean;
  epss: number | null;
  cvss: number | null;
  owner: string | null;
  firstSeenAt: Date;
  dueAt: Date | null;
  /* Negative = overdue by that many days. */
  daysLeft: number | null;
}

export interface TrendPoint {
  month: string;
  open: number;
  kev: number;
  appeared: number;
  resolved: number;
}

export interface MonthlyReport {
  tenant: { id: number; name: string; language: 'en' | 'es'; timezone: string };
  month: string;
  start: Date;
  end: Date;
  /* The instant the numbers describe: the end of the month, or now when
     the month is still running. */
  asOf: Date;
  partial: boolean;
  generatedAt: Date;
  policy: SlaPolicy;
  summary: {
    open: number;
    byPriority: Record<Priority, number>;
    kev: number;
    assetsAffected: number;
    unassigned: number;
    appeared: number;
    resolved: number;
    overdue: number;
    withinSla: number | null;
    resolvedOnTime: number | null;
    mttrDays: number | null;
    accepted: number;
    falsePositives: number;
    /* Open at the end of the previous month, for the change arrow. */
    previousOpen: number;
    /* No finding existed before this month (first report of the company). */
    firstMonth: boolean;
    /* Assets with an exploited (KEV) finding, riskiest first. */
    kevAssets: string[];
  };
  trend: TrendPoint[];
  top: ReportFinding[];
  overdue: ReportFinding[];
  overdueMore: number;
  accepted: Array<{ vulnId: string; asset: string; until: string | null; note: string | null }>;
  assets: Array<{ name: string; criticality: string; score: number; priority: Priority; findings: number; kev: number; overdue: number }>;
  inventory: {
    assets: number;
    byCriticality: Record<string, number>;
    withAgent: number;
    agentsReporting: number;
    repositories: number;
    containers: number;
  };
}

export function buildMonthlyReport(tenant: Pick<TenantRow, 'id' | 'name' | 'language' | 'timezone' | 'plan' | 'slaKevDays' | 'slaCriticalDays' | 'slaHighDays' | 'slaMediumDays' | 'slaLowDays'>, month: Month, now = new Date()): MonthlyReport {
  const tz = tenant.timezone || 'Europe/Madrid';
  const policy = slaOf(tenant);
  const { start, end } = monthRange(month, tz);
  const asOf = end < now ? end : now;
  const all: F[] = rankedFindings(findingRepository.history(tenant.id)).map((f) => ({
    ...f,
    first: fromSqlUtc(f.firstSeenAt),
    resolved: f.resolvedAt ? fromSqlUtc(f.resolvedAt) : null,
  }));
  const owners = new Map(findingRepository.assignees(tenant.id).map((u) => [u.id, u.displayName || u.username]));

  const toItem = (f: F): ReportFinding => {
    const d = deadline(f, policy);
    const left = d ? d.due.getTime() - asOf.getTime() : null;
    return {
      vulnId: f.vulnId,
      asset: f.asset.name,
      assetCriticality: f.asset.criticality,
      technology: f.technology,
      version: f.version,
      fixedIn: f.fixedIn,
      priority: f.priority,
      score: f.score,
      kev: f.kev,
      epss: f.epss,
      cvss: f.cvss,
      owner: f.assigneeId !== null ? owners.get(f.assigneeId) ?? null : null,
      firstSeenAt: f.first,
      dueAt: d?.due ?? null,
      daysLeft: left === null ? null : left >= 0 ? Math.floor(left / DAY) : -Math.ceil(-left / DAY),
    };
  };

  /* State at the end of the month (all is already sorted riskiest first). */
  const open = all.filter((f) => openAt(f, asOf));
  const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, open.filter((f) => f.priority === p).length])) as Record<Priority, number>;
  const withDeadline = open.map((f) => ({ f, d: deadline(f, policy) })).filter((x) => x.d);
  const late = withDeadline.filter((x) => x.d!.due < asOf).map((x) => x.f);

  /* What happened during the month. */
  const fixed = all.filter((f) => resolvedIn(f, start, asOf));
  let judged = 0;
  let onTime = 0;
  let spanTotal = 0;
  for (const f of fixed) {
    spanTotal += Math.max(0, f.resolved!.getTime() - f.first.getTime()) / DAY;
    const d = deadline(f, policy);
    if (d) {
      judged++;
      if (f.resolved! <= d.due) onTime++;
    }
  }

  const prevEnd = start;
  /* Months before the first finding say nothing: the trend starts when
     the data does. */
  const firstEver = all.reduce<Date | null>((min, f) => (!min || f.first < min ? f.first : min), null);
  const trend: TrendPoint[] = [];
  for (let i = TREND_MONTHS - 1; i >= 0; i--) {
    const m = shiftMonth(month, -i);
    const r = monthRange(m, tz);
    const at = r.end < now ? r.end : now;
    if (r.start > now) continue;
    if (i > 0 && (!firstEver || firstEver >= r.end)) continue;
    const openThen = all.filter((f) => openAt(f, at));
    trend.push({
      month: monthKey(m),
      open: openThen.length,
      kev: openThen.filter((f) => f.kev).length,
      appeared: all.filter((f) => appearedIn(f, r.start, at)).length,
      resolved: all.filter((f) => resolvedIn(f, r.start, at)).length,
    });
  }

  const lateItems = late.map(toItem).sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
  const acceptedNow = all.filter((f) => f.status === 'accepted' && !f.resolved);

  /* What is in service: retired assets are history. */
  const assetList = assetRepository.listByTenant(tenant.id).filter((a) => !a.retiredAt);
  const fresh = asOf.getTime() - AGENT_FRESH_DAYS * DAY;
  const lateByAsset = new Map<number, number>();
  for (const f of late) lateByAsset.set(f.assetId, (lateByAsset.get(f.assetId) ?? 0) + 1);

  return {
    tenant: { id: tenant.id, name: tenant.name, language: tenant.language, timezone: tz },
    month: monthKey(month),
    start,
    end,
    asOf,
    partial: asOf < end,
    generatedAt: now,
    policy,
    summary: {
      open: open.length,
      byPriority,
      kev: open.filter((f) => f.kev).length,
      assetsAffected: new Set(open.map((f) => f.assetId)).size,
      unassigned: open.filter((f) => f.assigneeId === null).length,
      appeared: all.filter((f) => appearedIn(f, start, asOf)).length,
      resolved: fixed.length,
      overdue: late.length,
      withinSla: pct(withDeadline.length - late.length, withDeadline.length),
      resolvedOnTime: pct(onTime, judged),
      mttrDays: fixed.length ? round1(spanTotal / fixed.length) : null,
      accepted: acceptedNow.length,
      falsePositives: all.filter((f) => f.status === 'false_positive').length,
      previousOpen: all.filter((f) => openAt(f, prevEnd)).length,
      firstMonth: !firstEver || firstEver >= start,
      kevAssets: [...new Set(open.filter((f) => f.kev).map((f) => f.asset.name))],
    },
    trend,
    top: open.slice(0, TOP_FINDINGS).map(toItem),
    overdue: lateItems.slice(0, OVERDUE_ITEMS),
    overdueMore: Math.max(0, lateItems.length - OVERDUE_ITEMS),
    accepted: acceptedNow.slice(0, 10).map((f) => ({ vulnId: f.vulnId, asset: f.asset.name, until: f.acceptedUntil, note: f.statusNote })),
    assets: assetRisks(open).slice(0, TOP_ASSETS).map((a) => ({
      name: a.asset.name,
      criticality: a.asset.criticality,
      score: a.score,
      priority: a.priority,
      findings: a.findings,
      kev: a.kev,
      overdue: lateByAsset.get(a.asset.id) ?? 0,
    })),
    inventory: {
      assets: assetList.length,
      byCriticality: {
        high: assetList.filter((a) => a.criticality === 'high').length,
        medium: assetList.filter((a) => a.criticality === 'medium').length,
        low: assetList.filter((a) => a.criticality === 'low').length,
      },
      withAgent: assetList.filter((a) => a.agentId).length,
      agentsReporting: assetList.filter((a) => a.agentId && a.lastReportAt && fromSqlUtc(a.lastReportAt).getTime() >= fresh).length,
      repositories: assetList.filter((a) => a.type === 'repository').length,
      containers: assetList.filter((a) => a.type === 'container').length,
    },
  };
}
