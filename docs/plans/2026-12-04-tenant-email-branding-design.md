# Per-tenant email branding — design (draft for approval)

Status: **approved by the owner 2026-12-04 and implemented** on `feat/tenant-email-branding`
(DECISIONS 2026-12-04). Owner choices: From = tenant name only; reply-to column + Settings UI;
app emails moved to the provider boundary (full scope).

## Problem

Every Supabase Auth email (invite, password reset) goes out under one project-wide sender
name and a dashboard template written for the first agency. Two app functions also hard-code
that agency's name as the sender. As more agencies are onboarded, one agency's users would
receive mail branded as another agency. That is the bug to remove.

## Current state (verified in code on 2026-12-04)

| Path | How it sends | Branding today |
|---|---|---|
| Auth emails (invite, recovery, signup, magic link, email change) | Supabase Auth → project SMTP (Resend) | One sender name + one dashboard template for all tenants |
| `invite-tenant-user` | `auth.admin.inviteUserByEmail`, **then** inserts the pending `tenant_users` row | Uses the Auth template |
| `sendOffer` | Brevo, per-tenant key | Tenant `offer_company_name` (OK); skips silently with no key |
| `sendRequirementRequest` | Brevo, per-tenant key | Hard-coded agency name/address; returns CONFIG_ERROR with no key |
| `onboard-employee` (welcome) | Brevo, per-tenant key | Hard-coded agency name/address and subject; skips silently with no key |
| `request-access` | Brevo, platform key | Platform-level, not tenant mail (unchanged) |

No tenant has a Brevo key on production, so the three app emails are not sent today.

## Design

### 1. Sender identity

- **From:** `"<tenant display name>" <no-reply@<platform domain>>` — the tenant's name, the
  platform's one verified sending domain. Address comes from secret `EMAIL_FROM_ADDRESS`.
- **Why one domain:** each agency domain would need DNS records (SPF/DKIM) verified in the
  provider before it can send, and a misconfigured one fails silently into spam. Per-tenant
  domains stay a later, optional upgrade (`tenant_settings.email_from_domain`, used only when
  verified) and are **out of scope** here.
- **Display name source:** `tenants.name`. Header-unsafe characters (CR/LF, quotes, `<>`) are
  stripped; empty → neutral fallback.

### 2. Reply-to

- New nullable column `tenant_settings.email_reply_to` (additive migration, tenant-scoped
  table that already has RLS). When set, it becomes `Reply-To`; when null, no Reply-To, so
  replies go to the no-reply address.
- Editable on the existing Settings page by `tenant_admin`, validated as an email.

### 3. Neutral fallback

Used whenever the tenant cannot be resolved with certainty: sender name from
`EMAIL_FALLBACK_NAME` (default `HOMS`), no logo, no reply-to, wording that names no agency.

### 4. Resolving the tenant for an Auth email

- Look up `tenant_users` by `user.id` from the hook payload, using the service role.
  **Never** read tenant from `user_metadata`/`app_metadata` in the payload.
- Exactly one distinct tenant (active preferred, else pending) → that tenant's branding.
- Zero rows (e.g. public signup, platform staff) or more than one tenant → neutral fallback.
  `decideInvite` already keeps an email to one agency, so "more than one" is a defensive case.

### 5. Auth emails: Send Email Hook

- New Edge Function `send-email-hook`, registered as Supabase Auth's **Send Email Hook**
  (HTTP). Once enabled, Auth stops using SMTP for *every* email type, so the hook handles all
  of them: `invite`, `recovery`, `signup`, `magiclink`, `email_change`, `reauthentication`.
- **Security exception to "tenant_guard first":** Auth calls the hook with no user JWT, so
  `tenant_guard()` cannot run. The **first** step is instead verifying the Standard Webhooks
  signature with `SEND_EMAIL_HOOK_SECRET`; anything unsigned or mis-signed is rejected
  before any DB read. `verify_jwt = false` for this function only. Recorded in DECISIONS.md.
- **Links** keep today's flow: `<SUPABASE_URL>/auth/v1/verify?token=<token_hash>&type=<type>&redirect_to=<redirect_to>`,
  so `/update-password` and the activation trigger on `auth.users` are unchanged.
- **No false success:** if the provider does not accept the message, the hook returns an
  error, so Auth reports the failure to the caller instead of "email sent". Failures with a
  known tenant go to `integration_log` (`source = 'email'`); without a tenant, to function logs
  (`integration_log.tenant_id` is NOT NULL).

### 6. Invites: fix the ordering

`invite-tenant-user` today calls `inviteUserByEmail` before the pending row exists, so a hook
could not find the tenant. New flow:

1. `auth.admin.generateLink({ type: 'invite', email, redirectTo })` — creates the user and
   token, sends nothing (also works for a still-unconfirmed pending invite → resend).
2. Insert the pending `tenant_users` row (new invites only), audit as today.
3. Send the branded invite from shared code with the tenant already known from the caller's
   JWT (via `tenant_guard`).
4. Send failure → `502 EMAIL_SEND_FAILED` + `integration_log` row. The pending row stays, so
   inviting again takes the existing "resend" path.

### 7. Templates

Shared, plain, non-clinical HTML + text versions in `_shared/email/templates.ts`, each taking a
`Branding` object (`name`, optional `logoUrl` from `tenant_settings.logo_light` when https,
optional `replyTo`). Branded: **invite**, **recovery**, **email change**. Neutral-only wording
also works for **signup**, **magic link**, **reauthentication** (code). All escape inputs.

### 8. Provider boundary (from the 2026-06-21 decision)

`_shared/email/provider.ts`: `sendEmail(message) → { ok: true, id } | { ok: false, error }`.
Only a `resend` implementation now (platform key `RESEND_API_KEY`); `ses` and `brevo` ids are
reserved. Tests inject a fake provider.

### 9. App emails (owner chose full scope)

`sendOffer`, `sendRequirementRequest` and `onboard-employee` move onto the provider boundary with
tenant branding and logged outcomes. `sendOffer` sends a short notice with the secure offer link
(2026-06-21 content rule) rather than the full letter template, and reports `email.sent` without
touching offer status. The rest of Offers Phase 3 (send an existing offer by id, store the sent
letter, mark `Sent` on acceptance) is not part of this change.

## Secrets and settings the owner sets (never by an agent)

| Name | Where | Value |
|---|---|---|
| `RESEND_API_KEY` | Edge Function secrets | Resend API key with send access for the platform domain |
| `SEND_EMAIL_HOOK_SECRET` | Edge Function secrets | Generated by the dashboard when enabling the hook (`v1,whsec_…`) |
| `EMAIL_FROM_ADDRESS` | Edge Function secrets | e.g. `no-reply@<platform domain>` |
| `EMAIL_FALLBACK_NAME` | Edge Function secrets (optional) | Defaults to `HOMS` |
| `EMAIL_PROVIDER` | Edge Function secrets (optional) | Defaults to `resend` |
| Send Email Hook | Dashboard → Auth → Hooks | HTTPS → `send-email-hook` URL |

Rollout order: set secrets → apply migration → deploy `send-email-hook`, `invite-tenant-user`, `sendOffer`, `sendRequirementRequest`, `onboard-employee`
→ enable hook → send one reset and one invite. Also recommended: rename the dashboard SMTP
sender to a neutral name, since it is the fallback if the hook is ever disabled.

**Rollback:** disable the hook in the dashboard (Auth returns to SMTP immediately), redeploy the
previous `invite-tenant-user`. The column drop is in DECISIONS.md.

## Tests (Deno)

- Hook: rejects missing/bad signature before any lookup; one tenant → branded; zero / two
  tenants → neutral; ignores tenant in payload metadata; provider failure → non-2xx +
  `integration_log`; link format per action type.
- Invite handler: existing cases keep passing; pending row inserted before send; send failure →
  `EMAIL_SEND_FAILED` with row kept; resend path.
- Templates: HTML escaping, header-unsafe display names, missing logo.
- Existing `supabase/tests/rls/invite-activation.test.ts` must still pass.
