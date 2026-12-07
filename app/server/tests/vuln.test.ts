import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { compareVersions, parseVersion } from '../services/vuln/version';
import { evaluateCve, extractCves, mergeCveData, normaliseCveOrg, normaliseNvd, parseCpe } from '../services/vuln/cveData';
import { buildUnits, evaluateArticle, techKeys } from '../services/vuln/verdict';

/* Real CVE records (CVE.org JSON 5 and NVD API 2.0), trimmed copies in
   fixtures/cve: nginx (F5, "changes" per branch), PHP (per-branch ranges,
   default affected), Linux kernel (git + semver, wildcard branches),
   a WordPress plugin (Wordfence, "≤ x"). */
const dir = path.join(__dirname, 'fixtures', 'cve');
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const both = (id: string) => mergeCveData(
  normaliseCveOrg(load(`${id}.cve.json`)),
  fs.existsSync(path.join(dir, `${id}.nvd.json`)) ? normaliseNvd(load(`${id}.nvd.json`)) : null,
);
const status = (id: string, tech: string, version: string) => evaluateCve(both(id), techKeys(tech), null, version).status;

describe('version parsing', () => {
  it('parses common version shapes and refuses vendor build names', () => {
    expect(parseVersion('v1.27.3')?.nums).toEqual([1, 27, 3]);
    expect(parseVersion('1.1.1w')?.nums).toEqual([1, 1, 1, 23]);
    expect(parseVersion('24.04 LTS')?.nums).toEqual([24, 4]);
    expect(parseVersion('13 (trixie)')?.nums).toEqual([13]);
    expect(parseVersion('8.0.36-0ubuntu0.22.04.1')?.nums).toEqual([8, 0, 36]);
    expect(parseVersion('1.0.0-rc1')?.pre).toBe(true);
    for (const bad of ['25H2 (build 26200)', 'R31 P3', 'n/a', '', '3c4287f62044a90e']) expect(parseVersion(bad)).toBeNull();
  });

  it('compares, and refuses to guess when one version is a prefix of the other', () => {
    const c = (a: string, b: string) => compareVersions(parseVersion(a)!, parseVersion(b)!);
    expect(c('1.22.1', '1.27.1')).toBe(-1);
    expect(c('1.31.8', '1.27.1')).toBe(1);
    expect(c('17.5', '17.5.0')).toBe(0);
    expect(c('17.5', '17.5.1')).toBeNull();
    expect(c('1.0.0-rc1', '1.0.0')).toBe(-1);
  });

  it('extracts CVE ids and parses CPEs', () => {
    expect(extractCves('Fix for cve-2024-7347 and CVE-2024-7347, see CVE-2025-123456')).toEqual(['CVE-2024-7347', 'CVE-2025-123456']);
    expect(parseCpe('cpe:2.3:a:f5:nginx_open_source:1.27.0:*:*:*:*:*:*:*')).toEqual({ vendor: 'f5', product: 'nginx_open_source', version: '1.27.0' });
  });
});

describe('CVE evaluation against real records', () => {
  it('nginx CVE-2024-7347: fixed per branch in 1.26.2 and 1.27.1', () => {
    expect(status('CVE-2024-7347', 'nginx', '1.22.1')).toBe('affected');
    expect(status('CVE-2024-7347', 'nginx', '1.26.1')).toBe('affected');
    expect(status('CVE-2024-7347', 'nginx', '1.26.2')).toBe('not_affected');
    expect(status('CVE-2024-7347', 'nginx', '1.27.0')).toBe('affected');
    expect(status('CVE-2024-7347', 'nginx', '1.27.1')).toBe('not_affected');
    expect(status('CVE-2024-7347', 'nginx', '1.31.8')).toBe('not_affected');
    expect(evaluateCve(both('CVE-2024-7347'), techKeys('nginx'), null, '1.26.1')).toEqual({ status: 'affected', fixedIn: '1.26.2' });
  });

  it('PHP CVE-2024-4577: per-branch fixes; releases newer than the record are not affected', () => {
    expect(status('CVE-2024-4577', 'PHP', '8.1.28')).toBe('affected');
    expect(status('CVE-2024-4577', 'PHP', '8.1.29')).toBe('not_affected');
    expect(status('CVE-2024-4577', 'PHP', '8.3.7')).toBe('affected');
    expect(status('CVE-2024-4577', 'PHP', '8.5.12')).toBe('not_affected');
  });

  it('Linux kernel CVE-2024-26924: stable branches with backported fixes', () => {
    expect(status('CVE-2024-26924', 'Linux Kernel', '7.1.13')).toBe('not_affected');
    expect(status('CVE-2024-26924', 'Linux Kernel', '6.6.30')).toBe('not_affected');
    expect(status('CVE-2024-26924', 'Linux Kernel', '6.8.7')).toBe('affected');
    expect(status('CVE-2024-26924', 'Linux Kernel', '6.1.50')).toBe('affected');
    expect(status('CVE-2024-26924', 'Linux Kernel', '5.4.1')).toBe('not_affected');
  });

  it('Linux kernel CVE-2026-139281: the fix comes from the "unaffected" ranges', () => {
    const fix = (v: string) => evaluateCve(both('CVE-2026-139281'), techKeys('Linux Kernel'), null, v);
    /* Its own branch has a fix. */
    expect(fix('7.3.4')).toEqual({ status: 'affected', fixedIn: '7.3.6' });
    expect(fix('6.12.101')).toEqual({ status: 'affected', fixedIn: '6.12.119' });
    /* 7.2 never got one: the lowest fixed release above it, not 7.4-rc1. */
    expect(fix('7.2.15')).toEqual({ status: 'affected', fixedIn: '7.3.6' });
    expect(fix('7.3.6').status).toBe('not_affected');
    expect(fix('6.12.121').status).toBe('not_affected');
    expect(fix('7.5.2').status).toBe('not_affected');
  });

  it('WordPress plugin CVE-2024-8522 (LearnPress ≤ 4.2.7)', () => {
    expect(status('CVE-2024-8522', 'LearnPress', '4.2.6')).toBe('affected');
    expect(status('CVE-2024-8522', 'LearnPress', '4.2.8')).toBe('not_affected');
  });

  it('a CVE about another product is "not listed", an undecidable version "unknown"', () => {
    expect(status('CVE-2024-7347', 'PHP', '8.1.0')).toBe('not_listed');
    expect(status('CVE-2024-7347', 'nginx', '1.26')).toBe('unknown');
    expect(status('CVE-2024-7347', 'nginx', 'R31')).toBe('unknown');
  });

  it('honours an explicit vendor:product over the name', () => {
    const data = both('CVE-2024-7347');
    expect(evaluateCve(data, techKeys('Web server'), 'f5:nginx_open_source', '1.22.1').status).toBe('affected');
    expect(evaluateCve(data, techKeys('nginx'), 'f5:nginx_plus', '1.22.1').status).toBe('unknown');
  });
});

describe('article verdicts', () => {
  const asset = (id: number, name: string) => ({ id, name, criticality: 'high' as const, environment: null, hostname: null, ip: null });
  const rows = [
    { id: 1, technology: 'nginx', version: null },
    { id: 2, technology: 'PHP', version: '8.5.12' },
  ];
  const software = new Map([[1, [{ asset: asset(10, 'WEB01'), version: '1.22.1' }, { asset: asset(11, 'WEB02'), version: '1.31.8' }]]]);
  const rec = (id: string) => ({ cveId: id, status: 'ok' as const, parts: { cveOrg: null, nvd: null }, data: both(id), fetchedAt: '', nvdFetchedAt: null });
  const ctx = { units: buildUnits(rows, software), cpe: new Map(), records: new Map([['CVE-2024-7347', rec('CVE-2024-7347')]]) };

  it('names exactly the affected assets and versions', () => {
    const v = evaluateArticle(['CVE-2024-7347'], [1, 2], ctx);
    expect(v.status).toBe('affected');
    expect(v.units.filter((u) => u.status === 'affected')).toEqual([
      { stackId: 1, technology: 'nginx', version: '1.22.1', assetId: 10, status: 'affected', cve: 'CVE-2024-7347', fixedIn: '1.27.1' },
    ]);
    expect(v.units.find((u) => u.assetId === 11)?.status).toBe('not_affected');
    expect(v.units.find((u) => u.stackId === 2)?.status).toBe('not_listed');
  });

  it('is not affected once every asset is patched, pending without data, no_cve without ids', () => {
    const patched = { ...ctx, units: buildUnits(rows, new Map([[1, [{ asset: asset(10, 'WEB01'), version: '1.27.1' }]]])) };
    expect(evaluateArticle(['CVE-2024-7347'], [1], patched).status).toBe('not_affected');
    expect(evaluateArticle(['CVE-2099-0001'], [1], ctx).status).toBe('pending');
    expect(evaluateArticle([], [1], ctx).status).toBe('no_cve');
  });

  it('cannot clear a technology without a version', () => {
    const noVersion = { ...ctx, units: buildUnits([{ id: 1, technology: 'nginx', version: null }], new Map()) };
    expect(evaluateArticle(['CVE-2024-7347'], [1], noVersion).status).toBe('unverified');
  });
});

describe('F5 style per-branch ranges plus an open range for old branches', () => {
  /* Shape of CVE-2026-123007 (NGINX Open Source): fixed in 1.31.9 and
     1.30.7, every older branch from 1.9.5 left affected. */
  const data = {
    cvss: null, published: null,
    products: [{
      source: 'cna' as const, vendor: 'F5', product: 'NGINX Open Source', defaultStatus: 'unknown' as const,
      entries: [
        { status: 'affected' as const, start: '1.31.0', startIncl: true, end: '1.31.9', endIncl: false },
        { status: 'affected' as const, start: '1.30.0', startIncl: true, end: '1.30.7', endIncl: false },
        { status: 'affected' as const, start: '1.9.5', startIncl: true, end: '*', endIncl: false },
      ],
    }],
  };
  const st = (v: string) => evaluateCve(data, techKeys('nginx'), null, v);
  it('treats a branch at its fix as patched, older branches as affected', () => {
    expect(st('1.31.8')).toEqual({ status: 'affected', fixedIn: '1.31.9' });
    expect(st('1.31.9').status).toBe('not_affected');
    expect(st('1.30.7').status).toBe('not_affected');
    expect(st('1.30.6').status).toBe('affected');
    expect(st('1.22.1').status).toBe('affected');
    expect(st('1.9.4').status).toBe('not_affected');
  });
});

/* Windows: NVD lists each release branch as a product with start-less
   ranges (CVE-2026-50489 as stored on 2026-12-05, trimmed). */
describe('Windows builds', () => {
  const r = (product: string, start: string | undefined, end: string, source: 'cna' | 'nvd') => ({
    source, vendor: source === 'nvd' ? 'microsoft' : 'Microsoft', product, defaultStatus: source === 'nvd' ? 'unaffected' as const : null,
    entries: [{ status: 'affected' as const, ...(start ? { start, startIncl: true } : {}), end, endIncl: false }],
  });
  const data = {
    cvss: 8.8, published: null,
    products: [
      r('Windows 10 Version 1607', '10.0.14393.0', '10.0.14393.8800', 'cna'),
      r('Windows 11 Version 24H2', '10.0.26100.0', '10.0.26100.8875', 'cna'),
      r('Windows 11 Version 25H2', '10.0.26200.0', '10.0.26200.8875', 'cna'),
      r('Windows 11 version 26H1', '10.0.28000.0', '10.0.28000.2525', 'cna'),
      r('windows_11_24h2', undefined, '10.0.26100.8875', 'nvd'),
      r('windows_11_25h2', undefined, '10.0.26200.8875', 'nvd'),
      r('windows_11_26h1', undefined, '10.0.28000.2525', 'nvd'),
    ],
  };
  const v = (version: string) => evaluateCve(data, techKeys('Windows 11 Pro'), null, version);

  it('judges a build only by the ranges of its own branch', () => {
    /* 25H2 past its fix: not the 26H1 range "< 10.0.28000.2525". */
    expect(v('10.0.26200.10075')).toEqual({ status: 'not_affected' });
    expect(v('10.0.26200.8000')).toEqual({ status: 'affected', fixedIn: '10.0.26200.8875' });
    expect(v('10.0.28000.2000')).toEqual({ status: 'affected', fixedIn: '10.0.28000.2525' });
    expect(v('10.0.28000.2525')).toEqual({ status: 'not_affected' });
    /* A branch the record does not list (Windows 11 23H2 here). */
    expect(v('10.0.22631.7000')).toEqual({ status: 'not_affected' });
  });
});

describe('distro fix state from OSV', () => {
  it('tells a CVE the distro has fixed from one it has not, with the vendor rating', async () => {
    const { osvCvesFor, setOsvTransport } = await import('../services/vuln/osv');
    const records: Record<string, unknown> = {
      /* Fixed in a newer Ubuntu build: the update fixes it. */
      'UBUNTU-CVE-2026-5001': {
        severity: [{ type: 'Ubuntu', score: 'medium' }],
        affected: [{ package: { ecosystem: 'Ubuntu:24.04:LTS', name: 'openssl' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.0.13-0ubuntu3.19' }] }] }],
      },
      /* No fix released, rated low by Ubuntu. */
      'UBUNTU-CVE-2026-5002': {
        severity: [{ type: 'Ubuntu', score: 'low' }],
        affected: [{ package: { ecosystem: 'Ubuntu:24.04:LTS', name: 'openssl' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }] }],
      },
      /* Debian: no fix, urgency from the package entry. */
      'DEBIAN-CVE-2026-5003': {
        affected: [{ package: { ecosystem: 'Debian:13', name: 'glibc' }, ecosystem_specific: { urgency: 'high' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }] }],
      },
      /* An Ubuntu advisory (USN) names the same CVE: an update exists. */
      'USN-9999-1': { upstream: ['CVE-2026-5004', 'CVE-2026-5005'] },
      'UBUNTU-CVE-2026-5004': {
        severity: [{ type: 'Ubuntu', score: 'high' }],
        affected: [{ package: { ecosystem: 'Ubuntu:24.04:LTS', name: 'openssl' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }] }],
      },
      /* Named by the advisory too, and the record knows the fixed build. */
      'UBUNTU-CVE-2026-5005': {
        severity: [{ type: 'Ubuntu', score: 'medium' }],
        affected: [{ package: { ecosystem: 'Ubuntu:24.04:LTS', name: 'openssl' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.0.13-0ubuntu3.20' }] }] }],
      },
    };
    setOsvTransport(async (url: string, init?: RequestInit) => {
      const m = url.match(/\/v1\/vulns\/(.+)$/);
      if (m) {
        const r = records[decodeURIComponent(m[1])];
        return r ? new Response(JSON.stringify(r), { status: 200 }) : new Response('{}', { status: 404 });
      }
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        results: body.queries.map((q: any) => ({
          vulns: q.package.name === 'openssl'
            ? [{ id: 'UBUNTU-CVE-2026-5001' }, { id: 'UBUNTU-CVE-2026-5002' }, { id: 'UBUNTU-CVE-2026-5004' }, { id: 'UBUNTU-CVE-2026-5005' }, { id: 'USN-9999-1' }]
            : [{ id: 'DEBIAN-CVE-2026-5003' }],
        })),
      }), { status: 200 });
    });
    try {
      const [ssl, libc] = await osvCvesFor([
        { ecosystem: 'Ubuntu:24.04:LTS', name: 'openssl', version: '3.0.13-0ubuntu3.18' },
        { ecosystem: 'Debian:13', name: 'glibc', version: '2.41-12' },
      ]);
      expect(ssl.cves).toEqual(['CVE-2026-5001', 'CVE-2026-5002', 'CVE-2026-5004', 'CVE-2026-5005']);
      expect(ssl.detail).toEqual({
        'CVE-2026-5001': { fix: '3.0.13-0ubuntu3.19', prio: 'medium' },
        'CVE-2026-5002': { fix: null, prio: 'low' },
        'CVE-2026-5005': { fix: '3.0.13-0ubuntu3.20', prio: 'medium' },
      });
      expect(libc).toEqual({ cves: ['CVE-2026-5003'], detail: { 'CVE-2026-5003': { fix: null, prio: 'high' } } });
    } finally {
      setOsvTransport(null);
    }
  });
});
