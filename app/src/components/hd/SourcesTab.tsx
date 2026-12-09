import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Power, AlertTriangle, ChevronDown, Plus, Trash2 } from 'lucide-react';
import type { SourceInfo } from '@/hooks/useRSSFeeds';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { tr, trMessage } from '@/lib/i18n';

/* `count` is how many articles the source contributes to the window currently
   shown in the feed. A source can legitimately be quiet — Project Zero and ZDI
   post rarely — so 0 here is not a fault. `neverDelivered` marks the real
   problem: a feed that has never produced a single article. */
export interface SidebarSource extends SourceInfo {
  lifetimeCount?: number;
  neverDelivered?: boolean;
}

interface SourcesTabProps {
  sources: SidebarSource[];
  onToggleSource: (id: string) => void;
  onToggleAll?: (active: boolean) => void;
  onAddSource?: (name: string, rssUrl: string, category: string) => Promise<void>;
  onDeleteSource?: (id: string) => Promise<void>;
}

/* Settings → News sources: which feeds the news screen shows in this browser
   (the choice is kept locally) and, for platform staff, adding custom feeds.
   It used to be a sidebar visible on every screen. */
export default function SourcesTab({ sources, onToggleSource, onToggleAll, onAddSource, onDeleteSource }: SourcesTabProps) {
  /* Sources with nothing in the current window are hidden so the list only
     shows what the feed can actually surface. They stay one click away rather
     than gone: this is also the only place to switch a source on or off, and
     in a 24h window roughly two thirds of them have nothing to show. */
  const [showEmpty, setShowEmpty] = useState(false);
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceUrl, setNewSourceUrl] = useState('');
  const [newSourceCategory, setNewSourceCategory] = useState('GENERAL');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  const withData = sources.filter((s) => s.count > 0);
  const empty = sources.filter((s) => s.count === 0);
  const visible = showEmpty ? [...withData, ...empty] : withData;

  const activeCount = sources.filter((s) => s.active).length;
  const totalArticles = sources
    .filter((s) => s.active)
    .reduce((sum, s) => sum + s.count, 0);

  const handleAddSource = async () => {
    if (!onAddSource) return;
    if (!newSourceName.trim() || !newSourceUrl.trim()) {
      setError(tr('Name and URL are required'));
      return;
    }

    setIsSubmitting(true);
    setError('');
    try {
      await onAddSource(newSourceName.trim(), newSourceUrl.trim(), newSourceCategory);
      setNewSourceName('');
      setNewSourceUrl('');
      setNewSourceCategory('GENERAL');
      setIsAddDialogOpen(false);
    } catch (err) {
      const message = err instanceof Error ? trMessage(err.message) : tr('Failed to add source');
      setError(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteSource = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onDeleteSource) return;
    if (!confirm(tr("Are you sure you want to delete this source?"))) return;

    try {
      await onDeleteSource(id);
    } catch (err) {
      const message = err instanceof Error ? trMessage(err.message) : tr('Failed to delete source');
      alert(message);
    }
  };

  return (
    <div className="max-w-3xl mx-auto pb-12">
      <p className="mb-5 text-sm text-text-tertiary">
        {tr('Choose which sources appear in News. The choice is saved in this browser. The number is how many articles each source has in the current window.')}
      </p>
      <div className="bg-bg-card border border-border-default rounded-xl overflow-hidden">
      {/* Sources List */}
      <div className="py-3">
        <div className="flex items-center justify-between px-6 pb-2">
          <p className="text-[11px] font-medium font-jetbrains uppercase tracking-[0.08em] text-text-tertiary">
            {tr("SOURCES")}
          </p>
          <div className="flex items-center gap-2">
            {onAddSource && (
              <Dialog open={isAddDialogOpen} onOpenChange={setIsAddDialogOpen}>
                <DialogTrigger asChild>
                  <button
                    className="flex items-center gap-1 text-[10px] font-medium font-jetbrains uppercase tracking-[0.08em] text-text-tertiary hover:text-accent transition-colors cursor-pointer"
                    title={tr("Add custom RSS source")}
                  >
                    <Plus size={10} />
                    {tr("Add")}
                  </button>
                </DialogTrigger>
                <DialogContent className="sm:max-w-[425px]">
                  <DialogHeader>
                    <DialogTitle>{tr("Add RSS Source")}</DialogTitle>
                    <DialogDescription>
                      {tr("Add a custom RSS feed to your sources")}
                    </DialogDescription>
                  </DialogHeader>
                  <div className="grid gap-4 py-4">
                    <div className="grid gap-2">
                      <label htmlFor="name" className="text-sm font-medium">
                        {tr("Source Name")}
                      </label>
                      <Input
                        id="name"
                        placeholder={tr("e.g., My Security Blog")}
                        value={newSourceName}
                        onChange={(e) => setNewSourceName(e.target.value)}
                        disabled={isSubmitting}
                      />
                    </div>
                    <div className="grid gap-2">
                      <label htmlFor="url" className="text-sm font-medium">
                        {tr("RSS Feed URL")}
                      </label>
                      <Input
                        id="url"
                        type="url"
                        placeholder="https://example.com/feed.xml"
                        value={newSourceUrl}
                        onChange={(e) => setNewSourceUrl(e.target.value)}
                        disabled={isSubmitting}
                      />
                    </div>
                    <div className="grid gap-2">
                      <label htmlFor="category" className="text-sm font-medium">
                        {tr("Category")}
                      </label>
                      <select
                        id="category"
                        value={newSourceCategory}
                        onChange={(e) => setNewSourceCategory(e.target.value)}
                        disabled={isSubmitting}
                        className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="GENERAL">{tr("General")}</option>
                        <option value="VULNERABILITY">{tr("Vulnerability")}</option>
                        <option value="MALWARE">{tr("Malware")}</option>
                        <option value="THREAT INTEL">{tr("Threat Intel")}</option>
                        <option value="DATA BREACH">{tr("Data Breach")}</option>
                        <option value="PHISHING">{tr("Phishing")}</option>
                        <option value="COMPLIANCE">{tr("Compliance")}</option>
                        <option value="RESEARCH">{tr("Research")}</option>
                        <option value="PRIVACY">{tr("Privacy")}</option>
                        <option value="POLICY">{tr("Policy")}</option>
                        <option value="INDUSTRY">{tr("Industry")}</option>
                        <option value="ALERT">{tr("Alert")}</option>
                        <option value="AWARENESS">{tr("Awareness")}</option>
                      </select>
                    </div>
                    {error && (
                      <p className="text-sm text-destructive">{trMessage(error)}</p>
                    )}
                  </div>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setIsAddDialogOpen(false)}
                      disabled={isSubmitting}
                    >
                      {tr("Cancel")}
                    </Button>
                    <Button
                      type="submit"
                      onClick={handleAddSource}
                      disabled={isSubmitting}
                    >
                      {isSubmitting ? tr('Adding...') : tr('Add Source')}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}
            {onToggleAll && sources.length > 0 && (
              <button
                onClick={() => onToggleAll(activeCount === 0)}
                className="flex items-center gap-1 text-[10px] font-medium font-jetbrains uppercase tracking-[0.08em] text-text-tertiary hover:text-accent transition-colors cursor-pointer"
                title={activeCount === 0 ? tr('Enable all sources') : tr('Disable all sources')}
              >
                <Power size={10} />
                {activeCount === 0 ? tr('Enable all') : tr('Disable all')}
              </button>
            )}
          </div>
        </div>
        <AnimatePresence initial={false}>
        {visible.map((source, index) => (
          <motion.div
            key={source.id}
            layout
            initial={{ opacity: 0, x: -12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, transition: { duration: 0.12 } }}
            transition={{
              duration: 0.26,
              ease: 'easeOut',
              /* Stagger the first screenful only; past that the delay would
                 outlast the animation itself. */
              delay: Math.min(index, 12) * 0.03,
              layout: { duration: 0.24, ease: [0.22, 1, 0.36, 1] },
            }}
            className={`
              flex items-center gap-3 px-6 py-2.5 cursor-pointer
              border-b border-border-subtle
              transition-colors duration-200 ease-out
              hover:bg-bg-elevated
              ${source.active ? 'opacity-100' : 'opacity-40'}
            `}
            onClick={() => onToggleSource(source.id)}
          >
            {/* Custom Toggle Switch */}
            <div
              className={`
                relative w-8 h-[18px] rounded-full shrink-0
                transition-colors duration-250
                ${source.active ? 'bg-accent' : 'bg-border-default'}
              `}
            >
              <span
                className={`
                  absolute top-[2px] w-3.5 h-3.5 bg-white rounded-full
                  transition-transform duration-250
                  ${source.active ? 'translate-x-[13px]' : 'translate-x-[2px]'}
                `}
                style={{ transitionTimingFunction: 'cubic-bezier(0.34, 1.56, 0.64, 1)' }}
              />
            </div>

            {/* Source Name */}
            <span
              className={`
                flex-1 text-[13px] font-medium font-inter truncate
                ${source.neverDelivered ? 'text-text-tertiary line-through decoration-1' : 'text-text-primary'}
              `}
            >
              {source.name}
            </span>

            <div className="flex items-center gap-2 shrink-0">
              {source.neverDelivered ? (
                <span
                  className="flex items-center gap-1 text-[10px] font-jetbrains uppercase tracking-[0.06em] text-high shrink-0"
                  title={tr("This feed has never returned an article — the URL is probably dead")}
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  {tr("No data")}
                </span>
              ) : (
                <span
                  className={`
                    text-xs font-normal font-jetbrains shrink-0
                    ${source.count === 0 ? 'text-[#545D68]' : 'text-text-tertiary'}
                  `}
                  title={
                    source.count === 0
                      ? tr('Nothing in the selected window ({n} stored in total)', { n: source.lifetimeCount ?? 0 })
                      : undefined
                  }
                >
                  {source.count}
                </span>
              )}
              {source.custom && onDeleteSource && (
                <button
                  onClick={(e) => handleDeleteSource(source.id, e)}
                  className="p-1 rounded hover:bg-bg-elevated text-text-tertiary hover:text-destructive transition-colors"
                  title={tr("Delete custom source")}
                  aria-label={tr("Delete source")}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          </motion.div>
        ))}
        </AnimatePresence>

        {empty.length > 0 && (
          <button
            onClick={() => setShowEmpty((v) => !v)}
            aria-expanded={showEmpty}
            className="w-full flex items-center gap-1.5 px-6 py-2.5 text-[10px] font-medium font-jetbrains uppercase tracking-[0.08em] text-text-tertiary hover:text-accent transition-colors cursor-pointer"
          >
            <ChevronDown
              size={11}
              className={`transition-transform duration-200 ${showEmpty ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
            {showEmpty ? tr('Hide') : tr('Show')} {empty.length} {tr("with no data")}
          </button>
        )}
      </div>

      <div className="px-6 py-3 border-t border-border-default flex gap-6 text-[11px] font-jetbrains text-text-tertiary">
        <span>{tr("Active:")} {activeCount} {tr("sources")}</span>
        <span>{tr("Total:")} {totalArticles} {tr("articles")}</span>
      </div>
      </div>
    </div>
  );
}
