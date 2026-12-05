import type express from 'express';
import type { ExtDomainRow, ExtHostRow } from '../db/schema';
import { badRequest, conflict, HttpError, idParam, isUniqueViolation, notFound, tenantOf } from '../lib/http';
import { externalRepository } from '../repositories/externalRepository';
import { audit } from '../services/logs/logStore';
import { fromSqlUtc } from '../services/schedule';
import {
  checkDomain, dnsIssues, domainPosture, hostIssues, hostState, isChecking, MAX_DOMAINS, newToken, normalizeDomain,
  VERIFY_PREFIX, verifyDomain,
} from '../services/external/surface';
import { refreshFindings } from '../services/vuln/findings';

/* A manual check at most this often per domain (the daily one is free). */
const RECHECK_MS = 10 * 60_000;

function who(req: express.Request) {
  return { tenantId: tenantOf(req), userId: req.auth?.user.id ?? null, username: req.auth?.user.username ?? null, ip: req.ip ?? null };
}

function domainItem(d: ExtDomainRow, hosts: ExtHostRow[]) {
  const posture = domainPosture(d);
  const issues = d.verifiedAt ? dnsIssues(d.domain, posture) : [];
  return {
    id: d.id,
    domain: d.domain,
    verified: !!d.verifiedAt,
    verifiedAt: d.verifiedAt,
    /* What to publish: TXT on the domain (or on _cyberpulse.<domain>). */
    record: `${VERIFY_PREFIX}${d.token}`,
    assetId: d.assetId,
    lastCheckAt: d.lastCheckAt,
    lastError: d.lastError,
    checking: isChecking(d.id),
    dns: posture,
    issues,
    hosts: hosts.length,
    live: hosts.filter((h) => h.live).length,
  };
}

function hostItem(h: ExtHostRow, now: Date) {
  const s = hostState(h);
  const page = s?.https?.ok ? s.https : s?.http;
  return {
    id: h.id,
    domainId: h.domainId,
    host: h.host,
    live: h.live,
    ips: s?.ips ?? [],
    cname: s?.cname ?? null,
    private: !!s?.private,
    tls: s?.tls?.ok ? { validTo: s.tls.validTo ?? null, issuer: s.tls.issuer ?? null, authorized: s.tls.authorized ?? null, protocol: s.tls.protocol ?? null } : null,
    httpsStatus: s?.https?.ok ? s.https.status ?? null : null,
    httpStatus: s?.http?.ok ? s.http.status ?? null : null,
    redirectsToHttps: !!(s?.http?.ok && /^https:\/\//i.test(s.http.location ?? '')),
    server: page?.headers?.server ?? null,
    issues: s ? hostIssues(h.host, s, now) : [],
    firstSeenAt: h.firstSeenAt,
    lastCheckAt: h.lastCheckAt,
  };
}

/* Runs a check in the background, then refreshes the company's findings. */
function startCheck(d: ExtDomainRow) {
  void checkDomain(d.id)
    .then(() => refreshFindings(d.tenantId))
    .catch((err) => console.error(`[EXT] check of domain ${d.id} failed:`, err));
}

export const externalController = {
  /* GET /external: domains and every host found under them. */
  list(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const now = new Date();
    const hosts = externalRepository.hostsOfTenant(tid);
    const byDomain = new Map<number, ExtHostRow[]>();
    for (const h of hosts) byDomain.set(h.domainId, [...(byDomain.get(h.domainId) ?? []), h]);
    res.json({
      domains: externalRepository.domains(tid).map((d) => domainItem(d, byDomain.get(d.id) ?? [])),
      hosts: hosts.map((h) => hostItem(h, now)),
    });
  },

  /* POST /external/domains { domain }: added unverified, with its token. */
  add(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const domain = normalizeDomain(req.body?.domain);
    if (!domain) throw badRequest('Enter a domain name, e.g. example.com');
    if (externalRepository.count(tid) >= MAX_DOMAINS) throw badRequest(`At most ${MAX_DOMAINS} domains per company`);
    try {
      const d = externalRepository.addDomain(tid, domain, newToken());
      audit({ action: 'external.domain.add', detail: domain, ...who(req) });
      res.status(201).json({ item: domainItem(d, []) });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('That domain is already on the list');
      throw err;
    }
  },

  /* POST /external/domains/:id/verify: looks for the TXT record now; on
     success the first check starts. */
  async verify(req: express.Request, res: express.Response) {
    const d = externalRepository.domain(idParam(req), tenantOf(req));
    if (!d) throw notFound('Domain not found');
    const wasVerified = !!d.verifiedAt;
    const { result, domain } = await verifyDomain(d);
    if (result === 'verified' && !wasVerified) {
      audit({ action: 'external.domain.verify', detail: d.domain, ...who(req) });
      startCheck(domain);
    }
    res.json({ result, item: domainItem(domain, externalRepository.hosts(d.id)) });
  },

  /* POST /external/domains/:id/check: a check now, in the background. */
  check(req: express.Request, res: express.Response) {
    const d = externalRepository.domain(idParam(req), tenantOf(req));
    if (!d) throw notFound('Domain not found');
    if (!d.verifiedAt) throw badRequest('Verify the domain first');
    if (isChecking(d.id)) throw conflict('A check of this domain is already running');
    if (d.lastCheckAt && Date.now() - fromSqlUtc(d.lastCheckAt).getTime() < RECHECK_MS) {
      throw new HttpError(429, 'Checked less than 10 minutes ago: wait a little');
    }
    audit({ action: 'external.domain.check', detail: d.domain, ...who(req) });
    startCheck(d);
    res.status(202).json({ started: true });
  },

  /* DELETE /external/domains/:id: its hosts go too; its findings resolve
     at the next refresh. The domain's asset stays (it may have history). */
  async remove(req: express.Request, res: express.Response) {
    const tid = tenantOf(req);
    const d = externalRepository.domain(idParam(req), tid);
    if (!d) throw notFound('Domain not found');
    externalRepository.deleteDomain(d.id, tid);
    audit({ action: 'external.domain.delete', detail: d.domain, ...who(req) });
    await refreshFindings(tid);
    res.json({ ok: true });
  },
};
