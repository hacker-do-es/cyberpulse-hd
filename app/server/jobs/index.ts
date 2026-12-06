import { purgeStaleAccounts } from '../useCases/accounts';
import cron from 'node-cron';
import { config, DEFAULT_SCRAPE_CRON } from '../config';
import { channelRepository, deliveryRepository } from '../repositories/channelRepository';
import { rescheduleChannel } from '../services/channelSchedule';
import { toSqlUtc } from '../services/schedule';
import { cleanOldArticles, scrapeAll } from '../services/scraper';
import { runChannelDigest } from '../useCases/runChannelDigest';
import { publishDuePosts } from '../services/linkedin/queueWorker';
import { runCveJob } from '../services/vuln/cveSync';
import { cveRepository } from '../repositories/cveRepository';
import { runOsvJob } from '../services/vuln/osv';
import { syncAllGithub } from '../useCases/syncGithub';
import { runFindingsJob, runIntelJob } from '../useCases/runRiskJobs';
import { sendDueMonthlyReports } from '../useCases/sendMonthlyReports';
import { runEolJob } from '../services/vuln/eol';
import { runExternalJob } from '../services/external/surface';
import { refreshFindings } from '../services/vuln/findings';

/* ------------------------------------------------------------------ */
/*  Scrape                                                             */
/* ------------------------------------------------------------------ */

export const scrapeState = {
  running: false,
  startedAt: null as string | null,
  lastResult: { totalNew: 0, errors: [] as string[], finishedAt: null as string | null },
};

export async function runScrape(): Promise<void> {
  if (scrapeState.running) {
    console.log('[SCRAPER] Scrape already in progress, skipping');
    return;
  }
  scrapeState.running = true;
  scrapeState.startedAt = new Date().toISOString();
  try {
    const result = await scrapeAll();
    scrapeState.lastResult = { totalNew: result.total, errors: result.errors, finishedAt: new Date().toISOString() };
  } catch (err: any) {
    console.error('[SCRAPER] Background scrape failed:', err);
    scrapeState.lastResult = { totalNew: 0, errors: [err?.message || 'Unknown error'], finishedAt: new Date().toISOString() };
  } finally {
    scrapeState.running = false;
  }
}

/* ------------------------------------------------------------------ */
/*  Channel digests                                                    */
/* ------------------------------------------------------------------ */

let tickRunning = false;

/* Called every minute. next_run_at is advanced before sending, so a crash or
   a slow webhook can never make the same slot fire twice. Due channels are
   independent, so they are sent concurrently (a few at a time) instead of
   one slow webhook holding up every other company. */
const DIGEST_CONCURRENCY = 4;

export async function schedulerTick(now = new Date()): Promise<void> {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const due = channelRepository.dueIds(toSqlUtc(now));
    for (const id of due) rescheduleChannel(id, now);

    let cursor = 0;
    const worker = async () => {
      while (cursor < due.length) {
        const id = due[cursor++];
        try {
          const result = await runChannelDigest(id, 'schedule');
          console.log(`[SCHEDULER] channel ${id}: ${result.status} (${result.detail})`);
        } catch (err) {
          console.error(`[SCHEDULER] channel ${id} failed:`, err);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DIGEST_CONCURRENCY, due.length) }, worker));
  } finally {
    tickRunning = false;
  }
}

/* ------------------------------------------------------------------ */
/*  Startup                                                            */
/* ------------------------------------------------------------------ */

export function startJobs(): void {
  /* The first scrape runs in the background so the server (and its Docker
     healthcheck) is up while feeds are still being fetched. */
  console.log('[SERVER] Running initial RSS scrape in background...');
  runScrape().then(cleanOldArticles).catch((err) => console.error('[SCRAPER] Initial scrape failed:', err));

  let scrapeCron = config.scrapeCron;
  if (!cron.validate(scrapeCron)) {
    console.warn(`[CRON] Invalid SCRAPE_CRON "${scrapeCron}", falling back to "${DEFAULT_SCRAPE_CRON}"`);
    scrapeCron = DEFAULT_SCRAPE_CRON;
  }
  console.log(`[CRON] Scrape schedule: ${scrapeCron}`);
  cron.schedule(scrapeCron, () => runScrape().then(cleanOldArticles));

  cron.schedule('0 2 * * *', () => {
    cleanOldArticles();
    try {
      const p = purgeStaleAccounts();
      if (p.accounts) console.log(`[AUTH] removed ${p.accounts} sign-up(s) never confirmed`);
    } catch (err) {
      console.error('[AUTH] purge failed:', err);
    }
    deliveryRepository.prune();
    /* CVE data nobody looked at in 90 days is re-fetched if ever needed. */
    cveRepository.pruneOlderThan(toSqlUtc(new Date(Date.now() - 90 * 86400_000)));
  });

  /* CVE affected-version data for the news of the last 30 days, so version
     verdicts are ready before digests run. First pass shortly after start
     (after the initial scrape has had time to add articles). */
  const cveJob = () => runCveJob().catch((err) => console.error('[CVE] sync failed:', err));
  setTimeout(cveJob, 90_000).unref();
  cron.schedule('*/20 * * * *', cveJob);

  /* Agent-reported distro packages: re-check against OSV once a day (new
     CVEs, tracker updates); reports trigger their own check. */
  cron.schedule('15 4 * * *', () => void runOsvJob());

  /* GitHub repositories: dependencies and Dependabot alerts once a day
     (before the OSV pass above runs again the next night). */
  cron.schedule('40 3 * * *', () => {
    syncAllGithub().catch((err) => console.error('[GITHUB] daily sync failed:', err));
  });

  /* Risk: findings on assets every hour (then urgent KEV alerts), KEV and
     EPSS once a day (CISA and FIRST publish daily). First passes after the
     CVE job has started. */
  const findingsJob = () => runFindingsJob().catch((err) => console.error('[RISK] findings job failed:', err));
  const intelJob = () => runIntelJob().catch((err) => console.error('[RISK] intel job failed:', err));
  setTimeout(() => void findingsJob().then(intelJob), 150_000).unref();
  cron.schedule('25 * * * *', findingsJob);
  cron.schedule('10 6 * * *', intelJob);

  /* End-of-life dates (endoflife.date) once a day, before the next hourly
     findings pass; first fetch shortly after start. */
  const eolJob = () => runEolJob().catch((err) => console.error('[EOL] job failed:', err));
  setTimeout(() => void eolJob(), 120_000).unref();
  cron.schedule('20 6 * * *', eolJob);

  /* External attack surface of verified domains once a day (crt.sh, DNS,
     one TLS handshake and two GETs per host), then the findings of the
     companies checked. */
  cron.schedule('40 5 * * *', () => {
    runExternalJob()
      .then(async (ids) => { for (const id of ids) await refreshFindings(id); })
      .catch((err) => console.error('[EXT] job failed:', err));
  });

  /* Monthly risk report: due from 08:00 on the 1st in each company's time
     zone; checked hourly so a restart on the 1st only delays it. */
  cron.schedule('5 * * * *', () => {
    sendDueMonthlyReports().catch((err) => console.error('[REPORT] monthly reports failed:', err));
  });

  cron.schedule('* * * * *', () => {
    schedulerTick().catch((err) => console.error('[SCHEDULER] tick failed:', err));
    publishDuePosts().catch((err) => console.error('[LINKEDIN] queue tick failed:', err));
  });
}
