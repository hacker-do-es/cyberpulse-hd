import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'net';

/* End-to-end over HTTP against a throwaway database: authentication, CSRF,
   role checks, tenant isolation, CSV import and a real webhook delivery. */

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-'));
process.env.CYBERPULSE_DATA_DIR = dataDir;
process.env.CYBERPULSE_SECRET = 'a'.repeat(64);
process.env.CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS = 'true';
process.env.CYBERPULSE_ALLOW_HTTP_WEBHOOKS = 'true';
/* The tests below log in far more often than one person would. */
process.env.CYBERPULSE_RATE_LOGIN = '1000';
process.env.CYBERPULSE_RATE_SEND = '1000';
process.env.CYBERPULSE_RATE_WRITE = '1000';
process.env.CYBERPULSE_RATE_READ = '5000';
process.env.CYBERPULSE_RATE_ACCOUNT = '1000';

let base = '';
let server: http.Server;
let hookServer: http.Server;
let hookUrl = '';
const received: any[] = [];

class Client {
  cookie = '';
  async req(method: string, url: string, body?: unknown, opts: { csrf?: boolean; raw?: string; type?: string } = {}) {
    const headers: Record<string, string> = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (opts.csrf !== false) headers['x-requested-with'] = 'cyberpulse';
    let payload: string | undefined;
    if (opts.raw !== undefined) {
      payload = opts.raw;
      headers['content-type'] = opts.type ?? 'text/csv';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(base + url, { method, headers, body: payload });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  async login(username: string, password: string) {
    const r = await this.req('POST', '/api/auth/login', { username, password });
    expect(r.status).toBe(200);
    return this;
  }
}

const PW = 'a-long-enough-password';

beforeAll(async () => {
  const { app } = await import('../index');
  const { getSqlite } = await import('../db/client');
  const { createUser } = await import('../services/auth/userService');
  getSqlite();
  (await import('../services/logs/logStore')).startLogStore();
  await createUser({ username: 'root', password: PW, role: 'superadmin', tenantId: null });

  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  hookServer = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      received.push({ url: req.url, body: JSON.parse(data) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"success":true}');
    });
  });
  hookServer.listen(0);
  await new Promise((r) => hookServer.once('listening', r));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hooks/abc/def`;
});

afterAll(() => {
  server?.close();
  hookServer?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('multitenant API', () => {
  const root = new Client();
  const adminA = new Client();
  const adminB = new Client();
  const memberA = new Client();
  const operatorA = new Client();
  const liAdmin = new Client();
  const support = new Client();
  let tenantA = 0;
  let tenantB = 0;

  it('keeps health public and everything else behind login', async () => {
    const anon = new Client();
    expect((await anon.req('GET', '/api/health')).status).toBe(200);
    expect((await anon.req('GET', '/api/news')).status).toBe(401);
    expect((await anon.req('GET', '/api/tech-stack')).status).toBe(401);
    expect((await anon.req('GET', '/api/admin/tenants')).status).toBe(401);
  });

  it('rejects bad credentials without revealing which part was wrong', async () => {
    const a = await new Client().req('POST', '/api/auth/login', { username: 'root', password: 'nope-nope-nope' });
    const b = await new Client().req('POST', '/api/auth/login', { username: 'ghost', password: 'nope-nope-nope' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error).toBe(b.body.error);
  });

  it('lets the superadmin create companies with their first admin', async () => {
    await root.login('root', PW);
    const a = await root.req('POST', '/api/admin/tenants', { name: 'Acme', language: 'es', admin: { username: 'alice', password: PW } });
    const b = await root.req('POST', '/api/admin/tenants', { name: 'Globex', language: 'en', admin: { username: 'bob', password: PW } });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    tenantA = a.body.tenant.id;
    tenantB = b.body.tenant.id;
    expect((await root.req('POST', '/api/admin/tenants', { name: 'acme' })).status).toBe(409);
    // digest language and time zone default to Spanish / Madrid when not given
    const plain = await root.req('POST', '/api/admin/tenants', { name: 'Initech' });
    expect(plain.body.tenant.language).toBe('es');
    expect(plain.body.tenant.timezone).toBe('Europe/Madrid');
    expect(a.body.tenant.language).toBe('es');
    expect((await root.req('DELETE', `/api/admin/tenants/${plain.body.tenant.id}`, { confirmName: 'Initech' })).status).toBe(200);
  });

  it('refuses compressed request bodies (Node2Shell hardening)', async () => {
    for (const enc of ['br', 'gzip', 'deflate', 'BR, gzip']) {
      const r = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': enc, 'x-requested-with': 'cyberpulse' },
        body: Buffer.from([0x1b, 0x03, 0x00, 0xf8]),
      });
      expect(r.status).toBe(415);
    }
    /* identity is fine */
    const ok = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'identity', 'x-requested-with': 'cyberpulse' },
      body: JSON.stringify({ username: 'nobody', password: 'nope-nope-nope' }),
    });
    expect(ok.status).toBe(401);
  });

  it('requires the CSRF header on writes', async () => {
    const r = await root.req('POST', '/api/admin/tenants', { name: 'NoCsrf' }, { csrf: false });
    expect(r.status).toBe(403);
  });

  it('makes the superadmin pick a company before tenant-scoped calls', async () => {
    expect((await root.req('GET', '/api/tech-stack')).status).toBe(409);
    expect((await root.req('POST', '/api/auth/active-tenant', { tenantId: tenantB })).status).toBe(200);
    expect((await root.req('GET', '/api/tech-stack')).status).toBe(200);
  });

  it('imports a CSV stack with preview, scoped to the company', async () => {
    await adminA.login('alice', PW);
    const csv = 'Tecnología;Versión;Fabricante\nWordPress;6.4;Automattic\nFortiOS;7.2;Fortinet\n;1\n';
    const preview = await adminA.req('POST', '/api/tech-stack/import?dryRun=true&mode=append', undefined, { raw: csv });
    expect(preview.status).toBe(200);
    expect(preview.body.toInsert).toBe(2);
    expect(preview.body.errorCount).toBe(1);
    expect((await adminA.req('GET', '/api/tech-stack')).body.stack).toHaveLength(0);

    const done = await adminA.req('POST', '/api/tech-stack/import?mode=append', undefined, { raw: csv });
    expect(done.body.imported).toBe(2);
    const again = await adminA.req('POST', '/api/tech-stack/import?mode=append', undefined, { raw: csv });
    expect(again.body.imported).toBe(0);
    expect(again.body.alreadyPresent).toBe(2);

    const replace = await adminA.req('POST', '/api/tech-stack/import', { csv: 'technology\nFortiOS\nExchange\n', mode: 'replace' });
    expect(replace.body.imported).toBe(2);
    expect(replace.body.willRemove).toBe(2);
    const stack = (await adminA.req('GET', '/api/tech-stack')).body.stack.map((s: any) => s.technology);
    expect(stack).toEqual(['Exchange', 'FortiOS']);
  });

  it('edits a stack row in place', async () => {
    const [exchange, forti] = (await adminA.req('GET', '/api/tech-stack')).body.stack;
    const edited = await adminA.req('PUT', `/api/tech-stack/${exchange.id}`,
      { technology: 'Exchange Server', version: '2019', vendor: 'Microsoft', category: 'Email' });
    expect(edited.status).toBe(200);
    expect(edited.body.item).toMatchObject({ id: exchange.id, technology: 'Exchange Server', version: '2019', vendor: 'Microsoft', category: 'Email' });
    // empty optional fields clear the value
    const cleared = await adminA.req('PUT', `/api/tech-stack/${exchange.id}`, { technology: 'Exchange Server', version: '', vendor: '  ', category: 'Email' });
    expect(cleared.body.item.version).toBeUndefined();
    expect(cleared.body.item.vendor).toBeUndefined();
    // saving a row unchanged is not a duplicate of itself; colliding with another row is
    expect((await adminA.req('PUT', `/api/tech-stack/${exchange.id}`, { technology: 'exchange server', category: 'Email' })).status).toBe(200);
    expect((await adminA.req('PUT', `/api/tech-stack/${exchange.id}`, { technology: forti.technology, version: forti.version })).status).toBe(409);
    expect((await adminA.req('PUT', `/api/tech-stack/${exchange.id}`, { technology: '' })).status).toBe(400);
    expect((await adminA.req('PUT', '/api/tech-stack/999999', { technology: 'X' })).status).toBe(404);
    expect((await adminA.req('PUT', `/api/tech-stack/${exchange.id}`, { technology: 'Y' }, { csrf: false })).status).toBe(403);
    const stack = (await adminA.req('GET', '/api/tech-stack')).body.stack.map((s: any) => s.technology);
    expect(stack).toEqual(['exchange server', 'FortiOS']);
  });

  it('isolates companies from each other', async () => {
    await adminB.login('bob', PW);
    expect((await adminB.req('GET', '/api/tech-stack')).body.stack).toHaveLength(0);
    const itemA = (await adminA.req('GET', '/api/tech-stack')).body.stack[0];
    expect((await adminB.req('DELETE', `/api/tech-stack/${itemA.id}`)).status).toBe(404);
    expect((await adminB.req('PUT', `/api/tech-stack/${itemA.id}`, { technology: 'Hijacked' })).status).toBe(404);
    expect((await adminA.req('GET', '/api/tech-stack')).body.stack).toHaveLength(2);
    expect((await adminA.req('GET', '/api/admin/tenants')).status).toBe(403);
    expect((await adminA.req('POST', '/api/auth/active-tenant', { tenantId: tenantB })).status).toBe(403);
  });

  it('keeps members read-only', async () => {
    const created = await adminA.req('POST', '/api/users', { username: 'mike', password: PW, role: 'member' });
    expect(created.status).toBe(201);
    await memberA.login('mike', PW);
    expect((await memberA.req('GET', '/api/tech-stack')).status).toBe(200);
    expect((await memberA.req('POST', '/api/tech-stack', { technology: 'X' })).status).toBe(403);
    const anyItem = (await memberA.req('GET', '/api/tech-stack')).body.stack[0];
    expect((await memberA.req('PUT', `/api/tech-stack/${anyItem.id}`, { technology: 'X' })).status).toBe(403);
    expect((await memberA.req('GET', '/api/channels')).status).toBe(403);
    expect((await memberA.req('GET', '/api/tenant/settings')).status).toBe(403);
    /* Read-only: no AI generation (spends the company's key), no LinkedIn. */
    expect((await memberA.req('POST', '/api/generate-ai', {})).status).toBe(403);
    expect((await memberA.req('POST', '/api/digest', {})).status).toBe(403);
    expect((await memberA.req('GET', '/api/linkedin/queue')).status).toBe(403);
    expect((await memberA.req('GET', '/api/linkedin/connect')).status).toBe(403);
    expect((await memberA.req('GET', '/api/assets')).status).toBe(200);
    expect((await memberA.req('POST', '/api/assets', { name: 'X', type: 'server' })).status).toBe(403);
    const me = (await memberA.req('GET', '/api/auth/me')).body;
    expect(me.user.role).toBe('member');
    expect(me.permissions).toEqual(['inventory.read']);

    /* A second admin for the per-user LinkedIn tests (connecting is admin-only). */
    expect((await adminA.req('POST', '/api/users', { username: 'lia', password: PW, role: 'admin' })).status).toBe(201);
    await liAdmin.login('lia', PW);
  });

  it('lets operators work with the stack and assets but not users or integrations', async () => {
    expect((await adminA.req('POST', '/api/users', { username: 'olga', password: PW, role: 'operator' })).status).toBe(201);
    expect((await adminA.req('POST', '/api/users', { username: 'bad', password: PW, role: 'support' })).status).toBe(400);
    expect((await adminA.req('POST', '/api/users', { username: 'bad', password: PW, role: 'superadmin' })).status).toBe(400);
    await operatorA.login('olga', PW);
    const me = (await operatorA.req('GET', '/api/auth/me')).body;
    expect(me.user.role).toBe('operator');
    expect(me.permissions).toContain('inventory.write');
    expect(me.permissions).not.toContain('users.manage');

    /* Any operation on the stack and the assets, including delete. */
    const t = await operatorA.req('POST', '/api/tech-stack', { technology: 'OperatorTech' });
    expect(t.status).toBe(201);
    const a = await operatorA.req('POST', '/api/assets', { name: 'OP-SRV', type: 'server' });
    expect(a.status).toBe(201);
    expect((await operatorA.req('PUT', `/api/assets/${a.body.item.id}`, { name: 'OP-SRV2', type: 'server' })).status).toBe(200);
    expect((await operatorA.req('DELETE', `/api/assets/${a.body.item.id}`)).status).toBe(200);
    expect((await operatorA.req('DELETE', `/api/tech-stack/${t.body.item.id}`)).status).toBe(200);
    expect((await operatorA.req('GET', '/api/assets/duplicates')).status).toBe(200);

    /* Agent tokens: operators add reporting hosts themselves. */
    const tok = await operatorA.req('POST', '/api/inventory/tokens', { name: 'Operator hosts' });
    expect(tok.status).toBe(201);
    const listed = (await operatorA.req('GET', '/api/inventory/tokens')).body.tokens;
    const mine = listed.find((t: any) => t.name === 'Operator hosts');
    expect(mine).toBeTruthy();
    expect((await operatorA.req('DELETE', `/api/inventory/tokens/${mine.id}`)).status).toBe(200);

    /* Channels: sees them, cannot configure them. */
    expect((await operatorA.req('GET', '/api/channels')).status).toBe(200);
    expect((await operatorA.req('POST', '/api/channels', { name: 'x', type: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/C' })).status).toBe(403);
    expect((await operatorA.req('POST', '/api/channels/preview-email', {})).status).toBe(403);

    /* Users and integrations: company admins only. */
    expect((await operatorA.req('GET', '/api/users')).status).toBe(403);
    expect((await operatorA.req('POST', '/api/users', { username: 'x2', password: PW, role: 'admin' })).status).toBe(403);
    expect((await operatorA.req('GET', '/api/tenant/settings')).status).toBe(403);
    expect((await operatorA.req('PUT', '/api/tenant/settings', { language: 'en' })).status).toBe(403);
    expect((await operatorA.req('GET', '/api/inventory/agents')).status).toBe(200);
    expect((await operatorA.req('GET', '/api/linkedin/connect')).status).toBe(403);
    expect((await operatorA.req('POST', '/api/linkedin/posts', { text: 'x' })).status).toBe(403);
    expect((await operatorA.req('POST', '/api/linkedin/queue', { text: 'x', author: 'member', scheduledFor: new Date(Date.now() + 3600_000).toISOString() })).status).toBe(403);
    expect((await operatorA.req('GET', '/api/admin/tenants')).status).toBe(403);
    expect((await operatorA.req('GET', '/api/admin/logs')).status).toBe(403);
    expect((await operatorA.req('POST', '/api/auth/active-tenant', { tenantId: tenantB })).status).toBe(403);

    /* Company admins change roles among the three company roles. */
    const users = (await adminA.req('GET', '/api/users')).body.users;
    const olga = users.find((u: any) => u.username === 'olga');
    expect((await adminA.req('PATCH', `/api/users/${olga.id}`, { role: 'member' })).body.user.role).toBe('member');
    expect((await adminA.req('PATCH', `/api/users/${olga.id}`, { role: 'operator' })).body.user.role).toBe('operator');
  });

  it('lets Hacker-Do support work inside any company as an operator', async () => {
    expect((await adminA.req('GET', '/api/admin/users')).status).toBe(403);
    const c = await root.req('POST', '/api/admin/users', { username: 'sam', password: PW, displayName: 'Sam' });
    expect(c.status).toBe(201);
    expect(c.body.user).toMatchObject({ username: 'sam', role: 'support' });
    expect((await root.req('POST', '/api/admin/users', { username: 'sam', password: PW })).status).toBe(409);
    expect((await root.req('GET', '/api/admin/users')).body.users.map((u: any) => u.username)).toEqual(['sam']);
    await support.login('sam', PW);

    let me = (await support.req('GET', '/api/auth/me')).body;
    expect(me.user.role).toBe('support');
    expect(me.activeTenant).toBeNull();
    expect(me.tenants.length).toBeGreaterThanOrEqual(2);
    expect((await support.req('GET', '/api/tech-stack')).status).toBe(409);
    expect((await support.req('POST', '/api/auth/active-tenant', { tenantId: tenantB })).status).toBe(200);
    me = (await support.req('GET', '/api/auth/me')).body;
    expect(me.activeTenant.id).toBe(tenantB);

    expect((await support.req('GET', '/api/tech-stack')).status).toBe(200);
    const a = await support.req('POST', '/api/assets', { name: 'SUPPORT-SRV', type: 'server' });
    expect(a.status).toBe(201);
    expect((await support.req('DELETE', `/api/assets/${a.body.item.id}`)).status).toBe(200);
    expect((await support.req('GET', '/api/channels')).status).toBe(200);
    expect((await support.req('GET', '/api/admin/logs')).status).toBe(200);

    /* Not a superadmin: no companies, feeds, users, settings or tokens. */
    expect((await support.req('GET', '/api/admin/tenants')).status).toBe(403);
    expect((await support.req('POST', '/api/admin/tenants', { name: 'Evil' })).status).toBe(403);
    expect((await support.req('POST', '/api/sources', { name: 'x', url: 'https://x.example/rss' })).status).toBe(403);
    expect((await support.req('POST', '/api/scrape')).status).toBe(403);
    expect((await support.req('GET', '/api/users')).status).toBe(403);
    expect((await support.req('GET', '/api/admin/users')).status).toBe(403);
    expect((await support.req('GET', '/api/tenant/settings')).status).toBe(403);
    expect((await support.req('POST', '/api/channels', { name: 'x', type: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/C' })).status).toBe(403);

    /* Disabling a support user ends their sessions. */
    const id = c.body.user.id;
    expect((await root.req('PATCH', `/api/admin/users/${id}`, { active: false })).body.user.active).toBe(false);
    expect((await support.req('GET', '/api/auth/me')).status).toBe(401);
    expect((await root.req('DELETE', `/api/admin/users/${id}`)).status).toBe(200);
    expect((await root.req('PATCH', `/api/admin/users/${id}`, { active: true })).status).toBe(404);
  });

  it('never returns stored secrets', async () => {
    const r = await adminA.req('PUT', '/api/tenant/settings', { ai: { provider: 'anthropic', apiKey: 'sk-ant-api03-secretsecretsecret' } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('secretsecretsecret');
    expect(r.body.ai.keySet).toBe(true);
    /* Switching provider without a new key drops the old one. */
    const s = await adminA.req('PUT', '/api/tenant/settings', { ai: { provider: 'openai' } });
    expect(s.body.ai.keySet).toBe(false);
    await adminA.req('PUT', '/api/tenant/settings', { ai: { provider: 'none' } });
  });

  it('validates channels and delivers a digest once per article', async () => {
    const bad = await adminA.req('POST', '/api/channels', {
      name: 'x', type: 'slack', webhookUrl: 'https://evil.example/hook', schedule: { type: 'interval', intervalHours: 6 },
    });
    expect(bad.status).toBe(400);

    const ch = await adminA.req('POST', '/api/channels', {
      name: 'SOC', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', verifiedOnly: false,
      schedule: { type: 'weekly', timeOfDay: '09:00', weekdays: [1, 2, 3, 4, 5] },
    });
    expect(ch.status).toBe(201);
    expect(ch.body.channel.nextRunAt).toBeTruthy();
    expect(JSON.stringify(ch.body)).not.toContain('/hooks/abc/def');

    const { getSqlite } = await import('../db/client');
    getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('Critical FortiOS SSL-VPN flaw exploited', 'Fortinet FortiOS heap overflow', 'TestFeed', 'critical', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/fortios');
    getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('Unrelated Oracle patch', 'Oracle database', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/oracle');

    const id = ch.body.channel.id;
    expect((await adminB.req('POST', `/api/channels/${id}/run`)).status).toBe(404);

    const run1 = await adminA.req('POST', `/api/channels/${id}/run`);
    expect(run1.body.status).toBe('sent');
    expect(run1.body.articleCount).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe('/hooks/abc/def');
    expect(received[0].body.text).toContain('FortiOS');
    expect(received[0].body.text).not.toContain('Oracle');

    const run2 = await adminA.req('POST', `/api/channels/${id}/run`);
    expect(run2.body.status).toBe('skipped');
    expect(received).toHaveLength(1);

    const hist = await adminA.req('GET', `/api/channels/${id}/deliveries`);
    expect(hist.body.deliveries.map((d: any) => d.status)).toEqual(['skipped', 'sent']);
  });

  it('uses the channel\'s own header and footer instead of the Hacker-Do branding', async () => {
    const ch = (await adminA.req('GET', '/api/channels')).body.channels[0];
    expect(ch.header).toBeNull();
    expect(ch.footer).toBeNull();

    expect((await adminA.req('PUT', `/api/channels/${ch.id}`, { header: 'x'.repeat(151) })).status).toBe(400);
    expect((await adminA.req('PUT', `/api/channels/${ch.id}`, { footer: 'a\nb\nc\nd' })).status).toBe(400);

    const upd = await adminA.req('PUT', `/api/channels/${ch.id}`, {
      header: 'Schub Security Alerts · {empresa} · {count} alertas',
      footer: 'Schub · Ciberseguridad gestionada\nsoc@schub.example',
    });
    expect(upd.status).toBe(200);
    expect(upd.body.channel.header).toBe('Schub Security Alerts · {empresa} · {count} alertas');

    /* A later edit that does not mention them keeps them. */
    const keep = await adminA.req('PUT', `/api/channels/${ch.id}`, { name: 'SOC' });
    expect(keep.body.channel.footer).toBe('Schub · Ciberseguridad gestionada\nsoc@schub.example');

    const { getSqlite } = await import('../db/client');
    getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('FortiOS @all second bug', 'Fortinet FortiOS', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/fortios-2');

    received.length = 0;
    const run = await adminA.req('POST', `/api/channels/${ch.id}/run`);
    expect(run.body.status).toBe('sent');
    const text: string = received[0].body.text;
    expect(text.split('\n')[0]).toBe('**Schub Security Alerts · Acme · 1 alertas**');
    expect(text).toContain('_Schub · Ciberseguridad gestionada_\n_soc@\u200bschub.example_');
    expect(text).toContain('@\u200ball');
    expect(text).not.toMatch(/Hacker-Do/);

    received.length = 0;
    expect((await adminA.req('POST', `/api/channels/${ch.id}/test`)).status).toBe(200);
    expect(received[0].body.text).toContain('Schub Security Alerts · Acme · 3 alertas');
    expect(received[0].body.text).not.toMatch(/Hacker-Do/);

    /* Footer '' = none; header null = back to default. */
    await adminA.req('PUT', `/api/channels/${ch.id}`, { header: null, footer: '' });
    received.length = 0;
    await adminA.req('POST', `/api/channels/${ch.id}/test`);
    expect(received[0].body.text).toContain('**Hacker-Do CyberPulse · Acme · 3');
    expect(received[0].body.text).not.toContain('hacker-do.es');

    await adminA.req('PUT', `/api/channels/${ch.id}`, { header: null, footer: null });
    received.length = 0;
    await adminA.req('POST', `/api/channels/${ch.id}/test`);
    expect(received[0].body.text).toMatch(/^Mensaje de prueba de Hacker-Do CyberPulse para Acme/);
  });

  it('delivers digests to Discord and Telegram', async () => {
    const { setWebhookTransport } = await import('../services/webhooks');
    const sent: Array<{ url: string; body: any }> = [];
    setWebhookTransport(async (url: URL, payload: unknown) => {
      sent.push({ url: url.toString(), body: payload });
      return { status: 200, body: '{"ok":true}' };
    });
    try {
      const sched = { type: 'interval', intervalHours: 6 };
      /* Validation */
      expect((await adminA.req('POST', '/api/channels', { name: 'd', type: 'discord', webhookUrl: 'https://evil.example/api/webhooks/1/x', schedule: sched })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { name: 't', type: 'telegram', telegram: { botToken: 'nope', chatId: '123' }, schedule: sched })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { name: 't', type: 'telegram', telegram: { botToken: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', chatId: 'not a chat' }, schedule: sched })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { name: 'l', type: 'linkedin', webhookUrl: 'x', schedule: sched })).status).toBe(400);

      const dc = await adminA.req('POST', '/api/channels', { name: 'Discord SOC', type: 'discord', webhookUrl: 'https://discord.com/api/webhooks/123456/SECRETtokenXYZ', minSeverity: 'low', verifiedOnly: false, schedule: sched });
      expect(dc.status).toBe(201);
      expect(JSON.stringify(dc.body)).not.toContain('SECRETtokenXYZ');
      const token = '123456789:AAFakeTokenFakeTokenFakeTokenFake12';
      const tg = await adminA.req('POST', '/api/channels', { name: 'Telegram SOC', type: 'telegram', telegram: { botToken: token, chatId: '-1001234567890' }, minSeverity: 'low', verifiedOnly: false, schedule: sched });
      expect(tg.status).toBe(201);
      expect(JSON.stringify(tg.body)).not.toContain('AAFakeToken');
      expect(tg.body.channel.telegram).toEqual({ chatId: '-1001234567890', botId: '123456789', tokenSet: true });

      const { getSqlite } = await import('../db/client');
      getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run('FortiOS <script> & @everyone [bug]', 'Fortinet FortiOS', 'TestFeed', 'critical', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/fortios-dc');

      expect((await adminA.req('POST', `/api/channels/${dc.body.channel.id}/run`)).body.status).toBe('sent');
      const d = sent.pop()!;
      expect(d.url).toBe('https://discord.com/api/webhooks/123456/SECRETtokenXYZ');
      expect(d.body.allowed_mentions).toEqual({ parse: [] });
      expect(d.body.content).toContain('🔴');
      expect(d.body.content).toContain('(<https://news.example/fortios-dc>)');
      expect(d.body.content).toContain('\\[bug\\]');

      expect((await adminA.req('POST', `/api/channels/${tg.body.channel.id}/run`)).body.status).toBe('sent');
      const t = sent.pop()!;
      expect(t.url).toBe(`https://api.telegram.org/bot${token}/sendMessage`);
      expect(t.body).toMatchObject({ chat_id: '-1001234567890', parse_mode: 'HTML', disable_web_page_preview: true });
      expect(t.body.text).toContain('<a href="https://news.example/fortios-dc">FortiOS &lt;script&gt; &amp; @everyone [bug]</a>');

      /* Updating without a token keeps the stored one; the chat can change. */
      const upd = await adminA.req('PUT', `/api/channels/${tg.body.channel.id}`, { telegram: { chatId: '@schub_alerts' } });
      expect(upd.status).toBe(200);
      expect(upd.body.channel.telegram.chatId).toBe('@schub_alerts');
      expect((await adminA.req('POST', `/api/channels/${tg.body.channel.id}/test`)).status).toBe(200);
      expect(sent.pop()!.url).toContain(token);

      /* Telegram errors come back readable, without the token. */
      setWebhookTransport(async () => ({ status: 400, body: '{"ok":false,"description":"Bad Request: chat not found"}' }));
      const fail = await adminA.req('POST', `/api/channels/${tg.body.channel.id}/test`);
      expect(fail.status).toBe(502);
      expect(fail.body.error).toContain('chat not found');
      expect(fail.body.error).not.toContain('AAFake');

      await adminA.req('DELETE', `/api/channels/${dc.body.channel.id}`);
      await adminA.req('DELETE', `/api/channels/${tg.body.channel.id}`);
    } finally {
      setWebhookTransport(null);
    }
  });

  it('splits long messages for Discord and Telegram', async () => {
    const { splitMessage } = await import('../services/webhooks');
    const text = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
    const parts = splitMessage(text, 1900);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 1900)).toBe(true);
    expect(parts.join('\n')).toBe(text);
  });

  it('runs LinkedIn channels with daily limits, an approval queue and scheduled posts', async () => {
    const { setLinkedInFetch } = await import('../services/linkedin/client');
    const { publishDuePosts } = await import('../services/linkedin/queueWorker');
    const { getSqlite } = await import('../db/client');
    const posts: any[] = [];
    let postStatus = 201;
    let n = 0;
    setLinkedInFetch((async (url: any, init: any) => {
      const u = String(url);
      if (u.endsWith('/oauth/v2/accessToken')) return new Response(JSON.stringify({ access_token: 'tok-alice', expires_in: 5183999, scope: 'openid,profile,w_member_social,w_organization_social,r_organization_admin' }), { status: 200 });
      if (u.endsWith('/v2/userinfo')) return new Response(JSON.stringify({ sub: 'alice123', name: 'Alice Admin' }), { status: 200 });
      if (u.includes('/rest/organizationAcls?')) return new Response(JSON.stringify({ elements: [{ roleAssignee: 'urn:li:person:alice123', role: 'ADMINISTRATOR', state: 'APPROVED', organization: 'urn:li:organization:777' }] }), { status: 200 });
      if (u.endsWith('/rest/organizations/777')) return new Response(JSON.stringify({ localizedName: 'Acme Corp' }), { status: 200 });
      if (u.endsWith('/rest/posts')) {
        posts.push(JSON.parse(init.body));
        return new Response('', { status: postStatus, headers: postStatus === 201 ? { 'x-restli-id': `urn:li:share:75000000000000000${n++}` } : {} });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch);
    const addArticle = (title: string) => getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(title, 'Fortinet FortiOS issue', 'TestFeed', 'critical', 'VULNERABILITY', new Date().toISOString(), `https://news.example/${encodeURIComponent(title)}`);
    try {
      process.env.LINKEDIN_CLIENT_ID = 'cid'; process.env.LINKEDIN_CLIENT_SECRET = 'sec';
      process.env.LINKEDIN_REDIRECT_URI = 'https://cyberpulse.example/api/linkedin/callback';
      process.env.LINKEDIN_ORG_POSTING = '1';
      const sched = { type: 'interval', intervalHours: 6 };

      /* Needs the creator's own LinkedIn connection. */
      expect((await adminA.req('POST', '/api/channels', { name: 'LI', type: 'linkedin', linkedin: { author: 'member' }, schedule: sched })).status).toBe(400);
      const r = await fetch(base + '/api/linkedin/connect?return=account', { headers: { cookie: adminA.cookie }, redirect: 'manual' });
      const st = new URL(r.headers.get('location')!).searchParams.get('state')!;
      expect(await (await fetch(base + `/api/linkedin/callback?code=c&state=${encodeURIComponent(st)}`)).text()).toContain('linkedin=connected');

      /* Own profile: publishes directly; one post per run, two per day. */
      const me = await adminA.req('POST', '/api/channels', {
        name: 'LI me', type: 'linkedin', minSeverity: 'low', schedule: sched,
        linkedin: { author: 'member', format: 'Quick Summary', language: 'en', postsPerRun: 1, maxPostsPerDay: 2 },
      });
      expect(me.status).toBe(201);
      expect(me.body.channel.linkedin).toMatchObject({ author: 'member', requireApproval: false, postsPerRun: 1, maxPostsPerDay: 2, owner: { name: 'alice' } });
      expect((await adminA.req('POST', `/api/channels/${me.body.channel.id}/test`)).status).toBe(200);
      expect(posts).toHaveLength(0);

      addArticle('FortiOS LI one');
      addArticle('FortiOS LI two');
      const run1 = await adminA.req('POST', `/api/channels/${me.body.channel.id}/run`);
      expect(run1.body.status).toBe('sent');
      expect(run1.body.detail).toContain('Published 1 post');
      expect(posts).toHaveLength(1);
      expect(posts[0].author).toBe('urn:li:person:alice123');
      expect(posts[0].commentary).not.toMatch(/^\s*[-→•]/m);
      expect((await adminA.req('POST', `/api/channels/${me.body.channel.id}/run`)).body.status).toBe('sent');
      expect(posts).toHaveLength(2);
      addArticle('FortiOS LI three');
      const limited = await adminA.req('POST', `/api/channels/${me.body.channel.id}/run`);
      expect(limited.body).toMatchObject({ status: 'skipped' });
      expect(limited.body.detail).toContain('Daily limit');
      expect(posts).toHaveLength(2);

      /* Company Page: goes to the approval queue by default. */
      const page = await adminA.req('POST', '/api/channels', {
        name: 'LI page', type: 'linkedin', minSeverity: 'low', schedule: sched,
        linkedin: { author: 'urn:li:organization:777', postsPerRun: 2, maxPostsPerDay: 3 },
      });
      expect(page.status).toBe(201);
      expect(page.body.channel.linkedin.requireApproval).toBe(true);
      addArticle('FortiOS LI four');
      const run3 = await adminA.req('POST', `/api/channels/${page.body.channel.id}/run`);
      expect(run3.body.detail).toContain('2 posts waiting for approval');
      expect(posts).toHaveLength(2);

      const q = await adminA.req('GET', '/api/linkedin/queue?status=pending');
      expect(q.body.canApprove).toBe(true);
      expect(q.body.posts).toHaveLength(2);
      expect(q.body.posts[0]).toMatchObject({ status: 'pending', author: 'urn:li:organization:777', authorLabel: 'Acme Corp', channel: { name: 'LI page' } });
      const [p1, p2] = q.body.posts;

      /* Operators neither see others' posts nor approve them; read-only users see no queue at all. */
      expect((await operatorA.req('GET', '/api/linkedin/queue')).body.posts).toHaveLength(0);
      expect((await operatorA.req('POST', `/api/linkedin/queue/${p1.id}/approve`)).status).toBe(403);
      expect((await operatorA.req('POST', `/api/linkedin/queue/${p1.id}/reject`)).status).toBe(403);
      expect((await memberA.req('GET', '/api/linkedin/queue')).status).toBe(403);

      /* Approve with an edit: published right away as the Page. */
      const ok = await adminA.req('POST', `/api/linkedin/queue/${p1.id}/approve`, { text: 'Edited by a human 🔍' });
      expect(ok.status).toBe(200);
      expect(ok.body.post).toMatchObject({ status: 'published', decidedBy: 'alice' });
      expect(ok.body.post.url).toContain('urn:li:share:');
      expect(posts[2]).toMatchObject({ author: 'urn:li:organization:777', commentary: 'Edited by a human 🔍' });
      expect((await adminA.req('POST', `/api/linkedin/queue/${p1.id}/approve`)).status).toBe(409);
      expect((await adminA.req('POST', `/api/linkedin/queue/${p2.id}/reject`)).body.post.status).toBe('rejected');

      /* Generate Post → Schedule: future only, published by the worker when due. */
      expect((await liAdmin.req('POST', '/api/linkedin/queue', { text: 'x', author: 'member', scheduledFor: new Date(Date.now() + 3600_000).toISOString() })).status).toBe(409);
      expect((await adminA.req('POST', '/api/linkedin/queue', { text: 'x', author: 'member', scheduledFor: '2020-01-01T00:00:00Z' })).status).toBe(400);
      const when = new Date(Date.now() + 3600_000).toISOString();
      const sch = await adminA.req('POST', '/api/linkedin/queue', { text: 'Scheduled post 🛡️', author: 'member', scheduledFor: when });
      expect(sch.status).toBe(201);
      expect(sch.body.post.status).toBe('scheduled');
      expect(await publishDuePosts()).toBe(0);
      expect(await publishDuePosts(new Date(Date.now() + 2 * 3600_000))).toBe(1);
      const done = (await adminA.req('GET', '/api/linkedin/queue?status=published')).body.posts.find((p: any) => p.id === sch.body.post.id);
      expect(done).toMatchObject({ status: 'published' });
      expect(posts[3]).toMatchObject({ author: 'urn:li:person:alice123', commentary: 'Scheduled post 🛡️' });

      /* Cancel before it goes out; failures are recorded. */
      const c = await adminA.req('POST', '/api/linkedin/queue', { text: 'Never', author: 'member', scheduledFor: when });
      expect((await adminA.req('POST', `/api/linkedin/queue/${c.body.post.id}/cancel`)).body.post.status).toBe('cancelled');
      postStatus = 500;
      const f = await adminA.req('POST', '/api/linkedin/queue', { text: 'Will fail', author: 'member', scheduledFor: when });
      await publishDuePosts(new Date(Date.now() + 2 * 3600_000));
      const failed = (await adminA.req('GET', '/api/linkedin/queue?status=failed')).body.posts.find((p: any) => p.id === f.body.post.id);
      expect(failed.error).toBeTruthy();
      postStatus = 201;

      /* Expired connection: the channel pauses itself. */
      getSqlite().prepare("UPDATE linkedin_accounts SET expires_at = '2020-01-01 00:00:00'").run();
      addArticle('FortiOS LI five');
      const exp = await adminA.req('POST', `/api/channels/${page.body.channel.id}/run`);
      expect(exp.body.status).toBe('error');
      expect(exp.body.detail).toContain('paused');
      const ch = (await adminA.req('GET', '/api/channels')).body.channels.find((x: any) => x.id === page.body.channel.id);
      expect(ch.active).toBe(false);

      for (const id of [me.body.channel.id, page.body.channel.id]) await adminA.req('DELETE', `/api/channels/${id}`);
      await adminA.req('DELETE', '/api/linkedin');
    } finally {
      setLinkedInFetch(null);
      for (const k of ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'LINKEDIN_REDIRECT_URI', 'LINKEDIN_ORG_POSTING']) delete process.env[k];
    }
  });

  it('blocks private webhook targets unless explicitly allowed', async () => {
    process.env.CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS = 'false';
    try {
      const ch = (await adminA.req('GET', '/api/channels')).body.channels[0];
      const r = await adminA.req('POST', `/api/channels/${ch.id}/test`);
      expect(r.status).toBe(502);
      expect(r.body.error).toMatch(/non-public/);
    } finally {
      process.env.CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS = 'true';
    }
  });

  it('delivers digests by email through the channel\'s own SMTP server', async () => {
    const { setMailTransportFactory } = await import('../services/mail/send');
    const sent: any[] = [];
    const opened: any[] = [];
    let failWith: any = null;
    setMailTransportFactory((options) => {
      opened.push(options);
      return {
        sendMail: async (m: any) => { if (failWith) throw failWith; sent.push(m); return {} as any; },
        close: () => {},
      } as any;
    });
    try {
      const smtp = { host: 'smtp.gmail.com', port: 587, user: 'bot@acme.example', password: 'abcd efgh ijkl mnop', fromAddress: 'alerts@acme.example', fromName: 'Acme SOC' };
      const base = { name: 'Zeta mail', type: 'email', schedule: { type: 'interval', intervalHours: 6 }, minSeverity: 'low', verifiedOnly: false };

      expect((await adminA.req('POST', '/api/channels', { ...base, recipients: ['not-an-email'], smtp })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { ...base, recipients: ['a@acme.example'], smtp: { ...smtp, port: 22 } })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { ...base, recipients: ['a@acme.example'], smtp: { ...smtp, host: 'http://x' } })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { ...base, recipients: ['a@acme.example\nBcc: x@evil.example'], smtp })).status).toBe(400);
      expect((await adminA.req('POST', '/api/channels', { ...base, recipients: ['a@acme.example'], smtp: { ...smtp, password: '' } })).status).toBe(400);

      const created = await adminA.req('POST', '/api/channels', {
        ...base,
        recipients: 'Ana@Acme.example, bob@acme.example; ana@acme.example',
        smtp,
        header: '{company}: {count} alertas',
        headerHtml: '<img src="https://cdn.acme.example/logo.png" alt="Acme" width="120"><script>alert(1)</script><h2 onclick="x()">{empresa} SOC</h2>',
        footerHtml: '<p style="color:#888;position:fixed">Acme SOC · <a href="javascript:alert(1)">x</a> <a href="https://acme.example">acme.example</a></p><img src="http://insecure.example/a.png">',
      });
      expect(created.status).toBe(201);
      const ch = created.body.channel;
      expect(JSON.stringify(created.body)).not.toContain('abcd');
      expect(ch.email.recipients).toEqual(['ana@acme.example', 'bob@acme.example']);
      expect(ch.email.smtp).toMatchObject({ host: 'smtp.gmail.com', port: 587, security: 'starttls', fromName: 'Acme SOC', passwordSet: true });
      expect(ch.webhookHint).toBe('2 recipients · smtp.gmail.com:587');
      expect(ch.headerHtml).not.toMatch(/script|onclick/);
      expect(ch.headerHtml).toContain('src="https://cdn.acme.example/logo.png"');
      expect(ch.footerHtml).not.toMatch(/javascript|position|insecure/);
      expect(ch.footerHtml).toContain('href="https://acme.example"');

      /* Editing other fields keeps recipients and the stored password. */
      const upd = await adminA.req('PUT', `/api/channels/${ch.id}`, { name: 'Zeta mail 2', smtp: { ...smtp, password: '' } });
      expect(upd.status).toBe(200);
      expect(upd.body.channel.email.smtp.passwordSet).toBe(true);
      expect(upd.body.channel.email.recipients).toHaveLength(2);

      const { getSqlite } = await import('../db/client');
      getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run('FortiOS <b>third</b> bug & more', 'Fortinet FortiOS', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/fortios-3');

      const run = await adminA.req('POST', `/api/channels/${ch.id}/run`);
      expect(run.body.status).toBe('sent');
      expect(run.body.detail).toMatch(/to 2 recipients/);
      expect(sent.map((m) => m.to)).toEqual(['ana@acme.example', 'bob@acme.example']);
      const m = sent[0];
      expect(m.from).toEqual({ name: 'Acme SOC', address: 'alerts@acme.example' });
      expect(m.subject).toMatch(/^Acme: \d+ alertas$/);
      expect(m.html).toContain('Acme SOC</h2>');
      expect(m.html).toContain('FortiOS &lt;b&gt;third&lt;/b&gt; bug &amp; more');
      expect(m.html).toContain('href="https://news.example/fortios-3"');
      expect(m.html).not.toMatch(/<script|javascript:/);
      expect(m.text).toContain('https://news.example/fortios-3');
      /* Connects to the resolved address, verifies the certificate against the name, demands TLS. */
      expect(opened[0]).toMatchObject({ port: 587, secure: false, requireTLS: true, auth: { user: 'bot@acme.example', pass: 'abcdefghijklmnop' } });
      expect(opened[0].tls).toMatchObject({ servername: 'smtp.gmail.com', rejectUnauthorized: true });
      expect(opened[0].host).not.toBe('smtp.gmail.com');

      sent.length = 0;
      expect((await adminA.req('POST', `/api/channels/${ch.id}/run`)).body.status).toBe('skipped');

      /* Test mail; a bad password is reported, not swallowed. */
      expect((await adminA.req('POST', `/api/channels/${ch.id}/test`)).status).toBe(200);
      expect(sent).toHaveLength(2);
      failWith = Object.assign(new Error('Invalid login'), { code: 'EAUTH', response: '535-5.7.8 Username and Password not accepted' });
      const bad = await adminA.req('POST', `/api/channels/${ch.id}/test`);
      expect(bad.status).toBe(502);
      expect(bad.body.error).toContain('EAUTH: 535-5.7.8');
      expect(bad.body.error).toContain('0/2 recipients');

      /* Preview: same sanitising, nothing stored or sent. */
      const prev = await adminA.req('POST', '/api/channels/preview-email', { header: 'Hola {company}', headerHtml: '<b>{company}</b><iframe src="https://x"></iframe>', footerHtml: '' });
      expect(prev.status).toBe(200);
      expect(prev.body.html).toContain('<b>Acme</b>');
      expect(prev.body.html).not.toContain('iframe');
      expect((await memberA.req('POST', '/api/channels/preview-email', {})).status).toBe(403);

      await adminA.req('DELETE', `/api/channels/${ch.id}`);
    } finally {
      setMailTransportFactory(null);
    }
  });

  it('refuses SMTP servers on private addresses unless explicitly allowed', async () => {
    const { sendEmail, MailError } = await import('../services/mail/send');
    process.env.CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS = 'false';
    try {
      const target = { recipients: ['a@acme.example'], smtp: { host: 'localhost', port: 587, security: 'starttls' as const, user: 'u', password: 'p', fromAddress: 'a@acme.example', fromName: '' } };
      await expect(sendEmail(target, { subject: 's', html: 'h', text: 't' })).rejects.toThrow(MailError);
      await expect(sendEmail(target, { subject: 's', html: 'h', text: 't' })).rejects.toThrow(/non-public/);
    } finally {
      process.env.CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS = 'true';
    }
  });

  it('connects a LinkedIn account per user and publishes as that member', async () => {
    const { setLinkedInFetch } = await import('../services/linkedin/client');
    const calls: Array<{ url: string; init: any }> = [];
    let postStatus = 201;
    setLinkedInFetch((async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      const u = String(url);
      if (u.endsWith('/oauth/v2/accessToken')) return new Response(JSON.stringify({ access_token: 'li-token-SECRET-123', expires_in: 5183999, scope: 'openid,profile,w_member_social' }), { status: 200 });
      if (u.endsWith('/v2/userinfo')) return new Response(JSON.stringify({ sub: 'abc123XYZ', name: 'Alice Example', picture: 'https://media.licdn.com/x.jpg' }), { status: 200 });
      if (u.endsWith('/rest/posts')) return new Response(postStatus === 201 ? '' : JSON.stringify({ message: 'Unauthorized' }), { status: postStatus, headers: postStatus === 201 ? { 'x-restli-id': 'urn:li:share:7212345678901234567' } : {} });
      if (u.endsWith('/oauth/v2/revoke')) return new Response('', { status: 200 });
      return new Response('nope', { status: 404 });
    }) as typeof fetch);
    try {
      /* Not configured: status says so, publishing is refused. */
      expect((await adminA.req('GET', '/api/linkedin')).body.configured).toBe(false);
      expect((await adminA.req('POST', '/api/linkedin/posts', { text: 'x' })).status).toBe(400);

      process.env.LINKEDIN_CLIENT_ID = 'cid123';
      process.env.LINKEDIN_CLIENT_SECRET = 'csecret456';
      process.env.LINKEDIN_REDIRECT_URI = 'https://cyberpulse.example/api/linkedin/callback';
      expect((await adminA.req('GET', '/api/linkedin')).body).toMatchObject({ configured: true, connected: false });

      /* Connect: redirect to LinkedIn with our state and the three scopes. */
      const r = await fetch(base + '/api/linkedin/connect?return=account', { headers: { cookie: liAdmin.cookie }, redirect: 'manual' });
      expect(r.status).toBe(302);
      const loc = new URL(r.headers.get('location')!);
      expect(loc.origin + loc.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
      expect(loc.searchParams.get('client_id')).toBe('cid123');
      expect(loc.searchParams.get('scope')).toBe('openid profile w_member_social');
      const state = loc.searchParams.get('state')!;
      expect(state.length).toBeGreaterThan(30);
      /* Needs a session. */
      expect((await fetch(base + '/api/linkedin/connect', { redirect: 'manual' })).status).toBe(401);

      /* Callback without a valid state does nothing. */
      const forged = await fetch(base + '/api/linkedin/callback?code=x&state=forged');
      expect(await forged.text()).toContain('linkedin=error');
      expect(calls).toHaveLength(0);

      /* Real callback (no cookie: LinkedIn's redirect does not carry it). */
      const cb = await fetch(base + `/api/linkedin/callback?code=authcode1&state=${encodeURIComponent(state)}`);
      const html = await cb.text();
      expect(html).toContain('linkedin=connected');
      expect(html).toContain('view=account');
      expect(calls[0].init.body).toContain('client_secret=csecret456');
      /* State is single use. */
      expect(await (await fetch(base + `/api/linkedin/callback?code=authcode1&state=${encodeURIComponent(state)}`)).text()).toContain('reason=expired');

      const st = await liAdmin.req('GET', '/api/linkedin');
      expect(st.body).toMatchObject({ connected: true, name: 'Alice Example' });
      expect(JSON.stringify(st.body)).not.toContain('li-token');
      /* Stored encrypted. */
      const { getSqlite } = await import('../db/client');
      const raw = getSqlite().prepare('SELECT access_token FROM linkedin_accounts').get() as { access_token: string };
      expect(raw.access_token).not.toContain('li-token');
      /* Another user is not connected. */
      expect((await adminA.req('GET', '/api/linkedin')).body.connected).toBe(false);

      /* Publish: escaped little-text, hashtags, versioned Posts API, CSRF required. */
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x' }, { csrf: false })).status).toBe(403);
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: '   ' })).status).toBe(400);
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'a'.repeat(3001) })).status).toBe(400);
      const pub = await liAdmin.req('POST', '/api/linkedin/posts', { text: 'Patch FortiOS (CVE-2026-1) now @team #CyberSecurity #FortiOS' });
      expect(pub.status).toBe(201);
      expect(pub.body.url).toBe('https://www.linkedin.com/feed/update/urn:li:share:7212345678901234567/');
      const post = calls.find((c) => c.url.endsWith('/rest/posts'))!;
      expect(post.init.headers.Authorization).toBe('Bearer li-token-SECRET-123');
      expect(post.init.headers['LinkedIn-Version']).toMatch(/^\d{6}$/);
      const body = JSON.parse(post.init.body);
      expect(body.author).toBe('urn:li:person:abc123XYZ');
      expect(body.commentary).toBe('Patch FortiOS \\(CVE-2026-1\\) now \\@team {hashtag|\\#|CyberSecurity} {hashtag|\\#|FortiOS}');
      expect((getSqlite().prepare('SELECT COUNT(*) n FROM linkedin_posts WHERE post_urn = \'urn:li:share:7212345678901234567\'').get() as { n: number }).n).toBe(1);

      /* LinkedIn revoked the token: the connection is dropped and the user asked to reconnect. */
      postStatus = 401;
      const gone = await liAdmin.req('POST', '/api/linkedin/posts', { text: 'again' });
      expect(gone.status).toBe(409);
      expect(gone.body.code).toBe('LINKEDIN_RECONNECT');
      expect((await liAdmin.req('GET', '/api/linkedin')).body.connected).toBe(false);

      /* Disconnect is idempotent. */
      expect((await liAdmin.req('DELETE', '/api/linkedin')).status).toBe(200);
    } finally {
      setLinkedInFetch(null);
      delete process.env.LINKEDIN_CLIENT_ID;
      delete process.env.LINKEDIN_CLIENT_SECRET;
      delete process.env.LINKEDIN_REDIRECT_URI;
    }
  });

  it('publishes as a LinkedIn Company Page when Community Management is enabled', async () => {
    const { setLinkedInFetch } = await import('../services/linkedin/client');
    const calls: Array<{ url: string; init: any }> = [];
    let postStatus = 201;
    let grantedScope = 'openid,profile,w_member_social,w_organization_social,r_organization_admin';
    let acls: any[] = [
      { roleAssignee: 'urn:li:person:abc123XYZ', role: 'ADMINISTRATOR', state: 'APPROVED', organization: 'urn:li:organization:111' },
      { roleAssignee: 'urn:li:person:abc123XYZ', role: 'ANALYST', state: 'APPROVED', organization: 'urn:li:organization:222' },
    ];
    setLinkedInFetch((async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      const u = String(url);
      if (u.endsWith('/oauth/v2/accessToken')) return new Response(JSON.stringify({ access_token: 'li-org-token', expires_in: 5183999, scope: grantedScope }), { status: 200 });
      if (u.endsWith('/v2/userinfo')) return new Response(JSON.stringify({ sub: 'abc123XYZ', name: 'Alice Example' }), { status: 200 });
      if (u.includes('/rest/organizationAcls?')) return new Response(JSON.stringify({ elements: acls }), { status: 200 });
      if (u.endsWith('/rest/organizations/111')) return new Response(JSON.stringify({ localizedName: 'Hacker-Do' }), { status: 200 });
      if (u.endsWith('/rest/organizations/333')) return new Response(JSON.stringify({ localizedName: 'Other Page' }), { status: 200 });
      if (u.endsWith('/rest/posts')) return new Response(postStatus === 201 ? '' : JSON.stringify({ message: 'Not enough permissions' }), { status: postStatus, headers: postStatus === 201 ? { 'x-restli-id': 'urn:li:share:7300000000000000001' } : {} });
      if (u.endsWith('/oauth/v2/revoke')) return new Response('', { status: 200 });
      return new Response('nope', { status: 404 });
    }) as typeof fetch);
    const connect = async () => {
      const r = await fetch(base + '/api/linkedin/connect?return=generate', { headers: { cookie: liAdmin.cookie }, redirect: 'manual' });
      const loc = new URL(r.headers.get('location')!);
      const cb = await fetch(base + `/api/linkedin/callback?code=c&state=${encodeURIComponent(loc.searchParams.get('state')!)}`);
      expect(await cb.text()).toContain('linkedin=connected');
      return loc.searchParams.get('scope');
    };
    try {
      process.env.LINKEDIN_CLIENT_ID = 'cid123';
      process.env.LINKEDIN_CLIENT_SECRET = 'csecret456';
      process.env.LINKEDIN_REDIRECT_URI = 'https://cyberpulse.example/api/linkedin/callback';

      /* Off by default: the Page scopes are not requested. */
      expect((await liAdmin.req('GET', '/api/linkedin')).body.orgPosting).toBe(false);
      process.env.LINKEDIN_ORG_POSTING = '1';
      expect(await connect()).toBe('openid profile w_member_social w_organization_social rw_organization_admin');

      /* Only Pages with a posting role, with their names. */
      const st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ orgPosting: true, connected: true, canPostAsMember: true, canPostAsOrganization: true });
      expect(st.organizations).toEqual([{ urn: 'urn:li:organization:111', name: 'Hacker-Do', role: 'ADMINISTRATOR' }]);

      /* Post as the Page; the audit row records the author. */
      const pub = await liAdmin.req('POST', '/api/linkedin/posts', { text: 'Hello from the Page', author: 'urn:li:organization:111' });
      expect(pub.status).toBe(201);
      const post = calls.filter((c) => c.url.endsWith('/rest/posts')).pop()!;
      expect(JSON.parse(post.init.body).author).toBe('urn:li:organization:111');
      const { getSqlite } = await import('../db/client');
      expect((getSqlite().prepare('SELECT author FROM linkedin_posts ORDER BY id DESC LIMIT 1').get() as { author: string }).author).toBe('urn:li:organization:111');

      /* A Page the member does not hold a posting role on is refused locally. */
      const before = calls.length;
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:organization:222' })).status).toBe(400);
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:person:someoneElse' })).status).toBe(400);
      expect(calls.length).toBe(before);
      /* Still possible as the member. */
      const asMe = await liAdmin.req('POST', '/api/linkedin/posts', { text: 'Me', author: 'member' });
      expect(asMe.status).toBe(201);
      expect(JSON.parse(calls.filter((c) => c.url.endsWith('/rest/posts')).pop()!.init.body).author).toBe('urn:li:person:abc123XYZ');

      /* LinkedIn refuses the Page (role removed): clear 403, connection kept. */
      postStatus = 403;
      const denied = await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:organization:111' });
      expect(denied.status).toBe(403);
      expect(denied.body.error).toContain('admin');
      expect((await liAdmin.req('GET', '/api/linkedin')).body.connected).toBe(true);
      postStatus = 201;

      /* Refresh picks up a new Page. */
      acls = [...acls, { roleAssignee: 'urn:li:person:abc123XYZ', role: 'CONTENT_ADMINISTRATOR', state: 'APPROVED', organization: 'urn:li:organization:333' }];
      const ref = await liAdmin.req('POST', '/api/linkedin/organizations/refresh');
      expect(ref.status).toBe(200);
      expect(ref.body.organizations.map((o: any) => o.name)).toEqual(['Hacker-Do', 'Other Page']);

      /* An app with only Community Management (no OpenID): member id from the
         page roles, posting as the member refused. */
      process.env.LINKEDIN_SCOPES = 'w_organization_social r_organization_admin';
      grantedScope = 'w_organization_social,r_organization_admin';
      expect(await connect()).toBe('w_organization_social r_organization_admin');
      const st2 = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st2).toMatchObject({ canPostAsMember: false, canPostAsOrganization: true, name: null });
      expect(st2.organizations).toHaveLength(2);
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'member' })).status).toBe(400);
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:organization:333' })).status).toBe(201);

      /* A token without the Page scope never exposes Pages. */
      delete process.env.LINKEDIN_SCOPES;
      grantedScope = 'openid,profile,w_member_social';
      await connect();
      const st3 = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st3).toMatchObject({ canPostAsOrganization: false, organizations: [] });
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:organization:111' })).status).toBe(400);
      expect((await liAdmin.req('DELETE', '/api/linkedin')).status).toBe(200);
    } finally {
      setLinkedInFetch(null);
      for (const k of ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'LINKEDIN_REDIRECT_URI', 'LINKEDIN_ORG_POSTING', 'LINKEDIN_SCOPES']) delete process.env[k];
    }
  });

  it('uses a separate Community Management app for Company Pages', async () => {
    const { setLinkedInFetch } = await import('../services/linkedin/client');
    const calls: Array<{ url: string; init: any }> = [];
    setLinkedInFetch((async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      const u = String(url);
      if (u.endsWith('/oauth/v2/accessToken')) {
        const pages = String(init.body).includes('client_id=pagesApp');
        return new Response(JSON.stringify(pages
          ? { access_token: 'tok-pages', expires_in: 5183999, scope: 'w_organization_social,r_organization_admin' }
          : { access_token: 'tok-main', expires_in: 5183999, scope: 'openid,profile,w_member_social' }), { status: 200 });
      }
      if (u.endsWith('/v2/userinfo')) return new Response(JSON.stringify({ sub: 'abc123XYZ', name: 'Alice Example' }), { status: 200 });
      if (u.includes('/rest/organizationAcls?')) return new Response(JSON.stringify({ elements: [{ roleAssignee: 'urn:li:person:abc123XYZ', role: 'ADMINISTRATOR', state: 'APPROVED', organization: 'urn:li:organization:111' }] }), { status: 200 });
      if (u.endsWith('/rest/organizations/111')) return new Response(JSON.stringify({ localizedName: 'Example Corp' }), { status: 200 });
      if (u.endsWith('/rest/posts')) return new Response('', { status: 201, headers: { 'x-restli-id': 'urn:li:share:7400000000000000001' } });
      if (u.endsWith('/oauth/v2/revoke')) return new Response('', { status: 200 });
      return new Response('nope', { status: 404 });
    }) as typeof fetch);
    const connect = async (app: string) => {
      const r = await fetch(base + `/api/linkedin/connect?return=account&app=${app}`, { headers: { cookie: liAdmin.cookie }, redirect: 'manual' });
      const loc = new URL(r.headers.get('location')!);
      const cb = await fetch(base + `/api/linkedin/callback?code=c&state=${encodeURIComponent(loc.searchParams.get('state')!)}`);
      expect(await cb.text()).toContain('linkedin=connected');
      return { clientId: loc.searchParams.get('client_id'), scope: loc.searchParams.get('scope') };
    };
    try {
      process.env.LINKEDIN_CLIENT_ID = 'mainApp';
      process.env.LINKEDIN_CLIENT_SECRET = 'mainSecret';
      process.env.LINKEDIN_PAGES_CLIENT_ID = 'pagesApp';
      process.env.LINKEDIN_PAGES_CLIENT_SECRET = 'pagesSecret';
      process.env.LINKEDIN_REDIRECT_URI = 'https://cyberpulse.example/api/linkedin/callback';

      let st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ configured: true, orgPosting: true, memberPosting: true, pagesApp: true, connected: false, pagesConnection: { connected: false } });

      /* Each app asks only for its own permissions. */
      expect(await connect('main')).toEqual({ clientId: 'mainApp', scope: 'openid profile w_member_social' });
      st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ connected: true, canPostAsMember: true, canPostAsOrganization: false, organizations: [], pagesConnection: { connected: false } });
      expect(await connect('pages')).toEqual({ clientId: 'pagesApp', scope: 'w_organization_social rw_organization_admin' });
      expect(calls.filter((c) => c.url.endsWith('/accessToken')).pop()!.init.body).toContain('client_secret=pagesSecret');
      st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ canPostAsMember: true, canPostAsOrganization: true, name: 'Alice Example', pagesConnection: { connected: true } });
      expect(st.organizations).toEqual([{ urn: 'urn:li:organization:111', name: 'Example Corp', role: 'ADMINISTRATOR' }]);

      /* Each author uses the token of its own connection. */
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'Page post', author: 'urn:li:organization:111' })).status).toBe(201);
      let post = calls.filter((c) => c.url.endsWith('/rest/posts')).pop()!;
      expect(post.init.headers.Authorization).toBe('Bearer tok-pages');
      expect(JSON.parse(post.init.body).author).toBe('urn:li:organization:111');
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'My post', author: 'member' })).status).toBe(201);
      post = calls.filter((c) => c.url.endsWith('/rest/posts')).pop()!;
      expect(post.init.headers.Authorization).toBe('Bearer tok-main');
      expect(JSON.parse(post.init.body).author).toBe('urn:li:person:abc123XYZ');

      /* Refresh goes through the pages connection. */
      expect((await liAdmin.req('POST', '/api/linkedin/organizations/refresh')).body.organizations).toHaveLength(1);

      /* Disconnecting the pages app keeps the profile connection, and revokes with the right app. */
      expect((await liAdmin.req('DELETE', '/api/linkedin?app=pages')).status).toBe(200);
      expect(calls.filter((c) => c.url.endsWith('/revoke')).pop()!.init.body).toContain('client_id=pagesApp');
      st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ connected: true, canPostAsMember: true, canPostAsOrganization: false, organizations: [], pagesConnection: { connected: false } });
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'urn:li:organization:111' })).status).toBe(400);

      /* Only the pages app configured: no personal posting offered. */
      await connect('pages');
      delete process.env.LINKEDIN_CLIENT_ID;
      st = (await liAdmin.req('GET', '/api/linkedin')).body;
      expect(st).toMatchObject({ memberPosting: false, canPostAsMember: false, canPostAsOrganization: true });
      expect((await liAdmin.req('POST', '/api/linkedin/posts', { text: 'x', author: 'member' })).status).toBe(409);
      expect((await liAdmin.req('GET', '/api/linkedin/connect?app=main')).status).toBe(400);

      /* Disconnect without ?app clears everything. */
      process.env.LINKEDIN_CLIENT_ID = 'mainApp';
      expect((await liAdmin.req('DELETE', '/api/linkedin')).status).toBe(200);
      expect((await liAdmin.req('GET', '/api/linkedin')).body).toMatchObject({ connected: false, pagesConnection: { connected: false } });
    } finally {
      setLinkedInFetch(null);
      for (const k of ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET', 'LINKEDIN_PAGES_CLIENT_ID', 'LINKEDIN_PAGES_CLIENT_SECRET', 'LINKEDIN_REDIRECT_URI']) delete process.env[k];
    }
  });

  it('cuts off a disabled company immediately', async () => {
    await root.req('PATCH', `/api/admin/tenants/${tenantA}`, { active: false });
    expect((await adminA.req('GET', '/api/tech-stack')).status).toBe(401);
    expect((await new Client().req('POST', '/api/auth/login', { username: 'alice', password: PW })).status).toBe(403);
    await root.req('PATCH', `/api/admin/tenants/${tenantA}`, { active: true });
  });

  it('deletes a company only with its name confirmed', async () => {
    expect((await root.req('DELETE', `/api/admin/tenants/${tenantB}`, { confirmName: 'nope' })).status).toBe(400);
    expect((await root.req('DELETE', `/api/admin/tenants/${tenantB}`, { confirmName: 'globex' })).status).toBe(200);
    expect((await new Client().req('POST', '/api/auth/login', { username: 'bob', password: PW })).status).toBe(401);
  });
});

describe('login lockout', () => {
  it('locks an account after five failures, including bad 2FA codes', async () => {
    const { createUser, startTotpEnrolment, confirmTotpEnrolment } = await import('../services/auth/userService');
    const { totpCode } = await import('../services/auth/totp');
    const { getSqlite } = await import('../db/client');
    const t = getSqlite().prepare(`INSERT INTO tenants (name) VALUES ('LockCo')`).run();
    const uid = await createUser({ username: 'locky', password: PW, role: 'admin', tenantId: Number(t.lastInsertRowid) });
    const secret = startTotpEnrolment(uid);
    expect(confirmTotpEnrolment(uid, totpCode(secret, Math.floor(Date.now() / 30000)))).toBe(true);

    for (let i = 0; i < 5; i++) {
      const r = await new Client().req('POST', '/api/auth/login', { username: 'locky', password: PW, totp: '000000' });
      expect(r.status).toBe(401);
    }
    const locked = await new Client().req('POST', '/api/auth/login', {
      username: 'locky', password: PW, totp: totpCode(secret, Math.floor(Date.now() / 30000) + 1),
    });
    expect(locked.status).toBe(429);
  });

  it('cannot be bypassed by sending the guesses in parallel', async () => {
    const { createUser } = await import('../services/auth/userService');
    const { getSqlite } = await import('../db/client');
    const t = getSqlite().prepare(`INSERT INTO tenants (name) VALUES ('RaceCo')`).run();
    await createUser({ username: 'racer', password: PW, role: 'admin', tenantId: Number(t.lastInsertRowid) });

    const guesses = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      new Client().req('POST', '/api/auth/login', { username: 'racer', password: `wrong-password-${i}` })));
    /* At most five guesses are actually checked; the rest are refused. */
    expect(guesses.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(guesses.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(7);
    /* And the account is now locked, even for the right password. */
    expect((await new Client().req('POST', '/api/auth/login', { username: 'racer', password: PW })).status).toBe(429);
  });

  it('accepts a 2FA code only once, even from parallel requests', async () => {
    const { createUser, startTotpEnrolment, confirmTotpEnrolment } = await import('../services/auth/userService');
    const { totpCode } = await import('../services/auth/totp');
    const { getSqlite } = await import('../db/client');
    const t = getSqlite().prepare(`INSERT INTO tenants (name) VALUES ('ReplayCo')`).run();
    const uid = await createUser({ username: 'replayer', password: PW, role: 'admin', tenantId: Number(t.lastInsertRowid) });
    const secret = startTotpEnrolment(uid);
    const step = Math.floor(Date.now() / 30000);
    expect(confirmTotpEnrolment(uid, totpCode(secret, step - 1))).toBe(true);

    const code = totpCode(secret, step);
    const both = await Promise.all([0, 1].map(() =>
      new Client().req('POST', '/api/auth/login', { username: 'replayer', password: PW, totp: code })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });
});

describe('application log (superadmin Logs tab)', () => {
  it('audits sign-ins and changes, and shows them only to the superadmin', async () => {
    const root = await new Client().login('root', PW);
    /* A failed and a successful sign-in, with the attempted username and IP. */
    await new Client().req('POST', '/api/auth/login', { username: 'root', password: 'wrong-password-123' });
    const created = await root.req('POST', '/api/admin/tenants', { name: 'Logco', admin: { username: 'logadmin', password: PW } });
    expect(created.status).toBe(201);
    const tenantId = created.body.tenant.id;
    const admin = await new Client().login('logadmin', PW);
    expect((await admin.req('POST', '/api/channels', { name: 'x', type: 'slack', webhookUrl: 'https://hooks.slack.com/services/T000/B000/SECRETSECRETSECRET', schedule: { type: 'interval', intervalHours: 6 }, minSeverity: 'low' })).status).toBeLessThan(500);
    console.log('[TESTLOG] token=abc123456789 and Bearer abcdefghijklmnop');

    /* Only the superadmin. */
    expect((await admin.req('GET', '/api/admin/logs')).status).toBe(403);
    expect((await new Client().req('GET', '/api/admin/logs')).status).toBe(401);

    const all = await root.req('GET', '/api/admin/logs?kind=audit&limit=500');
    expect(all.status).toBe(200);
    const msgs = all.body.entries.map((e: any) => `${e.message} ${e.username ?? ''} ${e.tenantId ?? ''}`);
    expect(msgs.some((m: string) => m.startsWith('auth.login failed') && m.includes('root'))).toBe(true);
    expect(msgs.some((m: string) => m.startsWith('auth.login ok') && m.includes('logadmin'))).toBe(true);
    expect(msgs.some((m: string) => m.startsWith('company.create ok'))).toBe(true);
    const ch = all.body.entries.find((e: any) => e.message.startsWith('channel.create'));
    expect(ch).toMatchObject({ username: 'logadmin', tenantId, level: expect.any(String) });
    expect(ch.ip).toBeTruthy();
    /* Bodies are never logged. */
    expect(JSON.stringify(all.body)).not.toContain('SECRETSECRET');
    expect(JSON.stringify(all.body)).not.toContain(PW);

    /* Filters: level, search, paging. */
    const warn = await root.req('GET', '/api/admin/logs?level=warn&q=auth.login');
    expect(warn.body.entries.length).toBeGreaterThan(0);
    expect(warn.body.entries.every((e: any) => e.level === 'warn' && e.message.includes('auth.login'))).toBe(true);
    const page1 = await root.req('GET', '/api/admin/logs?limit=2');
    expect(page1.body.entries).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);
    const page2 = await root.req('GET', `/api/admin/logs?limit=2&before=${page1.body.entries[1].id}`);
    expect(page2.body.entries[0].id).toBeLessThan(page1.body.entries[1].id);
    const newer = await root.req('GET', `/api/admin/logs?after=${page1.body.entries[0].id}`);
    expect(newer.body.entries.every((e: any) => e.id > page1.body.entries[0].id)).toBe(true);

    /* Sources and the text export. */
    const src = await root.req('GET', '/api/admin/logs/sources');
    expect(src.body.sources.map((s: any) => s.source)).toContain('AUDIT');
    const txt = await root.req('GET', '/api/admin/logs/export.txt?kind=audit');
    expect(typeof txt.body).toBe('string');
    expect(txt.body).toMatch(/INFO +\[AUDIT\] company\.create ok/);
  });
});


describe('assets (what runs the stack)', () => {
  const root = new Client();
  const admin = new Client();
  const other = new Client();
  const member = new Client();
  let assetWeb = 0;

  it('creates, validates and isolates assets per company', async () => {
    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Assetco', language: 'es', admin: { username: 'asa', password: PW } })).status).toBe(201);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Othercorp', language: 'en', admin: { username: 'oto', password: PW } })).status).toBe(201);
    await admin.login('asa', PW);
    await other.login('oto', PW);

    const web = await admin.req('POST', '/api/assets', {
      name: 'WEB01', type: 'server', criticality: 'high', environment: 'prod',
      hostname: 'web01.assetco.local', ip: '10.0.0.10, 2001:db8::10', brand: 'Dell', model: 'PowerEdge R650',
    });
    expect(web.status).toBe(201);
    expect(web.body.item).toMatchObject({ name: 'WEB01', criticality: 'high', ip: '10.0.0.10, 2001:db8::10', brand: 'Dell', model: 'PowerEdge R650' });
    assetWeb = web.body.item.id;

    expect((await admin.req('POST', '/api/assets', { name: 'web01' })).status).toBe(409);
    expect((await admin.req('POST', '/api/assets', { name: 'X', ip: '10.0.0.300' })).status).toBe(400);
    expect((await admin.req('POST', '/api/assets', { name: 'X', hostname: 'bad host!' })).status).toBe(400);
    expect((await admin.req('POST', '/api/assets', { name: 'X', criticality: 'extreme' })).status).toBe(400);
    expect((await admin.req('POST', '/api/assets', { name: 'X', type: 'spaceship' })).status).toBe(400);
    expect((await admin.req('POST', '/api/assets', { name: '' })).status).toBe(400);

    /* Another company can neither see, edit, delete nor link it. */
    expect((await other.req('GET', '/api/assets')).body.assets).toHaveLength(0);
    expect((await other.req('PUT', `/api/assets/${assetWeb}`, { name: 'Hijack' })).status).toBe(404);
    expect((await other.req('DELETE', `/api/assets/${assetWeb}`)).status).toBe(404);
    expect((await other.req('POST', '/api/tech-stack', { technology: 'Zimbra', assetIds: [assetWeb] })).status).toBe(400);

    /* Members read, never write. */
    expect((await admin.req('POST', '/api/users', { username: 'asm', password: PW, role: 'member' })).status).toBe(201);
    await member.login('asm', PW);
    expect((await member.req('GET', '/api/assets')).body.assets).toHaveLength(1);
    expect((await member.req('POST', '/api/assets', { name: 'M' })).status).toBe(403);
    expect((await member.req('PUT', `/api/assets/${assetWeb}`, { name: 'M' })).status).toBe(403);
  });

  it('links assets to stack rows from the stack, the asset and the CSV', async () => {
    const zimbra = await admin.req('POST', '/api/tech-stack', { technology: 'Zimbra', version: '9.0', assetIds: [assetWeb] });
    expect(zimbra.status).toBe(201);
    expect(zimbra.body.item.assets.map((a: any) => a.name)).toEqual(['WEB01']);

    /* CSV: new assets are created, existing rows get the listed assets. */
    const csv = 'technology,version,vendor,category,assets\nZimbra,9.0,Synacor,Email,MAIL01|web01\nNginx,1.24,,Web Server,WEB01; LB01\n';
    const preview = await admin.req('POST', '/api/tech-stack/import?dryRun=true&mode=append', undefined, { raw: csv });
    expect(preview.body.toInsert).toBe(1);
    expect(preview.body.assetLinksToExisting).toBe(1);
    expect(preview.body.assetsToCreate.sort()).toEqual(['LB01', 'MAIL01']);
    const done = await admin.req('POST', '/api/tech-stack/import?mode=append', undefined, { raw: csv });
    expect(done.body.imported).toBe(1);
    expect(done.body.assetsCreated).toBe(2);

    const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
    const byTech = Object.fromEntries(stack.map((s: any) => [s.technology, s.assets.map((a: any) => a.name)]));
    expect(byTech).toEqual({ Nginx: ['LB01', 'WEB01'], Zimbra: ['MAIL01', 'WEB01'] });

    /* Export round-trips the assets column. */
    const exported = await admin.req('GET', '/api/tech-stack/export.csv');
    expect(String(exported.body)).toContain('assets');
    expect(String(exported.body)).toMatch(/Zimbra,9\.0,,,MAIL01\|WEB01/);

    /* Editing a row's assets replaces them; omitting assetIds keeps them. */
    const nginx = stack.find((s: any) => s.technology === 'Nginx');
    const kept = await admin.req('PUT', `/api/tech-stack/${nginx.id}`, { technology: 'Nginx', version: '1.24' });
    expect(kept.body.item.assets).toHaveLength(2);
    const replaced = await admin.req('PUT', `/api/tech-stack/${nginx.id}`, { technology: 'Nginx', version: '1.24', assetIds: [] });
    expect(replaced.body.item.assets).toHaveLength(0);

    /* From the asset side. */
    const assets = (await admin.req('GET', '/api/assets')).body.assets;
    const lb = assets.find((a: any) => a.name === 'LB01');
    const upd = await admin.req('PUT', `/api/assets/${lb.id}`, { name: 'LB01', criticality: 'low', stackItemIds: [nginx.id] });
    expect(upd.body.item.stackItemIds).toEqual([nginx.id]);

    /* Deleting an asset unlinks it; deleting a stack row unlinks its assets. */
    const mail = assets.find((a: any) => a.name === 'MAIL01');
    expect((await admin.req('DELETE', `/api/assets/${mail.id}`)).status).toBe(200);
    const z = (await admin.req('GET', '/api/tech-stack')).body.stack.find((s: any) => s.technology === 'Zimbra');
    expect(z.assets.map((a: any) => a.name)).toEqual(['WEB01']);
  });

  it('shows affected assets on My Stack, in opted-in digests only, filtered by criticality', async () => {
    const { getSqlite } = await import('../db/client');
    getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('Zimbra Collaboration zero-day exploited', 'Synacor Zimbra flaw', 'TestFeed', 'critical', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/zimbra');
    getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('Nginx resolver bug patched', 'nginx 1.24 fix', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/nginx');

    const news = (await admin.req('GET', '/api/tech-stack/news')).body.news;
    const zimbraNews = news.find((n: any) => n.url === 'https://news.example/zimbra');
    expect(zimbraNews.affectedAssets.map((a: any) => a.name)).toEqual(['WEB01']);

    /* Default: no assets in the message. */
    const plain = await admin.req('POST', '/api/channels', { name: 'plain', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', verifiedOnly: false, schedule: { type: 'interval', intervalHours: 6 } });
    expect(plain.body.channel.includeAssets).toBe(false);
    received.length = 0;
    expect((await admin.req('POST', `/api/channels/${plain.body.channel.id}/run`)).body.status).toBe('sent');
    expect(received[0].body.text).toContain('Zimbra');
    expect(received[0].body.text).not.toContain('WEB01');

    /* Opted in: assets with their criticality. */
    const withAssets = await admin.req('POST', '/api/channels', { name: 'soc', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', verifiedOnly: false, includeAssets: true, schedule: { type: 'interval', intervalHours: 6 } });
    expect(withAssets.body.channel.includeAssets).toBe(true);
    received.length = 0;
    await admin.req('POST', `/api/channels/${withAssets.body.channel.id}/run`);
    expect(received[0].body.text).toMatch(/🖥 WEB01 · web01\.assetco\.local · 10\.0\.0\.10, 2001:db8::10 \\?\(alta\\?\)/);
    /* Grouped by asset criticality, critical assets first. */
    expect(received[0].body.text).toMatch(/ACTIVOS CRÍTICOS/);

    /* Only news affecting a high-criticality asset: Nginx (LB01, low) is dropped. */
    const critical = await admin.req('POST', '/api/channels', { name: 'crit', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', verifiedOnly: false, minAssetCriticality: 'high', schedule: { type: 'interval', intervalHours: 6 } });
    received.length = 0;
    const run = await admin.req('POST', `/api/channels/${critical.body.channel.id}/run`);
    expect(run.body.articleCount).toBe(1);
    expect(received[0].body.text).toContain('Zimbra');
    expect(received[0].body.text).not.toContain('Nginx');
    expect(received[0].body.text).not.toContain('WEB01');
    expect((await admin.req('POST', '/api/channels', { name: 'bad', type: 'rocketchat', webhookUrl: hookUrl, minAssetCriticality: 'extreme', schedule: { type: 'interval', intervalHours: 6 } })).status).toBe(400);
  });

  it('never includes assets in the AI summary prompt or LinkedIn', async () => {
    const { selectCandidates, withAssets, aiSummary } = await import('../services/digest');
    const { assetRepository } = await import('../repositories/assetRepository');
    const { tenantStack } = await import('../services/stackNews');
    const { tenantRepository } = await import('../repositories/tenantRepository');
    const tenant = tenantRepository.listBasic().find((t: any) => t.name === 'Assetco')!;
    const links = assetRepository.linksByStackItem(tenant.id);
    const channel = { id: 999999, type: 'slack', verifiedOnly: false, minSeverity: 'low', maxItems: 10, lastSentAt: null, minAssetCriticality: null } as any;
    const items = await selectCandidates(channel, tenantStack(tenant.id), new Date(), links);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.assets === undefined)).toBe(true);
    expect(withAssets(items, links).some((i) => i.assets?.some((a) => a.name === 'WEB01'))).toBe(true);
    /* No AI key configured: no call; the prompt builder is never given assets anyway. */
    expect(await aiSummary(tenant.id, 'es', items)).toBeNull();

    /* Asset options are forced off for LinkedIn, whatever the request says. */
    const { parseAssetOptions } = await import('../controllers/channelController');
    expect(parseAssetOptions('linkedin', { includeAssets: true, minAssetCriticality: 'high' })).toEqual({ includeAssets: false, minAssetCriticality: null });
    expect(parseAssetOptions('linkedin', {}, { includeAssets: true, minAssetCriticality: 'high' })).toEqual({ includeAssets: false, minAssetCriticality: null });
    expect(parseAssetOptions('slack', { includeAssets: true })).toEqual({ includeAssets: true, minAssetCriticality: null });
  });
  it('sums My Stack over every company for platform staff with no company picked', async () => {
    /* Othercorp runs Zimbra too: the article appears once, with both companies. */
    expect((await other.req('POST', '/api/tech-stack', { technology: 'Zimbra' })).status).toBe(201);
    const res = await root.req('GET', '/api/tech-stack/news/all');
    expect(res.status).toBe(200);
    const zimbra = res.body.news.filter((n: any) => n.url === 'https://news.example/zimbra');
    expect(zimbra).toHaveLength(1);
    expect(zimbra[0].tenants.map((t: any) => t.name).sort()).toEqual(['Assetco', 'Othercorp']);
    expect(zimbra[0].affectedAssets.map((a: any) => a.name)).toContain('WEB01');
    expect(res.body.tenants.map((t: any) => t.name)).toEqual(expect.arrayContaining(['Assetco', 'Othercorp']));
    expect(res.body.stackItems).toBeGreaterThan(1);
    expect(res.body.statistics.matchedArticles).toBe(res.body.news.length);

    /* Company users only ever see their own company. */
    expect((await admin.req('GET', '/api/tech-stack/news/all')).status).toBe(403);
    expect((await other.req('GET', '/api/tech-stack/news/all')).status).toBe(403);
  });
});

describe('assets CSV import/export', () => {
  const admin = new Client();
  const member = new Client();

  it('previews, creates, updates and links assets from a CSV', async () => {
    await admin.login('asa', PW);
    /* Spanish headers and values, semicolons, IPs and technologies in one cell. */
    const csv = '﻿Nombre;Tipo;Criticidad;Entorno;Hostname;IP;Marca;Modelo;Tecnologías\n' +
      'WEB01;servidor;media;prod;web01.assetco.es;10.0.0.10;HPE;DL380;Zimbra 9.0|Nginx\n' +
      'NEW-FW;firewall;Alta;prod;fw.assetco.local;"10.0.0.1, 203.0.113.9";Fortinet;FortiGate 60F;FortiOS\n' +
      'BAD1;spaceship;alta;;;;;;\n' +
      'BAD2;server;alta;;;10.0.0.999;;;\n' +
      'web01;server;baja;;;;;;\n';
    const preview = await admin.req('POST', '/api/assets/import?dryRun=true&mode=merge', undefined, { raw: csv });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ toCreate: 1, toUpdate: 1, toDelete: 0, duplicatesInFile: 1, errorCount: 2 });
    expect(preview.body.unknownTechnologies).toEqual(['FortiOS']);
    expect((await admin.req('GET', '/api/assets')).body.assets.find((a: any) => a.name === 'NEW-FW')).toBeUndefined();

    const done = await admin.req('POST', '/api/assets/import?mode=merge', undefined, { raw: csv });
    expect(done.body).toMatchObject({ created: 1, updated: 1, deleted: 0 });
    const list = (await admin.req('GET', '/api/assets')).body.assets;
    const web = list.find((a: any) => a.name === 'WEB01');
    expect(web).toMatchObject({ criticality: 'medium', brand: 'HPE', model: 'DL380', hostname: 'web01.assetco.es' });
    const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
    const idOf = (t: string) => stack.find((s: any) => s.technology === t).id;
    expect(web.stackItemIds.sort()).toEqual([idOf('Zimbra'), idOf('Nginx')].sort());
    expect(list.find((a: any) => a.name === 'NEW-FW')).toMatchObject({ type: 'firewall', criticality: 'high', ip: '10.0.0.1, 203.0.113.9' });

    /* A column left out keeps the stored value. */
    await admin.req('POST', '/api/assets/import?mode=merge', undefined, { raw: 'name,owner\nWEB01,Infra\n' });
    const web2 = (await admin.req('GET', '/api/assets')).body.assets.find((a: any) => a.name === 'WEB01');
    expect(web2).toMatchObject({ owner: 'Infra', brand: 'HPE', criticality: 'medium' });
    expect(web2.stackItemIds).toHaveLength(2);
  });

  it('exports, replaces and stays admin-only', async () => {
    const exported = String((await admin.req('GET', '/api/assets/export.csv')).body);
    expect(exported.split('\n')[0]).toContain('name,type,criticality');
    expect(exported).toMatch(/WEB01,server,medium,prod,web01\.assetco\.es,10\.0\.0\.10,HPE,DL380,Infra,,(Nginx 1\.24\|Zimbra 9\.0|Zimbra 9\.0\|Nginx 1\.24)/);
    expect(exported).toContain('"10.0.0.1;203.0.113.9"'.replace(/"/g, ''));

    const before = (await admin.req('GET', '/api/assets')).body.assets.length;
    const prev = await admin.req('POST', '/api/assets/import?dryRun=true&mode=replace', undefined, { raw: 'name\nWEB01\nNEW-FW\n' });
    expect(prev.body.toDelete).toBe(before - 2);
    const rep = await admin.req('POST', '/api/assets/import?mode=replace', undefined, { raw: 'name\nWEB01\nNEW-FW\n' });
    expect(rep.body.deleted).toBe(before - 2);
    expect((await admin.req('GET', '/api/assets')).body.assets.map((a: any) => a.name).sort()).toEqual(['NEW-FW', 'WEB01']);

    expect((await admin.req('POST', '/api/assets/import', undefined, { raw: 'tipo\nserver\n' })).body.errors[0].message).toMatch(/header/);
    await member.login('asm', PW);
    expect((await member.req('POST', '/api/assets/import?mode=merge', undefined, { raw: 'name\nX\n' })).status).toBe(403);
    expect((await member.req('GET', '/api/assets/export.csv')).status).toBe(200);
    expect(String((await member.req('GET', '/api/assets/template.csv')).body)).toContain('FW-PERIMETRO');
  });
});

describe('version-verified vulnerabilities', () => {
  const root = new Client();
  const admin = new Client();

  it('sends only CVEs confirmed against the installed version of each asset', async () => {
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const fixtures = path.join(__dirname, 'fixtures', 'cve');
    const calls: string[] = [];
    setCveTransport(async (url: string) => {
      calls.push(url);
      const id = decodeURIComponent(url.match(/CVE-\d{4}-\d+/)![0]);
      const file = path.join(fixtures, `${id}.${url.includes('nvd.nist.gov') ? 'nvd' : 'cve'}.json`);
      if (!fs.existsSync(file)) return new Response('{}', { status: 404 });
      return new Response(fs.readFileSync(file), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }, 0);
    try {
      await root.login('root', PW);
      expect((await root.req('POST', '/api/admin/tenants', { name: 'Verico', language: 'es', admin: { username: 'vera', password: PW } })).status).toBe(201);
      await admin.login('vera', PW);

      /* One nginx row; each asset reports its own version. */
      const row = (await admin.req('POST', '/api/tech-stack', { technology: 'nginx', vendor: 'F5' })).body.item;
      const old = (await admin.req('POST', '/api/assets', { name: 'EDGE-OLD', criticality: 'high', stackItemIds: [row.id], stackVersions: { [row.id]: '1.22.1' } })).body.item;
      expect(old.stackVersions).toEqual({ [row.id]: '1.22.1' });
      await admin.req('POST', '/api/assets/import?mode=merge', undefined, { raw: 'name,criticality,technologies\nEDGE-NEW,high,nginx 1.31.8\n' });
      const assets = (await admin.req('GET', '/api/assets')).body.assets;
      expect(assets.find((a: any) => a.name === 'EDGE-NEW').stackVersions).toEqual({ [row.id]: '1.31.8' });
      /* Editing the stack row keeps per-asset versions. */
      await admin.req('PUT', `/api/tech-stack/${row.id}`, { technology: 'nginx', vendor: 'F5', assetIds: assets.map((a: any) => a.id) });
      const stackRow = (await admin.req('GET', '/api/tech-stack')).body.stack[0];
      expect(Object.fromEntries(stackRow.assets.map((a: any) => [a.name, a.version]))).toEqual({ 'EDGE-NEW': '1.31.8', 'EDGE-OLD': '1.22.1' });

      const { getSqlite } = await import('../db/client');
      const ins = getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      ins.run('nginx mp4 module flaw (CVE-2024-7347)', 'Over-read in ngx_http_mp4_module', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/nginx-7347');
      ins.run('nginx tuning tips', 'How to tune nginx workers', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/nginx-tips');
      ins.run('PHP-CGI argument injection CVE-2024-4577 mentions nginx setups', 'nginx + php-fpm', 'TestFeed', 'critical', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/php-4577');

      /* Default channel = verified only. */
      const ch = await admin.req('POST', '/api/channels', { name: 'SOC', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', includeAssets: true, schedule: { type: 'interval', intervalHours: 6 } });
      expect(ch.body.channel.verifiedOnly).toBe(true);
      received.length = 0;
      const run = await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`);
      expect(run.body.status).toBe('sent');
      expect(run.body.articleCount).toBe(1);
      const text = received[0].body.text;
      expect(text).toContain('CVE-2024-7347');
      /* Rocket.Chat markdown escapes the parentheses. */
      expect(text.replace(/\\/g, '')).toContain('🔧 nginx 1.22.1 → actualizar a 1.27.1');
      expect(text).toContain('CVE-2024-7347');
      expect(text.replace(/\\/g, '')).toMatch(/ACTIVOS CRÍTICOS \(1\)/);
      expect(text).toMatch(/1 alta/);
      expect(text).toContain('EDGE-OLD');
      expect(text).not.toContain('EDGE-NEW');
      expect(text).not.toContain('tuning');
      expect(text).not.toContain('PHP-CGI');
      expect(calls.some((u) => u.includes('cveawg.mitre.org'))).toBe(true);

      /* Patching the last vulnerable asset clears it: nothing more to send. */
      await admin.req('PUT', `/api/assets/${old.id}`, { name: 'EDGE-OLD', criticality: 'high', stackItemIds: [row.id], stackVersions: { [row.id]: '1.27.1' } });
      const newsRes = await admin.req('GET', '/api/tech-stack/news');
      const news = newsRes.body.news;
      const n7347 = news.find((n: any) => n.url === 'https://news.example/nginx-7347');
      expect(n7347.vuln.status).toBe('not_affected');
      expect(news.find((n: any) => n.url === 'https://news.example/nginx-tips').vuln.status).toBe('no_cve');
      expect(news.find((n: any) => n.url === 'https://news.example/php-4577').vuln.status).toBe('not_affected');

      getSqlite().prepare('DELETE FROM channel_sent_articles').run();
      const again = await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`);
      expect(again.body.status).toBe('skipped');
      expect(again.body.detail).toMatch(/No confirmed vulnerabilities/);

      /* Opting out restores the old behaviour (every stack match). */
      const upd = await admin.req('PUT', `/api/channels/${ch.body.channel.id}`, { verifiedOnly: false });
      expect(upd.body.channel.verifiedOnly).toBe(false);

      /* CPE override validation. */
      expect((await admin.req('PUT', `/api/tech-stack/${row.id}`, { technology: 'nginx', cpe: 'not a cpe' })).status).toBe(400);
      const cpe = await admin.req('PUT', `/api/tech-stack/${row.id}`, { technology: 'nginx', cpe: 'cpe:2.3:a:f5:nginx_open_source:*:*:*:*:*:*:*:*' });
      expect(cpe.body.item.cpe).toBe('f5:nginx_open_source');
    } finally {
      setCveTransport(null);
    }
  });
});

describe('inventory agents', () => {
  const root = new Client();
  const admin = new Client();
  const member = new Client();
  let token = '';

  const report = (extra: string[] = []) => [
    'agent\t1.0.0',
    'host\tweb01',
    'fqdn\tweb01.agentco.local',
    `machine\t${'a'.repeat(64)}`,
    'type\tserver',
    'os\tdebian\t\t13\tDebian GNU/Linux 13 (trixie)',
    'kernel\t6.12.48+deb13-amd64',
    'vendor\tDell Inc.',
    'model\tPowerEdge R650',
    'ip\t10.0.0.21',
    'pkg\tdpkg\tnginx\t1.26.3-3+deb13u1\tnginx\t1.26.3-3+deb13u1',
    'pkg\tdpkg\tlibc6\t2.41-12\tglibc\t2.41-12',
    'pkg\tdpkg\tadduser\t3.152\tadduser\t3.152',
    'image\tghcr.io/linuxserver/plex:1.43.5\t',
    ...extra,
  ].join('\n');

  const post = (body: string, tok = token) => fetch(`${base}/api/inventory/report`, {
    method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'text/plain' }, body,
  });

  it('issues tokens to admins only, shows them once, and serves the agent scripts', async () => {
    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Agentco', language: 'es', admin: { username: 'agad', password: PW } })).status).toBe(201);
    await admin.login('agad', PW);
    expect((await admin.req('POST', '/api/users', { username: 'agmem', password: PW, role: 'member' })).status).toBe(201);
    await member.login('agmem', PW);

    expect((await member.req('POST', '/api/inventory/tokens', { name: 'x' })).status).toBe(403);
    const created = await admin.req('POST', '/api/inventory/tokens', { name: 'Servers', expiresInDays: 365 });
    expect(created.status).toBe(201);
    token = created.body.token;
    expect(token).toMatch(/^cpi_[A-Za-z0-9_-]{40,}$/);
    const list = (await admin.req('GET', '/api/inventory/tokens')).body.tokens;
    expect(JSON.stringify(list)).not.toContain(token);
    expect(list[0]).toMatchObject({ name: 'Servers', prefix: token.slice(0, 10) });

    const sh = await fetch(`${base}/api/inventory/agent/linux`);
    expect(sh.status).toBe(200);
    expect(await sh.text()).toContain('CyberPulse inventory agent for Linux');
    expect((await fetch(`${base}/api/inventory/agent/windows`)).status).toBe(200);
    expect((await fetch(`${base}/api/inventory/agent/mac`)).status).toBe(404);
  });

  it('turns a report into an asset with versioned technologies, judged by OSV for distro packages', async () => {
    const { setOsvTransport } = await import('../services/vuln/osv');
    const osvCalls: any[] = [];
    setOsvTransport(async (url: string, init?: RequestInit) => {
      /* Debian triaged this one as irrelevant for its nginx build. */
      if (url.includes('/v1/vulns/DEBIAN-CVE-2026-0004')) {
        return new Response(JSON.stringify({ id: 'DEBIAN-CVE-2026-0004', affected: [
          { package: { name: 'nginx', ecosystem: 'Debian:13' }, ecosystem_specific: { urgency: 'unimportant' } },
        ] }), { status: 200 });
      }
      if (url.includes('/v1/vulns/')) {
        return new Response(JSON.stringify({ id: 'DSA-9999-1', upstream: ['CVE-2026-0003', 'DEBIAN-CVE-2026-0003'] }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      osvCalls.push(body);
      return new Response(JSON.stringify({
        results: body.queries.map((q: any) => ({
          vulns: q.package.name === 'nginx' ? [{ id: 'DEBIAN-CVE-2026-0001' }, { id: 'DSA-9999-1' }, { id: 'DEBIAN-CVE-2026-0004' }] : [],
        })),
      }), { status: 200 });
    });
    try {
      expect((await post(report(), 'cpi_' + 'x'.repeat(43))).status).toBe(401);
      expect((await post('host\tx\n')).status).toBe(400);

      const r = await post(report());
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body).toMatchObject({ ok: true, asset: 'web01', created: true });
      expect(body.technologies).toBe(4); // nginx, glibc, Plex, Linux Kernel (adduser ignored)

      const assets = (await admin.req('GET', '/api/assets')).body.assets;
      const web = assets.find((a: any) => a.name === 'web01');
      expect(web).toMatchObject({ type: 'server', hostname: 'web01.agentco.local', ip: '10.0.0.21', brand: 'Dell Inc.', model: 'PowerEdge R650' });
      const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
      const ver = Object.fromEntries(stack.map((s: any) => [s.technology, s.assets[0]?.version]));
      expect(ver).toMatchObject({ nginx: '1.26.3', glibc: '2.41', 'Plex Media Server': '1.43.5', 'Linux Kernel': '6.12.48' });

      /* OSV check runs in the background after the report. */
      for (let i = 0; i < 50 && osvCalls.length === 0; i++) await new Promise((res) => setTimeout(res, 20));
      await new Promise((res) => setTimeout(res, 50));
      expect(osvCalls[0].queries).toEqual(expect.arrayContaining([
        { package: { name: 'nginx', ecosystem: 'Debian:13' }, version: '1.26.3-3+deb13u1' },
        { package: { name: 'glibc', ecosystem: 'Debian:13' }, version: '2.41-12' },
      ]));

      const { getSqlite } = await import('../db/client');
      const ins = getSqlite().prepare(`INSERT INTO articles (title, summary, source, severity, category, published_at, url) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      ins.run('nginx flaw CVE-2026-0001', 'nginx resolver', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/agent-nginx');
      ins.run('glibc flaw CVE-2026-0002', 'glibc qsort', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/agent-glibc');
      const news = (await admin.req('GET', '/api/tech-stack/news')).body.news;
      const n1 = news.find((n: any) => n.url === 'https://news.example/agent-nginx');
      expect(n1.vuln.status).toBe('affected');
      expect(n1.vuln.units[0]).toMatchObject({ technology: 'nginx', version: '1.26.3', status: 'affected', cve: 'CVE-2026-0001' });
      /* Advisory ids without a CVE (DSA/DLA) are resolved to their CVEs. */
      ins.run('nginx flaw CVE-2026-0003', 'nginx http3', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/agent-nginx-dsa');
      const news2 = (await admin.req('GET', '/api/tech-stack/news')).body.news;
      expect(news2.find((n: any) => n.url === 'https://news.example/agent-nginx-dsa').vuln.status).toBe('affected');
      /* Debian "unimportant" triage is not a vulnerability of the build. */
      ins.run('nginx flaw CVE-2026-0004', 'nginx musl only', 'TestFeed', 'high', 'VULNERABILITY', new Date().toISOString(), 'https://news.example/agent-nginx-unimportant');
      const news3 = (await admin.req('GET', '/api/tech-stack/news')).body.news;
      expect(news3.find((n: any) => n.url === 'https://news.example/agent-nginx-unimportant').vuln.status).toBe('not_affected');
      /* OSV says this Debian glibc build is not affected (backported fix). */
      expect(news.find((n: any) => n.url === 'https://news.example/agent-glibc').vuln.status).toBe('not_affected');

      const agents = (await admin.req('GET', '/api/inventory/agents')).body.agents;
      expect(agents[0]).toMatchObject({ name: 'web01', osName: 'Debian GNU/Linux 13 (trixie)', agentVersion: '1.0.0', stale: false, technologies: 4 });
      expect((await member.req('GET', '/api/inventory/agents')).status).toBe(200);
    } finally {
      setOsvTransport(null);
    }
  });

  it('removes what the agent stops reporting after two reports, never manual links', async () => {
    const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
    const web = (await admin.req('GET', '/api/assets')).body.assets.find((a: any) => a.name === 'web01');
    /* A technology added by hand to the same asset. */
    const manual = (await admin.req('POST', '/api/tech-stack', { technology: 'Custom App', version: '2.0' })).body.item;
    await admin.req('PUT', `/api/assets/${web.id}`, { name: 'web01', type: 'server', stackItemIds: [...web.stackItemIds, manual.id] });

    const without = (txt: string) => txt.split('\n').filter((l) => !l.includes('plex')).join('\n');
    await post(without(report()));
    let s = (await admin.req('GET', '/api/tech-stack')).body.stack;
    expect(s.find((x: any) => x.technology === 'Plex Media Server').assets).toHaveLength(1);
    await post(without(report()));
    s = (await admin.req('GET', '/api/tech-stack')).body.stack;
    expect(s.find((x: any) => x.technology === 'Plex Media Server').assets).toHaveLength(0);
    expect(s.find((x: any) => x.technology === 'Custom App').assets).toHaveLength(1);
    expect(stack.length).toBeGreaterThan(0);

    /* Same machine id, renamed host: still the same asset. */
    const renamed = await (await post(report().replace('host\tweb01', 'host\tweb01-new'))).json();
    expect(renamed).toMatchObject({ asset: 'web01', created: false });

    /* Revoked token stops working. */
    const tok = (await admin.req('GET', '/api/inventory/tokens')).body.tokens[0];
    expect((await admin.req('DELETE', `/api/inventory/tokens/${tok.id}`)).status).toBe(200);
    expect((await post(report())).status).toBe(401);
  });
});

describe('inventory agents: containers', () => {
  const root = new Client();
  const admin = new Client();
  let token = '';
  const post = (body: string) => fetch(`${base}/api/inventory/report`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body,
  });
  const report = (containers: string[]) => [
    'agent\t1.1.0', 'host\tdocker01', `machine\t${'d'.repeat(64)}`, 'type\tserver',
    'os\tdebian\t\t13\tDebian GNU/Linux 13 (trixie)', 'kernel\t6.12.48+deb13-amd64',
    ...containers,
  ].join('\n');

  it('reports each running container as its own asset, linked to its host', async () => {
    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Dockerco', language: 'es', admin: { username: 'dkad', password: PW } })).status).toBe(201);
    await admin.login('dkad', PW);
    token = (await admin.req('POST', '/api/inventory/tokens', { name: 'Docker hosts' })).body.token;

    const plex = [
      'container\tplex\tlscr.io/linuxserver/plex:latest\t1.43.5.11079-b3b13e506-ls333\tb114819bff5f',
      'cos\tplex\tubuntu\tdebian\t26.04\tUbuntu 26.04.1 LTS',
      'cpkg\tplex\tdpkg\tlibssl3t64\t3.5.5-1ubuntu1\topenssl\t3.5.5-1ubuntu1',
      'cpkg\tplex\tdpkg\tcoreutils\t9.5-1ubuntu1\tcoreutils\t9.5-1ubuntu1',
    ];
    const api = [
      'container\tapi\tnode-backend:prod\t\t3c7df91484ec',
      'cos\tapi\talpine\t\t3.24.3\tAlpine Linux v3.24',
      'cpkg\tapi\tapk\tlibssl3\t3.5.9-r0\topenssl\t3.5.9-r0',
      'cpkg\tapi\tbin\tnode\t24.22.1\tnode\t24.22.1',
    ];
    const r = await (await post(report([...plex, ...api]))).json();
    expect(r).toMatchObject({ ok: true, asset: 'docker01', containers: 2 });

    const assets = (await admin.req('GET', '/api/assets')).body.assets;
    const host = assets.find((a: any) => a.name === 'docker01');
    const plexAsset = assets.find((a: any) => a.name === 'plex (docker01)');
    expect(plexAsset).toMatchObject({ type: 'container', parentAssetId: host.id, agent: true, osName: 'Ubuntu 26.04.1 LTS', model: 'lscr.io/linuxserver/plex:latest' });
    const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
    const on = (tech: string) => Object.fromEntries((stack.find((s: any) => s.technology === tech)?.assets ?? []).map((a: any) => [a.name, a.version]));
    expect(on('Plex Media Server')).toEqual({ 'plex (docker01)': '1.43.5.11079' });
    expect(on('OpenSSL')).toEqual({ 'plex (docker01)': '3.5.5', 'api (docker01)': '3.5.9' });
    expect(on('Node.js')).toEqual({ 'api (docker01)': '24.22.1' });

    /* Distro packages inside containers are judged with the image's own distro. */
    const { getSqlite } = await import('../db/client');
    const pkgs = getSqlite().prepare(`SELECT package FROM stack_item_assets WHERE package IS NOT NULL ORDER BY package`).all().map((x: any) => x.package);
    expect(pkgs).toEqual(expect.arrayContaining(['Alpine:v3.24|openssl|3.5.9-r0', 'Ubuntu:26.04:LTS|openssl|3.5.5-1ubuntu1']));

    /* Recreated container (same name, new image version): same asset, new version. */
    const r2 = await (await post(report([plex[0].replace('1.43.5.11079-b3b13e506-ls333', '1.43.6.12000-ls340'), ...plex.slice(1), ...api]))).json();
    expect(r2.containers).toBe(2);
    const stack2 = (await admin.req('GET', '/api/tech-stack')).body.stack;
    expect(stack2.find((s: any) => s.technology === 'Plex Media Server').assets).toEqual([expect.objectContaining({ name: 'plex (docker01)', version: '1.43.6.12000' })]);
    expect((await admin.req('GET', '/api/assets')).body.assets.filter((a: any) => a.type === 'container')).toHaveLength(2);

    const agents = (await admin.req('GET', '/api/inventory/agents')).body.agents;
    expect(agents.find((a: any) => a.name === 'api (docker01)')).toMatchObject({ type: 'container', parentAssetId: host.id });
  });
});

describe('retired assets', () => {
  const root = new Client();
  const admin = new Client();
  const member = new Client();
  let token = '';
  const post = (body: string) => fetch(`${base}/api/inventory/report`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body,
  }).then((r) => r.json());
  const container = (name: string) => [
    `container\t${name}\t${name}:latest\t\t${name}id`,
    `cos\t${name}\talpine\t\t3.21.3\tAlpine Linux v3.21`,
    `cpkg\t${name}\tapk\tlibssl3\t3.3.3-r0\topenssl\t3.3.3-r0`,
  ];
  const report = (names: string[], dockerOk = true) => [
    'agent\t1.2.0', 'host\tdev01', `machine\t${'f'.repeat(64)}`, 'type\tworkstation',
    'os\tpop\tubuntu debian\t24.04\tPop!_OS 24.04 LTS',
    ...(dockerOk ? ['docker\tok'] : []),
    ...names.flatMap(container),
  ].join('\n');

  it('retires a container gone from two reports, and any asset by hand; findings resolve with the reason and reopen on return', async () => {
    const { setOsvTransport, runOsvJob } = await import('../services/vuln/osv');
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { refreshFindings, setRefreshSoonDelay } = await import('../services/vuln/findings');
    setRefreshSoonDelay(50);
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);
    setOsvTransport(async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/vulns/')) return new Response('{}', { status: 404 });
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        results: body.queries.map((q: any) => ({ vulns: q.package.name === 'openssl' ? [{ id: 'ALPINE-CVE-2025-9230' }] : [] })),
      }), { status: 200 });
    });
    try {
      await root.login('root', PW);
      expect((await root.req('POST', '/api/admin/tenants', { name: 'Retireco', language: 'es', admin: { username: 'rtad', password: PW } })).status).toBe(201);
      await admin.login('rtad', PW);
      expect((await admin.req('POST', '/api/users', { username: 'rtmb', password: PW, role: 'member' })).status).toBe(201);
      await member.login('rtmb', PW);
      const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;
      token = (await admin.req('POST', '/api/inventory/tokens', { name: 'dev' })).body.token;

      expect(await post(report(['adminer', 'web']))).toMatchObject({ ok: true, containers: 2, containersRetired: 0 });
      const { getSqlite } = await import('../db/client');
      /* The OSV check also starts in the background after each report: wait
         until every package has been checked (a second run would return at
         once while the first one is still going). */
      const pending = () => (getSqlite().prepare(
        `SELECT count(*) AS n FROM stack_item_assets l JOIN assets a ON a.id = l.asset_id WHERE a.tenant_id = ? AND l.package IS NOT NULL AND l.osv_checked_at IS NULL`,
      ).get(tenantId) as { n: number }).n;
      for (let i = 0; i < 100 && pending() > 0; i++) {
        await runOsvJob();
        await new Promise((res) => setTimeout(res, 20));
      }
      expect(pending()).toBe(0);
      /* No manual refresh: the report itself recomputes the findings a few
         seconds after the OSV check. */
      const listed = async () => (await admin.req('GET', '/api/risk/findings')).body.findings.length;
      for (let i = 0; i < 60 && (await listed()) < 2; i++) await new Promise((res) => setTimeout(res, 200));
      expect(await listed()).toBe(2);
      /* Resolved findings are not listed: read them from the table. */
      const byAsset = async () => Object.fromEntries(getSqlite().prepare(
        `SELECT f.id, f.resolved_at AS resolvedAt, a.name FROM asset_findings f JOIN assets a ON a.id = f.asset_id WHERE f.tenant_id = ?`,
      ).all(tenantId).map((x: any) => [x.name, x]));
      let f = await byAsset();
      expect(Object.keys(f).sort()).toEqual(['adminer (dev01)', 'web (dev01)']);
      const adminerFinding = f['adminer (dev01)'].id;
      const assetsNow = async () => Object.fromEntries((await admin.req('GET', '/api/assets')).body.assets.map((a: any) => [a.name, a]));

      /* Gone once: not yet. A report without "docker ok" (older agent, or
         Docker down) proves nothing and is not counted. */
      expect((await post(report(['web']))).containersRetired).toBe(0);
      expect((await post(report([], false))).containersRetired).toBe(0);
      expect((await assetsNow())['adminer (dev01)'].retiredAt).toBeUndefined();
      /* Gone twice: retired by the agent. */
      expect((await post(report(['web']))).containersRetired).toBe(1);
      let a = await assetsNow();
      expect(a['adminer (dev01)']).toMatchObject({ retiredBy: 'agent' });
      expect(a['adminer (dev01)'].retiredAt).toBeTruthy();
      expect(a['web (dev01)'].retiredAt).toBeUndefined();
      await refreshFindings(tenantId);
      f = await byAsset();
      expect(f['adminer (dev01)'].resolvedAt).toBeTruthy();
      expect(f['web (dev01)'].resolvedAt).toBeNull();
      let ev = (await admin.req('GET', `/api/risk/findings/${adminerFinding}/events`)).body.events;
      expect(ev.at(-1)).toMatchObject({ type: 'resolved', toValue: 'retired-agent' });
      /* A retired asset runs nothing: out of the stack's asset lists (news, digests). */
      const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
      expect(stack.find((s: any) => s.technology === 'OpenSSL').assets.map((x: any) => x.name)).toEqual(['web (dev01)']);
      expect((await admin.req('GET', '/api/inventory/agents')).body.agents.find((x: any) => x.name === 'adminer (dev01)')).toMatchObject({ stale: false });
      expect((await admin.req('GET', '/api/inventory/agents')).body.agents.find((x: any) => x.name === 'adminer (dev01)').retiredAt).toBeTruthy();

      /* Back in a report: active again, the finding reopens. */
      expect(await post(report(['adminer', 'web']))).toMatchObject({ reactivated: 1 });
      expect((await assetsNow())['adminer (dev01)'].retiredAt).toBeUndefined();
      await refreshFindings(tenantId);
      expect((await byAsset())['adminer (dev01)'].resolvedAt).toBeNull();
      ev = (await admin.req('GET', `/api/risk/findings/${adminerFinding}/events`)).body.events;
      expect(ev.at(-1)).toMatchObject({ type: 'reappeared' });

      /* By hand: a reason is required, read-only users cannot, the host
         takes its containers with it. */
      const host = (await assetsNow())['dev01'];
      expect((await admin.req('POST', `/api/assets/${host.id}/retire`, { reason: '  ' })).status).toBe(400);
      expect((await member.req('POST', `/api/assets/${host.id}/retire`, { reason: 'x' })).status).toBe(403);
      const r = await admin.req('POST', `/api/assets/${host.id}/retire`, { reason: 'Equipo reinstalado' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ retired: 3, findingsResolved: 2, item: { retiredBy: 'rtad', retiredReason: 'Equipo reinstalado' } });
      expect((await admin.req('POST', `/api/assets/${host.id}/retire`, { reason: 'again' })).status).toBe(409);
      f = await byAsset();
      expect(f['web (dev01)'].resolvedAt).toBeTruthy();
      ev = (await admin.req('GET', `/api/risk/findings/${f['web (dev01)'].id}/events`)).body.events;
      expect(ev.at(-1)).toMatchObject({ type: 'resolved', toValue: 'retired', username: 'rtad', note: 'Equipo reinstalado' });
      /* Out of the active views. */
      expect((await admin.req('GET', '/api/risk/findings')).body.findings).toEqual([]);
      const logs = (await root.req('GET', '/api/admin/logs?limit=200')).body;
      expect(JSON.stringify(logs)).toContain('asset.retire');

      /* A Windows computer with Docker Desktop (agent 1.1.0) reports its
         Linux containers the same way. */
      const win = [
        'agent\t1.1.0', 'host\tLENOVO01', `machine\t${'9'.repeat(64)}`, 'type\tlaptop',
        'winos\tMicrosoft Windows 11 Pro\t10.0.26200.7171', 'app\tDocker Desktop\t4.52.0\tDocker Inc.',
        'docker\tok', ...container('redis'),
      ].join('\n');
      expect(await post(win)).toMatchObject({ ok: true, asset: 'LENOVO01', containers: 1 });
      expect((await assetsNow())['redis (LENOVO01)']).toMatchObject({ type: 'container', osName: 'Alpine Linux v3.21', parentAssetId: (await assetsNow())['LENOVO01'].id });
      /* Docker Desktop closed: no "docker ok", the container is not counted as gone. */
      const winClosed = win.split('\n').filter((l) => !/^(docker|container|cos|cpkg)\t/.test(l)).join('\n');
      expect((await post(winClosed)).containersRetired).toBe(0);
      expect((await post(winClosed)).containersRetired).toBe(0);
      expect((await assetsNow())['redis (LENOVO01)'].retiredAt).toBeUndefined();

      /* Reactivating by hand: only that asset. */
      expect((await admin.req('POST', `/api/assets/${host.id}/reactivate`)).status).toBe(200);
      expect((await admin.req('POST', `/api/assets/${host.id}/reactivate`)).status).toBe(409);
      a = await assetsNow();
      expect(a['dev01'].retiredAt).toBeUndefined();
      expect(a['web (dev01)'].retiredAt).toBeTruthy();
    } finally {
      setOsvTransport(null);
      setRefreshSoonDelay(5_000);
    }
  });
});

describe('merging duplicate assets', () => {
  const root = new Client();
  const admin = new Client();
  let token = '';
  const post = (body: string) => fetch(`${base}/api/inventory/report`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body,
  });
  const report = (plexVersion: string) => [
    'agent\t1.1.0', 'host\tnas01', `machine\t${'e'.repeat(64)}`, 'type\tserver',
    'os\tdebian\t\t13\tDebian GNU/Linux 13 (trixie)',
    `container\tplex\tlscr.io/linuxserver/plex:latest\t${plexVersion}\taaa`,
    'container\tdb\tpostgres:17.5\t\tbbb',
  ].join('\n');

  it('suggests duplicates and merges them into one asset that keeps the agent identity', async () => {
    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Mergeco', language: 'es', admin: { username: 'mgad', password: PW } })).status).toBe(201);
    await admin.login('mgad', PW);
    token = (await admin.req('POST', '/api/inventory/tokens', { name: 't' })).body.token;

    /* Hand-made records first, with data the agent cannot know. */
    const custom = (await admin.req('POST', '/api/tech-stack', { technology: 'Custom Plugin', version: '1.0' })).body.item;
    const manual = (await admin.req('POST', '/api/assets', {
      name: 'Plex Media Server', type: 'application', criticality: 'low', environment: 'production', owner: 'Gastón',
      notes: 'Biblioteca en la NAS.', stackItemIds: [custom.id],
    })).body.item;
    const db = (await admin.req('POST', '/api/assets', { name: 'PostgreSQL prod', type: 'database', notes: 'Contenedor db; base de la app.' })).body.item;
    const site = (await admin.req('POST', '/api/assets', { name: 'Sitio', type: 'application', hostname: 'site.mergeco.example' })).body.item;
    const dnsOnly = (await admin.req('POST', '/api/assets', { name: 'site.mergeco.example', type: 'other' })).body.item;

    await post(report('1.43.5.11079-ls333'));
    let assets = (await admin.req('GET', '/api/assets')).body.assets;
    const plexC = assets.find((a: any) => a.name === 'plex (nas01)');
    const dbC = assets.find((a: any) => a.name === 'db (nas01)');
    const host = assets.find((a: any) => a.name === 'nas01');

    const pairs = (await admin.req('GET', '/api/assets/duplicates')).body.pairs;
    const has = (a: number, b: number, reason: string) => pairs.some((p: any) => p.ids.join() === [Math.min(a, b), Math.max(a, b)].join() && p.reason === reason);
    expect(has(plexC.id, manual.id, 'similar-name')).toBe(true);
    expect(has(dbC.id, db.id, 'notes-mention-container')).toBe(true);
    expect(has(site.id, dnsOnly.id, 'name-is-hostname')).toBe(true);
    expect(pairs.some((p: any) => p.ids.includes(host.id))).toBe(false);

    /* Two agent-reported assets cannot be merged. */
    expect((await admin.req('POST', '/api/assets/merge', { targetId: plexC.id, sourceIds: [dbC.id] })).status).toBe(400);

    const preview = await admin.req('POST', '/api/assets/merge', { targetId: manual.id, sourceIds: [plexC.id], preview: true });
    expect(preview.body.values).toMatchObject({ name: 'Plex Media Server', criticality: 'low', owner: 'Gastón', brand: 'Docker', model: 'lscr.io/linuxserver/plex:latest' });

    const merged = await admin.req('POST', '/api/assets/merge', { targetId: manual.id, sourceIds: [plexC.id], values: { type: 'container' } });
    expect(merged.status).toBe(200);
    expect(merged.body.item).toMatchObject({ id: manual.id, name: 'Plex Media Server', type: 'container', criticality: 'low', owner: 'Gastón', agent: true, parentAssetId: host.id });
    expect(merged.body.item.notes).toBe('Biblioteca en la NAS.');

    assets = (await admin.req('GET', '/api/assets')).body.assets;
    expect(assets.find((a: any) => a.id === plexC.id)).toBeUndefined();
    const stack = (await admin.req('GET', '/api/tech-stack')).body.stack;
    const on = (tech: string) => (stack.find((s: any) => s.technology === tech)?.assets ?? []).map((a: any) => `${a.name}@${a.version ?? ''}`);
    expect(on('Plex Media Server')).toEqual(['Plex Media Server@1.43.5.11079']);
    expect(on('Custom Plugin')).toEqual(['Plex Media Server@']);

    /* The next agent report updates the merged asset instead of re-creating the container. */
    const r = await (await post(report('1.43.6.12000-ls340'))).json();
    expect(r.containers).toBe(2);
    assets = (await admin.req('GET', '/api/assets')).body.assets;
    expect(assets.filter((a: any) => /plex/i.test(a.name)).map((a: any) => a.name)).toEqual(['Plex Media Server']);
    const stack2 = (await admin.req('GET', '/api/tech-stack')).body.stack;
    expect(stack2.find((s: any) => s.technology === 'Plex Media Server').assets[0]).toMatchObject({ name: 'Plex Media Server', version: '1.43.6.12000' });
    expect(assets.find((a: any) => a.id === manual.id).owner).toBe('Gastón');

    /* Merging a host's duplicate keeps its containers attached. */
    const hostCopy = (await admin.req('POST', '/api/assets', { name: 'NAS (manual)', type: 'server', criticality: 'high' })).body.item;
    const m2 = await admin.req('POST', '/api/assets/merge', { targetId: hostCopy.id, sourceIds: [host.id] });
    expect(m2.body.item).toMatchObject({ name: 'NAS (manual)', criticality: 'high', agent: true });
    assets = (await admin.req('GET', '/api/assets')).body.assets;
    expect(assets.filter((a: any) => a.parentAssetId === hostCopy.id).length).toBe(2);
  });
});

describe('GitHub integration', () => {
  const root = new Client();
  const admin = new Client();
  const operator = new Client();
  const member = new Client();
  const TOKEN = `github_pat_${'A1b2'.repeat(15)}`;
  const calls: string[] = [];
  let alertsStatus = 200;

  const repo = (id: number, full: string, extra: Record<string, unknown> = {}) => ({
    id, full_name: full, name: full.split('/')[1], html_url: `https://github.com/${full}`, default_branch: 'main',
    fork: false, archived: false, private: true, language: 'TypeScript', owner: { login: full.split('/')[0] }, ...extra,
  });
  const blobs: Record<string, string> = {
    b1: JSON.stringify({ dependencies: { express: '^4.18.0', redis: '^4.6.0' }, devDependencies: { vitest: '^2' } }),
    b2: JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/express': { version: '4.21.2' }, 'node_modules/redis': { version: '4.7.0' } } }),
    b3: 'FROM node:24.11.1-alpine\n',
    b4: 'jobs:\n  b:\n    steps:\n      - uses: tj-actions/changed-files@v45.0.1\n',
    b5: JSON.stringify({ dependencies: { leftpad: '1.0.0' } }),
    b6: JSON.stringify({ dependencies: { 'only-in-x': '2.0.0', express: '4.21.2' } }),
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  async function transport(url: string, init?: RequestInit): Promise<Response> {
    const u = new URL(url);
    calls.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    if ((init?.headers as Record<string, string>)?.Authorization !== `Bearer ${TOKEN}`) return json({ message: 'Bad credentials' }, 401);
    /* What the token sees through /user/repos includes other owners' public repositories. */
    if (u.pathname === '/user/repos') return json([repo(101, 'acme/shop'), repo(104, 'other/x'), repo(105, 'someone/public')]);
    if (u.pathname === '/orgs/acme/repos') return json([repo(101, 'acme/shop'), repo(102, 'acme/fork', { fork: true }), repo(103, 'acme/old', { archived: true })]);
    if (u.pathname === '/orgs/other/repos') return json({ message: 'Not Found' }, 404);
    if (u.pathname === '/repos/acme/shop/git/trees/main') {
      return json({ tree: [
        { path: 'package.json', type: 'blob', sha: 'b1', size: 100 },
        { path: 'package-lock.json', type: 'blob', sha: 'b2', size: 100 },
        { path: 'Dockerfile', type: 'blob', sha: 'b3', size: 30 },
        { path: '.github/workflows/ci.yml', type: 'blob', sha: 'b4', size: 30 },
        { path: 'node_modules/leftpad/package.json', type: 'blob', sha: 'b5', size: 30 },
        { path: 'src', type: 'tree', sha: 't1' },
      ] });
    }
    if (u.pathname === '/repos/other/x/git/trees/main') return json({ tree: [{ path: 'package.json', type: 'blob', sha: 'b6', size: 50 }] });
    const blob = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/blobs\/(\w+)$/);
    if (blob) return new Response(blobs[blob[1]], { status: 200 });
    if (/^\/repos\/[^/]+\/[^/]+\/dependabot\/alerts$/.test(u.pathname)) {
      if (alertsStatus !== 200) return json({ message: 'Resource not accessible by personal access token' }, alertsStatus);
      return json(u.pathname.includes('acme/shop') ? [{
        number: 7, html_url: 'https://github.com/acme/shop/security/dependabot/7', created_at: '2026-11-30T10:00:00Z',
        dependency: { package: { ecosystem: 'npm', name: 'express' }, manifest_path: 'package-lock.json', relationship: 'direct' },
        security_advisory: { ghsa_id: 'GHSA-aaaa-bbbb-cccc', cve_id: 'CVE-2026-1111', summary: 'Open redirect', severity: 'high' },
        security_vulnerability: { vulnerable_version_range: '< 4.22.0', first_patched_version: { identifier: '4.22.0' } },
      }] : []);
    }
    return json({ message: 'Not Found' }, 404);
  }

  async function waitSynced(client: Client, name?: string) {
    for (let i = 0; i < 100; i++) {
      const list = (await client.req('GET', '/api/github/connections')).body.connections;
      const c = name ? list.find((x: any) => x.name === name) : list[0];
      if (c && !c.syncing && c.status !== 'never' && list.every((x: any) => !x.syncing)) return c;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('sync did not finish');
  }

  it('lets only admins connect GitHub, requires an owner for tokens, checks the token first and never returns it', async () => {
    const { setGithubTransport } = await import('../services/github/client');
    const { setOsvTransport } = await import('../services/vuln/osv');
    setGithubTransport(transport);
    setOsvTransport(async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/vulns/')) return json({ aliases: [] });
      const body = JSON.parse(String(init?.body));
      return json({ results: body.queries.map(() => ({ vulns: [] })) });
    });

    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Gitco', language: 'es', admin: { username: 'ghad', password: PW } })).status).toBe(201);
    await admin.login('ghad', PW);
    expect((await admin.req('POST', '/api/users', { username: 'ghop', password: PW, role: 'operator' })).status).toBe(201);
    expect((await admin.req('POST', '/api/users', { username: 'ghmem', password: PW, role: 'member' })).status).toBe(201);
    await operator.login('ghop', PW);
    await member.login('ghmem', PW);

    const body = { name: 'Acme GitHub', kind: 'pat', token: TOKEN, owner: 'acme' };
    expect((await operator.req('POST', '/api/github/connections', body)).status).toBe(403);
    expect((await member.req('POST', '/api/github/connections', body)).status).toBe(403);
    expect((await admin.req('POST', '/api/github/connections', { ...body, token: 'nope' })).status).toBe(400);
    const noOwner = await admin.req('POST', '/api/github/connections', { ...body, owner: '' });
    expect(noOwner.status).toBe(400);
    expect(noOwner.body.error).toMatch(/Owner is required/);
    const bad = await admin.req('POST', '/api/github/connections', { ...body, token: `github_pat_${'Z9y8'.repeat(15)}` });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/invalid or expired credentials/);
    expect((await admin.req('POST', '/api/github/connections', { name: 'x', kind: 'app', appId: '12', installationId: '34', privateKey: 'not a key' })).status).toBe(400);

    const created = await admin.req('POST', '/api/github/connections', body);
    expect(created.status).toBe(201);
    expect(created.body.repositories).toBe(1); // fork and archived skipped
    expect(JSON.stringify(created.body)).not.toContain(TOKEN);
    const c = await waitSynced(admin);
    expect(c).toMatchObject({ name: 'Acme GitHub', kind: 'pat', owner: 'acme', status: 'ok', repoCount: 1, lastError: null });
    expect(JSON.stringify((await member.req('GET', '/api/github/connections')).body)).not.toContain(TOKEN);
    expect(calls.some((x) => x.includes('/repos/acme/fork/') || x.includes('/repos/someone/'))).toBe(false);
  });

  it('turns each repository into an asset with its direct dependencies, images, runtimes and alerts', async () => {
    const repos = (await member.req('GET', '/api/github/repositories')).body.repositories;
    expect(repos.map((r: any) => r.name)).toEqual(['acme/shop']);
    const shop = repos[0];
    expect(shop).toMatchObject({ fullName: 'acme/shop', url: 'https://github.com/acme/shop', language: 'TypeScript', defaultBranch: 'main', dependencies: 4, alerts: { high: 1 } });

    const stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    const row = (tech: string) => stack.find((s: any) => s.technology === tech);
    expect(row('express (npm)')).toMatchObject({ category: 'Library (npm)', vendor: 'npm' });
    expect(row('express (npm)').assets).toEqual([expect.objectContaining({ name: 'acme/shop', version: '4.21.2' })]);
    expect(row('redis (npm)').assets[0].version).toBe('4.7.0');
    expect(row('Node.js').assets[0].version).toBe('24.11.1');
    expect(row('tj-actions/changed-files (GitHub Actions)')).toMatchObject({ category: 'Library (GitHub Actions)' });
    expect(row('vitest (npm)')).toBeUndefined();
    expect(row('leftpad (npm)')).toBeUndefined();

    const alerts = (await member.req('GET', `/api/github/repositories/${shop.assetId}/alerts`)).body.alerts;
    expect(alerts).toEqual([expect.objectContaining({ number: 7, package: 'express', severity: 'high', cveId: 'CVE-2026-1111', fixedIn: '4.22.0', relationship: 'direct' })]);

    const assets = (await member.req('GET', '/api/assets')).body.assets;
    expect(assets.find((a: any) => a.name === 'acme/shop')).toMatchObject({ type: 'repository', brand: 'GitHub', agent: true });
    /* Repositories are not inventory agents. */
    expect((await member.req('GET', '/api/inventory/agents')).body.agents).toEqual([]);

    const { getSqlite } = await import('../db/client');
    const pkg = getSqlite().prepare(`SELECT l.package FROM stack_item_assets l JOIN user_tech_stack s ON s.id = l.stack_item_id WHERE s.technology = 'express (npm)'`).get() as any;
    expect(pkg.package).toBe('npm|express|4.21.2');
  });

  it('keeps a stack row for the Redis server apart from the npm redis client', async () => {
    const add = await admin.req('POST', '/api/tech-stack', { technology: 'Redis', category: 'Database' });
    expect(add.status).toBe(201);
    expect((await operator.req('POST', '/api/github/connections/999/sync')).status).toBe(404);
    const id = (await admin.req('GET', '/api/github/connections')).body.connections[0].id;
    expect((await member.req('POST', `/api/github/connections/${id}/sync`)).status).toBe(403);
    alertsStatus = 403;
    expect((await operator.req('POST', `/api/github/connections/${id}/sync`)).status).toBe(202);
    const c = await waitSynced(operator);
    expect(c.status).toBe('partial');
    expect(c.lastError).toMatch(/Dependabot alerts not readable on 1 repository/);
    const stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    expect(stack.find((s: any) => s.technology === 'Redis').assets).toEqual([]);
    expect(stack.find((s: any) => s.technology === 'redis (npm)').assets[0].name).toBe('acme/shop');
    /* Alerts that could not be read are kept from the last good sync. */
    const shop = (await member.req('GET', '/api/github/repositories')).body.repositories[0];
    expect(shop.alerts).toEqual({ high: 1 });
    alertsStatus = 200;
  });

  it('a user owner reads only that user\'s repositories; narrowing the owner drops what is out of scope', async () => {
    const other = await admin.req('POST', '/api/github/connections', { name: 'Other', kind: 'pat', token: TOKEN, owner: 'other' });
    expect(other.status).toBe(201);
    expect(other.body.repositories).toBe(1); // other/x only, not someone/public
    await waitSynced(admin, 'Other');
    expect((await member.req('GET', '/api/github/repositories')).body.repositories.map((r: any) => r.name)).toEqual(['acme/shop', 'other/x']);
    let stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    expect(stack.find((s: any) => s.technology === 'only-in-x (npm)')).toBeTruthy();
    expect(stack.find((s: any) => s.technology === 'express (npm)').assets.map((a: any) => a.name).sort()).toEqual(['acme/shop', 'other/x']);

    /* Pointing the second connection at acme: other/x is out of scope now. */
    const up = await admin.req('PUT', `/api/github/connections/${other.body.item.id}`, { name: 'Other', owner: 'acme' });
    expect(up.status).toBe(200);
    await waitSynced(admin, 'Other');
    expect((await member.req('GET', '/api/github/repositories')).body.repositories.map((r: any) => r.name)).toEqual(['acme/shop']);
    stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    expect(stack.find((s: any) => s.technology === 'only-in-x (npm)')).toBeUndefined();
    expect(stack.find((s: any) => s.technology === 'express (npm)').assets.map((a: any) => a.name)).toEqual(['acme/shop']);
    expect(stack.find((s: any) => s.technology === 'Redis')).toBeTruthy(); // hand-made rows are never pruned
  });

  it('ignores a repository (from the GitHub tab or by deleting it in Assets) until restored', async () => {
    const id = (await admin.req('GET', '/api/github/connections')).body.connections.find((c: any) => c.name === 'Acme GitHub').id;
    let shop = (await member.req('GET', '/api/github/repositories')).body.repositories[0];
    expect((await member.req('POST', `/api/github/repositories/${shop.assetId}/ignore`)).status).toBe(403);
    expect((await operator.req('POST', '/api/github/repositories/999999/ignore')).status).toBe(404);
    const ig = await operator.req('POST', `/api/github/repositories/${shop.assetId}/ignore`);
    expect(ig.status).toBe(200);
    expect(ig.body.fullName).toBe('acme/shop');
    expect((await member.req('GET', '/api/github/repositories')).body.repositories).toEqual([]);
    let stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    expect(stack.find((s: any) => s.technology === 'express (npm)')).toBeUndefined();
    const ignored = (await member.req('GET', '/api/github/ignored')).body.ignored;
    expect(ignored.map((i: any) => i.fullName)).toEqual(['acme/shop']);

    /* A sync does not bring it back. */
    expect((await operator.req('POST', `/api/github/connections/${id}/sync`)).status).toBe(202);
    await waitSynced(operator, 'Acme GitHub');
    expect((await member.req('GET', '/api/github/repositories')).body.repositories).toEqual([]);

    /* Restored: back on the next sync. */
    expect((await member.req('DELETE', `/api/github/ignored/${ignored[0].id}`)).status).toBe(403);
    expect((await operator.req('DELETE', `/api/github/ignored/${ignored[0].id}`)).status).toBe(200);
    expect((await operator.req('POST', `/api/github/connections/${id}/sync`)).status).toBe(202);
    await waitSynced(operator, 'Acme GitHub');
    shop = (await member.req('GET', '/api/github/repositories')).body.repositories[0];
    expect(shop.name).toBe('acme/shop');
    stack = (await member.req('GET', '/api/tech-stack')).body.stack;
    expect(stack.find((s: any) => s.technology === 'express (npm)').assets[0].name).toBe('acme/shop');

    /* Deleting the repository in Assets ignores it too. */
    expect((await operator.req('DELETE', `/api/assets/${shop.assetId}`)).status).toBe(200);
    expect((await member.req('GET', '/api/github/ignored')).body.ignored.map((i: any) => i.fullName)).toEqual(['acme/shop']);
    const again = (await member.req('GET', '/api/github/ignored')).body.ignored[0].id;
    expect((await operator.req('DELETE', `/api/github/ignored/${again}`)).status).toBe(200);
    expect((await operator.req('POST', `/api/github/connections/${id}/sync`)).status).toBe(202);
    await waitSynced(operator, 'Acme GitHub');
  });

  it('updates without resending the token and deletes', async () => {
    const list = (await admin.req('GET', '/api/github/connections')).body.connections;
    const id = list.find((c: any) => c.name === 'Acme GitHub').id;
    expect((await operator.req('PUT', `/api/github/connections/${id}`, { name: 'y', owner: 'acme' })).status).toBe(403);
    const up = await admin.req('PUT', `/api/github/connections/${id}`, { name: 'Acme only', owner: 'acme', dependabot: false });
    expect(up.status).toBe(200);
    expect(up.body.item).toMatchObject({ name: 'Acme only', owner: 'acme', dependabot: false });
    expect(up.body.repositories).toBe(1);
    await waitSynced(admin, 'Acme only');
    expect((await admin.req('PUT', `/api/github/connections/${id}`, { name: 'z', owner: 'bad owner!' })).status).toBe(400);
    expect((await admin.req('PUT', `/api/github/connections/${id}`, { name: 'z', owner: '' })).status).toBe(400);
    expect((await operator.req('DELETE', `/api/github/connections/${id}`)).status).toBe(403);
    for (const c of (await admin.req('GET', '/api/github/connections')).body.connections) {
      expect((await admin.req('DELETE', `/api/github/connections/${c.id}`)).status).toBe(200);
    }
    expect((await admin.req('GET', '/api/github/connections')).body.connections).toEqual([]);

    const { setGithubTransport } = await import('../services/github/client');
    const { setOsvTransport } = await import('../services/vuln/osv');
    setGithubTransport(null);
    setOsvTransport(null);
  });
});

describe('risk prioritization (KEV / EPSS)', () => {
  const root = new Client();
  const admin = new Client();
  const member = new Client();

  it('builds findings per asset, ranks them with KEV/EPSS, alerts at once on KEV and adds findings to digests', async () => {
    const { setIntelTransport } = await import('../services/vuln/intel');
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { runFindingsJob, runIntelJob, runUrgentAlerts } = await import('../useCases/runRiskJobs');
    const { refreshFindings } = await import('../services/vuln/findings');
    const { getSqlite } = await import('../db/client');
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const intelCalls: string[] = [];
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);
    setIntelTransport(async (url: string) => {
      intelCalls.push(url);
      if (url.includes('cisa.gov')) {
        const filler = Array.from({ length: 120 }, (_, i) => ({ cveID: `CVE-2020-${10000 + i}`, dateAdded: '2024-01-01', dueDate: '2024-01-22', knownRansomwareCampaignUse: 'Unknown' }));
        return json({ vulnerabilities: [...filler, { cveID: 'CVE-2026-0001', dateAdded: '2026-12-01', dueDate: '2026-12-22', knownRansomwareCampaignUse: 'Known' }] });
      }
      const ids = new URL(url).searchParams.get('cve')!.split(',');
      return json({ data: ids.filter((id) => id === 'CVE-2026-0002').map((cve) => ({ cve, epss: '0.002000000', percentile: '0.40', date: '2026-12-05' })) });
    });

    await root.login('root', PW);
    const t = await root.req('POST', '/api/admin/tenants', { name: 'Riskco', language: 'es', admin: { username: 'riska', password: PW } });
    expect(t.status).toBe(201);
    await admin.login('riska', PW);
    expect((await admin.req('POST', '/api/users', { username: 'riskm', password: PW, role: 'member' })).status).toBe(201);
    await member.login('riskm', PW);
    const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;

    const row = (await admin.req('POST', '/api/tech-stack', { technology: 'openssl' })).body.item;
    const crit = (await admin.req('POST', '/api/assets', { name: 'SRV-CRIT', criticality: 'high', stackItemIds: [row.id] })).body.item;
    const low = (await admin.req('POST', '/api/assets', { name: 'SRV-LOW', criticality: 'low', stackItemIds: [row.id] })).body.item;
    const db = getSqlite();
    const setOsv = db.prepare(`UPDATE stack_item_assets SET package = 'Debian:13|openssl', version = '3.0.11', osv_cves = ?, osv_checked_at = CURRENT_TIMESTAMP WHERE asset_id = ?`);
    setOsv.run('["CVE-2026-0001","CVE-2026-0002"]', crit.id);
    setOsv.run('["CVE-2026-0002"]', low.id);
    const rec = db.prepare(`INSERT OR REPLACE INTO cve_records (cve_id, status, data, fetched_at) VALUES (?, 'ok', ?, datetime('now'))`);
    rec.run('CVE-2026-0001', JSON.stringify({ cveOrg: { products: [], cvss: 7.5, published: null }, nvd: null }));
    rec.run('CVE-2026-0002', JSON.stringify({ cveOrg: { products: [], cvss: 9.8, published: null }, nvd: null }));

    const ch = await admin.req('POST', '/api/channels', { name: 'SOC', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', includeAssets: true, urgentKev: true, schedule: { type: 'interval', intervalHours: 6 } });
    expect(ch.status).toBe(201);
    expect(ch.body.channel.includeFindings).toBe(true);
    expect(ch.body.channel.urgentKev).toBe(true);

    /* Findings first: no KEV data yet, so nothing urgent. */
    received.length = 0;
    await runFindingsJob();
    expect(received).toHaveLength(0);
    expect(intelCalls.some((u) => u.includes('api.first.org') && u.includes('CVE-2026-0002'))).toBe(true);

    /* The KEV catalog arrives: the exploited finding goes out right away, once. */
    await runIntelJob();
    expect(received).toHaveLength(1);
    const urgent = received[0].body.text.replace(/\\/g, '');
    expect(urgent).toContain('1 vulnerabilidad explotada activamente en tus activos');
    expect(urgent).toContain('CVE-2026-0001 · openssl 3.0.11');
    expect(urgent).toContain('Explotada activamente (CISA KEV)');
    expect(urgent).toContain('usada en ransomware');
    expect(urgent).toContain('SRV-CRIT');
    expect(urgent).not.toContain('CVE-2026-0002');
    expect(await runUrgentAlerts()).toBe(0);
    expect(received).toHaveLength(1);

    /* Ranking: the KEV finding on the critical asset first. */
    const risk = await admin.req('GET', '/api/risk');
    expect(risk.status).toBe(200);
    expect(risk.body.summary).toMatchObject({ findings: 3, assets: 2, kev: 1, kevAssets: 1 });
    expect(risk.body.intel.count).toBe(121);
    expect(risk.body.assets.map((a: any) => a.asset.name)).toEqual(['SRV-CRIT', 'SRV-LOW']);
    expect(risk.body.assets[0]).toMatchObject({ priority: 'critical', score: 75, findings: 2, kev: 1 });
    expect(risk.body.assets[0].top.vulnId).toBe('CVE-2026-0001');
    expect(risk.body.assets[1].priority).toBe('low');
    const kevOnly = await admin.req('GET', '/api/risk/findings?kev=1');
    expect(kevOnly.body.findings).toHaveLength(1);
    expect(kevOnly.body.findings[0]).toMatchObject({ vulnId: 'CVE-2026-0001', kev: true, kevDue: '2026-12-22', kevRansomware: true, sources: ['osv'], assetName: 'SRV-CRIT' });
    const lowList = await admin.req('GET', `/api/risk/findings?assetId=${low.id}`);
    expect(lowList.body.findings.map((f: any) => [f.vulnId, f.epss, f.priority])).toEqual([['CVE-2026-0002', 0.002, 'low']]);

    /* The scheduled digest adds the findings not sent yet (not the urgent one). */
    received.length = 0;
    const run = await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`);
    expect(run.body.status).toBe('sent');
    expect(run.body.articleCount).toBe(2);
    const digest = received[0].body.text.replace(/\\/g, '');
    expect(digest).toContain('VULNERABILIDADES EN TUS ACTIVOS (2)');
    expect(digest).toContain('CVE-2026-0002 · openssl 3.0.11');
    expect(digest).not.toContain('CVE-2026-0001');
    expect(digest).not.toContain('EPSS');
    const again = await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`);
    expect(again.body.status).toBe('skipped');

    /* A patched package resolves its finding. */
    setOsv.run('[]', low.id);
    await refreshFindings(tenantId);
    expect((await admin.req('GET', '/api/risk')).body.summary.findings).toBe(2);
    expect(db.prepare(`SELECT resolved_at FROM asset_findings WHERE asset_id = ?`).get(low.id)).toMatchObject({ resolved_at: expect.any(String) });

    /* Members read, cannot trigger a refresh; other companies see nothing. */
    expect((await member.req('GET', '/api/risk')).status).toBe(200);
    expect((await member.req('POST', '/api/risk/refresh')).status).toBe(403);
    expect((await admin.req('POST', '/api/risk/refresh')).status).toBe(202);
    const other = new Client();
    await root.req('POST', '/api/admin/tenants', { name: 'Otherrisk', language: 'en', admin: { username: 'oriska', password: PW } });
    await other.login('oriska', PW);
    expect((await other.req('GET', '/api/risk')).body.summary.findings).toBe(0);
    expect((await other.req('GET', `/api/risk/findings?assetId=${crit.id}`)).body.findings).toHaveLength(0);

    setIntelTransport(null);
    setCveTransport(null);
  });
});

describe('findings follow hand edits', () => {
  const root = new Client();
  const admin = new Client();

  it('recomputes the findings a moment after a stack or asset edit, without the hourly pass', async () => {
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { setRefreshSoonDelay } = await import('../services/vuln/findings');
    const { getSqlite } = await import('../db/client');
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);
    setRefreshSoonDelay(50);
    try {
      await root.login('root', PW);
      expect((await root.req('POST', '/api/admin/tenants', { name: 'Editco', language: 'en', admin: { username: 'edita', password: PW } })).status).toBe(201);
      await admin.login('edita', PW);
      const row = (await admin.req('POST', '/api/tech-stack', { technology: 'openssl' })).body.item;
      const srv = (await admin.req('POST', '/api/assets', { name: 'SRV-EDIT', stackItemIds: [row.id] })).body.item;
      const db = getSqlite();
      db.prepare(`INSERT OR REPLACE INTO cve_records (cve_id, status, data, fetched_at) VALUES ('CVE-2026-7001', 'ok', ?, datetime('now'))`)
        .run(JSON.stringify({ cveOrg: { products: [], cvss: 9.8, published: null }, nvd: null }));
      const setOsv = db.prepare(`UPDATE stack_item_assets SET package = 'Debian:13|openssl', version = '3.0.11', osv_cves = ?, osv_checked_at = CURRENT_TIMESTAMP WHERE asset_id = ?`);
      const open = async () => (await admin.req('GET', '/api/risk/findings')).body.findings.length;
      const waitFor = async (n: number) => {
        for (let i = 0; i < 50 && (await open()) !== n; i++) await new Promise((res) => setTimeout(res, 100));
        return open();
      };

      /* A new stack row by hand: the findings are recomputed on their own
         and pick up what changed meanwhile. */
      setOsv.run('["CVE-2026-7001"]', srv.id);
      expect((await admin.req('POST', '/api/tech-stack', { technology: 'nginx' })).status).toBe(201);
      expect(await waitFor(1)).toBe(1);

      /* A failed edit changes nothing and recomputes nothing. */
      setOsv.run('[]', srv.id);
      expect((await admin.req('PUT', `/api/tech-stack/999999`, { technology: 'x' })).status).toBe(404);
      await new Promise((res) => setTimeout(res, 300));
      expect(await open()).toBe(1);

      /* An asset edit: the patched package resolves it. */
      expect((await admin.req('PUT', `/api/assets/${srv.id}`, { name: 'SRV-EDIT', criticality: 'high' })).status).toBe(200);
      expect(await waitFor(0)).toBe(0);
    } finally {
      setRefreshSoonDelay(5_000);
      setCveTransport(null);
    }
  });
});

describe('findings without a vendor fix', () => {
  const root = new Client();
  const admin = new Client();

  it('marks them, ranks low-rated ones last, takes the distro fix as the update, and filters', async () => {
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { refreshFindings } = await import('../services/vuln/findings');
    const { getSqlite } = await import('../db/client');
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);
    try {
      await root.login('root', PW);
      expect((await root.req('POST', '/api/admin/tenants', { name: 'Nofixco', language: 'en', admin: { username: 'nofa', password: PW } })).status).toBe(201);
      await admin.login('nofa', PW);
      const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;
      const row = (await admin.req('POST', '/api/tech-stack', { technology: 'openssl' })).body.item;
      const srv = (await admin.req('POST', '/api/assets', { name: 'SRV-NOFIX', criticality: 'high', stackItemIds: [row.id] })).body.item;
      const db = getSqlite();
      const rec = db.prepare(`INSERT OR REPLACE INTO cve_records (cve_id, status, data, fetched_at) VALUES (?, 'ok', ?, datetime('now'))`);
      for (const id of ['CVE-2026-6001', 'CVE-2026-6002', 'CVE-2026-6003', 'CVE-2026-6004']) {
        rec.run(id, JSON.stringify({ cveOrg: { products: [], cvss: 9.8, published: null }, nvd: null }));
      }
      db.prepare(`UPDATE stack_item_assets SET package = 'Ubuntu:24.04:LTS|openssl|3.0.13-0ubuntu3.18', version = '3.0.13', osv_cves = ?, osv_detail = ?, osv_checked_at = CURRENT_TIMESTAMP WHERE asset_id = ?`).run(
        '["CVE-2026-6001","CVE-2026-6002","CVE-2026-6003","CVE-2026-6004"]',
        JSON.stringify({
          'CVE-2026-6001': { fix: '3.0.13-0ubuntu3.19', prio: 'medium' },
          'CVE-2026-6002': { fix: null, prio: 'low' },
          'CVE-2026-6003': { fix: null, prio: 'high' },
          /* CVE-2026-6004: no detail (non-distro advisory): fixable. */
        }),
        srv.id,
      );
      /* Exploited in the wild: never pushed down. */
      db.prepare(`INSERT OR REPLACE INTO cve_intel (cve_id, kev, kev_added, updated_at) VALUES ('CVE-2026-6005', 1, '2026-12-01', datetime('now'))`).run();
      await refreshFindings(tenantId);

      const all = (await admin.req('GET', '/api/risk/findings')).body.findings;
      const by = Object.fromEntries(all.map((f: any) => [f.vulnId, f]));
      expect(by['CVE-2026-6001']).toMatchObject({ noFix: false, fixedIn: '3.0.13-0ubuntu3.19', vendorPriority: 'medium', priority: 'medium' });
      expect(by['CVE-2026-6002']).toMatchObject({ noFix: true, fixedIn: null, vendorPriority: 'low', priority: 'low' });
      expect(by['CVE-2026-6003']).toMatchObject({ noFix: true, vendorPriority: 'high', priority: 'medium' });
      expect(by['CVE-2026-6004']).toMatchObject({ noFix: false, vendorPriority: null, priority: 'medium' });
      /* The low-rated one without a fix comes last. */
      expect(all[all.length - 1].vulnId).toBe('CVE-2026-6002');

      const none = (await admin.req('GET', '/api/risk/findings?fix=none')).body.findings.map((f: any) => f.vulnId).sort();
      expect(none).toEqual(['CVE-2026-6002', 'CVE-2026-6003']);
      const avail = (await admin.req('GET', '/api/risk/findings?fix=available')).body.findings.map((f: any) => f.vulnId).sort();
      expect(avail).toEqual(['CVE-2026-6001', 'CVE-2026-6004']);

      /* The overview can leave them out too: totals and assets, with how many were hidden. */
      const full = (await admin.req('GET', '/api/risk')).body;
      const hidden = (await admin.req('GET', '/api/risk?fix=available')).body;
      expect(full.hiddenNoFix).toBe(0);
      expect(hidden.hiddenNoFix).toBe(2);
      expect(hidden.summary.findings).toBe(full.summary.findings - 2);
      expect(hidden.assets.reduce((n: number, a: any) => n + a.findings, 0)).toBe(hidden.summary.findings);
      expect(hidden.sla.metrics.tracked).toBe(full.sla.metrics.tracked);

      /* KEV beats the vendor's low rating. */
      db.prepare(`UPDATE stack_item_assets SET osv_cves = ?, osv_detail = ? WHERE asset_id = ?`).run(
        '["CVE-2026-6005"]', JSON.stringify({ 'CVE-2026-6005': { fix: null, prio: 'low' } }), srv.id,
      );
      await refreshFindings(tenantId);
      const kev = (await admin.req('GET', '/api/risk/findings')).body.findings;
      expect(kev).toHaveLength(1);
      expect(kev[0]).toMatchObject({ vulnId: 'CVE-2026-6005', noFix: true, kev: true, priority: 'critical' });
    } finally {
      setCveTransport(null);
    }
  });
});

describe('remediation workflow and SLA', () => {
  const root = new Client();
  const admin = new Client();
  const oper = new Client();
  const member = new Client();

  it('tracks status, owner, history and SLA of findings, and reminds overdue ones in digests', async () => {
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { setIntelTransport } = await import('../services/vuln/intel');
    const { runFindingsJob } = await import('../useCases/runRiskJobs');
    const { refreshFindings } = await import('../services/vuln/findings');
    const { getSqlite } = await import('../db/client');
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);
    setIntelTransport(async () => new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } }));

    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Slaco', language: 'es', admin: { username: 'slaa', password: PW } })).status).toBe(201);
    await admin.login('slaa', PW);
    const op = await admin.req('POST', '/api/users', { username: 'slao', password: PW, role: 'operator' });
    expect(op.status).toBe(201);
    expect((await admin.req('POST', '/api/users', { username: 'slam', password: PW, role: 'member' })).status).toBe(201);
    await oper.login('slao', PW);
    await member.login('slam', PW);
    const me = (await admin.req('GET', '/api/auth/me')).body;
    const tenantId = me.activeTenant.id;
    const opId = op.body.user.id;

    const row = (await admin.req('POST', '/api/tech-stack', { technology: 'openssl' })).body.item;
    const srv = (await admin.req('POST', '/api/assets', { name: 'SRV-SLA', criticality: 'high', stackItemIds: [row.id] })).body.item;
    const db = getSqlite();
    const setOsv = db.prepare(`UPDATE stack_item_assets SET package = 'Debian:13|openssl', version = '3.0.11', osv_cves = ?, osv_checked_at = CURRENT_TIMESTAMP WHERE asset_id = ?`);
    setOsv.run('["CVE-2026-1001","CVE-2026-1002","CVE-2026-1003","CVE-2026-1004"]', srv.id);
    const rec = db.prepare(`INSERT OR REPLACE INTO cve_records (cve_id, status, data, fetched_at) VALUES (?, 'ok', ?, datetime('now'))`);
    for (const [id, cvss] of [['CVE-2026-1001', 9.8], ['CVE-2026-1002', 9.1], ['CVE-2026-1003', 7.5], ['CVE-2026-1004', 5.0]] as const) {
      rec.run(id, JSON.stringify({ cveOrg: { products: [], cvss, published: null }, nvd: null }));
    }
    await refreshFindings(tenantId);
    const ids = Object.fromEntries((db.prepare(`SELECT id, vuln_id FROM asset_findings WHERE tenant_id = ?`).all(tenantId) as any[]).map((r) => [r.vuln_id, r.id]));

    /* Default SLA; everything starts open, unassigned and within it. */
    let risk = (await admin.req('GET', '/api/risk')).body;
    expect(risk.sla.policy).toEqual({ kev: 7, critical: 15, high: 30, medium: 90, low: null });
    expect(risk.summary).toMatchObject({ findings: 4, unassigned: 4, byStatus: { open: 4, in_progress: 0, accepted: 0, false_positive: 0 } });
    expect(risk.sla.metrics).toMatchObject({ overdue: 0, withinSla: 100 });
    let list = (await admin.req('GET', '/api/risk/findings')).body.findings;
    expect(list[0]).toMatchObject({ status: 'open', assigneeId: null, slaState: 'ok' });

    /* Operators move findings and assign them; members cannot. */
    expect((await member.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1001']}`, { status: 'in_progress' })).status).toBe(403);
    const upd = await oper.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1001']}`, { status: 'in_progress', assigneeId: opId, note: 'patching Monday' });
    expect(upd.status).toBe(200);
    expect(upd.body.changed).toBe(1);
    expect((await oper.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1001']}`, { status: 'bogus' })).status).toBe(400);
    expect((await oper.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1001']}`, {})).status).toBe(400);
    expect((await oper.req('GET', '/api/risk/findings?assignee=me')).body.findings.map((f: any) => f.vulnId)).toEqual(['CVE-2026-1001']);
    expect((await oper.req('GET', '/api/risk/findings?status=in_progress')).body.total).toBe(1);

    /* Users of another company cannot be assigned. */
    await root.req('POST', '/api/admin/tenants', { name: 'Otherslaco', language: 'en', admin: { username: 'oslaa', password: PW } });
    const stranger = (db.prepare(`SELECT id FROM users WHERE username = 'oslaa'`).get() as any).id;
    expect((await admin.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1002']}`, { assigneeId: stranger })).status).toBe(400);

    /* Accepting a risk: admins only, with a reason and an expiry date. */
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    expect((await oper.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1003']}`, { status: 'accepted', note: 'legacy box', acceptedUntil: until })).status).toBe(403);
    expect((await admin.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1003']}`, { status: 'accepted', acceptedUntil: until })).status).toBe(400);
    expect((await admin.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1003']}`, { status: 'accepted', note: 'legacy box', acceptedUntil: '2020-01-01' })).status).toBe(400);
    expect((await admin.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1003']}`, { status: 'accepted', note: 'legacy box', acceptedUntil: until })).status).toBe(200);
    /* …and only an admin can undo it. */
    expect((await oper.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1003']}`, { status: 'open' })).status).toBe(403);

    /* False positives need a reason; several at once. */
    expect((await oper.req('POST', '/api/risk/findings/bulk', { ids: [ids['CVE-2026-1004']], status: 'false_positive' })).status).toBe(400);
    const bulk = await oper.req('POST', '/api/risk/findings/bulk', { ids: [ids['CVE-2026-1004'], 999999], status: 'false_positive', note: 'backported fix' });
    expect(bulk.body).toMatchObject({ changed: 1, ids: [ids['CVE-2026-1004']] });

    /* Active = open + in progress; the rest have their own filter. */
    list = (await admin.req('GET', '/api/risk/findings')).body.findings;
    expect(list.map((f: any) => f.vulnId).sort()).toEqual(['CVE-2026-1001', 'CVE-2026-1002']);
    const accepted = (await admin.req('GET', '/api/risk/findings?status=accepted')).body.findings;
    expect(accepted[0]).toMatchObject({ vulnId: 'CVE-2026-1003', acceptedUntil: until, statusNote: 'legacy box', slaState: 'none' });
    expect((await admin.req('GET', '/api/risk/findings?status=all')).body.total).toBe(4);

    /* History, with who did it. */
    const ev = (await member.req('GET', `/api/risk/findings/${ids['CVE-2026-1001']}/events`)).body.events;
    expect(ev.map((e: any) => [e.type, e.toValue, e.username])).toEqual([['status', 'in_progress', 'slao'], ['assign', 'slao', 'slao']]);
    expect(ev[0].note).toBe('patching Monday');
    expect((await admin.req('GET', '/api/risk/activity')).body.events.length).toBe(4);
    const otherAdmin = new Client();
    await otherAdmin.login('oslaa', PW);
    expect((await otherAdmin.req('GET', `/api/risk/findings/${ids['CVE-2026-1001']}/events`)).status).toBe(404);
    expect((await otherAdmin.req('PATCH', `/api/risk/findings/${ids['CVE-2026-1001']}`, { status: 'open' })).status).toBe(404);

    /* SLA: without EPSS these rank medium (90 days); 100 days old = overdue. */
    db.prepare(`UPDATE asset_findings SET first_seen_at = datetime('now', '-100 days') WHERE tenant_id = ?`).run(tenantId);
    risk = (await admin.req('GET', '/api/risk')).body;
    expect(risk.sla.metrics).toMatchObject({ tracked: 2, overdue: 2, withinSla: 0 });
    expect(risk.assets[0].overdue).toBe(2);
    const late = (await admin.req('GET', '/api/risk/findings?overdue=1')).body.findings;
    expect(late).toHaveLength(2);
    expect(late[0].slaDaysLeft).toBeLessThan(0);

    /* The SLA is the admin's call and is validated. */
    expect((await oper.req('PUT', '/api/risk/sla', { kev: 7, critical: 15, high: 30, medium: 120, low: null })).status).toBe(403);
    expect((await admin.req('PUT', '/api/risk/sla', { kev: 0, critical: 15, high: 30, medium: 120 })).status).toBe(400);
    expect((await admin.req('PUT', '/api/risk/sla', { kev: 7, critical: 15, high: 30, medium: 120, low: '' })).body.policy).toEqual({ kev: 7, critical: 15, high: 30, medium: 120, low: null });
    expect((await admin.req('GET', '/api/risk')).body.sla.metrics.overdue).toBe(0);
    await admin.req('PUT', '/api/risk/sla', { kev: 7, critical: 15, high: 30, medium: 90, low: null });

    /* Digests: accepted and false positives are not sent; overdue ones are
       reminded (with their owner) when the digest has something to send. */
    const ch = await admin.req('POST', '/api/channels', { name: 'SLA', type: 'rocketchat', webhookUrl: hookUrl, minSeverity: 'low', includeAssets: true, schedule: { type: 'interval', intervalHours: 6 } });
    expect(ch.status).toBe(201);
    received.length = 0;
    const run = await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`);
    expect(run.body.status).toBe('sent');
    const text = received[0].body.text.replace(/\\/g, '');
    expect(text).toContain('VULNERABILIDADES EN TUS ACTIVOS (2)');
    expect(text).not.toContain('CVE-2026-1003');
    expect(text).not.toContain('CVE-2026-1004');
    expect(text).toContain('FUERA DE SLA DE REMEDIACIÓN (2)');
    expect(text).toMatch(/Fuera de SLA hace \d+ días/);
    expect(text).toContain('Responsable: slao');
    expect(text).toContain('Responsable: sin responsable');
    /* Nothing new: overdue findings alone do not trigger a digest. */
    expect((await admin.req('POST', `/api/channels/${ch.body.channel.id}/run`)).body.status).toBe('skipped');

    /* Fixed → resolved (and counted as resolved late); when it comes back
       whoever was on it has to look again. */
    setOsv.run('["CVE-2026-1002","CVE-2026-1003","CVE-2026-1004"]', srv.id);
    await refreshFindings(tenantId);
    risk = (await admin.req('GET', '/api/risk')).body;
    expect(risk.sla.metrics).toMatchObject({ resolved: 1, resolvedOnTime: 0 });
    expect(risk.sla.metrics.mttrDays).toBeGreaterThanOrEqual(99);
    setOsv.run('["CVE-2026-1001","CVE-2026-1002","CVE-2026-1003","CVE-2026-1004"]', srv.id);
    await refreshFindings(tenantId);
    const back = db.prepare(`SELECT status, resolved_at, assignee_id FROM asset_findings WHERE id = ?`).get(ids['CVE-2026-1001']) as any;
    expect(back).toMatchObject({ status: 'open', resolved_at: null, assignee_id: opId });
    const types = (await admin.req('GET', `/api/risk/findings/${ids['CVE-2026-1001']}/events`)).body.events.map((e: any) => e.type);
    expect(types).toEqual(['status', 'assign', 'resolved', 'reappeared']);
    /* Accepted and false positive keep their decision across scans. */
    expect((db.prepare(`SELECT status FROM asset_findings WHERE id = ?`).get(ids['CVE-2026-1004']) as any).status).toBe('false_positive');

    /* An expired acceptance reopens the finding. */
    db.prepare(`UPDATE asset_findings SET accepted_until = '2020-01-01' WHERE id = ?`).run(ids['CVE-2026-1003']);
    await runFindingsJob();
    const reopened = db.prepare(`SELECT status, accepted_until FROM asset_findings WHERE id = ?`).get(ids['CVE-2026-1003']) as any;
    expect(reopened).toEqual({ status: 'open', accepted_until: null });
    const last = (await admin.req('GET', `/api/risk/findings/${ids['CVE-2026-1003']}/events`)).body.events.at(-1);
    expect(last).toMatchObject({ type: 'expired', toValue: 'open', note: 'legacy box' });

    /* Deleting a user leaves their findings unassigned. */
    expect((await admin.req('DELETE', `/api/users/${opId}`)).status).toBe(200);
    expect((db.prepare(`SELECT assignee_id FROM asset_findings WHERE id = ?`).get(ids['CVE-2026-1001']) as any).assignee_id).toBeNull();
    expect((await admin.req('GET', '/api/risk/assignees')).body.users.map((u: any) => u.username).sort()).toEqual(['slaa', 'slam']);

    setCveTransport(null);
    setIntelTransport(null);
  });
});

describe('monthly risk report', () => {
  const root = new Client();
  const admin = new Client();
  const member = new Client();

  it('rebuilds a month from the findings history, serves it as a PDF and emails it on the 1st', async () => {
    const { getSqlite } = await import('../db/client');
    const { tenantRepository } = await import('../repositories/tenantRepository');
    const { buildMonthlyReport, monthOf, shiftMonth, monthKey } = await import('../services/report/monthly');
    const { setMailTransportFactory } = await import('../services/mail/send');
    const { sendDueMonthlyReports } = await import('../useCases/sendMonthlyReports');

    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Reportco', language: 'es', admin: { username: 'repa', password: PW } })).status).toBe(201);
    await admin.login('repa', PW);
    expect((await admin.req('POST', '/api/users', { username: 'repm', password: PW, role: 'member' })).status).toBe(201);
    await member.login('repm', PW);
    const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;
    const srv = (await admin.req('POST', '/api/assets', { name: 'SRV-REP', criticality: 'high' })).body.item;

    /* Relative to "now": A appeared two months ago and was fixed last month;
       B appeared last month and is still open; C is a false positive. */
    const db = getSqlite();
    const tz = 'Europe/Madrid';
    const now = new Date();
    const cur = monthOf(now, tz);
    const last = shiftMonth(cur, -1);
    const two = shiftMonth(cur, -2);
    const mid = (m: { year: number; month: number }, day: number) => `${m.year}-${String(m.month).padStart(2, '0')}-${String(day).padStart(2, '0')} 12:00:00`;
    const ins = db.prepare(`INSERT INTO asset_findings (tenant_id, asset_id, vuln_id, cve_id, sources, severity, cvss, first_seen_at, last_seen_at, resolved_at, status) VALUES (?, ?, ?, ?, 'osv', ?, ?, ?, ?, ?, ?)`);
    ins.run(tenantId, srv.id, 'CVE-2026-2001', 'CVE-2026-2001', 'critical', 9.8, mid(two, 10), mid(last, 5), mid(last, 5), 'open');
    ins.run(tenantId, srv.id, 'CVE-2026-2002', 'CVE-2026-2002', 'high', 7.5, mid(last, 3), mid(last, 20), null, 'open');
    ins.run(tenantId, srv.id, 'CVE-2026-2003', 'CVE-2026-2003', 'high', 8.0, mid(last, 4), mid(last, 4), null, 'false_positive');

    const tenant = tenantRepository.findById(tenantId)!;
    const r = buildMonthlyReport(tenant, last, now);
    expect(r.partial).toBe(false);
    expect(r.summary).toMatchObject({ open: 1, appeared: 1, resolved: 1, previousOpen: 1, falsePositives: 1, firstMonth: false, assetsAffected: 1 });
    /* A: CVSS 9.8 with no EPSS is medium priority (90 days); it took ~25. */
    expect(r.top.length).toBe(1);
    expect(r.summary.resolvedOnTime).toBe(100);
    expect(r.summary.mttrDays).toBeGreaterThan(20);
    expect(r.top.map((f) => f.vulnId)).toEqual(['CVE-2026-2002']);
    expect(r.trend.map((p) => [p.month, p.open])).toEqual([[monthKey(two), 1], [monthKey(last), 1]]);
    const older = buildMonthlyReport(tenant, two, now);
    expect(older.summary).toMatchObject({ open: 1, appeared: 1, resolved: 0, firstMonth: true });

    /* Download: any company user, past or current month, never a future one. */
    const pdf = await member.req('GET', `/api/risk/report?month=${monthKey(last)}`);
    expect(pdf.status).toBe(200);
    expect(String(pdf.body).startsWith('%PDF')).toBe(true);
    expect((await admin.req('GET', '/api/risk/report')).status).toBe(200);
    expect((await admin.req('GET', '/api/risk/report?month=2026-13')).status).toBe(400);
    expect((await admin.req('GET', `/api/risk/report?month=${monthKey(shiftMonth(cur, 1))}`)).status).toBe(400);
    expect((await new Client().req('GET', '/api/risk/report')).status).toBe(401);

    /* Email: turning the option on waits for the next 1st. */
    const sent: any[] = [];
    setMailTransportFactory(() => ({ sendMail: async (m: any) => { sent.push(m); return {} as any; }, close: () => {} }) as any);
    try {
      const smtp = { host: 'smtp.gmail.com', port: 587, user: 'bot@rep.example', password: 'pw-pw-pw-pw', fromAddress: 'soc@rep.example' };
      const base = { name: 'Rep mail', type: 'email', schedule: { type: 'weekly', timeOfDay: '08:30', weekdays: [1] }, minSeverity: 'low', recipients: ['boss@rep.example'], smtp };
      const ch = (await admin.req('POST', '/api/channels', { ...base, monthlyReport: true })).body.channel;
      expect(ch.monthlyReport).toBe(true);
      expect(ch.reportSentMonth).not.toBeNull();
      await sendDueMonthlyReports(now);
      expect(sent).toHaveLength(0);

      /* A month not sent yet goes out once, as a PDF attachment. */
      db.prepare(`UPDATE channels SET report_sent_month = ? WHERE id = ?`).run(monthKey(two), ch.id);
      const firstOfMonth = new Date(Date.UTC(cur.year, cur.month - 1, 1, 10, 0));
      const due = firstOfMonth < now ? now : firstOfMonth;
      await sendDueMonthlyReports(due);
      expect(sent).toHaveLength(1);
      expect(sent[0].subject).toContain('Informe mensual de riesgo: Reportco');
      expect(sent[0].attachments[0]).toMatchObject({ filename: `Informe-riesgo-Reportco-${monthKey(last)}.pdf`, contentType: 'application/pdf' });
      expect(sent[0].attachments[0].content.subarray(0, 4).toString()).toBe('%PDF');
      expect((db.prepare(`SELECT report_sent_month FROM channels WHERE id = ?`).get(ch.id) as any).report_sent_month).toBe(monthKey(last));
      await sendDueMonthlyReports(due);
      expect(sent).toHaveLength(1);

      /* Manual send (operators and admins), and never for chat channels. */
      expect((await member.req('POST', `/api/channels/${ch.id}/report`)).status).toBe(403);
      const manual = await admin.req('POST', `/api/channels/${ch.id}/report`);
      expect(manual.body).toMatchObject({ status: 'sent' });
      expect(sent).toHaveLength(2);
      const hist = (await admin.req('GET', `/api/channels/${ch.id}/deliveries`)).body.deliveries;
      expect(hist.map((d: any) => d.trigger)).toEqual(['manual-report', 'monthly-report']);

      const off = await admin.req('PUT', `/api/channels/${ch.id}`, { monthlyReport: false });
      expect(off.body.channel.monthlyReport).toBe(false);
      const slack = await admin.req('POST', '/api/channels', { name: 'Rep chat', type: 'slack', webhookUrl: 'https://hooks.slack.com/services/T/B/C', schedule: { type: 'interval', intervalHours: 6 }, minSeverity: 'low', monthlyReport: true });
      expect(slack.status, JSON.stringify(slack.body)).toBe(201);
      expect(slack.body.channel.monthlyReport).toBe(false);
      expect((await admin.req('POST', `/api/channels/${slack.body.channel.id}/report`)).status).toBe(400);
    } finally {
      setMailTransportFactory(null);
    }
  });
});

describe('SBOM and end of life', () => {
  const root = new Client();
  const admin = new Client();

  it('exports CycloneDX SBOMs and turns end-of-life software into findings', async () => {
    const { getSqlite } = await import('../db/client');
    const { setEolTransport, runEolJob } = await import('../services/vuln/eol');
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { refreshFindings } = await import('../services/vuln/findings');
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);

    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Eolco', language: 'es', admin: { username: 'eola', password: PW } })).status).toBe(201);
    await admin.login('eola', PW);
    const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;
    const node = (await admin.req('POST', '/api/tech-stack', { technology: 'Node.js', version: '20.20.2' })).body.item;
    const ssl = (await admin.req('POST', '/api/tech-stack', { technology: 'openssl' })).body.item;
    const srv = (await admin.req('POST', '/api/assets', { name: 'SRV-EOL', criticality: 'high', stackItemIds: [node.id, ssl.id] })).body.item;
    const repo = (await admin.req('POST', '/api/assets', { name: 'repo-web', type: 'repository', criticality: 'medium' })).body.item;
    const db = getSqlite();
    db.prepare(`UPDATE assets SET os_name = 'Debian GNU/Linux 10 (buster)', os_version = '10' WHERE id = ?`).run(srv.id);
    /* A distro package: its own lifetime is the OS's, never checked alone. */
    db.prepare(`UPDATE stack_item_assets SET package = 'Debian:10|openssl', version = '1.1.1n-0+deb10u6' WHERE asset_id = ? AND stack_item_id = ?`).run(srv.id, ssl.id);
    const ng = (await admin.req('POST', '/api/tech-stack', { technology: '@angular/core' })).body.item;
    db.prepare(`INSERT INTO stack_item_assets (stack_item_id, asset_id, version, source, package) VALUES (?, ?, '15.2.0', 'github', 'npm|@angular/core|15.2.0')`).run(ng.id, repo.id);

    const cycles: Record<string, unknown> = {
      nodejs: [{ cycle: '22', eol: '2027-04-30', latest: '22.22.0' }, { cycle: '20', eol: '2026-04-30', latest: '20.20.2' }],
      debian: [{ cycle: '12', eol: '2028-06-30', latest: '12.15' }, { cycle: '10', eol: '2024-06-30', latest: '10.13' }],
      openssl: [{ cycle: '3.5', eol: '2030-04-08', latest: '3.5.10' }, { cycle: '1.1.1', eol: '2023-09-11', latest: '1.1.1w' }],
      angular: [{ cycle: '20', eol: '2026-11-28', latest: '20.3.1' }, { cycle: '15', eol: '2024-05-18', latest: '15.2.10' }],
    };
    setEolTransport(async (url) => {
      const p = /\/api\/([^/]+)\.json$/.exec(String(url))?.[1] ?? '';
      return cycles[p] ? new Response(JSON.stringify(cycles[p]), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('not found', { status: 404 });
    });
    try {
      const job = await runEolJob(new Date('2026-12-05T06:20:00Z'));
      expect(job.updated).toBe(4);
      await refreshFindings(tenantId);
      const rows = db.prepare(`SELECT asset_id, vuln_id, sources, severity, fixed_in, technology FROM asset_findings WHERE tenant_id = ? ORDER BY vuln_id`).all(tenantId) as any[];
      expect(rows.map((r) => [r.asset_id, r.vuln_id])).toEqual([[repo.id, 'EOL-angular-15'], [srv.id, 'EOL-debian-10'], [srv.id, 'EOL-nodejs-20']]);
      expect(rows.find((r) => r.vuln_id === 'EOL-nodejs-20')).toMatchObject({ sources: 'eol', severity: 'high', fixed_in: '22.22.0', technology: 'Node.js' });
      expect(rows.find((r) => r.vuln_id === 'EOL-debian-10').fixed_in).toBe('12');
      const risk = (await admin.req('GET', '/api/risk/findings')).body.findings;
      expect(risk.find((f: any) => f.vulnId === 'EOL-nodejs-20')).toMatchObject({ url: 'https://endoflife.date/nodejs', sources: ['eol'] });

      /* SBOM of one asset: the OS, the app and the distro package with its purl. */
      const one = await admin.req('GET', `/api/assets/${srv.id}/sbom`);
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.5', metadata: { component: { type: 'device', name: 'SRV-EOL' } } });
      const comps = one.body.components;
      expect(comps.find((c: any) => c.type === 'operating-system')).toMatchObject({ name: 'Debian GNU/Linux 10 (buster)', version: '10' });
      expect(comps.find((c: any) => c.name === 'Node.js')).toMatchObject({ type: 'application', version: '20.20.2' });
      expect(comps.find((c: any) => c.name === 'openssl')).toMatchObject({ type: 'library', purl: 'pkg:deb/debian/openssl@1.1.1n-0%2Bdeb10u6?distro=debian-10' });
      expect((await admin.req('GET', '/api/assets/999999/sbom')).status).toBe(404);

      /* The whole company: one component per asset, software nested. */
      const all = (await admin.req('GET', '/api/assets/sbom')).body;
      expect(all.metadata.component).toMatchObject({ type: 'platform', name: 'Eolco' });
      const repoComp = all.components.find((c: any) => c.name === 'repo-web');
      expect(repoComp).toMatchObject({ type: 'application' });
      expect(repoComp.components[0]).toMatchObject({ name: '@angular/core', purl: 'pkg:npm/%40angular/core@15.2.0' });
      expect((await new Client().req('GET', '/api/assets/sbom')).status).toBe(401);
    } finally {
      setEolTransport(null);
      setCveTransport(null);
    }
  });
});

describe('external attack surface', () => {
  const root = new Client();
  const admin = new Client();
  const member = new Client();
  const other = new Client();

  it('checks only verified domains, never private addresses, and raises findings', async () => {
    const { setSurfaceNet, checkDomain } = await import('../services/external/surface');
    const { setCveTransport } = await import('../services/vuln/cveSync');
    const { refreshFindings } = await import('../services/vuln/findings');
    setCveTransport(async () => new Response('{}', { status: 404 }), 0);

    await root.login('root', PW);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Extco', language: 'en', admin: { username: 'exta', password: PW } })).status).toBe(201);
    expect((await root.req('POST', '/api/admin/tenants', { name: 'Othco', language: 'en', admin: { username: 'otha', password: PW } })).status).toBe(201);
    await admin.login('exta', PW);
    await other.login('otha', PW);
    expect((await admin.req('POST', '/api/users', { username: 'extm', password: PW, role: 'member' })).status).toBe(201);
    await member.login('extm', PW);
    const tenantId = (await admin.req('GET', '/api/auth/me')).body.activeTenant.id;
    /* A host CT does not show (wildcard certificate), known from an asset. */
    expect((await admin.req('POST', '/api/assets', { name: 'API', criticality: 'high', hostname: 'api.extco.test' })).status).toBe(201);

    let txt: Record<string, string[]> = {};
    const contacted: string[] = [];
    setSurfaceNet({
      txt: async (name) => txt[name] ?? [],
      caa: async () => false,
      ctNames: async () => ['shop.extco.test\nintra.extco.test', '*.extco.test', 'old.extco.test', 'dev.extco.test'],
      resolve: async (h) => {
        const map: Record<string, { ips: string[]; cname: string | null; missing: boolean }> = {
          'extco.test': { ips: ['93.184.215.1'], cname: null, missing: false },
          'www.extco.test': { ips: ['93.184.215.1'], cname: null, missing: false },
          'shop.extco.test': { ips: ['93.184.215.2'], cname: null, missing: false },
          'dev.extco.test': { ips: ['93.184.215.3'], cname: null, missing: false },
          'intra.extco.test': { ips: ['10.1.2.3'], cname: null, missing: false },
          'old.extco.test': { ips: [], cname: 'extco-old.herokuapp.com', missing: true },
        };
        return map[h] ?? { ips: [], cname: null, missing: true };
      },
      tls: async (h, ip) => {
        contacted.push(ip);
        return h === 'shop.extco.test'
          ? { ok: true, authorized: true, validTo: new Date(Date.now() - 86_400_000).toISOString(), issuer: 'R11' }
          : { ok: true, authorized: true, validTo: new Date(Date.now() + 90 * 86_400_000).toISOString(), issuer: 'R11' };
      },
      get: async (scheme, h, ip) => {
        contacted.push(ip);
        if (scheme === 'http') return { ok: true, status: 301, location: `https://${h}/`, headers: {} as Record<string, string> };
        return { ok: true, status: 200, headers: { 'strict-transport-security': 'max-age=1', 'content-security-policy': "frame-ancestors 'none'", 'x-content-type-options': 'nosniff', server: h === 'www.extco.test' ? 'nginx/1.27.0' : 'cloudflare' } };
      },
    });
    try {
      /* Adding: admins only, a real domain name, once. */
      expect((await member.req('POST', '/api/external/domains', { domain: 'extco.test' })).status).toBe(403);
      expect((await admin.req('POST', '/api/external/domains', { domain: 'not a domain' })).status).toBe(400);
      const add = await admin.req('POST', '/api/external/domains', { domain: 'https://ExtCo.test/' });
      expect(add.status).toBe(201);
      const d = add.body.item;
      expect(d).toMatchObject({ domain: 'extco.test', verified: false });
      expect(d.record).toMatch(/^cyberpulse-verify=[0-9a-f]{32}$/);
      expect((await admin.req('POST', '/api/external/domains', { domain: 'extco.test' })).status).toBe(409);
      expect((await other.req('POST', `/api/external/domains/${d.id}/verify`)).status).toBe(404);

      /* Not verified: nothing is checked, not even by the daily job. */
      expect((await admin.req('POST', `/api/external/domains/${d.id}/check`)).status).toBe(400);
      expect((await checkDomain(d.id)).status).toBe('skipped');
      expect((await admin.req('POST', `/api/external/domains/${d.id}/verify`)).body.result).toBe('missing');

      /* The TXT record (here on _cyberpulse.) verifies it and creates the asset. */
      txt = { '_cyberpulse.extco.test': [d.record] };
      expect((await admin.req('POST', `/api/external/domains/${d.id}/verify`)).body.result).toBe('verified');
      for (let i = 0; i < 50 && (await admin.req('GET', '/api/external')).body.domains[0].checking; i++) await new Promise((r) => setTimeout(r, 20));
      expect((await checkDomain(d.id)).status).toBe('done');

      const list = (await member.req('GET', '/api/external')).body;
      const dom = list.domains[0];
      expect(dom).toMatchObject({ verified: true, hosts: 7, live: 4 });
      expect(dom.issues.map((i: any) => i.kind)).toEqual(['spf-missing', 'dmarc-missing', 'caa-missing']);
      const byHost = Object.fromEntries(list.hosts.map((h: any) => [h.host, h]));
      expect(byHost['intra.extco.test']).toMatchObject({ private: true, live: false, issues: [] });
      expect(contacted.every((ip) => ip.startsWith('93.184.215.'))).toBe(true);
      expect(byHost['old.extco.test'].issues.map((i: any) => i.kind)).toEqual(['takeover']);
      expect(byHost['shop.extco.test'].issues.map((i: any) => i.kind)).toEqual(['tls-expired']);
      expect(byHost['www.extco.test'].issues.map((i: any) => i.kind)).toEqual(['banner']);
      expect(byHost['dev.extco.test'].issues.map((i: any) => i.kind)).toEqual(['nonprod']);
      expect((await other.req('GET', '/api/external')).body.domains).toEqual([]);

      /* Findings on the domain's asset, in Risk. */
      await refreshFindings(tenantId);
      const asset = (await admin.req('GET', '/api/assets')).body.assets.find((a: any) => a.name === 'extco.test');
      expect(asset).toMatchObject({ type: 'dns', criticality: 'high' });
      const risk = (await admin.req('GET', '/api/risk/findings')).body.findings.filter((f: any) => f.sources.includes('external'));
      expect(risk.map((f: any) => f.vulnId).sort()).toEqual([
        'EXT-BANNER@www.extco.test', 'EXT-CAA-MISSING@extco.test', 'EXT-DMARC-MISSING@extco.test', 'EXT-NONPROD@dev.extco.test',
        'EXT-SPF-MISSING@extco.test', 'EXT-TAKEOVER@old.extco.test', 'EXT-TLS-EXPIRED@shop.extco.test',
      ]);
      expect(risk.find((f: any) => f.vulnId === 'EXT-TAKEOVER@old.extco.test')).toMatchObject({ severity: 'critical', assetId: asset.id });

      /* A manual check right after another is refused. */
      expect((await admin.req('POST', `/api/external/domains/${d.id}/check`)).status).toBe(429);

      /* Removing the TXT record withdraws consent: checks stop. */
      txt = {};
      expect((await checkDomain(d.id)).status).toBe('unverified');
      expect((await admin.req('GET', '/api/external')).body.domains[0]).toMatchObject({ verified: false });
      await refreshFindings(tenantId);
      expect((await admin.req('GET', '/api/risk/findings')).body.findings.filter((f: any) => f.sources.includes('external'))).toEqual([]);

      /* Deleting: members cannot, admins can. */
      expect((await member.req('DELETE', `/api/external/domains/${d.id}`)).status).toBe(403);
      expect((await admin.req('DELETE', `/api/external/domains/${d.id}`)).status).toBe(200);
      expect((await admin.req('GET', '/api/external')).body).toEqual({ domains: [], hosts: [] });
    } finally {
      setSurfaceNet(null);
      setCveTransport(null);
    }
  });
});

describe('duplicate news', () => {
  it('keeps one article per source and title', async () => {
    const { articleRepository } = await import('../repositories/articleRepository');
    const { getSqlite } = await import('../db/client');
    const base = { source: 'DupFeed', category: 'VULNERABILITY', summary: 's', publishedAt: '2026-12-05T10:00:00.000Z' };
    const added = articleRepository.insertMany([
      { ...base, title: 'CVE-2026-1 thing', url: 'https://dup.test/cve/CVE-2026-1' } as any,
      { ...base, title: 'CVE-2026-1 thing', url: 'https://dup.test/cvelist/CVE-2026-1' } as any,
      { ...base, title: 'CVE-2026-2 other', url: 'https://dup.test/cve/CVE-2026-2' } as any,
    ]);
    expect(added).toBe(2);
    expect(articleRepository.insertMany([{ ...base, title: 'CVE-2026-2 other', url: 'https://dup.test/again' } as any])).toBe(0);
    /* Rows stored before the check existed are pruned. */
    getSqlite().prepare(`INSERT INTO articles (title, url, source, category, summary, published_at) VALUES ('CVE-2026-2 other', 'https://dup.test/old', 'DupFeed', 'VULNERABILITY', 's', '2026-12-06T08:00:00.000Z')`).run();
    /* The same title from another source is a different article. */
    expect(articleRepository.insertMany([{ ...base, source: 'OtherFeed', title: 'CVE-2026-1 thing', url: 'https://other.test/1' } as any])).toBe(1);
    /* A recurring title weeks later is a new article. */
    expect(articleRepository.insertMany([{ ...base, title: 'CVE-2026-1 thing', url: 'https://dup.test/later', publishedAt: '2026-12-20T10:00:00.000Z' } as any])).toBe(1);
    expect(articleRepository.pruneDuplicates()).toBe(1);
    const rows = getSqlite().prepare(`SELECT source, url FROM articles WHERE url LIKE 'https://dup.test/%' OR url LIKE 'https://other.test/%' ORDER BY id`).all();
    expect(rows).toEqual([
      { source: 'DupFeed', url: 'https://dup.test/cve/CVE-2026-1' },
      { source: 'DupFeed', url: 'https://dup.test/cve/CVE-2026-2' },
      { source: 'OtherFeed', url: 'https://other.test/1' },
      { source: 'DupFeed', url: 'https://dup.test/later' },
    ]);
  });
});

describe('plans', () => {
  const root = new Client();
  const admin = new Client();

  it('locks full features on free, caps the inventory and one user per role, and unlocks when moved to full', async () => {
    await root.login('root', PW);
    const created = await root.req('POST', '/api/admin/tenants', { name: 'Freeco', language: 'en', plan: 'free', admin: { username: 'freead', password: PW } });
    expect(created.status).toBe(201);
    expect(created.body.tenant.plan).toBe('free');
    const tid = created.body.tenant.id;
    /* Companies created by Hacker-Do default to full. */
    const other = await root.req('POST', '/api/admin/tenants', { name: 'Fullco', language: 'en' });
    expect(other.body.tenant.plan).toBe('full');
    expect((await root.req('PATCH', `/api/admin/tenants/${other.body.tenant.id}`, { plan: 'gold' })).status).toBe(400);

    await admin.login('freead', PW);
    const me = (await admin.req('GET', '/api/auth/me')).body.activeTenant;
    expect(me.plan).toBe('free');
    expect(me.features).toEqual([]);
    expect(me.limits).toMatchObject({ assets: 25, stack: 50, channels: 1, usersPerRole: 1 });

    /* Full features answer PLAN_REQUIRED; reading stays open. */
    const locked = async (method: string, url: string, body?: unknown) => {
      const r = await admin.req(method, url, body);
      expect(r.status, url).toBe(403);
      expect(r.body.code, url).toBe('PLAN_REQUIRED');
    };
    await locked('POST', '/api/inventory/tokens', { name: 'x' });
    await locked('POST', '/api/github/connections', { name: 'x', token: 'ghp_x' });
    await locked('POST', '/api/external/domains', { domain: 'freeco.example' });
    await locked('PUT', '/api/risk/sla', { kev: 1, critical: 2, high: 3, medium: 4, low: null });
    await locked('PUT', '/api/tenant/settings', { ai: { provider: 'openai' } });
    expect((await admin.req('GET', '/api/external')).status).toBe(200);
    expect((await admin.req('GET', '/api/github/connections')).status).toBe(200);
    /* No deadlines without the SLA. */
    expect((await admin.req('GET', '/api/risk/sla')).body.policy).toEqual({ kev: null, critical: null, high: null, medium: null, low: null });

    /* One user per company role (the admin already holds theirs). */
    const add = (username: string, role: string) => admin.req('POST', '/api/users', { username, password: PW, role });
    const lim = await add('freead2', 'admin');
    expect(lim.status).toBe(403);
    expect(lim.body).toMatchObject({ code: 'PLAN_LIMIT', limit: 'usersPerRole', role: 'admin' });
    expect((await add('freeop', 'operator')).status).toBe(201);
    const mem = await add('freemem', 'member');
    expect(mem.status).toBe(201);
    expect((await add('freemem2', 'member')).status).toBe(403);
    expect((await admin.req('PATCH', `/api/users/${mem.body.user.id}`, { role: 'operator' })).body.code).toBe('PLAN_LIMIT');
    expect((await admin.req('PATCH', `/api/users/${mem.body.user.id}`, { role: 'member', displayName: 'Mem' })).status).toBe(200);

    /* One channel. */
    const channel = (name: string) => admin.req('POST', '/api/channels', {
      name, type: 'rocketchat', webhookUrl: hookUrl, schedule: { type: 'weekly', timeOfDay: '09:00', weekdays: [1] },
    });
    expect((await channel('first')).status).toBe(201);
    expect((await channel('second')).body.code).toBe('PLAN_LIMIT');

    /* 25 active assets, also through a CSV (checked in the preview too). */
    const csv = 'name;type\n' + Array.from({ length: 24 }, (_, i) => `FA${i};server`).join('\n') + '\n';
    expect((await admin.req('POST', '/api/assets/import?mode=merge', undefined, { raw: csv })).status).toBe(200);
    const one = await admin.req('POST', '/api/assets', { name: 'FA-LAST' });
    expect(one.status).toBe(201);
    const over = await admin.req('POST', '/api/assets', { name: 'FA-OVER' });
    expect(over.body).toMatchObject({ code: 'PLAN_LIMIT', limit: 'assets', max: 25 });
    expect((await admin.req('POST', '/api/assets/import?dryRun=true&mode=merge', undefined, { raw: 'name;type\nFA-NEW;server\n' })).body.code).toBe('PLAN_LIMIT');
    /* Retiring one frees its place; bringing it back needs one. */
    expect((await admin.req('POST', `/api/assets/${one.body.item.id}/retire`, { reason: 'gone' })).status).toBe(200);
    expect((await admin.req('POST', '/api/assets', { name: 'FA-OVER' })).status).toBe(201);
    expect((await admin.req('POST', `/api/assets/${one.body.item.id}/reactivate`)).body.code).toBe('PLAN_LIMIT');

    /* Moved to full: everything opens, the stored SLA comes back. */
    expect((await root.req('PATCH', `/api/admin/tenants/${tid}`, { plan: 'full' })).body.tenant.plan).toBe('full');
    expect((await admin.req('GET', '/api/auth/me')).body.activeTenant.features).toContain('agents');
    expect((await admin.req('GET', '/api/risk/sla')).body.policy.kev).toBe(7);
    expect((await admin.req('POST', '/api/inventory/tokens', { name: 'Servers' })).status).toBe(201);
    expect((await add('freead2', 'admin')).status).toBe(201);
    expect((await channel('second')).status).toBe(201);
    expect((await admin.req('POST', `/api/assets/${one.body.item.id}/reactivate`)).status).toBe(200);
  });

  it('refuses agent reports once the company is back on free', async () => {
    const tid = (await root.req('GET', '/api/admin/tenants')).body.tenants.find((t: any) => t.name === 'Freeco').id;
    const tok = (await admin.req('POST', '/api/inventory/tokens', { name: 'Late' })).body.token;
    expect((await root.req('PATCH', `/api/admin/tenants/${tid}`, { plan: 'free' })).status).toBe(200);
    const r = await fetch(`${base}/api/inventory/report`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'text/plain' }, body: 'host\tx',
    });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe('PLAN_REQUIRED');
    /* Over the caps after moving down: editing and removing still work. */
    const assets = (await admin.req('GET', '/api/assets')).body.assets;
    const a = assets.find((x: any) => x.name === 'FA0');
    expect((await admin.req('PUT', `/api/assets/${a.id}`, { name: 'FA0', criticality: 'high' })).status).toBe(200);
    expect((await admin.req('DELETE', `/api/assets/${a.id}`)).status).toBe(200);
    expect((await admin.req('POST', '/api/assets', { name: 'FA-MORE' })).body.code).toBe('PLAN_LIMIT');
  });
});

describe('self-service accounts', () => {
  const env = {
    CYBERPULSE_MAIL_HOST: 'localhost', CYBERPULSE_MAIL_USER: 'sender@example.com', CYBERPULSE_MAIL_PASSWORD: 'app-password',
    CYBERPULSE_MAIL_FROM: 'contacto@example.com', CYBERPULSE_PUBLIC_URL: 'https://cp.example.com/', CYBERPULSE_SIGNUP: 'open',
  };
  const sent: any[] = [];
  const linkIn = (m: any, param: string) => {
    const match = String(m.text).match(new RegExp(`https://cp\\.example\\.com/\\?${param}=([A-Za-z0-9_%-]+)`));
    return match ? decodeURIComponent(match[1]) : null;
  };
  const lastTo = (to: string) => [...sent].reverse().find((m) => m.to === to);

  beforeAll(async () => {
    const { setMailTransportFactory } = await import('../services/mail/send');
    setMailTransportFactory(() => ({ sendMail: async (m: any) => { sent.push(m); return {} as any; }, close: () => {} }) as any);
  });
  afterAll(async () => {
    (await import('../services/mail/send')).setMailTransportFactory(null);
    for (const k of Object.keys(env)) delete process.env[k];
  });

  it('is closed until mail and sign-up are configured', async () => {
    const anon = new Client();
    expect((await anon.req('GET', '/api/auth/options')).body).toEqual({ signup: false, recovery: false, sso: false });
    const r = await anon.req('POST', '/api/auth/signup', { company: 'Nope', email: 'nope@example.com', password: PW });
    expect(r.status).toBe(403);
    Object.assign(process.env, env);
    expect((await anon.req('GET', '/api/auth/options')).body).toEqual({ signup: true, recovery: true, sso: false });
  });

  it('signs up a free company, confirms the email by link and logs in', async () => {
    const anon = new Client();
    const r = await anon.req('POST', '/api/auth/signup', { company: 'Selfco', name: 'Ana', email: 'Ana@Selfco.example', password: PW, language: 'en' });
    expect(r.status).toBe(202);
    const mail = lastTo('ana@selfco.example');
    expect(mail.subject).toBe('Confirm your email for CyberPulse');
    expect(mail.from).toEqual({ name: 'CyberPulse', address: 'contacto@example.com' });
    const token = linkIn(mail, 'verify');
    expect(token).toBeTruthy();

    /* Not confirmed yet: no login. */
    const early = await new Client().req('POST', '/api/auth/login', { username: 'ana@selfco.example', password: PW });
    expect(early.status).toBe(403);
    expect(early.body.code).toBe('EMAIL_UNVERIFIED');

    /* Bots fill the hidden field: nothing is created. */
    expect((await anon.req('POST', '/api/auth/signup', { company: 'Botco', email: 'bot@botco.example', password: PW, website: 'x' })).status).toBe(202);
    expect(lastTo('bot@botco.example')).toBeUndefined();

    /* Resend replaces the first link. */
    expect((await anon.req('POST', '/api/auth/resend-verification', { email: 'ana@selfco.example' })).status).toBe(202);
    const token2 = linkIn(lastTo('ana@selfco.example'), 'verify');
    expect(token2).not.toBe(token);
    expect((await anon.req('POST', '/api/auth/verify', { token })).body.code).toBe('BAD_LINK');

    const v = await anon.req('POST', '/api/auth/verify', { token: token2 });
    expect(v.body).toEqual({ ok: true, kind: 'signup' });
    const me = (await anon.req('GET', '/api/auth/me')).body;
    expect(me.user).toMatchObject({ username: 'ana@selfco.example', role: 'admin', email: 'ana@selfco.example', displayName: 'Ana' });
    expect(me.activeTenant).toMatchObject({ name: 'Selfco', plan: 'free', language: 'en' });
    /* Used once. */
    expect((await new Client().req('POST', '/api/auth/verify', { token: token2 })).status).toBe(400);

    /* Signing up again with the same address: same answer, a reminder mail. */
    const again = await new Client().req('POST', '/api/auth/signup', { company: 'Selfco 2', email: 'ana@selfco.example', password: PW });
    expect(again.status).toBe(202);
    expect(lastTo('ana@selfco.example').subject).toBe('You already have a CyberPulse account');
    expect((await new Client().req('POST', '/api/auth/signup', { company: 'selfco', email: 'other@selfco.example', password: PW })).status).toBe(409);
  });

  it('resets a forgotten password by email link, once, and ends the sessions', async () => {
    const ana = await new Client().login('ana@selfco.example', PW);
    const anon = new Client();
    const before = sent.length;
    expect((await anon.req('POST', '/api/auth/forgot', { email: 'nobody@selfco.example' })).status).toBe(202);
    expect(sent.length).toBe(before);
    expect((await anon.req('POST', '/api/auth/forgot', { email: 'ANA@selfco.example' })).status).toBe(202);
    const mail = lastTo('ana@selfco.example');
    expect(mail.subject).toBe('Reset your CyberPulse password');
    const token = linkIn(mail, 'reset');
    expect((await anon.req('POST', '/api/auth/reset', { token, password: 'short' })).status).toBe(400);
    expect((await anon.req('POST', '/api/auth/reset', { token, password: 'another-long-password' })).status).toBe(200);
    expect((await anon.req('POST', '/api/auth/reset', { token, password: 'yet-another-password' })).body.code).toBe('BAD_LINK');
    expect((await ana.req('GET', '/api/auth/me')).status).toBe(401);
    await new Client().login('ana@selfco.example', 'another-long-password');
    /* A verify link is not a reset link. */
    expect((await anon.req('POST', '/api/auth/reset', { token: 'x'.repeat(43), password: PW })).status).toBe(400);
  });

  it('lets an existing user add a recovery email, confirmed by link', async () => {
    const root = await new Client().login('root', PW);
    expect((await root.req('POST', '/api/auth/email', { email: 'root@hd.example', currentPassword: 'wrong' })).status).toBe(400);
    expect((await root.req('POST', '/api/auth/email', { email: 'ana@selfco.example', currentPassword: PW })).status).toBe(409);
    expect((await root.req('POST', '/api/auth/email', { email: 'root@hd.example', currentPassword: PW })).status).toBe(202);
    expect((await root.req('GET', '/api/auth/me')).body.user.email).toBeNull();
    /* Unconfirmed: logging in is unaffected and recovery does not use it yet. */
    await new Client().login('root', PW);
    const token = linkIn(lastTo('root@hd.example'), 'verify');
    expect((await new Client().req('POST', '/api/auth/verify', { token })).body).toEqual({ ok: true, kind: 'email' });
    expect((await root.req('GET', '/api/auth/me')).body.user.email).toBe('root@hd.example');
    /* Now it also works as login name and for recovery. */
    await new Client().login('root@hd.example', PW);
    await new Client().req('POST', '/api/auth/forgot', { email: 'root@hd.example' });
    /* No company of its own: Spanish. */
    expect(lastTo('root@hd.example').subject).toBe('Restablecer tu contraseña de CyberPulse');
  });

  it('removes sign-ups never confirmed after 7 days, with their company', async () => {
    const { getSqlite } = await import('../db/client');
    const { purgeStaleAccounts } = await import('../useCases/accounts');
    expect((await new Client().req('POST', '/api/auth/signup', { company: 'Ghostco', email: 'ghost@ghost.example', password: PW })).status).toBe(202);
    const db = getSqlite();
    expect(purgeStaleAccounts().accounts).toBe(0);
    db.prepare(`UPDATE users SET created_at = datetime('now', '-8 days') WHERE username = 'ghost@ghost.example'`).run();
    expect(purgeStaleAccounts().accounts).toBe(1);
    expect(db.prepare(`SELECT COUNT(*) n FROM tenants WHERE name = 'Ghostco'`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT COUNT(*) n FROM users WHERE username = 'ana@selfco.example'`).get()).toEqual({ n: 1 });
    /* The name is free again. */
    expect((await new Client().req('POST', '/api/auth/signup', { company: 'Ghostco', email: 'ghost2@ghost.example', password: PW })).status).toBe(202);
  });
});
