-- Per-tenant email branding (DECISIONS 2026-12-04).
-- Optional Reply-To address for emails sent on a tenant's behalf. Null means
-- no Reply-To (replies go to the platform no-reply address). Additive only;
-- RLS and audit triggers already apply to tenant_settings.
--
-- Rollback:
--   alter table public.tenant_settings drop constraint if exists tenant_settings_email_reply_to_format;
--   alter table public.tenant_settings drop column if exists email_reply_to;

alter table public.tenant_settings
  add column if not exists email_reply_to text;

alter table public.tenant_settings
  drop constraint if exists tenant_settings_email_reply_to_format;

alter table public.tenant_settings
  add constraint tenant_settings_email_reply_to_format
  check (
    email_reply_to is null
    or (
      length(email_reply_to) <= 254
      and email_reply_to ~ '^[^[:space:]@<>",;]+@[^[:space:]@<>",;]+\.[^[:space:]@<>",;]+$'
    )
  );

comment on column public.tenant_settings.email_reply_to is
  'Optional Reply-To for emails sent on this tenant''s behalf. Null = no Reply-To.';
