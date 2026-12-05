/* Wording of the monthly report, in the company's language. */

import type { MonthlyReport } from './monthly';
import type { SlaPolicy } from '../vuln/sla';

const MONTHS = {
  es: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};

const num = (lang: 'en' | 'es', n: number) => n.toLocaleString(lang === 'es' ? 'es-ES' : 'en-GB', { maximumFractionDigits: 1 });
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

function split(month: string): [number, number] {
  const [y, m] = month.split('-').map(Number);
  return [y, m];
}

export function reportLabels(lang: 'en' | 'es') {
  const es = lang === 'es';
  const n = (v: number) => num(lang, v);
  const days = (v: number) => (es ? `${n(v)} ${plural(v, 'día', 'días')}` : `${n(v)} ${plural(v, 'day', 'days')}`);
  const policyText = (p: SlaPolicy) => {
    const part = (label: string, d: number | null) => `${label} ${d === null ? (es ? 'sin plazo' : 'no deadline') : days(d)}`;
    return es
      ? [part('KEV', p.kev), part('crítica', p.critical), part('alta', p.high), part('media', p.medium), part('baja', p.low)].join(' · ')
      : [part('KEV', p.kev), part('critical', p.critical), part('high', p.high), part('medium', p.medium), part('low', p.low)].join(' · ');
  };

  return {
    title: es ? 'Informe mensual de riesgo' : 'Monthly risk report',
    generated: es ? 'generado el' : 'generated on',
    confidential: es ? 'Confidencial' : 'Confidential',
    monthName: (month: string) => {
      const [y, m] = split(month);
      return `${MONTHS[lang][m - 1]} ${y}`;
    },
    shortMonth: (month: string) => {
      const [y, m] = split(month);
      return `${MONTHS[lang][m - 1].slice(0, 3)} ${String(y).slice(2)}`;
    },
    date: (d: Date, tz: string) => d.toLocaleDateString(es ? 'es-ES' : 'en-GB', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' }),
    partial: (d: string) => (es ? `mes en curso, datos al ${d}` : `month in progress, data as of ${d}`),
    page: (i: number, total: number) => (es ? `Página ${i} de ${total}` : `Page ${i} of ${total}`),
    days,
    inDays: (v: number) => (es ? `en ${days(v)}` : `in ${days(v)}`),
    lateBy: (v: number) => (es ? `vencida hace ${days(v)}` : `${days(v)} overdue`),
    noSla: es ? 'sin plazo' : 'no deadline',
    noFix: es ? 'sin parche' : 'no fix yet',
    eolSignal: es ? 'Sin soporte' : 'End of life',
    externalSignal: es ? 'Expuesto en internet' : 'Internet-facing',
    noOwner: es ? 'sin asignar' : 'unassigned',
    andMore: (v: number) => (es ? `… y ${v} más fuera de plazo.` : `… and ${v} more past the deadline.`),

    kpiOpen: es ? 'Abiertas' : 'Open',
    vsPrevious: (d: number) => (d === 0 ? (es ? 'igual que el mes anterior' : 'same as last month') : es ? `${d > 0 ? '+' : ''}${d} vs. mes anterior` : `${d > 0 ? '+' : ''}${d} vs. last month`),
    firstMonthSub: es ? 'primer mes con datos' : 'first month with data',
    kpiCritical: es ? 'Prioridad crítica' : 'Critical priority',
    kpiHighSub: (v: number) => (es ? `+ ${v} de prioridad alta` : `+ ${v} high priority`),
    kpiKev: es ? 'Explotadas (KEV)' : 'Exploited (KEV)',
    kpiKevSub: es ? 'catálogo CISA' : 'CISA catalog',
    kpiOverdue: es ? 'Fuera de SLA' : 'Past the SLA',
    kpiWithinSla: (v: number) => (es ? `${n(v)}% dentro de plazo` : `${n(v)}% within the SLA`),
    kpiAppeared: es ? 'Nuevas' : 'New',
    kpiResolved: es ? 'Corregidas' : 'Fixed',
    inMonth: es ? 'en el mes' : 'this month',
    kpiOnTime: es ? 'Corregidas a tiempo' : 'Fixed on time',
    kpiOnTimeSub: es ? 'dentro del SLA' : 'within the SLA',
    kpiMttr: es ? 'Tiempo medio' : 'Mean time to fix',
    kpiMttrSub: es ? 'de detección a corrección' : 'from detection to fix',

    byPriorityTitle: es ? 'Vulnerabilidades abiertas por prioridad' : 'Open vulnerabilities by priority',
    priority: es
      ? { critical: 'Crítica', high: 'Alta', medium: 'Media', low: 'Baja' }
      : { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' },
    criticality: (es ? { high: 'Alta', medium: 'Media', low: 'Baja' } : { high: 'High', medium: 'Medium', low: 'Low' }) as Record<string, string>,
    assetsAffected: (v: number) => (es ? `${v} ${plural(v, 'activo afectado', 'activos afectados')}` : `${v} ${plural(v, 'asset affected', 'assets affected')}`),
    unassigned: (v: number) => (es ? `${v} sin responsable` : `${v} without an owner`),

    trendTitle: es ? 'Evolución de los últimos meses' : 'Trend over the last months',
    legendOpen: es ? 'Abiertas al cierre del mes' : 'Open at month end',
    legendKev: es ? 'de ellas, explotadas (KEV)' : 'of which exploited (KEV)',
    legendFlow: es ? '+nuevas / -corregidas en el mes' : '+new / -fixed in the month',

    readingTitle: es ? 'Lectura del mes' : 'The month in brief',
    reading: (r: MonthlyReport): string[] => readingLines(r, lang),

    topTitle: es ? 'Las 10 vulnerabilidades a corregir primero' : 'The 10 vulnerabilities to fix first',
    topSub: es
      ? 'Ordenadas por riesgo: probabilidad de explotación (KEV, EPSS), impacto (CVSS) y criticidad del activo.'
      : 'Ranked by risk: likelihood of exploitation (KEV, EPSS), impact (CVSS) and criticality of the asset.',
    colVuln: es ? 'Vulnerabilidad' : 'Vulnerability',
    colAsset: es ? 'Activo' : 'Asset',
    colTech: es ? 'Versión -> parche' : 'Version -> fix',
    colPriority: es ? 'Prioridad' : 'Priority',
    colSignal: es ? 'Señales' : 'Signals',
    colOwner: es ? 'Responsable' : 'Owner',
    colDue: es ? 'Plazo SLA' : 'SLA',
    colFirstSeen: es ? 'Detectada' : 'Detected',
    colLate: es ? 'Atraso' : 'Overdue by',
    colCriticality: es ? 'Criticidad' : 'Criticality',
    colRisk: es ? 'Riesgo' : 'Risk',
    colFindings: es ? 'Abiertas' : 'Open',
    colOverdue: es ? 'Fuera de SLA' : 'Past SLA',
    colUntil: es ? 'Hasta' : 'Until',
    colJustification: es ? 'Justificación' : 'Justification',

    overdueTitle: es ? 'Fuera del plazo de remediación' : 'Past the remediation deadline',
    overdueSub: (p: SlaPolicy) => (es ? `Plazos de la empresa: ${policyText(p)}.` : `Company deadlines: ${policyText(p)}.`),
    noneOverdue: es ? 'Ninguna vulnerabilidad abierta está fuera de plazo.' : 'No open vulnerability is past its deadline.',
    noneOpen: es ? 'No hay vulnerabilidades abiertas.' : 'There are no open vulnerabilities.',

    assetsTitle: es ? 'Activos más expuestos' : 'Most exposed assets',
    acceptedTitle: es ? 'Riesgos aceptados' : 'Accepted risks',
    acceptedSub: (accepted: number, fp: number) => (es
      ? `${accepted} ${plural(accepted, 'riesgo aceptado vigente', 'riesgos aceptados vigentes')} · ${fp} ${plural(fp, 'marcada', 'marcadas')} como falso positivo (no cuentan en este informe).`
      : `${accepted} accepted ${plural(accepted, 'risk', 'risks')} in force · ${fp} marked as false ${plural(fp, 'positive', 'positives')} (left out of this report).`),
    noneAccepted: es ? 'No hay riesgos aceptados vigentes.' : 'No accepted risks in force.',

    inventoryTitle: es ? 'Cobertura del inventario' : 'Inventory coverage',
    invAssets: es ? 'Activos' : 'Assets',
    invCrit: (c: Record<string, number>) => (es ? `${c.high} alta · ${c.medium} media · ${c.low} baja` : `${c.high} high · ${c.medium} medium · ${c.low} low`),
    invAgents: es ? 'Con agente' : 'With an agent',
    invReporting: (v: number) => (es ? `${v} reportaron en 7 días` : `${v} reported in 7 days`),
    invRepos: es ? 'Repositorios' : 'Repositories',
    invContainers: es ? 'Contenedores' : 'Containers',
    policyLine: (p: SlaPolicy) => (es ? `Política de SLA: ${policyText(p)}.` : `SLA policy: ${policyText(p)}.`),

    methodTitle: es ? 'Cómo se calcula' : 'How it is calculated',
    method: es
      ? 'Las vulnerabilidades salen de los paquetes que reportan los agentes, las dependencias y alertas de Dependabot de los repositorios, y las noticias cuyo CVE afecta a la versión instalada. Riesgo (0-100) = impacto (CVSS) x probabilidad de explotación (KEV de CISA, EPSS de FIRST) x criticidad del activo. Los meses anteriores se reconstruyen con la fecha de detección y de corrección de cada vulnerabilidad; la prioridad y el estado (riesgo aceptado, falso positivo) son los de hoy. "Corregida" = los escaneos dejaron de verla en el activo.'
      : 'Vulnerabilities come from the packages reported by the agents, the dependencies and Dependabot alerts of the repositories, and the news whose CVE affects the installed version. Risk (0-100) = impact (CVSS) x likelihood of exploitation (CISA KEV, FIRST EPSS) x criticality of the asset. Earlier months are rebuilt from the date each vulnerability was detected and fixed; priority and status (accepted risk, false positive) are today\'s. "Fixed" = the scans no longer see it on the asset.',
    noun: es ? { one: 'vulnerabilidad', many: 'vulnerabilidades' } : { one: 'vulnerability', many: 'vulnerabilities' },
  };
}

export type ReportText = ReturnType<typeof reportLabels>;

const joinEs = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`);
const joinEn = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/* Three to five plain sentences a manager can read in ten seconds. */
function readingLines(r: MonthlyReport, lang: 'en' | 'es'): string[] {
  const es = lang === 'es';
  const s = r.summary;
  const lines: string[] = [];
  const v = (n: number) => (es ? plural(n, 'vulnerabilidad', 'vulnerabilidades') : plural(n, 'vulnerability', 'vulnerabilities'));
  const d = s.open - s.previousOpen;
  if (s.firstMonth) lines.push(es ? `Es el primer mes con datos: hay ${s.open} ${v(s.open)} ${plural(s.open, 'abierta', 'abiertas')} en ${s.assetsAffected} ${plural(s.assetsAffected, 'activo', 'activos')}.` : `This is the first month with data: ${s.open} open ${v(s.open)} on ${s.assetsAffected} ${plural(s.assetsAffected, 'asset', 'assets')}.`);
  else if (d < 0) lines.push(es ? `Las vulnerabilidades abiertas bajaron de ${s.previousOpen} a ${s.open} (${d}).` : `Open vulnerabilities went down from ${s.previousOpen} to ${s.open} (${d}).`);
  else if (d > 0) lines.push(es ? `Las vulnerabilidades abiertas subieron de ${s.previousOpen} a ${s.open} (+${d}).` : `Open vulnerabilities went up from ${s.previousOpen} to ${s.open} (+${d}).`);
  else lines.push(es ? `Las vulnerabilidades abiertas se mantienen en ${s.open}.` : `Open vulnerabilities stay at ${s.open}.`);
  lines.push(es
    ? `En el mes ${plural(s.appeared, 'apareció', 'aparecieron')} ${s.appeared} ${plural(s.appeared, 'vulnerabilidad nueva', 'vulnerabilidades nuevas')} y se ${plural(s.resolved, 'corrigió', 'corrigieron')} ${s.resolved}${s.mttrDays !== null ? `, en ${num(lang, s.mttrDays)} días de media` : ''}.`
    : `${s.appeared} new ${v(s.appeared)} appeared this month and ${s.resolved} were fixed${s.mttrDays !== null ? `, in ${num(lang, s.mttrDays)} days on average` : ''}.`);
  if (s.kev) {
    const names = s.kevAssets.slice(0, 3);
    const rest = s.kevAssets.length - names.length;
    const list = (es ? joinEs : joinEn)(names) + (rest > 0 ? (es ? ` y ${rest} más` : ` and ${rest} more`) : '');
    const where = names.length ? (es ? ` en ${list}` : ` on ${list}`) : '';
    lines.push(es
      ? `${s.kev} ${v(s.kev)} ${plural(s.kev, 'está', 'están')} siendo ${plural(s.kev, 'explotada', 'explotadas')} activamente según CISA${where}: son lo primero a corregir.`
      : `${s.kev} ${v(s.kev)} ${plural(s.kev, 'is', 'are')} being actively exploited according to CISA${where}: fix ${plural(s.kev, 'it', 'them')} first.`);
  } else {
    lines.push(es ? 'Ninguna vulnerabilidad abierta figura en el catálogo de explotadas de CISA (KEV).' : "No open vulnerability is in CISA's catalog of exploited vulnerabilities (KEV).");
  }
  if (s.overdue) {
    lines.push(es
      ? `${s.overdue} ${plural(s.overdue, 'está', 'están')} fuera del plazo de remediación${s.withinSla !== null ? ` (${num(lang, s.withinSla)}% dentro de plazo)` : ''}${s.unassigned ? ` y ${s.unassigned} no ${plural(s.unassigned, 'tiene', 'tienen')} responsable` : ''}.`
      : `${s.overdue} ${plural(s.overdue, 'is', 'are')} past the remediation deadline${s.withinSla !== null ? ` (${num(lang, s.withinSla)}% within the SLA)` : ''}${s.unassigned ? ` and ${s.unassigned} ${plural(s.unassigned, 'has', 'have')} no owner` : ''}.`);
  } else if (s.open) {
    lines.push(es ? 'Todas las vulnerabilidades abiertas están dentro del plazo de remediación.' : 'Every open vulnerability is within its remediation deadline.');
  }
  if (r.assets[0]) {
    const a = r.assets[0];
    lines.push(es ? `El activo más expuesto es ${a.name}, con ${a.findings} ${plural(a.findings, 'vulnerabilidad abierta', 'vulnerabilidades abiertas')}.` : `The most exposed asset is ${a.name}, with ${a.findings} open ${v(a.findings)}.`);
  }
  return lines;
}
