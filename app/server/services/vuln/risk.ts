/* Risk of a finding (a CVE on an asset), 0-100, so the few that matter come
   first among hundreds of package CVEs:

     score = 100 × impact × likelihood × asset weight

     impact      CVSS / 10 (or a default per severity when there is no CVSS)
     likelihood  1.0 when CISA lists it as exploited in the wild (KEV);
                 otherwise from EPSS: ≥50% 0.9, ≥10% 0.7, ≥1% 0.45,
                 lower 0.25, not scored 0.35
     weight      asset criticality: high 1.0, medium 0.7, low 0.4

   Priority bands: ≥70 critical, ≥40 high, ≥20 medium, else low. A KEV
   finding is never below "high", and is "critical" on a critical asset. */

export type Priority = 'critical' | 'high' | 'medium' | 'low';
export const PRIORITIES: Priority[] = ['critical', 'high', 'medium', 'low'];

export interface RiskInput {
  cvss: number | null;
  severity: string | null;
  criticality: string;
  kev: boolean;
  epss: number | null;
}

const SEVERITY_IMPACT: Record<string, number> = { critical: 9.5, high: 7.5, medium: 5, low: 2.5 };
const WEIGHT: Record<string, number> = { high: 1, medium: 0.7, low: 0.4 };

export function likelihood(kev: boolean, epss: number | null): number {
  if (kev) return 1;
  if (epss === null || epss === undefined) return 0.35;
  if (epss >= 0.5) return 0.9;
  if (epss >= 0.1) return 0.7;
  if (epss >= 0.01) return 0.45;
  return 0.25;
}

export function riskScore(r: RiskInput): number {
  const impact = (typeof r.cvss === 'number' ? r.cvss : SEVERITY_IMPACT[r.severity ?? ''] ?? 5) / 10;
  const score = 100 * impact * likelihood(r.kev, r.epss) * (WEIGHT[r.criticality] ?? 0.7);
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function priorityOf(score: number, kev: boolean, criticality: string): Priority {
  let p: Priority = score >= 70 ? 'critical' : score >= 40 ? 'high' : score >= 20 ? 'medium' : 'low';
  if (kev && (p === 'medium' || p === 'low')) p = 'high';
  if (kev && criticality === 'high') p = 'critical';
  return p;
}

export function priorityRank(p: string | null | undefined): number {
  const i = PRIORITIES.indexOf(p as Priority);
  return i === -1 ? PRIORITIES.length : i;
}

/* CVSS → severity, for findings that only have a score. */
export function severityFromCvss(cvss: number | null): string | null {
  if (typeof cvss !== 'number') return null;
  if (cvss >= 9) return 'critical';
  if (cvss >= 7) return 'high';
  if (cvss >= 4) return 'medium';
  return 'low';
}
