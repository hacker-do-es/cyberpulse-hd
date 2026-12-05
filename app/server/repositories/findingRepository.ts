import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import {
  assetFindings, assets, channelSentFindings, cveIntel, githubAlerts, stackItemAssets, techStack,
  type AssetFindingRow, type AssetRow, type CveIntelRow,
} from '../db/schema';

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

export const findingRepository = {
  /* Agent and repository packages with the CVEs OSV reported for them. */
  osvLinks(tenantId: number) {
    return getDb().select({
      assetId: stackItemAssets.assetId, technology: techStack.technology, stackVersion: techStack.version,
      version: stackItemAssets.version, package: stackItemAssets.package, osvCves: stackItemAssets.osvCves, osvCheckedAt: stackItemAssets.osvCheckedAt,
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
  apply(tenantId: number, drafts: FindingDraft[], now: string, unsettled: Set<number>): { added: number; resolved: number } {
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
          tx.update(assetFindings).set({ ...d, lastSeenAt: now, resolvedAt: null }).where(eq(assetFindings.id, prev.id)).run();
        } else {
          tx.insert(assetFindings).values({ ...d, tenantId, firstSeenAt: now, lastSeenAt: now }).run();
          added++;
        }
      }
      for (const [key, r] of existing) {
        if (seen.has(key) || r.resolvedAt || unsettled.has(r.assetId)) continue;
        tx.update(assetFindings).set({ resolvedAt: now }).where(eq(assetFindings.id, r.id)).run();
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

  /* For tests and the asset page: resolved ones too. */
  byIds(ids: number[]): AssetFindingRow[] {
    return ids.length ? getDb().select().from(assetFindings).where(inArray(assetFindings.id, ids)).all() : [];
  },
};
