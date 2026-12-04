import { errorResponse, handleError } from "../_shared/error-response.ts";
import { handleCors, withCors } from "../_shared/cors.ts";

// FR-19: Invite users by email + role assignment.
//
// This only creates a pending membership. The row becomes active when Supabase
// Auth confirms the invite (trigger on_invited_user_confirmed), so there is no
// activation request for a browser to send.
//
// Order (DECISIONS 2026-12-04): generate the invite link (Auth sends nothing),
// insert the pending row, then send the email branded for the caller's tenant.
// A failed send keeps the pending row, so inviting again takes the resend path.

export interface InviteCaller {
  role: string;
  userId: string;
  tenantId: string;
}

export type InviteRole = "tenant_admin" | "hr_admin";

export interface Membership {
  tenant_id: string;
  status: string;
}

export interface GeneratedInvite {
  userId: string;
  actionLink: string;
}

export type InviteEmailResult = { ok: true } | { ok: false; code: string; status: number; message: string };

export interface InviteTenantUserDeps<Caller extends InviteCaller> {
  guard: (req: Request) => Caller;
  findMemberships: (email: string) => Promise<Membership[]>;
  /** Creates the user/token without sending. Null if the email already has a confirmed account. */
  generateInvite: (email: string, redirectTo: string | undefined) => Promise<GeneratedInvite | null>;
  /** Sends the invite branded for tenantId; logs the outcome itself. */
  sendInviteEmail: (input: { tenantId: string; email: string; actionLink: string }) => Promise<InviteEmailResult>;
  createPendingMembership: (input: {
    tenantId: string;
    userId: string;
    role: InviteRole;
    invitedBy: string;
  }) => Promise<string>;
  audit: (input: {
    tenantId: string;
    actorId: string;
    action: string;
    recordId: string;
    after: Record<string, unknown>;
  }) => Promise<void>;
  /** The deployed frontend. Without one, Auth falls back to its Site URL. */
  appOrigin: () => string | undefined;
}

export type InviteDecision = "invite" | "resend" | "already_member" | "deactivated" | "unavailable";

/**
 * The token hook reads a single active row per user, so an email can belong to
 * only one agency. A pending invite here may be resent; anything else is refused.
 */
export function decideInvite(memberships: Membership[], tenantId: string): InviteDecision {
  if (memberships.length === 0) return "invite";
  const own = memberships.find((m) => m.tenant_id === tenantId);
  if (!own || memberships.length > 1) return "unavailable";
  if (own.status === "pending") return "resend";
  return own.status === "active" ? "already_member" : "deactivated";
}

const VALID_ROLES: readonly string[] = ["tenant_admin", "hr_admin"];

export async function handleInviteTenantUser<Caller extends InviteCaller>(
  req: Request,
  deps: InviteTenantUserDeps<Caller>,
): Promise<Response> {
  const preflight = handleCors(req);
  if (preflight) return preflight;

  const fail = (code: string, message: string, status: number) =>
    withCors(errorResponse(code, message, status), req);
  const ok = (body: Record<string, unknown>) =>
    withCors(
      new Response(JSON.stringify({ ok: true, ...body }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      req,
    );

  try {
    const ctx = deps.guard(req);

    if (ctx.role === "hr_admin") return fail("FORBIDDEN", "Only tenant_admin can invite users", 403);

    const body = await req.json().catch(() => null) as { email?: unknown; role?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const role = body?.role;

    if (!email || !role) return fail("MISSING_FIELDS", "email and role required", 400);
    if (typeof role !== "string" || !VALID_ROLES.includes(role)) {
      return fail("INVALID_ROLE", "role must be tenant_admin or hr_admin", 400);
    }

    const decision = decideInvite(await deps.findMemberships(email), ctx.tenantId);

    if (decision === "already_member") return fail("ALREADY_MEMBER", "This person is already on your team", 409);
    if (decision === "deactivated") {
      return fail("USER_DEACTIVATED", "This person was deactivated and cannot be invited again", 409);
    }
    if (decision === "unavailable") return fail("EMAIL_UNAVAILABLE", "This email cannot be invited", 409);

    const origin = deps.appOrigin();
    const invite = await deps.generateInvite(email, origin ? `${origin}/update-password` : undefined);
    if (!invite) return fail("EMAIL_UNAVAILABLE", "This email cannot be invited", 409);

    if (decision === "invite") {
      const recordId = await deps.createPendingMembership({
        tenantId: ctx.tenantId,
        userId: invite.userId,
        role: role as InviteRole,
        invitedBy: ctx.userId,
      });

      await deps.audit({
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        action: "user.invited",
        recordId,
        after: { email, role, status: "pending" },
      });
    }

    const sent = await deps.sendInviteEmail({ tenantId: ctx.tenantId, email, actionLink: invite.actionLink });
    if (!sent.ok) return fail(sent.code, sent.message, sent.status);

    return ok({ resent: decision === "resend" });
  } catch (err) {
    return withCors(handleError(err), req);
  }
}
