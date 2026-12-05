import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { getDb } from '../db/client';
import { extDomains, extHosts, tenants, type ExtDomainRow, type ExtHostRow } from '../db/schema';

export const externalRepository = {
  domains(tenantId: number): ExtDomainRow[] {
    return getDb().select().from(extDomains).where(eq(extDomains.tenantId, tenantId)).orderBy(asc(extDomains.domain)).all();
  },

  domain(id: number, tenantId: number): ExtDomainRow | undefined {
    return getDb().select().from(extDomains).where(and(eq(extDomains.id, id), eq(extDomains.tenantId, tenantId))).get();
  },

  count(tenantId: number): number {
    return getDb().select({ id: extDomains.id }).from(extDomains).where(eq(extDomains.tenantId, tenantId)).all().length;
  },

  addDomain(tenantId: number, domain: string, token: string): ExtDomainRow {
    return getDb().insert(extDomains).values({ tenantId, domain, token }).returning().get();
  },

  updateDomain(id: number, values: Partial<Omit<ExtDomainRow, 'id' | 'tenantId' | 'domain'>>): void {
    getDb().update(extDomains).set(values).where(eq(extDomains.id, id)).run();
  },

  deleteDomain(id: number, tenantId: number): boolean {
    return getDb().delete(extDomains).where(and(eq(extDomains.id, id), eq(extDomains.tenantId, tenantId))).run().changes > 0;
  },

  /* Verified domains of active companies, for the daily check. */
  verifiedIds(): Array<{ id: number; tenantId: number }> {
    return getDb().select({ id: extDomains.id, tenantId: extDomains.tenantId }).from(extDomains)
      .innerJoin(tenants, eq(tenants.id, extDomains.tenantId))
      .where(and(isNotNull(extDomains.verifiedAt), eq(tenants.active, true)))
      .all();
  },

  byId(id: number): ExtDomainRow | undefined {
    return getDb().select().from(extDomains).where(eq(extDomains.id, id)).get();
  },

  hosts(domainId: number): ExtHostRow[] {
    return getDb().select().from(extHosts).where(eq(extHosts.domainId, domainId)).orderBy(asc(extHosts.host)).all();
  },

  hostsOfTenant(tenantId: number): ExtHostRow[] {
    return getDb().select().from(extHosts).where(eq(extHosts.tenantId, tenantId)).orderBy(asc(extHosts.host)).all();
  },

  /* New names are inserted, known ones marked seen. */
  upsertHosts(tenantId: number, domainId: number, names: string[], now: string): void {
    getDb().transaction((tx) => {
      for (const host of names) {
        tx.insert(extHosts).values({ tenantId, domainId, host, firstSeenAt: now, lastSeenAt: now })
          .onConflictDoUpdate({ target: [extHosts.domainId, extHosts.host], set: { lastSeenAt: now } }).run();
      }
    });
  },

  saveHost(id: number, live: boolean, state: unknown, now: string): void {
    getDb().update(extHosts).set({ live, state: JSON.stringify(state), lastCheckAt: now }).where(eq(extHosts.id, id)).run();
  },
};
