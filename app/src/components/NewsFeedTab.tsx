import { useState, useMemo, useEffect, memo } from 'react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import { Search, RefreshCw, RotateCcw, CloudDownload, ChevronLeft, ChevronRight, ChevronDown, MoreHorizontal } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { NewsArticle } from '@/data/mockNews';
import { articleTime, isWithinRange, rangeCutoff, timeRangeOptions, type TimeRange } from '@/lib/timeRange';
import { publishDate, timeAgo } from '@/lib/dateUtils';
import { locale, tr, useI18n } from '@/lib/i18n';

interface NewsFeedTabProps {
  articles: NewsArticle[];
  loading: boolean;
  refreshing: boolean;
  syncing: boolean;
  lastUpdated: Date | null;
  lastSyncResult: { totalNew: number; errors: string[]; finishedAt: string | null } | null;
  onRefresh: () => void;
  onForceReload: () => void;
  /* Only the superadmin can trigger a scrape; feeds also refresh on a schedule. */
  onSyncFeeds?: () => void;
  activeSources: string[];
  onSelectArticle: (id: string) => void;
  selectedArticleId: string | null;
  timeRange: TimeRange;
  onTimeRangeChange: (range: TimeRange) => void;
}

type SortOption = 'relevance' | 'date' | 'severity' | 'source' | 'trending';

const severityRank: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const severityStyle: Record<string, { label: string; cls: string }> = {
  critical: { label: 'Critical', cls: 'bg-critical/15 text-critical' },
  high: { label: 'High', cls: 'bg-high/15 text-high' },
  medium: { label: 'Medium', cls: 'bg-medium/15 text-medium' },
  low: { label: 'Low', cls: 'bg-bg-elevated text-text-secondary' },
};

const sortOptions: { key: SortOption; label: string }[] = [
  { key: 'relevance', label: 'Most relevant' },
  { key: 'trending', label: 'Trending' },
  { key: 'date', label: 'Newest' },
  { key: 'severity', label: 'By severity' },
  { key: 'source', label: 'By source' },
];

export default function NewsFeedTab({
  articles,
  loading,
  refreshing,
  syncing,
  lastUpdated,
  lastSyncResult,
  onRefresh,
  onForceReload,
  onSyncFeeds,
  activeSources,
  onSelectArticle,
  selectedArticleId,
  timeRange,
  onTimeRangeChange,
}: NewsFeedTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  /* Filtering runs over every article and re-renders the whole grid, so the
     raw keystroke value drives the input and a settled copy drives the work. */
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sortBy, setSortBy] = useState<SortOption>('relevance');
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(searchQuery), 180);
    return () => clearTimeout(id);
  }, [searchQuery]);

  const categories = useMemo(
    () => Array.from(new Set(articles.map((a) => a.category))).sort(),
    [articles]
  );

  const heatScores = useMemo(() => {
    const now = Date.now();
    const categoryCounts = new Map<string, number>();
    articles.forEach((a) => {
      categoryCounts.set(a.category, (categoryCounts.get(a.category) || 0) + 1);
    });

    const scores = new Map<string, number>();
    articles.forEach((a) => {
      const sev = (severityRank[a.severity] || 1) / 4;
      const ms = new Date(a.publishedAt).getTime();
      const hours = Number.isNaN(ms) ? 48 : Math.max(0, (now - ms) / 36e5);
      const recency = Math.max(0, 1 - hours / 72);
      const buzz = Math.min(1, (categoryCounts.get(a.category) || 1) / 10);
      scores.set(a.id, sev * 0.4 + recency * 0.4 + buzz * 0.2);
    });
    return scores;
  }, [articles]);

  const filteredAndSorted = useMemo(() => {
    /* `activeSources` is an array of ~100 names; Array.includes inside a
       filter over thousands of articles is a linear scan per article. */
    const activeSet = new Set(activeSources);
    let filtered = articles.filter((a) => activeSet.has(a.source));

    if (selectedCategories.length > 0) {
      filtered = filtered.filter((a) => selectedCategories.includes(a.category));
    }

    const cutoffMs = rangeCutoff(timeRange);
    filtered = filtered.filter((a) => isWithinRange(a, cutoffMs));

    if (debouncedSearch.trim()) {
      const q = debouncedSearch.toLowerCase();
      filtered = filtered.filter(
        (a) =>
          a.title.toLowerCase().includes(q) ||
          a.summary.toLowerCase().includes(q)
      );
    }

    const sorted = [...filtered];
    switch (sortBy) {
      case 'severity':
        sorted.sort((a, b) => severityRank[b.severity] - severityRank[a.severity]);
        break;
      case 'source':
        sorted.sort((a, b) => a.source.localeCompare(b.source));
        break;
      case 'date':
        /* Previously sorted on `publishedAt`, which is a display string like
           "2 HRS AGO" — never a parsable date, so this always fell through to
           a lexicographic compare and produced a meaningless order. */
        sorted.sort((a, b) => (articleTime(b) ?? -Infinity) - (articleTime(a) ?? -Infinity));
        break;
      case 'trending':
        sorted.sort((a, b) => (heatScores.get(b.id) || 0) - (heatScores.get(a.id) || 0));
        break;
      case 'relevance':
      default:
        sorted.sort((a, b) => severityRank[b.severity] - severityRank[a.severity]);
        break;
    }

    return sorted;
  }, [articles, activeSources, selectedCategories, debouncedSearch, sortBy, heatScores, timeRange]);

  const totalPages = Math.max(1, Math.ceil(filteredAndSorted.length / pageSize));
  const startIndex = (page - 1) * pageSize;
  const paginatedArticles = filteredAndSorted.slice(startIndex, startIndex + pageSize);

  useEffect(() => {
    setPage(1);
  }, [activeSources, selectedCategories, debouncedSearch, sortBy, pageSize, timeRange]);

  // Show toast when a sync finishes
  useEffect(() => {
    if (!lastSyncResult || !lastSyncResult.finishedAt) return;

    const { totalNew, errors } = lastSyncResult;
    if (errors.length > 0) {
      toast.error(tr('Sync finished with {n} error(s)', { n: errors.length }));
    } else if (totalNew > 0) {
      toast.success(totalNew === 1 ? tr('1 new article found') : tr('{n} new articles found', { n: totalNew }));
    } else {
      toast.info(tr("No new articles found"));
    }
  }, [lastSyncResult]);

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
          {tr("Loading latest cybersecurity news...")}
        </p>
        <p className="text-text-tertiary text-xs font-jetbrains">
          {tr("Fetching from 8 RSS sources")}
        </p>
      </div>
    );
  }

  const selectClass = 'h-10 rounded-lg border border-border-default bg-bg-input px-3 text-sm text-text-primary focus:outline-none focus:border-accent cursor-pointer';

  return (
    <div className="max-w-5xl mx-auto pb-12">
      {/* One toolbar: search, period, category, order and refresh. */}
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
        <select aria-label={tr("Window")} value={timeRange} onChange={(e) => onTimeRangeChange(e.target.value as TimeRange)} className={selectClass}>
          {timeRangeOptions.map((o) => <option key={o.key} value={o.key}>{tr(periodLabel[o.key])}</option>)}
        </select>
        {categories.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger className={`${selectClass} flex items-center gap-1.5`}>
              {selectedCategories.length === 0
                ? tr('All categories')
                : selectedCategories.length === 1 ? tr(selectedCategories[0]) : tr('{n} categories', { n: selectedCategories.length })}
              <ChevronDown size={14} className="text-text-tertiary" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60 max-h-[60vh] overflow-y-auto bg-bg-card border-border-default text-text-primary">
              {categories.map((category) => (
                <DropdownMenuCheckboxItem
                  key={category}
                  checked={selectedCategories.includes(category)}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(on) => setSelectedCategories((prev) => (on ? [...prev, category] : prev.filter((c) => c !== category)))}
                  className="cursor-pointer text-[13px]"
                >
                  {tr(category)}
                </DropdownMenuCheckboxItem>
              ))}
              {selectedCategories.length > 0 && (
                <>
                  <DropdownMenuSeparator className="bg-border-default" />
                  <DropdownMenuItem onClick={() => setSelectedCategories([])} className="cursor-pointer text-[13px] text-accent">{tr("Clear")}</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <select aria-label={tr("Sort by")} value={sortBy} onChange={(e) => setSortBy(e.target.value as SortOption)} className={selectClass}>
          {sortOptions.map((o) => <option key={o.key} value={o.key}>{tr(o.label)}</option>)}
        </select>
        <button
          onClick={onRefresh}
          disabled={refreshing}
          className="h-10 w-10 flex items-center justify-center rounded-lg border border-border-default text-text-secondary hover:text-accent hover:border-accent/50 transition-colors cursor-pointer disabled:opacity-50"
          title={lastUpdated ? tr('Last updated: {time}', { time: lastUpdated.toLocaleTimeString(locale()) }) : tr('Refresh feeds')}
          aria-label={tr('Refresh feeds')}
        >
          <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger className="h-10 w-10 flex items-center justify-center rounded-lg border border-border-default text-text-secondary hover:text-text-primary cursor-pointer" aria-label={tr("More actions")}>
            <MoreHorizontal size={16} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="bg-bg-card border-border-default text-text-primary">
            <DropdownMenuItem onClick={onForceReload} className="cursor-pointer"><RotateCcw size={14} /> {tr("Clear cache and reload all feeds from scratch")}</DropdownMenuItem>
            {onSyncFeeds && (
              <DropdownMenuItem onClick={onSyncFeeds} disabled={syncing} className="cursor-pointer"><CloudDownload size={14} /> {tr("Scrape RSS sources and fetch new articles now")}</DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Count and freshness */}
      <div className="mb-3 flex items-center gap-3 text-xs text-text-tertiary">
        <span>
          {filteredAndSorted.length === 0
            ? tr('0 articles')
            : tr('{from}-{to} of {total} articles', { from: startIndex + 1, to: Math.min(startIndex + pageSize, filteredAndSorted.length), total: filteredAndSorted.length })}
        </span>
        {lastUpdated && <span>· {tr("Updated")} {lastUpdated.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</span>}
        {(syncing || refreshing) && (
          <span className="text-accent animate-pulse">{syncing ? tr('Syncing RSS feeds...') : tr('Refreshing...')}</span>
        )}
      </div>

      {/* The list: one article per row, newest information first. */}
      {filteredAndSorted.length > 0 ? (
        <div className="border border-border-default rounded-xl overflow-hidden bg-bg-card/40">
          {paginatedArticles.map((article) => (
            <NewsRow
              key={article.id}
              article={article}
              isSelected={selectedArticleId === article.id}
              onCreatePost={() => onSelectArticle(article.id)}
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-20 border border-dashed border-border-default rounded-xl">
          <p className="text-text-secondary text-sm">{tr("No articles match your search")}</p>
        </div>
      )}

      {/* Pagination */}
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

/* ─── News row ─── */

const periodLabel: Record<TimeRange, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'All time',
};

interface NewsRowProps {
  article: NewsArticle;
  isSelected: boolean;
  onCreatePost: () => void;
}

/* 50 rows re-rendered on every parent state change; their props are
   primitives plus a stable article object, so memo keeps them still. */
const NewsRow = memo(function NewsRow({ article, isSelected, onCreatePost }: NewsRowProps) {
  useI18n();
  const sev = severityStyle[article.severity] ?? severityStyle.medium;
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
          {/* The title links to the article, the way any reader expects. */}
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
          <span className="lowercase" title={article.publishedAtIso ? publishDate(article.publishedAtIso) : article.publishDate}>
            {timeAgo(article.publishedAtIso ?? article.publishedAt)}
          </span>
          <span aria-hidden>·</span>
          <span className="lowercase">{tr(article.category)}</span>
        </div>
        {article.summary && (
          <p className="mt-1.5 text-sm text-text-secondary leading-relaxed line-clamp-1">{article.summary}</p>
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
