import type { ChannelRow, TenantRow } from '../db/schema';
import { decryptSecret } from '../lib/crypto';
import { channelRepository, deliveryRepository } from '../repositories/channelRepository';
import { tenantRepository } from '../repositories/tenantRepository';
import { monthlyReportEmail } from '../services/digest';
import { sendEmail, summarizeReport } from '../services/mail/send';
import { parseStoredTarget } from '../services/mail/target';
import { reportLabels } from '../services/report/labels';
import { buildMonthlyReport, monthKey, monthOf, shiftMonth, type Month, type MonthlyReport } from '../services/report/monthly';
import { renderReportPdf } from '../services/report/pdf';
import { tzOffsetMs } from '../services/schedule';
import type { RunResult } from './runChannelDigest';

/* Monthly risk report by email: on the 1st of each month, from 08:00 in
   the company's time zone, every email channel with the option on gets the
   previous month's report as a PDF. Checked hourly; reportSentMonth makes
   each month go out once (and catch up if the server was down on the 1st).
   Only a send that reached at least one recipient counts as sent. */

export const REPORT_SEND_HOUR = 8;
const running = new Set<number>();

/* "Informe-riesgo-Hacker-Do-2026-11.pdf" */
export function reportFilename(tenantName: string, month: string, lang: 'en' | 'es'): string {
  const slug = tenantName.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'company';
  return `${lang === 'es' ? 'Informe-riesgo' : 'Risk-report'}-${slug}-${month}.pdf`;
}

/* The month whose report is due at `now`, or null before 08:00 on the 1st. */
export function dueReportMonth(now: Date, tz: string): Month | null {
  const local = new Date(now.getTime() + tzOffsetMs(now, tz));
  if (local.getUTCDate() === 1 && local.getUTCHours() < REPORT_SEND_HOUR) return null;
  return shiftMonth(monthOf(now, tz), -1);
}

/* What a channel would send at `now`, if anything. */
export function reportDue(channel: Pick<ChannelRow, 'reportSentMonth'>, tz: string, now: Date): Month | null {
  const m = dueReportMonth(now, tz);
  if (!m) return null;
  return channel.reportSentMonth && channel.reportSentMonth >= monthKey(m) ? null : m;
}

function coverText(r: MonthlyReport): { subject: string; intro: string; highlights: string[] } {
  const t = reportLabels(r.tenant.language);
  const es = r.tenant.language === 'es';
  const month = t.monthName(r.month);
  const s = r.summary;
  return {
    subject: `${t.title}: ${r.tenant.name} · ${month}`,
    intro: es
      ? `Adjuntamos el informe mensual de riesgo de ${r.tenant.name} correspondiente a ${month}.`
      : `Attached is the monthly risk report of ${r.tenant.name} for ${month}.`,
    highlights: [
      es ? `${s.open} vulnerabilidades abiertas (${s.byPriority.critical} críticas, ${s.byPriority.high} altas).` : `${s.open} open vulnerabilities (${s.byPriority.critical} critical, ${s.byPriority.high} high).`,
      es ? `${s.kev} explotadas activamente (KEV) · ${s.overdue} fuera de SLA.` : `${s.kev} actively exploited (KEV) · ${s.overdue} past the SLA.`,
      es ? `${s.appeared} nuevas y ${s.resolved} corregidas en el mes.` : `${s.appeared} new and ${s.resolved} fixed this month.`,
    ],
  };
}

/* Builds and emails one month's report through one channel. */
export async function sendReport(channel: ChannelRow, tenant: TenantRow, month: Month, now = new Date()): Promise<RunResult> {
  if (channel.type !== 'email') return { status: 'skipped', articleCount: 0, detail: 'The monthly report is sent by email channels only' };
  const report = buildMonthlyReport(tenant, month, now);
  const pdf = await renderReportPdf(report);
  const cover = coverText(report);
  const mail = monthlyReportEmail(channel, tenant, cover.subject, cover.intro, cover.highlights);
  mail.attachments = [{ filename: reportFilename(tenant.name, report.month, tenant.language), content: pdf, contentType: 'application/pdf' }];
  try {
    const sent = await sendEmail(parseStoredTarget(decryptSecret(channel.webhookUrl)), mail);
    if (sent.sent.length === 0) return { status: 'error', articleCount: 0, detail: `Monthly report ${report.month}: ${summarizeReport(sent)}` };
    return { status: 'sent', articleCount: 0, detail: `Monthly report ${report.month} (${Math.round(pdf.length / 1024)} KB) to ${summarizeReport(sent)}` };
  } catch (err) {
    return { status: 'error', articleCount: 0, detail: `Monthly report ${report.month}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/* One channel: send its due report (scheduled) or last month's (manual). */
export async function runMonthlyReport(channelId: number, trigger: 'schedule' | 'manual', now = new Date()): Promise<RunResult> {
  if (running.has(channelId)) return { status: 'skipped', articleCount: 0, detail: 'Already running' };
  running.add(channelId);
  try {
    const channel = channelRepository.findById(channelId);
    if (!channel) return { status: 'error', articleCount: 0, detail: 'Channel not found' };
    const tenant = tenantRepository.findById(channel.tenantId);
    if (!tenant) return { status: 'error', articleCount: 0, detail: 'Company not found' };
    const tz = tenant.timezone || 'Europe/Madrid';
    const month = trigger === 'manual' ? shiftMonth(monthOf(now, tz), -1) : reportDue(channel, tz, now);
    if (!month) return { status: 'skipped', articleCount: 0, detail: 'No monthly report due' };
    const result = await sendReport(channel, tenant, month, now);
    /* A manual send of an older month never moves the marker back. */
    if (result.status === 'sent' && (!channel.reportSentMonth || channel.reportSentMonth < monthKey(month))) {
      channelRepository.setReportSent(channel.id, monthKey(month));
    }
    deliveryRepository.record({ channelId: channel.id, tenantId: channel.tenantId, trigger: trigger === 'manual' ? 'manual-report' : 'monthly-report', ...result });
    return result;
  } finally {
    running.delete(channelId);
  }
}

/* Hourly: every channel whose report is due. One at a time: it is a few
   emails a month, and a PDF each. */
export async function sendDueMonthlyReports(now = new Date()): Promise<void> {
  for (const id of channelRepository.monthlyReportIds()) {
    const channel = channelRepository.findById(id);
    const tenant = channel ? tenantRepository.findById(channel.tenantId) : undefined;
    if (!channel || !tenant || !reportDue(channel, tenant.timezone || 'Europe/Madrid', now)) continue;
    try {
      const r = await runMonthlyReport(id, 'schedule', now);
      console.log(`[REPORT] channel ${id}: ${r.status} (${r.detail})`);
    } catch (err) {
      console.error(`[REPORT] channel ${id} failed:`, err);
    }
  }
}
