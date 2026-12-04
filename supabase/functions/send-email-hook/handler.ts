// Supabase Auth Send Email Hook (DECISIONS 2026-12-04).
//
// Auth calls this with no user JWT, so tenant_guard() cannot run. The FIRST step
// is verifying the Standard Webhooks signature; nothing is read before that.
// The tenant comes only from tenant_users by user.id, never from the payload's
// metadata. Unknown or ambiguous tenant → neutral branding.

import { type AuthEmailKind, renderAuthEmail } from "../_shared/email/auth-templates.ts";
import { type Branding, type Membership, pickBrandingTenant } from "../_shared/email/branding.ts";
import { type EmailSender, sendBranded } from "../_shared/email/send.ts";

export interface HookUser {
  id: string;
  email: string;
  new_email?: string;
}

export interface HookEmailData {
  token?: string;
  token_hash?: string;
  redirect_to?: string;
  email_action_type: string;
  site_url?: string;
  token_new?: string;
  token_hash_new?: string;
}

export interface HookPayload {
  user: HookUser;
  email_data: HookEmailData;
}

export interface SendEmailHookDeps {
  /** Verifies the signature and returns the parsed payload; throws if invalid. */
  verify: (body: string, headers: Record<string, string>) => HookPayload;
  findMemberships: (userId: string) => Promise<Membership[]>;
  loadBranding: (tenantId: string) => Promise<Branding>;
  fallbackBranding: () => Branding;
  sender: EmailSender;
  /** Project URL, used to build `<url>/auth/v1/verify` links. */
  supabaseUrl: string;
}

export interface PlannedEmail {
  to: string;
  kind: AuthEmailKind;
  link?: string;
  code?: string;
  idempotencyKey: string;
}

const LINK_TYPES: Record<string, AuthEmailKind> = {
  signup: "signup",
  invite: "invite",
  magiclink: "magiclink",
  email: "magiclink",
  recovery: "recovery",
};

export class UnsupportedActionError extends Error {}

export function verifyLink(supabaseUrl: string, tokenHash: string, type: string, redirectTo?: string): string {
  const url = new URL(`${supabaseUrl.replace(/\/+$/, "")}/auth/v1/verify`);
  url.searchParams.set("token", tokenHash);
  url.searchParams.set("type", type);
  if (redirectTo) url.searchParams.set("redirect_to", redirectTo);
  return url.toString();
}

/** Decides which emails to send for one hook call. */
export function planAuthEmails(payload: HookPayload, supabaseUrl: string): PlannedEmail[] {
  const { user, email_data: d } = payload;
  const action = d.email_action_type;

  if (action === "reauthentication") {
    if (!d.token) throw new UnsupportedActionError("reauthentication without a code");
    return [{ to: user.email, kind: "reauthentication", code: d.token, idempotencyKey: `auth:reauth:${user.id}:${d.token_hash || crypto.randomUUID()}` }];
  }

  if (action === "email_change") {
    // Field names are reversed for backward compatibility (Supabase docs):
    // token_hash_new goes to the CURRENT address, token_hash to the NEW one.
    const planned: PlannedEmail[] = [];
    const newAddress = user.new_email || user.email;
    if (d.token_hash) {
      planned.push({
        to: newAddress,
        kind: "email_change",
        link: verifyLink(supabaseUrl, d.token_hash, "email_change", d.redirect_to),
        idempotencyKey: `auth:email_change:${d.token_hash}`,
      });
    }
    if (d.token_hash_new && user.new_email) {
      planned.push({
        to: user.email,
        kind: "email_change_current",
        link: verifyLink(supabaseUrl, d.token_hash_new, "email_change", d.redirect_to),
        idempotencyKey: `auth:email_change:${d.token_hash_new}`,
      });
    }
    if (planned.length === 0) throw new UnsupportedActionError("email_change without a token");
    return planned;
  }

  const kind = LINK_TYPES[action];
  if (!kind || !d.token_hash) throw new UnsupportedActionError(`unsupported email action: ${action}`);
  return [{
    to: user.email,
    kind,
    link: verifyLink(supabaseUrl, d.token_hash, action, d.redirect_to),
    idempotencyKey: `auth:${action}:${d.token_hash}`,
  }];
}

function hookError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { http_code: status, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function resolveBranding(deps: SendEmailHookDeps, userId: string): Promise<Branding> {
  try {
    const tenantId = pickBrandingTenant(await deps.findMemberships(userId));
    return tenantId ? await deps.loadBranding(tenantId) : deps.fallbackBranding();
  } catch (err) {
    // Neutral branding can never carry the wrong agency's name.
    console.error("[send-email-hook] branding lookup failed; using neutral branding", err);
    return deps.fallbackBranding();
  }
}

export async function handleSendEmailHook(req: Request, deps: SendEmailHookDeps): Promise<Response> {
  if (req.method !== "POST") return hookError(405, "Method not allowed");

  // 1. Signature first — before any parsing beyond reading the raw body.
  const body = await req.text();
  let payload: HookPayload;
  try {
    payload = deps.verify(body, Object.fromEntries(req.headers));
  } catch {
    return hookError(401, "Invalid hook signature");
  }

  if (!payload?.user?.id || !payload.user.email || !payload.email_data?.email_action_type) {
    return hookError(400, "Malformed hook payload");
  }

  let planned: PlannedEmail[];
  try {
    planned = planAuthEmails(payload, deps.supabaseUrl);
  } catch (err) {
    if (err instanceof UnsupportedActionError) return hookError(400, "Unsupported email action");
    throw err;
  }

  // 2. Tenant from tenant_users by user.id only.
  const branding = await resolveBranding(deps, payload.user.id);

  // 3. Send; any refusal is reported back so Auth does not claim success.
  for (const p of planned) {
    const result = await sendBranded(deps.sender, {
      branding,
      kind: `auth_${p.kind}`,
      to: p.to,
      email: renderAuthEmail({ kind: p.kind, branding, link: p.link, code: p.code }),
      idempotencyKey: p.idempotencyKey,
    });
    if (!result.ok) return hookError(500, "The email could not be sent");
  }

  return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
}
