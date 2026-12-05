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

import { cpeOf, purlOf } from '../services/sbom/cyclonedx';
import { cycleOf, isEol, parseCycles, upgradeTarget } from '../services/vuln/eol';

describe('SBOM identifiers', () => {
  it('builds package URLs from distro packages and repository dependencies', () => {
    expect(purlOf('Debian:13|openssl', '3.5.1-1')).toBe('pkg:deb/debian/openssl@3.5.1-1?distro=debian-13');
    expect(purlOf('Ubuntu:24.04:LTS|openssh', '1:9.6p1-3ubuntu13')).toBe('pkg:deb/ubuntu/openssh@1%3A9.6p1-3ubuntu13?distro=ubuntu-24.04');
    expect(purlOf('Alpine:v3.20|busybox', '1.36.1-r29')).toBe('pkg:apk/alpine/busybox@1.36.1-r29?distro=alpine-3.20');
    expect(purlOf('npm|express|4.17.1', null)).toBe('pkg:npm/express@4.17.1');
    expect(purlOf('npm|@angular/core|17.0.0', '17.0.0')).toBe('pkg:npm/%40angular/core@17.0.0');
    expect(purlOf('PyPI|Django_Rest|3.0', '3.0')).toBe('pkg:pypi/django-rest@3.0');
    expect(purlOf('Maven|org.springframework.boot:spring-boot|3.1.0', '3.1.0')).toBe('pkg:maven/org.springframework.boot/spring-boot@3.1.0');
    expect(purlOf('Go|github.com/gin-gonic/gin|1.9.1', '1.9.1')).toBe('pkg:golang/github.com/gin-gonic/gin@1.9.1');
    expect([purlOf(null, '1'), purlOf('Weird|x', '1'), purlOf('npm|', '1')]).toEqual([null, null, null]);
  });

  it('builds a CPE from a stack row\'s vendor:product', () => {
    expect(cpeOf('f5:nginx', '1.24.0')).toBe('cpe:2.3:a:f5:nginx:1.24.0:*:*:*:*:*:*:*');
    expect(cpeOf('f5:nginx', null)).toBe('cpe:2.3:a:f5:nginx:*:*:*:*:*:*:*:*');
    expect([cpeOf('nginx', '1'), cpeOf(null, '1')]).toEqual([null, null]);
  });
});

describe('end of life', () => {
  const node = parseCycles([
    { cycle: '24', eol: '2028-04-30', latest: '24.23.0' },
    { cycle: '22', eol: '2027-04-30', latest: '22.22.0' },
    { cycle: '20', eol: '2026-04-30', latest: '20.20.2' },
    { cycle: 'bad' },
  ]);
  const php = parseCycles([{ cycle: '8.4', eol: '2028-12-31', latest: '8.4.28' }, { cycle: '8.1', eol: true, latest: '8.1.31' }]);

  it('finds the release cycle of a version', () => {
    expect(cycleOf('20.20.2', node)?.cycle).toBe('20');
    expect(cycleOf('v22.1.0', node)?.cycle).toBe('22');
    expect(cycleOf('8.1.2-1+deb12u1', php)?.cycle).toBe('8.1');
    expect([cycleOf('18.0.0', node), cycleOf(null, node), cycleOf('latest', node)]).toEqual([null, null, null]);
  });

  it('says what is past its end of life and the smallest upgrade', () => {
    expect(isEol(cycleOf('20.1', node)!, '2026-12-05')).toBe(true);
    expect(isEol(cycleOf('22.1', node)!, '2026-12-05')).toBe(false);
    expect(isEol(php[1], '2020-01-01')).toBe(true);
    expect(upgradeTarget(node, '2026-12-05')?.latest).toBe('22.22.0');
    expect(() => parseCycles({ message: 'not found' })).toThrow();
  });
});
