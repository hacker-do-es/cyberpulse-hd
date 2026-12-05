import { decryptSecret } from '../lib/crypto';
import { channelRepository, deliveryRepository } from '../repositories/channelRepository';
import { findingRepository } from '../repositories/findingRepository';
import { tenantRepository } from '../repositories/tenantRepository';
import { findingsSection, selectFindings, urgentEmail, urgentText } from '../services/digest';
import { sendEmail, summarizeReport } from '../services/mail/send';
import { parseStoredTarget } from '../services/mail/target';
import { recentCveIds } from '../services/vuln/cveSync';
import { refreshFindings } from '../services/vuln/findings';
import { toSqlUtc } from '../services/schedule';
import { syncEpss, syncKev } from '../services/vuln/intel';
import { deliver } from '../services/webhooks';

/* Findings, threat intel and urgent alerts (see services/vuln/findings.ts
   and services/vuln/intel.ts). Each job runs once at a time. */

let findingsRunning = false;

/* Rebuilds every company's findings, then sends urgent alerts. */
export async function runFindingsJob(): Promise<void> {
  if (findingsRunning) return;
  findingsRunning = true;
  try {
    try {
      const n = findingRepository.expireAccepted(toSqlUtc(new Date()));
      if (n) console.log(`[RISK] ${n} accepted risks expired and reopened`);
    } catch (err) {
      console.error('[RISK] expiring accepted risks failed:', err);
    }
    for (const tenantId of findingRepository.tenantsWithAssets()) {
      try {
        const r = await refreshFindings(tenantId);
        if (r.added || r.resolved) console.log(`[RISK] company ${tenantId}: ${r.open} open findings (+${r.added}, ${r.resolved} resolved)`);
      } catch (err) {
        console.error(`[RISK] findings of company ${tenantId} failed:`, err);
      }
    }
    /* New findings get their EPSS score now, not at tomorrow's intel run
       (only CVEs never scored or scored more than 20 h ago are asked). */
    try {
      await syncEpss(findingRepository.openCveIds());
    } catch (err) {
      console.error('[RISK] EPSS sync failed:', (err as Error).message);
    }
  } finally {
    findingsRunning = false;
  }
  await runUrgentAlerts();
}

let intelRunning = false;

/* KEV catalog, then EPSS for the CVEs of open findings and recent news. */
export async function runIntelJob(): Promise<void> {
  if (intelRunning) return;
  intelRunning = true;
  try {
    try {
      const n = await syncKev();
      console.log(`[RISK] KEV catalog: ${n} exploited CVEs`);
    } catch (err) {
      console.error('[RISK] KEV sync failed:', (err as Error).message);
    }
    try {
      const n = await syncEpss([...findingRepository.openCveIds(), ...recentCveIds()]);
      if (n) console.log(`[RISK] EPSS: ${n} scores updated`);
    } catch (err) {
      console.error('[RISK] EPSS sync failed:', (err as Error).message);
    }
  } finally {
    intelRunning = false;
  }
  /* A CVE that just entered KEV may already be a finding. */
  await runUrgentAlerts();
}

let urgentRunning = false;
const URGENT_MAX_ITEMS = 20;

/* Sends, outside the schedule, actively exploited (KEV) findings each
   channel with urgent alerts has not delivered yet. */
export async function runUrgentAlerts(): Promise<number> {
  if (urgentRunning) return 0;
  urgentRunning = true;
  let sent = 0;
  try {
    for (const id of channelRepository.urgentIds()) {
      const channel = channelRepository.findById(id);
      const tenant = channel && tenantRepository.findById(channel.tenantId);
      if (!channel || !tenant) continue;
      const eligible = selectFindings(channel, true);
      if (!eligible.length) continue;
      const picked = eligible.slice(0, URGENT_MAX_ITEMS);
      const section = findingsSection(tenant.language, picked, eligible.length, channel.includeAssets)!;
      try {
        if (channel.type === 'email') {
          const report = await sendEmail(parseStoredTarget(decryptSecret(channel.webhookUrl)), urgentEmail(channel, tenant, section));
          if (report.sent.length === 0) throw new Error(summarizeReport(report));
        } else {
          await deliver(channel.type, decryptSecret(channel.webhookUrl), urgentText(channel, tenant, section));
        }
        findingRepository.markSent(channel.id, eligible.map((f) => f.id));
        deliveryRepository.record({ channelId: channel.id, tenantId: channel.tenantId, trigger: 'urgent', status: 'sent', articleCount: picked.length, detail: `Urgent: ${eligible.length} actively exploited findings` });
        sent++;
      } catch (err: any) {
        /* Not marked: retried on the next run. */
        deliveryRepository.record({ channelId: channel.id, tenantId: channel.tenantId, trigger: 'urgent', status: 'error', articleCount: picked.length, detail: String(err?.message || err).slice(0, 300) });
        console.error(`[RISK] urgent alert on channel ${channel.id} failed:`, err?.message || err);
      }
    }
  } finally {
    urgentRunning = false;
  }
  return sent;
}
