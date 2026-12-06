/* Remediation SLA: how long a company gives itself to fix a finding,
   by risk priority, with a shorter clock for actively exploited ones.

     due = first seen + days for its priority
     KEV: also (the later of first seen and the date CISA listed it) + KEV
          days; the earlier of the two deadlines wins.

   Only findings someone still has to fix have a deadline: open or in
   progress, not resolved by the scans. Accepted risks and false positives
   have none. A band without days (null) has no deadline.

   The priority is the current one (EPSS and KEV change daily), so a
   deadline can move closer when a CVE starts being exploited. */

import { planHas } from '../../shared/plans';
import type { TenantRow } from '../../db/schema';
import { fromSqlUtc } from '../schedule';
import type { Priority } from './risk';

export interface SlaPolicy {
  kev: number | null;
  critical: number | null;
  high: number | null;
  medium: number | null;
  low: number | null;
}

export const DEFAULT_SLA: SlaPolicy = { kev: 7, critical: 15, high: 30, medium: 90, low: null };
export const SLA_KEYS = ['kev', 'critical', 'high', 'medium', 'low'] as const;
export const SLA_MAX_DAYS = 3650;

export type SlaState = 'none' | 'ok' | 'soon' | 'overdue';

const DAY = 86_400_000;

/* Without the SLA in the plan nothing has a deadline (the stored days are
   kept for when the company moves up). */
export const NO_SLA: SlaPolicy = { kev: null, critical: null, high: null, medium: null, low: null };

export function slaOf(t: Pick<TenantRow, 'plan' | 'slaKevDays' | 'slaCriticalDays' | 'slaHighDays' | 'slaMediumDays' | 'slaLowDays'>): SlaPolicy {
  if (!planHas(t.plan, 'sla')) return NO_SLA;
  return { kev: t.slaKevDays, critical: t.slaCriticalDays, high: t.slaHighDays, medium: t.slaMediumDays, low: t.slaLowDays };
}

/* "2026-12-01" (CISA) or "2026-12-01 10:00:00" (ours) → Date. */
function parseWhen(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : fromSqlUtc(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface SlaInput {
  priority: Priority;
  kev: boolean;
  kevAdded: string | null;
  firstSeenAt: string;
  status: string;
  resolvedAt: string | null;
}

/* Deadline of a finding as if it were still open (also used to judge
   resolved ones), or null when its band has no SLA. */
export function deadline(f: Omit<SlaInput, 'status' | 'resolvedAt'>, policy: SlaPolicy): { start: Date; due: Date } | null {
  const first = parseWhen(f.firstSeenAt);
  if (!first) return null;
  const options: { start: Date; due: Date }[] = [];
  const days = policy[f.priority];
  if (typeof days === 'number') options.push({ start: first, due: new Date(first.getTime() + days * DAY) });
  if (f.kev && typeof policy.kev === 'number') {
    const listed = parseWhen(f.kevAdded);
    const start = listed && listed > first ? listed : first;
    options.push({ start, due: new Date(start.getTime() + policy.kev * DAY) });
  }
  if (!options.length) return null;
  return options.reduce((a, b) => (b.due < a.due ? b : a));
}

/* Whether a finding needs fixing at all (and so counts for the SLA). */
export function isActionable(f: Pick<SlaInput, 'status' | 'resolvedAt'>): boolean {
  return !f.resolvedAt && (f.status === 'open' || f.status === 'in_progress');
}

export interface SlaInfo {
  dueAt: Date | null;
  state: SlaState;
  /* Whole days: left (positive) or overdue (negative). */
  daysLeft: number | null;
}

/* "soon" = the last fifth of the window, at least the last day. */
export function slaInfo(f: SlaInput, policy: SlaPolicy, now = new Date()): SlaInfo {
  if (!isActionable(f)) return { dueAt: null, state: 'none', daysLeft: null };
  const d = deadline(f, policy);
  if (!d) return { dueAt: null, state: 'none', daysLeft: null };
  const left = d.due.getTime() - now.getTime();
  const window = d.due.getTime() - d.start.getTime();
  const daysLeft = left >= 0 ? Math.floor(left / DAY) : -Math.ceil(-left / DAY);
  const state: SlaState = left < 0 ? 'overdue' : left <= Math.max(DAY, window / 5) ? 'soon' : 'ok';
  return { dueAt: d.due, state, daysLeft };
}

/* Validates a policy sent by the UI: whole days 1..3650 or null. */
export function parseSla(body: unknown): SlaPolicy | string {
  if (!body || typeof body !== 'object') return 'Invalid SLA';
  const out = {} as SlaPolicy;
  for (const k of SLA_KEYS) {
    const v = (body as Record<string, unknown>)[k];
    if (v === null || v === undefined || v === '') {
      out[k] = null;
      continue;
    }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > SLA_MAX_DAYS) return `SLA days for "${k}" must be a whole number between 1 and ${SLA_MAX_DAYS}, or empty`;
    out[k] = n;
  }
  return out;
}
