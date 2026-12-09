import { useState, useMemo, useEffect, memo } from 'react';
import { motion } from 'framer-motion';
import { Search, RefreshCw, ChevronLeft, ChevronRight, Server, Building2, ShieldAlert, ShieldCheck, ShieldQuestion, Hourglass } from 'lucide-react';
import FilterMenu from './hd/FilterMenu';
import { toolbarControlCls } from './hd/helpers';
import type { AssetRef, TechStackNewsArticle, VulnStatus } from '@/services/apiService';
import { AssetChips } from './hd/AssetManager';
import { criticalityLabel } from './hd/assetLabels';
import { timeAgo } from '@/lib/dateUtils';
import { locale, tr, useI18n } from '@/lib/i18n';

interface MyStackTabProps {
  articles: TechStackNewsArticle[];
  loading: boolean;
  refreshing: boolean;
  lastUpdated: Date | null;
  onRefresh: () => void;
  onSelectArticle: (id: string) => void;
  selectedArticleId: string | null;
  statistics: {
    totalArticles: number;
    matchedArticles: number;
    byTechnology: Record<string, number>;
    bySeverity: Record<string, number>;
  };
  techStackCount: number;
  /* All-companies view (platform staff, no company picked): the companies
     whose stacks were matched. Adds a company filter and company chips. */
  companies?: Array<{ id: number; name: string }>;
}

type SortOption = 'score' | 'date' | 'severity';

/* Version verification filter: 'unverified' groups pending + unverified. */
type VulnFilter = 'all' | 'affected' | 'not_affected' | 'unverified' | 'no_cve';

function vulnGroup(status: VulnStatus | undefined): Exclude<VulnFilter, 'all'> {
  if (status === 'affected' || status === 'not_affected' || status === 'no_cve') return status;
  return 'unverified';
}

const VULN_RANK: Record<VulnStatus, number> = { affected: 4, unverified: 3, pending: 2, not_affected: 1, no_cve: 0 };

const VULN_FILTERS: { key: VulnFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'affected', label: 'Affects you' },
  { key: 'not_affected', label: 'Not affected' },
  { key: 'unverified', label: 'Unverified' },
  { key: 'no_cve', label: 'No CVE' },
];

const severityRank: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const sortOptions: { key: SortOption; label: string }[] = [
  { key: 'score', label: 'Most relevant' },
  { key: 'date', label: 'Newest' },
  { key: 'severity', label: 'By severity' },
];

export default function MyStackTab({
  articles,
  loading,
  refreshing,
  lastUpdated,
  onRefresh,
  onSelectArticle,
  selectedArticleId,
  statistics,
  techStackCount,
  companies,
}: MyStackTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sortBy, setSortBy] = useState<SortOption>('score');
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [selectedTech, setSelectedTech] = useState<string[]>([]);
  const [selectedAssets, setSelectedAssets] = useState<number[]>([]);
  const [selectedCompanies, setSelectedCompanies] = useState<number[]>([]);
  const [vulnFilter, setVulnFilter] = useState<VulnFilter>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('cyberpulse.mystack.vuln') : null;
    return (VULN_FILTERS.some((f) => f.key === saved) ? saved : 'all') as VulnFilter;
  });

  useEffect(() => {
    localStorage.setItem('cyberpulse.mystack.vuln', vulnFilter);
  }, [vulnFilter]);

  /* The company filter narrows every other filter's options and counts. */
  const scoped = useMemo(
    () => (selectedCompanies.length > 0
      ? articles
        .filter((a) => (a.tenants ?? []).some((t) => selectedCompanies.includes(t.id)))
        .map((a) => {
          const assets = (a.affectedAssets ?? []).filter((as) => as.tenantId === undefined || selectedCompanies.includes(as.tenantId));
          const keep = new Set(assets.map((as) => as.id));
          /* Verdict of the picked companies only (worst first). */
          const status = (a.tenants ?? [])
            .filter((t) => selectedCompanies.includes(t.id))
            .map((t) => t.status)
            .sort((x, y) => VULN_RANK[y] - VULN_RANK[x])[0];
          return {
            ...a,
            affectedAssets: assets,
            vuln: a.vuln && status
              ? { ...a.vuln, status, units: a.vuln.units.filter((u) => u.assetId === null || keep.has(u.assetId)) }
              : a.vuln,
          };
        })
      : articles),
    [articles, selectedCompanies]
  );

  const vulnCounts = useMemo(() => {
    const c: Record<Exclude<VulnFilter, 'all'>, number> = { affected: 0, not_affected: 0, unverified: 0, no_cve: 0 };
    for (const a of scoped) c[vulnGroup(a.vuln?.status)]++;
    return c;
  }, [scoped]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(searchQuery), 180);
    return () => clearTimeout(id);
  }, [searchQuery]);

  const categories = useMemo(
    () => Array.from(new Set(scoped.map((a) => a.category))).sort(),
    [scoped]
  );

  const technologies = useMemo(
    () => Array.from(new Set(scoped.flatMap((a) => a.matchedTechnologies))).sort(),
    [scoped]
  );
  const techCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const a of scoped) for (const t of a.matchedTechnologies) c[t] = (c[t] || 0) + 1;
    return c;
  }, [scoped]);

  /* Assets affected by at least one article, most critical first, with counts. */
  const affectedAssets = useMemo(() => {
    const byId = new Map<number, { asset: AssetRef; count: number }>();
    for (const a of scoped) {
      for (const asset of a.affectedAssets ?? []) {
        const e = byId.get(asset.id);
        if (e) e.count++;
        else byId.set(asset.id, { asset, count: 1 });
      }
    }
    const rank = { high: 2, medium: 1, low: 0 } as const;
    return Array.from(byId.values()).sort((x, y) => rank[y.asset.criticality] - rank[x.asset.criticality] || y.count - x.count);
  }, [scoped]);

  /* Companies with at least one matched article, most articles first. */
  const companyCounts = useMemo(() => {
    if (!companies) return [];
    const counts = new Map<number, number>();
    for (const a of articles) for (const t of a.tenants ?? []) counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
    return companies
      .map((c) => ({ ...c, count: counts.get(c.id) ?? 0 }))
      .filter((c) => c.count > 0)
      .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
  }, [articles, companies]);

  const filteredAndSorted = useMemo(() => {
    let filtered = [...scoped];


    if (vulnFilter !== 'all') {
      filtered = filtered.filter((a) => vulnGroup(a.vuln?.status) === vulnFilter);
    }

    if (selectedAssets.length > 0) {
      filtered = filtered.filter((a) => (a.affectedAssets ?? []).some((as) => selectedAssets.includes(as.id)));
    }

    if (selectedCategories.length > 0) {
      filtered = filtered.filter((a) => selectedCategories.includes(a.category));
    }

    if (selectedTech.length > 0) {
      filtered = filtered.filter((a) =>
        a.matchedTechnologies.some((tech) => selectedTech.includes(tech))
      );
    }

    if (debouncedSearch.trim()) {
      const q = debouncedSearch.toLowerCase();
      filtered = filtered.filter(
        (a) =>
          a.title.toLowerCase().includes(q) ||
          a.summary.toLowerCase().includes(q) ||
          a.matchedTechnologies.some((tech) => tech.toLowerCase().includes(q)) ||
          (a.affectedAssets ?? []).some((as) => as.name.toLowerCase().includes(q)) ||
          (a.tenants ?? []).some((t) => t.name.toLowerCase().includes(q))
      );
    }

    const sorted = [...filtered];
    switch (sortBy) {
      case 'severity':
        sorted.sort((a, b) => severityRank[b.severity] - severityRank[a.severity]);
        break;
      case 'date':
        sorted.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());
        break;
      case 'score':
      default:
        sorted.sort((a, b) => b.matchScore - a.matchScore);
        break;
    }

    return sorted;
  }, [scoped, selectedCategories, selectedTech, selectedAssets, debouncedSearch, sortBy, vulnFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredAndSorted.length / pageSize));
  const startIndex = (page - 1) * pageSize;
  const paginatedArticles = filteredAndSorted.slice(startIndex, startIndex + pageSize);

  useEffect(() => {
    setPage(1);
  }, [selectedCategories, selectedTech, selectedAssets, selectedCompanies, debouncedSearch, sortBy, pageSize, vulnFilter]);

  if (techStackCount === 0 && companies && !loading) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4 px-8 text-center">
        <Building2 size={48} className="text-text-tertiary" />
        <p className="text-sm text-text-secondary font-inter max-w-md">
          {tr("No active company has technologies in its stack yet.")}
        </p>
      </div>
    );
  }

  if (techStackCount === 0 && !companies) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4 px-8 text-center">
        <Server size={48} className="text-text-tertiary" />
        <h3 className="text-lg font-semibold font-inter text-text-primary">
          {tr("Configure Your Tech Stack")}
        </h3>
        <p className="text-sm text-text-secondary font-inter max-w-md">
          {tr("Add your technologies (PHP, Apache, WordPress, etc.) in the Technologies tab to receive personalized security news relevant to your infrastructure.")}
        </p>
        <p className="text-xs text-text-tertiary font-jetbrains">
          {tr("Technologies → Import CSV or Add")}
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-4">
        <motion.div
          animate={{ rotate: 360 }}
          transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
        >
          <RefreshCw size={32} className="text-accent" />
        </motion.div>
        <p className="text-text-secondary text-sm font-inter font-medium">
          {tr("Analyzing articles for your tech stack...")}
        </p>
        <p className="text-text-tertiary text-xs font-jetbrains">
          {tr("Matching against")} {techStackCount} {techStackCount === 1 ? 'technology' : 'technologies'}
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto pb-12">
      {/* Version verdict: the filter that matters most, with its counts. */}
      <div className="flex flex-wrap items-center gap-2 mb-3" role="group" aria-label={tr("Verification")}>
        {VULN_FILTERS.map((f) => {
          const active = vulnFilter === f.key;
          const count = f.key === 'all' ? scoped.length : vulnCounts[f.key];
          const tone = f.key === 'affected' && count > 0 ? 'text-critical' : '';
          return (
            <button
              key={f.key}
              onClick={() => setVulnFilter(f.key)}
              aria-pressed={active}
              className={`h-9 px-3.5 rounded-full border text-[13px] transition-colors cursor-pointer
                ${active ? 'border-accent bg-accent/10 text-accent font-semibold' : `border-border-default text-text-secondary hover:text-text-primary ${tone}`}`}
            >
              {tr(f.label)} <span className="ml-1 text-xs opacity-75">{count}</span>
            </button>
          );
        })}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <label className="relative flex-1 min-w-[220px]">
          <span className="sr-only">{tr("Search articles...")}</span>
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary pointer-events-none" />
          <input
            type="text"
            placeholder={tr("Search articles...")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full h-10 pl-9 pr-3 bg-bg-input border border-border-default rounded-lg text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:border-accent"
          />
        </label>
        {companies && (
          <FilterMenu
            label={tr("Companies")}
            options={companyCounts.map((c) => ({ value: c.id, label: c.name, count: c.count }))}
            selected={selectedCompanies}
            onChange={setSelectedCompanies}
          />
        )}
        <FilterMenu
          label={tr("Technologies")}
          options={technologies.map((t) => ({ value: t, label: t, count: techCounts[t] }))}
          selected={selectedTech}
          onChange={setSelectedTech}
        />
        <FilterMenu
          label={tr("Assets")}
          options={affectedAssets.map(({ asset, count }) => ({ value: asset.id, label: `${asset.name} · ${criticalityLabel(asset.criticality)}`, count }))}
          selected={selectedAssets}
          onChange={setSelectedAssets}
        />
        <FilterMenu
          label={tr("Categories")}
          options={categories.map((c) => ({ value: c, label: tr(c) }))}
          selected={selectedCategories}
          onChange={setSelectedCategories}
        />
        <select aria-label={tr("Sort by")} value={sortBy} onChange={(e) => setSortBy(e.target.value as SortOption)} className={toolbarControlCls}>
          {sortOptions.map((o) => <option key={o.key} value={o.key}>{tr(o.label)}</option>)}
        </select>
        <button
          onClick={onRefresh}
          disabled={refreshing}
          className="h-10 w-10 flex items-center justify-center rounded-lg border border-border-default text-text-secondary hover:text-accent hover:border-accent/50 transition-colors cursor-pointer disabled:opacity-50"
          title={lastUpdated ? tr('Last updated: {time}', { time: lastUpdated.toLocaleTimeString(locale()) }) : tr('Refresh')}
          aria-label={tr('Refresh')}
        >
          <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Count and freshness */}
      <div className="mb-3 flex items-center gap-3 text-xs text-text-tertiary">
        <span>
          {filteredAndSorted.length === 0
            ? tr('0 articles')
            : tr('{from}-{to} of {total} articles', { from: startIndex + 1, to: Math.min(startIndex + pageSize, filteredAndSorted.length), total: filteredAndSorted.length })}
        </span>
        <span>· {tr('{n} technologies in your stack', { n: Object.keys(statistics.byTechnology).length || techStackCount })}</span>
        {lastUpdated && <span>· {tr("Updated")} {lastUpdated.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</span>}
        {refreshing && <span className="text-accent animate-pulse">{tr('Refreshing...')}</span>}
      </div>

      {filteredAndSorted.length > 0 ? (
        <div className="border border-border-default rounded-xl overflow-hidden bg-bg-card/40">
          {paginatedArticles.map((article) => (
            <StackNewsRow
              key={article.id}
              article={article}
              isSelected={selectedArticleId === article.id}
              onCreatePost={() => onSelectArticle(article.id)}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-20 border border-dashed border-border-default rounded-xl">
          <p className="text-text-secondary text-sm">{tr("No articles match your filters")}</p>
        </div>
      )}

      {filteredAndSorted.length > 0 && (
        <div className="mt-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="p-2 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-elevated disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
              aria-label={tr("Previous page")}
            >
              <ChevronLeft size={18} />
            </button>
            <span className="text-xs text-text-secondary min-w-[90px] text-center">
              {tr("Page")} {page} {tr("of")} {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="p-2 rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-elevated disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
              aria-label={tr("Next page")}
            >
              <ChevronRight size={18} />
            </button>
          </div>
          <label className="flex items-center gap-2 text-xs text-text-tertiary">
            {tr("Show")}
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="bg-bg-input border border-border-default text-text-primary text-xs rounded-md px-2 py-1 focus:outline-none focus:border-accent"
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

/* ─── Stack news row ─── */

const severityStyle: Record<string, { label: string; cls: string }> = {
  critical: { label: 'Critical', cls: 'bg-critical/15 text-critical' },
  high: { label: 'High', cls: 'bg-high/15 text-high' },
  medium: { label: 'Medium', cls: 'bg-medium/15 text-medium' },
  low: { label: 'Low', cls: 'bg-bg-elevated text-text-secondary' },
};

interface StackNewsRowProps {
  article: TechStackNewsArticle;
  isSelected: boolean;
  onCreatePost: () => void;
}

const StackNewsRow = memo(function StackNewsRow({ article, isSelected, onCreatePost }: StackNewsRowProps) {
  useI18n();
  const sev = severityStyle[article.severity] ?? severityStyle.medium;
  const techs = article.matchedTechnologies;
  return (
    <article
      className={`flex items-start gap-4 px-5 py-4 border-t border-border-subtle first:border-t-0 transition-colors
        ${isSelected ? 'bg-accent/5' : 'hover:bg-bg-elevated/60'}`}
    >
      <span className={`shrink-0 mt-0.5 w-[70px] text-center py-1 rounded-md text-[11px] font-semibold ${sev.cls}`}>
        {tr(sev.label)}
      </span>
      <div className="flex-1 min-w-0">
        <h3 className="text-[15px] font-semibold leading-snug">
          <a
            href={article.url}
            target="_blank"
            rel="noopener noreferrer"
            title={tr("Read the original article")}
            className="text-text-primary hover:text-accent hover:underline decoration-1 underline-offset-2 transition-colors"
          >
            {article.title}
          </a>
        </h3>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-tertiary">
          <span className="text-text-secondary">{article.source}</span>
          <span aria-hidden>·</span>
          <span className="lowercase">{timeAgo(article.publishedAtIso ?? article.publishedAt)}</span>
          <span aria-hidden>·</span>
          <span className="text-accent/90">{techs.slice(0, 3).join(', ')}{techs.length > 3 ? ` ${tr('+{n} more', { n: techs.length - 3 })}` : ''}</span>
        </div>
        <div className="mt-2">
          <VulnBlock article={article} />
        </div>
        {(article.tenants?.length ?? 0) > 0 && (
          <div className="mt-1 flex items-center gap-1.5 flex-wrap text-xs">
            <span className="text-text-tertiary">{tr("Companies")}:</span>
            {article.tenants!.map((t) => (
              <span key={t.id} title={tr(VULN_STYLE[t.status].label)} className={t.status === 'affected' ? 'text-critical' : 'text-text-secondary'}>
                {t.name}
              </span>
            ))}
          </div>
        )}
        {(article.affectedAssets?.length ?? 0) > 0 && (
          <div className="mt-1 flex items-center gap-1.5 flex-wrap">
            <span className="text-xs text-text-tertiary">{tr("Affects")}:</span>
            <AssetChips assets={article.affectedAssets} max={5} />
          </div>
        )}
      </div>
      <button
        onClick={onCreatePost}
        className="shrink-0 h-9 px-3 rounded-lg border border-border-default text-[13px] text-text-secondary hover:text-accent hover:border-accent/50 transition-colors cursor-pointer"
      >
        {tr("Create post")}
      </button>
    </article>
  );
});

/* ─── Version verdict ─── */

const VULN_STYLE: Record<VulnStatus, { cls: string; label: string; icon: typeof ShieldAlert }> = {
  affected: { cls: 'bg-critical/15 text-critical border-critical/40', label: 'Affects you', icon: ShieldAlert },
  not_affected: { cls: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30', label: 'Not affected', icon: ShieldCheck },
  pending: { cls: 'bg-bg-elevated text-text-tertiary border-border-default', label: 'Checking CVE…', icon: Hourglass },
  unverified: { cls: 'bg-medium/10 text-medium border-medium/30', label: 'Unverified', icon: ShieldQuestion },
  no_cve: { cls: 'bg-bg-elevated text-text-tertiary border-border-default', label: 'No CVE', icon: ShieldQuestion },
};

function VulnBlock({ article }: { article: TechStackNewsArticle }) {
  const v = article.vuln;
  if (!v) return null;
  const style = VULN_STYLE[v.status];
  const Icon = style.icon;
  const assetName = new Map((article.affectedAssets ?? []).map((a) => [a.id, a.name]));
  const affected = v.units.filter((u) => u.status === 'affected');
  const noVersion = v.units.filter((u) => u.status === 'no_version');
  const why = v.status === 'not_affected'
    ? v.units
      .filter((u) => u.status === 'not_affected')
      .slice(0, 3)
      .map((u) => `${u.technology} ${u.version ?? ''}${u.assetId !== null && assetName.has(u.assetId) ? ` (${assetName.get(u.assetId)})` : ''}`.trim())
      .join(', ')
    : '';
  const title = v.status === 'not_affected'
    ? (why ? tr('Installed versions are outside the affected ranges: {list}', { list: why }) : tr('The CVE is about other products'))
    : v.status === 'unverified'
      ? (noVersion.length ? tr('Add the installed version of {tech} to verify it', { tech: Array.from(new Set(noVersion.map((u) => u.technology))).join(', ') }) : tr('The CVE data does not allow a decision for these versions'))
      : '';

  return (
    <div className="flex items-start gap-1.5 flex-wrap">
      <span title={title || undefined} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-pill border text-[10px] font-semibold font-jetbrains uppercase tracking-wide ${style.cls}`}>
        <Icon size={11} />
        {tr(style.label)}
      </span>
      {v.cves.slice(0, 3).map((c) => (
        <a
          key={c}
          href={`https://www.cve.org/CVERecord?id=${c}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[10px] font-jetbrains text-text-tertiary hover:text-accent underline-offset-2 hover:underline"
        >
          {c}
        </a>
      ))}
      {v.cves.length > 3 && <span className="text-[10px] font-jetbrains text-text-tertiary">+{v.cves.length - 3}</span>}
      {affected.length > 0 && (
        <div className="basis-full flex flex-col gap-0.5 mt-1">
          {affected.slice(0, 4).map((u, i) => (
            <span key={i} className="text-[11px] font-jetbrains text-text-secondary">
              <span className="text-critical">●</span> {u.technology} {u.version}
              {u.assetId !== null && assetName.has(u.assetId) && <> · {assetName.get(u.assetId)}</>}
              {u.fixedIn && <span className="text-text-tertiary"> → {tr('fixed in {v}', { v: u.fixedIn })}</span>}
            </span>
          ))}
          {affected.length > 4 && <span className="text-[10px] font-jetbrains text-text-tertiary">+{affected.length - 4}</span>}
        </div>
      )}
      {v.status !== 'affected' && title && <span className="basis-full text-[11px] text-text-tertiary">{title}</span>}
    </div>
  );
}
