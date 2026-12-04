import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import { assets, githubAlerts, githubConnections, stackItemAssets, type GithubAlertRow, type GithubConnectionRow } from '../db/schema';

export type GithubConnectionValues = Omit<typeof githubConnections.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>;

export const githubRepository = {
  list(tenantId: number): GithubConnectionRow[] {
    return getDb().select().from(githubConnections)
      .where(eq(githubConnections.tenantId, tenantId))
      .orderBy(githubConnections.id).all();
  },

  all(): GithubConnectionRow[] {
    return getDb().select().from(githubConnections).orderBy(githubConnections.id).all();
  },

  get(id: number, tenantId?: number): GithubConnectionRow | undefined {
    return getDb().select().from(githubConnections)
      .where(tenantId === undefined ? eq(githubConnections.id, id) : and(eq(githubConnections.id, id), eq(githubConnections.tenantId, tenantId)))
      .get();
  },

  count(tenantId: number): number {
    return getDb().select({ n: sql<number>`count(*)` }).from(githubConnections).where(eq(githubConnections.tenantId, tenantId)).get()?.n ?? 0;
  },

  create(v: GithubConnectionValues): GithubConnectionRow {
    return getDb().insert(githubConnections).values(v).returning().get();
  },

  update(id: number, tenantId: number, v: Partial<GithubConnectionValues>): GithubConnectionRow | undefined {
    return getDb().update(githubConnections).set({ ...v, updatedAt: sql`CURRENT_TIMESTAMP` })
      .where(and(eq(githubConnections.id, id), eq(githubConnections.tenantId, tenantId)))
      .returning().get();
  },

  remove(id: number, tenantId: number): boolean {
    return getDb().delete(githubConnections)
      .where(and(eq(githubConnections.id, id), eq(githubConnections.tenantId, tenantId))).run().changes > 0;
  },

  saveSync(id: number, v: { status: string; lastError: string | null; repoCount: number }): void {
    getDb().update(githubConnections).set({ ...v, lastSyncAt: sql`CURRENT_TIMESTAMP` }).where(eq(githubConnections.id, id)).run();
  },

  /* Repository assets of a company, with their dependency count and open
     Dependabot alerts per severity. */
  repositories(tenantId: number) {
    const db = getDb();
    const rows = db.select().from(assets)
      .where(and(eq(assets.tenantId, tenantId), eq(assets.type, 'repository'), sql`${assets.agentId} LIKE 'github:%'`))
      .orderBy(sql`${assets.name} COLLATE NOCASE`).all();
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const deps = new Map<number, number>();
    for (const r of db.select({ assetId: stackItemAssets.assetId, n: sql<number>`count(*)` }).from(stackItemAssets)
      .where(and(inArray(stackItemAssets.assetId, ids), eq(stackItemAssets.source, 'github')))
      .groupBy(stackItemAssets.assetId).all()) deps.set(r.assetId, r.n);
    const alerts = new Map<number, Record<string, number>>();
    for (const r of db.select({ assetId: githubAlerts.assetId, severity: githubAlerts.severity, n: sql<number>`count(*)` }).from(githubAlerts)
      .where(inArray(githubAlerts.assetId, ids))
      .groupBy(githubAlerts.assetId, githubAlerts.severity).all()) {
      const m = alerts.get(r.assetId) ?? {};
      m[r.severity ?? 'unknown'] = r.n;
      alerts.set(r.assetId, m);
    }
    return rows.map((a) => ({ asset: a, dependencies: deps.get(a.id) ?? 0, alerts: alerts.get(a.id) ?? {} }));
  },

  alerts(tenantId: number, assetId: number): GithubAlertRow[] {
    return getDb().select().from(githubAlerts)
      .where(and(eq(githubAlerts.tenantId, tenantId), eq(githubAlerts.assetId, assetId)))
      .orderBy(sql`CASE ${githubAlerts.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`, desc(githubAlerts.number))
      .all();
  },
};
