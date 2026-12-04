import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, EyeOff, ExternalLink, Github, KeyRound, Pencil, Plus, RefreshCw, RotateCcw, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { githubApi, type GithubAlert, type GithubConnection, type GithubConnectionInput, type GithubRepository } from '@/services/hdApi';
import { useAuth, useCan } from '@/lib/auth';
import { timeAgo } from '@/lib/dateUtils';
import { tr, useI18n } from '@/lib/i18n';
import { Badge, EmptyState, Field, PageHeader, Panel } from './ui';
import { inputCls, notifyError } from './helpers';

/* GitHub (read only): each repository a connection can see becomes an
   asset whose technologies are its direct dependencies, base images and
   runtimes, with exact versions checked against OSV; open Dependabot
   alerts are listed per repository. Admins connect; operators can sync. */

const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

function sqlUtc(ts: string | null): Date | null {
  if (!ts) return null;
  const d = new Date(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function severityTone(s: string | null): 'bad' | 'warn' | 'neutral' | 'accent' {
  return s === 'critical' || s === 'high' ? 'bad' : s === 'medium' ? 'warn' : 'neutral';
}

function severityLabel(s: string | null): string {
  return s === 'critical' ? tr('Critical') : s === 'high' ? tr('High') : s === 'medium' ? tr('Medium') : s === 'low' ? tr('Low') : '—';
}

function StatusBadge({ c }: { c: GithubConnection }) {
  if (c.syncing) return <Badge tone="accent">{tr('Syncing…')}</Badge>;
  if (c.status === 'ok') return <Badge tone="ok">{tr('OK')}</Badge>;
  if (c.status === 'partial') return <Badge tone="warn">{tr('Partial')}</Badge>;
  if (c.status === 'error') return <Badge tone="bad">{tr('Error')}</Badge>;
  return <Badge>{tr('Not synced yet')}</Badge>;
}

const EMPTY: GithubConnectionInput = {
  name: '', kind: 'pat', owner: '', token: '', appId: '', installationId: '', privateKey: '',
  includeForks: false, includeArchived: false, dependabot: true,
};

function Check({ id, checked, onChange, label, hint }: { id: string; checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label htmlFor={id} className="flex items-start gap-2 text-sm text-text-secondary cursor-pointer">
      <input id={id} type="checkbox" className="mt-0.5 accent-[var(--color-accent,#e8533f)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <span className="block text-[11px] text-text-tertiary">{hint}</span>}
      </span>
    </label>
  );
}

function ConnectionDialog({ editing, onClose, onSaved }: { editing: GithubConnection | 'new' | null; onClose: () => void; onSaved: () => void }) {
  useI18n();
  const [v, setV] = useState<GithubConnectionInput>(EMPTY);
  const [busy, setBusy] = useState(false);
  const isNew = editing === 'new';

  useEffect(() => {
    if (!editing) return;
    setV(editing === 'new' ? EMPTY : {
      ...EMPTY,
      name: editing.name,
      kind: editing.kind,
      owner: editing.owner ?? '',
      appId: editing.appId ?? '',
      installationId: editing.installationId ?? '',
      includeForks: editing.includeForks,
      includeArchived: editing.includeArchived,
      dependabot: editing.dependabot,
    });
  }, [editing]);

  const save = async () => {
    if (busy || !v.name.trim()) return;
    setBusy(true);
    try {
      const body: GithubConnectionInput = { ...v, name: v.name.trim(), owner: v.owner?.trim() ?? '' };
      const r = isNew ? await githubApi.create(body) : await githubApi.update((editing as GithubConnection).id, body);
      toast.success(isNew
        ? tr('Connected: {n} repositories. The first sync is running.', { n: r.repositories })
        : tr('Saved: {n} repositories.', { n: r.repositories }));
      onSaved();
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  const secretHint = isNew ? undefined : tr('Leave empty to keep the current one.');
  return (
    <Dialog open={editing !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-rajdhani text-xl">{isNew ? tr('Connect GitHub') : tr('Edit GitHub connection')}</DialogTitle>
          <DialogDescription className="text-text-tertiary text-xs">
            {tr('Read-only access. The credentials are checked against GitHub before saving, stored encrypted, and never shown again.')}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label={tr('Name')} htmlFor="gh-name">
            <Input id="gh-name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} className={inputCls} maxLength={80} autoFocus placeholder={tr('Company GitHub')} />
          </Field>

          {isNew && (
            <div className="flex gap-1.5">
              {(['pat', 'app'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setV({ ...v, kind: k })}
                  className={`flex items-center gap-1.5 px-3 py-1.5 text-[13px] font-medium rounded-md cursor-pointer ${v.kind === k ? 'text-accent bg-accent-dim' : 'text-text-tertiary hover:text-text-secondary hover:bg-bg-elevated'}`}
                >
                  {k === 'pat' ? <KeyRound size={14} /> : <Github size={14} />}
                  {k === 'pat' ? tr('Access token') : tr('GitHub App')}
                </button>
              ))}
            </div>
          )}

          {v.kind === 'pat' ? (
            <>
              <div className="rounded-md border border-border-default bg-bg-elevated/40 p-3 text-xs text-text-tertiary space-y-1">
                <p className="text-text-secondary font-medium">{tr('How to create the token')}</p>
                <p>{tr('GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token. Resource owner: the organization (or your user). Repository access: all repositories, or the ones to monitor.')}</p>
                <p>{tr('Repository permissions, all read-only: Contents, Metadata and Dependabot alerts. Nothing else.')}</p>
              </div>
              <Field label={tr('Token')} htmlFor="gh-token" hint={secretHint}>
                <Input id="gh-token" type="password" autoComplete="off" value={v.token} onChange={(e) => setV({ ...v, token: e.target.value })} className={`${inputCls} font-jetbrains`} placeholder="github_pat_…" />
              </Field>
            </>
          ) : (
            <>
              <div className="rounded-md border border-border-default bg-bg-elevated/40 p-3 text-xs text-text-tertiary space-y-1">
                <p className="text-text-secondary font-medium">{tr('How to set up the app')}</p>
                <p>{tr('GitHub → organization Settings → Developer settings → GitHub Apps → New GitHub App (no webhook). Repository permissions, read-only: Contents, Metadata and Dependabot alerts. Generate a private key, then install the app on the organization and pick the repositories.')}</p>
                <p>{tr('The App ID is on the app page; the installation ID is the number at the end of the installation URL (…/installations/12345678).')}</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label={tr('App ID')} htmlFor="gh-appid">
                  <Input id="gh-appid" inputMode="numeric" value={v.appId} onChange={(e) => setV({ ...v, appId: e.target.value })} className={`${inputCls} font-jetbrains`} />
                </Field>
                <Field label={tr('Installation ID')} htmlFor="gh-inst">
                  <Input id="gh-inst" inputMode="numeric" value={v.installationId} onChange={(e) => setV({ ...v, installationId: e.target.value })} className={`${inputCls} font-jetbrains`} />
                </Field>
              </div>
              <Field label={tr('Private key (.pem)')} htmlFor="gh-key" hint={secretHint}>
                <textarea
                  id="gh-key"
                  rows={5}
                  value={v.privateKey}
                  onChange={(e) => setV({ ...v, privateKey: e.target.value })}
                  className={`${inputCls} w-full rounded-md border px-3 py-2 text-xs font-jetbrains`}
                  placeholder="-----BEGIN RSA PRIVATE KEY-----"
                  spellCheck={false}
                />
              </Field>
            </>
          )}

          <Field
            label={v.kind === 'pat' ? tr('Owner (organization or user)') : tr('Owner (optional)')}
            htmlFor="gh-owner"
            hint={v.kind === 'pat'
              ? tr('The organization or user whose repositories to read. Required: a token can also read every public repository on GitHub.')
              : tr('Only repositories of this organization or user. Empty: every repository the app installation can read.')}
          >
            <Input id="gh-owner" value={v.owner} onChange={(e) => setV({ ...v, owner: e.target.value })} className={`${inputCls} font-jetbrains`} maxLength={39} placeholder="hacker-do-es" />
          </Field>

          <div className="space-y-2">
            <Check id="gh-dep" checked={v.dependabot} onChange={(x) => setV({ ...v, dependabot: x })} label={tr('Read Dependabot alerts')} hint={tr('Needs "Dependabot alerts: Read" and alerts enabled on the repositories.')} />
            <Check id="gh-forks" checked={v.includeForks} onChange={(x) => setV({ ...v, includeForks: x })} label={tr('Include forks')} />
            <Check id="gh-arch" checked={v.includeArchived} onChange={(x) => setV({ ...v, includeArchived: x })} label={tr('Include archived repositories')} />
          </div>
          <button type="submit" className="hidden" />
        </form>
        <DialogFooter className="gap-2">
          <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={onClose}>{tr('Cancel')}</Button>
          <Button onClick={() => void save()} disabled={busy || !v.name.trim() || (v.kind === 'pat' && !v.owner?.trim())}>{busy ? tr('Checking with GitHub…') : isNew ? tr('Connect') : tr('Save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AlertsRow({ repo }: { repo: GithubRepository }) {
  const [alerts, setAlerts] = useState<GithubAlert[] | null>(null);
  useEffect(() => {
    githubApi.alerts(repo.assetId).then(setAlerts).catch((err) => { notifyError(err); setAlerts([]); });
  }, [repo.assetId]);
  return (
    <tr className="bg-bg-elevated/30">
      <td colSpan={6} className="px-3 py-3">
        {alerts === null ? (
          <p className="text-xs text-text-tertiary">{tr('Loading…')}</p>
        ) : alerts.length === 0 ? (
          <p className="text-xs text-text-tertiary">{tr('No open Dependabot alerts.')}</p>
        ) : (
          <ul className="space-y-2">
            {alerts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 text-xs">
                <Badge tone={severityTone(a.severity)}>{severityLabel(a.severity)}</Badge>
                <span className="font-jetbrains text-text-primary">{a.package}</span>
                {a.vulnerableRange && <span className="font-jetbrains text-text-tertiary">{a.vulnerableRange}</span>}
                {a.fixedIn && <span className="text-low">{tr('fixed in {v}', { v: a.fixedIn })}</span>}
                {a.relationship === 'transitive' && <span className="text-text-tertiary">{tr('(transitive)')}</span>}
                <span className="basis-full sm:basis-auto text-text-secondary">{a.summary}</span>
                <span className="font-jetbrains text-text-tertiary">{a.cveId ?? a.ghsaId}</span>
                {a.url && (
                  <a href={a.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                    #{a.number} <ExternalLink size={11} />
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

export default function GithubTab() {
  useI18n();
  const { me } = useAuth();
  const can = useCan();
  const canConnect = can('integrations.github');
  const canSync = can('inventory.write');
  const [connections, setConnections] = useState<GithubConnection[]>([]);
  const [repos, setRepos] = useState<GithubRepository[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<GithubConnection | 'new' | null>(null);
  const [removing, setRemoving] = useState<GithubConnection | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [ignored, setIgnored] = useState<Array<{ id: number; fullName: string }>>([]);
  const [ignoring, setIgnoring] = useState<GithubRepository | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, r, ig] = await Promise.all([githubApi.connections(), githubApi.repositories(), githubApi.ignored()]);
      setConnections(c);
      setRepos(r);
      setIgnored(ig);
      /* While a sync runs, look again in a few seconds. */
      if (poll.current) clearTimeout(poll.current);
      if (c.some((x) => x.syncing)) poll.current = setTimeout(() => void load(), 4000);
    } catch (err) {
      notifyError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { if (poll.current) clearTimeout(poll.current); };
  }, [load]);

  const sync = async (c: GithubConnection) => {
    try {
      await githubApi.sync(c.id);
      toast.success(tr('Sync started'));
      setConnections((list) => list.map((x) => (x.id === c.id ? { ...x, syncing: true } : x)));
      if (poll.current) clearTimeout(poll.current);
      poll.current = setTimeout(() => void load(), 3000);
    } catch (err) {
      notifyError(err);
    }
  };

  const remove = async (c: GithubConnection) => {
    try {
      await githubApi.remove(c.id);
      toast.success(tr('Connection deleted'));
      setRemoving(null);
      await load();
    } catch (err) {
      notifyError(err);
    }
  };

  const ignore = async (r: GithubRepository) => {
    try {
      await githubApi.ignore(r.assetId);
      toast.success(tr('{name} ignored', { name: r.name }));
      setIgnoring(null);
      await load();
    } catch (err) {
      notifyError(err);
    }
  };

  const restore = async (id: number, name: string) => {
    try {
      await githubApi.restore(id);
      toast.success(tr('{name} will be read again on the next sync', { name }));
      await load();
    } catch (err) {
      notifyError(err);
    }
  };

  const toggle = (id: number) => setExpanded((e) => { const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const totals = SEVERITIES.map((s) => [s, repos.reduce((n, r) => n + (r.alerts[s] ?? 0), 0)] as const);

  return (
    <div className="max-w-6xl mx-auto pb-12 space-y-6">
      <PageHeader
        title={`${me?.activeTenant?.name ?? tr('Company')} · GitHub`}
        subtitle={tr('Each repository becomes an asset with its direct dependencies, base images and runtimes, with exact versions, so vulnerability news is checked against the code the company ships. Read-only, once a day or on demand.')}
      />

      <Panel
        title={tr('Connections')}
        icon={<Github size={18} />}
        description={tr('A fine-grained access token or a GitHub App installation, read-only. Only admins can add or change them.')}
        actions={
          <>
            <Button variant="outline" size="sm" className="border-border-default bg-transparent text-text-secondary" onClick={() => void load()}><RefreshCw size={14} /> {tr('Refresh')}</Button>
            {canConnect && <Button size="sm" onClick={() => setEditing('new')}><Plus size={14} /> {tr('Connect GitHub')}</Button>}
          </>
        }
      >
        {loading ? (
          <p className="text-sm text-text-tertiary">{tr('Loading…')}</p>
        ) : connections.length === 0 ? (
          <EmptyState>{canConnect ? tr('No GitHub connection yet. Connect one to start.') : tr('No GitHub connection yet. A company admin can add one.')}</EmptyState>
        ) : (
          <div className="overflow-x-auto border border-border-default rounded-lg">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
                  <th className="px-3 py-2 font-medium">{tr('Name')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Access')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Repositories')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Last sync')}</th>
                  <th className="px-3 py-2 w-28"><span className="sr-only">{tr('Actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {connections.map((c) => {
                  const last = sqlUtc(c.lastSyncAt);
                  return (
                    <tr key={c.id} className="border-t border-border-default align-top">
                      <td className="px-3 py-2">
                        <div className="text-text-primary font-medium">{c.name}</div>
                        {c.lastError && <div className={`mt-0.5 text-[11px] ${c.status === 'error' ? 'text-critical' : 'text-medium'}`}>{c.lastError}</div>}
                      </td>
                      <td className="px-3 py-2 text-xs text-text-secondary">
                        {c.kind === 'pat' ? tr('Access token') : tr('GitHub App')}
                        {c.owner && <span className="block font-jetbrains text-text-tertiary">{c.owner}</span>}
                        {!c.dependabot && <span className="block text-text-tertiary">{tr('Dependabot off')}</span>}
                      </td>
                      <td className="px-3 py-2 font-jetbrains text-text-secondary">{c.repoCount}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <StatusBadge c={c} />
                        <span className="block mt-1 text-xs text-text-tertiary" title={last?.toLocaleString() ?? ''}>{last ? timeAgo(last) : '—'}</span>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {canSync && (
                          <button onClick={() => void sync(c)} disabled={c.syncing} className="p-1.5 rounded text-text-tertiary hover:text-accent hover:bg-accent/10 cursor-pointer disabled:opacity-40" aria-label={tr('Sync {name} now', { name: c.name })} title={tr('Sync now')}>
                            <RefreshCw size={14} className={c.syncing ? 'animate-spin' : ''} />
                          </button>
                        )}
                        {canConnect && (
                          <>
                            <button onClick={() => setEditing(c)} className="p-1.5 rounded text-text-tertiary hover:text-accent hover:bg-accent/10 cursor-pointer" aria-label={tr('Edit {name}', { name: c.name })}>
                              <Pencil size={14} />
                            </button>
                            <button onClick={() => setRemoving(c)} className="p-1.5 rounded text-text-tertiary hover:text-critical hover:bg-critical/10 cursor-pointer" aria-label={tr('Delete {name}', { name: c.name })}>
                              <Trash2 size={14} />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={tr('Repositories')}
        icon={<ShieldAlert size={18} />}
        description={
          <span className="flex flex-wrap items-center gap-1.5">
            {tr('Open Dependabot alerts:')}
            {totals.map(([s, n]) => <Badge key={s} tone={n ? severityTone(s) : 'neutral'}>{severityLabel(s)} {n}</Badge>)}
          </span>
        }
      >
        {repos.length === 0 ? (
          <EmptyState>{tr('No repositories yet. They appear here after the first sync.')}</EmptyState>
        ) : (
          <div className="overflow-x-auto border border-border-default rounded-lg">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
                  <th className="px-3 py-2 font-medium">{tr('Repository')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Language')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Technologies')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Dependabot')}</th>
                  <th className="px-3 py-2 font-medium">{tr('Last sync')}</th>
                  {canSync && <th className="px-3 py-2 w-10"><span className="sr-only">{tr('Actions')}</span></th>}
                </tr>
              </thead>
              <tbody>
                {repos.map((r) => {
                  const open = expanded.has(r.assetId);
                  const count = SEVERITIES.reduce((n, s) => n + (r.alerts[s] ?? 0), 0) + (r.alerts.unknown ?? 0);
                  const last = sqlUtc(r.lastSyncAt);
                  return [
                    <tr key={r.assetId} className="border-t border-border-default">
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5 text-text-primary font-medium">
                          {r.name}
                          {r.url && <a href={r.url} target="_blank" rel="noopener noreferrer" className="text-text-tertiary hover:text-accent" aria-label={tr('Open on GitHub')}><ExternalLink size={12} /></a>}
                        </div>
                        {r.defaultBranch && <div className="text-[11px] font-jetbrains text-text-tertiary">{r.defaultBranch}</div>}
                      </td>
                      <td className="px-3 py-2 text-text-secondary">{r.language ?? '—'}</td>
                      <td className="px-3 py-2 font-jetbrains text-text-secondary">{r.dependencies}</td>
                      <td className="px-3 py-2">
                        {count === 0 ? (
                          <span className="text-xs text-text-tertiary">{tr('None')}</span>
                        ) : (
                          <button onClick={() => toggle(r.assetId)} className="flex flex-wrap items-center gap-1 cursor-pointer" aria-expanded={open}>
                            {open ? <ChevronDown size={12} className="text-text-tertiary" /> : <ChevronRight size={12} className="text-text-tertiary" />}
                            {SEVERITIES.filter((s) => r.alerts[s]).map((s) => <Badge key={s} tone={severityTone(s)}>{severityLabel(s)} {r.alerts[s]}</Badge>)}
                          </button>
                        )}
                      </td>
                      <td className="px-3 py-2 text-xs text-text-secondary whitespace-nowrap" title={last?.toLocaleString() ?? ''}>{last ? timeAgo(last) : '—'}</td>
                      {canSync && (
                        <td className="px-3 py-2 text-right">
                          <button onClick={() => setIgnoring(r)} className="p-1.5 rounded text-text-tertiary hover:text-critical hover:bg-critical/10 cursor-pointer" aria-label={tr('Ignore {name}', { name: r.name })} title={tr('Ignore')}>
                            <EyeOff size={14} />
                          </button>
                        </td>
                      )}
                    </tr>,
                    open ? <AlertsRow key={`a-${r.assetId}`} repo={r} /> : null,
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}
        {ignored.length > 0 && (
          <div className="mt-4 rounded-md border border-border-default bg-bg-elevated/40 p-3">
            <p className="text-xs font-medium text-text-secondary mb-2">{tr('Ignored repositories ({n}): never read again until restored.', { n: ignored.length })}</p>
            <ul className="flex flex-wrap gap-2">
              {ignored.map((i) => (
                <li key={i.id} className="flex items-center gap-1 rounded border border-border-default px-2 py-1 text-xs font-jetbrains text-text-tertiary">
                  {i.fullName}
                  {canSync && (
                    <button onClick={() => void restore(i.id, i.fullName)} className="ml-1 p-0.5 rounded hover:text-accent cursor-pointer" aria-label={tr('Restore {name}', { name: i.fullName })} title={tr('Restore')}>
                      <RotateCcw size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="mt-3 text-[11px] text-text-tertiary">
          {tr('Repositories are also listed in Assets (type "Code repository"), where you can set their criticality and environment; their dependencies appear in Technologies as "name (ecosystem)".')}
        </p>
      </Panel>

      <ConnectionDialog editing={editing} onClose={() => setEditing(null)} onSaved={() => void load()} />

      <Dialog open={ignoring !== null} onOpenChange={(o) => { if (!o) setIgnoring(null); }}>
        <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-rajdhani text-xl">{tr('Ignore repository')}</DialogTitle>
            <DialogDescription className="text-text-secondary text-sm">
              {tr('{name} is removed from the inventory with its technologies and alerts, and later syncs skip it. You can restore it from the list of ignored repositories.', { name: ignoring?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => setIgnoring(null)}>{tr('Cancel')}</Button>
            <Button className="bg-critical hover:bg-critical/90" onClick={() => ignoring && void ignore(ignoring)}>{tr('Ignore')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={removing !== null} onOpenChange={(o) => { if (!o) setRemoving(null); }}>
        <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-rajdhani text-xl">{tr('Delete connection')}</DialogTitle>
            <DialogDescription className="text-text-secondary text-sm">
              {tr('{name} stops syncing and its credentials are deleted. The repository assets stay; delete them in Assets if you no longer need them.', { name: removing?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => setRemoving(null)}>{tr('Cancel')}</Button>
            <Button className="bg-critical hover:bg-critical/90" onClick={() => removing && void remove(removing)}>{tr('Delete')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
