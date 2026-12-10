import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import type { PlanFeature } from '@/services/hdApi';
import { tr } from '@/lib/i18n';

/* Small shared building blocks for the Hacker-Do management screens. */

export function Panel({ title, description, icon, actions, children }: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="bg-bg-card border border-border-default rounded-xl">
      <header className="flex flex-wrap items-start justify-between gap-3 px-5 py-4 border-b border-border-default">
        <div className="min-w-0">
          <h2 className="font-rajdhani text-lg font-semibold text-text-primary flex items-center gap-2">
            {icon && <span className="text-accent">{icon}</span>}
            {title}
          </h2>
          {description && <p className="mt-0.5 text-xs text-text-tertiary max-w-2xl">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle }: { title: string; subtitle?: ReactNode }) {
  return (
    /* The top bar already names the screen and the side menu the company,
       so the title is for screen readers; the subtitle introduces the page. */
    <div className="mb-5">
      <h2 className="sr-only">{title}</h2>
      {subtitle && <p className="text-sm text-text-tertiary max-w-3xl">{subtitle}</p>}
    </div>
  );
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-xs font-medium text-text-secondary">{label}</label>
      {children}
      {hint && <p className="text-[11px] text-text-tertiary">{hint}</p>}
    </div>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: 'neutral' | 'accent' | 'ok' | 'warn' | 'bad'; children: ReactNode }) {
  const tones: Record<string, string> = {
    neutral: 'bg-bg-elevated text-text-secondary border-border-default',
    accent: 'bg-accent/10 text-accent border-accent/30',
    ok: 'bg-low/10 text-low border-low/30',
    warn: 'bg-medium/10 text-medium border-medium/30',
    bad: 'bg-critical/10 text-critical border-critical/30',
  };
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-jetbrains uppercase tracking-[0.06em] ${tones[tone]}`}>
      {children}
    </span>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="text-sm text-text-tertiary border border-dashed border-border-default rounded-lg px-4 py-8 text-center">
      {children}
    </div>
  );
}


/* A part of the full plan the company does not have: what it does and how
   to get it. `page` fills a whole tab; otherwise it sits inside a section. */
const PLAN_PITCH: Record<PlanFeature, { title: string; text: string }> = {
  agents: { title: 'Inventory agents', text: 'Agents on Windows and Linux report installed software and containers on their own, so the inventory and its findings stay current without editing by hand.' },
  github: { title: 'GitHub', text: 'Connect GitHub to bring in every repository with its dependencies and Dependabot alerts, synced every day.' },
  external: { title: 'External surface', text: 'Watch your verified domains from the outside: exposed hosts, certificates, security headers and email records, checked every day.' },
  sla: { title: 'Remediation SLA', text: 'Deadlines per risk priority, overdue reminders in the digests and compliance metrics.' },
  linkedin: { title: 'LinkedIn', text: 'Publish posts to LinkedIn, with a review queue and channels that publish on a schedule.' },
  ai: { title: 'AI', text: 'Use your own AI provider (Anthropic or OpenAI) to write posts and summaries.' },
};

export const UPGRADE_CONTACT = 'contacto@hacker-do.es';

export function FullPlanNotice({ feature, page = false }: { feature: PlanFeature; page?: boolean }) {
  const pitch = PLAN_PITCH[feature];
  const body = (
    <>
      <div className="flex items-center gap-2">
        <Lock size={page ? 20 : 14} className="text-accent shrink-0" />
        <span className={`font-semibold text-text-primary ${page ? 'font-rajdhani text-xl tracking-wide' : 'text-sm'}`}>
          {tr(pitch.title)} · {tr('Full plan')}
        </span>
      </div>
      <p className={`text-text-secondary ${page ? 'text-sm max-w-md' : 'text-xs'}`}>{tr(pitch.text)}</p>
      <p className={`text-text-tertiary ${page ? 'text-sm' : 'text-xs'}`}>
        {tr('To move to Full, write to')}{' '}
        <a className="text-accent hover:underline" href={`mailto:${UPGRADE_CONTACT}?subject=CyberPulse%20Full`}>{UPGRADE_CONTACT}</a>
      </p>
    </>
  );
  if (page) {
    return <div className="h-full flex flex-col items-center justify-center text-center gap-3 px-4 [&>div]:justify-center">{body}</div>;
  }
  return <div className="rounded-lg border border-border-default bg-bg-card p-4 space-y-2">{body}</div>;
}
