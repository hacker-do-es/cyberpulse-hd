import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { CheckCircle2, KeyRound, Lock, Mail, ShieldCheck, UserPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { authApi, ApiError } from '@/services/hdApi';
import { toast } from 'sonner';
import { LanguageToggle, tr, trMessage, useI18n } from '@/lib/i18n';

/* Links from account emails land here: ?verify=<token> (sign-up or new
   address), ?reset=<token> (choose a new password), ?forgot=1. */
type Mode =
  | 'login' | 'signup' | 'signupSent' | 'forgot' | 'forgotSent'
  | 'reset' | 'resetDone' | 'verifying' | 'badLink' | 'emailConfirmed';

// eslint-disable-next-line react-refresh/only-export-components
export function accountLinkInUrl(): { verify: string | null; reset: string | null; forgot: boolean } {
  const q = new URLSearchParams(window.location.search);
  return { verify: q.get('verify'), reset: q.get('reset'), forgot: q.get('forgot') === '1' };
}

/* Back from "Sign in with Hacker-Do" without a session: ?sso=<reason>. */
const SSO_ERRORS: Record<string, string> = {
  not_linked: 'Your Hacker-Do account is not linked to a CyberPulse user. Sign in with your username and password.',
  denied: 'The Hacker-Do sign-in was cancelled.',
  expired: 'The Hacker-Do sign-in took too long. Try again.',
  error: 'The Hacker-Do sign-in is not available right now. Sign in with your username and password.',
};

function ssoErrorInUrl(): string | null {
  const v = new URLSearchParams(window.location.search).get('sso');
  return v ? SSO_ERRORS[v] ?? SSO_ERRORS.error : null;
}

function clearLinkFromUrl() {
  window.history.replaceState(null, '', window.location.pathname);
}

const inputCls = 'bg-bg-input border-border-default text-text-primary';

function TextField({ id, label, value, onChange, type = 'text', autoComplete, autoFocus, minLength, maxLength, hint }: {
  id: string; label: string; value: string; onChange: (v: string) => void; type?: string; autoComplete?: string;
  autoFocus?: boolean; minLength?: number; maxLength?: number; hint?: string;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-text-secondary text-xs">{label}</Label>
      <Input
        id={id} type={type} autoComplete={autoComplete} autoFocus={autoFocus} value={value}
        onChange={(e) => onChange(e.target.value)} className={inputCls} required minLength={minLength} maxLength={maxLength}
      />
      {hint && <p className="text-[11px] text-text-tertiary">{hint}</p>}
    </div>
  );
}

function LinkButton({ onClick, children, strong = false }: { onClick: () => void; children: ReactNode; strong?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={`text-xs hover:text-accent cursor-pointer ${strong ? 'text-text-primary font-semibold' : 'text-text-tertiary'}`}>
      {children}
    </button>
  );
}

export default function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const { lang } = useI18n();
  const link = useState(accountLinkInUrl)[0];
  const [mode, setMode] = useState<Mode>(link.verify ? 'verifying' : link.reset ? 'reset' : link.forgot ? 'forgot' : 'login');
  const [options, setOptions] = useState<{ signup: boolean; recovery: boolean; sso?: boolean }>({ signup: false, recovery: false });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [su, setSu] = useState({ company: '', name: '', email: '', website: '' });
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(() => ssoErrorInUrl());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    authApi.options().then(setOptions).catch(() => {});
  }, []);

  /* A confirmation link: a sign-up is logged in straight away. */
  useEffect(() => {
    if (!link.verify) return;
    const token = link.verify;
    clearLinkFromUrl();
    authApi.verify(token)
      .then((r) => (r.kind === 'signup' ? onLoggedIn() : setMode('emailConfirmed')))
      .catch(() => setMode('badLink'));
  }, [link.verify, onLoggedIn]);

  useEffect(() => {
    if (link.reset || link.forgot) clearLinkFromUrl();
  }, [link.reset, link.forgot]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).has('sso')) clearLinkFromUrl();
  }, []);

  const go = (m: Mode) => {
    setError(null);
    setPassword('');
    setRepeat('');
    setUnverified(false);
    setMode(m);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Something went wrong'));
    } finally {
      setBusy(false);
    }
  };

  const login = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setUnverified(false);
    try {
      await authApi.login(username.trim(), password, needTotp ? totp.trim() : undefined);
      onLoggedIn();
    } catch (err) {
      if (err instanceof ApiError && err.data?.totpRequired) {
        if (needTotp) setError(err.message);
        setNeedTotp(true);
      } else {
        if (err instanceof ApiError && err.data?.code === 'EMAIL_UNVERIFIED') setUnverified(true);
        setError(err instanceof Error ? err.message : tr('Login failed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const signup = (e: FormEvent) => {
    e.preventDefault();
    if (password !== repeat) return setError(tr('The passwords do not match'));
    void run(async () => {
      await authApi.signup({ ...su, email: su.email.trim(), password, language: lang });
      setEmail(su.email.trim());
      go('signupSent');
    });
  };

  const forgot = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await authApi.forgot(email.trim());
      go('forgotSent');
    });
  };

  const reset = (e: FormEvent) => {
    e.preventDefault();
    if (password !== repeat) return setError(tr('The passwords do not match'));
    void run(async () => {
      await authApi.reset(link.reset ?? '', password);
      go('resetDone');
    });
  };

  const resend = (to: string) => void run(async () => {
    await authApi.resendVerification(to);
    toast.success(tr('If that account is waiting for confirmation, a new link is on its way.'));
  });

  const title: Record<Mode, { icon: ReactNode; text: string }> = {
    login: { icon: <Lock size={18} className="text-accent" />, text: tr('Sign in') },
    signup: { icon: <UserPlus size={18} className="text-accent" />, text: tr('Create a free account') },
    signupSent: { icon: <Mail size={18} className="text-accent" />, text: tr('Check your email') },
    forgot: { icon: <KeyRound size={18} className="text-accent" />, text: tr('Forgot your password?') },
    forgotSent: { icon: <Mail size={18} className="text-accent" />, text: tr('Check your email') },
    reset: { icon: <KeyRound size={18} className="text-accent" />, text: tr('Choose a new password') },
    resetDone: { icon: <CheckCircle2 size={18} className="text-accent" />, text: tr('Password changed') },
    verifying: { icon: <Mail size={18} className="text-accent" />, text: tr('Confirming your email…') },
    badLink: { icon: <Mail size={18} className="text-accent" />, text: tr('This link is invalid or has expired') },
    emailConfirmed: { icon: <CheckCircle2 size={18} className="text-accent" />, text: tr('Email confirmed') },
  };

  const note = (text: string) => <p className="text-sm text-text-secondary leading-relaxed">{text}</p>;
  const back = <div className="mt-4 text-center"><LinkButton onClick={() => go('login')}>{tr('Back to sign in')}</LinkButton></div>;
  const errorLine = error && <p role="alert" className="mt-4 text-sm text-critical">{trMessage(error)}</p>;

  let body: ReactNode;
  switch (mode) {
    case 'login':
      body = (
        <form onSubmit={login}>
          {!needTotp ? (
            <div className="space-y-4">
              <TextField id="username" label={tr('Username or email')} value={username} onChange={setUsername} autoComplete="username" autoFocus />
              <TextField id="password" label={tr('Password')} value={password} onChange={setPassword} type="password" autoComplete="current-password" />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="totp" className="text-text-secondary text-xs flex items-center gap-1.5">
                <ShieldCheck size={14} className="text-accent" /> {tr("Code from your authenticator app")}
              </Label>
              <Input
                id="totp"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={6}
                pattern="\d{6}"
                value={totp}
                onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))}
                className="bg-bg-input border-border-default text-text-primary font-jetbrains tracking-[0.4em] text-center text-lg"
                required
              />
            </div>
          )}
          {errorLine}
          {unverified && (
            <div className="mt-2"><LinkButton onClick={() => resend(username.trim())}>{tr('Send the confirmation link again')}</LinkButton></div>
          )}
          <Button type="submit" disabled={busy} className="w-full mt-6 h-10 font-semibold">
            {busy ? tr('Checking…') : needTotp ? tr('Verify') : tr('Sign in')}
          </Button>
          {!needTotp && options.sso && (
            <>
              <div className="my-4 flex items-center gap-3 text-[11px] uppercase tracking-wider text-text-tertiary">
                <span className="h-px flex-1 bg-border-default" />{tr('or')}<span className="h-px flex-1 bg-border-default" />
              </div>
              <a
                href="/api/auth/oidc/start"
                className="flex h-10 w-full items-center justify-center gap-2 rounded-md border border-border-default bg-bg-input text-sm font-semibold text-text-primary hover:border-accent/60 transition-colors"
              >
                <img src="/hackerdo-icon.png" alt="" className="h-5 w-5" />
                {tr('Sign in with Hacker-Do')}
              </a>
            </>
          )}
          {needTotp ? (
            <button
              type="button"
              onClick={() => { setNeedTotp(false); setTotp(''); setError(null); }}
              className="w-full mt-3 text-xs text-text-tertiary hover:text-text-secondary cursor-pointer"
            >
              {tr("Back")}
            </button>
          ) : (
            <div className="mt-4 flex items-center justify-between gap-3">
              {options.recovery ? <LinkButton onClick={() => go('forgot')}>{tr('Forgot your password?')}</LinkButton> : <span />}
              {options.signup && <LinkButton strong onClick={() => go('signup')}>{tr('Create a free account')}</LinkButton>}
            </div>
          )}
        </form>
      );
      break;
    case 'signup':
      body = (
        <form onSubmit={signup}>
          <div className="space-y-4">
            <TextField id="su-company" label={tr('Company')} value={su.company} onChange={(v) => setSu({ ...su, company: v })} autoComplete="organization" autoFocus maxLength={100} />
            <TextField id="su-name" label={tr('Your name')} value={su.name} onChange={(v) => setSu({ ...su, name: v })} autoComplete="name" maxLength={80} />
            <TextField id="su-email" label={tr('Email')} value={su.email} onChange={(v) => setSu({ ...su, email: v })} type="email" autoComplete="email" maxLength={254} hint={tr('You sign in with it. We send a link to confirm it.')} />
            <TextField id="su-pw" label={tr('Password')} value={password} onChange={setPassword} type="password" autoComplete="new-password" minLength={12} hint={tr('At least 12 characters.')} />
            <TextField id="su-rep" label={tr('Repeat the password')} value={repeat} onChange={setRepeat} type="password" autoComplete="new-password" minLength={12} />
            {/* Honeypot: invisible to people, filled by bots. */}
            <div aria-hidden className="absolute -left-[10000px] w-px h-px overflow-hidden">
              <label htmlFor="su-website">Website</label>
              <input id="su-website" tabIndex={-1} autoComplete="off" value={su.website} onChange={(e) => setSu({ ...su, website: e.target.value })} />
            </div>
          </div>
          <p className="mt-4 text-[11px] text-text-tertiary">{tr('Free plan: news and CVEs for your stack, up to 25 assets and 50 technologies, risk findings, one alert channel and one user per role.')}</p>
          {errorLine}
          <Button type="submit" disabled={busy} className="w-full mt-6 h-10 font-semibold">{busy ? tr('Creating…') : tr('Create account')}</Button>
          {back}
        </form>
      );
      break;
    case 'signupSent':
      body = (
        <div className="space-y-3">
          {note(tr('We sent a link to {email}. Open it within 24 hours to confirm your email and enter CyberPulse.', { email }))}
          {note(tr('Not there? Check the spam folder.'))}
          {errorLine}
          <LinkButton onClick={() => resend(email)}>{tr('Send the link again')}</LinkButton>
          {back}
        </div>
      );
      break;
    case 'forgot':
      body = (
        <form onSubmit={forgot}>
          {note(tr('Enter the email of your account and we will send you a link to choose a new password.'))}
          <div className="mt-4">
            <TextField id="fg-email" label={tr('Email')} value={email} onChange={setEmail} type="email" autoComplete="email" autoFocus />
          </div>
          {errorLine}
          <Button type="submit" disabled={busy} className="w-full mt-6 h-10 font-semibold">{busy ? tr('Sending…') : tr('Send link')}</Button>
          {back}
        </form>
      );
      break;
    case 'forgotSent':
      body = (
        <div className="space-y-3">
          {note(tr('If {email} belongs to an account with a confirmed email, a link to choose a new password is on its way. It is valid for 1 hour.', { email }))}
          {note(tr('Accounts without an email cannot recover their password this way: ask your company admin.'))}
          {back}
        </div>
      );
      break;
    case 'reset':
      body = (
        <form onSubmit={reset}>
          <div className="space-y-4">
            <TextField id="rs-pw" label={tr('New password')} value={password} onChange={setPassword} type="password" autoComplete="new-password" autoFocus minLength={12} hint={tr('At least 12 characters.')} />
            <TextField id="rs-rep" label={tr('Repeat the password')} value={repeat} onChange={setRepeat} type="password" autoComplete="new-password" minLength={12} />
          </div>
          {errorLine}
          <Button type="submit" disabled={busy} className="w-full mt-6 h-10 font-semibold">{busy ? tr('Saving…') : tr('Save password')}</Button>
          {back}
        </form>
      );
      break;
    case 'resetDone':
      body = <div className="space-y-3">{note(tr('Your password was changed and every open session was closed. Sign in with the new one.'))}{back}</div>;
      break;
    case 'verifying':
      body = note(tr('One moment…'));
      break;
    case 'badLink':
      body = (
        <div className="space-y-3">
          {note(tr('Links work once and expire. Sign in, or ask for a new link: from the sign-in screen (confirmation) or from "Forgot your password?".'))}
          {back}
        </div>
      );
      break;
    case 'emailConfirmed':
      body = <div className="space-y-3">{note(tr('Your email is confirmed. You can use it to sign in and to recover your password.'))}{back}</div>;
      break;
  }

  return (
    <div className="min-h-screen w-full bg-bg-primary flex items-center justify-center px-4 relative overflow-hidden">
      {/* Brand backdrop: faint hex grid glow in the accent colour. */}
      <div
        aria-hidden
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            'radial-gradient(600px circle at 20% 10%, rgba(232, 83, 63, 0.10), transparent 60%), radial-gradient(500px circle at 85% 90%, rgba(232, 83, 63, 0.06), transparent 60%)',
        }}
      />
      <LanguageToggle className="absolute top-4 right-4" />
      <div className="relative w-full max-w-sm">
        <div className="flex flex-col items-center mb-8">
          <img src="/cyberpulse-logo.png" alt="CyberPulse" width="440" height="422" className="h-[150px] w-auto" />
          <span className="mt-2 text-[11px] font-jetbrains uppercase tracking-[0.12em] text-text-tertiary">
            {tr("Threat intel for your stack")}
          </span>
        </div>

        <div className="bg-bg-card border border-border-default rounded-xl p-6 shadow-[0_0_0_1px_rgba(232,83,63,0.04),0_20px_60px_-20px_rgba(0,0,0,0.6)] relative">
          <h1 className="font-rajdhani text-xl font-semibold text-text-primary mb-5 flex items-center gap-2">
            {title[mode].icon} {title[mode].text}
          </h1>
          {body}
        </div>

        <a
          href="https://hacker-do.es" target="_blank" rel="noreferrer"
          className="mt-8 flex flex-col items-center gap-2 text-text-tertiary hover:text-text-secondary transition-colors"
        >
          <span className="text-[11px] font-jetbrains uppercase tracking-[0.14em]">By</span>
          <img src="/hackerdo-logo.png" alt="Hacker-Do" width="269" height="96" className="h-10 w-auto" />
        </a>
      </div>
    </div>
  );
}
