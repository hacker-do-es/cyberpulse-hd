/* Minimal read-only GitHub REST client (api.github.com only).

   Two ways to authenticate, chosen per connection:
     pat  a fine-grained personal access token (Contents: Read, Metadata:
          Read, and Dependabot alerts: Read for alerts);
     app  a GitHub App installation: a short JWT signed with the app's
          private key is exchanged for an installation token (1 hour),
          cached until a few minutes before it expires. */

import { createSign } from 'crypto';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let doFetch: Fetch = (url, init) => fetch(url, init);

/* Tests replace the network. */
export function setGithubTransport(f: Fetch | null): void {
  doFetch = f ?? ((url, init) => fetch(url, init));
}

export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

export type GithubAuth =
  | { kind: 'pat'; token: string }
  | { kind: 'app'; appId: string; privateKey: string; installationId: string };

export class GithubError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString('base64url');
}

/* App JWT (RS256): valid 9 minutes, issued 60 s in the past for clock skew. */
export function appJwt(appId: string, privateKey: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(signer.sign(privateKey))}`;
}

async function errorOf(res: Response): Promise<GithubError> {
  let msg = '';
  try {
    msg = String(((await res.json()) as any)?.message ?? '');
  } catch {
    /* not JSON */
  }
  if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') msg = 'GitHub API rate limit reached';
  return new GithubError(res.status, `GitHub ${res.status}${msg ? `: ${msg}` : ''}`.slice(0, 300));
}

export class GithubClient {
  private installationToken: { token: string; expiresAt: number } | null = null;

  constructor(private readonly auth: GithubAuth) {}

  private async bearer(): Promise<string> {
    if (this.auth.kind === 'pat') return this.auth.token;
    const cached = this.installationToken;
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const res = await doFetch(`${GITHUB_API}/app/installations/${encodeURIComponent(this.auth.installationId)}/access_tokens`, {
      method: 'POST',
      headers: this.headers(appJwt(this.auth.appId, this.auth.privateKey)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw await errorOf(res);
    const json: any = await res.json();
    const expiresAt = Date.parse(String(json?.expires_at ?? '')) || Date.now() + 50 * 60_000;
    this.installationToken = { token: String(json?.token ?? ''), expiresAt };
    return this.installationToken.token;
  }

  private headers(token: string, accept = 'application/vnd.github+json'): Record<string, string> {
    return {
      Accept: accept,
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'CyberPulse/1.0',
    };
  }

  /* One GET; `path` is relative to the API root. */
  async get(path: string, accept?: string): Promise<Response> {
    const url = path.startsWith('https://') ? path : `${GITHUB_API}${path}`;
    if (!url.startsWith(`${GITHUB_API}/`)) throw new GithubError(400, 'Refusing to call a host other than api.github.com');
    const res = await doFetch(url, { headers: this.headers(await this.bearer(), accept), signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw await errorOf(res);
    return res;
  }

  async json<T = any>(path: string): Promise<T> {
    return (await this.get(path)).json() as Promise<T>;
  }

  /* Raw file content of a blob (by its sha), as text. */
  async blobText(fullName: string, sha: string): Promise<string> {
    return (await this.get(`/repos/${fullName}/git/blobs/${sha}`, 'application/vnd.github.raw+json')).text();
  }

  /* Every page of a list endpoint (Link: rel="next"), bounded. `key` picks
     the array out of wrapped responses ({ repositories: [...] }). */
  async paginate<T = any>(path: string, key?: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    for (let page = 0; next && page < MAX_PAGES; page++) {
      const res = await this.get(next);
      const json: any = await res.json();
      const items = key ? json?.[key] : json;
      if (Array.isArray(items)) out.push(...items);
      const link = res.headers.get('link') ?? '';
      next = link.match(/<([^>]+)>;\s*rel="next"/)?.[1] ?? null;
    }
    return out;
  }
}
