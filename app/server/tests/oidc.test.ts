import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'net';

/* "Sign in with Hacker-Do" end to end over HTTP, against a fake OpenID
   provider that signs real ID tokens. */

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-oidc-'));
process.env.CYBERPULSE_DATA_DIR = dataDir;
process.env.CYBERPULSE_SECRET = 'b'.repeat(64);
process.env.CYBERPULSE_RATE_LOGIN = '1000';
process.env.CYBERPULSE_RATE_READ = '5000';
const ISS = 'https://auth.example.test';
process.env.OIDC_ISSUER = ISS;
process.env.OIDC_CLIENT_ID = 'cyberpulse';
process.env.OIDC_CLIENT_SECRET = 'client-secret-xyz';
process.env.OIDC_REDIRECT_URI = 'https://cp.example.test/api/auth/oidc/callback';
process.env.OIDC_USERS = 'gaston=root, Ghost=nobody, off=offuser';
process.env.OIDC_GROUP = 'admins';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };

/* What the fake provider answers for the next login. */
const P = {
  user: 'gaston', groups: ['admins'], sub: 'sub-123', userinfoSub: null as string | null,
  aud: 'cyberpulse' as string | string[], iss: ISS, nonce: null as string | null, exp: 300, signWith: privateKey,
  tokenCalls: [] as { auth: string | null; body: URLSearchParams }[],
};
let lastNonce = '';
let lastChallenge = '';

function sign(claims: Record<string, unknown>, key = P.signWith) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.sign('sha256', Buffer.from(`${h}.${b}`), key).toString('base64url');
  return `${h}.${b}.${s}`;
}

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (url.pathname === '/.well-known/openid-configuration') {
    return json({ issuer: ISS, authorization_endpoint: `${ISS}/api/oidc/authorization`, token_endpoint: `${ISS}/api/oidc/token`,
      userinfo_endpoint: `${ISS}/api/oidc/userinfo`, jwks_uri: `${ISS}/jwks.json` });
  }
  if (url.pathname === '/jwks.json') return json({ keys: [jwk] });
  if (url.pathname === '/api/oidc/token') {
    const body = new URLSearchParams(String(init?.body));
    P.tokenCalls.push({ auth: new Headers(init?.headers).get('authorization'), body });
    if (body.get('code') !== 'good-code') return json({ error: 'invalid_grant' }, 400);
    const verifier = body.get('code_verifier') || '';
    if (crypto.createHash('sha256').update(verifier).digest('base64url') !== lastChallenge) return json({ error: 'invalid_grant' }, 400);
    const now = Math.floor(Date.now() / 1000);
    return json({ access_token: 'at-1', token_type: 'Bearer',
      id_token: sign({ iss: P.iss, aud: P.aud, sub: P.sub, exp: now + P.exp, iat: now, nonce: P.nonce ?? lastNonce }) });
  }
  if (url.pathname === '/api/oidc/userinfo') {
    if (new Headers(init?.headers).get('authorization') !== 'Bearer at-1') return json({}, 401);
    return json({ sub: P.userinfoSub ?? P.sub, preferred_username: P.user, groups: P.groups });
  }
  return json({}, 404);
}) as typeof fetch;

let base = '';
let server: http.Server;

beforeAll(async () => {
  const { app } = await import('../index');
  const { getSqlite } = await import('../db/client');
  const { createUser } = await import('../services/auth/userService');
  const { setOidcFetch } = await import('../services/auth/oidc');
  getSqlite();
  setOidcFetch(fakeFetch);
  await createUser({ username: 'root', password: 'a-long-enough-password', role: 'superadmin', tenantId: null });
  const off = await createUser({ username: 'offuser', password: 'a-long-enough-password', role: 'superadmin', tenantId: null });
  const { userRepository } = await import('../repositories/userRepository');
  const { getDb } = await import('../db/client');
  const { users } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  getDb().update(users).set({ active: false }).where(eq(users.id, off.id)).run();
  expect(userRepository.findByUsername('offuser')?.active).toBe(false);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const cookieOf = (r: Response, name: string) => {
  for (const c of r.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c;
  return null;
};

/* Starts a login; returns the state cookie and the provider URL. */
async function start() {
  const r = await fetch(`${base}/api/auth/oidc/start`, { redirect: 'manual' });
  expect(r.status).toBe(303);
  const loc = new URL(r.headers.get('location')!);
  lastNonce = loc.searchParams.get('nonce')!;
  lastChallenge = loc.searchParams.get('code_challenge')!;
  const c = cookieOf(r, 'cp_oidc')!;
  return { loc, cookie: c.split(';')[0], raw: c };
}

async function callback(cookie: string | null, q: Record<string, string>) {
  const r = await fetch(`${base}/api/auth/oidc/callback?${new URLSearchParams(q)}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  expect(r.status).toBe(303);
  const session = cookieOf(r, 'cp_session');
  return { to: r.headers.get('location'), session: session ? session.split(';')[0] : null };
}

async function fullLogin(code = 'good-code') {
  const s = await start();
  return callback(s.cookie, { code, state: s.loc.searchParams.get('state')! });
}

describe('Sign in with Hacker-Do (OIDC)', () => {
  it('is offered on the login screen', async () => {
    const o = await (await fetch(`${base}/api/auth/options`)).json();
    expect(o.sso).toBe(true);
  });

  it('sends the browser to the provider with PKCE, state and nonce', async () => {
    const s = await start();
    expect(s.loc.origin + s.loc.pathname).toBe(`${ISS}/api/oidc/authorization`);
    const q = s.loc.searchParams;
    expect(q.get('client_id')).toBe('cyberpulse');
    expect(q.get('redirect_uri')).toBe(process.env.OIDC_REDIRECT_URI);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('scope')).toBe('openid profile groups');
    expect(q.get('state')!.length).toBeGreaterThan(30);
    expect(s.raw).toMatch(/HttpOnly/i);
    expect(s.raw).toMatch(/SameSite=Lax/i);
    expect(s.raw).toMatch(/Path=\/api\/auth\/oidc/);
  });

  it('signs a linked admin in as the mapped CyberPulse user', async () => {
    const r = await fullLogin();
    expect(r.to).toBe('/');
    expect(r.session).toBeTruthy();
    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: r.session! } })).json();
    expect(me.user.username).toBe('root');
    const call = P.tokenCalls.at(-1)!;
    expect(call.auth).toBe(`Basic ${Buffer.from('cyberpulse:client-secret-xyz').toString('base64')}`);
    expect(call.body.get('grant_type')).toBe('authorization_code');
  });

  it('refuses a replayed state, a missing or different cookie, and a provider error', async () => {
    const s = await start();
    const state = s.loc.searchParams.get('state')!;
    expect((await callback(null, { code: 'good-code', state })).to).toBe('/?sso=expired');
    // that attempt consumed the state: the right cookie no longer helps
    expect((await callback(s.cookie, { code: 'good-code', state })).to).toBe('/?sso=expired');
    const s2 = await start();
    const s3 = await start();
    expect((await callback(s3.cookie, { code: 'good-code', state: s2.loc.searchParams.get('state')! })).to).toBe('/?sso=expired');
    const s4 = await start();
    const r = await callback(s4.cookie, { error: 'access_denied', state: s4.loc.searchParams.get('state')! });
    expect(r).toEqual({ to: '/?sso=denied', session: null });
    expect((await callback(null, { code: 'x', state: 'made-up' })).session).toBeNull();
  });

  it('refuses users who are not linked, not in the group, or disabled', async () => {
    P.user = 'melisa';
    expect(await fullLogin()).toEqual({ to: '/?sso=not_linked', session: null });
    P.user = 'gaston'; P.groups = ['tareas'];
    expect(await fullLogin()).toEqual({ to: '/?sso=not_linked', session: null });
    P.groups = ['admins'];
    P.user = 'ghost';   // linked, but the CyberPulse user does not exist
    expect(await fullLogin()).toEqual({ to: '/?sso=not_linked', session: null });
    P.user = 'off';     // linked to a disabled user
    expect(await fullLogin()).toEqual({ to: '/?sso=not_linked', session: null });
    P.user = 'gaston';
    expect((await fullLogin()).session).toBeTruthy();
  });

  it('rejects ID tokens that are forged, for someone else, stale or replayed', async () => {
    const cases: [keyof typeof P, unknown][] = [
      ['signWith', other.privateKey], ['aud', 'other-app'], ['iss', 'https://evil.test'], ['exp', -3600], ['nonce', 'not-the-nonce'],
      ['userinfoSub', 'someone-else'],
    ];
    for (const [k, v] of cases) {
      const keep = P[k];
      (P as Record<string, unknown>)[k] = v;
      const r = await fullLogin();
      (P as Record<string, unknown>)[k] = keep;
      expect(r, String(k)).toEqual({ to: '/?sso=error', session: null });
    }
    expect((await fullLogin('bad-code')).session).toBeNull();
    expect((await fullLogin()).session).toBeTruthy();
  });

  it('leaves the local sign-in as it was', async () => {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cyberpulse' },
      body: JSON.stringify({ username: 'root', password: 'a-long-enough-password' }),
    });
    expect(r.status).toBe(200);
  });
});

describe('oidcConfig', () => {
  it('stays off unless everything is set, over https', async () => {
    const { oidcConfig } = await import('../services/auth/oidc');
    const ok = { OIDC_ISSUER: 'https://a.test/', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_REDIRECT_URI: 'https://b.test/cb', OIDC_USERS: 'x=y' };
    expect(oidcConfig(ok)?.issuer).toBe('https://a.test');
    expect(oidcConfig({ ...ok, OIDC_ISSUER: 'http://a.test' })).toBeNull();
    expect(oidcConfig({ ...ok, OIDC_USERS: '' })).toBeNull();
    expect(oidcConfig({ ...ok, OIDC_CLIENT_SECRET: '' })).toBeNull();
    expect(oidcConfig({})).toBeNull();
  });
});
