import type express from 'express';
import { and, count, eq, isNull } from 'drizzle-orm';
import { getDb } from '../db/client';
import { assets, channels, techStack, tenants, users } from '../db/schema';
import { HttpError } from '../lib/http';
import { planHas, planLimit, type Plan, type PlanFeature, type PlanLimit } from '../shared/plans';
import type { Role } from '../shared/permissions';

/* Plan guards: the server side of shared/plans.ts. A refusal is a 403 with
   code PLAN_REQUIRED (the feature is not in the plan) or PLAN_LIMIT (a cap
   would be passed), so the UI can offer the upgrade instead of an error. */

export function tenantPlan(tenantId: number): Plan {
  const row = getDb().select({ plan: tenants.plan }).from(tenants).where(eq(tenants.id, tenantId)).get();
  /* A company that is gone has nothing to unlock. */
  return row?.plan ?? 'free';
}

export function tenantHas(tenantId: number, feature: PlanFeature): boolean {
  return planHas(tenantPlan(tenantId), feature);
}

export function planRequired(feature: PlanFeature): HttpError {
  return new HttpError(403, 'Your plan does not include this feature', { code: 'PLAN_REQUIRED', feature });
}

export function assertFeature(tenantId: number, feature: PlanFeature): void {
  if (!tenantHas(tenantId, feature)) throw planRequired(feature);
}

/* Route guard; goes after requireTenant (tenantCan). */
export function requireFeature(feature: PlanFeature): express.RequestHandler {
  return (req, res, next) => {
    const tid = req.auth?.tenantId;
    if (tid == null || !tenantHas(tid, feature)) {
      return res.status(403).json({ error: 'Your plan does not include this feature', code: 'PLAN_REQUIRED', feature });
    }
    next();
  };
}

/* What the company uses of each capped resource. */
export function usage(tenantId: number, limit: Exclude<PlanLimit, 'usersPerRole'>): number {
  const db = getDb();
  switch (limit) {
    case 'assets':
      return db.select({ n: count() }).from(assets).where(and(eq(assets.tenantId, tenantId), isNull(assets.retiredAt))).get()?.n ?? 0;
    case 'stack':
      return db.select({ n: count() }).from(techStack).where(eq(techStack.tenantId, tenantId)).get()?.n ?? 0;
    case 'channels':
      return db.select({ n: count() }).from(channels).where(eq(channels.tenantId, tenantId)).get()?.n ?? 0;
  }
}

export function usersWithRole(tenantId: number, role: Role, exceptUserId?: number): number {
  return getDb().select({ id: users.id }).from(users)
    .where(and(eq(users.tenantId, tenantId), eq(users.role, role)))
    .all().filter((u) => u.id !== exceptUserId).length;
}

function limitError(limit: PlanLimit, max: number, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(403, `Your plan allows up to ${max} ${LIMIT_NOUN[limit]}`, { code: 'PLAN_LIMIT', limit, max, ...extra });
}

const LIMIT_NOUN: Record<PlanLimit, string> = {
  assets: 'active assets', stack: 'technologies in the stack', channels: 'channels', usersPerRole: 'user per role',
};

/* Throws when `after` (the total once the change is saved) passes the cap.
   A company already over it (e.g. moved down from full) can still remove
   and edit; it only cannot grow. */
export function assertWithinLimit(tenantId: number, limit: Exclude<PlanLimit, 'usersPerRole'>, after: number): void {
  const max = planLimit(tenantPlan(tenantId), limit);
  if (max === null || after <= max) return;
  if (after <= usage(tenantId, limit)) return;
  throw limitError(limit, max, { after });
}

/* One more user with `role` (new, or an existing one changing role). */
export function assertRoleSeat(tenantId: number, role: Role, exceptUserId?: number): void {
  const max = planLimit(tenantPlan(tenantId), 'usersPerRole');
  if (max === null) return;
  if (usersWithRole(tenantId, role, exceptUserId) >= max) throw limitError('usersPerRole', max, { role });
}
