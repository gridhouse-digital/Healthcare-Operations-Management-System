// Per-tenant sender branding (DECISIONS 2026-12-04).
//
// Mail is sent from the platform's one verified address with the tenant's name
// as the display name. When the tenant is unknown or ambiguous the neutral
// fallback is used, so no email ever carries another agency's name.

/**
 * Structural client type, so functions on either supabase-js import
 * (jsr or the legacy esm.sh one) can pass their client.
 */
// deno-lint-ignore no-explicit-any
export type DbClient = { from: (table: string) => any };

export interface Branding {
  /** Display name for From and for the email body. */
  name: string;
  /** https logo URL, or undefined for a text-only header. */
  logoUrl?: string;
  replyTo?: string;
  /** The tenant this branding belongs to; undefined for the neutral fallback. */
  tenantId?: string;
}

const DEFAULT_FALLBACK_NAME = "HOMS";
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** Strips characters that could break or inject into a From header. */
export function sanitizeDisplayName(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/[\r\n\t"<>\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

export function isValidEmail(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value);
}

function httpsUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function neutralBranding(fallbackName?: string): Branding {
  return { name: sanitizeDisplayName(fallbackName) || DEFAULT_FALLBACK_NAME };
}

export interface TenantBrandingRow {
  tenantId: string;
  name: string | null;
  logoLight?: string | null;
  replyTo?: string | null;
}

export function brandingFromRow(row: TenantBrandingRow, fallbackName?: string): Branding {
  const name = sanitizeDisplayName(row.name);
  if (!name) return neutralBranding(fallbackName);
  return {
    tenantId: row.tenantId,
    name,
    logoUrl: httpsUrl(row.logoLight),
    replyTo: isValidEmail(row.replyTo?.trim()) ? row.replyTo!.trim() : undefined,
  };
}

/** `"Name" <address>` with the name already sanitized. */
export function formatFrom(branding: Branding, address: string): string {
  return `"${sanitizeDisplayName(branding.name)}" <${address}>`;
}

/** Loads a tenant's branding with a service-role client. */
export async function loadTenantBranding(
  admin: DbClient,
  tenantId: string,
  fallbackName?: string,
): Promise<Branding> {
  const { data: tenant, error } = await admin
    .from("tenants")
    .select("name")
    .eq("id", tenantId)
    .maybeSingle();
  if (error) throw new Error("Tenant lookup failed");
  if (!tenant) return neutralBranding(fallbackName);

  const { data: settings, error: settingsError } = await admin
    .from("tenant_settings")
    .select("logo_light, email_reply_to")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (settingsError) throw new Error("Tenant settings lookup failed");

  return brandingFromRow({
    tenantId,
    name: (tenant as { name: string | null }).name,
    logoLight: (settings as { logo_light?: string | null } | null)?.logo_light,
    replyTo: (settings as { email_reply_to?: string | null } | null)?.email_reply_to,
  }, fallbackName);
}

export interface Membership {
  tenant_id: string;
  status: string;
}

/**
 * Picks the one tenant whose branding an Auth email may carry, from the user's
 * tenant_users rows. Active rows win over pending ones; deactivated rows never
 * count. Zero or several candidate tenants → null (neutral fallback).
 */
export function pickBrandingTenant(rows: Membership[]): string | null {
  for (const status of ["active", "pending"]) {
    const ids = new Set(rows.filter((r) => r.status === status).map((r) => r.tenant_id));
    if (ids.size === 1) return [...ids][0];
    if (ids.size > 1) return null;
  }
  return null;
}
