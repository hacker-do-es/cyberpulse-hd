import { accountMail } from '../../config';
import { escapeHtml } from '../mail/html';
import { describeSmtpError, sendEmail, type OutgoingEmail } from '../mail/send';

/* The emails CyberPulse itself sends about an account: confirm a sign-up,
   reset a password, confirm a new address, or tell someone who signs up
   again that they already have an account. Spanish or English. */

export type MailLang = 'es' | 'en';
export type AccountMailKind = 'verify' | 'reset' | 'email' | 'exists';

const COPY: Record<AccountMailKind, Record<MailLang, { subject: string; intro: string; button: string; outro: string }>> = {
  verify: {
    es: {
      subject: 'Confirmá tu email en CyberPulse',
      intro: 'Gracias por crear tu cuenta en CyberPulse. Confirmá tu email para empezar:',
      button: 'Confirmar email',
      outro: 'El enlace vale 24 horas. Si no creaste esta cuenta, ignorá este mensaje.',
    },
    en: {
      subject: 'Confirm your email for CyberPulse',
      intro: 'Thanks for creating your CyberPulse account. Confirm your email to get started:',
      button: 'Confirm email',
      outro: 'The link is valid for 24 hours. If you did not create this account, ignore this message.',
    },
  },
  reset: {
    es: {
      subject: 'Restablecer tu contraseña de CyberPulse',
      intro: 'Pediste restablecer tu contraseña de CyberPulse. Elegí una nueva desde este enlace:',
      button: 'Elegir una contraseña nueva',
      outro: 'El enlace vale 1 hora y sirve una sola vez. Si no lo pediste, ignorá este mensaje: tu contraseña no cambia.',
    },
    en: {
      subject: 'Reset your CyberPulse password',
      intro: 'You asked to reset your CyberPulse password. Choose a new one from this link:',
      button: 'Choose a new password',
      outro: 'The link is valid for 1 hour and works once. If you did not ask for it, ignore this message: your password does not change.',
    },
  },
  email: {
    es: {
      subject: 'Confirmá tu nuevo email en CyberPulse',
      intro: 'Agregaste este email a tu cuenta de CyberPulse. Confirmalo para usarlo al recuperar tu contraseña:',
      button: 'Confirmar email',
      outro: 'El enlace vale 24 horas. Si no fuiste vos, ignorá este mensaje.',
    },
    en: {
      subject: 'Confirm your new email for CyberPulse',
      intro: 'You added this email to your CyberPulse account. Confirm it to use it for password recovery:',
      button: 'Confirm email',
      outro: 'The link is valid for 24 hours. If this was not you, ignore this message.',
    },
  },
  exists: {
    es: {
      subject: 'Ya tenés una cuenta en CyberPulse',
      intro: 'Alguien intentó crear una cuenta de CyberPulse con este email, pero ya tenés una. Si olvidaste tu contraseña, podés elegir una nueva:',
      button: 'Recuperar contraseña',
      outro: 'Si no fuiste vos, ignorá este mensaje: tu cuenta no cambia.',
    },
    en: {
      subject: 'You already have a CyberPulse account',
      intro: 'Someone tried to create a CyberPulse account with this email, but you already have one. If you forgot your password, you can choose a new one:',
      button: 'Recover password',
      outro: 'If this was not you, ignore this message: your account does not change.',
    },
  },
};

export function accountLink(kind: AccountMailKind, token: string | null): string {
  const base = accountMail().publicUrl;
  if (kind === 'exists') return `${base}/?forgot=1`;
  return `${base}/?${kind === 'reset' ? 'reset' : 'verify'}=${encodeURIComponent(token ?? '')}`;
}

export function renderAccountMail(kind: AccountMailKind, lang: MailLang, link: string, name?: string | null): OutgoingEmail {
  const c = COPY[kind][lang];
  const hello = lang === 'es' ? `Hola${name ? ` ${name}` : ''},` : `Hi${name ? ` ${name}` : ''},`;
  const logo = `${accountMail().publicUrl}/email-logo.jpg`;
  /* The web app's palette (tailwind.config.js): page #0D1117, card #161B22,
     border #2A3140, text #E6EDF3 / #8B949E / #636E7B, accent #E8533F. The
     logo band uses the logo's own background so its edges do not show.
     Tables and inline styles: what mail clients render reliably. */
  const html = `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>${escapeHtml(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#0D1117;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0D1117;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#161B22;border:1px solid #2A3140;border-radius:12px;overflow:hidden;">
<tr><td align="center" style="background:#0D141E;padding:24px 16px 20px;border-bottom:2px solid #E8533F;">
<img src="${escapeHtml(logo)}" width="180" height="174" alt="CyberPulse" style="display:block;width:180px;height:174px;border:0;outline:none;text-decoration:none;">
</td></tr>
<tr><td style="padding:28px 28px 24px;font-family:Arial,Helvetica,sans-serif;color:#E6EDF3;font-size:15px;line-height:1.55;">
<p style="margin:0 0 12px;color:#E6EDF3;">${escapeHtml(hello)}</p>
<p style="margin:0 0 24px;color:#E6EDF3;">${escapeHtml(c.intro)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;"><tr>
<td style="background:#E8533F;border-radius:8px;"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 22px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#FFFFFF;text-decoration:none;border-radius:8px;">${escapeHtml(c.button)}</a></td>
</tr></table>
<p style="margin:0 0 6px;font-size:12px;color:#8B949E;">${escapeHtml(lang === 'es' ? 'Si el botón no funciona, copiá este enlace:' : 'If the button does not work, copy this link:')}</p>
<p style="margin:0 0 20px;font-size:12px;word-break:break-all;"><a href="${escapeHtml(link)}" style="color:#E8533F;text-decoration:underline;">${escapeHtml(link)}</a></p>
<p style="margin:0;font-size:12px;color:#8B949E;">${escapeHtml(c.outro)}</p>
</td></tr>
<tr><td align="center" style="padding:16px 28px;border-top:1px solid #2A3140;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#636E7B;">
CyberPulse · <a href="https://hacker-do.es" style="color:#636E7B;text-decoration:underline;">Hacker-Do</a>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = `${hello}\n\n${c.intro}\n\n${link}\n\n${c.outro}\n`;
  return { subject: c.subject, html, text };
}

/* Throws nothing: a failed send is logged and reported as false, so the
   caller's answer does not reveal whether an address has an account. */
export async function sendAccountMail(to: string, kind: AccountMailKind, lang: MailLang, token: string | null, name?: string | null): Promise<boolean> {
  const cfg = accountMail();
  if (!cfg.configured) {
    console.error(`[MAIL] account email (${kind}) not sent: CYBERPULSE_MAIL_* / CYBERPULSE_PUBLIC_URL not configured`);
    return false;
  }
  try {
    const r = await sendEmail({ recipients: [to], smtp: cfg.smtp }, renderAccountMail(kind, lang, accountLink(kind, token), name));
    if (r.failed.length) {
      console.error(`[MAIL] account email (${kind}) failed: ${r.failed[0].error}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[MAIL] account email (${kind}) failed: ${describeSmtpError(err)}`);
    return false;
  }
}
