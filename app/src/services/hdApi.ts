/* Client for the multitenant endpoints (auth, company settings, channels,
   users, companies). Same-origin cookie session + CSRF header on writes. */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ErrorBody = Record<string, any>;

export class ApiError extends Error {
  status: number;
  data: ErrorBody;
  constructor(message: string, status: number, data: ErrorBody) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function call<T>(method: string, url: string, body?: unknown, opts: { raw?: string; contentType?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['X-Requested-With'] = 'cyberpulse';
  let payload: BodyInit | undefined;
  if (opts.raw !== undefined) {
    payload = opts.raw;
    headers['Content-Type'] = opts.contentType ?? 'text/plain';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data?.error || data?.detail || `Request failed (${res.status})`, res.status, data);
  return data as T;
}

/* ------------------------------------------------------------------ */
/*  Auth                                                               */
/* ------------------------------------------------------------------ */

/* Mirrors server/shared/permissions.ts; the server enforces it, the UI only
   hides what would be refused. */
export type Role = 'superadmin' | 'support' | 'admin' | 'operator' | 'member';
export type CompanyRole = 'admin' | 'operator' | 'member';
export const COMPANY_ROLES: CompanyRole[] = ['admin', 'operator', 'member'];
export type Permission =
  | 'platform.tenants' | 'platform.feeds' | 'platform.logs' | 'platform.switchTenant' | 'platform.users'
  | 'inventory.read' | 'inventory.write' | 'channels.read' | 'channels.run' | 'channels.manage'
  | 'settings.manage' | 'agents.tokens' | 'users.manage' | 'content.generate'
  | 'linkedin.connect' | 'linkedin.approve' | 'integrations.github' | 'risk.accept';

/* Mirrors server/shared/plans.ts. */
export type Plan = 'free' | 'full';
export type PlanFeature = 'agents' | 'github' | 'external' | 'sla' | 'linkedin' | 'ai';
export type PlanLimit = 'assets' | 'stack' | 'channels' | 'usersPerRole';

export interface Me {
  user: { id: number; username: string; displayName: string | null; role: Role; totpEnabled: boolean; email: string | null };
  permissions: Permission[];
  tenants: Array<{ id: number; name: string; active: boolean }>;
  activeTenant: null | {
    id: number;
    name: string;
    language: 'es' | 'en';
    timezone: string;
    aiProvider: 'none' | 'anthropic' | 'openai';
    aiConfigured: boolean;
    plan: Plan;
    features: PlanFeature[];
    limits: Record<PlanLimit, number | null>;
  };
}

export const authApi = {
  me: () => call<Me>('GET', '/api/auth/me'),
  login: (username: string, password: string, totp?: string) =>
    call<{ ok: true }>('POST', '/api/auth/login', { username, password, totp }),
  logout: () => call<{ ok: true }>('POST', '/api/auth/logout'),
  options: () => call<{ signup: boolean; recovery: boolean; sso?: boolean }>('GET', '/api/auth/options'),
  signup: (b: { company: string; name: string; email: string; password: string; language: string; website: string }) =>
    call<{ ok: true }>('POST', '/api/auth/signup', b),
  resendVerification: (email: string) => call<{ ok: true }>('POST', '/api/auth/resend-verification', { email }),
  verify: (token: string) => call<{ ok: true; kind: 'signup' | 'email' }>('POST', '/api/auth/verify', { token }),
  forgot: (email: string) => call<{ ok: true }>('POST', '/api/auth/forgot', { email }),
  reset: (token: string, password: string) => call<{ ok: true }>('POST', '/api/auth/reset', { token, password }),
  changeEmail: (email: string, currentPassword: string) => call<{ ok: true }>('POST', '/api/auth/email', { email, currentPassword }),
  setActiveTenant: (tenantId: number | null) => call<{ ok: true }>('POST', '/api/auth/active-tenant', { tenantId }),
  changePassword: (currentPassword: string, newPassword: string) =>
    call<{ ok: true }>('POST', '/api/auth/password', { currentPassword, newPassword }),
  totpSetup: () => call<{ secret: string; uri: string; qr: string }>('POST', '/api/auth/totp/setup'),
  totpEnable: (code: string) => call<{ ok: true }>('POST', '/api/auth/totp/enable', { code }),
  totpDisable: (password: string) => call<{ ok: true }>('POST', '/api/auth/totp/disable', { password }),
};

/* ------------------------------------------------------------------ */
/*  Tech stack CSV                                                     */
/* ------------------------------------------------------------------ */

export interface ImportSummary {
  dryRun: boolean;
  assetLinksToExisting?: number;
  assetsToCreate?: string[];
  assetsToCreateCount?: number;
  assetsCreated?: number;
  mode: 'append' | 'replace';
  valid: number;
  toInsert: number;
  alreadyPresent: number;
  duplicatesInFile: number;
  errors: Array<{ line: number; message: string }>;
  errorCount: number;
  willRemove: number;
  preview?: Array<{ technology: string; version?: string; vendor?: string; category?: string; assets?: string[] }>;
  imported?: number;
}

/* ------------------------------------------------------------------ */
/*  Assets                                                             */
/* ------------------------------------------------------------------ */

export const ASSET_TYPES = ['server', 'workstation', 'laptop', 'network', 'firewall', 'cloud', 'saas', 'application', 'database', 'mobile', 'iot', 'identity', 'monitoring', 'cicd', 'automation', 'siem', 'vpn', 'dns', 'proxy', 'security', 'container', 'repository', 'other'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];
export const ASSET_CRITICALITIES = ['high', 'medium', 'low'] as const;

export interface Asset {
  id: number;
  name: string;
  type: AssetType;
  criticality: 'low' | 'medium' | 'high';
  environment?: string;
  hostname?: string;
  ip?: string;
  brand?: string;
  model?: string;
  owner?: string;
  notes?: string;
  stackItemIds: number[];
  /* Kept up to date by an inventory agent; containers point to their host. */
  agent?: boolean;
  parentAssetId?: number;
  osName?: string;
  lastReportAt?: string;
  /* Retired (dado de baja): by a username, or 'agent' (its container is gone). */
  retiredAt?: string;
  retiredReason?: string;
  retiredBy?: string;
  /* stack row id → version installed on this asset (absent = the row's). */
  stackVersions?: Record<number, string>;
}

export type AssetInput = Omit<Asset, 'id' | 'stackItemIds' | 'stackVersions' | 'agent' | 'parentAssetId' | 'osName' | 'lastReportAt' | 'retiredAt' | 'retiredReason' | 'retiredBy'> & {
  stackItemIds?: number[];
  stackVersions?: Record<number, string | null>;
};

export const assetApi = {
  list: () => call<{ assets: Asset[] }>('GET', '/api/assets').then((r) => r.assets),
  create: (a: AssetInput) => call<{ item: Asset }>('POST', '/api/assets', a).then((r) => r.item),
  update: (id: number, a: AssetInput) => call<{ item: Asset }>('PUT', `/api/assets/${id}`, a).then((r) => r.item),
  remove: (id: number) => call<{ success: true }>('DELETE', `/api/assets/${id}`),
  retire: (id: number, reason: string) => call<{ retired: number; findingsResolved: number; item: Asset }>('POST', `/api/assets/${id}/retire`, { reason }),
  reactivate: (id: number) => call<{ item: Asset }>('POST', `/api/assets/${id}/reactivate`).then((r) => r.item),
  duplicates: () => call<{ pairs: AssetDuplicate[] }>('GET', '/api/assets/duplicates').then((r) => r.pairs),
  mergePreview: (targetId: number, sourceIds: number[]) =>
    call<{ values: AssetMergeValues }>('POST', '/api/assets/merge', { targetId, sourceIds, preview: true }).then((r) => r.values),
  merge: (targetId: number, sourceIds: number[], values: Partial<AssetMergeValues>) =>
    call<{ item: Asset }>('POST', '/api/assets/merge', { targetId, sourceIds, values }).then((r) => r.item),
  importCsv: (csv: string, mode: 'merge' | 'replace', dryRun: boolean) =>
    call<AssetImportSummary>('POST', `/api/assets/import?mode=${mode}&dryRun=${dryRun}`, undefined, { raw: csv, contentType: 'text/csv' }),
};

export interface AssetDuplicate {
  ids: [number, number];
  reason: 'same-hostname' | 'name-is-hostname' | 'notes-mention-container' | 'similar-name';
}

export const MERGE_FIELDS = ['name', 'type', 'criticality', 'environment', 'hostname', 'ip', 'brand', 'model', 'owner', 'notes'] as const;
export type AssetMergeValues = Record<(typeof MERGE_FIELDS)[number], string | null>;

export interface AssetImportSummary {
  dryRun: boolean;
  mode: 'merge' | 'replace';
  valid: number;
  toCreate: number;
  toUpdate: number;
  toDelete: number;
  deleteNames: string[];
  duplicatesInFile: number;
  columns: string[];
  unknownTechnologies: string[];
  errors: Array<{ line: number; message: string }>;
  errorCount: number;
  preview?: Array<{
    name: string; action: 'create' | 'update'; type?: AssetType; criticality?: 'low' | 'medium' | 'high';
    hostname?: string | null; ip?: string | null; brand?: string | null; model?: string | null; technologies?: string[];
  }>;
  created?: number;
  updated?: number;
  deleted?: number;
}

export const stackApi = {
  importCsv: (csv: string, mode: 'append' | 'replace', dryRun: boolean) =>
    call<ImportSummary>('POST', `/api/tech-stack/import?mode=${mode}&dryRun=${dryRun}`, undefined, { raw: csv, contentType: 'text/csv' }),
};

/* ------------------------------------------------------------------ */
/*  Company settings                                                   */
/* ------------------------------------------------------------------ */

export interface TenantSettings {
  id: number;
  name: string;
  language: 'es' | 'en';
  timezone: string;
  ai: { provider: 'none' | 'anthropic' | 'openai'; model: string; baseUrl: string; keySet: boolean; keyHint: string };
  options: { anthropicModels: string[]; defaultOpenAiModel: string };
}

export interface TenantSettingsUpdate {
  language?: string;
  timezone?: string;
  ai?: { provider?: string; model?: string; baseUrl?: string; apiKey?: string };
}

export const settingsApi = {
  get: () => call<TenantSettings>('GET', '/api/tenant/settings'),
  update: (u: TenantSettingsUpdate) => call<TenantSettings>('PUT', '/api/tenant/settings', u),
  testAi: () => call<{ ok: true; provider: string; model: string; reply: string }>('POST', '/api/tenant/ai/test'),
};

/* ------------------------------------------------------------------ */
/*  Channels                                                           */
/* ------------------------------------------------------------------ */

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface ChannelSchedule {
  type: 'interval' | 'weekly';
  intervalHours: number | null;
  timeOfDay: string | null;
  weekdays: number[];
}

export type ChannelType = 'slack' | 'rocketchat' | 'discord' | 'telegram' | 'email' | 'linkedin';
export type SmtpSecurity = 'tls' | 'starttls';

export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  fromAddress: string;
  fromName: string;
}

export interface LinkedInChannelSettings {
  /** 'member' or a Company Page URN. */
  author: string | null;
  format: string | null;
  tone: string | null;
  length: string | null;
  language: 'es' | 'en' | null;
  postsPerRun: number | null;
  maxPostsPerDay: number | null;
  requireApproval: boolean | null;
}

export interface Channel {
  id: number;
  name: string;
  type: ChannelType;
  webhookHint: string;
  /** Email channels only; the SMTP password is never returned. */
  email: { recipients: string[]; smtp: SmtpSettings & { passwordSet: boolean } } | null;
  /** Telegram channels only; the bot token is never returned. */
  telegram: { chatId: string; botId: string; tokenSet: true } | null;
  /** LinkedIn channels only. */
  linkedin: (LinkedInChannelSettings & { owner: { id: number; name: string } | null }) | null;
  active: boolean;
  schedule: ChannelSchedule;
  minSeverity: Severity;
  maxItems: number;
  useAi: boolean;
  /** Digest channels only (always false/null for LinkedIn). */
  includeAssets: boolean;
  minAssetCriticality: 'low' | 'medium' | 'high' | null;
  /* Only CVEs confirmed against installed versions (digest channels). */
  verifiedOnly: boolean;
  /* Digest channels: add the company's own findings; send KEV findings at once. */
  includeFindings: boolean;
  urgentKev: boolean;
  /* Email only: monthly risk report PDF; last month sent ('YYYY-MM'). */
  monthlyReport: boolean;
  reportSentMonth: string | null;
  /** Custom digest header; null = default. */
  header: string | null;
  /** Custom digest footer; null = default, '' = no footer. */
  footer: string | null;
  /** Email only: sanitised header HTML; null = default. */
  headerHtml: string | null;
  /** Email only: sanitised footer HTML; null = default, '' = none. */
  footerHtml: string | null;
  lastRunAt: string | null;
  lastSentAt: string | null;
  nextRunAt: string | null;
}

export interface ChannelInput {
  name: string;
  type: ChannelType;
  webhookUrl?: string;
  /** Telegram: empty botToken on update = keep the stored one. */
  telegram?: { botToken?: string; chatId: string };
  /** LinkedIn: setting the author makes the current user the publishing owner. */
  linkedin?: Partial<LinkedInChannelSettings> & { takeOver?: boolean };
  recipients?: string[];
  /** Empty password on update = keep the stored one. */
  smtp?: SmtpSettings & { password?: string };
  headerHtml?: string | null;
  footerHtml?: string | null;
  active: boolean;
  schedule: ChannelSchedule;
  minSeverity: Severity;
  maxItems: number;
  useAi: boolean;
  includeAssets?: boolean;
  minAssetCriticality?: 'low' | 'medium' | 'high' | null;
  verifiedOnly?: boolean;
  includeFindings?: boolean;
  urgentKev?: boolean;
  monthlyReport?: boolean;
  header?: string | null;
  footer?: string | null;
}

export interface Delivery {
  id: number;
  trigger: 'schedule' | 'manual' | 'monthly-report' | 'manual-report' | string;
  status: 'sent' | 'skipped' | 'error';
  articleCount: number;
  detail: string;
  createdAt: string;
}

export const channelsApi = {
  list: () => call<{ channels: Channel[] }>('GET', '/api/channels').then((r) => r.channels),
  create: (c: ChannelInput) => call<{ channel: Channel }>('POST', '/api/channels', c).then((r) => r.channel),
  update: (id: number, c: ChannelInput) => call<{ channel: Channel }>('PUT', `/api/channels/${id}`, c).then((r) => r.channel),
  remove: (id: number) => call<{ success: true }>('DELETE', `/api/channels/${id}`),
  test: (id: number) => call<{ ok: true }>('POST', `/api/channels/${id}/test`),
  run: (id: number) => call<{ status: string; articleCount: number; detail: string }>('POST', `/api/channels/${id}/run`),
  sendReport: (id: number) => call<{ status: string; articleCount: number; detail: string }>('POST', `/api/channels/${id}/report`),
  deliveries: (id: number) => call<{ deliveries: Delivery[] }>('GET', `/api/channels/${id}/deliveries`).then((r) => r.deliveries),
  previewEmail: (b: { header: string | null; headerHtml: string | null; footerHtml: string | null }) =>
    call<{ html: string }>('POST', '/api/channels/preview-email', b).then((r) => r.html),
};

/* ------------------------------------------------------------------ */
/*  Users (within the active company)                                  */
/* ------------------------------------------------------------------ */

export interface TenantUser {
  id: number;
  username: string;
  displayName: string | null;
  role: CompanyRole;
  active: boolean;
  totpEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export const usersApi = {
  list: () => call<{ users: TenantUser[] }>('GET', '/api/users').then((r) => r.users),
  create: (u: { username: string; password: string; role: CompanyRole; displayName?: string }) =>
    call<{ user: TenantUser }>('POST', '/api/users', u).then((r) => r.user),
  update: (id: number, u: Partial<{ role: CompanyRole; active: boolean; displayName: string; password: string; resetTotp: boolean }>) =>
    call<{ user: TenantUser }>('PATCH', `/api/users/${id}`, u).then((r) => r.user),
  remove: (id: number) => call<{ success: true }>('DELETE', `/api/users/${id}`),
};

/* ------------------------------------------------------------------ */
/*  Hacker-Do support accounts (superadmin)                            */
/* ------------------------------------------------------------------ */

export type SupportUser = Omit<TenantUser, 'role'> & { role: 'support' };

export const supportUsersApi = {
  list: () => call<{ users: SupportUser[] }>('GET', '/api/admin/users').then((r) => r.users),
  create: (u: { username: string; password: string; displayName?: string }) =>
    call<{ user: SupportUser }>('POST', '/api/admin/users', u).then((r) => r.user),
  update: (id: number, u: Partial<{ active: boolean; displayName: string; password: string; resetTotp: boolean }>) =>
    call<{ user: SupportUser }>('PATCH', `/api/admin/users/${id}`, u).then((r) => r.user),
  remove: (id: number) => call<{ success: true }>('DELETE', `/api/admin/users/${id}`),
};

/* ------------------------------------------------------------------ */
/*  Companies (superadmin)                                             */
/* ------------------------------------------------------------------ */

export interface TenantSummary {
  id: number;
  name: string;
  language: string;
  timezone: string;
  active: boolean;
  aiProvider: string;
  plan: Plan;
  createdAt: string;
  counts: { users: number; stack: number; channels: number };
}

export const adminApi = {
  list: () => call<{ tenants: TenantSummary[] }>('GET', '/api/admin/tenants').then((r) => r.tenants),
  create: (t: { name: string; language: string; timezone: string; plan?: Plan; admin?: { username: string; password: string; displayName?: string } }) =>
    call<{ tenant: TenantSummary }>('POST', '/api/admin/tenants', t).then((r) => r.tenant),
  update: (id: number, t: { name?: string; active?: boolean; plan?: Plan }) =>
    call<{ tenant: TenantSummary }>('PATCH', `/api/admin/tenants/${id}`, t).then((r) => r.tenant),
  remove: (id: number, confirmName: string) => call<{ success: true }>('DELETE', `/api/admin/tenants/${id}`, { confirmName }),
};

/* ------------------------------------------------------------------ */
/*  LinkedIn publishing (per user)                                     */
/* ------------------------------------------------------------------ */

export interface LinkedInOrganization {
  urn: string;
  name: string | null;
  role: string;
}

export interface LinkedInConnection {
  connected: boolean;
  expired: boolean;
  expiresAt: string | null;
}

/* 'main' = own profile (or both, with a single LinkedIn app); 'pages' = the
   separate Community Management app for Company Pages. */
export type LinkedInApp = 'main' | 'pages';

export interface LinkedInStatus {
  configured: boolean;
  /* The server can post as the member (main app). */
  memberPosting: boolean;
  /* Company Pages use their own app and connection (pagesConnection). */
  pagesApp: boolean;
  pagesConnection: LinkedInConnection | null;
  /* The server asks for Company Page permissions (Community Management). */
  orgPosting: boolean;
  connected: boolean;
  canPostAsMember: boolean;
  canPostAsOrganization: boolean;
  organizations: LinkedInOrganization[];
  expired: boolean;
  name: string | null;
  pictureUrl: string | null;
  expiresAt: string | null;
  maxChars: number;
}

export const linkedinApi = {
  status: () => call<LinkedInStatus>('GET', '/api/linkedin'),
  /* Full-page navigation: LinkedIn's consent screen, then back to the app. */
  connectUrl: (returnTo: 'generate' | 'account', app: LinkedInApp = 'main') => `/api/linkedin/connect?return=${returnTo}&app=${app}`,
  disconnect: (app: LinkedInApp = 'main') => call<{ success: true }>('DELETE', `/api/linkedin?app=${app}`),
  /* author: 'member' or a Page URN from status.organizations. */
  publish: (text: string, author: string) => call<{ urn: string; url: string }>('POST', '/api/linkedin/posts', { text, author }),
  refreshOrganizations: () => call<{ organizations: LinkedInOrganization[] }>('POST', '/api/linkedin/organizations/refresh'),
};

/* ------------------------------------------------------------------ */
/*  Application log (superadmin)                                       */
/* ------------------------------------------------------------------ */

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  ts: string;
  level: LogLevel;
  source: string;
  kind: 'app' | 'audit';
  message: string;
  userId: number | null;
  username: string | null;
  tenantId: number | null;
  ip: string | null;
}

export interface LogFilter {
  level?: LogLevel[];
  source?: string[];
  kind?: 'app' | 'audit' | '';
  q?: string;
  from?: string;
  to?: string;
}

export function logQuery(f: LogFilter, extra: Record<string, string | number | undefined> = {}): string {
  const p = new URLSearchParams();
  if (f.level?.length) p.set('level', f.level.join(','));
  if (f.source?.length) p.set('source', f.source.join(','));
  if (f.kind) p.set('kind', f.kind);
  if (f.q?.trim()) p.set('q', f.q.trim());
  if (f.from) p.set('from', f.from);
  if (f.to) p.set('to', f.to);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) p.set(k, String(v));
  return p.toString();
}

export const logsApi = {
  list: (f: LogFilter, page: { before?: number; after?: number; limit?: number } = {}) =>
    call<{ entries: LogEntry[]; hasMore: boolean; total: number }>('GET', `/api/admin/logs?${logQuery(f, page)}`),
  sources: () => call<{ sources: Array<{ source: string; n: number }> }>('GET', '/api/admin/logs/sources').then((r) => r.sources),
  exportUrl: (f: LogFilter) => `/api/admin/logs/export.txt?${logQuery(f)}`,
};

/* ------------------------------------------------------------------ */
/*  LinkedIn publishing queue                                          */
/* ------------------------------------------------------------------ */

export type QueueStatus = 'pending' | 'scheduled' | 'publishing' | 'published' | 'failed' | 'rejected' | 'cancelled';

export interface QueuedPost {
  id: number;
  status: QueueStatus;
  text: string;
  author: string;
  authorLabel: string | null;
  authorUser: string | null;
  channel: { id: number; name: string | null } | null;
  createdBy: string | null;
  articles: Array<{ id: number; title: string; url: string }>;
  /** UTC 'YYYY-MM-DD HH:MM:SS' */
  scheduledFor: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  publishedAt: string | null;
  url: string | null;
  error: string | null;
  createdAt: string;
}

export const linkedinQueueApi = {
  list: (statuses?: QueueStatus[]) =>
    call<{ posts: QueuedPost[]; canApprove: boolean }>('GET', `/api/linkedin/queue${statuses?.length ? `?status=${statuses.join(',')}` : ''}`),
  schedule: (p: { text: string; author: string; scheduledFor: string }) => call<{ post: QueuedPost }>('POST', '/api/linkedin/queue', p).then((r) => r.post),
  update: (id: number, p: { text?: string; scheduledFor?: string }) => call<{ post: QueuedPost }>('PUT', `/api/linkedin/queue/${id}`, p).then((r) => r.post),
  approve: (id: number, p: { text?: string; scheduledFor?: string } = {}) => call<{ post: QueuedPost }>('POST', `/api/linkedin/queue/${id}/approve`, p).then((r) => r.post),
  reject: (id: number) => call<{ post: QueuedPost }>('POST', `/api/linkedin/queue/${id}/reject`).then((r) => r.post),
  cancel: (id: number) => call<{ post: QueuedPost }>('POST', `/api/linkedin/queue/${id}/cancel`).then((r) => r.post),
};


/* ------------------------------------------------------------------ */
/*  Inventory agents                                                   */
/* ------------------------------------------------------------------ */

export interface InventoryToken {
  id: number;
  name: string;
  prefix: string;
  createdAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
}

export interface InventoryAgent {
  assetId: number;
  name: string;
  type: AssetType;
  parentAssetId: number | null;
  hostname: string | null;
  ip: string | null;
  osName: string | null;
  osVersion: string | null;
  agentVersion: string | null;
  lastReportAt: string | null;
  stale: boolean;
  retiredAt: string | null;
  technologies: number;
}

export const inventoryApi = {
  agents: () => call<{ agents: InventoryAgent[]; staleAfterDays: number }>('GET', '/api/inventory/agents'),
  tokens: () => call<{ tokens: InventoryToken[] }>('GET', '/api/inventory/tokens').then((r) => r.tokens),
  createToken: (name: string, expiresInDays: number) =>
    call<{ token: string; item: InventoryToken }>('POST', '/api/inventory/tokens', { name, expiresInDays }),
  revokeToken: (id: number) => call<{ success: true }>('DELETE', `/api/inventory/tokens/${id}`),
};

/* ------------------------------------------------------------------ */
/*  GitHub                                                             */
/* ------------------------------------------------------------------ */

export type GithubKind = 'pat' | 'app';

export interface GithubConnection {
  id: number;
  name: string;
  kind: GithubKind;
  owner: string | null;
  appId: string | null;
  installationId: string | null;
  includeForks: boolean;
  includeArchived: boolean;
  dependabot: boolean;
  status: 'never' | 'ok' | 'partial' | 'error';
  lastSyncAt: string | null;
  lastError: string | null;
  repoCount: number;
  syncing: boolean;
  createdAt: string | null;
}

export interface GithubConnectionInput {
  name: string;
  kind: GithubKind;
  owner?: string;
  /* Empty on edit = keep the stored secret. */
  token?: string;
  appId?: string;
  installationId?: string;
  privateKey?: string;
  includeForks: boolean;
  includeArchived: boolean;
  dependabot: boolean;
}

export interface GithubRepository {
  assetId: number;
  name: string;
  fullName: string | null;
  url: string | null;
  language: string | null;
  defaultBranch: string | null;
  criticality: 'low' | 'medium' | 'high';
  lastSyncAt: string | null;
  dependencies: number;
  alerts: Partial<Record<'critical' | 'high' | 'medium' | 'low' | 'unknown', number>>;
}

export interface GithubAlert {
  id: number;
  number: number;
  ghsaId: string | null;
  cveId: string | null;
  ecosystem: string | null;
  package: string | null;
  manifest: string | null;
  severity: string | null;
  relationship: string | null;
  summary: string | null;
  vulnerableRange: string | null;
  fixedIn: string | null;
  url: string | null;
  openedAt: string | null;
}

export const githubApi = {
  connections: () => call<{ connections: GithubConnection[] }>('GET', '/api/github/connections').then((r) => r.connections),
  create: (v: GithubConnectionInput) => call<{ item: GithubConnection; repositories: number }>('POST', '/api/github/connections', v),
  update: (id: number, v: GithubConnectionInput) => call<{ item: GithubConnection; repositories: number }>('PUT', `/api/github/connections/${id}`, v),
  remove: (id: number) => call<{ success: true }>('DELETE', `/api/github/connections/${id}`),
  sync: (id: number) => call<{ started: true }>('POST', `/api/github/connections/${id}/sync`),
  repositories: () => call<{ repositories: GithubRepository[] }>('GET', '/api/github/repositories').then((r) => r.repositories),
  alerts: (assetId: number) => call<{ alerts: GithubAlert[] }>('GET', `/api/github/repositories/${assetId}/alerts`).then((r) => r.alerts),
  ignore: (assetId: number) => call<{ success: true; fullName: string }>('POST', `/api/github/repositories/${assetId}/ignore`),
  ignored: () => call<{ ignored: Array<{ id: number; fullName: string; createdAt: string | null }> }>('GET', '/api/github/ignored').then((r) => r.ignored),
  restore: (id: number) => call<{ success: true }>('DELETE', `/api/github/ignored/${id}`),
};

/* ------------------------------------------------------------------ */
/*  Risk (findings on assets prioritised with KEV / EPSS)              */
/* ------------------------------------------------------------------ */

export type RiskPriority = 'critical' | 'high' | 'medium' | 'low';

export interface AssetRiskRow {
  asset: { id: number; name: string; type: string; criticality: 'low' | 'medium' | 'high'; hostname: string | null; ip: string | null; environment: string | null };
  score: number;
  priority: RiskPriority;
  findings: number;
  kev: number;
  byPriority: Record<RiskPriority, number>;
  top: { vulnId: string; technology: string | null; version: string | null; fixedIn: string | null; noFix: boolean; kev: boolean; epss: number | null; cvss: number | null; score: number } | null;
  overdue: number;
}

export type FindingStatus = 'open' | 'in_progress' | 'accepted' | 'false_positive';
export type FindingStatusFilter = 'active' | 'all' | FindingStatus;
export type SlaState = 'none' | 'ok' | 'soon' | 'overdue';

export interface SlaPolicy { kev: number | null; critical: number | null; high: number | null; medium: number | null; low: number | null }

export interface SlaMetrics {
  tracked: number;
  overdue: number;
  soon: number;
  withinSla: number | null;
  resolved: number;
  resolvedOnTime: number | null;
  mttrDays: number | null;
  mttrByPriority: Record<RiskPriority, number | null>;
  windowDays: number;
}

export interface RiskOverview {
  summary: {
    findings: number; assets: number; kev: number; kevAssets: number; byPriority: Record<RiskPriority, number>;
    byStatus: Record<FindingStatus, number>; unassigned: number;
  };
  hiddenNoFix: number;
  sla: { policy: SlaPolicy; metrics: SlaMetrics };
  intel: { count: number; updatedAt: string | null };
  refreshing: boolean;
  assets: AssetRiskRow[];
}

export interface RiskFinding {
  id: number;
  assetId: number;
  assetName: string;
  assetCriticality: string;
  vulnId: string;
  cveId: string | null;
  technology: string | null;
  version: string | null;
  fixedIn: string | null;
  /* The vendor (Ubuntu/Debian) has not released a fix yet; its rating. */
  noFix: boolean;
  vendorPriority: string | null;
  sources: string[];
  severity: string | null;
  cvss: number | null;
  kev: boolean;
  kevDue: string | null;
  kevRansomware: boolean;
  epss: number | null;
  epssPercentile: number | null;
  score: number;
  priority: RiskPriority;
  url: string | null;
  firstSeenAt: string;
  resolvedAt: string | null;
  status: FindingStatus;
  statusNote: string | null;
  acceptedUntil: string | null;
  statusChangedAt: string | null;
  assigneeId: number | null;
  slaDueAt: string | null;
  slaState: SlaState;
  slaDaysLeft: number | null;
}

export interface FindingChange {
  status?: FindingStatus;
  note?: string | null;
  acceptedUntil?: string | null;
  assigneeId?: number | null;
}

export interface FindingEvent {
  id: number;
  type: 'status' | 'assign' | 'resolved' | 'reappeared' | 'expired';
  fromValue: string | null;
  toValue: string | null;
  note: string | null;
  username: string | null;
  createdAt: string;
  vulnId?: string;
  assetName?: string;
}

export interface Assignee { id: number; username: string; displayName: string | null; role: Role }

export const riskApi = {
  overview: (q: { hideNoFix?: boolean } = {}) => call<RiskOverview>('GET', q.hideNoFix ? '/api/risk?fix=available' : '/api/risk'),
  findings: (q: { assetId?: number; priority?: RiskPriority; kev?: boolean; status?: FindingStatusFilter; assignee?: string; overdue?: boolean; fix?: 'available' | 'none' } = {}) => {
    const p = new URLSearchParams();
    if (q.assetId) p.set('assetId', String(q.assetId));
    if (q.priority) p.set('priority', q.priority);
    if (q.kev) p.set('kev', '1');
    if (q.status && q.status !== 'active') p.set('status', q.status);
    if (q.assignee) p.set('assignee', q.assignee);
    if (q.overdue) p.set('overdue', '1');
    if (q.fix) p.set('fix', q.fix);
    const qs = p.toString();
    return call<{ total: number; findings: RiskFinding[] }>('GET', `/api/risk/findings${qs ? `?${qs}` : ''}`);
  },
  refresh: () => call<{ started: true }>('POST', '/api/risk/refresh'),
  update: (id: number, change: FindingChange) => call<{ changed: number; ids: number[] }>('PATCH', `/api/risk/findings/${id}`, change),
  bulkUpdate: (ids: number[], change: FindingChange) => call<{ changed: number; ids: number[] }>('POST', '/api/risk/findings/bulk', { ids, ...change }),
  events: (id: number) => call<{ events: FindingEvent[] }>('GET', `/api/risk/findings/${id}/events`).then((r) => r.events),
  activity: () => call<{ events: FindingEvent[] }>('GET', '/api/risk/activity').then((r) => r.events),
  assignees: () => call<{ users: Assignee[] }>('GET', '/api/risk/assignees').then((r) => r.users),
  sla: () => call<{ policy: SlaPolicy; defaults: SlaPolicy }>('GET', '/api/risk/sla'),
  updateSla: (policy: SlaPolicy) => call<{ policy: SlaPolicy }>('PUT', '/api/risk/sla', policy),
  /* Plain GET with the session cookie: used as a download link. */
  reportUrl: (month: string) => `/api/risk/report?month=${encodeURIComponent(month)}`,
};

/* ------------------------------------------------------------------ */
/*  External attack surface                                            */
/* ------------------------------------------------------------------ */

export type ExtIssueKind =
  | 'takeover' | 'tls-expired' | 'tls-expiring' | 'tls-invalid' | 'no-https' | 'no-redirect' | 'no-hsts'
  | 'headers' | 'banner' | 'nonprod' | 'spf-missing' | 'spf-permissive' | 'dmarc-missing' | 'dmarc-none' | 'caa-missing';

export interface ExtIssue { kind: ExtIssueKind; host: string; severity: Severity; detail: string }

export interface ExtDomain {
  id: number;
  domain: string;
  verified: boolean;
  verifiedAt: string | null;
  record: string;
  assetId: number | null;
  lastCheckAt: string | null;
  lastError: string | null;
  checking: boolean;
  dns: { spf: string | null; dmarc: string | null; caa: boolean | null; error?: boolean } | null;
  issues: ExtIssue[];
  hosts: number;
  live: number;
}

export interface ExtHost {
  id: number;
  domainId: number;
  host: string;
  live: boolean;
  ips: string[];
  cname: string | null;
  private: boolean;
  tls: { validTo: string | null; issuer: string | null; authorized: boolean | null; protocol: string | null } | null;
  httpsStatus: number | null;
  httpStatus: number | null;
  redirectsToHttps: boolean;
  server: string | null;
  issues: ExtIssue[];
  firstSeenAt: string;
  lastCheckAt: string | null;
}

export const externalApi = {
  list: () => call<{ domains: ExtDomain[]; hosts: ExtHost[] }>('GET', '/api/external'),
  add: (domain: string) => call<{ item: ExtDomain }>('POST', '/api/external/domains', { domain }).then((r) => r.item),
  verify: (id: number) => call<{ result: 'verified' | 'missing' | 'dns-error'; item: ExtDomain }>('POST', `/api/external/domains/${id}/verify`),
  check: (id: number) => call<{ started: true }>('POST', `/api/external/domains/${id}/check`),
  remove: (id: number) => call<{ ok: true }>('DELETE', `/api/external/domains/${id}`),
};
