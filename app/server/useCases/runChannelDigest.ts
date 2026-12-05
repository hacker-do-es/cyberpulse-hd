import type { ChannelRow, TenantRow } from '../db/schema';
import { decryptSecret } from '../lib/crypto';
import { channelRepository, deliveryRepository } from '../repositories/channelRepository';
import { tenantRepository } from '../repositories/tenantRepository';
import { AiError } from '../services/ai';
import { aiSummary, digestEmail, digestText, emptyStats, findingsSection, isVerifiedOnly, overdueSection, selectCandidates, selectFindings, selectOverdue, testEmail, testText, withAssets } from '../services/digest';
import { findingRepository } from '../repositories/findingRepository';
import { assetRepository } from '../repositories/assetRepository';
import { MailError, sendEmail, summarizeReport } from '../services/mail/send';
import { parseStoredTarget } from '../services/mail/target';
import { toSqlUtc } from '../services/schedule';
import { tenantStack } from '../services/stackNews';
import { deliver } from '../services/webhooks';
import { resolveAuthor, PublishError } from '../services/linkedin/accounts';
import { runLinkedInChannel } from './runLinkedInChannel';

/* Builds one company's digest for one channel, sends it and records the
   outcome. Used by the scheduler and by the "Send now" button. */

export interface RunResult {
  status: 'sent' | 'skipped' | 'error';
  articleCount: number;
  detail: string;
}

const running = new Set<number>();
/* Overdue findings listed in a digest; the rest are counted. */
const OVERDUE_MAX_ITEMS = 10;

export async function runChannelDigest(channelId: number, trigger: 'schedule' | 'manual'): Promise<RunResult> {
  if (running.has(channelId)) return { status: 'skipped', articleCount: 0, detail: 'Already running' };
  running.add(channelId);
  try {
    const channel = channelRepository.findById(channelId);
    if (!channel) return { status: 'error', articleCount: 0, detail: 'Channel not found' };
    const tenant = tenantRepository.findById(channel.tenantId);
    if (!tenant) return { status: 'error', articleCount: 0, detail: 'Company not found' };

    const now = new Date();
    const result = await buildAndSend(channel, tenant, now);

    channelRepository.setLastRun(channel.id, toSqlUtc(now));
    deliveryRepository.record({ channelId: channel.id, tenantId: channel.tenantId, trigger, ...result });
    return result;
  } finally {
    running.delete(channelId);
  }
}

async function buildAndSend(channel: ChannelRow, tenant: TenantRow, now: Date): Promise<RunResult> {
  if (channel.type === 'linkedin') return runLinkedInChannel(channel, tenant, now);
  const stack = tenantStack(tenant.id);
  if (stack.length === 0) {
    return { status: 'skipped', articleCount: 0, detail: 'The company has no technology stack configured' };
  }

  /* LinkedIn returned above and never sees assets. Always loaded for digest channels: items are grouped by the criticality
     of the assets they affect. Asset NAMES only appear with include_assets. */
  const assetLinks = assetRepository.linksByStackItem(tenant.id);
  const stats = emptyStats();
  const selected = await selectCandidates(channel, stack, now, assetLinks, stats);
  /* The company's own findings not sent yet: the riskiest are listed, and
     every eligible one is marked sent (the rest are counted, not repeated). */
  const eligible = channel.includeFindings ? selectFindings(channel) : [];
  const picked = eligible.slice(0, Math.max(1, Math.min(channel.maxItems, 50)));
  const findings = findingsSection(tenant.language, picked, eligible.length, channel.includeAssets);
  if (selected.length === 0 && !findings) {
    if (isVerifiedOnly(channel) && stats.matched > 0) {
      return {
        status: 'skipped',
        articleCount: 0,
        detail: `No confirmed vulnerabilities for the installed versions (${stats.matched} matching news: ${stats.notAffected} not affected, ${stats.unverified} unverified, ${stats.noCve} without CVE)`,
      };
    }
    return { status: 'skipped', articleCount: 0, detail: 'No new news matching the stack' };
  }
  /* The AI summary below is given `selected`, which never carries assets:
     client asset names are not sent to the AI provider. */
  const items = channel.includeAssets ? withAssets(selected, assetLinks) : selected;

  /* Overdue findings ride along as a reminder; they never trigger a
     digest on their own (an hourly channel would repeat them all day). */
  const late = channel.includeFindings ? selectOverdue(channel, tenant, now) : [];
  const owners = new Map(findingRepository.assignees(tenant.id).map((u) => [u.id, u.displayName || u.username]));
  const overdue = overdueSection(tenant.language, late.slice(0, OVERDUE_MAX_ITEMS), late.length, channel.includeAssets, owners);

  let summary: string | null = null;
  let aiNote = '';
  if (channel.useAi && selected.length) {
    try {
      summary = await aiSummary(tenant.id, tenant.language, selected);
    } catch (err) {
      /* A broken AI key must not stop the alerts themselves. */
      aiNote = ` (AI summary skipped: ${err instanceof AiError ? err.message : 'error'})`;
    }
  }

  let deliveredTo = '';
  try {
    if (channel.type === 'email') {
      const report = await sendEmail(parseStoredTarget(decryptSecret(channel.webhookUrl)), digestEmail(channel, tenant, items, summary, findings, overdue));
      /* Nobody got it: retry these articles next time. */
      if (report.sent.length === 0) return { status: 'error', articleCount: items.length + picked.length, detail: summarizeReport(report) };
      deliveredTo = ` to ${summarizeReport(report)}`;
    } else {
      await deliver(channel.type, decryptSecret(channel.webhookUrl), digestText(channel, tenant, items, summary, findings, overdue));
    }
  } catch (err: any) {
    return { status: 'error', articleCount: items.length + picked.length, detail: String(err?.message || err) };
  }

  channelRepository.markSent(channel.id, items.map((i) => i.id), toSqlUtc(now));
  findingRepository.markSent(channel.id, eligible.map((f) => f.id));
  const findingNote = (eligible.length ? ` and ${picked.length} findings${eligible.length > picked.length ? ` (+${eligible.length - picked.length} counted)` : ''}` : '')
    + (late.length ? `, ${late.length} past the SLA` : '');
  return { status: 'sent', articleCount: items.length + picked.length, detail: `Delivered ${items.length} articles${findingNote}${deliveredTo}${aiNote}` };
}

export async function sendChannelTest(channel: ChannelRow): Promise<void> {
  /* LinkedIn: never publish a test post; just check the connection works. */
  if (channel.type === 'linkedin') {
    if (!channel.liUserId) throw new PublishError('The user who set up this LinkedIn channel no longer exists', 'invalid');
    resolveAuthor(channel.liUserId, channel.liAuthor || 'member');
    return;
  }
  const tenant = tenantRepository.findById(channel.tenantId);
  if (channel.type === 'email') {
    const report = await sendEmail(parseStoredTarget(decryptSecret(channel.webhookUrl)), testEmail(channel, tenant));
    if (report.failed.length) throw new MailError(summarizeReport(report));
    return;
  }
  await deliver(channel.type, decryptSecret(channel.webhookUrl), testText(channel, tenant));
}
