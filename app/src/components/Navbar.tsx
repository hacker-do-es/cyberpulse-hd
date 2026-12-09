import { Lock, X } from 'lucide-react';
import type { Permission, PlanFeature } from '@/services/hdApi';
import { tr } from '@/lib/i18n';
import { sections, sectionOf, tabLabel, visibleTabs, type SectionId, type TabId } from './navConfig';

interface SideNavProps {
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  permissions: readonly Permission[];
  /* The tab each section last showed, so coming back keeps the sub-tab. */
  lastTab: Partial<Record<SectionId, TabId>>;
  companyName?: string;
  onClose?: () => void;
}

export function SideNav({ activeTab, onTabChange, permissions, lastTab, companyName, onClose }: SideNavProps) {
  const current = sectionOf(activeTab)?.id;
  return (
    <aside className="flex flex-col w-[232px] h-full bg-bg-card border-r border-border-default shrink-0">
      <div className="flex items-center justify-between px-5 pt-5 pb-4">
        <img src="/cyberpulse-logo.png" alt="CyberPulse" width="440" height="422" className="h-14 w-auto" />
        <button
          onClick={onClose}
          className="lg:hidden p-2 rounded-lg text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors cursor-pointer"
          aria-label={tr("Close menu")}
        >
          <X size={20} />
        </button>
      </div>
      <nav className="flex-1 overflow-y-auto px-3 py-2 flex flex-col gap-1" aria-label={tr("Main")}>
        {sections.map((s) => {
          const visible = visibleTabs(s, permissions);
          if (visible.length === 0) return null;
          const active = current === s.id;
          const remembered = lastTab[s.id];
          const target = remembered && visible.some((t) => t.id === remembered) ? remembered : visible[0].id;
          return (
            <button
              key={s.id}
              onClick={() => { onTabChange(target); onClose?.(); }}
              aria-current={active ? 'page' : undefined}
              className={`flex items-center gap-3 w-full min-h-[44px] px-3 rounded-lg text-[15px] text-left transition-colors duration-150 cursor-pointer
                ${active ? 'bg-accent/10 text-accent font-semibold' : 'text-text-secondary font-medium hover:bg-bg-elevated hover:text-text-primary'}`}
            >
              {s.icon}
              <span>{tr(s.label)}</span>
            </button>
          );
        })}
      </nav>
      <div className="px-5 py-4 border-t border-border-default">
        {companyName && (
          <div className="mb-3 text-xs text-text-tertiary">
            {tr('Active company')}
            <div className="mt-0.5 text-sm text-text-primary font-medium truncate">{companyName}</div>
          </div>
        )}
        <a href="https://hacker-do.es" target="_blank" rel="noreferrer" className="flex items-center gap-2.5 text-text-tertiary hover:text-text-secondary transition-colors">
          <span className="text-[10px] font-jetbrains uppercase tracking-[0.14em]">By</span>
          <img src="/hackerdo-logo.png" alt="Hacker-Do" width="269" height="96" className="h-6 w-auto" />
        </a>
      </div>
    </aside>
  );
}

interface SectionTabsProps {
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  permissions: readonly Permission[];
  has?: (feature: PlanFeature) => boolean;
}

/* The screens of the current section, in the top bar. A section with one
   screen shows its name instead. */
export function SectionTabs({ activeTab, onTabChange, permissions, has }: SectionTabsProps) {
  const section = sectionOf(activeTab);
  if (!section) {
    return <h1 className="font-rajdhani text-xl font-bold text-text-primary tracking-wide truncate">{tabLabel(activeTab)}</h1>;
  }
  const visible = visibleTabs(section, permissions);
  if (visible.length < 2) {
    return <h1 className="font-rajdhani text-xl font-bold text-text-primary tracking-wide truncate">{tr(section.label)}</h1>;
  }
  return (
    <div className="flex items-center gap-1 min-w-0 overflow-x-auto" role="tablist" aria-label={tr(section.label)}>
      {visible.map((t) => {
        const isActive = t.id === activeTab;
        const locked = Boolean(t.feature && has && !has(t.feature));
        return (
          <button
            key={t.id}
            role="tab"
            aria-selected={isActive}
            onClick={() => onTabChange(t.id)}
            title={locked ? `${tr(t.label)} · ${tr('Full plan')}` : undefined}
            className={`relative flex items-center gap-1.5 h-14 px-3 text-[15px] font-semibold font-rajdhani tracking-wide whitespace-nowrap transition-colors duration-150 cursor-pointer
              ${isActive ? 'text-text-primary' : 'text-text-tertiary hover:text-text-secondary'}`}
          >
            {tr(t.label)}
            {locked && <Lock size={11} className="text-text-tertiary" aria-label={tr('Full plan')} />}
            {isActive && <span className="absolute bottom-0 left-2 right-2 h-0.5 bg-accent rounded-full" />}
          </button>
        );
      })}
    </div>
  );
}
