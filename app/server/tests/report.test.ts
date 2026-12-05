import { describe, expect, it } from 'vitest';
import { monthRange, monthOf, parseMonth, shiftMonth } from '../services/report/monthly';
import { pdfSafe } from '../services/report/pdf';
import { dueReportMonth, reportFilename } from '../useCases/sendMonthlyReports';

describe('monthly report calendar', () => {
  it('parses and shifts months', () => {
    expect(parseMonth('2026-11')).toEqual({ year: 2026, month: 11 });
    expect([parseMonth('2026-13'), parseMonth('26-01'), parseMonth(7)]).toEqual([null, null, null]);
    expect(shiftMonth({ year: 2026, month: 1 }, -1)).toEqual({ year: 2025, month: 12 });
    expect(shiftMonth({ year: 2026, month: 12 }, 1)).toEqual({ year: 2027, month: 1 });
  });

  it('cuts months at midnight in the company time zone', () => {
    const r = monthRange({ year: 2026, month: 11 }, 'Europe/Madrid');
    expect(r.start.toISOString()).toBe('2026-10-31T23:00:00.000Z');
    expect(r.end.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    /* 23:30 UTC on 30 November is already December in Madrid. */
    expect(monthOf(new Date('2026-11-30T23:30:00Z'), 'Europe/Madrid')).toEqual({ year: 2026, month: 12 });
    expect(monthOf(new Date('2026-12-01T02:00:00Z'), 'America/Argentina/Buenos_Aires')).toEqual({ year: 2026, month: 11 });
  });

  it('makes last month due from 08:00 on the 1st', () => {
    expect(dueReportMonth(new Date('2026-12-01T06:59:00Z'), 'Europe/Madrid')).toBeNull();
    expect(dueReportMonth(new Date('2026-12-01T07:00:00Z'), 'Europe/Madrid')).toEqual({ year: 2026, month: 11 });
    expect(dueReportMonth(new Date('2026-12-15T07:00:00Z'), 'Europe/Madrid')).toEqual({ year: 2026, month: 11 });
  });

  it('names the file and keeps the PDF text in the built-in fonts', () => {
    expect(reportFilename('Hacker-Do', '2026-11', 'es')).toBe('Informe-riesgo-Hacker-Do-2026-11.pdf');
    expect(reportFilename('C.UNIX Señal', '2026-11', 'en')).toBe('Risk-report-C-UNIX-Senal-2026-11.pdf');
    expect(pdfSafe('Riesgo ≥ 70 → crítica · día € 日本')).toBe('Riesgo >= 70 -> crítica · día € ??');
  });
});
