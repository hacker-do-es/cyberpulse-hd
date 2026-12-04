import type express from 'express';
import { createPrivateKey } from 'crypto';
import type { GithubConnectionRow } from '../db/schema';
import { encryptSecret } from '../lib/crypto';
import { badRequest, conflict, HttpError, idParam, notFound, optStr, str, tenantOf } from '../lib/http';
import { githubRepository, type GithubConnectionValues } from '../repositories/githubRepository';
import { GithubClient, GithubError, type GithubAuth } from '../services/github/client';
import { audit } from '../services/logs/logStore';
import { authOf, ignoreRepository, isSyncing, listRepositories, syncGithubConnection } from '../useCases/syncGithub';

const MAX_CONNECTIONS = 10;
/* Classic (ghp_) and fine-grained (github_pat_) tokens. */
const TOKEN_RE = /^(ghp_[A-Za-z0-9]{30,60}|github_pat_[A-Za-z0-9_]{50,120})$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function item(c: GithubConnectionRow) {
  /* The secret never leaves the server. */
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    owner: c.owner,
    appId: c.appId,
    installationId: c.installationId,
    includeForks: c.includeForks,
    includeArchived: c.includeArchived,
    dependabot: c.dependabot,
    status: c.status,
    lastSyncAt: c.lastSyncAt,
    lastError: c.lastError,
    repoCount: c.repoCount,
    syncing: isSyncing(c.id),
    createdAt: c.createdAt,
  };
}

function bool(v: unknown, dflt: boolean): boolean {
  return v === undefined || v === null ? dflt : v === true || v === 'true' || v === 1;
}

/* Fields of a create/update body. `existing` = update: an empty secret
   keeps the stored one. */
function parseBody(body: any, existing?: GithubConnectionRow): { values: Partial<GithubConnectionValues>; auth: GithubAuth | null } {
  const name = str(body?.name, 80);
  if (!name) throw badRequest('Name is required (max 80 characters)');
  const kind = (existing?.kind ?? body?.kind) as 'pat' | 'app';
  if (kind !== 'pat' && kind !== 'app') throw badRequest('kind must be "pat" or "app"');
  const owner = optStr(body?.owner, 39);
  if (owner && !OWNER_RE.test(owner)) throw badRequest('Owner must be a GitHub user or organization name');
  /* A fine-grained token can also read every public repository on GitHub,
     so "all repositories the token sees" would pull in public repositories
     of the user's other organizations. Tokens must name their owner. */
  if (kind === 'pat' && !owner) throw badRequest('Owner is required for access tokens (the organization or user whose repositories to read)');
  const values: Partial<GithubConnectionValues> = {
    name,
    kind,
    owner,
    includeForks: bool(body?.includeForks, false),
    includeArchived: bool(body?.includeArchived, false),
    dependabot: bool(body?.dependabot, true),
  };
  let auth: GithubAuth | null = null;
  if (kind === 'pat') {
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (token) {
      if (!TOKEN_RE.test(token)) throw badRequest('That does not look like a GitHub token (github_pat_… or ghp_…)');
      values.secret = encryptSecret(token);
      auth = { kind: 'pat', token };
    } else if (!existing) {
      throw badRequest('The token is required');
    }
  } else {
    const appId = String(body?.appId ?? existing?.appId ?? '').trim();
    const installationId = String(body?.installationId ?? existing?.installationId ?? '').trim();
    if (!/^\d{1,12}$/.test(appId)) throw badRequest('App ID must be a number');
    if (!/^\d{1,15}$/.test(installationId)) throw badRequest('Installation ID must be a number');
    values.appId = appId;
    values.installationId = installationId;
    const key = typeof body?.privateKey === 'string' ? body.privateKey.trim() : '';
    if (key) {
      try {
        if (createPrivateKey(key).asymmetricKeyType !== 'rsa') throw new Error('not RSA');
      } catch {
        throw badRequest('The private key must be the app\'s PEM file (-----BEGIN RSA PRIVATE KEY-----)');
      }
      values.secret = encryptSecret(key);
      auth = { kind: 'app', appId, privateKey: key, installationId };
    } else if (!existing) {
      throw badRequest('The private key is required');
    } else if (body?.appId !== undefined || body?.installationId !== undefined) {
      auth = { ...(authOf(existing) as Extract<GithubAuth, { kind: 'app' }>), appId, installationId };
    }
  }
  return { values, auth };
}

/* Proves the credentials work before saving them: lists the repositories. */
async function check(auth: GithubAuth, values: Partial<GithubConnectionValues>): Promise<number> {
  try {
    const repos = await listRepositories(new GithubClient(auth), {
      kind: values.kind!, owner: values.owner ?? null, includeForks: values.includeForks ?? false, includeArchived: values.includeArchived ?? false,
    });
    return repos.length;
  } catch (err) {
    if (err instanceof GithubError) {
      const hint = err.status === 401 ? ' (invalid or expired credentials)' : err.status === 404 ? ' (installation, user or organization not found)' : '';
      throw badRequest(`GitHub rejected the connection: ${err.message}${hint}`);
    }
    throw new HttpError(502, `Could not reach GitHub: ${(err as Error).message}`.slice(0, 200));
  }
}

function startSync(req: express.Request, c: GithubConnectionRow, trigger: string): void {
  setImmediate(() => {
    syncGithubConnection(c.id).then((s) => {
      if (!s) return;
      audit({
        action: 'github.sync',
        detail: `${trigger} connection=${c.name} status=${s.status} repos=${s.repos} failed=${s.failed} tech=${s.technologies} alerts=${s.alerts}`,
        tenantId: c.tenantId,
        userId: req.auth?.user.id ?? null,
        username: req.auth?.user.username ?? null,
      });
    }).catch((err) => console.error('[GITHUB] sync failed:', err));
  });
}

export const githubController = {
  list(req: express.Request, res: express.Response) {
    res.json({ connections: githubRepository.list(tenantOf(req)).map(item) });
  },

  async create(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    if (githubRepository.count(tid) >= MAX_CONNECTIONS) throw conflict(`At most ${MAX_CONNECTIONS} GitHub connections per company`);
    const { values, auth } = parseBody(req.body);
    const repos = await check(auth!, values);
    const row = githubRepository.create({ ...(values as GithubConnectionValues), tenantId: tid, createdBy: req.auth?.user.id ?? null });
    audit({ action: 'github.connection.create', detail: `${row.name} (${row.kind}${row.owner ? ` ${row.owner}` : ''}) repos=${repos}`, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    startSync(req, row, 'first');
    res.status(201).json({ item: { ...item(row), syncing: true }, repositories: repos });
  },

  async update(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const existing = githubRepository.get(idParam(req), tid);
    if (!existing) throw notFound('Connection not found');
    const { values, auth } = parseBody(req.body, existing);
    const repos = await check(auth ?? authOf(existing), { ...existing, ...values });
    const row = githubRepository.update(existing.id, tid, values)!;
    audit({ action: 'github.connection.update', detail: `${row.name}${auth ? ' (new credentials)' : ''} repos=${repos}`, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    /* Re-read with the new settings (and drop repositories now out of scope). */
    if (!isSyncing(row.id)) startSync(req, row, 'update');
    res.json({ item: { ...item(row), syncing: true }, repositories: repos });
  },

  remove(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const existing = githubRepository.get(idParam(req), tid);
    if (!existing || !githubRepository.remove(existing.id, tid)) throw notFound('Connection not found');
    audit({ action: 'github.connection.delete', detail: existing.name, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    res.json({ success: true });
  },

  sync(req: express.Request, res: express.Response) {
    const c = githubRepository.get(idParam(req), tenantOf(req));
    if (!c) throw notFound('Connection not found');
    if (isSyncing(c.id)) throw conflict('A sync of this connection is already running');
    startSync(req, c, 'manual');
    res.status(202).json({ started: true });
  },

  repositories(req: express.Request, res: express.Response) {
    res.json({
      repositories: githubRepository.repositories(tenantOf(req)).map(({ asset, dependencies, alerts }) => ({
        assetId: asset.id,
        name: asset.name,
        fullName: asset.model,
        url: asset.model ? `https://github.com/${asset.model}` : null,
        language: asset.osName,
        defaultBranch: asset.osVersion,
        criticality: asset.criticality,
        lastSyncAt: asset.lastReportAt,
        dependencies,
        alerts,
      })),
    });
  },

  /* Delete a repository from the inventory and skip it from now on. */
  ignore(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const asset = githubRepository.repositoryAsset(tid, Number(req.params.assetId));
    if (!asset) throw notFound('Repository not found');
    const fullName = ignoreRepository(tid, asset, req.auth?.user.id ?? null);
    audit({ action: 'github.repository.ignore', detail: fullName, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    res.json({ success: true, fullName });
  },

  ignored(req: express.Request, res: express.Response) {
    res.json({ ignored: githubRepository.ignored(tenantOf(req)).map((r) => ({ id: r.id, fullName: r.fullName, createdAt: r.createdAt })) });
  },

  /* It comes back on the next sync. */
  restore(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const name = githubRepository.unignore(idParam(req), tid);
    if (!name) throw notFound('Repository not found');
    audit({ action: 'github.repository.restore', detail: name, tenantId: tid, userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null });
    res.json({ success: true });
  },

  alerts(req: express.Request, res: express.Response) {
    const n = Number(req.params.assetId);
    if (!Number.isInteger(n) || n <= 0) throw notFound('Repository not found');
    res.json({ alerts: githubRepository.alerts(tenantOf(req), n) });
  },
};
