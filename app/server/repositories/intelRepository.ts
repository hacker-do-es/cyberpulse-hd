import { eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import { cveIntel, type CveIntelRow } from '../db/schema';
import type { EpssScore, KevEntry } from '../services/vuln/intel';

export const intelRepository = {
  kevCount(): number {
    return getDb().select({ n: sql<number>`count(*)` }).from(cveIntel).where(eq(cveIntel.kev, true)).get()?.n ?? 0;
  },

  /* The catalog as a whole: CVEs no longer listed lose the flag. */
  replaceKev(entries: KevEntry[], now: string): void {
    getDb().transaction((tx) => {
      tx.update(cveIntel).set({ kev: false, kevAdded: null, kevDue: null, kevRansomware: false, updatedAt: now })
        .where(eq(cveIntel.kev, true)).run();
      for (const e of entries) {
        const v = { kev: true, kevAdded: e.added, kevDue: e.due, kevRansomware: e.ransomware, updatedAt: now };
        tx.insert(cveIntel).values({ cveId: e.cveId, ...v })
          .onConflictDoUpdate({ target: cveIntel.cveId, set: v }).run();
      }
    });
  },

  /* Of `ids`, those never scored or scored before `cutoff`. */
  needingEpss(ids: string[], cutoff: string): string[] {
    const fresh = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of getDb().select({ id: cveIntel.cveId, at: cveIntel.epssAt }).from(cveIntel).where(inArray(cveIntel.cveId, chunk)).all()) {
        if (r.at && r.at >= cutoff) fresh.add(r.id);
      }
    }
    return ids.filter((id) => !fresh.has(id));
  },

  /* `asked` were all requested; the ones without a score keep a null score. */
  saveEpss(asked: string[], scores: EpssScore[], now: string): void {
    const byId = new Map(scores.map((s) => [s.cveId, s]));
    getDb().transaction((tx) => {
      for (const id of asked) {
        const s = byId.get(id);
        const v = { epss: s?.epss ?? null, epssPercentile: s?.percentile ?? null, epssAt: now, updatedAt: now };
        tx.insert(cveIntel).values({ cveId: id, ...v })
          .onConflictDoUpdate({ target: cveIntel.cveId, set: v }).run();
      }
    });
  },

  /* When the KEV catalog was last loaded, and its size. */
  kevStatus(): { count: number; updatedAt: string | null } {
    const r = getDb().select({ n: sql<number>`count(*)`, at: sql<string | null>`max(${cveIntel.updatedAt})` }).from(cveIntel).where(eq(cveIntel.kev, true)).get();
    return { count: r?.n ?? 0, updatedAt: r?.at ?? null };
  },

  getMany(ids: string[]): Map<string, CveIntelRow> {
    const out = new Map<string, CveIntelRow>();
    const unique = Array.from(new Set(ids));
    for (let i = 0; i < unique.length; i += 500) {
      for (const r of getDb().select().from(cveIntel).where(inArray(cveIntel.cveId, unique.slice(i, i + 500))).all()) out.set(r.cveId, r);
    }
    return out;
  },
};
