import type express from 'express';
import { badRequest, forbidden, idParam, notFound, optStr, tenantOf } from '../lib/http';
import { FINDING_STATUSES, type FindingStatus } from '../db/schema';
import { findingRepository, type WorkflowChange } from '../repositories/findingRepository';
import { intelRepository } from '../repositories/intelRepository';
import { tenantRepository } from '../repositories/tenantRepository';
import { audit } from '../services/logs/logStore';
import { toSqlUtc } from '../services/schedule';
import {
  actionable, assetRisks, rankedFindings, refreshFindings, slaMetrics, withSla, type TrackedFinding,
} from '../services/vuln/findings';
import { PRIORITIES } from '../services/vuln/risk';
import { DEFAULT_SLA, parseSla, slaOf, type SlaPolicy } from '../services/vuln/sla';
import { can } from '../shared/permissions';
import { buildMonthlyReport, monthKey, monthOf, parseMonth } from '../services/report/monthly';
import { renderReportPdf } from '../services/report/pdf';
import { reportFilename } from '../useCases/sendMonthlyReports';

const MAX_FINDINGS = 1000;
const MAX_BULK = 500;
const MAX_ACCEPT_DAYS = 366;
const METRICS_WINDOW_DAYS = 90;
const refreshing = new Set<number>();

/* Status filter of the lists: "active" (default) = open + in progress. */
const STATUS_FILTERS = ['active', 'all', ...FINDING_STATUSES] as const;

function policyOf(tenantId: number): SlaPolicy {
  const t = tenantRepository.findById(tenantId);
  return t ? slaOf(t) : DEFAULT_SLA;
}

function finding(f: TrackedFinding) {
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
    noFix: f.noFix,
    vendorPriority: f.vendorPriority,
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
    resolvedAt: f.resolvedAt,
    status: f.status,
    statusNote: f.statusNote,
    acceptedUntil: f.acceptedUntil,
    statusChangedAt: f.statusChangedAt,
    assigneeId: f.assigneeId,
    slaDueAt: f.sla.dueAt ? toSqlUtc(f.sla.dueAt) : null,
    slaState: f.sla.state,
    slaDaysLeft: f.sla.daysLeft,
  };
}

const today = () => new Date().toISOString().slice(0, 10);

/* Validates a status / owner change. Returns the change, or throws. */
function parseChange(req: express.Request, tenantId: number): { change: WorkflowChange; assigneeName: string | null } {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const change: WorkflowChange = {};
  let assigneeName: string | null = null;
  if (b.status !== undefined) {
    if (!(FINDING_STATUSES as readonly string[]).includes(String(b.status))) throw badRequest('Invalid status');
    change.status = b.status as FindingStatus;
    const note = optStr(b.note, 1000);
    if (b.note !== undefined) change.note = note;
    if (change.status === 'accepted' || change.status === 'false_positive') {
      if (!note) throw badRequest(change.status === 'accepted' ? 'Accepting a risk needs a justification' : 'A false positive needs a reason');
    }
    if (change.status === 'accepted') {
      const until = typeof b.acceptedUntil === 'string' ? b.acceptedUntil.trim() : '';
      const max = new Date(Date.now() + MAX_ACCEPT_DAYS * 86_400_000).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(new Date(`${until}T00:00:00Z`).getTime())) throw badRequest('Accepting a risk needs an expiry date (YYYY-MM-DD)');
      if (until < today() || until > max) throw badRequest(`The expiry date must be between today and ${max}`);
      change.acceptedUntil = until;
    }
  }
  if (b.assigneeId !== undefined) {
    if (b.assigneeId === null || b.assigneeId === '') {
      change.assigneeId = null;
    } else {
      const id = Number(b.assigneeId);
      const user = findingRepository.assignees(tenantId).find((u) => u.id === id);
      if (!user) throw badRequest('That user cannot be assigned');
      change.assigneeId = id;
      assigneeName = user.username;
    }
  }
  if (change.status === undefined && change.assigneeId === undefined) throw badRequest('Nothing to change');
  return { change, assigneeName };
}

/* Accepting a risk, or undoing an accepted one, is an admin decision. */
function checkAccept(req: express.Request, rows: { status: string }[], change: WorkflowChange): void {
  if (change.status === undefined) return;
  const touchesAccepted = change.status === 'accepted' || rows.some((r) => r.status === 'accepted' && r.status !== change.status);
  if (touchesAccepted && !can(req.auth!.user.role, 'risk.accept')) throw forbidden('Only an admin can accept a risk or undo an accepted one');
}

function applyChange(req: express.Request, ids: number[]) {
  const tid = tenantOf(req);
  const rows = findingRepository.ofTenant(tid, ids);
  if (!rows.length) throw notFound('Finding not found');
  const { change, assigneeName } = parseChange(req, tid);
  checkAccept(req, rows, change);
  const who = { userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, assigneeName };
  const changed = findingRepository.updateWorkflow(tid, rows, change, who, toSqlUtc(new Date()));
  const what = [
    change.status ? `status=${change.status}${change.acceptedUntil ? ` until ${change.acceptedUntil}` : ''}` : '',
    change.assigneeId !== undefined ? `assignee=${assigneeName ?? 'none'}` : '',
  ].filter(Boolean).join(' ');
  const sample = rows.slice(0, 5).map((r) => `${r.vulnId}@${r.assetId}`).join(',');
  audit({ action: 'risk.finding.update', detail: `${what} findings=${rows.length} changed=${changed} [${sample}${rows.length > 5 ? ',…' : ''}]`, tenantId: tid, userId: who.userId, username: who.username, ip: req.ip ?? null });
  return { changed, ids: rows.map((r) => r.id) };
}

export const riskController = {
  /* Assets with findings to fix, riskiest first, plus company totals,
     remediation status and SLA metrics. ?fix=available leaves out the
     findings with no vendor fix yet from the totals and the assets (the
     SLA metrics keep counting them); hiddenNoFix says how many were left out. */
  overview(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const policy = policyOf(tid);
    const now = new Date();
    const hideNoFix = req.query.fix === 'available';
    const allUnresolved = rankedFindings(findingRepository.open(tid));
    const allTracked = withSla(actionable(allUnresolved), policy, now);
    const unresolved = hideNoFix ? allUnresolved.filter((f) => !f.noFix) : allUnresolved;
    const tracked = hideNoFix ? allTracked.filter((f) => !f.noFix) : allTracked;
    const since = toSqlUtc(new Date(now.getTime() - METRICS_WINDOW_DAYS * 86_400_000));
    const resolved = rankedFindings(findingRepository.resolvedSince(tid, since));
    const byPriority = Object.fromEntries(PRIORITIES.map((p) => [p, tracked.filter((f) => f.priority === p).length]));
    const byStatus = Object.fromEntries(FINDING_STATUSES.map((st) => [st, unresolved.filter((f) => f.status === st).length]));
    res.json({
      summary: {
        findings: tracked.length,
        assets: new Set(tracked.map((f) => f.assetId)).size,
        kev: tracked.filter((f) => f.kev).length,
        kevAssets: new Set(tracked.filter((f) => f.kev).map((f) => f.assetId)).size,
        byPriority,
        byStatus,
        unassigned: tracked.filter((f) => f.assigneeId === null).length,
      },
      hiddenNoFix: allTracked.length - tracked.length,
      sla: { policy, metrics: slaMetrics(allTracked, resolved, policy, METRICS_WINDOW_DAYS) },
      intel: intelRepository.kevStatus(),
      refreshing: refreshing.has(tid),
      assets: assetRisks(tracked).slice(0, 500).map((a) => ({
        ...a,
        overdue: tracked.filter((f) => f.assetId === a.asset.id && f.sla.state === 'overdue').length,
      })),
    });
  },

  /* Findings, riskiest first. Filters: ?assetId=, ?priority=, ?kev=1, ?fix=available|none,
     ?status=active|all|open|in_progress|accepted|false_positive,
     ?assignee=<id>|me|none, ?overdue=1. */
  findings(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const assetId = req.query.assetId === undefined ? undefined : Number(req.query.assetId);
    if (assetId !== undefined && (!Number.isInteger(assetId) || assetId <= 0)) throw notFound('Asset not found');
    const status = typeof req.query.status === 'string' && (STATUS_FILTERS as readonly string[]).includes(req.query.status) ? req.query.status : 'active';
    let list = withSla(rankedFindings(findingRepository.open(tid, assetId)), policyOf(tid));
    if (status === 'active') list = actionable(list);
    else if (status !== 'all') list = list.filter((f) => f.status === status);
    const priority = typeof req.query.priority === 'string' ? req.query.priority : '';
    if ((PRIORITIES as string[]).includes(priority)) list = list.filter((f) => f.priority === priority);
    if (req.query.kev === '1' || req.query.kev === 'true') list = list.filter((f) => f.kev);
    /* ?fix=available: what an update can fix; ?fix=none: no vendor fix yet. */
    if (req.query.fix === 'available') list = list.filter((f) => !f.noFix);
    else if (req.query.fix === 'none') list = list.filter((f) => f.noFix);
    if (req.query.overdue === '1' || req.query.overdue === 'true') list = list.filter((f) => f.sla.state === 'overdue');
    const assignee = typeof req.query.assignee === 'string' ? req.query.assignee : '';
    if (assignee === 'none') list = list.filter((f) => f.assigneeId === null);
    else if (assignee === 'me') list = list.filter((f) => f.assigneeId === req.auth?.user.id);
    else if (/^\d+$/.test(assignee)) list = list.filter((f) => f.assigneeId === Number(assignee));
    res.json({ total: list.length, findings: list.slice(0, MAX_FINDINGS).map(finding) });
  },

  /* PATCH one finding: { status?, note?, acceptedUntil?, assigneeId? }. */
  update(req: express.Request, res: express.Response) {
    const id = idParam(req);
    if (id <= 0) throw notFound('Finding not found');
    res.json(applyChange(req, [id]));
  },

  /* The same change on several findings: { ids: [...], ...change }. */
  bulkUpdate(req: express.Request, res: express.Response) {
    const raw = (req.body as { ids?: unknown })?.ids;
    if (!Array.isArray(raw) || raw.length === 0) throw badRequest('No findings selected');
    if (raw.length > MAX_BULK) throw badRequest(`At most ${MAX_BULK} findings at once`);
    const ids = Array.from(new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0)));
    res.json(applyChange(req, ids));
  },

  /* A finding's history (audit evidence). */
  events(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const id = idParam(req);
    if (id <= 0 || !findingRepository.ofTenant(tid, [id]).length) throw notFound('Finding not found');
    res.json({ events: findingRepository.events(tid, id) });
  },

  /* Latest status and owner changes across the company. */
  activity(req: express.Request, res: express.Response) {
    const rows = findingRepository.recentEvents(tenantOf(req), 50);
    res.json({ events: rows.map((r) => ({ ...r.e, vulnId: r.vulnId, assetName: r.assetName })) });
  },

  assignees(req: express.Request, res: express.Response) {
    res.json({ users: findingRepository.assignees(tenantOf(req)) });
  },

  getSla(req: express.Request, res: express.Response) {
    res.json({ policy: policyOf(tenantOf(req)), defaults: DEFAULT_SLA });
  },

  /* PUT { kev, critical, high, medium, low }: days, or null for none. */
  updateSla(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const policy = parseSla(req.body);
    if (typeof policy === 'string') throw badRequest(policy);
    tenantRepository.update(tid, {
      slaKevDays: policy.kev, slaCriticalDays: policy.critical, slaHighDays: policy.high, slaMediumDays: policy.medium, slaLowDays: policy.low,
    });
    audit({ action: 'risk.sla.update', detail: Object.entries(policy).map(([k, v]) => `${k}=${v ?? '-'}`).join(' '), tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    res.json({ policy });
  },

  /* GET ?month=YYYY-MM (default: the current month, so far): the monthly
     risk report as a PDF. Months after the current one are refused. */
  async report(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const tenant = tenantRepository.findById(tid);
    if (!tenant) throw notFound('Company not found');
    const now = new Date();
    const current = monthOf(now, tenant.timezone || 'Europe/Madrid');
    const month = req.query.month === undefined ? current : parseMonth(req.query.month);
    if (!month) throw badRequest('month must be YYYY-MM');
    if (monthKey(month) > monthKey(current)) throw badRequest('That month has not started yet');
    const pdf = await renderReportPdf(buildMonthlyReport(tenant, month, now));
    audit({ action: 'risk.report.download', detail: `month=${monthKey(month)} bytes=${pdf.length}`, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${reportFilename(tenant.name, monthKey(month), tenant.language)}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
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
