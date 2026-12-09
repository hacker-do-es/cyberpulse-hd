import { Newspaper, FileText, Radio, Settings, Layers, Gauge } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Permission, PlanFeature } from '@/services/hdApi';
import { tr } from '@/lib/i18n';

/* Navigation is two levels: six sections in the side menu, and inside a
   section the screens it groups (shown as tabs in the top bar). Companies
   and Logs are platform pages reached from the user menu. */

export type TabId = 'news' | 'my-stack' | 'risk' | 'technologies' | 'assets' | 'external' | 'agents' | 'github' | 'generate' | 'history' | 'channels' | 'settings' | 'sources' | 'admin' | 'logs';

export type SectionId = 'news' | 'risk' | 'inventory' | 'content' | 'channels' | 'settings';

export interface TabConfig {
  id: TabId;
  label: string;
  /* Shown when the user has any of these. */
  needs?: Permission[];
  /* Part of the full plan: shown with a lock when the company lacks it. */
  feature?: PlanFeature;
}

const tabs: TabConfig[] = [
  { id: 'news', label: 'All news' },
  { id: 'my-stack', label: 'My Stack' },
  { id: 'risk', label: 'Risk management' },
  { id: 'technologies', label: 'Technologies' },
  { id: 'assets', label: 'Assets' },
  { id: 'external', label: 'External surface', feature: 'external' },
  { id: 'agents', label: 'Agents', feature: 'agents' },
  { id: 'github', label: 'GitHub', feature: 'github' },
  { id: 'generate', label: 'Generate Post', needs: ['content.generate'] },
  { id: 'history', label: 'History', needs: ['content.generate'] },
  { id: 'channels', label: 'Channels', needs: ['channels.read'] },
  /* Company, AI and users only. */
  { id: 'settings', label: 'Company', needs: ['settings.manage', 'users.manage'] },
  /* Which news sources this browser shows (and, for platform staff, the feed list). */
  { id: 'sources', label: 'News sources' },
  { id: 'admin', label: 'Companies', needs: ['platform.tenants'] },
  { id: 'logs', label: 'Logs', needs: ['platform.logs'] },
];

export interface SectionConfig {
  id: SectionId;
  label: string;
  icon: ReactNode;
  tabs: TabId[];
}

export const sections: SectionConfig[] = [
  { id: 'news', label: 'News', icon: <Newspaper size={18} />, tabs: ['news', 'my-stack'] },
  { id: 'risk', label: 'Risks', icon: <Gauge size={18} />, tabs: ['risk'] },
  { id: 'inventory', label: 'Inventory', icon: <Layers size={18} />, tabs: ['technologies', 'assets', 'external', 'agents', 'github'] },
  { id: 'content', label: 'Content', icon: <FileText size={18} />, tabs: ['generate', 'history'] },
  { id: 'channels', label: 'Channels', icon: <Radio size={18} />, tabs: ['channels'] },
  { id: 'settings', label: 'Settings', icon: <Settings size={18} />, tabs: ['settings', 'sources'] },
];

const allowed = (t: TabConfig, perms: readonly Permission[]) => !t.needs || t.needs.some((p) => perms.includes(p));

export function tabsFor(perms: readonly Permission[]): TabId[] {
  return tabs.filter((t) => allowed(t, perms)).map((t) => t.id);
}

export function sectionOf(tab: TabId): SectionConfig | undefined {
  return sections.find((s) => s.tabs.includes(tab));
}

export function visibleTabs(section: SectionConfig, perms: readonly Permission[]): TabConfig[] {
  return section.tabs
    .map((id) => tabs.find((t) => t.id === id)!)
    .filter((t) => allowed(t, perms));
}

export function tabLabel(tab: TabId): string {
  return tr(tabs.find((t) => t.id === tab)?.label ?? '');
}

