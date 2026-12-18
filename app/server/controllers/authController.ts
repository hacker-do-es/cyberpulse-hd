import { PLAN_RULES } from '../shared/plans';
import { audit } from '../services/logs/logStore';
import type express from 'express';
import QRCode from 'qrcode';
import { badRequest, conflict, notFound } from '../lib/http';
import { sessionRepository } from '../repositories/sessionRepository';
import { tenantRepository } from '../repositories/tenantRepository';
import { userRepository } from '../repositories/userRepository';
import { validatePasswordStrength, verifyPassword } from '../services/auth/password';
import { totpUri } from '../services/auth/totp';
import {
  SESSION_COOKIE, confirmTotpEnrolment, createSession, disableTotp, loadSession,
  sessionCookieOptions, setUserPassword, startTotpEnrolment, toSessionUser,
} from '../services/auth/userService';
import { OidcError, finishLogin, oidcConfig, startLogin } from '../services/auth/oidc';
import { login } from '../useCases/login';
import {
  requestEmailChange, requestPasswordReset, resendVerification, resetPassword, signup, signupEnabled, verifyEmail,
} from '../useCases/accounts';
import { accountMail } from '../config';
import { ROLE_PERMISSIONS, isPlatformRole } from '../shared/permissions';

const TOTP_ISSUER = 'Hacker-Do CyberPulse';
const OIDC_COOKIE = 'cp_oidc';
const OIDC_PATH = '/api/auth/oidc';

function oidcCookieOptions(req: express.Request) {
  /* Lax: it has to come back on the redirect from the SSO. Only the state, never a credential. */
  return { ...sessionCookieOptions(req), sameSite: 'lax' as const, path: OIDC_PATH, maxAge: 10 * 60 * 1000 };
}

function readCookieValue(req: express.Request, name: string): string | null {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i !== -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function checkOwnPassword(userId: number, password: unknown): Promise<boolean> {
  const user = userRepository.findById(userId);
  return Boolean(user && typeof password === 'string' && await verifyPassword(password, user.passwordHash));
}

export const authController = {
  async login(req: express.Request, res: express.Response) {
    const { username, password, totp } = req.body ?? {};
    const result = await login(username, password, totp);
    const tried = typeof username === 'string' ? username.trim().slice(0, 60) : null;
    if (!result.ok) {
      /* "Code required" is the normal first step of a 2FA login, not a failure. */
      if (!(result.totpRequired && result.status === 401 && result.error === 'Two-factor code required')) {
        audit({ action: 'auth.login', detail: `failed: ${result.error}`, level: 'warn', username: tried, ip: req.ip ?? null });
      }
      return res.status(result.status).json({ error: result.error, totpRequired: result.totpRequired ?? false, ...(result.code ? { code: result.code } : {}) });
    }
    audit({ action: 'auth.login', detail: 'ok', userId: result.user.id, username: result.user.username, tenantId: result.user.tenantId ?? null, ip: req.ip ?? null });
    res.cookie(SESSION_COOKIE, createSession(result.user), sessionCookieOptions(req));
    res.json({ ok: true });
  },

  /* What the login screen may offer. */
  options(_req: express.Request, res: express.Response) {
    res.json({ signup: signupEnabled(), recovery: accountMail().configured, sso: Boolean(oidcConfig()) });
  },

  /* "Sign in with Hacker-Do": off to the SSO. */
  async oidcStart(req: express.Request, res: express.Response) {
    const cfg = oidcConfig();
    if (!cfg) return res.redirect(303, '/');
    try {
      const { url, state } = await startLogin(cfg);
      res.cookie(OIDC_COOKIE, state, oidcCookieOptions(req));
      res.redirect(303, url);
    } catch (err) {
      audit({ action: 'auth.sso', detail: `start failed: ${(err as Error).message}`, level: 'error', ip: req.ip ?? null });
      res.redirect(303, '/?sso=error');
    }
  },

  /* Back from the SSO. */
  async oidcCallback(req: express.Request, res: express.Response) {
    const cfg = oidcConfig();
    if (!cfg) return res.redirect(303, '/');
    const cookieState = readCookieValue(req, OIDC_COOKIE);
    res.clearCookie(OIDC_COOKIE, { ...oidcCookieOptions(req), maxAge: undefined });
    try {
      const { localUser, ssoUser } = await finishLogin(cfg, req.query as Record<string, unknown>, cookieState);
      const row = userRepository.findByUsername(localUser);
      const tenantOk = !row?.tenantId || tenantRepository.findById(row.tenantId)?.active;
      if (!row || !row.active || !tenantOk) throw new OidcError('not_linked', `${ssoUser} -> ${localUser}: no active user`);
      const user = toSessionUser(row);
      audit({ action: 'auth.login', detail: `ok (sso ${ssoUser})`, userId: user.id, username: user.username, tenantId: user.tenantId ?? null, ip: req.ip ?? null });
      res.cookie(SESSION_COOKIE, createSession(user), sessionCookieOptions(req));
      res.redirect(303, '/');
    } catch (err) {
      const code = err instanceof OidcError ? err.code : 'error';
      audit({ action: 'auth.login', detail: `failed (sso): ${(err as Error).message}`, level: 'warn', ip: req.ip ?? null });
      res.redirect(303, `/?sso=${code}`);
    }
  },

  async signup(req: express.Request, res: express.Response) {
    const b = req.body ?? {};
    await signup(b);
    audit({ action: 'auth.signup', detail: `company="${String(b.company ?? '').slice(0, 100)}"`, username: typeof b.email === 'string' ? b.email.trim().slice(0, 254) : null, ip: req.ip ?? null });
    /* The same answer whether the address was new or not. */
    res.status(202).json({ ok: true });
  },

  async resendVerification(req: express.Request, res: express.Response) {
    await resendVerification(req.body?.email);
    res.status(202).json({ ok: true });
  },

  verify(req: express.Request, res: express.Response) {
    const r = verifyEmail(req.body?.token);
    if (r.kind === 'signup') {
      audit({ action: 'auth.verify', detail: 'sign-up confirmed', userId: r.user.id, username: r.user.username, tenantId: r.user.tenantId ?? null, ip: req.ip ?? null });
      res.cookie(SESSION_COOKIE, createSession(r.user), sessionCookieOptions(req));
    }
    res.json({ ok: true, kind: r.kind });
  },

  async forgot(req: express.Request, res: express.Response) {
    await requestPasswordReset(req.body?.email);
    res.status(202).json({ ok: true });
  },

  async reset(req: express.Request, res: express.Response) {
    await resetPassword(req.body?.token, req.body?.password);
    audit({ action: 'auth.reset', detail: 'password reset by email link', ip: req.ip ?? null });
    res.json({ ok: true });
  },

  async changeEmail(req: express.Request, res: express.Response) {
    await requestEmailChange(req.auth!.user.id, req.body?.email, req.body?.currentPassword);
    res.status(202).json({ ok: true });
  },

  logout(req: express.Request, res: express.Response) {
    const ctx = loadSession(req);
    if (ctx) sessionRepository.delete(ctx.sessionId);
    res.clearCookie(SESSION_COOKIE, { ...sessionCookieOptions(req), maxAge: undefined });
    res.json({ ok: true });
  },

  me(req: express.Request, res: express.Response) {
    const { user, tenantId: activeId } = req.auth!;
    const tenants = tenantRepository.listBasic(isPlatformRole(user.role) ? undefined : user.tenantId);
    const t = activeId ? tenantRepository.findById(activeId) : undefined;
    const row = userRepository.findById(user.id);
    res.json({
      user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role, totpEnabled: user.totpEnabled, email: row?.emailVerifiedAt ? row.email : null },
      /* What the UI may offer; the server enforces the same map on every endpoint. */
      permissions: ROLE_PERMISSIONS[user.role],
      tenants: tenants.map((x) => ({ id: x.id, name: x.name, active: x.active })),
      activeTenant: t
        ? {
          id: t.id, name: t.name, language: t.language, timezone: t.timezone,
          aiProvider: t.aiProvider, aiConfigured: t.aiProvider !== 'none' && Boolean(t.aiKey),
          /* What the plan unlocks; the server enforces the same rules. */
          plan: t.plan, features: PLAN_RULES[t.plan].features, limits: PLAN_RULES[t.plan].limits,
        }
        : null,
    });
  },

  setActiveTenant(req: express.Request, res: express.Response) {
    const id = req.body?.tenantId;
    if (id === null) {
      sessionRepository.setActiveTenant(req.auth!.sessionId, null);
      return res.json({ ok: true });
    }
    if (!tenantRepository.findById(Number(id))) throw notFound('Company not found');
    sessionRepository.setActiveTenant(req.auth!.sessionId, Number(id));
    res.json({ ok: true });
  },

  async changePassword(req: express.Request, res: express.Response) {
    const { currentPassword, newPassword } = req.body ?? {};
    if (!(await checkOwnPassword(req.auth!.user.id, currentPassword))) throw badRequest('Current password is incorrect');
    const weak = validatePasswordStrength(newPassword);
    if (weak) throw badRequest(weak);
    await setUserPassword(req.auth!.user.id, newPassword);
    /* Every session is gone, including this one; issue a fresh one. */
    res.cookie(SESSION_COOKIE, createSession(req.auth!.user), sessionCookieOptions(req));
    res.json({ ok: true });
  },

  async totpSetup(req: express.Request, res: express.Response) {
    const { user } = req.auth!;
    if (user.totpEnabled) throw conflict('Two-factor authentication is already enabled');
    const secret = startTotpEnrolment(user.id);
    const uri = totpUri(TOTP_ISSUER, user.username, secret);
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
    res.json({ secret, uri, qr });
  },

  totpEnable(req: express.Request, res: express.Response) {
    if (!confirmTotpEnrolment(req.auth!.user.id, req.body?.code)) {
      throw badRequest('Invalid code, check the time on your phone and try again');
    }
    res.json({ ok: true });
  },

  async totpDisable(req: express.Request, res: express.Response) {
    if (!(await checkOwnPassword(req.auth!.user.id, req.body?.password))) throw badRequest('Password is incorrect');
    disableTotp(req.auth!.user.id);
    res.json({ ok: true });
  },
};
