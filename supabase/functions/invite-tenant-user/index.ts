import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { tenantGuard } from "../_shared/tenant-guard.ts";
import { logAudit } from "../_shared/audit-logger.ts";
import { renderAuthEmail } from "../_shared/email/auth-templates.ts";
import { loadTenantBranding } from "../_shared/email/branding.ts";
import { sendBranded, senderFromEnv, sendFailure } from "../_shared/email/send.ts";
import { handleInviteTenantUser, type Membership } from "./handler.ts";

Deno.serve((req: Request) => {
  /* Created on first use, so nothing runs before tenantGuard inside the handler */
  let client: SupabaseClient | null = null;
  const admin = () =>
    client ??= createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false } },
    );

  return handleInviteTenantUser(req, {
    guard: tenantGuard,
    findMemberships: async (email) => {
      const { data, error } = await admin().rpc("tenant_memberships_for_email", { p_email: email });
      if (error) throw new Error("Membership lookup failed");
      return (data ?? []) as Membership[];
    },
    generateInvite: async (email, redirectTo) => {
      // generateLink sends nothing, so the email below is the only one. No `data`
      // option: it writes user_metadata, which the user can edit and nothing reads.
      const { data, error } = await admin().auth.admin.generateLink({
        type: "invite",
        email,
        options: { redirectTo },
      });
      if (error?.code === "email_exists") return null;
      if (error) throw error;
      const userId = data.user?.id;
      const actionLink = data.properties?.action_link;
      if (!userId || !actionLink) throw new Error("Invite link was not generated");
      return { userId, actionLink };
    },
    sendInviteEmail: async ({ tenantId, email, actionLink }) => {
      const branding = await loadTenantBranding(admin(), tenantId, Deno.env.get("EMAIL_FALLBACK_NAME"));
      const result = await sendBranded(senderFromEnv(admin()), {
        branding,
        kind: "auth_invite",
        to: email,
        email: renderAuthEmail({ kind: "invite", branding, link: actionLink }),
      });
      if (result.ok) return { ok: true };
      const failure = sendFailure(result);
      return {
        ok: false,
        ...failure,
        message: `${failure.message}. The invite is saved as pending; invite again to resend.`,
      };
    },
    createPendingMembership: async ({ tenantId, userId, role, invitedBy }) => {
      const { data, error } = await admin()
        .from("tenant_users")
        .insert({ tenant_id: tenantId, user_id: userId, role, status: "pending", invited_by: invitedBy })
        .select("id")
        .single();
      if (error) throw error;
      return (data as { id: string }).id;
    },
    audit: ({ tenantId, actorId, action, recordId, after }) =>
      logAudit({ tenantId, actorId, action, tableName: "tenant_users", recordId, after }),
    appOrigin: () => Deno.env.get("ALLOWED_ORIGIN_1"),
  });
});
