import { describe, expect, it } from 'vitest';
import { likelihood, priorityOf, riskScore, severityFromCvss } from '../services/vuln/risk';
import { parseEpss, parseKev } from '../services/vuln/intel';
import { exploitBadges, labelsFor } from '../services/digest';
import { deadline, parseSla, slaInfo } from '../services/vuln/sla';

describe('risk score', () => {
  it('weighs exploitation and asset criticality, not just CVSS', () => {
    /* A CVSS 9.8 nobody exploits ranks below an exploited 7.5. */
    const quiet = riskScore({ cvss: 9.8, severity: null, criticality: 'high', kev: false, epss: 0.001 });
    const exploited = riskScore({ cvss: 7.5, severity: null, criticality: 'high', kev: true, epss: null });
    expect(exploited).toBe(75);
    expect(quiet).toBeLessThan(exploited);
    expect(riskScore({ cvss: 7.5, severity: null, criticality: 'low', kev: true, epss: null })).toBe(30);
    expect(riskScore({ cvss: null, severity: 'critical', criticality: 'high', kev: false, epss: 0.6 })).toBe(86);
    expect(riskScore({ cvss: null, severity: null, criticality: 'medium', kev: false, epss: null })).toBe(12);
  });

  it('maps EPSS to likelihood in bands', () => {
    expect([likelihood(true, 0), likelihood(false, 0.5), likelihood(false, 0.1), likelihood(false, 0.01), likelihood(false, 0.001), likelihood(false, null)])
      .toEqual([1, 0.9, 0.7, 0.45, 0.25, 0.35]);
  });

  it('never ranks a KEV finding below high, and makes it critical on critical assets', () => {
    expect(priorityOf(30, true, 'low')).toBe('high');
    expect(priorityOf(52, true, 'high')).toBe('critical');
    expect(priorityOf(30, false, 'low')).toBe('medium');
    expect(priorityOf(10, false, 'high')).toBe('low');
    expect(priorityOf(70, false, 'medium')).toBe('critical');
  });

  it('derives a severity from CVSS', () => {
    expect([9.1, 7, 4, 3.9, null].map((c) => severityFromCvss(c))).toEqual(['critical', 'high', 'medium', 'low', null]);
  });
});

describe('threat intel feeds', () => {
  it('reads the CISA KEV catalog', () => {
    const k = parseKev({ vulnerabilities: [
      { cveID: 'CVE-2024-3400', dateAdded: '2024-04-12', dueDate: '2024-04-19', knownRansomwareCampaignUse: 'Known' },
      { cveID: 'cve-2026-139934', dateAdded: '2026-12-04', dueDate: 'soon', knownRansomwareCampaignUse: 'Unknown' },
      { cveID: 'not a cve' },
    ] });
    expect(k).toEqual([
      { cveId: 'CVE-2024-3400', added: '2024-04-12', due: '2024-04-19', ransomware: true },
      { cveId: 'CVE-2026-139934', added: '2026-12-04', due: null, ransomware: false },
    ]);
    expect(() => parseKev({ title: 'maintenance page' })).toThrow();
  });

  it('reads FIRST EPSS scores and drops bad values', () => {
    expect(parseEpss({ data: [
      { cve: 'CVE-2021-44228', epss: '0.999990000', percentile: '1.000000000', date: '2026-12-04' },
      { cve: 'CVE-2020-1', epss: '0.5' },
      { cve: 'CVE-2023-4863', epss: '7', percentile: '0.9' },
    ] })).toEqual([{ cveId: 'CVE-2021-44228', epss: 0.99999, percentile: 1, date: '2026-12-04' }]);
  });

  it('words the exploitation badges', () => {
    const es = labelsFor('es');
    expect(exploitBadges(es, true, true, 0.34, '2026-12-22')).toEqual(['Explotada activamente (CISA KEV)', 'usada en ransomware', 'CISA: corregir antes del 2026-12-22', 'EPSS 34%']);
    expect(exploitBadges(labelsFor('en'), false, false, 0.042, null)).toEqual(['EPSS 4.2%']);
    expect(exploitBadges(es, false, true, 0.005, '2026-01-01')).toEqual([]);
  });
});

describe('remediation SLA', () => {
  const policy = { kev: 7, critical: 15, high: 30, medium: 90, low: null };
  const base = { priority: 'critical' as const, kev: false, kevAdded: null, firstSeenAt: '2026-12-01 00:00:00', status: 'open', resolvedAt: null };

  it('gives each priority its deadline, and KEV its own clock from when CISA listed it', () => {
    expect(deadline(base, policy)!.due.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(deadline({ ...base, priority: 'low' }, policy)).toBeNull();
    /* Exploited since before we saw it: 7 days from first seen. */
    expect(deadline({ ...base, kev: true, kevAdded: '2025-01-01' }, policy)!.due.toISOString()).toBe('2026-12-08T00:00:00.000Z');
    /* Listed later: 7 days from the listing, unless the band is sooner. */
    expect(deadline({ ...base, priority: 'high', kev: true, kevAdded: '2026-12-20' }, policy)!.due.toISOString()).toBe('2026-12-27T00:00:00.000Z');
    expect(deadline({ ...base, kev: true, kevAdded: '2026-12-20' }, policy)!.due.toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(deadline({ ...base, priority: 'low', kev: true, kevAdded: null }, policy)!.due.toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });

  it('says ok, soon or overdue, and nothing for findings nobody has to fix', () => {
    const at = (d: string) => new Date(`${d}T12:00:00Z`);
    expect(slaInfo(base, policy, at('2026-12-05'))).toMatchObject({ state: 'ok', daysLeft: 10 });
    expect(slaInfo(base, policy, at('2026-12-14'))).toMatchObject({ state: 'soon', daysLeft: 1 });
    expect(slaInfo(base, policy, at('2026-12-18'))).toMatchObject({ state: 'overdue', daysLeft: -3 });
    expect(slaInfo({ ...base, status: 'in_progress' }, policy, at('2026-12-18')).state).toBe('overdue');
    for (const status of ['accepted', 'false_positive']) expect(slaInfo({ ...base, status }, policy, at('2026-12-18')).state).toBe('none');
    expect(slaInfo({ ...base, resolvedAt: '2026-12-10 00:00:00' }, policy, at('2026-12-18')).state).toBe('none');
  });

  it('validates the policy', () => {
    expect(parseSla({ kev: '7', critical: 15, high: 30, medium: 90, low: '' })).toEqual({ kev: 7, critical: 15, high: 30, medium: 90, low: null });
    expect(typeof parseSla({ kev: 1.5 })).toBe('string');
    expect(typeof parseSla({ critical: 0 })).toBe('string');
    expect(typeof parseSla({ high: 4000 })).toBe('string');
    expect(typeof parseSla(null)).toBe('string');
  });
});
