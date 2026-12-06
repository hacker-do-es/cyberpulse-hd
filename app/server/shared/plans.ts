/* What each plan includes. The single source of truth for the plan guards on
   the server and the locks in the UI, like permissions.ts is for roles.

   free  self-service: news and CVEs for the company's stack, a hand-kept
         inventory (capped), findings on it, one delivery channel and one
         user per company role.
   full  everything: inventory agents, GitHub, the external attack surface,
         the remediation SLA, LinkedIn, the company's own AI provider, and
         no caps. */

export const PLANS = ['free', 'full'] as const;
export type Plan = (typeof PLANS)[number];

export const PLAN_FEATURES = [
  'agents',    // inventory agents (tokens and reports)
  'github',    // GitHub connections and their sync
  'external',  // external attack surface (domains, hosts)
  'sla',       // remediation deadlines and their metrics
  'linkedin',  // LinkedIn publishing and its queue
  'ai',        // the company's own AI provider (generation)
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

export const PLAN_LIMITS = ['assets', 'stack', 'channels', 'usersPerRole'] as const;
export type PlanLimit = (typeof PLAN_LIMITS)[number];

/* null = no cap. Assets count those not retired. */
export const PLAN_RULES: Record<Plan, { features: readonly PlanFeature[]; limits: Record<PlanLimit, number | null> }> = {
  free: {
    features: [],
    limits: { assets: 25, stack: 50, channels: 1, usersPerRole: 1 },
  },
  full: {
    features: PLAN_FEATURES,
    limits: { assets: null, stack: null, channels: null, usersPerRole: null },
  },
};

export function isPlan(value: unknown): value is Plan {
  return typeof value === 'string' && (PLANS as readonly string[]).includes(value);
}

export function planHas(plan: Plan | null | undefined, feature: PlanFeature): boolean {
  return Boolean(plan && PLAN_RULES[plan]?.features.includes(feature));
}

export function planLimit(plan: Plan | null | undefined, limit: PlanLimit): number | null {
  return plan ? PLAN_RULES[plan]?.limits[limit] ?? null : null;
}
