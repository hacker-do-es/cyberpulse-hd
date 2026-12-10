import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ChevronDown, Combine, Download, FileJson, FileUp, HardDrive, MoreHorizontal, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { fetchTechStack, type AssetCriticality, type AssetRef, type TechStackItem } from '@/services/apiService';
import { ASSET_CRITICALITIES, ASSET_TYPES, assetApi, type Asset, type AssetImportSummary, type AssetInput, type AssetType } from '@/services/hdApi';
import { Panel, EmptyState, Field, Badge } from './ui';
import { inputCls, selectCls, notifyError } from './helpers';
import { tr, trMessage } from '@/lib/i18n';
import { assetTypeLabel, criticalityLabel } from './assetLabels';
import { DuplicateSuggestions, MergeDialog } from './AssetMerge';

/* ------------------------------------------------------------------ */
/*  Labels and small shared pieces (also used by the stack, My Stack   */
/*  and channels screens)                                              */
/* ------------------------------------------------------------------ */

const CRIT_CLS: Record<AssetCriticality, string> = {
  high: 'border-critical/50 text-critical bg-critical/10',
  medium: 'border-medium/50 text-medium bg-medium/10',
  low: 'border-border-default text-text-secondary bg-bg-elevated',
};

export function CriticalityBadge({ value }: { value: AssetCriticality }) {
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-jetbrains uppercase tracking-[0.06em] ${CRIT_CLS[value]}`}>
      {criticalityLabel(value)}
    </span>
  );
}

/* Asset names as compact chips, coloured by criticality. */
export function AssetChips({ assets, max = 6 }: { assets: AssetRef[] | undefined; max?: number }) {
  if (!assets?.length) return <span className="text-text-tertiary">—</span>;
  const shown = assets.slice(0, max);
  return (
    <span className="inline-flex flex-wrap gap-1">
      {shown.map((a) => (
        <span
          key={a.id}
          title={`${criticalityLabel(a.criticality)}${a.environment ? ` · ${a.environment}` : ''}`}
          className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[11px] font-jetbrains ${CRIT_CLS[a.criticality]}`}
        >
          {a.name}
        </span>
      ))}
      {assets.length > max && <span className="text-[11px] text-text-tertiary">+{assets.length - max}</span>}
    </span>
  );
}

/* Checkbox list in a popover to pick several items by id. */
export function MultiPicker<T extends { id: number }>({ items, selected, onChange, label, render, empty }: {
  items: T[];
  selected: number[];
  onChange: (ids: number[]) => void;
  label: string;
  render: (item: T) => string;
  empty: string;
}) {
  const [q, setQ] = useState('');
  const visible = items.filter((i) => !q || render(i).toLowerCase().includes(q.toLowerCase()));
  const toggle = (id: number) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={`${selectCls} flex items-center justify-between gap-2 text-left`} aria-label={label}>
          <span className={`truncate ${selected.length ? '' : 'text-text-tertiary'}`}>
            {selected.length ? items.filter((i) => selected.includes(i.id)).map(render).join(', ') : label}
          </span>
          <ChevronDown size={14} className="shrink-0 text-text-tertiary" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-2 bg-bg-card border-border-default" align="start">
        {items.length > 8 && (
          <Input placeholder={tr('Search…')} value={q} onChange={(e) => setQ(e.target.value)} className={`${inputCls} h-8 mb-2 text-sm`} />
        )}
        {items.length === 0 ? (
          <p className="text-xs text-text-tertiary p-2">{empty}</p>
        ) : (
          <ul className="max-h-64 overflow-y-auto space-y-0.5">
            {visible.map((i) => (
              <li key={i.id}>
                <label className="flex items-center gap-2 px-2 py-1 rounded hover:bg-bg-elevated cursor-pointer text-sm text-text-primary">
                  <input type="checkbox" checked={selected.includes(i.id)} onChange={() => toggle(i.id)} className="accent-[#E8533F]" />
                  <span className="truncate">{render(i)}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

/* ------------------------------------------------------------------ */
/*  Assets panel                                                       */
/* ------------------------------------------------------------------ */

const EMPTY: AssetInput = {
  name: '', type: 'server', criticality: 'medium', environment: '', hostname: '', ip: '', brand: '', model: '', owner: '', notes: '', stackItemIds: [],
};

/* "2026-12-05 20:15:00" (UTC) → local date. */
function sqlDate(s: string): string {
  const d = new Date(s.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString();
}

function techLabel(t: TechStackItem): string {
  return t.version ? `${t.technology} ${t.version}` : t.technology;
}

/* "nginx 1.22.1" using the version installed on the asset when it has one. */
/* A host can run dozens of technologies: show the first few and the count
   of the rest, with the whole list on hover. */
function TechList({ labels, max = 6 }: { labels: string[]; max?: number }) {
  if (labels.length === 0) return <span className="text-text-tertiary">—</span>;
  const shown = labels.slice(0, max);
  const rest = labels.length - shown.length;
  return (
    <span title={rest > 0 ? labels.join(', ') : undefined}>
      {shown.join(', ')}
      {rest > 0 && <span className="text-text-tertiary"> {tr('+{n} more', { n: rest })}</span>}
    </span>
  );
}

function installedLabel(t: TechStackItem, versions: Record<number, string> | undefined): string {
  const v = versions?.[t.id] || t.version;
  return v ? `${t.technology} ${v}` : t.technology;
}

export default function AssetManager({ canEdit, refreshKey, onChanged }: { canEdit: boolean; refreshKey?: number; onChanged?: () => void }) {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [stack, setStack] = useState<TechStackItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');
  /* Origin filter: every asset, only the ones an inventory agent keeps up
     to date, or only the hand-made ones (remembered per browser). */
  const [origin, setOrigin] = useState<'all' | 'agent' | 'manual'>(() => {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem('cyberpulse.assets.origin') : null;
    return v === 'agent' || v === 'manual' ? v : 'all';
  });
  useEffect(() => {
    localStorage.setItem('cyberpulse.assets.origin', origin);
  }, [origin]);
  const [editing, setEditing] = useState<{ id: number | null; values: AssetInput } | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<Asset | null>(null);
  /* Retiring: the asset and the reason being typed. */
  const [retiring, setRetiring] = useState<{ asset: Asset; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
  /* Retired assets are history: hidden unless asked for. */
  const [state, setState] = useState<'active' | 'retired' | 'all'>('active');
  const [importOpen, setImportOpen] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [mergeIds, setMergeIds] = useState<number[] | null>(null);
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      const [a, s] = await Promise.all([assetApi.list(), fetchTechStack()]);
      setAssets(a);
      setStack(s);
      setPicked((p) => p.filter((id) => a.some((x) => x.id === id)));
      setVersion((v) => v + 1);
    } catch (err) {
      notifyError(err, tr('Could not load the assets'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const techById = useMemo(() => new Map(stack.map((t) => [t.id, t])), [stack]);
  const assetName = useMemo(() => new Map(assets.map((a) => [a.id, a.name])), [assets]);

  const save = async () => {
    if (!editing || !editing.values.name.trim() || saving) return;
    setSaving(true);
    try {
      const v = { ...editing.values, name: editing.values.name.trim() };
      if (editing.id === null) await assetApi.create(v);
      else await assetApi.update(editing.id, v);
      toast.success(editing.id === null ? tr('Asset added') : tr('Asset saved'));
      setEditing(null);
      await load();
      onChanged?.();
    } catch (err) {
      notifyError(err);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (a: Asset) => {
    try {
      await assetApi.remove(a.id);
      setAssets((list) => list.filter((x) => x.id !== a.id));
      setConfirmDelete(null);
      onChanged?.();
    } catch (err) {
      notifyError(err);
    }
  };

  const retire = async () => {
    if (!retiring || !retiring.reason.trim() || busy) return;
    setBusy(true);
    try {
      const r = await assetApi.retire(retiring.asset.id, retiring.reason.trim());
      toast.success(r.retired > 1
        ? tr('{name} and {n} containers retired: {f} vulnerabilities resolved', { name: retiring.asset.name, n: r.retired - 1, f: r.findingsResolved })
        : tr('{name} retired: {f} vulnerabilities resolved', { name: retiring.asset.name, f: r.findingsResolved }));
      setRetiring(null);
      await load();
      onChanged?.();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  const reactivate = async (a: Asset) => {
    try {
      await assetApi.reactivate(a.id);
      toast.success(tr('{name} is active again', { name: a.name }));
      await load();
      onChanged?.();
    } catch (err) {
      notifyError(err);
    }
  };

  const retiredCount = assets.filter((a) => a.retiredAt).length;
  const agentCount = assets.filter((a) => a.agent).length;
  const visible = assets
    .filter((a) => state === 'all' || (state === 'retired' ? !!a.retiredAt : !a.retiredAt))
    .filter((a) => origin === 'all' || (origin === 'agent' ? !!a.agent : !a.agent)).filter((a) =>
    !filter || [a.name, a.hostname, a.ip, a.brand, a.model, a.environment, a.owner].join(' ').toLowerCase().includes(filter.toLowerCase())
  );

  const set = (patch: Partial<AssetInput>) => setEditing((e) => (e ? { ...e, values: { ...e.values, ...patch } } : e));

  return (
    <Panel
      title={tr('Assets')}
      icon={<HardDrive size={18} />}
      actions={
        <>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="border-border-default bg-transparent text-text-secondary">
                {tr('Import / export')} <ChevronDown size={14} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="bg-bg-card border-border-default text-text-primary">
              <DropdownMenuItem asChild className="cursor-pointer">
                <a href="/api/assets/export.csv"><Download size={14} /> {tr('Export CSV')}</a>
              </DropdownMenuItem>
              <DropdownMenuItem asChild className="cursor-pointer">
                <a href="/api/assets/sbom" download title={tr('Software bill of materials of every asset (CycloneDX 1.5 JSON), for audits and customers')}><FileJson size={14} /> {tr('Export SBOM')}</a>
              </DropdownMenuItem>
              {canEdit && (
                <DropdownMenuItem onClick={() => setImportOpen(true)} className="cursor-pointer"><FileUp size={14} /> {tr('Import CSV')}</DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {canEdit && picked.length >= 2 && (
            <Button variant="outline" size="sm" className="border-accent/50 bg-transparent text-accent" onClick={() => setMergeIds(picked)}>
              <Combine size={14} /> {tr('Merge {n}', { n: picked.length })}
            </Button>
          )}
          {canEdit && (
            <Button size="sm" onClick={() => setEditing({ id: null, values: { ...EMPTY } })}>
              <Plus size={14} /> {tr('Add asset')}
            </Button>
          )}
        </>
      }
    >
      {canEdit && <DuplicateSuggestions assets={assets} refreshKey={version} onReview={(ids) => setMergeIds(ids)} />}

      {(assets.length > 8 || agentCount > 0 || retiredCount > 0) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {assets.length > 8 && (
            <Input placeholder={tr('Filter {n} assets…', { n: assets.length })} value={filter} onChange={(e) => setFilter(e.target.value)} className={`${inputCls} max-w-xs`} />
          )}
          {agentCount > 0 && (
            <label className="flex items-center gap-2 text-xs text-text-secondary">
              {tr('Origin')}
              <select className={`${selectCls} w-auto`} value={origin} onChange={(e) => setOrigin(e.target.value as typeof origin)}>
                <option value="all">{tr('All ({n})', { n: assets.length })}</option>
                <option value="agent">{tr('Inventoried by agent ({n})', { n: agentCount })}</option>
                <option value="manual">{tr('Added by hand ({n})', { n: assets.length - agentCount })}</option>
              </select>
            </label>
          )}
          {retiredCount > 0 && (
            <label className="flex items-center gap-2 text-xs text-text-secondary">
              {tr('State')}
              <select className={`${selectCls} w-auto`} value={state} onChange={(e) => setState(e.target.value as typeof state)}>
                <option value="active">{tr('In service ({n})', { n: assets.length - retiredCount })}</option>
                <option value="retired">{tr('Retired ({n})', { n: retiredCount })}</option>
                <option value="all">{tr('All ({n})', { n: assets.length })}</option>
              </select>
            </label>
          )}
          {(origin !== 'all' || state !== 'all') && <span className="text-xs text-text-tertiary">{tr('{n} shown', { n: visible.length })}</span>}
        </div>
      )}

      {loading ? (
        <p className="text-sm text-text-tertiary">{tr('Loading…')}</p>
      ) : assets.length === 0 ? (
        <EmptyState>
          {tr('No assets yet.')} {canEdit ? tr('Add them here, or list them in the "assets" column when importing the stack CSV.') : tr('Ask an admin of your company to add them.')}
        </EmptyState>
      ) : (
        <div className="overflow-x-auto border border-border-default rounded-lg">
          {/* Fixed layout: long container names, hostnames and technology
              lists wrap inside their column instead of widening the table. */}
          <table className="w-full min-w-[720px] table-fixed text-sm">
            <colgroup>
              {canEdit && <col className="w-9" />}
              <col className="w-[34%]" />
              <col className="w-[104px]" />
              <col className="w-[24%]" />
              <col />
              {canEdit && <col className="w-12" />}
            </colgroup>
            <thead>
              <tr className="text-left text-[10px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary bg-bg-elevated">
                {canEdit && <th className="px-2 py-2"><span className="sr-only">{tr('Select')}</span></th>}
                <th className="px-3 py-2 font-medium">{tr('Asset')}</th>
                <th className="px-3 py-2 font-medium">{tr('Criticality')}</th>
                <th className="px-3 py-2 font-medium">{tr('Hostname / IP')}</th>
                <th className="px-3 py-2 font-medium">{tr('Technologies')}</th>
                {canEdit && <th className="px-2 py-2"><span className="sr-only">{tr('Actions')}</span></th>}
              </tr>
            </thead>
            <tbody>
              {visible.map((a) => (
                <tr key={a.id} className={`border-t border-border-default hover:bg-bg-elevated/50 align-top ${a.retiredAt ? 'opacity-60' : ''}`}>
                  {canEdit && (
                    <td className="px-2 py-2.5">
                      <input
                        type="checkbox"
                        checked={picked.includes(a.id)}
                        onChange={(e) => setPicked((p) => (e.target.checked ? [...p, a.id] : p.filter((x) => x !== a.id)))}
                        aria-label={tr('Select {name}', { name: a.name })}
                      />
                    </td>
                  )}
                  <td className="px-3 py-2 [overflow-wrap:anywhere]">
                    <div className="text-text-primary font-medium">{a.name}</div>
                    <div className="text-[11px] text-text-tertiary">
                      {assetTypeLabel(a.type)}{a.environment ? ` · ${a.environment}` : ''}
                      {(a.brand || a.model) ? ` · ${[a.brand, a.model].filter(Boolean).join(' ')}` : ''}
                      {a.parentAssetId && assetName.get(a.parentAssetId) ? ` · ${tr('on {host}', { host: assetName.get(a.parentAssetId)! })}` : ''}
                      {a.agent && <span className="ml-1.5 align-middle"><Badge tone="accent">{tr('Agent')}</Badge></span>}
                      {a.retiredAt && <span className="ml-1.5 align-middle"><Badge tone="warn">{tr('Retired')}</Badge></span>}
                    </div>
                    {a.retiredAt && (
                      <div className="text-[11px] text-text-tertiary mt-0.5">
                        {a.retiredBy === 'agent'
                          ? tr('Retired {date} by the agent: the container stopped showing up on its host', { date: sqlDate(a.retiredAt) })
                          : tr('Retired {date} by {user}', { date: sqlDate(a.retiredAt), user: a.retiredBy ?? '—' })}
                        {a.retiredReason && <span className="italic"> · “{a.retiredReason}”</span>}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2"><CriticalityBadge value={a.criticality} /></td>
                  <td className="px-3 py-2 text-text-secondary font-jetbrains text-xs [overflow-wrap:anywhere]">
                    <div>{a.hostname ?? '—'}</div>
                    {a.ip && <div className="text-text-tertiary">{a.ip}</div>}
                  </td>
                  <td className="px-3 py-2 text-text-secondary text-xs [overflow-wrap:anywhere]">
                    <TechList labels={a.stackItemIds.map((id) => techById.get(id)).filter(Boolean).map((t) => installedLabel(t!, a.stackVersions))} />
                  </td>
                  {canEdit && (
                    <td className="px-2 py-2 text-center">
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          className="p-1.5 rounded text-text-tertiary hover:text-accent hover:bg-accent/10 cursor-pointer"
                          aria-label={tr('Actions for {name}', { name: a.name })}
                        >
                          <MoreHorizontal size={16} />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="bg-bg-card border-border-default text-text-primary">
                          <DropdownMenuItem
                            className="cursor-pointer"
                            onClick={() => setEditing({
                              id: a.id,
                              values: {
                                name: a.name, type: a.type, criticality: a.criticality, environment: a.environment ?? '', hostname: a.hostname ?? '',
                                ip: a.ip ?? '', brand: a.brand ?? '', model: a.model ?? '', owner: a.owner ?? '', notes: a.notes ?? '', stackItemIds: a.stackItemIds,
                                stackVersions: { ...(a.stackVersions ?? {}) },
                              },
                            })}
                          >
                            <Pencil size={14} /> {tr('Edit')}
                          </DropdownMenuItem>
                          <DropdownMenuItem asChild className="cursor-pointer">
                            <a href={`/api/assets/${a.id}/sbom`} download><FileJson size={14} /> {tr('Download SBOM')}</a>
                          </DropdownMenuItem>
                          {a.retiredAt ? (
                            <DropdownMenuItem className="cursor-pointer" onClick={() => void reactivate(a)}>
                              <ArchiveRestore size={14} /> {tr('Put back in service')}
                            </DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem className="cursor-pointer" onClick={() => setRetiring({ asset: a, reason: '' })}>
                              <Archive size={14} /> {tr('Retire: it no longer exists')}
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator className="bg-border-default" />
                          <DropdownMenuItem className="cursor-pointer text-critical focus:text-critical" onClick={() => setConfirmDelete(a)}>
                            <Trash2 size={14} /> {tr('Remove')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={editing !== null} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-rajdhani text-xl">{editing?.id === null ? tr('Add asset') : tr('Edit asset')}</DialogTitle>
            <DialogDescription className="text-text-tertiary text-xs">
              {tr('Asset details stay inside CyberPulse. Digests only list affected asset names on channels where you turn it on, and never on LinkedIn.')}
            </DialogDescription>
          </DialogHeader>
          {editing && (
            <form className="grid grid-cols-1 sm:grid-cols-2 gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <Field label={tr('Name *')} htmlFor="as-name">
                <Input id="as-name" value={editing.values.name} onChange={(e) => set({ name: e.target.value })} className={inputCls} maxLength={100} autoFocus placeholder="WEB01" />
              </Field>
              <Field label={tr('Type')} htmlFor="as-type">
                <select id="as-type" className={selectCls} value={editing.values.type} onChange={(e) => set({ type: e.target.value as AssetType })}>
                  {ASSET_TYPES.map((t) => <option key={t} value={t}>{assetTypeLabel(t)}</option>)}
                </select>
              </Field>
              <Field label={tr('Criticality')} htmlFor="as-crit">
                <select id="as-crit" className={selectCls} value={editing.values.criticality} onChange={(e) => set({ criticality: e.target.value as AssetCriticality })}>
                  {ASSET_CRITICALITIES.map((c) => <option key={c} value={c}>{criticalityLabel(c)}</option>)}
                </select>
              </Field>
              <Field label={tr('Environment')} htmlFor="as-env">
                <Input id="as-env" value={editing.values.environment ?? ''} onChange={(e) => set({ environment: e.target.value })} className={inputCls} maxLength={50} placeholder={tr('prod, dev, test…')} list="as-env-list" />
                <datalist id="as-env-list"><option value="prod" /><option value="dev" /><option value="test" /><option value="staging" /></datalist>
              </Field>
              <Field label={tr('Hostname')} htmlFor="as-host">
                <Input id="as-host" value={editing.values.hostname ?? ''} onChange={(e) => set({ hostname: e.target.value })} className={`${inputCls} font-jetbrains`} maxLength={253} placeholder="web01.example.local" />
              </Field>
              <Field label={tr('IP address')} hint={tr('Several allowed, comma separated.')} htmlFor="as-ip">
                <Input id="as-ip" value={editing.values.ip ?? ''} onChange={(e) => set({ ip: e.target.value })} className={`${inputCls} font-jetbrains`} maxLength={500} placeholder="10.0.0.10" />
              </Field>
              <Field label={tr('Brand')} htmlFor="as-brand">
                <Input id="as-brand" value={editing.values.brand ?? ''} onChange={(e) => set({ brand: e.target.value })} className={inputCls} maxLength={100} placeholder="Dell, Fortinet, Microsoft…" />
              </Field>
              <Field label={tr('Model')} htmlFor="as-model">
                <Input id="as-model" value={editing.values.model ?? ''} onChange={(e) => set({ model: e.target.value })} className={inputCls} maxLength={100} placeholder="PowerEdge R650" />
              </Field>
              <Field label={tr('Owner')} htmlFor="as-owner">
                <Input id="as-owner" value={editing.values.owner ?? ''} onChange={(e) => set({ owner: e.target.value })} className={inputCls} maxLength={100} />
              </Field>
              <Field label={tr('Technologies it runs')}>
                <MultiPicker
                  items={stack}
                  selected={editing.values.stackItemIds ?? []}
                  onChange={(ids) => set({ stackItemIds: ids })}
                  label={tr('Pick from the stack…')}
                  render={techLabel}
                  empty={tr('The stack is empty.')}
                />
              </Field>
              {(editing.values.stackItemIds?.length ?? 0) > 0 && (
                <div className="sm:col-span-2 rounded-md border border-border-default p-3">
                  <div className="text-[11px] font-jetbrains uppercase tracking-[0.08em] text-text-tertiary mb-1">{tr('Installed versions')}</div>
                  <p className="text-[11px] text-text-tertiary mb-2">
                    {tr('The version on this asset is what vulnerabilities are checked against. Empty = the version in Technologies.')}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {(editing.values.stackItemIds ?? []).map((id) => techById.get(id)).filter((t): t is TechStackItem => !!t).map((t) => (
                      <label key={t.id} className="flex items-center gap-2 text-sm">
                        <span className="flex-1 truncate text-text-secondary" title={t.technology}>{t.technology}</span>
                        <Input
                          value={editing.values.stackVersions?.[t.id] ?? ''}
                          onChange={(e) => set({ stackVersions: { ...(editing.values.stackVersions ?? {}), [t.id]: e.target.value } })}
                          className={`${inputCls} font-jetbrains w-36 h-8`}
                          maxLength={100}
                          placeholder={t.version || tr('version')}
                          aria-label={tr('Version of {tech} on this asset', { tech: t.technology })}
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )}
              <div className="sm:col-span-2">
                <Field label={tr('Notes')} htmlFor="as-notes">
                  <Textarea id="as-notes" value={editing.values.notes ?? ''} onChange={(e) => set({ notes: e.target.value })} className={inputCls} maxLength={1000} rows={2} />
                </Field>
              </div>
              <button type="submit" className="hidden" />
            </form>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => setEditing(null)}>{tr('Cancel')}</Button>
            <Button onClick={() => void save()} disabled={saving || !editing?.values.name.trim()}>{saving ? tr('Working…') : tr('Save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {canEdit && (
        <MergeDialog
          assets={assets}
          ids={mergeIds}
          onClose={() => setMergeIds(null)}
          onMerged={async () => { setPicked([]); await load(); onChanged?.(); }}
        />
      )}

      {canEdit && (
        <AssetCsvImportDialog
          open={importOpen}
          onOpenChange={setImportOpen}
          onImported={async () => { await load(); onChanged?.(); }}
        />
      )}

      <Dialog open={retiring !== null} onOpenChange={(o) => { if (!o) setRetiring(null); }}>
        <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-rajdhani text-xl">{tr('Retire {name}', { name: retiring?.asset.name ?? '' })}</DialogTitle>
            <DialogDescription className="text-text-secondary text-sm">
              {tr('For an asset that no longer exists (removed container, decommissioned server). Its open vulnerabilities are closed as resolved with your reason, and it leaves news and digests. The history is kept, and you can put it back in service.')}
            </DialogDescription>
          </DialogHeader>
          {retiring && assets.some((x) => x.parentAssetId === retiring.asset.id && !x.retiredAt) && (
            <p className="text-xs text-medium">{tr('Its {n} containers are retired too.', { n: assets.filter((x) => x.parentAssetId === retiring.asset.id && !x.retiredAt).length })}</p>
          )}
          {retiring?.asset.agent && (
            <p className="text-xs text-text-tertiary">{tr('If its inventory agent reports it again, it is back in service by itself and whatever is still vulnerable reopens.')}</p>
          )}
          <Field label={tr('Reason')}>
            <Textarea
              value={retiring?.reason ?? ''}
              onChange={(e) => setRetiring((r) => (r ? { ...r, reason: e.target.value } : r))}
              maxLength={300}
              placeholder={tr('e.g. Container removed from the development machine')}
              className={inputCls}
              autoFocus
            />
          </Field>
          <DialogFooter className="gap-2">
            <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => setRetiring(null)}>{tr('Cancel')}</Button>
            <Button disabled={!retiring?.reason.trim() || busy} onClick={() => void retire()}>{busy ? tr('Retiring…') : tr('Retire')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmDelete !== null} onOpenChange={(o) => { if (!o) setConfirmDelete(null); }}>
        <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-rajdhani text-xl">{tr('Remove asset')}</DialogTitle>
            <DialogDescription className="text-text-secondary text-sm">
              {tr('Remove {name}? It is unlinked from the stack; the technologies stay.', { name: confirmDelete?.name ?? '' })}
              {' '}{tr('Its vulnerabilities and their history are deleted too: if it no longer exists, retire it instead.')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => setConfirmDelete(null)}>{tr('Cancel')}</Button>
            <Button className="bg-critical hover:bg-critical/90" onClick={() => confirmDelete && void remove(confirmDelete)}>{tr('Remove')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}

/* ------------------------------------------------------------------ */
/*  CSV import                                                         */
/* ------------------------------------------------------------------ */

function AssetCsvImportDialog({ open, onOpenChange, onImported }: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onImported: () => Promise<void>;
}) {
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [preview, setPreview] = useState<AssetImportSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setCsv(null);
    setFileName('');
    setPreview(null);
    setMode('merge');
    if (fileRef.current) fileRef.current.value = '';
  };

  const runPreview = async (text: string, m: 'merge' | 'replace') => {
    setBusy(true);
    try {
      setPreview(await assetApi.importCsv(text, m, true));
    } catch (err) {
      notifyError(err);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 1024 * 1024) {
      toast.error(tr('The file is larger than 1 MB'));
      return;
    }
    const text = await file.text();
    setCsv(text);
    setFileName(file.name);
    await runPreview(text, mode);
  };

  const confirm = async () => {
    if (!csv) return;
    setBusy(true);
    try {
      const r = await assetApi.importCsv(csv, mode, false);
      toast.success(tr('Assets imported: {c} new, {u} updated, {d} removed', { c: r.created ?? 0, u: r.updated ?? 0, d: r.deleted ?? 0 }));
      await onImported();
      reset();
      onOpenChange(false);
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="bg-bg-card border-border-default text-text-primary sm:max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-rajdhani text-xl">{tr('Import assets from CSV')}</DialogTitle>
          <DialogDescription className="text-text-tertiary text-xs">
            {tr('Columns:')} <code className="font-jetbrains text-text-secondary">name, type, criticality, environment, hostname, ip, brand, model, owner, notes, technologies</code>
            {tr('. Only name is required; English or Spanish headers and values (e.g. "servidor", "alta"). Several IPs or technologies in one cell: separate them with |. Technologies are matched to the stack by name ("PHP") or name and version ("PHP 8.2"). A column left out keeps the current value.')}{' '}
            <a href="/api/assets/template.csv" className="text-accent hover:underline">{tr('Download template')}</a>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <label
            className="flex flex-col items-center justify-center gap-2 border border-dashed border-border-default rounded-lg py-8 cursor-pointer hover:border-accent/60 hover:bg-accent/5 transition-colors"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); void onFile(e.dataTransfer.files?.[0]); }}
          >
            <Upload size={22} className="text-accent" />
            <span className="text-sm text-text-secondary">{fileName || tr('Choose a .csv file or drop it here')}</span>
            <input ref={fileRef} type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => void onFile(e.target.files?.[0])} />
          </label>

          <fieldset className="flex flex-wrap gap-4 text-sm">
            <legend className="sr-only">{tr('Import mode')}</legend>
            {(['merge', 'replace'] as const).map((m) => (
              <label key={m} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="asset-mode"
                  checked={mode === m}
                  onChange={() => { setMode(m); if (csv) void runPreview(csv, m); }}
                  className="accent-[#E8533F]"
                />
                <span className="text-text-primary">{m === 'merge' ? tr('Add new and update existing') : tr('Replace all assets')}</span>
              </label>
            ))}
          </fieldset>

          {preview && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Badge tone="ok">{preview.toCreate} {tr('new')}</Badge>
                {preview.toUpdate > 0 && <Badge>{preview.toUpdate} {tr('to update')}</Badge>}
                {preview.toDelete > 0 && <Badge tone="warn">{preview.toDelete} {tr('will be removed')}</Badge>}
                {preview.duplicatesInFile > 0 && <Badge>{preview.duplicatesInFile} {tr('duplicated in file')}</Badge>}
                {preview.errorCount > 0 && <Badge tone="bad">{preview.errorCount} {tr('invalid rows')}</Badge>}
              </div>

              {preview.toDelete > 0 && (
                <p className="text-xs text-high">{tr('Not in the file, will be removed:')} {preview.deleteNames.join(', ')}{preview.toDelete > preview.deleteNames.length ? '…' : ''}</p>
              )}
              {preview.unknownTechnologies.length > 0 && (
                <p className="text-xs text-medium">{tr('Not in the stack, will not be linked:')} {preview.unknownTechnologies.join(', ')}</p>
              )}
              {preview.errors.length > 0 && (
                <ul className="text-xs text-critical space-y-0.5 max-h-24 overflow-y-auto">
                  {preview.errors.map((e, i) => (
                    <li key={i}>{e.line > 0 ? tr('Line {n}: ', { n: e.line }) : ''}{trMessage(e.message)}</li>
                  ))}
                </ul>
              )}

              {(preview.preview?.length ?? 0) > 0 && (
                <div className="border border-border-default rounded-lg max-h-64 overflow-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-bg-elevated">
                      <tr className="text-left text-text-tertiary font-jetbrains uppercase text-[10px]">
                        <th className="px-3 py-1.5">{tr('Asset')}</th><th className="px-3 py-1.5">{tr('Type')}</th>
                        <th className="px-3 py-1.5">{tr('Criticality')}</th><th className="px-3 py-1.5">{tr('Hostname / IP')}</th>
                        <th className="px-3 py-1.5">{tr('Technologies')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.preview!.map((r, i) => (
                        <tr key={i} className="border-t border-border-default">
                          <td className="px-3 py-1.5 text-text-primary whitespace-nowrap">
                            {r.name} {r.action === 'update' && <span className="text-[10px] text-text-tertiary">({tr('update')})</span>}
                          </td>
                          <td className="px-3 py-1.5 text-text-secondary">{r.type ? assetTypeLabel(r.type) : ''}</td>
                          <td className="px-3 py-1.5">{r.criticality ? <CriticalityBadge value={r.criticality} /> : ''}</td>
                          <td className="px-3 py-1.5 text-text-secondary font-jetbrains">{[r.hostname, r.ip].filter(Boolean).join(' · ')}</td>
                          <td className="px-3 py-1.5 text-text-secondary">{(r.technologies ?? []).join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" className="border-border-default bg-transparent text-text-secondary" onClick={() => onOpenChange(false)}>
            {tr('Cancel')}
          </Button>
          <Button onClick={() => void confirm()} disabled={busy || !preview || preview.valid === 0}>
            {busy ? tr('Working…') : mode === 'replace' ? tr('Replace assets') : tr('Import {n}', { n: preview?.valid ?? '' })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
