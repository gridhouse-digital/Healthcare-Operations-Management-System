/**
 * sendRequirementRequest — asks an applicant to submit a missing form.
 *
 * Sent through the shared email provider boundary, From the tenant's name on
 * the platform address (DECISIONS 2026-12-04). Every outcome is recorded in
 * integration_log; a send the provider did not accept is returned as an error.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";
import { tenantGuard } from "../_shared/tenant-guard.ts";
import { handleError, errorResponse } from "../_shared/error-response.ts";
import { handleCors, withCors } from "../_shared/cors.ts";
import { render } from "npm:@react-email/render@0.0.7";
import * as React from "npm:react@18.3.1";
import { RequirementRequestEmail } from "../_shared/emails/RequirementRequestEmail.tsx";
import { isValidEmail, loadTenantBranding } from "../_shared/email/branding.ts";
import { sendBranded, senderFromEnv, sendFailure } from "../_shared/email/send.ts";
import { htmlToText } from "../_shared/email/text.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

Deno.serve(async (req: Request) => {
  const preflight = handleCors(req);
  if (preflight) return preflight;

  try {
    const ctx = tenantGuard(req);

    const { email, name, formName, formUrl } = await req.json();

    if (!email || !formUrl) {
      return withCors(
        errorResponse("MISSING_FIELDS", "Email and Form URL are required", 400),
        req,
      );
    }
    const to = String(email).trim().toLowerCase();
    if (!isValidEmail(to)) {
      return withCors(errorResponse("INVALID_EMAIL", "Email address is not valid", 400), req);
    }

    const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false },
    });

    const branding = await loadTenantBranding(admin, ctx.tenantId, Deno.env.get("EMAIL_FALLBACK_NAME"));
    const html = await render(
      React.createElement(RequirementRequestEmail, {
        applicantName: name || "Applicant",
        missingItems: [formName],
        uploadUrl: formUrl,
        logoUrl: branding.logoUrl,
        companyName: branding.name,
      }),
    );

    const result = await sendBranded(senderFromEnv(admin), {
      branding,
      kind: "requirement_request",
      to,
      email: {
        subject: `Action Required: Please submit your ${formName}`,
        html,
        text: htmlToText(html),
      },
    });

    if (!result.ok) {
      const failure = sendFailure(result);
      return withCors(errorResponse(failure.code, failure.message, failure.status), req);
    }

    return withCors(
      new Response(JSON.stringify({ success: true, messageId: result.messageId }), {
        headers: { "Content-Type": "application/json" },
      }),
      req,
    );
  } catch (err) {
    console.error("Error:", err);
    return withCors(handleError(err), req);
  }
});
