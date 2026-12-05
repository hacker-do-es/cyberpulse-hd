/* Renders a MonthlyReport (monthly.ts) as an A4 PDF with pdfkit: built-in
   Helvetica (no font files, no browser), the Hacker-Do logo when the
   frontend build is present, and the bars drawn as vector shapes. */

import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import type { MonthlyReport, ReportFinding } from './monthly';
import { reportLabels, type ReportText } from './labels';

const A4 = { w: 595.28, h: 841.89 };
const M = 40;
const W = A4.w - 2 * M;
const BOTTOM = A4.h - 50;

const C = {
  ink: '#0D1117',
  text: '#1F2937',
  muted: '#6B7280',
  faint: '#9CA3AF',
  rule: '#E5E7EB',
  band: '#F3F4F6',
  accent: '#E8533F',
  critical: '#DC2626',
  high: '#EA580C',
  medium: '#CA8A04',
  low: '#16A34A',
  ok: '#16A34A',
};
const PRIORITY_COLOR: Record<string, string> = { critical: C.critical, high: C.high, medium: C.medium, low: C.low };

/* The built-in fonts only cover WinAnsi (Latin-1 plus a few signs): swap
   the few other characters our data uses, drop the rest. */
const WINANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
const SWAP: Record<string, string> = { '≥': '>=', '≤': '<=', '→': '->', '←': '<-', '×': 'x', '✓': 'OK', '−': '-' };
export function pdfSafe(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFC')) {
    const code = ch.codePointAt(0)!;
    if (code === 9 || code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255) || WINANSI_EXTRA.has(ch)) out += ch;
    else if (SWAP[ch]) out += SWAP[ch];
    else if (code > 255) out += '?';
  }
  return out;
}

function logoPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'dist/hackerdo-logo.png'),
    path.resolve(process.cwd(), 'public/hackerdo-logo.png'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

type Doc = PDFKit.PDFDocument;

interface Column<T> {
  header: string;
  width: number;
  align?: 'left' | 'right' | 'center';
  value: (row: T) => string;
  color?: (row: T) => string | undefined;
  bold?: boolean;
}

export function renderReportPdf(r: MonthlyReport): Promise<Buffer> {
  const t = reportLabels(r.tenant.language);
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: M, bottom: 30, left: M, right: M },
    bufferPages: true,
    info: {
      Title: pdfSafe(`${t.title} - ${r.tenant.name} - ${t.monthName(r.month)}`),
      Author: 'Hacker-Do CyberPulse',
      Subject: pdfSafe(t.title),
      CreationDate: r.generatedAt,
    },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const txt = (s: string) => pdfSafe(s);
  const fmtDate = (d: Date) => t.date(d, r.tenant.timezone);

  /* ── Cover band ─────────────────────────────────────────────────── */
  doc.rect(0, 0, A4.w, 118).fill(C.ink);
  doc.rect(0, 118, A4.w, 3).fill(C.accent);
  const logo = logoPath();
  if (logo) {
    try {
      doc.image(logo, M, 30, { height: 34 });
    } catch {
      /* A broken image must not cost the report. */
    }
  }
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20).text(txt(t.title), M, 74, { width: W });
  doc.fillColor('#C9D1D9').font('Helvetica').fontSize(10)
    .text(txt(`${r.tenant.name}  ·  ${t.monthName(r.month)}${r.partial ? `  ·  ${t.partial(fmtDate(r.asOf))}` : ''}`), M, 98, { width: W });
  doc.fillColor('#8B949E').fontSize(8).text(txt(`CyberPulse · ${t.generated} ${fmtDate(r.generatedAt)}`), M, 36, { width: W, align: 'right' });

  let y = 140;

  /* ── KPI tiles ──────────────────────────────────────────────────── */
  const s = r.summary;
  const delta = s.open - s.previousOpen;
  const tiles1: Tile[] = [
    s.firstMonth
      ? [t.kpiOpen, String(s.open), t.firstMonthSub]
      : [t.kpiOpen, String(s.open), t.vsPrevious(delta), undefined, delta > 0 ? C.critical : delta < 0 ? C.ok : C.muted],
    [t.kpiCritical, String(s.byPriority.critical), t.kpiHighSub(s.byPriority.high), s.byPriority.critical ? C.critical : undefined],
    [t.kpiKev, String(s.kev), t.kpiKevSub, s.kev ? C.critical : undefined],
    [t.kpiOverdue, String(s.overdue), s.withinSla === null ? undefined : t.kpiWithinSla(s.withinSla), s.overdue ? C.high : undefined],
  ];
  const tiles2: Tile[] = [
    [t.kpiAppeared, String(s.appeared), t.inMonth],
    [t.kpiResolved, String(s.resolved), t.inMonth, s.resolved ? C.ok : undefined],
    [t.kpiOnTime, s.resolvedOnTime === null ? '-' : `${s.resolvedOnTime}%`, t.kpiOnTimeSub],
    [t.kpiMttr, s.mttrDays === null ? '-' : t.days(s.mttrDays), t.kpiMttrSub],
  ];
  y = tiles(doc, tiles1, y);
  y = tiles(doc, tiles2, y + 8);

  /* ── Open by priority (stacked bar) ─────────────────────────────── */
  y += 18;
  y = heading(doc, t.byPriorityTitle, y);
  const total = Math.max(1, s.open);
  let x = M;
  const barH = 14;
  for (const p of ['critical', 'high', 'medium', 'low'] as const) {
    const n = s.byPriority[p];
    if (!n) continue;
    const w = Math.max(2, (n / total) * W);
    doc.rect(x, y, w, barH).fill(PRIORITY_COLOR[p]);
    x += w;
  }
  if (!s.open) doc.rect(M, y, W, barH).fill(C.band);
  y += barH + 6;
  x = M;
  doc.font('Helvetica').fontSize(8);
  for (const p of ['critical', 'high', 'medium', 'low'] as const) {
    doc.rect(x, y + 1, 7, 7).fill(PRIORITY_COLOR[p]);
    const label = txt(`${t.priority[p]}: ${s.byPriority[p]}`);
    doc.fillColor(C.text).text(label, x + 11, y, { lineBreak: false });
    x += 11 + doc.widthOfString(label) + 18;
  }
  const extra = txt(`${t.assetsAffected(s.assetsAffected)}  ·  ${t.unassigned(s.unassigned)}`);
  doc.fillColor(C.muted).text(extra, M, y, { width: W, align: 'right', lineBreak: false });
  y += 22;

  /* ── Trend ──────────────────────────────────────────────────────── */
  y = heading(doc, t.trendTitle, y);
  y = trendChart(doc, r, t, y);

  /* ── Reading of the month ───────────────────────────────────────── */
  y += 10;
  y = heading(doc, t.readingTitle, y);
  doc.font('Helvetica').fontSize(9).fillColor(C.text);
  for (const line of t.reading(r)) {
    y = ensure(doc, y, 30);
    doc.circle(M + 3, y + 4.5, 1.6).fill(C.accent);
    doc.fillColor(C.text).text(txt(line), M + 12, y, { width: W - 12 });
    y = doc.y + 4;
  }

  /* ── Top findings ───────────────────────────────────────────────── */
  doc.addPage();
  y = M;
  y = heading(doc, t.topTitle, y, t.topSub);
  if (r.top.length) {
    y = table<ReportFinding & { i: number }>(doc, y, r.top.map((f, i) => ({ ...f, i: i + 1 })), [
      { header: '#', width: 20, align: 'right', value: (f) => String(f.i) },
      { header: t.colVuln, width: 88, bold: true, value: (f) => f.vulnId },
      { header: t.colAsset, width: 86, value: (f) => f.asset },
      { header: t.colTech, width: 96, value: (f) => techLine(f, t) },
      { header: t.colPriority, width: 58, value: (f) => `${t.priority[f.priority]} (${f.score})`, color: (f) => PRIORITY_COLOR[f.priority] },
      { header: t.colSignal, width: 54, value: (f) => signal(f, t) },
      { header: t.colOwner, width: 62, value: (f) => f.owner ?? '-' },
      { header: t.colDue, width: W - 464, value: (f) => due(f, t), color: (f) => (f.daysLeft !== null && f.daysLeft < 0 ? C.critical : undefined) },
    ]);
  } else {
    y = note(doc, t.noneOpen, y);
  }

  /* ── Overdue ────────────────────────────────────────────────────── */
  y += 16;
  y = ensure(doc, y, 80);
  y = heading(doc, t.overdueTitle, y, t.overdueSub(r.policy));
  if (r.overdue.length) {
    y = table<ReportFinding>(doc, y, r.overdue, [
      { header: t.colVuln, width: 100, bold: true, value: (f) => f.vulnId },
      { header: t.colAsset, width: 120, value: (f) => f.asset },
      { header: t.colPriority, width: 70, value: (f) => t.priority[f.priority], color: (f) => PRIORITY_COLOR[f.priority] },
      { header: t.colFirstSeen, width: 70, value: (f) => fmtDate(f.firstSeenAt) },
      { header: t.colOwner, width: 80, value: (f) => f.owner ?? t.noOwner, color: (f) => (f.owner ? undefined : C.high) },
      { header: t.colLate, width: W - 440, align: 'right', value: (f) => t.days(-(f.daysLeft ?? 0)), color: () => C.critical },
    ]);
    if (r.overdueMore) {
      doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(txt(t.andMore(r.overdueMore)), M, y + 2);
      y = doc.y;
    }
  } else {
    y = note(doc, t.noneOverdue, y);
  }

  /* ── Assets ─────────────────────────────────────────────────────── */
  y += 16;
  y = ensure(doc, y, 110);
  y = heading(doc, t.assetsTitle, y);
  if (r.assets.length) {
    y = table(doc, y, r.assets, [
      { header: t.colAsset, width: 170, bold: true, value: (a) => a.name },
      { header: t.colCriticality, width: 70, value: (a) => t.criticality[a.criticality] ?? a.criticality },
      { header: t.colRisk, width: 80, value: (a) => `${t.priority[a.priority]} (${a.score})`, color: (a) => PRIORITY_COLOR[a.priority] },
      { header: t.colFindings, width: 60, align: 'right', value: (a) => String(a.findings) },
      { header: 'KEV', width: 50, align: 'right', value: (a) => String(a.kev), color: (a) => (a.kev ? C.critical : undefined) },
      { header: t.colOverdue, width: W - 430, align: 'right', value: (a) => String(a.overdue), color: (a) => (a.overdue ? C.high : undefined) },
    ]);
  } else {
    y = note(doc, t.noneOpen, y);
  }

  /* ── Accepted risks ─────────────────────────────────────────────── */
  y += 16;
  y = ensure(doc, y, 80);
  y = heading(doc, t.acceptedTitle, y, t.acceptedSub(s.accepted, s.falsePositives));
  if (r.accepted.length) {
    y = table(doc, y, r.accepted, [
      { header: t.colVuln, width: 100, bold: true, value: (a) => a.vulnId },
      { header: t.colAsset, width: 110, value: (a) => a.asset },
      { header: t.colUntil, width: 65, value: (a) => a.until ?? '-' },
      { header: t.colJustification, width: W - 275, value: (a) => a.note ?? '-' },
    ]);
  } else {
    y = note(doc, t.noneAccepted, y);
  }

  /* ── Inventory and SLA policy ───────────────────────────────────── */
  y += 16;
  y = ensure(doc, y, 120);
  y = heading(doc, t.inventoryTitle, y);
  const inv = r.inventory;
  const invTiles: Tile[] = [
    [t.invAssets, String(inv.assets), t.invCrit(inv.byCriticality)],
    [t.invAgents, String(inv.withAgent), t.invReporting(inv.agentsReporting)],
    [t.invRepos, String(inv.repositories)],
    [t.invContainers, String(inv.containers)],
  ];
  y = tiles(doc, invTiles, y);
  y += 12;
  doc.font('Helvetica').fontSize(8.5).fillColor(C.text).text(txt(t.policyLine(r.policy)), M, y, { width: W });
  y = doc.y + 14;

  /* ── Method ─────────────────────────────────────────────────────── */
  y = ensure(doc, y, 70);
  doc.moveTo(M, y).lineTo(M + W, y).lineWidth(0.5).strokeColor(C.rule).stroke();
  y += 8;
  doc.font('Helvetica-Bold').fontSize(8).fillColor(C.muted).text(txt(t.methodTitle), M, y, { width: W });
  doc.font('Helvetica').fontSize(7.5).fillColor(C.muted).text(txt(t.method), M, doc.y + 2, { width: W });

  /* ── Footer on every page ───────────────────────────────────────── */
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    /* The footer sits in the bottom margin: without this pdfkit would
       start a new page for it. */
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(7).fillColor(C.faint);
    doc.text(txt(`${r.tenant.name} · ${t.title} ${t.monthName(r.month)} · ${t.confidential}`), M, A4.h - 28, { width: W / 2 + 60, lineBreak: false });
    doc.text(txt(t.page(i + 1, range.count)), M + W / 2, A4.h - 28, { width: W / 2, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

/* ── Drawing helpers ─────────────────────────────────────────────── */

function ensure(doc: Doc, y: number, needed: number): number {
  if (y + needed <= BOTTOM) return y;
  doc.addPage();
  return M;
}

function heading(doc: Doc, title: string, y: number, sub?: string): number {
  doc.rect(M, y + 1, 3, 11).fill(C.accent);
  doc.font('Helvetica-Bold').fontSize(11.5).fillColor(C.ink).text(pdfSafe(title), M + 9, y, { width: W - 9 });
  let next = doc.y + 2;
  if (sub) {
    doc.font('Helvetica').fontSize(8).fillColor(C.muted).text(pdfSafe(sub), M + 9, next, { width: W - 9 });
    next = doc.y + 2;
  }
  return next + 6;
}

function note(doc: Doc, text: string, y: number): number {
  doc.font('Helvetica-Oblique').fontSize(9).fillColor(C.muted).text(pdfSafe(text), M, y, { width: W });
  return doc.y + 4;
}

/* [label, value, sub line, value colour, sub colour] */
type Tile = [string, string, string?, string?, string?];

function tiles(doc: Doc, items: Tile[], y: number): number {
  const gap = 8;
  const w = (W - gap * (items.length - 1)) / items.length;
  const h = 58;
  items.forEach(([label, value, sub, valueColor, subColor], i) => {
    const x = M + i * (w + gap);
    doc.roundedRect(x, y, w, h, 4).fill(C.band);
    doc.font('Helvetica').fontSize(7.5).fillColor(C.muted).text(pdfSafe(label.toUpperCase()), x + 9, y + 8, { width: w - 18, lineBreak: false, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(19).fillColor(valueColor ?? C.ink).text(pdfSafe(value), x + 9, y + 20, { width: w - 18, lineBreak: false });
    if (sub) doc.font('Helvetica').fontSize(7.5).fillColor(subColor ?? C.muted).text(pdfSafe(sub), x + 9, y + 43, { width: w - 18, lineBreak: false, ellipsis: true });
  });
  return y + h;
}

function trendChart(doc: Doc, r: MonthlyReport, t: ReportText, y: number): number {
  const points = r.trend;
  const chartH = 110;
  const labelW = 0;
  const n = Math.max(1, points.length);
  const slot = (W - labelW) / n;
  const barW = Math.min(46, slot * 0.5);
  const max = Math.max(1, ...points.map((p) => p.open));
  const base = y + chartH;
  /* Light guide lines at 0, 50% and 100% of the scale. */
  for (const f of [0, 0.5, 1]) {
    const gy = base - f * (chartH - 16);
    doc.moveTo(M, gy).lineTo(M + W, gy).lineWidth(0.4).strokeColor(C.rule).stroke();
  }
  points.forEach((p, i) => {
    const cx = M + labelW + slot * i + slot / 2;
    const h = (p.open / max) * (chartH - 16);
    const current = p.month === r.month;
    doc.rect(cx - barW / 2, base - h, barW, Math.max(h, 0.5)).fill(current ? C.accent : '#94A3B8');
    if (p.kev) {
      const kh = (p.kev / max) * (chartH - 16);
      doc.rect(cx - barW / 2, base - kh, barW, Math.max(kh, 1.5)).fill(C.critical);
    }
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(C.ink).text(String(p.open), cx - 30, base - h - 12, { width: 60, align: 'center', lineBreak: false });
    doc.font(current ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(current ? C.ink : C.muted)
      .text(pdfSafe(t.shortMonth(p.month)), cx - 40, base + 5, { width: 80, align: 'center', lineBreak: false });
    doc.font('Helvetica').fontSize(7).fillColor(C.muted)
      .text(pdfSafe(`+${p.appeared} / -${p.resolved}`), cx - 40, base + 16, { width: 80, align: 'center', lineBreak: false });
  });
  const ly = base + 30;
  let x = M;
  doc.font('Helvetica').fontSize(7.5);
  for (const [color, label] of [['#94A3B8', t.legendOpen], [C.critical, t.legendKev], [null, t.legendFlow]] as const) {
    if (color) doc.rect(x, ly + 1, 7, 7).fill(color);
    const lx = color ? x + 11 : x;
    doc.fillColor(C.muted).text(pdfSafe(label), lx, ly, { lineBreak: false });
    x = lx + doc.widthOfString(pdfSafe(label)) + 16;
  }
  return ly + 14;
}

function table<T>(doc: Doc, y: number, rows: T[], cols: Column<T>[]): number {
  const pad = 4;
  const drawHeader = (top: number) => {
    doc.rect(M, top, W, 16).fill(C.ink);
    let x = M;
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#FFFFFF');
    for (const c of cols) {
      doc.text(pdfSafe(c.header), x + pad, top + 4.5, { width: c.width - 2 * pad, align: c.align ?? 'left', lineBreak: false, ellipsis: true });
      x += c.width;
    }
    return top + 16;
  };
  y = drawHeader(ensure(doc, y, 40));
  rows.forEach((row, i) => {
    doc.fontSize(8);
    const heights = cols.map((c) => {
      doc.font(c.bold ? 'Helvetica-Bold' : 'Helvetica');
      return doc.heightOfString(pdfSafe(c.value(row)), { width: c.width - 2 * pad });
    });
    const h = Math.min(40, Math.max(...heights)) + 2 * pad;
    if (y + h > BOTTOM) {
      doc.addPage();
      y = drawHeader(M);
    }
    if (i % 2 === 1) doc.rect(M, y, W, h).fill('#F9FAFB');
    let x = M;
    for (const c of cols) {
      doc.font(c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(c.color?.(row) ?? C.text)
        .text(pdfSafe(c.value(row)), x + pad, y + pad, { width: c.width - 2 * pad, height: h - 2 * pad + 1, align: c.align ?? 'left', ellipsis: true });
      x += c.width;
    }
    doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.4).strokeColor(C.rule).stroke();
    y += h;
  });
  return y;
}

function techLine(f: ReportFinding, t: ReportText): string {
  const tech = [f.technology, f.version].filter(Boolean).join(' ');
  if (!tech) return '-';
  return f.fixedIn ? `${tech} -> ${f.fixedIn}` : `${tech} (${t.noFix})`;
}

function signal(f: ReportFinding, t: ReportText): string {
  const parts: string[] = [];
  if (f.vulnId.startsWith('EOL-')) parts.push(t.eolSignal);
  if (f.vulnId.startsWith('EXT-')) parts.push(t.externalSignal);
  if (f.kev) parts.push('KEV');
  if (typeof f.epss === 'number') parts.push(`EPSS ${f.epss >= 0.1 ? Math.round(f.epss * 100) : (f.epss * 100).toFixed(1)}%`);
  if (typeof f.cvss === 'number') parts.push(`CVSS ${f.cvss.toFixed(1)}`);
  return parts.join('\n') || '-';
}

function due(f: ReportFinding, t: ReportText): string {
  if (f.daysLeft === null) return t.noSla;
  return f.daysLeft < 0 ? t.lateBy(-f.daysLeft) : t.inDays(f.daysLeft);
}
