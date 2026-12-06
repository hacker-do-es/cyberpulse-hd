import crypto from 'crypto';
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { accountMail } from '../config';
import { getDb } from '../db/client';
import { authTokens, tenants, users, type AuthTokenPurpose, type UserRow } from '../db/schema';
import { badRequest, HttpError, optStr, str } from '../lib/http';
import { tenantRepository } from '../repositories/tenantRepository';
import { userRepository } from '../repositories/userRepository';
import { sendAccountMail, type MailLang } from '../services/auth/accountMail';
import { burnPasswordCheck, validatePasswordStrength, verifyPassword } from '../services/auth/password';
import { setUserPassword, toSessionUser, type SessionUser } from '../services/auth/userService';
import { isEmailAddress } from '../services/mail/target';
import { toSqlUtc } from '../services/schedule';
import { createTenantWithAdmin } from './createTenant';

/* Self-service accounts: sign-up (a free company and its admin), the email
   link that confirms it, password recovery and adding a recovery address.

   - Links carry a random token; only its SHA-256 is stored, each works once
     and expires (sign-up and new address 24 h, password reset 1 h).
   - Answers never tell whether an address has an account: sign-up, resend
     and "forgot" reply the same either way (the mail differs).
   - A sign-up that is not confirmed within 7 days is deleted with its
     company, which frees the company name. */

const DAY = 86_400_000;
const TTL: Record<AuthTokenPurpose, number> = { verify: DAY, email: DAY, reset: 3_600_000 };
export const UNVERIFIED_DAYS = 7;

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const nowSql = () => toSqlUtc(new Date());

function issueToken(userId: number, purpose: AuthTokenPurpose, email: string | null): string {
  const token = crypto.randomBytes(32).toString('base64url');
  const db = getDb();
  db.transaction((tx) => {
    /* A new link replaces the earlier unused ones of the same kind. */
    tx.delete(authTokens).where(and(eq(authTokens.userId, userId), eq(authTokens.purpose, purpose), isNull(authTokens.usedAt))).run();
    tx.insert(authTokens).values({
      userId, purpose, tokenHash: hash(token), email,
      expiresAt: toSqlUtc(new Date(Date.now() + TTL[purpose])),
    }).run();
  });
  return token;
}

/* Marks the token used and returns it, or null if unknown, used, expired
   or of another kind. Claimed atomically: a double click cannot use it twice. */
function claimToken(token: unknown, purposes: AuthTokenPurpose[]) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const row = getDb().update(authTokens).set({ usedAt: nowSql() })
    .where(and(
      eq(authTokens.tokenHash, hash(token)), inArray(authTokens.purpose, purposes),
      isNull(authTokens.usedAt), sql`${authTokens.expiresAt} > ${nowSql()}`,
    ))
    .returning().get();
  return row ?? null;
}

const langOf = (v: unknown): MailLang => (v === 'en' ? 'en' : 'es');

function tenantLang(user: UserRow): MailLang {
  return user.tenantId ? langOf(tenantRepository.findById(user.tenantId)?.language) : 'es';
}

function normEmail(v: unknown): string {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!isEmailAddress(e)) throw badRequest('Enter a valid email address');
  return e;
}

/* An unverified sign-up: has an email, never confirmed. */
const isPendingSignup = (u: UserRow) => Boolean(u.email && !u.emailVerifiedAt);

export function signupEnabled(): boolean {
  return accountMail().signupOpen;
}

export interface SignupInput {
  company?: unknown; name?: unknown; email?: unknown; password?: unknown; language?: unknown;
  /* Honeypot: hidden in the form, only bots fill it. */
  website?: unknown;
}

export async function signup(input: SignupInput): Promise<void> {
  if (!signupEnabled()) throw new HttpError(403, 'Sign-up is closed');
  const company = str(input.company, 100);
  if (!company) throw badRequest('Company name is required (max 100 characters)');
  const name = optStr(input.name, 80);
  const email = normEmail(input.email);
  const weak = validatePasswordStrength(input.password);
  if (weak) throw badRequest(weak);
  const lang = langOf(input.language);
  /* A bot: look successful, create nothing. */
  if (typeof input.website === 'string' && input.website.trim()) return;

  const existing = userRepository.findByLogin(email);
  if (existing) {
    if (isPendingSignup(existing)) {
      await sendAccountMail(email, 'verify', tenantLang(existing), issueToken(existing.id, 'verify', email), existing.displayName);
    } else if (existing.email && existing.emailVerifiedAt) {
      await sendAccountMail(existing.email, 'exists', tenantLang(existing), null, existing.displayName);
    }
    return;
  }

  const { adminId } = await createTenantWithAdmin({
    name: company, language: lang, plan: 'free',
    admin: { username: email, password: input.password, displayName: name },
    adminEmail: email,
  });
  await sendAccountMail(email, 'verify', lang, issueToken(adminId!, 'verify', email), name);
}

/* Another confirmation link for a sign-up not confirmed yet. */
export async function resendVerification(emailRaw: unknown): Promise<void> {
  const email = normEmail(emailRaw);
  const user = userRepository.findByLogin(email);
  if (!user || !isPendingSignup(user) || !user.active) return;
  await sendAccountMail(email, 'verify', tenantLang(user), issueToken(user.id, 'verify', email), user.displayName);
}

export type VerifyResult = { kind: 'signup'; user: SessionUser } | { kind: 'email' };

/* The link in a sign-up or new-address email. A sign-up is logged in
   straight away; a new address only becomes the recovery address. */
export function verifyEmail(token: unknown): VerifyResult {
  const row = claimToken(token, ['verify', 'email']);
  const invalid = new HttpError(400, 'This link is invalid or has expired', { code: 'BAD_LINK' });
  if (!row) throw invalid;
  const user = userRepository.findById(row.userId);
  if (!user || !row.email) throw invalid;

  if (row.purpose === 'verify') {
    if (user.email?.toLowerCase() !== row.email.toLowerCase()) throw invalid;
    userRepository.update(user.id, { emailVerifiedAt: nowSql() });
    if (!user.active) throw new HttpError(403, 'This account is disabled');
    userRepository.recordLogin(user.id);
    return { kind: 'signup', user: toSessionUser({ ...user, emailVerifiedAt: nowSql() }) };
  }
  /* The address may have been taken meanwhile. */
  const other = userRepository.findByLogin(row.email);
  if (other && other.id !== user.id) throw new HttpError(409, 'That email is already used by another account');
  userRepository.update(user.id, { email: row.email, emailVerifiedAt: nowSql() });
  return { kind: 'email' };
}

/* "Forgot password": a reset link to the account's confirmed address. */
export async function requestPasswordReset(emailRaw: unknown): Promise<void> {
  if (!accountMail().configured) throw new HttpError(503, 'Password recovery is not available');
  const email = normEmail(emailRaw);
  const user = userRepository.findByLogin(email);
  if (!user || !user.active || !user.email || !user.emailVerifiedAt || user.email.toLowerCase() !== email) return;
  await sendAccountMail(user.email, 'reset', tenantLang(user), issueToken(user.id, 'reset', null), user.displayName);
}

export async function resetPassword(token: unknown, password: unknown): Promise<void> {
  const weak = validatePasswordStrength(password);
  if (weak) throw badRequest(weak);
  const row = claimToken(token, ['reset']);
  if (!row) throw new HttpError(400, 'This link is invalid or has expired', { code: 'BAD_LINK' });
  /* Ends every session; also lifts a lockout. */
  await setUserPassword(row.userId, password as string);
}

/* A logged-in user adds or changes the recovery address: it takes effect
   once the link sent to it is clicked. */
export async function requestEmailChange(userId: number, emailRaw: unknown, currentPassword: unknown): Promise<void> {
  if (!accountMail().configured) throw new HttpError(503, 'Email is not available on this server');
  const user = userRepository.findById(userId);
  if (!user) throw new HttpError(404, 'User not found');
  if (typeof currentPassword !== 'string' || !(await verifyPassword(currentPassword, user.passwordHash))) {
    if (typeof currentPassword === 'string') await burnPasswordCheck(currentPassword);
    throw badRequest('Current password is incorrect');
  }
  const email = normEmail(emailRaw);
  const other = userRepository.findByLogin(email);
  if (other && other.id !== user.id) throw new HttpError(409, 'That email is already used by another account');
  await sendAccountMail(email, 'email', tenantLang(user), issueToken(user.id, 'email', email), user.displayName);
}

/* Daily: sign-ups never confirmed (and their company, when it has no one
   else), and links that can no longer be used. */
export function purgeStaleAccounts(now = new Date()): { accounts: number; tokens: number } {
  const db = getDb();
  const cutoff = toSqlUtc(new Date(now.getTime() - UNVERIFIED_DAYS * DAY));
  const stale = db.select({ id: users.id, tenantId: users.tenantId }).from(users)
    .where(and(isNotNull(users.email), isNull(users.emailVerifiedAt), lt(users.createdAt, cutoff))).all();
  let accounts = 0;
  db.transaction((tx) => {
    for (const u of stale) {
      const others = u.tenantId === null ? 0 : tx.select({ id: users.id }).from(users)
        .where(and(eq(users.tenantId, u.tenantId), sql`${users.id} <> ${u.id}`)).all().length;
      if (u.tenantId !== null && others === 0) tx.delete(tenants).where(eq(tenants.id, u.tenantId)).run();
      else tx.delete(users).where(eq(users.id, u.id)).run();
      accounts++;
    }
  });
  const tokens = db.delete(authTokens)
    .where(or(lt(authTokens.expiresAt, toSqlUtc(now)), isNotNull(authTokens.usedAt))).run().changes;
  return { accounts, tokens };
}
