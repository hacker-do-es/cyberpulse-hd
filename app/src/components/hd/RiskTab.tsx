import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlarmClock, ChevronDown, ChevronRight, ClipboardCheck, ExternalLink, FileDown, Flame, Gauge, History, RefreshCw, Search, ShieldOff, Siren, Target, Timer } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  riskApi, type Assignee, type AssetRiskRow, type FindingChange, type FindingEvent, type FindingStatus, type FindingStatusFilter,
  type RiskFinding, type RiskOverview, type RiskPriority, type SlaPolicy,
} from '@/services/hdApi';
import { useAuth, useCan, usePlanHas } from '@/lib/auth';
import { timeAgo } from '@/lib/dateUtils';
import { tr, useI18n } from '@/lib/i18n';
import { Badge, EmptyState, Field, FullPlanNotice, PageHeader, Panel } from './ui';
import { inputCls, notifyError, selectCls } from './helpers';

/* Risk: every known vulnerability on the company's assets (agent packages,
   repository dependencies, Dependabot, confirmed news), ranked by how
   likely it is to be exploited (CISA KEV, FIRST EPSS), its CVSS and the
   asset's criticality. Recomputed hourly; KEV/EPSS refreshed daily. */

const PRIORITIES: RiskPriority[] = ['critical', 'high', 'medium', 'low'];
const STATUSES: FindingStatus[] = ['open', 'in_progress', 'accepted', 'false_positive'];
/* selectCls is full width (forms); the filter bar wants compact ones. */
const filterSelectCls = 'h-8 w-auto rounded-md border border-border-default bg-bg-input px-2 text-xs text-text-primary focus:outline-none focus:ring-2 focus:ring-accent/40';

const HIDE_NOFIX_KEY = 'cyberpulse.risk.hideNoFix';
const STATUS_FILTERS: FindingStatusFilter[] = ['active', 'open', 'in_progress', 'accepted', 'false_positive', 'all'];

function statusLabel(st: FindingStatus | string): string {
  return st === 'open' ? tr('Open') : st === 'in_progress' ? tr('In progress') : st === 'accepted' ? tr('Risk accepted') : st === 'false_positive' ? tr('False positive') : st;
}

function statusFilterLabel(f: FindingStatusFilter): string {
  return f === 'active' ? tr('To fix (open + in progress)') : f === 'all' ? tr('All statuses') : statusLabel(f);
}

function statusTone(st: FindingStatus): 'bad' | 'warn' | 'neutral' | 'accent' | 'ok' {
  return st === 'in_progress' ? 'accent' : st === 'accepted' ? 'warn' : st === 'false_positive' ? 'neutral' : 'bad';
}

type Owners = Map<number, string>;

function ownerName(owners: Owners, id: number | null): string | null {
  return id === null ? null : owners.get(id) ?? `#${id}`;
}

function sqlUtc(ts: string | null): Date | null {
  if (!ts) return null;
  const d = new Date(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/* The last 12 months, newest first, as YYYY-MM (browser time; the server
   uses the company's time zone and refuses a month not started yet). */
function recentMonths(n = 12): string[] {
  const now = new Date();
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
}

function MonthlyReportBar() {
  const { lang } = useI18n();
  const months = useMemo(() => recentMonths(), []);
  const [month, setMonth] = useState(months[0]);
  const label = (m: string) => {
    const [y, mo] = m.split('-').map(Number);
    const text = new Date(y, mo - 1, 1).toLocaleDateString(lang === 'es' ? 'es-ES' : 'en-GB', { month: 'long', year: 'numeric' });
    return m === months[0] ? `${text} (${tr('so far')})` : text;
  };
  return (
    <div className="flex flex-wrap items-center gap-3 border border-border-default rounded-lg px-4 py-3 bg-bg-card">
      <FileDown size={16} className="text-accent shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-sm text-text-primary">{tr('Monthly risk report (PDF)')}</div>
        <div className="text-xs text-text-tertiary">{tr('Summary, trend, top vulnerabilities, SLA and inventory, ready to send to management. Email channels can send it on the 1st of each month.')}</div>
      </div>
      <div className="flex items-center gap-2">
        <div className="w-56">
          <select aria-label={tr('Report month')} className={selectCls} value={month} onChange={(e) => setMonth(e.target.value)}>
            {months.map((m) => <option key={m} value={m}>{label(m)}</option>)}
          </select>
        </div>
        <Button asChild size="sm">
          <a href={riskApi.reportUrl(month)} download>
            <FileDown size={14} /> {tr('Download PDF')}
          </a>
        </Button>
      </div>
    </div>
  );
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

const SOURCE_LABEL: Record<string, string> = { osv: 'OSV', dependabot: 'Dependabot', news: 'News', eol: 'End of life', external: 'External' };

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

/* No vendor fix: updating does not help yet (mitigate or accept). */
function NoFixNote({ f }: { f: Pick<RiskFinding, 'vendorPriority'> }) {
  return (
    <div className="mt-0.5 text-[11px] text-medium" title={tr('The vendor has not released a fix yet: updating does not help. Mitigate it or accept the risk until the patch arrives (the finding closes on its own after the update).')}>
      {tr('No vendor fix yet')}{f.vendorPriority ? ` · ${tr('vendor rates it {p}', { p: vendorPriorityLabel(f.vendorPriority) })}` : ''}
    </div>
  );
}

function vendorPriorityLabel(p: string): string {
  return (p === 'negligible' ? tr('Negligible') : ['critical', 'high', 'medium', 'low'].includes(p) ? priorityLabel(p as RiskPriority) : p).toLowerCase();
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

function SlaBadge({ f }: { f: Pick<RiskFinding, 'slaState' | 'slaDaysLeft' | 'slaDueAt' | 'resolvedAt'> }) {
  if (f.resolvedAt) return <Badge tone="ok">{tr('Resolved')}</Badge>;
  if (f.slaState === 'none' || f.slaDaysLeft === null) return <span className="text-text-tertiary">—</span>;
  const due = sqlUtc(f.slaDueAt);
  const title = due ? tr('Due {date}', { date: due.toLocaleDateString() }) : '';
  const text = f.slaState === 'overdue'
    ? tr('{n} d overdue', { n: -f.slaDaysLeft })
    : f.slaDaysLeft === 0 ? tr('due today') : tr('{n} d left', { n: f.slaDaysLeft });
  return <span title={title}><Badge tone={f.slaState === 'overdue' ? 'bad' : f.slaState === 'soon' ? 'warn' : 'neutral'}>{f.slaState === 'overdue' && <AlarmClock size={10} />} {text}</Badge></span>;
}

function FindingsTable({ findings, showAsset, owners, canEdit, selected, onSelect, onManage }: {
  findings: RiskFinding[];
  showAsset: boolean;
  owners: Owners;
  canEdit: boolean;
  selected?: Set<number>;
  onSelect?: (ids: number[], on: boolean) => void;
  onManage: (f: RiskFinding) => void;
}) {
  useI18n();
  const selectable = canEdit && selected !== undefined && onSelect !== undefined;
  const allOn = selectable && findings.length > 0 && findings.every((f) => selected.has(f.id));
  return (
    <div className="overflow-x-auto border border-border-default rounded-lg">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
            {selectable && (
              <th className="px-3 py-2 w-6">
                <input type="checkbox" checked={allOn} onChange={(e) => onSelect(findings.map((f) => f.id), e.target.checked)} aria-label={tr('Select all')} className="cursor-pointer accent-[var(--color-accent,#22d3ee)]" />
              </th>
            )}
            <th className="px-3 py-2 font-medium">{tr('Risk')}</th>
            <th className="px-3 py-2 font-medium">{tr('Vulnerability')}</th>
            {showAsset && <th className="px-3 py-2 font-medium">{tr('Asset')}</th>}
            <th className="px-3 py-2 font-medium">{tr('Affected')}</th>
            <th className="px-3 py-2 font-medium" title={tr('Probability of exploitation in the next 30 days (FIRST EPSS)')}>EPSS</th>
            <th className="px-3 py-2 font-medium">CVSS</th>
            <th className="px-3 py-2 font-medium">{tr('Source')}</th>
            <th className="px-3 py-2 font-medium">{tr('Status')}</th>
            <th className="px-3 py-2 font-medium">SLA</th>
            <th className="px-3 py-2 w-6"><span className="sr-only">{tr('Actions')}</span></th>
          </tr>
        </thead>
        <tbody>
          {findings.map((f) => {
            const since = sqlUtc(f.firstSeenAt);
            const owner = ownerName(owners, f.assigneeId);
            return (
              <tr key={f.id} className={`border-t border-border-default align-top ${selected?.has(f.id) ? 'bg-accent/5' : ''}`}>
                {selectable && (
                  <td className="px-3 py-2">
                    <input type="checkbox" checked={selected.has(f.id)} onChange={(e) => onSelect([f.id], e.target.checked)} aria-label={tr('Select {id}', { id: f.vulnId })} className="cursor-pointer" />
                  </td>
                )}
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
                  {f.noFix && <NoFixNote f={f} />}
                </td>
                <td className="px-3 py-2 font-jetbrains text-xs text-text-secondary" title={f.epssPercentile !== null ? tr('Percentile {p}', { p: pct(f.epssPercentile) }) : ''}>{pct(f.epss)}</td>
                <td className="px-3 py-2 font-jetbrains text-xs text-text-secondary">{f.cvss !== null ? f.cvss.toFixed(1) : '—'}</td>
                <td className="px-3 py-2 text-xs text-text-tertiary">
                  {f.sources.map((s) => tr(SOURCE_LABEL[s] ?? s)).join(' + ')}
                  <div className="mt-1 whitespace-nowrap" title={since?.toLocaleString() ?? ''}>{since ? timeAgo(since) : '—'}</div>
                </td>
                <td className="px-3 py-2 text-xs">
                  <span className="whitespace-nowrap" title={f.statusNote ?? ''}><Badge tone={statusTone(f.status)}>{statusLabel(f.status)}</Badge></span>
                  {f.status === 'accepted' && f.acceptedUntil && <div className="mt-1 text-[11px] text-text-tertiary">{tr('until {date}', { date: f.acceptedUntil })}</div>}
                  <div className="mt-1 text-[11px] text-text-tertiary">{owner ?? tr('No owner')}</div>
                </td>
                <td className="px-3 py-2 text-xs whitespace-nowrap"><SlaBadge f={f} /></td>
                <td className="px-3 py-2">
                  <button onClick={() => onManage(f)} className="text-text-tertiary hover:text-accent cursor-pointer" aria-label={tr('Manage {id}', { id: f.vulnId })} title={canEdit ? tr('Status, owner and history') : tr('History')}>
                    {canEdit ? <ClipboardCheck size={14} /> : <History size={14} />}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function AssetFindings({ assetId, reloadKey, hideNoFix, owners, canEdit, onManage }: { assetId: number; reloadKey: unknown; hideNoFix: boolean; owners: Owners; canEdit: boolean; onManage: (f: RiskFinding) => void }) {
  const [list, setList] = useState<RiskFinding[] | null>(null);
  const [total, setTotal] = useState(0);
  useEffect(() => {
    let alive = true;
    riskApi.findings({ assetId, fix: hideNoFix ? 'available' : undefined }).then((r) => { if (alive) { setList(r.findings); setTotal(r.total); } }).catch(notifyError);
    return () => { alive = false; };
  }, [assetId, reloadKey, hideNoFix]);
  return (
    <tr className="border-t border-border-default bg-bg-elevated/30">
      <td colSpan={7} className="px-3 py-3">
        {list === null ? <p className="text-xs text-text-tertiary">{tr('Loading…')}</p> : (
          <>
            <FindingsTable findings={list} showAsset={false} owners={owners} canEdit={canEdit} onManage={onManage} />
            {total > list.length && <p className="mt-2 text-[11px] text-text-tertiary">{tr('Showing the {n} riskiest of {total}.', { n: list.length, total })}</p>}
          </>
        )}
      </td>
    </tr>
  );
}

function eventText(e: FindingEvent): string {
  switch (e.type) {
    case 'status': {
      const [st, until] = (e.toValue ?? '').split(' (');
      return until ? tr('Status: {from} → {to} until {date}', { from: statusLabel(e.fromValue ?? ''), to: statusLabel(st), date: until.replace(')', '') })
        : tr('Status: {from} → {to}', { from: statusLabel(e.fromValue ?? ''), to: statusLabel(st) });
    }
    case 'assign': return e.toValue ? tr('Assigned to {user}', { user: e.toValue }) : tr('Owner removed');
    case 'resolved':
      if (e.toValue === 'retired-agent') return tr('Resolved: the container is gone (asset retired by the agent)');
      if (e.toValue === 'retired') return tr('Resolved: asset retired');
      return tr('Resolved: no longer detected');
    case 'reappeared': return e.fromValue === 'in_progress' ? tr('Detected again: back to open') : tr('Detected again');
    case 'expired': return tr('Risk acceptance expired: back to open');
    default: return e.type;
  }
}

/* Today + n days as YYYY-MM-DD (local date). */
function plusDays(n: number): string {
  const d = new Date(Date.now() + n * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* Status, owner and history of one finding, or the same change on several. */
function FindingDialog({ target, assignees, canEdit, canAccept, onClose, onSaved }: {
  target: { finding?: RiskFinding; ids: number[] } | null;
  assignees: Assignee[];
  canEdit: boolean;
  canAccept: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  useI18n();
  const f = target?.finding;
  const bulk = !f && (target?.ids.length ?? 0) > 0;
  /* Mounted afresh for each target (see the key where it is used). */
  const [status, setStatus] = useState<FindingStatus | ''>(f ? f.status : '');
  const [note, setNote] = useState(f?.statusNote ?? '');
  const [until, setUntil] = useState(f?.acceptedUntil ?? plusDays(90));
  const [assignee, setAssignee] = useState<string>(f ? (f.assigneeId === null ? 'none' : String(f.assigneeId)) : 'keep');
  const [events, setEvents] = useState<FindingEvent[] | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!f) return;
    let alive = true;
    riskApi.events(f.id).then((e) => { if (alive) setEvents(e); }).catch(notifyError);
    return () => { alive = false; };
  }, [f]);

  const lockedAccepted = !canAccept && (f?.status === 'accepted');
  const needsNote = status === 'accepted' || status === 'false_positive';
  const statusChanged = status !== '' && (!f || status !== f.status || (note.trim() || null) !== (f.statusNote ?? null) || (status === 'accepted' && until !== f.acceptedUntil));
  const assigneeChanged = assignee !== 'keep' && (!f || assignee !== (f.assigneeId === null ? 'none' : String(f.assigneeId)));
  const valid = (statusChanged || assigneeChanged) && (!statusChanged || !needsNote || note.trim().length > 0);

  const save = async () => {
    if (!target) return;
    const change: FindingChange = {};
    if (statusChanged && status) {
      change.status = status;
      change.note = note.trim() || null;
      if (status === 'accepted') change.acceptedUntil = until;
    }
    if (assigneeChanged) change.assigneeId = assignee === 'none' ? null : Number(assignee);
    setSaving(true);
    try {
      const r = f ? await riskApi.update(f.id, change) : await riskApi.bulkUpdate(target.ids, change);
      toast.success(bulk ? tr('{n} vulnerabilities updated', { n: r.changed }) : tr('Saved'));
      onSaved();
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={target !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-jetbrains">{f ? f.vulnId : tr('{n} selected vulnerabilities', { n: target?.ids.length ?? 0 })}</DialogTitle>
          <DialogDescription className="text-text-tertiary">
            {f ? `${f.assetName} · ${f.technology ?? ''}${f.version ? ` ${f.version}` : ''}` : tr('The same change is applied to all of them.')}
          </DialogDescription>
        </DialogHeader>

        {f && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone={priorityTone(f.priority)}>{priorityLabel(f.priority)}</Badge>
            <KevBadge f={f} />
            <SlaBadge f={f} />
            {f.resolvedAt && <span className="text-text-tertiary">{tr('Resolved {when}', { when: timeAgo(sqlUtc(f.resolvedAt)) })}</span>}
          </div>
        )}

        {canEdit && (
          <div className="space-y-4">
            <Field label={tr('Status')} htmlFor="fd-status">
              <select id="fd-status" className={selectCls} value={status} disabled={lockedAccepted} onChange={(e) => setStatus(e.target.value as FindingStatus | '')}>
                {bulk && <option value="">{tr('Keep the current one')}</option>}
                {STATUSES.filter((st) => canAccept || st !== 'accepted' || f?.status === 'accepted').map((st) => <option key={st} value={st}>{statusLabel(st)}</option>)}
              </select>
              {lockedAccepted && <p className="mt-1 text-[11px] text-text-tertiary">{tr('Only an admin can change an accepted risk.')}</p>}
              {!canAccept && !lockedAccepted && <p className="mt-1 text-[11px] text-text-tertiary">{tr('Accepting a risk is up to an admin.')}</p>}
            </Field>
            {status === 'accepted' && !lockedAccepted && (
              <Field label={tr('Accepted until')} htmlFor="fd-until" hint={tr('On that date it goes back to open by itself.')}>
                <Input id="fd-until" type="date" className={inputCls} value={until} min={plusDays(0)} max={plusDays(365)} onChange={(e) => setUntil(e.target.value)} />
              </Field>
            )}
            {status !== '' && (
              <Field
                label={status === 'accepted' ? tr('Justification (required)') : status === 'false_positive' ? tr('Why it does not apply (required)') : tr('Note (optional)')}
                htmlFor="fd-note"
              >
                <Textarea id="fd-note" className={inputCls} rows={3} maxLength={1000} value={note} disabled={lockedAccepted} onChange={(e) => setNote(e.target.value)}
                  placeholder={status === 'accepted' ? tr('E.g. isolated legacy server, replacement planned for Q2') : status === 'false_positive' ? tr('E.g. the distribution backported the fix') : ''} />
              </Field>
            )}
            <Field label={tr('Owner')} htmlFor="fd-owner">
              <select id="fd-owner" className={selectCls} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
                {bulk && <option value="keep">{tr('Keep the current one')}</option>}
                <option value="none">{tr('No owner')}</option>
                {assignees.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName ? `${u.displayName} (${u.username})` : u.username}</option>)}
              </select>
            </Field>
          </div>
        )}

        {f && (
          <div>
            <div className="text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary mb-2">{tr('History')}</div>
            {events === null ? <p className="text-xs text-text-tertiary">{tr('Loading…')}</p> : (
              <ol className="space-y-2 text-xs border-l border-border-default pl-3">
                <li className="text-text-tertiary">{tr('Detected {when}', { when: sqlUtc(f.firstSeenAt)?.toLocaleString() ?? '—' })}</li>
                {events.map((e) => (
                  <li key={e.id}>
                    <span className="text-text-secondary">{eventText(e)}</span>
                    <span className="text-text-tertiary"> · {e.username ?? tr('system')} · {sqlUtc(e.createdAt)?.toLocaleString() ?? ''}</span>
                    {e.note && <div className="text-text-tertiary italic">“{e.note}”</div>}
                  </li>
                ))}
                {!events.length && <li className="text-text-tertiary">{tr('No changes yet.')}</li>}
              </ol>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={onClose}>{canEdit ? tr('Cancel') : tr('Close')}</Button>
          {canEdit && <Button onClick={() => void save()} disabled={!valid || saving}>{saving ? tr('Saving…') : tr('Save')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const SLA_ROWS: { key: keyof SlaPolicy; label: () => string }[] = [
  { key: 'kev', label: () => tr('Actively exploited (KEV)') },
  { key: 'critical', label: () => tr('Critical priority') },
  { key: 'high', label: () => tr('High priority') },
  { key: 'medium', label: () => tr('Medium priority') },
  { key: 'low', label: () => tr('Low priority') },
];

/* Days per band; empty = no deadline. Editable by admins. */
function SlaSettings({ policy, canManage, onSaved }: { policy: SlaPolicy; canManage: boolean; onSaved: () => void }) {
  useI18n();
  /* Mounted afresh when the saved policy changes (see the key where it is used). */
  const [values, setValues] = useState<Record<keyof SlaPolicy, string>>(() => ({
    kev: policy.kev?.toString() ?? '', critical: policy.critical?.toString() ?? '', high: policy.high?.toString() ?? '',
    medium: policy.medium?.toString() ?? '', low: policy.low?.toString() ?? '',
  }));
  const [saving, setSaving] = useState(false);
  const dirty = SLA_ROWS.some((r) => values[r.key] !== (policy[r.key]?.toString() ?? ''));
  const save = async () => {
    setSaving(true);
    try {
      const body = Object.fromEntries(SLA_ROWS.map((r) => [r.key, values[r.key].trim() === '' ? null : Number(values[r.key])])) as unknown as SlaPolicy;
      await riskApi.updateSla(body);
      toast.success(tr('SLA saved'));
      onSaved();
    } catch (err) {
      notifyError(err);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {SLA_ROWS.map((r) => (
          <Field key={r.key} label={r.label()} htmlFor={`sla-${r.key}`}>
            <div className="flex items-center gap-1.5">
              <Input id={`sla-${r.key}`} type="number" min={1} max={3650} step={1} inputMode="numeric" className={`${inputCls} h-8 w-20`} value={values[r.key]} disabled={!canManage}
                placeholder="—" onChange={(e) => setValues((v) => ({ ...v, [r.key]: e.target.value }))} />
              <span className="text-xs text-text-tertiary">{tr('days')}</span>
            </div>
          </Field>
        ))}
      </div>
      <p className="mt-2 text-[11px] text-text-tertiary">
        {tr('Counted from when the vulnerability was first detected; for KEV, from when CISA listed it if that was later (the earlier deadline wins). Empty = no deadline. Accepted risks and false positives have no deadline.')}
      </p>
      {canManage && (
        <div className="mt-3">
          <Button size="sm" onClick={() => void save()} disabled={!dirty || saving}>{saving ? tr('Saving…') : tr('Save SLA')}</Button>
        </div>
      )}
    </div>
  );
}

function Activity() {
  useI18n();
  const [events, setEvents] = useState<FindingEvent[] | null>(null);
  useEffect(() => {
    riskApi.activity().then(setEvents).catch(notifyError);
  }, []);
  if (events === null) return <p className="text-xs text-text-tertiary">{tr('Loading…')}</p>;
  if (!events.length) return <p className="text-xs text-text-tertiary">{tr('No changes yet.')}</p>;
  return (
    <ul className="space-y-1.5 text-xs">
      {events.map((e) => (
        <li key={e.id}>
          <span className="font-jetbrains text-text-primary">{e.vulnId}</span>
          <span className="text-text-tertiary"> · {e.assetName} · </span>
          <span className="text-text-secondary">{eventText(e)}</span>
          <span className="text-text-tertiary"> · {e.username ?? tr('system')} · {timeAgo(sqlUtc(e.createdAt))}</span>
          {e.note && <span className="text-text-tertiary italic"> · “{e.note}”</span>}
        </li>
      ))}
    </ul>
  );
}

export default function RiskTab() {
  useI18n();
  const { me } = useAuth();
  const can = useCan();
  const canRefresh = can('inventory.write');
  const canEdit = can('inventory.write');
  const canAccept = can('risk.accept');
  const hasSla = usePlanHas()('sla');
  const [data, setData] = useState<RiskOverview | null>(null);
  const [view, setView] = useState<'assets' | 'findings'>('assets');
  const [priority, setPriority] = useState<RiskPriority | ''>('');
  const [kevOnly, setKevOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState<FindingStatusFilter>('active');
  const [assigneeFilter, setAssigneeFilter] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);
  /* Hide the findings with no vendor fix yet, in both views; remembered per browser. */
  const [hideNoFix, setHideNoFix] = useState(() => typeof localStorage !== 'undefined' && localStorage.getItem(HIDE_NOFIX_KEY) === '1');
  const toggleHideNoFix = () => setHideNoFix((v) => {
    try { localStorage.setItem(HIDE_NOFIX_KEY, v ? '0' : '1'); } catch { /* private mode */ }
    return !v;
  });
  const [q, setQ] = useState('');
  const [findings, setFindings] = useState<{ total: number; list: RiskFinding[] } | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  /* The selection belongs to one list: changing a filter starts empty. */
  const listKey = JSON.stringify([view, priority, kevOnly, statusFilter, assigneeFilter, overdueOnly, hideNoFix]);
  const [selection, setSelection] = useState<{ key: string; ids: Set<number> }>({ key: '', ids: new Set() });
  const selected = useMemo(() => (selection.key === listKey ? selection.ids : new Set<number>()), [selection, listKey]);
  const setSelected = (ids: Set<number>) => setSelection({ key: listKey, ids });
  const [dialog, setDialog] = useState<{ finding?: RiskFinding; ids: number[] } | null>(null);
  const [assignees, setAssignees] = useState<Assignee[]>([]);
  const [saves, setSaves] = useState(0);
  const owners: Owners = useMemo(() => new Map(assignees.map((u) => [u.id, u.displayName || u.username])), [assignees]);

  useEffect(() => {
    riskApi.assignees().then(setAssignees).catch(notifyError);
  }, []);
  const load = useCallback(async () => {
    try {
      setData(await riskApi.overview({ hideNoFix }));
    } catch (err) {
      notifyError(err);
    }
  }, [hideNoFix]);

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
    riskApi.findings({ priority: priority || undefined, kev: kevOnly, status: statusFilter, assignee: assigneeFilter || undefined, overdue: overdueOnly, fix: hideNoFix ? 'available' : undefined })
      .then((r) => { if (alive) setFindings({ total: r.total, list: r.findings }); })
      .catch(notifyError);
    return () => { alive = false; };
  }, [view, priority, kevOnly, statusFilter, assigneeFilter, overdueOnly, hideNoFix, data]);

  const select = (ids: number[], on: boolean) => {
    const n = new Set(selected);
    for (const id of ids) if (on) n.add(id); else n.delete(id);
    setSelected(n);
  };
  const manage = (f: RiskFinding) => setDialog({ finding: f, ids: [f.id] });
  const showOverdue = () => {
    setView('findings');
    setStatusFilter('active');
    setOverdueOnly(true);
  };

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
  const m = data?.sla.metrics;
  const intelAt = sqlUtc(data?.intel.updatedAt ?? null);
  const pctText = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${Math.round(v)}%`);

  return (
    <div className="max-w-6xl mx-auto pb-12 space-y-6">
      <PageHeader
        title={`${me?.activeTenant?.name ?? tr('Company')} · ${tr('Risk Management')}`}
        subtitle={tr('Every known vulnerability on the company\'s assets, ranked by how likely it is to be exploited (CISA KEV, FIRST EPSS), its CVSS and the criticality of the asset. Start from the top.')}
      />

      <MonthlyReportBar />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Tile label={tr('Critical priority')} value={s?.byPriority.critical ?? '—'} tone={s?.byPriority.critical ? 'bad' : undefined} sub={tr('fix first')} />
        <Tile label={tr('High priority')} value={s?.byPriority.high ?? '—'} tone={s?.byPriority.high ? 'warn' : undefined} />
        <Tile label={tr('Actively exploited (KEV)')} value={s?.kev ?? '—'} tone={s?.kev ? 'bad' : undefined} sub={s ? tr('on {n} assets', { n: s.kevAssets }) : undefined} />
        <Tile label={tr('Vulnerabilities to fix')} value={s?.findings ?? '—'} sub={s ? tr('on {n} assets · {u} without owner', { n: s.assets, u: s.unassigned }) : undefined} />
      </div>
      {hideNoFix && !!data?.hiddenNoFix && (
        <p className="-mt-3 text-xs text-text-tertiary">
          <ShieldOff size={12} className="inline mr-1 -mt-0.5" />
          {tr('{n} vulnerabilities with no vendor fix yet are hidden.', { n: data.hiddenNoFix })}{' '}
          <button className="text-accent hover:underline cursor-pointer" onClick={toggleHideNoFix}>{tr('Show them')}</button>
        </p>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button onClick={showOverdue} className="text-left cursor-pointer" aria-label={tr('Show the ones past the SLA')}>
          <Tile label={tr('Past the SLA')} value={m?.overdue ?? '—'} tone={m?.overdue ? 'bad' : undefined} sub={m ? tr('{n} due soon', { n: m.soon }) : undefined} />
        </button>
        <Tile label={tr('Within the SLA')} value={pctText(m?.withinSla)} tone={m && m.withinSla !== null && m.withinSla < 80 ? 'warn' : undefined} sub={m ? tr('of {n} with a deadline', { n: m.tracked }) : undefined} />
        <Tile label={tr('Fixed on time')} value={pctText(m?.resolvedOnTime)} sub={m ? tr('{n} fixed in the last {d} days', { n: m.resolved, d: m.windowDays }) : undefined} />
        <Tile
          label={tr('Mean time to fix')}
          value={m?.mttrDays !== null && m?.mttrDays !== undefined ? tr('{n} d', { n: m.mttrDays }) : '—'}
          sub={m ? PRIORITIES.filter((p) => m.mttrByPriority[p] !== null).map((p) => `${priorityLabel(p)} ${m.mttrByPriority[p]}`).join(' · ') || tr('nothing fixed yet') : undefined}
        />
      </div>
      {s && (s.byStatus.in_progress > 0 || s.byStatus.accepted > 0 || s.byStatus.false_positive > 0) && (
        <p className="text-xs text-text-tertiary -mt-3">
          {tr('{a} in progress · {b} accepted risks · {c} false positives', { a: s.byStatus.in_progress, b: s.byStatus.accepted, c: s.byStatus.false_positive })}
        </p>
      )}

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
          <button onClick={toggleHideNoFix} aria-pressed={hideNoFix} title={tr('Leaves out the vulnerabilities the vendor has not fixed yet: there is no update to install for them.')} className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs border cursor-pointer ${hideNoFix ? 'border-accent/40 bg-accent/10 text-accent' : 'border-border-default text-text-tertiary'}`}>
            <ShieldOff size={12} /> {tr('Hide no vendor fix yet')}
          </button>
          {view === 'findings' && (
            <>
              <select className={filterSelectCls} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as FindingStatusFilter)} aria-label={tr('Status')}>
                {STATUS_FILTERS.map((f) => <option key={f} value={f}>{statusFilterLabel(f)}</option>)}
              </select>
              <select className={filterSelectCls} value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)} aria-label={tr('Owner')}>
                <option value="">{tr('Any owner')}</option>
                <option value="me">{tr('Mine')}</option>
                <option value="none">{tr('No owner')}</option>
                {assignees.map((u) => <option key={u.id} value={String(u.id)}>{u.displayName || u.username}</option>)}
              </select>
              <button onClick={() => setOverdueOnly((v) => !v)} aria-pressed={overdueOnly} className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs border cursor-pointer ${overdueOnly ? 'border-critical/40 bg-critical/10 text-critical' : 'border-border-default text-text-tertiary'}`}>
                <AlarmClock size={12} /> {tr('Only past the SLA')}
              </button>
            </>
          )}
        </div>

        {view === 'findings' && canEdit && selected.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-accent/30 bg-accent/5 px-3 py-2 text-xs">
            <span className="text-text-secondary">{tr('{n} selected', { n: selected.size })}</span>
            <Button size="sm" onClick={() => setDialog({ ids: Array.from(selected) })}><ClipboardCheck size={14} /> {tr('Change status or owner')}</Button>
            <button className="text-text-tertiary hover:text-text-secondary cursor-pointer" onClick={() => setSelected(new Set())}>{tr('Clear selection')}</button>
          </div>
        )}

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
                    <th className="px-3 py-2 font-medium">{tr('Past SLA')}</th>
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
                        <td className="px-3 py-2 font-jetbrains text-xs">{a.overdue ? <span className="text-critical font-semibold">{a.overdue}</span> : <span className="text-text-tertiary">0</span>}</td>
                        <td className="px-3 py-2 text-xs text-text-secondary">
                          {a.top && (
                            <>
                              <span className="font-jetbrains text-text-primary">{a.top.vulnId}</span>
                              {a.top.kev && <span className="ml-1"><Badge tone="bad"><Flame size={10} /> KEV</Badge></span>}
                              <div className="font-jetbrains text-text-tertiary">
                                {a.top.technology ?? ''}{a.top.version ? ` ${a.top.version}` : ''}
                                {a.top.fixedIn && <span className="text-low"> → {a.top.fixedIn}</span>}
                                {a.top.noFix && <span className="text-medium"> · {tr('No vendor fix yet')}</span>}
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
                      open ? <AssetFindings key={`f-${a.asset.id}`} assetId={a.asset.id} reloadKey={data} hideNoFix={hideNoFix} owners={owners} canEdit={canEdit} onManage={manage} /> : null,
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
            <FindingsTable findings={flat} showAsset owners={owners} canEdit={canEdit} selected={selected} onSelect={select} onManage={manage} />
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

      <Panel
        title={tr('Remediation SLA')}
        icon={<Timer size={18} />}
        description={tr('How many days the company gives itself to fix a vulnerability, by priority. Overdue ones are flagged here and reminded in the channel digests that include findings.')}
      >
        {!hasSla ? <FullPlanNotice feature="sla" /> : data ? <SlaSettings key={JSON.stringify(data.sla.policy)} policy={data.sla.policy} canManage={canAccept} onSaved={() => void load()} /> : <p className="text-sm text-text-tertiary">{tr('Loading…')}</p>}
        <details className="mt-5 text-xs">
          <summary className="cursor-pointer text-text-secondary inline-flex items-center gap-1"><History size={12} /> {tr('Latest changes (audit trail)')}</summary>
          <div className="mt-3"><Activity key={saves} /></div>
        </details>
      </Panel>

      <FindingDialog
        key={dialog ? `${dialog.finding?.id ?? 'bulk'}-${dialog.ids.join(',')}` : 'closed'}
        target={dialog}
        assignees={assignees}
        canEdit={canEdit}
        canAccept={canAccept}
        onClose={() => setDialog(null)}
        onSaved={() => { setSelected(new Set()); setSaves((n) => n + 1); void load(); }}
      />
    </div>
  );
}
