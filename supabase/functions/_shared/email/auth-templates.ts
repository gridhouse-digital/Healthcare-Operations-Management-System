// Auth email templates (invite, recovery, email change, signup, magic link,
// reauthentication). Plain HTML + text, no clinical content, every input escaped.
// Branding decides the name and logo; with the neutral fallback no agency is named.

import type { Branding } from "./branding.ts";

export type AuthEmailKind =
  | "invite"
  | "recovery"
  | "signup"
  | "magiclink"
  | "email_change"
  | "email_change_current"
  | "reauthentication";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export interface AuthEmailInput {
  kind: AuthEmailKind;
  branding: Branding;
  /** Verification link; absent for reauthentication, which uses a code. */
  link?: string;
  /** One-time code, used by reauthentication. */
  code?: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface Copy {
  subject: string;
  heading: string;
  body: string;
  action?: string;
  footer: string;
}

function copyFor(kind: AuthEmailKind, name: string): Copy {
  const ignore = "If you did not expect this email, you can ignore it.";
  switch (kind) {
    case "invite":
      return {
        subject: `You're invited to ${name}`,
        heading: "You've been invited",
        body: `${name} has invited you to set up your account. Choose a password to get started.`,
        action: "Set up your account",
        footer: `This link works once and expires. ${ignore}`,
      };
    case "recovery":
      return {
        subject: `Reset your ${name} password`,
        heading: "Reset your password",
        body: `We received a request to reset the password for your ${name} account.`,
        action: "Choose a new password",
        footer: `This link works once and expires. If you did not ask for a reset, your password has not changed.`,
      };
    case "email_change":
      return {
        subject: `Confirm your new email for ${name}`,
        heading: "Confirm your new email address",
        body: `Confirm that you want to use this address for your ${name} account.`,
        action: "Confirm email address",
        footer: ignore,
      };
    case "email_change_current":
      return {
        subject: `Confirm the email change for ${name}`,
        heading: "Confirm the email change",
        body: `Someone asked to change the email address on your ${name} account. Confirm only if it was you.`,
        action: "Confirm the change",
        footer: "If you did not ask for this, do not confirm, and contact your administrator.",
      };
    case "signup":
      return {
        subject: `Confirm your email for ${name}`,
        heading: "Confirm your email address",
        body: "Confirm your email address to finish creating your account.",
        action: "Confirm email address",
        footer: ignore,
      };
    case "magiclink":
      return {
        subject: `Your ${name} sign-in link`,
        heading: "Sign in",
        body: "Use the button below to sign in.",
        action: "Sign in",
        footer: `This link works once and expires. ${ignore}`,
      };
    case "reauthentication":
      return {
        subject: `Your ${name} verification code`,
        heading: "Confirm it's you",
        body: "Enter this code to continue:",
        footer: ignore,
      };
  }
}

export interface NoticeCopy {
  subject: string;
  heading: string;
  body: string;
  action?: string;
  footer: string;
}

/** Shared layout for every plain transactional email. Escapes all inputs. */
export function renderNotice(branding: Branding, copy: NoticeCopy, link?: string, code?: string): RenderedEmail {
  const name = escapeHtml(branding.name);

  const header = branding.logoUrl
    ? `<img src="${escapeHtml(branding.logoUrl)}" alt="${name}" height="40" style="max-height:40px;border:0;display:block;margin:0 auto">`
    : `<div style="font-size:20px;font-weight:600;color:#111827;text-align:center">${name}</div>`;

  const actionHtml = link && copy.action
    ? `<p style="text-align:center;margin:28px 0"><a href="${escapeHtml(link)}" style="background:#111827;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:6px;display:inline-block;font-weight:600">${escapeHtml(copy.action)}</a></p>
<p style="font-size:13px;color:#6b7280;word-break:break-all">Or paste this link into your browser:<br>${escapeHtml(link)}</p>`
    : "";
  const codeHtml = code
    ? `<p style="text-align:center;font-size:28px;letter-spacing:6px;font-weight:700;margin:24px 0">${escapeHtml(code)}</p>`
    : "";

  const html = `<!doctype html>
<html><body style="margin:0;background:#f3f4f6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:8px;padding:32px">
<tr><td>${header}</td></tr>
<tr><td style="color:#111827;font-size:15px;line-height:1.6;padding-top:24px">
<h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(copy.heading)}</h1>
<p style="margin:0">${escapeHtml(copy.body)}</p>
${actionHtml}${codeHtml}
<p style="font-size:13px;color:#6b7280;margin-top:24px">${escapeHtml(copy.footer)}</p>
</td></tr></table>
<p style="font-size:12px;color:#9ca3af;margin-top:16px">Sent on behalf of ${name}.</p>
</td></tr></table>
</body></html>`;

  const lines = [copy.heading, "", copy.body, ""];
  if (link && copy.action) lines.push(`${copy.action}: ${link}`, "");
  if (code) lines.push(code, "");
  lines.push(copy.footer, "", `Sent on behalf of ${branding.name}.`);

  return { subject: copy.subject, html, text: lines.join("\n") };
}

export function renderAuthEmail(input: AuthEmailInput): RenderedEmail {
  return renderNotice(input.branding, copyFor(input.kind, input.branding.name), input.link, input.code);
}

/**
 * Offer notice: transactional context and a secure link only (DECISIONS
 * 2026-06-21 content rule). The letter itself stays behind the offer link.
 */
export function renderOfferNotice(input: {
  branding: Branding;
  companyName: string;
  position?: string;
  candidateName?: string;
  link: string;
}): RenderedEmail {
  const role = input.position?.trim() ? ` for the ${input.position.trim()} position` : "";
  const greeting = input.candidateName?.trim() ? `Hello ${input.candidateName.trim()}, ` : "";
  return renderNotice(input.branding, {
    subject: `Your offer from ${input.companyName}`,
    heading: "You have a job offer",
    body: `${greeting}${input.companyName} has sent you an offer${role}. Open it to read the full letter and respond.`,
    action: "View your offer",
    footer: "This link is personal to you. Do not forward it.",
  }, input.link);
}
