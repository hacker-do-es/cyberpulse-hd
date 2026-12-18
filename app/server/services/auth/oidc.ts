/* "Sign in with Hacker-Do": OpenID Connect against the Hacker-Do SSO (Authelia).

   Authorization code flow with PKCE (S256), state and nonce. The ID token is
   verified here (signature from the provider's JWKS, issuer, audience, expiry,
   nonce); the user's name and groups come from the userinfo endpoint, whose
   `sub` must match the ID token's.

   It never creates accounts: OIDC_USERS maps SSO usernames to existing
   CyberPulse usernames ("gaston=gaston,ana=ana.lopez"). Anyone else is refused,
   even if the SSO let them through. OIDC_GROUP (optional) also requires that
   group in the SSO's answer. The local sign-in is unchanged. */
import crypto from 'node:crypto';

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  users: Map<string, string>;
  group: string | null;
}

export function oidcConfig(env: NodeJS.ProcessEnv = process.env): OidcConfig | null {
  const issuer = (env.OIDC_ISSUER || '').trim().replace(/\/+$/, '');
  const clientId = (env.OIDC_CLIENT_ID || '').trim();
  const clientSecret = (env.OIDC_CLIENT_SECRET || '').trim();
  const redirectUri = (env.OIDC_REDIRECT_URI || '').trim();
  const users = new Map<string, string>();
  for (const pair of (env.OIDC_USERS || '').split(',')) {
    const [sso, local] = pair.split('=').map((s) => s.trim());
    if (sso && local) users.set(sso.toLowerCase(), local);
  }
  if (!issuer.startsWith('https://') || !clientId || !clientSecret || !redirectUri.startsWith('https://') || !users.size) return null;
  return { issuer, clientId, clientSecret, redirectUri, users, group: (env.OIDC_GROUP || '').trim() || null };
}

const b64u = (b: Buffer) => b.toString('base64url');
const random = () => b64u(crypto.randomBytes(32));

/* ---------------- provider metadata (cached) ---------------- */

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  jwks_uri: string;
}

type Fetch = typeof fetch;
let fetchImpl: Fetch = (input, init) => fetch(input, init);
/* Tests swap the network. */
export function setOidcFetch(f: Fetch | null): void {
  fetchImpl = f ?? ((input, init) => fetch(input, init));
  discoveryCache = null;
  jwksCache = null;
}

let discoveryCache: { at: number; issuer: string; d: Discovery } | null = null;
let jwksCache: { at: number; uri: string; keys: crypto.JsonWebKey[] } | null = null;
const CACHE_MS = 60 * 60 * 1000;

async function getJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const r = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${new URL(url).pathname}: HTTP ${r.status}`);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${new URL(url).pathname}: not JSON`);
  }
}

async function discovery(cfg: OidcConfig): Promise<Discovery> {
  if (discoveryCache && discoveryCache.issuer === cfg.issuer && Date.now() - discoveryCache.at < CACHE_MS) return discoveryCache.d;
  const d = await getJson(`${cfg.issuer}/.well-known/openid-configuration`) as unknown as Discovery;
  if (d.issuer !== cfg.issuer) throw new Error('issuer mismatch in discovery');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri'] as const) {
    if (typeof d[k] !== 'string' || !d[k].startsWith('https://')) throw new Error(`discovery: bad ${k}`);
  }
  discoveryCache = { at: Date.now(), issuer: cfg.issuer, d };
  return d;
}

async function jwks(uri: string, refresh = false): Promise<crypto.JsonWebKey[]> {
  if (!refresh && jwksCache && jwksCache.uri === uri && Date.now() - jwksCache.at < CACHE_MS) return jwksCache.keys;
  const j = await getJson(uri);
  const keys = Array.isArray(j.keys) ? j.keys as crypto.JsonWebKey[] : [];
  jwksCache = { at: Date.now(), uri, keys };
  return keys;
}

/* ---------------- pending logins (one process, kept in memory) ---------------- */

interface Pending { nonce: string; verifier: string; at: number }
const pending = new Map<string, Pending>();
const PENDING_MS = 10 * 60 * 1000;

function prune() {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > PENDING_MS) pending.delete(k);
  /* Never grow without bound. */
  while (pending.size > 500) pending.delete(pending.keys().next().value as string);
}

export async function startLogin(cfg: OidcConfig): Promise<{ url: string; state: string }> {
  const d = await discovery(cfg);
  prune();
  const state = random();
  const nonce = random();
  const verifier = random();
  pending.set(state, { nonce, verifier, at: Date.now() });
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.redirectUri,
    scope: 'openid profile groups', state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  return { url: u.toString(), state };
}

/* ---------------- ID token ---------------- */

const ALGS: Record<string, { hash: string; ec?: boolean }> = {
  RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
  ES256: { hash: 'sha256', ec: true }, ES384: { hash: 'sha384', ec: true }, ES512: { hash: 'sha512', ec: true },
};

export async function verifyIdToken(token: string, cfg: OidcConfig, d: Discovery, nonce: string, now = Date.now()): Promise<Record<string, unknown>> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('id_token: malformed');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as { alg?: string; kid?: string };
  const alg = ALGS[header.alg ?? ''];
  if (!alg) throw new Error(`id_token: alg ${header.alg} not allowed`);
  const pick = (keys: crypto.JsonWebKey[]) => keys.filter((k) => (!header.kid || k.kid === header.kid)
    && k.use !== 'enc' && (alg.ec ? k.kty === 'EC' : k.kty === 'RSA'));
  let candidates = pick(await jwks(d.jwks_uri));
  if (!candidates.length) candidates = pick(await jwks(d.jwks_uri, true)); // key rotation
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], 'base64url');
  const ok = candidates.some((jwk) => {
    try {
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      return crypto.verify(alg.hash, data, alg.ec ? { key, dsaEncoding: 'ieee-p1363' } : key, sig);
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error('id_token: bad signature');
  const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>;
  const sec = Math.floor(now / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (c.iss !== cfg.issuer) throw new Error('id_token: wrong issuer');
  if (!aud.includes(cfg.clientId)) throw new Error('id_token: wrong audience');
  if (aud.length > 1 && c.azp !== cfg.clientId) throw new Error('id_token: wrong azp');
  if (typeof c.exp !== 'number' || c.exp < sec - 60) throw new Error('id_token: expired');
  if (typeof c.iat === 'number' && c.iat > sec + 300) throw new Error('id_token: issued in the future');
  if (typeof c.nonce !== 'string' || c.nonce.length !== nonce.length
    || !crypto.timingSafeEqual(Buffer.from(c.nonce), Buffer.from(nonce))) throw new Error('id_token: wrong nonce');
  if (typeof c.sub !== 'string' || !c.sub) throw new Error('id_token: no subject');
  return c;
}

/* ---------------- callback ---------------- */

export type OidcFailure = 'denied' | 'expired' | 'not_linked' | 'error';

export class OidcError extends Error {
  constructor(public code: OidcFailure, message: string) { super(message); }
}

/* Returns the CyberPulse username to sign in as. */
export async function finishLogin(cfg: OidcConfig, q: { state?: unknown; code?: unknown; error?: unknown }, cookieState: string | null): Promise<{ localUser: string; ssoUser: string }> {
  const state = typeof q.state === 'string' ? q.state : '';
  const p = state ? pending.get(state) : undefined;
  if (state) pending.delete(state);   // one use, whatever happens next
  if (!p || !cookieState || cookieState !== state || Date.now() - p.at > PENDING_MS) {
    throw new OidcError('expired', 'unknown or expired state');
  }
  if (q.error) throw new OidcError('denied', `provider said ${String(q.error).slice(0, 60)}`);
  const code = typeof q.code === 'string' ? q.code : '';
  if (!code) throw new OidcError('error', 'no code');

  const d = await discovery(cfg);
  const basic = Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64');
  const tok = await getJson(d.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}`, Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri, code_verifier: p.verifier }).toString(),
  });
  if (typeof tok.id_token !== 'string' || typeof tok.access_token !== 'string') throw new OidcError('error', 'token response without tokens');
  const idc = await verifyIdToken(tok.id_token, cfg, d, p.nonce);
  const info = await getJson(d.userinfo_endpoint, { headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/json' } });
  if (info.sub !== idc.sub) throw new OidcError('error', 'userinfo subject mismatch');
  const ssoUser = String(info.preferred_username ?? '').trim().toLowerCase();
  if (!ssoUser) throw new OidcError('not_linked', 'no preferred_username');
  if (cfg.group) {
    const groups = Array.isArray(info.groups) ? info.groups.map(String) : [];
    if (!groups.includes(cfg.group)) throw new OidcError('not_linked', `${ssoUser} not in group ${cfg.group}`);
  }
  const localUser = cfg.users.get(ssoUser);
  if (!localUser) throw new OidcError('not_linked', `${ssoUser} is not linked`);
  return { localUser, ssoUser };
}

/* Tests. */
export const _oidcInternals = { pending };
