// Supabase Auth Send Email Hook entry point.
//
// Exception to "tenant_guard() first" (DECISIONS 2026-12-04): Auth calls this
// hook without a user JWT. Instead, the Standard Webhooks signature
// (SEND_EMAIL_HOOK_SECRET) is verified before anything else, and the function
// is deployed with verify_jwt = false.

import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { Webhook } from "npm:standardwebhooks@1.0.0";
import { loadTenantBranding, type Membership, neutralBranding } from "../_shared/email/branding.ts";
import { senderFromEnv } from "../_shared/email/send.ts";
import { handleSendEmailHook, type HookPayload } from "./handler.ts";

const hookSecret = (Deno.env.get("SEND_EMAIL_HOOK_SECRET") ?? "").replace(/^v1,whsec_/, "");
const fallbackName = Deno.env.get("EMAIL_FALLBACK_NAME");

Deno.serve((req: Request) => {
  /* Created on first use, so nothing touches the database before verification */
  let client: SupabaseClient | null = null;
  const admin = () =>
    client ??= createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false } },
    );

  return handleSendEmailHook(req, {
    verify: (body, headers) => {
      if (!hookSecret) throw new Error("SEND_EMAIL_HOOK_SECRET is not set");
      return new Webhook(hookSecret).verify(body, headers) as HookPayload;
    },
    findMemberships: async (userId) => {
      const { data, error } = await admin()
        .from("tenant_users")
        .select("tenant_id, status")
        .eq("user_id", userId);
      if (error) throw new Error("Membership lookup failed");
      return (data ?? []) as Membership[];
    },
    loadBranding: (tenantId) => loadTenantBranding(admin(), tenantId, fallbackName),
    fallbackBranding: () => neutralBranding(fallbackName),
    get sender() {
      return senderFromEnv(admin());
    },
    supabaseUrl: Deno.env.get("SUPABASE_URL")!,
  });
});
