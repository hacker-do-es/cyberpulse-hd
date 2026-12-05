/* Threat intelligence that says which CVEs attackers actually use:

   - CISA KEV (Known Exploited Vulnerabilities): CVEs with evidence of
     exploitation in the wild, with CISA's remediation due date. The whole
     catalog (~2 MB) is downloaded once a day.
   - FIRST EPSS: the probability (0-1) that a CVE is exploited in the next
     30 days, re-scored daily. Asked only for the CVEs CyberPulse cares about
     (findings on assets and recent news), 100 per request.

   Both are free and need no key. Best effort: failures keep the old data. */

import { intelRepository } from '../../repositories/intelRepository';
import { toSqlUtc } from '../schedule';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let doFetch: Fetch = (url, init) => fetch(url, init);

/* Tests swap the network. */
export function setIntelTransport(f: Fetch | null): void {
  doFetch = f ?? ((url, init) => fetch(url, init));
}

export const KEV_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
export const EPSS_URL = 'https://api.first.org/data/v1/epss';
const TIMEOUT_MS = 60_000;
const EPSS_BATCH = 100;
const CVE_RE = /^CVE-\d{4}-\d{4,7}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function getJson(url: string): Promise<any> {
  const res = await doFetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'CyberPulse/1.0' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

export interface KevEntry {
  cveId: string;
  added: string | null;
  due: string | null;
  ransomware: boolean;
}

export function parseKev(json: any): KevEntry[] {
  const list = Array.isArray(json?.vulnerabilities) ? json.vulnerabilities : null;
  if (!list) throw new Error('KEV catalog has no "vulnerabilities" list');
  const out: KevEntry[] = [];
  for (const v of list) {
    const id = String(v?.cveID ?? '').trim().toUpperCase();
    if (!CVE_RE.test(id)) continue;
    const date = (x: unknown) => (typeof x === 'string' && DATE_RE.test(x) ? x : null);
    out.push({ cveId: id, added: date(v.dateAdded), due: date(v.dueDate), ransomware: String(v.knownRansomwareCampaignUse ?? '').toLowerCase() === 'known' });
  }
  return out;
}

/* Replaces the KEV flags with the current catalog. A catalog that suddenly
   lost most entries is treated as broken and ignored. */
export async function syncKev(): Promise<number> {
  const entries = parseKev(await getJson(KEV_URL));
  const before = intelRepository.kevCount();
  if (entries.length < 100 || entries.length < before * 0.8) {
    throw new Error(`KEV catalog looks incomplete (${entries.length} entries, had ${before})`);
  }
  intelRepository.replaceKev(entries, toSqlUtc(new Date()));
  return entries.length;
}

export interface EpssScore {
  cveId: string;
  epss: number;
  percentile: number;
  date: string | null;
}

export function parseEpss(json: any): EpssScore[] {
  const out: EpssScore[] = [];
  for (const d of Array.isArray(json?.data) ? json.data : []) {
    const id = String(d?.cve ?? '').toUpperCase();
    const epss = Number(d?.epss);
    const percentile = Number(d?.percentile);
    if (!CVE_RE.test(id) || !Number.isFinite(epss) || epss < 0 || epss > 1) continue;
    out.push({ cveId: id, epss, percentile: Number.isFinite(percentile) ? percentile : 0, date: typeof d?.date === 'string' && DATE_RE.test(d.date) ? d.date : null });
  }
  return out;
}

/* Scores `ids` (CVEs without a score yet, or one older than `maxAgeHours`). */
export async function syncEpss(ids: string[], maxAgeHours = 20): Promise<number> {
  const cutoff = toSqlUtc(new Date(Date.now() - maxAgeHours * 3600_000));
  const wanted = intelRepository.needingEpss(Array.from(new Set(ids.filter((id) => CVE_RE.test(id)))), cutoff);
  let n = 0;
  const now = toSqlUtc(new Date());
  for (let i = 0; i < wanted.length; i += EPSS_BATCH) {
    const chunk = wanted.slice(i, i + EPSS_BATCH);
    const scores = parseEpss(await getJson(`${EPSS_URL}?cve=${chunk.join(',')}&limit=${EPSS_BATCH}`));
    /* CVEs EPSS does not know (reserved, too new) are stamped too, so they
       are asked again tomorrow and not on every run. */
    intelRepository.saveEpss(chunk, scores, now);
    n += scores.length;
  }
  return n;
}
