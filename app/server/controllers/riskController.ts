import type express from 'express';
import { notFound, tenantOf } from '../lib/http';
import { findingRepository } from '../repositories/findingRepository';
import { intelRepository } from '../repositories/intelRepository';
import { audit } from '../services/logs/logStore';
import { assetRisks, rankedFindings, refreshFindings, type RankedFinding } from '../services/vuln/findings';
import { PRIORITIES } from '../services/vuln/risk';

const MAX_FINDINGS = 1000;
const refreshing = new Set<number>();

function finding(f: RankedFinding) {
  return {
    id: f.id,
    assetId: f.assetId,
    assetName: f.asset.name,
    assetCriticality: f.asset.criticality,
    vulnId: f.vulnId,
    cveId: f.cveId,
    technology: f.technology,
    version: f.version,
    fixedIn: f.fixedIn,
    sources: f.sources.split(','),
    severity: f.severity,
    cvss: f.cvss,
    kev: f.kev,
    kevDue: f.kevDue,
    kevRansomware: f.kevRansomware,
    epss: f.epss,
    epssPercentile: f.epssPercentile,
    score: f.score,
    priority: f.priority,
    url: f.url,
    firstSeenAt: f.firstSeenAt,
  };
}

export const riskController = {
  /* Assets with open findings, riskiest first, plus company totals. */
  overview(req: express.Request, res: express.Response) {
    const ranked = rankedFindings(findingRepository.open(tenantOf(req)));
    const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, ranked.filter((f) => f.priority === p).length]));
    res.json({
      summary: {
        findings: ranked.length,
        assets: new Set(ranked.map((f) => f.assetId)).size,
        kev: ranked.filter((f) => f.kev).length,
        kevAssets: new Set(ranked.filter((f) => f.kev).map((f) => f.assetId)).size,
        byPriority,
      },
      intel: intelRepository.kevStatus(),
      refreshing: refreshing.has(tenantOf(req)),
      assets: assetRisks(ranked).slice(0, 500),
    });
  },

  /* Open findings, riskiest first; ?assetId= narrows to one asset,
     ?priority= to one band, ?kev=1 to actively exploited ones. */
  findings(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const assetId = req.query.assetId === undefined ? undefined : Number(req.query.assetId);
    if (assetId !== undefined && (!Number.isInteger(assetId) || assetId <= 0)) throw notFound('Asset not found');
    let list = rankedFindings(findingRepository.open(tid, assetId));
    const priority = typeof req.query.priority === 'string' ? req.query.priority : '';
    if ((PRIORITIES as string[]).includes(priority)) list = list.filter((f) => f.priority === priority);
    if (req.query.kev === '1' || req.query.kev === 'true') list = list.filter((f) => f.kev);
    res.json({ total: list.length, findings: list.slice(0, MAX_FINDINGS).map(finding) });
  },

  /* Recompute now instead of waiting for the hourly job. */
  refresh(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    if (!refreshing.has(tid)) {
      refreshing.add(tid);
      setImmediate(() => {
        refreshFindings(tid)
          .then((r) => audit({ action: 'risk.refresh', detail: `open=${r.open} added=${r.added} resolved=${r.resolved}`, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null }))
          .catch((err) => console.error('[RISK] manual refresh failed:', err))
          .finally(() => refreshing.delete(tid));
      });
    }
    res.status(202).json({ started: true });
  },
};
