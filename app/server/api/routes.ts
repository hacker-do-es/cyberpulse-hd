import express from 'express';
import { adminController } from '../controllers/adminController';
import { authController } from '../controllers/authController';
import { channelController } from '../controllers/channelController';
import { linkedinController } from '../controllers/linkedinController';
import {
  generateController, healthController, mcpController, newsController, scrapeController, sourceController,
} from '../controllers/newsController';
import { stackController } from '../controllers/stackController';
import { assetController } from '../controllers/assetController';
import { externalController } from '../controllers/externalController';
import { inventoryController } from '../controllers/inventoryController';
import { githubController } from '../controllers/githubController';
import { riskController } from '../controllers/riskController';
import { tenantSettingsController } from '../controllers/tenantSettingsController';
import { userController } from '../controllers/userController';
import { platformUserController } from '../controllers/platformUserController';
import { handle, tenantOf } from '../lib/http';
import { refreshFindingsSoon } from '../services/vuln/findings';
import { CSV_MAX_BYTES } from '../services/csv';
import { requireAuth, requirePermission, tenantCan } from './middlewares/auth';
import { requireFeature } from '../services/plan';
import { auditTrail } from './middlewares/audit';
import { logsController } from '../controllers/logsController';
import { linkedinQueueController } from '../controllers/linkedinQueueController';
import { accountLimiter, loginLimiter, requireMcpKey, sendLimiter, writeLimiter } from './middlewares/security';

/* Every HTTP endpoint, with its guards. Controllers hold no routing logic and
   routes hold no business logic. */


/* Inventory edits by hand (stack rows, assets, CSV imports, merges) change
   what the findings are made of: once the change is saved, the company's
   findings are recomputed in a few seconds instead of at the hourly pass.
   Dry runs change nothing. */
const refreshAfterEdit: express.RequestHandler = (req, res, next) => {
  if (req.query.dryRun !== 'true') {
    res.on('finish', () => {
      if (res.statusCode < 400 && req.auth?.tenantId) refreshFindingsSoon(tenantOf(req));
    });
  }
  next();
};

export function apiRouter(appVersion: string): express.Router {
  const api = express.Router();
  api.use(auditTrail);

  /* ---------------- Public ---------------- */
  api.get('/health', handle(healthController.health));
  api.get('/', (_req, res) => { res.json({ name: 'Hacker-Do CyberPulse API', version: appVersion }); });

  api.post('/auth/login', loginLimiter, handle(authController.login));
  api.post('/auth/logout', handle(authController.logout));
  api.get('/auth/options', handle(authController.options));
  api.get('/auth/oidc/start', loginLimiter, handle(authController.oidcStart));
  api.get('/auth/oidc/callback', loginLimiter, handle(authController.oidcCallback));
  api.post('/auth/signup', accountLimiter, handle(authController.signup));
  api.post('/auth/resend-verification', accountLimiter, handle(authController.resendVerification));
  api.post('/auth/verify', loginLimiter, handle(authController.verify));
  api.post('/auth/forgot', accountLimiter, handle(authController.forgot));
  api.post('/auth/reset', loginLimiter, handle(authController.reset));

  /* LinkedIn sends the browser back here; the user is identified by the
     single-use OAuth state (the Strict session cookie is not sent). */
  api.get('/linkedin/callback', writeLimiter, handle(linkedinController.callback));

  /* Inventory agents: token in Authorization, plain-text report. */
  api.post('/inventory/report', writeLimiter,
    express.text({ type: () => true, limit: '12mb', inflate: false }), handle(inventoryController.report));
  /* The agent scripts hold no secrets: downloadable for one-line installs. */
  api.get('/inventory/agent/:os', handle(inventoryController.script));

  /* Machine access for AI agents (X-API-Key), read-mostly. */
  api.post('/mcp', writeLimiter, requireMcpKey, handle(mcpController.handle));

  /* ---------------- Logged in ---------------- */
  api.use(requireAuth);

  api.get('/auth/me', handle(authController.me));
  api.post('/auth/active-tenant', requirePermission('platform.switchTenant'), handle(authController.setActiveTenant));
  api.post('/auth/password', writeLimiter, handle(authController.changePassword));
  api.post('/auth/email', accountLimiter, handle(authController.changeEmail));
  api.post('/auth/totp/setup', writeLimiter, handle(authController.totpSetup));
  api.post('/auth/totp/enable', writeLimiter, handle(authController.totpEnable));
  api.post('/auth/totp/disable', writeLimiter, handle(authController.totpDisable));

  /* Superadmin: companies */
  api.get('/admin/tenants', requirePermission('platform.tenants'), handle(adminController.list));
  api.get('/admin/logs', requirePermission('platform.logs'), handle(logsController.list));
  api.get('/admin/logs/sources', requirePermission('platform.logs'), handle(logsController.sources));
  api.get('/admin/logs/export.txt', requirePermission('platform.logs'), handle(logsController.exportTxt));
  api.post('/admin/tenants', requirePermission('platform.tenants'), writeLimiter, handle(adminController.create));
  api.patch('/admin/tenants/:id', requirePermission('platform.tenants'), writeLimiter, handle(adminController.update));
  api.delete('/admin/tenants/:id', requirePermission('platform.tenants'), writeLimiter, handle(adminController.remove));

  /* Company: technology stack */
  api.get('/tech-stack', ...tenantCan('inventory.read'), handle(stackController.list));
  api.get('/tech-stack/news', ...tenantCan('inventory.read'), handle(stackController.news));
  api.get('/tech-stack/news/all', requirePermission('platform.switchTenant'), handle(stackController.newsAll));
  api.get('/tech-stack/export.csv', ...tenantCan('inventory.read'), handle(stackController.exportCsv));
  api.get('/tech-stack/template.csv', handle(stackController.template));
  api.post('/tech-stack', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(stackController.create));
  api.post('/tech-stack/import', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit,
    express.text({ type: 'text/csv', limit: CSV_MAX_BYTES + 1024, inflate: false }), handle(stackController.import));
  api.put('/tech-stack/:id', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(stackController.update));
  api.delete('/tech-stack/:id', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(stackController.remove));

  /* Company: assets (what runs the stack) */
  api.get('/assets', ...tenantCan('inventory.read'), handle(assetController.list));
  api.get('/assets/export.csv', ...tenantCan('inventory.read'), handle(assetController.exportCsv));
  api.get('/assets/template.csv', handle(assetController.template));
  /* External attack surface (verified domains). */
  api.get('/external', ...tenantCan('inventory.read'), handle(externalController.list));
  api.post('/external/domains', ...tenantCan('inventory.write'), requireFeature('external'), writeLimiter, handle(externalController.add));
  api.post('/external/domains/:id/verify', ...tenantCan('inventory.write'), requireFeature('external'), sendLimiter, handle(externalController.verify));
  api.post('/external/domains/:id/check', ...tenantCan('inventory.write'), requireFeature('external'), sendLimiter, handle(externalController.check));
  api.delete('/external/domains/:id', ...tenantCan('inventory.write'), writeLimiter, handle(externalController.remove));
  api.get('/assets/sbom', ...tenantCan('inventory.read'), sendLimiter, handle((req, res) => assetController.companySbom(req, res, appVersion)));
  api.get('/assets/:id/sbom', ...tenantCan('inventory.read'), sendLimiter, handle((req, res) => assetController.sbom(req, res, appVersion)));
  api.post('/assets/import', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit,
    express.text({ type: 'text/csv', limit: CSV_MAX_BYTES + 1024, inflate: false }), handle(assetController.import));
  api.post('/assets', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(assetController.create));
  api.put('/assets/:id', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(assetController.update));
  api.get('/assets/duplicates', ...tenantCan('inventory.read'), handle(assetController.duplicates));
  api.post('/assets/merge', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(assetController.merge));
  api.delete('/assets/:id', ...tenantCan('inventory.write'), writeLimiter, refreshAfterEdit, handle(assetController.remove));
  api.post('/assets/:id/retire', ...tenantCan('inventory.write'), writeLimiter, handle(assetController.retire));
  api.post('/assets/:id/reactivate', ...tenantCan('inventory.write'), writeLimiter, handle(assetController.reactivate));

  /* Inventory agents: tokens (admins) and the hosts that report. */
  api.get('/inventory/agents', ...tenantCan('inventory.read'), handle(inventoryController.agents));
  api.get('/inventory/tokens', ...tenantCan('agents.tokens'), requireFeature('agents'), handle(inventoryController.listTokens));
  api.post('/inventory/tokens', ...tenantCan('agents.tokens'), requireFeature('agents'), writeLimiter, handle(inventoryController.createToken));
  api.delete('/inventory/tokens/:id', ...tenantCan('agents.tokens'), writeLimiter, handle(inventoryController.revokeToken));

  /* GitHub: connections (admins), sync and what it found. */
  /* Risk: findings on assets prioritised with KEV/EPSS. */
  api.get('/risk', ...tenantCan('inventory.read'), handle(riskController.overview));
  api.get('/risk/findings', ...tenantCan('inventory.read'), handle(riskController.findings));
  api.post('/risk/refresh', ...tenantCan('inventory.write'), writeLimiter, handle(riskController.refresh));
  api.get('/risk/assignees', ...tenantCan('inventory.read'), handle(riskController.assignees));
  api.get('/risk/activity', ...tenantCan('inventory.read'), handle(riskController.activity));
  api.get('/risk/sla', ...tenantCan('inventory.read'), handle(riskController.getSla));
  api.get('/risk/report', ...tenantCan('inventory.read'), sendLimiter, handle(riskController.report));
  api.put('/risk/sla', ...tenantCan('risk.accept'), requireFeature('sla'), writeLimiter, handle(riskController.updateSla));
  api.post('/risk/findings/bulk', ...tenantCan('inventory.write'), writeLimiter, handle(riskController.bulkUpdate));
  api.get('/risk/findings/:id/events', ...tenantCan('inventory.read'), handle(riskController.events));
  api.patch('/risk/findings/:id', ...tenantCan('inventory.write'), writeLimiter, handle(riskController.update));

  api.get('/github/connections', ...tenantCan('inventory.read'), handle(githubController.list));
  api.post('/github/connections', ...tenantCan('integrations.github'), requireFeature('github'), writeLimiter, handle(githubController.create));
  api.put('/github/connections/:id', ...tenantCan('integrations.github'), requireFeature('github'), writeLimiter, handle(githubController.update));
  api.delete('/github/connections/:id', ...tenantCan('integrations.github'), writeLimiter, handle(githubController.remove));
  api.post('/github/connections/:id/sync', ...tenantCan('inventory.write'), requireFeature('github'), writeLimiter, handle(githubController.sync));
  api.get('/github/repositories', ...tenantCan('inventory.read'), handle(githubController.repositories));
  api.get('/github/repositories/:assetId/alerts', ...tenantCan('inventory.read'), handle(githubController.alerts));
  api.post('/github/repositories/:assetId/ignore', ...tenantCan('inventory.write'), writeLimiter, handle(githubController.ignore));
  api.get('/github/ignored', ...tenantCan('inventory.read'), handle(githubController.ignored));
  api.delete('/github/ignored/:id', ...tenantCan('inventory.write'), writeLimiter, handle(githubController.restore));

  /* Company: settings and AI provider */
  api.get('/tenant/settings', ...tenantCan('settings.manage'), handle(tenantSettingsController.get));
  api.put('/tenant/settings', ...tenantCan('settings.manage'), writeLimiter, handle(tenantSettingsController.update));
  api.post('/tenant/ai/test', ...tenantCan('settings.manage'), requireFeature('ai'), writeLimiter, handle(tenantSettingsController.testAi));

  /* Company: delivery channels */
  api.get('/channels', ...tenantCan('channels.read'), handle(channelController.list));
  api.post('/channels', ...tenantCan('channels.manage'), writeLimiter, handle(channelController.create));
  api.post('/channels/preview-email', ...tenantCan('channels.manage'), writeLimiter, handle(channelController.previewEmail));
  api.put('/channels/:id', ...tenantCan('channels.manage'), writeLimiter, handle(channelController.update));
  api.delete('/channels/:id', ...tenantCan('channels.manage'), writeLimiter, handle(channelController.remove));
  api.post('/channels/:id/test', ...tenantCan('channels.run'), sendLimiter, handle(channelController.test));
  api.post('/channels/:id/run', ...tenantCan('channels.run'), sendLimiter, handle(channelController.run));
  api.post('/channels/:id/report', ...tenantCan('channels.run'), sendLimiter, handle(channelController.sendReport));
  api.get('/channels/:id/deliveries', ...tenantCan('channels.read'), handle(channelController.deliveries));

  /* Company: users */
  api.get('/users', ...tenantCan('users.manage'), handle(userController.list));
  api.post('/users', ...tenantCan('users.manage'), writeLimiter, handle(userController.create));
  api.patch('/users/:id', ...tenantCan('users.manage'), writeLimiter, handle(userController.update));
  api.delete('/users/:id', ...tenantCan('users.manage'), writeLimiter, handle(userController.remove));

  /* Superadmin: Hacker-Do support accounts */
  api.get('/admin/users', requirePermission('platform.users'), handle(platformUserController.list));
  api.post('/admin/users', requirePermission('platform.users'), writeLimiter, handle(platformUserController.create));
  api.patch('/admin/users/:id', requirePermission('platform.users'), writeLimiter, handle(platformUserController.update));
  api.delete('/admin/users/:id', requirePermission('platform.users'), writeLimiter, handle(platformUserController.remove));

  /* Shared news corpus and feeds */
  api.get('/news', handle(newsController.list));
  api.get('/news/:id', handle(newsController.get));
  api.get('/stats', handle(newsController.stats));
  api.get('/sources', handle(sourceController.list));
  api.post('/sources', writeLimiter, requirePermission('platform.feeds'), handle(sourceController.create));
  api.patch('/sources/:id', writeLimiter, requirePermission('platform.feeds'), handle(sourceController.setActive));
  api.delete('/sources/:id', writeLimiter, requirePermission('platform.feeds'), handle(sourceController.remove));
  api.get('/scrape/status', handle(scrapeController.status));
  api.post('/scrape', writeLimiter, requirePermission('platform.feeds'), handle(scrapeController.start));

  /* LinkedIn publishing, per user */
  api.get('/linkedin', handle(linkedinController.status));
  api.get('/linkedin/connect', requirePermission('linkedin.connect'), writeLimiter, handle(linkedinController.connect));
  api.delete('/linkedin', writeLimiter, handle(linkedinController.disconnect));
  api.post('/linkedin/organizations/refresh', requirePermission('linkedin.connect'), sendLimiter, handle(linkedinController.refreshOrganizations));
  api.post('/linkedin/posts', requirePermission('linkedin.approve'), sendLimiter, handle(linkedinController.publish));
  api.get('/linkedin/queue', ...tenantCan('content.generate'), handle(linkedinQueueController.list));
  /* Scheduling a post by hand publishes it without review: approvers only. */
  api.post('/linkedin/queue', ...tenantCan('linkedin.approve'), requireFeature('linkedin'), writeLimiter, handle(linkedinQueueController.schedule));
  api.put('/linkedin/queue/:id', ...tenantCan('content.generate'), writeLimiter, handle(linkedinQueueController.update));
  api.post('/linkedin/queue/:id/approve', ...tenantCan('linkedin.approve'), requireFeature('linkedin'), sendLimiter, handle(linkedinQueueController.approve));
  api.post('/linkedin/queue/:id/reject', ...tenantCan('linkedin.approve'), writeLimiter, handle(linkedinQueueController.reject));
  api.post('/linkedin/queue/:id/cancel', ...tenantCan('content.generate'), writeLimiter, handle(linkedinQueueController.cancel));

  /* Post generation */
  api.post('/generate', requirePermission('content.generate'), writeLimiter, handle(generateController.template));
  api.post('/digest', requirePermission('content.generate'), writeLimiter, handle(generateController.digest));
  api.post('/generate-ai', writeLimiter, ...tenantCan('content.generate'), requireFeature('ai'), handle(generateController.ai));

  return api;
}
