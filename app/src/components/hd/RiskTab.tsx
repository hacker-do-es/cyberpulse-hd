import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Flame, Gauge, RefreshCw, Search, Siren, Target } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { riskApi, type AssetRiskRow, type RiskFinding, type RiskOverview, type RiskPriority } from '@/services/hdApi';
import { useAuth, useCan } from '@/lib/auth';
import { timeAgo } from '@/lib/dateUtils';
import { tr, useI18n } from '@/lib/i18n';
import { Badge, EmptyState, PageHeader, Panel } from './ui';
import { notifyError } from './helpers';

/* Risk: every known vulnerability on the company's assets (agent packages,
   repository dependencies, Dependabot, confirmed news), ranked by how
   likely it is to be exploited (CISA KEV, FIRST EPSS), its CVSS and the
   asset's criticality. Recomputed hourly; KEV/EPSS refreshed daily. */

const PRIORITIES: RiskPriority[] = ['critical', 'high', 'medium', 'low'];

function sqlUtc(ts: string | null): Date | null {
  if (!ts) return null;
  const d = new Date(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function priorityLabel(p: RiskPriority): string {
  return p === 'critical' ? tr('Critical') : p === 'high' ? tr('High') : p === 'medium' ? tr('Medium') : tr('Low');
}

function priorityTone(p: RiskPriority): 'bad' | 'warn' | 'neutral' | 'accent' {
  return p === 'critical' || p === 'high' ? 'bad' : p === 'medium' ? 'warn' : 'neutral';
}

function criticalityLabel(c: string): string {
  return c === 'high' ? tr('High') : c === 'medium' ? tr('Medium') : tr('Low');
}

function pct(epss: number | null): string {
  if (epss === null || epss === undefined) return '—';
  const v = epss * 100;
  return `${v >= 10 ? Math.round(v) : v >= 1 ? v.toFixed(1) : v.toFixed(2)}%`;
}

const SOURCE_LABEL: Record<string, string> = { osv: 'OSV', dependabot: 'Dependabot', news: 'News' };

function ScoreBar({ score, priority }: { score: number; priority: RiskPriority }) {
  const color = priority === 'critical' ? 'bg-critical' : priority === 'high' ? 'bg-high' : priority === 'medium' ? 'bg-medium' : 'bg-low';
  return (
    <div className="flex items-center gap-2 min-w-[110px]">
      <div className="h-1.5 w-16 rounded bg-bg-elevated overflow-hidden" aria-hidden>
        <div className={`h-full ${color}`} style={{ width: `${Math.max(4, score)}%` }} />
      </div>
      <span className="font-jetbrains text-xs text-text-primary w-6 text-right">{score}</span>
    </div>
  );
}

function KevBadge({ f }: { f: Pick<RiskFinding, 'kev' | 'kevDue' | 'kevRansomware'> }) {
  if (!f.kev) return null;
  const title = [tr('In CISA\'s catalog of actively exploited vulnerabilities'), f.kevDue ? tr('CISA due date: {date}', { date: f.kevDue }) : ''].filter(Boolean).join(' · ');
  return (
    <span title={title} className="inline-flex items-center gap-1">
      <Badge tone="bad"><Flame size={10} /> KEV</Badge>
      {f.kevRansomware && <Badge tone="bad">{tr('Ransomware')}</Badge>}
    </span>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: number | string; sub?: string; tone?: 'bad' | 'warn' }) {
  const color = tone === 'bad' ? 'text-critical' : tone === 'warn' ? 'text-medium' : 'text-text-primary';
  return (
    <div className="bg-bg-card border border-border-default rounded-xl px-4 py-3">
      <div className="text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary">{label}</div>
      <div className={`mt-1 font-rajdhani text-3xl font-bold leading-none ${color}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-text-tertiary">{sub}</div>}
    </div>
  );
}

function FindingsTable({ findings, showAsset }: { findings: RiskFinding[]; showAsset: boolean }) {
  useI18n();
  return (
    <div className="overflow-x-auto border border-border-default rounded-lg">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
            <th className="px-3 py-2 font-medium">{tr('Risk')}</th>
            <th className="px-3 py-2 font-medium">{tr('Vulnerability')}</th>
            {showAsset && <th className="px-3 py-2 font-medium">{tr('Asset')}</th>}
            <th className="px-3 py-2 font-medium">{tr('Affected')}</th>
            <th className="px-3 py-2 font-medium" title={tr('Probability of exploitation in the next 30 days (FIRST EPSS)')}>EPSS</th>
            <th className="px-3 py-2 font-medium">CVSS</th>
            <th className="px-3 py-2 font-medium">{tr('Source')}</th>
            <th className="px-3 py-2 font-medium">{tr('Since')}</th>
          </tr>
        </thead>
        <tbody>
          {findings.map((f) => {
            const since = sqlUtc(f.firstSeenAt);
            return (
              <tr key={f.id} className="border-t border-border-default align-top">
                <td className="px-3 py-2">
                  <ScoreBar score={f.score} priority={f.priority} />
                  <div className="mt-1"><Badge tone={priorityTone(f.priority)}>{priorityLabel(f.priority)}</Badge></div>
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5 font-jetbrains text-text-primary">
                    {f.vulnId}
                    {f.url && <a href={f.url} target="_blank" rel="noopener noreferrer" className="text-text-tertiary hover:text-accent" aria-label={tr('Open {id}', { id: f.vulnId })}><ExternalLink size={12} /></a>}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1"><KevBadge f={f} /></div>
                </td>
                {showAsset && (
                  <td className="px-3 py-2">
                    <div className="text-text-primary">{f.assetName}</div>
                    <div className="text-[11px] text-text-tertiary">{tr('Criticality')}: {criticalityLabel(f.assetCriticality)}</div>
                  </td>
                )}
                <td className="px-3 py-2 text-text-secondary">
                  <span className="font-jetbrains">{f.technology ?? '—'}{f.version ? ` ${f.version}` : ''}</span>
                  {f.fixedIn && <div className="text-[11px] text-low">→ {tr('update to {version}', { version: f.fixedIn })}</div>}
                </td>
                <td className="px-3 py-2 font-jetbrains text-xs text-text-secondary" title={f.epssPercentile !== null ? tr('Percentile {p}', { p: pct(f.epssPercentile) }) : ''}>{pct(f.epss)}</td>
                <td className="px-3 py-2 font-jetbrains text-xs text-text-secondary">{f.cvss !== null ? f.cvss.toFixed(1) : '—'}</td>
                <td className="px-3 py-2 text-xs text-text-tertiary">{f.sources.map((s) => tr(SOURCE_LABEL[s] ?? s)).join(' + ')}</td>
                <td className="px-3 py-2 text-xs text-text-tertiary whitespace-nowrap" title={since?.toLocaleString() ?? ''}>{since ? timeAgo(since) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AssetFindings({ assetId }: { assetId: number }) {
  const [list, setList] = useState<RiskFinding[] | null>(null);
  const [total, setTotal] = useState(0);
  useEffect(() => {
    let alive = true;
    riskApi.findings({ assetId }).then((r) => { if (alive) { setList(r.findings); setTotal(r.total); } }).catch(notifyError);
    return () => { alive = false; };
  }, [assetId]);
  return (
    <tr className="border-t border-border-default bg-bg-elevated/30">
      <td colSpan={6} className="px-3 py-3">
        {list === null ? <p className="text-xs text-text-tertiary">{tr('Loading…')}</p> : (
          <>
            <FindingsTable findings={list} showAsset={false} />
            {total > list.length && <p className="mt-2 text-[11px] text-text-tertiary">{tr('Showing the {n} riskiest of {total}.', { n: list.length, total })}</p>}
          </>
        )}
      </td>
    </tr>
  );
}

export default function RiskTab() {
  useI18n();
  const { me } = useAuth();
  const can = useCan();
  const canRefresh = can('inventory.write');
  const [data, setData] = useState<RiskOverview | null>(null);
  const [view, setView] = useState<'assets' | 'findings'>('assets');
  const [priority, setPriority] = useState<RiskPriority | ''>('');
  const [kevOnly, setKevOnly] = useState(false);
  const [q, setQ] = useState('');
  const [findings, setFindings] = useState<{ total: number; list: RiskFinding[] } | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const load = useCallback(async () => {
    try {
      setData(await riskApi.overview());
    } catch (err) {
      notifyError(err);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /* While a recalculation runs, look again every few seconds. */
  useEffect(() => {
    if (!data?.refreshing) return;
    const t = setTimeout(() => void load(), 3000);
    return () => clearTimeout(t);
  }, [data, load]);

  /* The flat list is asked to the server with the filters (it can be long). */
  useEffect(() => {
    if (view !== 'findings') return;
    let alive = true;
    setFindings(null);
    riskApi.findings({ priority: priority || undefined, kev: kevOnly })
      .then((r) => { if (alive) setFindings({ total: r.total, list: r.findings }); })
      .catch(notifyError);
    return () => { alive = false; };
  }, [view, priority, kevOnly, data]);

  const refresh = async () => {
    try {
      await riskApi.refresh();
      toast.success(tr('Recalculating the findings…'));
      setData((d) => (d ? { ...d, refreshing: true } : d));
    } catch (err) {
      notifyError(err);
    }
  };

  const needle = q.trim().toLowerCase();
  const assets = useMemo(() => (data?.assets ?? []).filter((a) =>
    (!priority || a.priority === priority)
    && (!kevOnly || a.kev > 0)
    && (!needle || [a.asset.name, a.asset.hostname, a.asset.ip, a.top?.vulnId, a.top?.technology].some((x) => x?.toLowerCase().includes(needle)))), [data, priority, kevOnly, needle]);
  const flat = useMemo(() => (findings?.list ?? []).filter((f) =>
    !needle || [f.assetName, f.vulnId, f.technology].some((x) => x?.toLowerCase().includes(needle))), [findings, needle]);

  const toggle = (id: number) => setExpanded((e) => { const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const s = data?.summary;
  const intelAt = sqlUtc(data?.intel.updatedAt ?? null);

  return (
    <div className="max-w-6xl mx-auto pb-12 space-y-6">
      <PageHeader
        title={`${me?.activeTenant?.name ?? tr('Company')} · ${tr('Risk')}`}
        subtitle={tr('Every known vulnerability on the company\'s assets, ranked by how likely it is to be exploited (CISA KEV, FIRST EPSS), its CVSS and the criticality of the asset. Start from the top.')}
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Tile label={tr('Critical priority')} value={s?.byPriority.critical ?? '—'} tone={s?.byPriority.critical ? 'bad' : undefined} sub={tr('fix first')} />
        <Tile label={tr('High priority')} value={s?.byPriority.high ?? '—'} tone={s?.byPriority.high ? 'warn' : undefined} />
        <Tile label={tr('Actively exploited (KEV)')} value={s?.kev ?? '—'} tone={s?.kev ? 'bad' : undefined} sub={s ? tr('on {n} assets', { n: s.kevAssets }) : undefined} />
        <Tile label={tr('Open vulnerabilities')} value={s?.findings ?? '—'} sub={s ? tr('on {n} assets', { n: s.assets }) : undefined} />
      </div>

      <Panel
        title={view === 'assets' ? tr('Assets by risk') : tr('Vulnerabilities by risk')}
        icon={view === 'assets' ? <Target size={18} /> : <Gauge size={18} />}
        description={
          data && (data.intel.count
            ? tr('CISA KEV catalog: {n} exploited CVEs · updated {when}.', { n: data.intel.count, when: intelAt ? timeAgo(intelAt) : '—' })
            : tr('Threat intelligence (KEV, EPSS) not downloaded yet: it loads a few minutes after start and every morning.'))
        }
        actions={
          <>
            <div className="flex rounded-md border border-border-default overflow-hidden text-xs">
              {(['assets', 'findings'] as const).map((v) => (
                <button key={v} onClick={() => setView(v)} aria-pressed={view === v}
                  className={`px-3 py-1.5 cursor-pointer ${view === v ? 'bg-accent/15 text-accent' : 'text-text-tertiary hover:text-text-secondary'}`}>
                  {v === 'assets' ? tr('By asset') : tr('By vulnerability')}
                </button>
              ))}
            </div>
            {canRefresh && (
              <Button variant="outline" size="sm" className="border-border-default bg-transparent text-text-secondary" onClick={() => void refresh()} disabled={data?.refreshing}>
                <RefreshCw size={14} className={data?.refreshing ? 'animate-spin' : ''} /> {tr('Recalculate')}
              </Button>
            )}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={tr('Asset, CVE or technology')} className="pl-8 h-8 w-60 bg-bg-elevated border-border-default text-sm" aria-label={tr('Search')} />
          </div>
          <div className="flex flex-wrap gap-1">
            <button onClick={() => setPriority('')} aria-pressed={!priority} className={`px-2.5 py-1 rounded text-xs border cursor-pointer ${!priority ? 'border-accent/40 bg-accent/10 text-accent' : 'border-border-default text-text-tertiary'}`}>{tr('All')}</button>
            {PRIORITIES.map((p) => (
              <button key={p} onClick={() => setPriority(p)} aria-pressed={priority === p} className={`px-2.5 py-1 rounded text-xs border cursor-pointer ${priority === p ? 'border-accent/40 bg-accent/10 text-accent' : 'border-border-default text-text-tertiary'}`}>
                {priorityLabel(p)} {s ? `(${s.byPriority[p]})` : ''}
              </button>
            ))}
          </div>
          <button onClick={() => setKevOnly((v) => !v)} aria-pressed={kevOnly} className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs border cursor-pointer ${kevOnly ? 'border-critical/40 bg-critical/10 text-critical' : 'border-border-default text-text-tertiary'}`}>
            <Siren size={12} /> {tr('Only actively exploited')}
          </button>
        </div>

        {!data ? (
          <p className="text-sm text-text-tertiary">{tr('Loading…')}</p>
        ) : view === 'assets' ? (
          assets.length === 0 ? (
            <EmptyState>{data.summary.findings === 0 ? tr('No known vulnerabilities on the assets. They come from the inventory agents (packages), GitHub repositories and news confirmed against installed versions.') : tr('Nothing matches the filters.')}</EmptyState>
          ) : (
            <div className="overflow-x-auto border border-border-default rounded-lg">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
                    <th className="px-3 py-2 font-medium">{tr('Asset')}</th>
                    <th className="px-3 py-2 font-medium">{tr('Risk')}</th>
                    <th className="px-3 py-2 font-medium">{tr('Vulnerabilities')}</th>
                    <th className="px-3 py-2 font-medium">KEV</th>
                    <th className="px-3 py-2 font-medium">{tr('Worst one')}</th>
                    <th className="px-3 py-2 w-6"><span className="sr-only">{tr('Details')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {assets.map((a: AssetRiskRow) => {
                    const open = expanded.has(a.asset.id);
                    return [
                      <tr key={a.asset.id} className="border-t border-border-default align-top cursor-pointer hover:bg-bg-elevated/40" onClick={() => toggle(a.asset.id)}>
                        <td className="px-3 py-2">
                          <div className="text-text-primary font-medium">{a.asset.name}</div>
                          <div className="text-[11px] text-text-tertiary">
                            {tr('Criticality')}: {criticalityLabel(a.asset.criticality)}
                            {(a.asset.hostname || a.asset.ip) && <span className="font-jetbrains"> · {[a.asset.hostname, a.asset.ip].filter(Boolean).join(' · ')}</span>}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <ScoreBar score={a.score} priority={a.priority} />
                          <div className="mt-1"><Badge tone={priorityTone(a.priority)}>{priorityLabel(a.priority)}</Badge></div>
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap gap-1">
                            {PRIORITIES.filter((p) => a.byPriority[p]).map((p) => <Badge key={p} tone={priorityTone(p)}>{priorityLabel(p)} {a.byPriority[p]}</Badge>)}
                          </div>
                        </td>
                        <td className="px-3 py-2 font-jetbrains text-xs">{a.kev ? <span className="text-critical font-semibold">{a.kev}</span> : <span className="text-text-tertiary">0</span>}</td>
                        <td className="px-3 py-2 text-xs text-text-secondary">
                          {a.top && (
                            <>
                              <span className="font-jetbrains text-text-primary">{a.top.vulnId}</span>
                              {a.top.kev && <span className="ml-1"><Badge tone="bad"><Flame size={10} /> KEV</Badge></span>}
                              <div className="font-jetbrains text-text-tertiary">
                                {a.top.technology ?? ''}{a.top.version ? ` ${a.top.version}` : ''}
                                {a.top.fixedIn && <span className="text-low"> → {a.top.fixedIn}</span>}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="px-3 py-2 text-text-tertiary">
                          <button className="cursor-pointer" aria-expanded={open} aria-label={tr('Show the vulnerabilities of {name}', { name: a.asset.name })} onClick={(e) => { e.stopPropagation(); toggle(a.asset.id); }}>
                            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </button>
                        </td>
                      </tr>,
                      open ? <AssetFindings key={`f-${a.asset.id}`} assetId={a.asset.id} /> : null,
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : findings === null ? (
          <p className="text-sm text-text-tertiary">{tr('Loading…')}</p>
        ) : flat.length === 0 ? (
          <EmptyState>{tr('Nothing matches the filters.')}</EmptyState>
        ) : (
          <>
            <FindingsTable findings={flat} showAsset />
            {findings.total > findings.list.length && <p className="mt-2 text-[11px] text-text-tertiary">{tr('Showing the {n} riskiest of {total}.', { n: findings.list.length, total: findings.total })}</p>}
          </>
        )}

        <details className="mt-4 text-xs text-text-tertiary">
          <summary className="cursor-pointer text-text-secondary">{tr('How the risk is calculated')}</summary>
          <ul className="mt-2 space-y-1 list-disc pl-5">
            <li>{tr('Risk (0-100) = impact (CVSS) × likelihood of exploitation × criticality of the asset (high 1, medium 0.7, low 0.4).')}</li>
            <li>{tr('Likelihood: 1 if CISA lists it as exploited in the wild (KEV); otherwise from EPSS: 50% or more 0.9, 10% 0.7, 1% 0.45, lower 0.25, not scored 0.35.')}</li>
            <li>{tr('Priority: 70 or more critical, 40 high, 20 medium, below low. An exploited (KEV) vulnerability is always at least high, and critical on a critical asset.')}</li>
            <li>{tr('Vulnerabilities come from the agents\' packages and the repositories\' dependencies (OSV), Dependabot alerts and news confirmed against the installed version. Recalculated every hour; KEV and EPSS are refreshed every morning.')}</li>
          </ul>
        </details>
      </Panel>
    </div>
  );
}
