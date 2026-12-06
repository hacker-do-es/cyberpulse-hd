import { sql } from 'drizzle-orm';
import { ROLES, type Role } from '../shared/permissions';
import { PLANS } from '../shared/plans';
import { sqliteTable, integer, real, text, index, uniqueIndex, primaryKey, check, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

/* Single source of truth for the database structure. Changes here are turned
   into SQL migrations with `npm run db:generate` (drizzle-kit) and applied on
   startup by server/db/migrate.ts.

   Timestamps are stored as SQLite UTC text ("YYYY-MM-DD HH:MM:SS"), which is
   what CURRENT_TIMESTAMP and datetime() produce, so SQL comparisons and the
   scheduler's toSqlUtc() agree. */

const now = sql`CURRENT_TIMESTAMP`;

export const FINDING_STATUSES = ['open', 'in_progress', 'accepted', 'false_positive'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

/* ------------------------------------------------------------------ */
/*  Shared news corpus                                                 */
/* ------------------------------------------------------------------ */

export const articles = sqliteTable('articles', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  summary: text('summary'),
  source: text('source').notNull(),
  severity: text('severity').default('medium'),
  category: text('category').default('GENERAL'),
  publishedAt: text('published_at'),
  publishDate: text('publish_date'),
  readTime: text('read_time'),
  url: text('url').notNull().unique(),
  fetchedAt: text('fetched_at').default(now),
}, (t) => [
  index('idx_articles_source').on(t.source),
  index('idx_articles_fetched').on(t.fetchedAt),
  index('idx_articles_published').on(t.publishedAt),
  index('idx_articles_severity').on(t.severity),
]);

export const sources = sqliteTable('sources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  rssUrl: text('rss_url').notNull(),
  category: text('category').default('GENERAL'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  articleCount: integer('article_count').notNull().default(0),
  lastFetch: text('last_fetch'),
  custom: integer('custom', { mode: 'boolean' }).notNull().default(false),
});

export const fetchLog = sqliteTable('fetch_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  source: text('source'),
  articlesFound: integer('articles_found').notNull().default(0),
  articlesNew: integer('articles_new').notNull().default(0),
  error: text('error'),
  fetchedAt: text('fetched_at').default(now),
}, (t) => [index('idx_fetch_log_fetched').on(t.fetchedAt)]);

/* ------------------------------------------------------------------ */
/*  Companies, users, sessions                                         */
/* ------------------------------------------------------------------ */

export const AI_PROVIDERS = ['none', 'anthropic', 'openai'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const tenants = sqliteTable('tenants', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('Europe/Madrid'),
  language: text('language', { enum: ['en', 'es'] }).notNull().default('es'),
  aiProvider: text('ai_provider', { enum: AI_PROVIDERS }).notNull().default('none'),
  aiModel: text('ai_model'),
  aiKey: text('ai_key'),
  aiBaseUrl: text('ai_base_url'),
  /* Remediation SLA in days per risk priority (KEV has its own clock);
     null = no deadline for that band. See services/vuln/sla.ts. */
  slaKevDays: integer('sla_kev_days').default(7),
  slaCriticalDays: integer('sla_critical_days').default(15),
  slaHighDays: integer('sla_high_days').default(30),
  slaMediumDays: integer('sla_medium_days').default(90),
  slaLowDays: integer('sla_low_days'),
  /* What the company pays for (shared/plans.ts). Self-service sign-ups
     start on free; companies created by Hacker-Do choose. */
  plan: text('plan', { enum: PLANS }).notNull().default('free'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').default(now),
}, (t) => [
  /* Company names are unique regardless of case ("Acme" = "acme"). */
  uniqueIndex('tenants_name_nocase').on(sql`lower(${t.name})`),
  check('tenants_ai_provider_check', sql`${t.aiProvider} IN ('none', 'anthropic', 'openai')`),
  check('tenants_language_check', sql`${t.language} IN ('en', 'es')`),
  check('tenants_plan_check', sql`${t.plan} IN ('free', 'full')`),
]);

/* Roles and what each may do live in shared/permissions.ts. */
export { ROLES, type Role };

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
  username: text('username').notNull(),
  displayName: text('display_name'),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ROLES }).notNull(),
  totpSecret: text('totp_secret'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  totpLastStep: integer('totp_last_step'),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  failedLogins: integer('failed_logins').notNull().default(0),
  lockedUntil: text('locked_until'),
  lastLoginAt: text('last_login_at'),
  /* Verified address for password recovery (sign-ups use it as username).
     Set and unverified only on a self-service sign-up that has not clicked
     its link yet: such an account cannot log in. */
  email: text('email'),
  emailVerifiedAt: text('email_verified_at'),
  createdAt: text('created_at').default(now),
}, (t) => [
  /* Usernames are unique and matched regardless of case. */
  uniqueIndex('users_username_nocase').on(sql`lower(${t.username})`),
  uniqueIndex('users_email_nocase').on(sql`lower(${t.email})`),
  index('idx_users_tenant').on(t.tenantId),
  check('users_role_check', sql`${t.role} IN ('superadmin', 'support', 'admin', 'operator', 'member')`),
  /* Platform roles (superadmin, support) belong to no company; everyone else to exactly one. */
  check('users_tenant_check', sql`(${t.role} IN ('superadmin', 'support') AND ${t.tenantId} IS NULL) OR (${t.role} NOT IN ('superadmin', 'support') AND ${t.tenantId} IS NOT NULL)`),
]);

/* Single-use links sent by email: confirm a sign-up, reset a password,
   confirm a new address. Only the SHA-256 of the token is stored. */
export const AUTH_TOKEN_PURPOSES = ['verify', 'reset', 'email'] as const;
export type AuthTokenPurpose = (typeof AUTH_TOKEN_PURPOSES)[number];

export const authTokens = sqliteTable('auth_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  purpose: text('purpose', { enum: AUTH_TOKEN_PURPOSES }).notNull(),
  tokenHash: text('token_hash').notNull(),
  /* The address being confirmed (verify, email). */
  email: text('email'),
  expiresAt: text('expires_at').notNull(),
  usedAt: text('used_at'),
  createdAt: text('created_at').default(now),
}, (t) => [
  uniqueIndex('auth_tokens_hash').on(t.tokenHash),
  index('idx_auth_tokens_user').on(t.userId, t.purpose),
  check('auth_tokens_purpose_check', sql`${t.purpose} IN ('verify', 'reset', 'email')`),
]);

export const sessions = sqliteTable('sessions', {
  /* SHA-256 of the cookie token; the token itself is never stored. */
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  activeTenantId: integer('active_tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').default(now),
}, (t) => [
  index('idx_sessions_user').on(t.userId),
  index('idx_sessions_expires').on(t.expiresAt),
]);

/* ------------------------------------------------------------------ */
/*  Per-company data                                                   */
/* ------------------------------------------------------------------ */

export const techStack = sqliteTable('user_tech_stack', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  technology: text('technology').notNull(),
  version: text('version'),
  vendor: text('vendor'),
  category: text('category'),
  /* Optional "vendor:product" as CVE records name it (e.g. "f5:nginx"),
     for when the technology's name alone does not identify the product. */
  cpe: text('cpe'),
  createdAt: text('created_at').default(now),
}, (t) => [index('idx_tech_stack_tenant').on(t.tenantId)]);

/* Client assets (servers, firewalls, SaaS, apps…) per company. Stack rows
   link to the assets that run them, so a news match can say which of the
   client's assets it affects. Asset names are sensitive (they map the
   client's attack surface): they are never sent to the AI provider nor to
   LinkedIn, and digests only include them on channels that opt in. */
export const ASSET_TYPES = ['server', 'workstation', 'laptop', 'network', 'firewall', 'cloud', 'saas', 'application', 'database', 'mobile', 'iot', 'identity', 'monitoring', 'cicd', 'automation', 'siem', 'vpn', 'dns', 'proxy', 'security', 'container', 'repository', 'other'] as const;
export type AssetType = (typeof ASSET_TYPES)[number];
export const ASSET_CRITICALITIES = ['low', 'medium', 'high'] as const;
export type AssetCriticality = (typeof ASSET_CRITICALITIES)[number];

export const assets = sqliteTable('assets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: text('type', { enum: ASSET_TYPES }).notNull().default('other'),
  criticality: text('criticality', { enum: ASSET_CRITICALITIES }).notNull().default('medium'),
  environment: text('environment'),
  hostname: text('hostname'),
  ip: text('ip'),
  brand: text('brand'),
  model: text('model'),
  owner: text('owner'),
  notes: text('notes'),
  createdAt: text('created_at').default(now),
  updatedAt: text('updated_at').default(now),
  /* Inventory agent (F2): sha256 of the host's machine id, so a renamed
     host is still the same asset; what it last reported and when. */
  agentId: text('agent_id'),
  agentVersion: text('agent_version'),
  osName: text('os_name'),
  osVersion: text('os_version'),
  lastReportAt: text('last_report_at'),
  /* A container (or VM) reported by the agent of the host it runs on. */
  parentAssetId: integer('parent_asset_id').references((): AnySQLiteColumn => assets.id, { onDelete: 'set null' }),
  /* Retired (dado de baja): no longer exists, so its findings resolve and it
     drops out of news and digests; history is kept. By a person (username)
     or by the agent ('agent': a container missing from consecutive reports
     of its host). Cleared when the agent reports the asset again.
     missingReports = consecutive host reports without this container. */
  retiredAt: text('retired_at'),
  retiredReason: text('retired_reason'),
  retiredBy: text('retired_by'),
  missingReports: integer('missing_reports').notNull().default(0),
}, (t) => [
  uniqueIndex('idx_assets_tenant_agent').on(t.tenantId, t.agentId),
  uniqueIndex('idx_assets_tenant_name').on(t.tenantId, sql`${t.name} COLLATE NOCASE`),
  check('assets_type_check', sql`${t.type} IN ('server', 'workstation', 'laptop', 'network', 'firewall', 'cloud', 'saas', 'application', 'database', 'mobile', 'iot', 'identity', 'monitoring', 'cicd', 'automation', 'siem', 'vpn', 'dns', 'proxy', 'security', 'container', 'repository', 'other')`),
  check('assets_criticality_check', sql`${t.criticality} IN ('low', 'medium', 'high')`),
]);

/* Which assets run each stack row (many to many, same company). */
export const SOFTWARE_SOURCES = ['manual', 'csv', 'script', 'github'] as const;
export type SoftwareSource = (typeof SOFTWARE_SOURCES)[number];

/* Which assets run each stack row (many to many, same company), and the
   version installed on that asset. NULL version = the stack row's own. */
export const stackItemAssets = sqliteTable('stack_item_assets', {
  stackItemId: integer('stack_item_id').notNull().references(() => techStack.id, { onDelete: 'cascade' }),
  assetId: integer('asset_id').notNull().references(() => assets.id, { onDelete: 'cascade' }),
  version: text('version'),
  source: text('source').notNull().default('manual'),
  lastSeenAt: text('last_seen_at'),
  /* No default: SQLite cannot ADD COLUMN with CURRENT_TIMESTAMP; set by code. */
  updatedAt: text('updated_at'),
  /* Agent-reported distro package ("Debian:13|openssh" = OSV ecosystem and
     source package), checked against OSV, which knows the distro's
     backported fixes; osvCves = CVE ids OSV says affect this exact package
     version. missingCount = consecutive agent reports without it.
     osvDetail = what the distro tracker says of each of those CVEs:
     { "CVE-…": { fix: "<distro version>" | null, prio: "low" | … | null } },
     fix null = the distro has not released a fix yet. */
  package: text('package'),
  osvCves: text('osv_cves'),
  osvDetail: text('osv_detail'),
  osvCheckedAt: text('osv_checked_at'),
  missingCount: integer('missing_count').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.stackItemId, t.assetId] }),
  index('idx_stack_item_assets_asset').on(t.assetId),
]);

export const CHANNEL_TYPES = ['slack', 'rocketchat', 'email', 'telegram', 'discord', 'linkedin'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export const SCHEDULE_TYPES = ['interval', 'weekly'] as const;

export const channels = sqliteTable('channels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: text('type', { enum: CHANNEL_TYPES }).notNull(),
  /* Encrypted at rest (AES-256-GCM, see lib/crypto.ts). Slack/Rocket.Chat/
     Discord: the webhook URL. Email: JSON with the recipients and the
     channel's own SMTP settings, password included (services/mail/target.ts).
     Telegram: JSON {botToken, chatId} (services/webhooks/telegram.ts). */
  webhookUrl: text('webhook_url').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  scheduleType: text('schedule_type', { enum: SCHEDULE_TYPES }).notNull().default('weekly'),
  intervalHours: integer('interval_hours'),
  timeOfDay: text('time_of_day'),
  /* Comma-separated 0-6 (Sunday = 0). */
  weekdays: text('weekdays'),
  minSeverity: text('min_severity').notNull().default('medium'),
  maxItems: integer('max_items').notNull().default(15),
  useAi: integer('use_ai', { mode: 'boolean' }).notNull().default(true),
  /* NULL = default text; empty footer = no footer. */
  headerText: text('header_text'),
  footerText: text('footer_text'),
  /* Email only, sanitised HTML. NULL = default; empty footer = no footer. */
  headerHtml: text('header_html'),
  footerHtml: text('footer_html'),
  lastRunAt: text('last_run_at'),
  lastSentAt: text('last_sent_at'),
  nextRunAt: text('next_run_at'),
  createdAt: text('created_at').default(now),
  /* LinkedIn channels only: whose connection publishes, as whom
     ('member' or urn:li:organization:N), how posts are written, how many,
     and whether a person approves each post first. */
  liUserId: integer('li_user_id').references(() => users.id, { onDelete: 'set null' }),
  liAuthor: text('li_author'),
  postFormat: text('post_format'),
  postTone: text('post_tone'),
  postLength: text('post_length'),
  postLanguage: text('post_language'),
  postsPerRun: integer('posts_per_run'),
  maxPostsPerDay: integer('max_posts_per_day'),
  requireApproval: integer('require_approval', { mode: 'boolean' }),
  /* Digest channels only (never LinkedIn): list the affected assets under
     each news item, and optionally only send news that affects an asset at
     or above this criticality (NULL = any news matching the stack). */
  includeAssets: integer('include_assets', { mode: 'boolean' }).notNull().default(false),
  minAssetCriticality: text('min_asset_criticality'),
  /* Digest channels only: send just the news whose CVE is confirmed to
     affect the installed version of an asset or stack row. */
  verifiedOnly: integer('verified_only', { mode: 'boolean' }).notNull().default(true),
  /* Digest channels only: add the company's own open findings (CVEs on its
     assets, see assetFindings) not sent yet, and send right away (not on
     the schedule) any finding that is being actively exploited (CISA KEV). */
  includeFindings: integer('include_findings', { mode: 'boolean' }).notNull().default(false),
  urgentKev: integer('urgent_kev', { mode: 'boolean' }).notNull().default(false),
  /* Email channels only: on the 1st of each month send the previous
     month's risk report as a PDF (services/report); reportSentMonth
     ('YYYY-MM') is the last month sent, so a month goes out once. */
  monthlyReport: integer('monthly_report', { mode: 'boolean' }).notNull().default(false),
  reportSentMonth: text('report_sent_month'),
}, (t) => [
  index('idx_channels_tenant').on(t.tenantId),
  index('idx_channels_next_run').on(t.nextRunAt),
  check('channels_type_check', sql`${t.type} IN ('slack', 'rocketchat', 'email', 'telegram', 'discord', 'linkedin')`),
  check('channels_schedule_type_check', sql`${t.scheduleType} IN ('interval', 'weekly')`),
]);

export const DELIVERY_STATUSES = ['sent', 'skipped', 'error'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const deliveries = sqliteTable('deliveries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  channelId: integer('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  trigger: text('trigger').notNull().default('schedule'),
  status: text('status', { enum: DELIVERY_STATUSES }).notNull(),
  articleCount: integer('article_count').notNull().default(0),
  detail: text('detail'),
  createdAt: text('created_at').default(now),
}, (t) => [
  index('idx_deliveries_channel').on(t.channelId, t.createdAt),
  check('deliveries_status_check', sql`${t.status} IN ('sent', 'skipped', 'error')`),
]);

/* Which articles a channel already delivered, so none is ever repeated. */
export const channelSentArticles = sqliteTable('channel_sent_articles', {
  channelId: integer('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  articleId: integer('article_id').notNull(),
  sentAt: text('sent_at').default(now),
}, (t) => [
  primaryKey({ columns: [t.channelId, t.articleId] }),
  index('idx_channel_sent_at').on(t.sentAt),
]);

/* ------------------------------------------------------------------ */
/*  Row types                                                          */
/* ------------------------------------------------------------------ */

export type ArticleRow = typeof articles.$inferSelect;
export type NewArticle = typeof articles.$inferInsert;
export type SourceRow = typeof sources.$inferSelect;
export type TenantRow = typeof tenants.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type StackRow = typeof techStack.$inferSelect;
export type ChannelRow = typeof channels.$inferSelect;
export type AssetRow = typeof assets.$inferSelect;
export type NewChannel = typeof channels.$inferInsert;
export type DeliveryRow = typeof deliveries.$inferSelect;

/* ------------------------------------------------------------------ */
/*  LinkedIn publishing (per user)                                     */
/* ------------------------------------------------------------------ */

/* One connected LinkedIn member per CyberPulse user. The access token is
   encrypted at rest (lib/crypto.ts) and never returned by the API. */
export const linkedinAccounts = sqliteTable('linkedin_accounts', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  /* OpenID Connect `sub`: the member id used in urn:li:person:<id>. */
  memberId: text('member_id').notNull(),
  name: text('name'),
  pictureUrl: text('picture_url'),
  accessToken: text('access_token').notNull(),
  scope: text('scope'),
  expiresAt: text('expires_at').notNull(),
  connectedAt: text('connected_at').default(now),
  /* JSON [{urn,name,role}]: Company Pages the member can post as
     (Community Management only); null = not looked up. */
  organizations: text('organizations'),
});

export type LinkedinAccountRow = typeof linkedinAccounts.$inferSelect;

/* Second connection per user when Company Pages use their own LinkedIn app
   (Community Management only; see config.ts). Same shape as above. */
export const linkedinPageAccounts = sqliteTable('linkedin_page_accounts', {
  userId: integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  /* From the Page roles (that app has no OpenID); may be empty. */
  memberId: text('member_id').notNull(),
  name: text('name'),
  pictureUrl: text('picture_url'),
  accessToken: text('access_token').notNull(),
  scope: text('scope'),
  expiresAt: text('expires_at').notNull(),
  connectedAt: text('connected_at').default(now),
  organizations: text('organizations'),
});

/* Audit trail: who published what, from which company. */
export const linkedinPosts = sqliteTable('linkedin_posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tenantId: integer('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
  postUrn: text('post_urn').notNull(),
  /* urn:li:person:… or urn:li:organization:… (null on rows before 0003). */
  author: text('author'),
  chars: integer('chars').notNull(),
  createdAt: text('created_at').default(now),
}, (t) => [index('idx_linkedin_posts_user').on(t.userId, t.createdAt)]);

/* ------------------------------------------------------------------ */
/*  Application log (superadmin "Logs" tab)                            */
/* ------------------------------------------------------------------ */

/* Server log lines plus audit events, kept 14 days / 50k rows
   (services/logs/logStore.ts). Messages are redacted before insert. */
export const appLogs = sqliteTable('app_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /* ISO 8601 UTC with milliseconds, e.g. 2026-11-20T14:05:01.123Z */
  ts: text('ts').notNull(),
  level: text('level', { enum: ['info', 'warn', 'error'] }).notNull(),
  /* Leading [TAG] of the line (SCRAPER, DIGEST, ...), AUDIT, or APP. */
  source: text('source').notNull(),
  kind: text('kind', { enum: ['app', 'audit'] }).notNull(),
  message: text('message').notNull(),
  userId: integer('user_id'),
  username: text('username'),
  tenantId: integer('tenant_id'),
  ip: text('ip'),
}, (t) => [index('idx_app_logs_ts').on(t.ts), index('idx_app_logs_source').on(t.source, t.ts)]);

export type AppLogRow = typeof appLogs.$inferSelect;

/* ------------------------------------------------------------------ */
/*  LinkedIn publishing queue                                          */
/* ------------------------------------------------------------------ */

/* Posts waiting for approval or for their time, from a LinkedIn channel or
   scheduled by hand in Generate Post; published ones stay as history.
   pending → (approve) scheduled → publishing → published | failed;
   pending → rejected; pending/scheduled → cancelled. */
export const LINKEDIN_QUEUE_STATUSES = ['pending', 'scheduled', 'publishing', 'published', 'failed', 'rejected', 'cancelled'] as const;
export type LinkedinQueueStatus = (typeof LINKEDIN_QUEUE_STATUSES)[number];

export const linkedinQueue = sqliteTable('linkedin_queue', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  /* NULL for posts scheduled by hand. */
  channelId: integer('channel_id').references(() => channels.id, { onDelete: 'set null' }),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  /* Whose LinkedIn connection publishes it. */
  authorUserId: integer('author_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /* 'member' or urn:li:organization:N, and its display name at the time. */
  author: text('author').notNull(),
  authorLabel: text('author_label'),
  text: text('text').notNull(),
  /* JSON [{id,title,url}] the post is about. */
  articles: text('articles'),
  status: text('status', { enum: LINKEDIN_QUEUE_STATUSES }).notNull(),
  /* UTC 'YYYY-MM-DD HH:MM:SS'; NULL while pending approval. */
  scheduledFor: text('scheduled_for'),
  decidedBy: integer('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: text('decided_at'),
  publishedAt: text('published_at'),
  postUrn: text('post_urn'),
  error: text('error'),
  createdAt: text('created_at').default(now),
}, (t) => [
  index('idx_linkedin_queue_tenant').on(t.tenantId, t.status),
  index('idx_linkedin_queue_due').on(t.status, t.scheduledFor),
  index('idx_linkedin_queue_channel').on(t.channelId, t.createdAt),
]);

export type LinkedinQueueRow = typeof linkedinQueue.$inferSelect;


/* ------------------------------------------------------------------ */
/*  CVE data (shared, cached)                                          */
/* ------------------------------------------------------------------ */

/* What CVE.org (the CNA's record) and NVD (CPE configurations) say about
   which product versions a CVE affects, normalised (services/vuln). Shared
   by every company; refreshed by the vuln job. */
export const cveRecords = sqliteTable('cve_records', {
  cveId: text('cve_id').primaryKey(),
  /* ok = fetched (possibly without product data yet), not_found, error */
  status: text('status').notNull(),
  /* JSON: { products: AffectedProduct[], cvss: number | null } */
  data: text('data'),
  fetchedAt: text('fetched_at').notNull(),
  nvdFetchedAt: text('nvd_fetched_at'),
  error: text('error'),
}, (t) => [index('idx_cve_records_fetched').on(t.fetchedAt)]);

export type CveRecordRow = typeof cveRecords.$inferSelect;

/* Threat intelligence per CVE (shared): CISA's Known Exploited
   Vulnerabilities catalog and FIRST's EPSS exploitation probability.
   Refreshed daily (services/vuln/intel.ts). */
export const cveIntel = sqliteTable('cve_intel', {
  cveId: text('cve_id').primaryKey(),
  kev: integer('kev', { mode: 'boolean' }).notNull().default(false),
  /* KEV: date added, CISA's remediation due date (YYYY-MM-DD), and whether
     it is known to be used in ransomware campaigns. */
  kevAdded: text('kev_added'),
  kevDue: text('kev_due'),
  kevRansomware: integer('kev_ransomware', { mode: 'boolean' }).notNull().default(false),
  /* EPSS probability of exploitation in the next 30 days (0-1) and its percentile. */
  epss: real('epss'),
  epssPercentile: real('epss_percentile'),
  epssAt: text('epss_at'),
  updatedAt: text('updated_at'),
}, (t) => [index('idx_cve_intel_kev').on(t.kev)]);

export type CveIntelRow = typeof cveIntel.$inferSelect;

/* endoflife.date release cycles of a product (services/vuln/eol.ts), as
   fetched: JSON array of { cycle, eol, latest, ... }. Refreshed daily. */
export const eolProducts = sqliteTable('eol_products', {
  product: text('product').primaryKey(),
  data: text('data').notNull(),
  fetchedAt: text('fetched_at').notNull(),
});

export type EolProductRow = typeof eolProducts.$inferSelect;

/* External attack surface (services/external): the company's internet
   domains. Nothing is checked until the domain is verified: a TXT record
   "cyberpulse-verify=<token>" on it proves the company controls it (and
   authorises the checks). Each verified domain gets an asset (type dns)
   that its findings hang from. */
export const extDomains = sqliteTable('ext_domains', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  domain: text('domain').notNull(),
  token: text('token').notNull(),
  verifiedAt: text('verified_at'),
  assetId: integer('asset_id').references((): AnySQLiteColumn => assets.id, { onDelete: 'set null' }),
  lastCheckAt: text('last_check_at'),
  lastError: text('last_error'),
  /* Domain-level mail and CA records as last seen (JSON), see dnsPosture. */
  dns: text('dns'),
  createdAt: text('created_at').default(now),
}, (t) => [
  uniqueIndex('idx_ext_domains_tenant_domain').on(t.tenantId, t.domain),
]);

export type ExtDomainRow = typeof extDomains.$inferSelect;

/* A host under a verified domain (from certificate transparency, plus the
   domain itself and www) and what the last check saw (JSON in `state`). */
export const extHosts = sqliteTable('ext_hosts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  domainId: integer('domain_id').notNull().references(() => extDomains.id, { onDelete: 'cascade' }),
  host: text('host').notNull(),
  live: integer('live', { mode: 'boolean' }).notNull().default(false),
  state: text('state'),
  firstSeenAt: text('first_seen_at').notNull(),
  lastSeenAt: text('last_seen_at').notNull(),
  lastCheckAt: text('last_check_at'),
}, (t) => [
  uniqueIndex('idx_ext_hosts_domain_host').on(t.domainId, t.host),
  index('idx_ext_hosts_tenant').on(t.tenantId),
]);

export type ExtHostRow = typeof extHosts.$inferSelect;

/* A known vulnerability on one asset (services/vuln/findings.ts), gathered
   from OSV (agent packages and repository dependencies), Dependabot and
   the version verdict of news. Rebuilt hourly; a finding that is gone gets
   resolvedAt (and loses it if it comes back). vulnId = CVE id, or the
   GHSA id of an advisory without CVE. */
export const assetFindings = sqliteTable('asset_findings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  assetId: integer('asset_id').notNull().references(() => assets.id, { onDelete: 'cascade' }),
  vulnId: text('vuln_id').notNull(),
  cveId: text('cve_id'),
  technology: text('technology'),
  version: text('version'),
  /* Comma-separated: osv, dependabot, news */
  sources: text('sources').notNull(),
  fixedIn: text('fixed_in'),
  /* critical | high | medium | low | null (unknown) */
  severity: text('severity'),
  cvss: real('cvss'),
  url: text('url'),
  /* The vendor (Ubuntu/Debian) has not released a fix: updating does not
     help yet. vendorPriority = the vendor's own rating (negligible, low,
     medium, high, critical), when it gave one. */
  noFix: integer('no_fix', { mode: 'boolean' }).notNull().default(false),
  vendorPriority: text('vendor_priority'),
  firstSeenAt: text('first_seen_at').notNull(),
  lastSeenAt: text('last_seen_at').notNull(),
  resolvedAt: text('resolved_at'),
  /* Remediation workflow (people), independent of resolvedAt (the scans):
       open            to do
       in_progress     someone is on it
       accepted        risk accepted until acceptedUntil (then back to open)
       false_positive  does not apply to this asset
     A finding the scans no longer see is "resolved" whatever its status. */
  status: text('status', { enum: FINDING_STATUSES }).notNull().default('open'),
  statusNote: text('status_note'),
  acceptedUntil: text('accepted_until'),
  statusChangedAt: text('status_changed_at'),
  assigneeId: integer('assignee_id').references((): AnySQLiteColumn => users.id, { onDelete: 'set null' }),
}, (t) => [
  uniqueIndex('idx_asset_findings_asset_vuln').on(t.assetId, t.vulnId),
  index('idx_asset_findings_tenant').on(t.tenantId, t.resolvedAt),
  index('idx_asset_findings_cve').on(t.cveId),
  index('idx_asset_findings_assignee').on(t.assigneeId),
  /* No CHECK on status: adding one would rebuild the table; the API
     validates it (riskController.parseChange). */
]);

export type AssetFindingRow = typeof assetFindings.$inferSelect;

/* Who changed what on a finding, and what the scans did to it: evidence
   for audits. Usernames are copied so the trail survives deleted users. */
export const FINDING_EVENT_TYPES = ['status', 'assign', 'resolved', 'reappeared', 'expired'] as const;
export type FindingEventType = (typeof FINDING_EVENT_TYPES)[number];

export const findingEvents = sqliteTable('finding_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  findingId: integer('finding_id').notNull().references(() => assetFindings.id, { onDelete: 'cascade' }),
  type: text('type', { enum: FINDING_EVENT_TYPES }).notNull(),
  fromValue: text('from_value'),
  toValue: text('to_value'),
  note: text('note'),
  userId: integer('user_id').references((): AnySQLiteColumn => users.id, { onDelete: 'set null' }),
  username: text('username'),
  createdAt: text('created_at').notNull().default(now),
}, (t) => [
  index('idx_finding_events_finding').on(t.findingId, t.createdAt),
  index('idx_finding_events_tenant').on(t.tenantId, t.createdAt),
]);

export type FindingEventRow = typeof findingEvents.$inferSelect;

/* Which findings a channel already delivered (digest or urgent alert). */
export const channelSentFindings = sqliteTable('channel_sent_findings', {
  channelId: integer('channel_id').notNull().references(() => channels.id, { onDelete: 'cascade' }),
  findingId: integer('finding_id').notNull().references(() => assetFindings.id, { onDelete: 'cascade' }),
  sentAt: text('sent_at').default(now),
}, (t) => [primaryKey({ columns: [t.channelId, t.findingId] })]);

/* ------------------------------------------------------------------ */
/*  Inventory agents                                                   */
/* ------------------------------------------------------------------ */

/* Per-company tokens the inventory agents use to report. Only the sha256
   is stored; the token is shown once when created. Scope: inventory write. */
export const inventoryTokens = sqliteTable('inventory_tokens', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  /* First characters, to recognise the token in lists ("cpi_AbC1…"). */
  prefix: text('prefix').notNull(),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: text('created_at').default(now),
  expiresAt: text('expires_at'),
  lastUsedAt: text('last_used_at'),
  lastUsedIp: text('last_used_ip'),
  revokedAt: text('revoked_at'),
}, (t) => [index('idx_inventory_tokens_tenant').on(t.tenantId)]);

export type InventoryTokenRow = typeof inventoryTokens.$inferSelect;

/* ------------------------------------------------------------------ */
/*  GitHub (F3)                                                        */
/* ------------------------------------------------------------------ */

/* A company's read-only access to GitHub: a fine-grained personal access
   token, or a GitHub App installation (app id + private key + installation
   id). The secret is encrypted at rest and never returned by the API. Each
   repository it can read becomes an asset of type 'repository' whose
   technologies are its direct dependencies, base images and runtimes. */
export const GITHUB_KINDS = ['pat', 'app'] as const;
export type GithubKind = (typeof GITHUB_KINDS)[number];

export const githubConnections = sqliteTable('github_connections', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  kind: text('kind', { enum: GITHUB_KINDS }).notNull(),
  /* Only repositories of this user or organization (optional for tokens:
     empty = every repository the token can read). */
  owner: text('owner'),
  /* The token (pat) or the app's PEM private key (app), encrypted. */
  secret: text('secret').notNull(),
  appId: text('app_id'),
  installationId: text('installation_id'),
  includeForks: integer('include_forks', { mode: 'boolean' }).notNull().default(false),
  includeArchived: integer('include_archived', { mode: 'boolean' }).notNull().default(false),
  dependabot: integer('dependabot', { mode: 'boolean' }).notNull().default(true),
  /* never | ok | partial | error */
  status: text('status').notNull().default('never'),
  lastSyncAt: text('last_sync_at'),
  lastError: text('last_error'),
  repoCount: integer('repo_count').notNull().default(0),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: text('created_at').default(now),
  updatedAt: text('updated_at').default(now),
}, (t) => [
  index('idx_github_connections_tenant').on(t.tenantId),
  check('github_connections_kind_check', sql`${t.kind} IN ('pat', 'app')`),
]);

export type GithubConnectionRow = typeof githubConnections.$inferSelect;

/* Open Dependabot alerts of a repository asset, replaced on every sync. */
export const githubAlerts = sqliteTable('github_alerts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  assetId: integer('asset_id').notNull().references(() => assets.id, { onDelete: 'cascade' }),
  number: integer('number').notNull(),
  ghsaId: text('ghsa_id'),
  cveId: text('cve_id'),
  ecosystem: text('ecosystem'),
  package: text('package'),
  manifest: text('manifest'),
  /* critical | high | medium | low */
  severity: text('severity'),
  /* direct | transitive | unknown */
  relationship: text('relationship'),
  summary: text('summary'),
  vulnerableRange: text('vulnerable_range'),
  fixedIn: text('fixed_in'),
  url: text('url'),
  openedAt: text('opened_at'),
  syncedAt: text('synced_at'),
}, (t) => [
  uniqueIndex('idx_github_alerts_asset_number').on(t.assetId, t.number),
  index('idx_github_alerts_tenant').on(t.tenantId),
]);

export type GithubAlertRow = typeof githubAlerts.$inferSelect;

/* Repositories a company chose to ignore: removed from its inventory and
   skipped by every later sync until restored. */
export const githubIgnoredRepos = sqliteTable('github_ignored_repos', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tenantId: integer('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  /* "owner/name", lowercase. */
  fullName: text('full_name').notNull(),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: text('created_at').default(now),
}, (t) => [uniqueIndex('idx_github_ignored_tenant_repo').on(t.tenantId, t.fullName)]);
