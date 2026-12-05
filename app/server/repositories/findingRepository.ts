import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import {
  assetFindings, assets, channelSentFindings, cveIntel, findingEvents, githubAlerts, stackItemAssets, techStack, users,
  type AssetFindingRow, type AssetRow, type CveIntelRow, type FindingEventRow, type FindingEventType, type FindingStatus,
} from '../db/schema';

/* Statuses nobody has to act on: kept out of digests and alerts. */
export const SETTLED_STATUSES: FindingStatus[] = ['accepted', 'false_positive'];

export interface FindingEventDraft {
  findingId: number;
  type: FindingEventType;
  fromValue?: string | null;
  toValue?: string | null;
  note?: string | null;
  userId?: number | null;
  username?: string | null;
}

/* What a person may change on a finding (see riskController.update). */
export interface WorkflowChange {
  status?: FindingStatus;
  note?: string | null;
  acceptedUntil?: string | null;
  assigneeId?: number | null;
}

/* A finding as computed from the sources, before it is stored. */
export interface FindingDraft {
  assetId: number;
  vulnId: string;
  cveId: string | null;
  technology: string | null;
  version: string | null;
  sources: string;
  fixedIn: string | null;
  severity: string | null;
  cvss: number | null;
  url: string | null;
  /* No vendor fix yet (updating does not help), and the vendor's rating. */
  noFix: boolean;
  vendorPriority: string | null;
}

export type OpenFinding = AssetFindingRow & {
  asset: Pick<AssetRow, 'id' | 'name' | 'type' | 'criticality' | 'hostname' | 'ip' | 'environment'>;
  intel: Pick<CveIntelRow, 'kev' | 'kevAdded' | 'kevDue' | 'kevRansomware' | 'epss' | 'epssPercentile'> | null;
};

const assetCols = {
  id: assets.id, name: assets.name, type: assets.type, criticality: assets.criticality,
  hostname: assets.hostname, ip: assets.ip, environment: assets.environment,
};
const intelCols = {
  kev: cveIntel.kev, kevAdded: cveIntel.kevAdded, kevDue: cveIntel.kevDue, kevRansomware: cveIntel.kevRansomware,
  epss: cveIntel.epss, epssPercentile: cveIntel.epssPercentile,
};

function toOpen(r: { f: AssetFindingRow; asset: OpenFinding['asset']; intel: OpenFinding['intel'] }): OpenFinding {
  /* A left join without a match yields null (or all-null fields). */
  const i = r.intel;
  return { ...r.f, asset: r.asset, intel: i && i.kev !== null ? i : null };
}

/* Why a retired asset's findings resolved, for their history: "retired"
   (by a person, named) or "retired-agent" (container gone), and the reason. */
export interface RetiredInfo {
  by: string | null;
  reason: string | null;
}

export const findingRepository = {
  /* Agent and repository packages with the CVEs OSV reported for them. */
  osvLinks(tenantId: number) {
    return getDb().select({
      assetId: stackItemAssets.assetId, technology: techStack.technology, stackVersion: techStack.version,
      version: stackItemAssets.version, package: stackItemAssets.package, osvCves: stackItemAssets.osvCves, osvCheckedAt: stackItemAssets.osvCheckedAt,
      osvDetail: stackItemAssets.osvDetail,
    })
      .from(stackItemAssets)
      .innerJoin(techStack, eq(techStack.id, stackItemAssets.stackItemId))
      .innerJoin(assets, eq(assets.id, stackItemAssets.assetId))
      .where(and(eq(assets.tenantId, tenantId), sql`${stackItemAssets.package} IS NOT NULL`))
      .all();
  },

  dependabotAlerts(tenantId: number) {
    return getDb().select().from(githubAlerts).where(eq(githubAlerts.tenantId, tenantId)).all();
  },

  all(tenantId: number): AssetFindingRow[] {
    return getDb().select().from(assetFindings).where(eq(assetFindings.tenantId, tenantId)).all();
  },

  /* Stores the current findings: new ones are inserted, known ones updated
     (and reopened), open ones no longer found are resolved, except those of
     `unsettled` assets (data still being checked). */
  /* Retired assets of a company, with who retired them and why. */
  retiredAssets(tenantId: number): Map<number, RetiredInfo> {
    const rows = getDb().select({ id: assets.id, reason: assets.retiredReason, by: assets.retiredBy }).from(assets)
      .where(and(eq(assets.tenantId, tenantId), isNotNull(assets.retiredAt))).all();
    return new Map(rows.map((r) => [r.id, { by: r.by, reason: r.reason }]));
  },

  apply(tenantId: number, drafts: FindingDraft[], now: string, unsettled: Set<number>, retired: Map<number, RetiredInfo> = new Map()): { added: number; resolved: number } {
    let added = 0;
    let resolved = 0;
    getDb().transaction((tx) => {
      const existing = new Map(tx.select().from(assetFindings).where(eq(assetFindings.tenantId, tenantId)).all()
        .map((r) => [`${r.assetId}|${r.vulnId}`, r]));
      const seen = new Set<string>();
      for (const d of drafts) {
        const key = `${d.assetId}|${d.vulnId}`;
        seen.add(key);
        const prev = existing.get(key);
        if (prev) {
          /* Back after being resolved: whoever was on it has to look again
             (accepted risks and false positives keep their decision). */
          const reappeared = prev.resolvedAt !== null;
          const reset = reappeared && prev.status === 'in_progress';
          tx.update(assetFindings).set({
            ...d, lastSeenAt: now, resolvedAt: null,
            ...(reset ? { status: 'open' as const, statusChangedAt: now } : {}),
          }).where(eq(assetFindings.id, prev.id)).run();
          if (reappeared) {
            tx.insert(findingEvents).values({ tenantId, findingId: prev.id, type: 'reappeared', fromValue: prev.status, toValue: reset ? 'open' : prev.status, createdAt: now }).run();
          }
        } else {
          tx.insert(assetFindings).values({ ...d, tenantId, firstSeenAt: now, lastSeenAt: now }).run();
          added++;
        }
      }
      for (const [key, r] of existing) {
        if (seen.has(key) || r.resolvedAt || unsettled.has(r.assetId)) continue;
        tx.update(assetFindings).set({ resolvedAt: now }).where(eq(assetFindings.id, r.id)).run();
        const why = retired.get(r.assetId);
        tx.insert(findingEvents).values({
          tenantId, findingId: r.id, type: 'resolved', fromValue: r.status, createdAt: now,
          ...(why ? { toValue: why.by === 'agent' ? 'retired-agent' : 'retired', note: why.reason, username: why.by === 'agent' ? null : why.by } : {}),
        }).run();
        resolved++;
      }
    });
    return { added, resolved };
  },

  /* Open findings with their asset and threat intelligence. */
  open(tenantId: number, assetId?: number): OpenFinding[] {
    const where = assetId === undefined
      ? and(eq(assetFindings.tenantId, tenantId), isNull(assetFindings.resolvedAt))
      : and(eq(assetFindings.tenantId, tenantId), isNull(assetFindings.resolvedAt), eq(assetFindings.assetId, assetId));
    return getDb().select({ f: assetFindings, asset: assetCols, intel: intelCols })
      .from(assetFindings)
      .innerJoin(assets, eq(assets.id, assetFindings.assetId))
      .leftJoin(cveIntel, eq(cveIntel.cveId, assetFindings.cveId))
      .where(where)
      .all()
      .map(toOpen);
  },

  /* Open findings this channel has not delivered yet. */
  unsent(channelId: number, tenantId: number): OpenFinding[] {
    return getDb().select({ f: assetFindings, asset: assetCols, intel: intelCols })
      .from(assetFindings)
      .innerJoin(assets, eq(assets.id, assetFindings.assetId))
      .leftJoin(cveIntel, eq(cveIntel.cveId, assetFindings.cveId))
      .where(and(
        eq(assetFindings.tenantId, tenantId),
        isNull(assetFindings.resolvedAt),
        notInArray(assetFindings.status, SETTLED_STATUSES),
        sql`NOT EXISTS (SELECT 1 FROM ${channelSentFindings} s WHERE s.channel_id = ${channelId} AND s.finding_id = ${assetFindings.id})`,
      ))
      .all()
      .map(toOpen);
  },

  markSent(channelId: number, findingIds: number[]): void {
    if (!findingIds.length) return;
    getDb().transaction((tx) => {
      for (const id of findingIds) tx.insert(channelSentFindings).values({ channelId, findingId: id }).onConflictDoNothing().run();
    });
  },

  /* CVE ids of every open finding (all companies), for the intel job. */
  openCveIds(): string[] {
    return getDb().selectDistinct({ id: assetFindings.cveId }).from(assetFindings)
      .where(and(isNull(assetFindings.resolvedAt), sql`${assetFindings.cveId} IS NOT NULL`)).all()
      .map((r) => r.id!);
  },

  tenantsWithAssets(): number[] {
    return getDb().selectDistinct({ id: assets.tenantId }).from(assets).all().map((r) => r.id);
  },

  /* Findings the scans resolved since `since` (SQL UTC), for the SLA
     metrics; same shape as open(). */
  resolvedSince(tenantId: number, since: string): OpenFinding[] {
    return getDb().select({ f: assetFindings, asset: assetCols, intel: intelCols })
      .from(assetFindings)
      .innerJoin(assets, eq(assets.id, assetFindings.assetId))
      .leftJoin(cveIntel, eq(cveIntel.cveId, assetFindings.cveId))
      .where(and(eq(assetFindings.tenantId, tenantId), isNotNull(assetFindings.resolvedAt), gte(assetFindings.resolvedAt, since)))
      .all()
      .map(toOpen);
  },

  /* Every finding of the company, resolved ones included, with its asset
     and threat intelligence: the monthly report rebuilds past months from
     first_seen_at / resolved_at. */
  history(tenantId: number): OpenFinding[] {
    return getDb().select({ f: assetFindings, asset: assetCols, intel: intelCols })
      .from(assetFindings)
      .innerJoin(assets, eq(assets.id, assetFindings.assetId))
      .leftJoin(cveIntel, eq(cveIntel.cveId, assetFindings.cveId))
      .where(eq(assetFindings.tenantId, tenantId))
      .all()
      .map(toOpen);
  },

  /* Of `ids`, the ones that belong to the company. */
  ofTenant(tenantId: number, ids: number[]): AssetFindingRow[] {
    if (!ids.length) return [];
    return getDb().select().from(assetFindings).where(and(eq(assetFindings.tenantId, tenantId), inArray(assetFindings.id, ids))).all();
  },

  /* Applies a person's change to several findings, one event per field
     that actually changed. Returns how many findings changed. */
  updateWorkflow(tenantId: number, rows: AssetFindingRow[], change: WorkflowChange, who: { userId: number | null; username: string | null; assigneeName?: string | null }, now: string): number {
    let changed = 0;
    getDb().transaction((tx) => {
      for (const r of rows) {
        const set: Partial<AssetFindingRow> = {};
        const events: FindingEventDraft[] = [];
        if (change.status !== undefined) {
          const until = change.status === 'accepted' ? change.acceptedUntil ?? null : null;
          /* A new status starts without the old one's note unless given. */
          const note = change.note !== undefined ? change.note : change.status === r.status ? r.statusNote : null;
          if (change.status !== r.status || until !== r.acceptedUntil || note !== r.statusNote) {
            Object.assign(set, { status: change.status, acceptedUntil: until, statusNote: note, statusChangedAt: now });
            events.push({ findingId: r.id, type: 'status', fromValue: r.status, toValue: until ? `${change.status} (${until})` : change.status, note: change.note ?? null });
          }
        }
        if (change.assigneeId !== undefined && change.assigneeId !== r.assigneeId) {
          set.assigneeId = change.assigneeId;
          events.push({ findingId: r.id, type: 'assign', fromValue: r.assigneeId === null ? null : String(r.assigneeId), toValue: change.assigneeId === null ? null : (who.assigneeName ?? String(change.assigneeId)) });
        }
        if (!events.length) continue;
        tx.update(assetFindings).set(set).where(and(eq(assetFindings.id, r.id), eq(assetFindings.tenantId, tenantId))).run();
        for (const e of events) tx.insert(findingEvents).values({ ...e, tenantId, userId: who.userId, username: who.username, createdAt: now }).run();
        changed++;
      }
    });
    return changed;
  },

  /* Accepted risks whose date has passed go back to open. */
  expireAccepted(now: string): number {
    const today = now.slice(0, 10);
    const due = getDb().select().from(assetFindings)
      .where(and(eq(assetFindings.status, 'accepted'), isNotNull(assetFindings.acceptedUntil), lt(assetFindings.acceptedUntil, today))).all();
    if (!due.length) return 0;
    getDb().transaction((tx) => {
      for (const r of due) {
        tx.update(assetFindings).set({ status: 'open', acceptedUntil: null, statusChangedAt: now }).where(eq(assetFindings.id, r.id)).run();
        tx.insert(findingEvents).values({ tenantId: r.tenantId, findingId: r.id, type: 'expired', fromValue: `accepted (${r.acceptedUntil})`, toValue: 'open', note: r.statusNote, createdAt: now }).run();
      }
    });
    return due.length;
  },

  /* A finding's history, oldest first. */
  events(tenantId: number, findingId: number): FindingEventRow[] {
    return getDb().select().from(findingEvents)
      .where(and(eq(findingEvents.tenantId, tenantId), eq(findingEvents.findingId, findingId)))
      .orderBy(asc(findingEvents.createdAt), asc(findingEvents.id)).all();
  },

  /* The latest changes made by people, for the Risk tab. */
  recentEvents(tenantId: number, limit = 50) {
    return getDb().select({ e: findingEvents, vulnId: assetFindings.vulnId, assetName: assets.name })
      .from(findingEvents)
      .innerJoin(assetFindings, eq(assetFindings.id, findingEvents.findingId))
      .innerJoin(assets, eq(assets.id, assetFindings.assetId))
      .where(and(eq(findingEvents.tenantId, tenantId), inArray(findingEvents.type, ['status', 'assign', 'expired'])))
      .orderBy(desc(findingEvents.createdAt), desc(findingEvents.id)).limit(limit).all();
  },

  /* Active users of the company findings can be assigned to. */
  assignees(tenantId: number) {
    return getDb().select({ id: users.id, username: users.username, displayName: users.displayName, role: users.role })
      .from(users).where(and(eq(users.tenantId, tenantId), eq(users.active, true))).orderBy(asc(users.username)).all();
  },

  /* For tests and the asset page: resolved ones too. */
  byIds(ids: number[]): AssetFindingRow[] {
    return ids.length ? getDb().select().from(assetFindings).where(inArray(assetFindings.id, ids)).all() : [];
  },
};
