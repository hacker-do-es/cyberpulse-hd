import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, Globe, Lock, LockOpen, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { externalApi, type ExtDomain, type ExtHost, type ExtIssue, type ExtIssueKind } from '@/services/hdApi';
import { useAuth, useCan } from '@/lib/auth';
import { timeAgo } from '@/lib/dateUtils';
import { tr, useI18n } from '@/lib/i18n';
import { Badge, EmptyState, PageHeader, Panel } from './ui';
import { inputCls, notifyError } from './helpers';

/* External attack surface: the company's domains as the internet sees
   them. A domain is checked only after its TXT record proves the company
   controls it; then daily: hosts from certificate transparency, their
   certificate, HTTPS and headers, and the domain's mail records. What is
   wrong becomes a finding in Risk Management. */

const ISSUE_LABEL: Record<ExtIssueKind, string> = {
  takeover: 'Subdomain takeover risk',
  'tls-expired': 'Certificate expired',
  'tls-expiring': 'Certificate expiring soon',
  'tls-invalid': 'Untrusted certificate',
  'no-https': 'No HTTPS',
  'no-redirect': 'HTTP does not redirect to HTTPS',
  'no-hsts': 'No HSTS',
  headers: 'Missing security headers',
  banner: 'Software version exposed',
  nonprod: 'Non-production environment exposed',
  'spf-missing': 'No SPF',
  'spf-permissive': 'Permissive SPF',
  'dmarc-missing': 'No DMARC',
  'dmarc-none': 'DMARC not enforced (p=none)',
  'caa-missing': 'No CAA',
};

function sqlUtc(ts: string | null): Date | null {
  if (!ts) return null;
  const d = new Date(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

const tone = (s: string) => (s === 'critical' || s === 'high' ? 'bad' : s === 'medium' ? 'warn' : 'neutral') as 'bad' | 'warn' | 'neutral';

function IssueList({ issues }: { issues: ExtIssue[] }) {
  if (!issues.length) return <span className="text-low text-xs flex items-center gap-1"><Check size={12} />{tr('OK')}</span>;
  return (
    <ul className="space-y-1">
      {issues.map((i) => (
        <li key={i.kind} className="flex items-start gap-1.5 text-xs">
          <Badge tone={tone(i.severity)}>{tr(i.severity === 'critical' ? 'Critical' : i.severity === 'high' ? 'High' : i.severity === 'medium' ? 'Medium' : 'Low')}</Badge>
          <span className="text-text-secondary" title={i.detail}>{tr(ISSUE_LABEL[i.kind])}</span>
        </li>
      ))}
    </ul>
  );
}

function CopyRecord({ value }: { value: string }) {
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1.5 font-jetbrains text-xs bg-bg-input border border-border-default rounded px-2 py-1 text-text-primary hover:border-accent cursor-pointer"
      onClick={() => { void navigator.clipboard?.writeText(value); toast.success(tr('Copied')); }}
      title={tr('Copy')}
    >
      {value}
      <Copy size={12} className="text-text-tertiary" />
    </button>
  );
}

function DomainCard({ d, canEdit, onChanged }: { d: ExtDomain; canEdit: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const verify = () => run(async () => {
    const r = await externalApi.verify(d.id);
    if (r.result === 'verified') toast.success(tr('Verified: the first check is running.'));
    else if (r.result === 'missing') toast.error(tr('The TXT record was not found yet. DNS changes can take a few minutes.'));
    else toast.error(tr('The DNS lookup failed. Try again in a moment.'));
  });
  const check = () => run(async () => {
    await externalApi.check(d.id);
    toast.success(tr('Check started. It takes a minute or two.'));
  });
  const remove = () => {
    if (!window.confirm(tr('Remove {domain}? Its hosts are forgotten and its findings close.', { domain: d.domain }))) return;
    void run(async () => { await externalApi.remove(d.id); });
  };
  const last = sqlUtc(d.lastCheckAt);
  return (
    <div className="border border-border-default rounded-lg p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Globe size={16} className="text-accent shrink-0" />
          <span className="font-jetbrains text-sm text-text-primary">{d.domain}</span>
          {d.verified ? <Badge tone="ok"><ShieldCheck size={10} />{tr('Verified')}</Badge> : <Badge tone="warn">{tr('Pending verification')}</Badge>}
          {d.checking && <Badge tone="accent">{tr('Checking…')}</Badge>}
        </div>
        {canEdit && (
          <div className="flex items-center gap-2">
            {d.verified
              ? <Button size="sm" variant="outline" className="border-border-default bg-transparent text-text-secondary" disabled={busy || d.checking} onClick={() => void check()}><RefreshCw size={14} />{tr('Check now')}</Button>
              : <Button size="sm" disabled={busy} onClick={() => void verify()}><ShieldCheck size={14} />{tr('Verify')}</Button>}
            <Button size="sm" variant="outline" className="border-border-default bg-transparent text-text-tertiary hover:text-critical" disabled={busy} onClick={remove} title={tr('Remove')}><Trash2 size={14} /></Button>
          </div>
        )}
      </div>
      {!d.verified && (
        <div className="rounded-md border border-border-default bg-bg-elevated/40 p-3 text-xs text-text-tertiary space-y-2">
          <p className="text-text-secondary">{tr('To prove the company controls this domain, publish this TXT record on {domain} (or on _cyberpulse.{domain}) and press Verify. Nothing is checked before that.', { domain: d.domain })}</p>
          <CopyRecord value={d.record} />
          {d.lastError && <p className="text-medium">{d.lastError}</p>}
        </div>
      )}
      {d.verified && (
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-text-tertiary">
          <span>{tr('{live} of {n} hosts answer', { live: d.live, n: d.hosts })}</span>
          <span>{last ? tr('Checked {when}', { when: timeAgo(last) }) : tr('Not checked yet')}</span>
          {d.dns && !d.dns.error && (
            <span className="font-jetbrains">
              SPF {d.dns.spf ? '✓' : '✗'} · DMARC {d.dns.dmarc ? (/p\s*=\s*none/i.test(d.dns.dmarc) ? 'p=none' : '✓') : '✗'} · CAA {d.dns.caa ? '✓' : '✗'}
            </span>
          )}
          {d.lastError && <span className="text-medium">{d.lastError}</span>}
        </div>
      )}
      {d.verified && d.issues.length > 0 && <IssueList issues={d.issues} />}
    </div>
  );
}

function HostRow({ h }: { h: ExtHost }) {
  const validTo = h.tls?.validTo ? new Date(h.tls.validTo) : null;
  const certBad = h.issues.some((i) => i.kind.startsWith('tls-'));
  return (
    <tr className="border-t border-border-default align-top">
      <td className="px-3 py-2">
        <div className="font-jetbrains text-xs text-text-primary break-all">{h.host}</div>
        <div className="font-jetbrains text-[11px] text-text-tertiary break-all">
          {h.cname && <span>→ {h.cname} </span>}
          {h.ips.slice(0, 2).join(', ')}{h.ips.length > 2 ? ` +${h.ips.length - 2}` : ''}
        </div>
      </td>
      <td className="px-3 py-2 text-xs">
        {h.private ? <Badge>{tr('Private IP (not checked)')}</Badge>
          : !h.ips.length ? <span className="text-text-tertiary">{tr('Does not resolve')}</span>
          : h.live ? <Badge tone="ok">{tr('Live')}</Badge> : <span className="text-text-tertiary">{tr('No answer')}</span>}
      </td>
      <td className="px-3 py-2 text-xs text-text-secondary">
        {h.tls ? (
          <div className="flex items-center gap-1">
            {h.tls.authorized ? <Lock size={12} className="text-low" /> : <LockOpen size={12} className="text-critical" />}
            <span className={certBad ? 'text-critical' : ''}>{validTo ? validTo.toISOString().slice(0, 10) : '—'}</span>
          </div>
        ) : <span className="text-text-tertiary">—</span>}
        {h.tls?.issuer && <div className="text-[11px] text-text-tertiary">{h.tls.issuer}</div>}
      </td>
      <td className="px-3 py-2 text-xs font-jetbrains text-text-secondary">
        {h.httpsStatus !== null && <div>https {h.httpsStatus}</div>}
        {h.httpStatus !== null && <div>http {h.httpStatus}{h.redirectsToHttps ? ' → https' : ''}</div>}
        {h.server && <div className="text-[11px] text-text-tertiary break-all">{h.server}</div>}
      </td>
      <td className="px-3 py-2">{h.live || h.issues.length ? <IssueList issues={h.issues} /> : null}</td>
    </tr>
  );
}

export default function ExternalTab() {
  useI18n();
  const { me } = useAuth();
  const canEdit = useCan()('inventory.write');
  const [domains, setDomains] = useState<ExtDomain[] | null>(null);
  const [hosts, setHosts] = useState<ExtHost[]>([]);
  const [newDomain, setNewDomain] = useState('');
  const [adding, setAdding] = useState(false);
  const [onlyLive, setOnlyLive] = useState(true);

  const load = useCallback(async () => {
    try {
      const r = await externalApi.list();
      setDomains(r.domains);
      setHosts(r.hosts);
    } catch (err) {
      notifyError(err);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /* While a check runs, look again every few seconds. */
  const checking = domains?.some((d) => d.checking) ?? false;
  useEffect(() => {
    if (!checking) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [checking, load]);

  const add = async () => {
    if (adding || !newDomain.trim()) return;
    setAdding(true);
    try {
      await externalApi.add(newDomain.trim());
      setNewDomain('');
      await load();
    } catch (err) {
      notifyError(err);
    } finally {
      setAdding(false);
    }
  };

  const shown = useMemo(() => {
    const list = onlyLive ? hosts.filter((h) => h.live || h.issues.length) : hosts;
    const weight = (h: ExtHost) => h.issues.reduce((n, i) => n + (i.severity === 'critical' ? 1000 : i.severity === 'high' ? 100 : i.severity === 'medium' ? 10 : 1), 0);
    return [...list].sort((a, b) => weight(b) - weight(a) || a.host.localeCompare(b.host));
  }, [hosts, onlyLive]);

  return (
    <div className="max-w-6xl mx-auto pb-12 space-y-6">
      <PageHeader
        title={`${me?.activeTenant?.name ?? tr('Company')} · ${tr('External surface')}`}
        subtitle={tr('What anyone on the internet sees of the company\'s domains, checked once a day without scanning: hosts from public certificate logs, their certificates, HTTPS and security headers, and the mail records. Problems become findings in Risk Management.')}
      />

      <Panel title={tr('Domains')} icon={<Globe size={16} />} description={tr('Each domain is checked only after a DNS TXT record proves the company controls it.')}>
        <div className="space-y-4">
          {canEdit && (
            <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void add(); }}>
              <Input value={newDomain} onChange={(e) => setNewDomain(e.target.value)} placeholder="example.com" className={`${inputCls} font-jetbrains max-w-xs`} maxLength={253} />
              <Button type="submit" disabled={adding || !newDomain.trim()}><Plus size={14} />{tr('Add domain')}</Button>
            </form>
          )}
          {domains === null ? null : domains.length === 0
            ? <EmptyState>{tr('No domains yet. Add the company\'s domain (e.g. example.com) to start.')}</EmptyState>
            : domains.map((d) => <DomainCard key={d.id} d={d} canEdit={canEdit} onChanged={() => void load()} />)}
        </div>
      </Panel>

      {hosts.length > 0 && (
        <Panel
          title={tr('Hosts')}
          icon={<Lock size={16} />}
          description={tr('Found in certificate transparency logs, plus the domain and www. Private addresses are listed but never contacted.')}
          actions={(
            <label className="flex items-center gap-2 text-xs text-text-secondary cursor-pointer">
              <input type="checkbox" className="accent-[var(--color-accent,#e8533f)]" checked={onlyLive} onChange={(e) => setOnlyLive(e.target.checked)} />
              {tr('Only hosts that answer ({n} of {total})', { n: hosts.filter((h) => h.live || h.issues.length).length, total: hosts.length })}
            </label>
          )}
        >
          <div className="overflow-x-auto border border-border-default rounded-lg">
            <table className="w-full text-left">
              <thead className="bg-bg-elevated/40">
                <tr className="text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary">
                  <th className="px-3 py-2 font-normal">{tr('Host')}</th>
                  <th className="px-3 py-2 font-normal">{tr('State')}</th>
                  <th className="px-3 py-2 font-normal">{tr('Certificate')}</th>
                  <th className="px-3 py-2 font-normal">{tr('Web')}</th>
                  <th className="px-3 py-2 font-normal">{tr('Issues')}</th>
                </tr>
              </thead>
              <tbody>{shown.map((h) => <HostRow key={h.id} h={h} />)}</tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}
