// One path for every branded send: build From/Reply-To from Branding, hand the
// message to the provider, and record the outcome in integration_log.

import { type Branding, type DbClient, formatFrom, isValidEmail } from "./branding.ts";
import { type EmailProvider, providerFromEnv, type SendResult } from "./provider.ts";
import type { RenderedEmail } from "./auth-templates.ts";

export interface EmailLogEntry {
  tenantId: string;
  kind: string;
  result: SendResult;
}

export interface EmailSender {
  provider: EmailProvider;
  /** Platform no-reply address (EMAIL_FROM_ADDRESS). */
  fromAddress: string | undefined;
  /** Records the outcome of a send for a known tenant. Must not throw. */
  log: (entry: EmailLogEntry) => Promise<void>;
}

export interface BrandedSend {
  branding: Branding;
  kind: string;
  to: string;
  email: RenderedEmail;
  idempotencyKey?: string;
}

export async function sendBranded(sender: EmailSender, input: BrandedSend): Promise<SendResult> {
  let result: SendResult;
  if (!isValidEmail(sender.fromAddress)) {
    result = { ok: false, provider: "none", code: "EMAIL_NOT_CONFIGURED", message: "EMAIL_FROM_ADDRESS is not set" };
  } else {
    result = await sender.provider.send({
      from: formatFrom(input.branding, sender.fromAddress),
      to: [input.to],
      subject: input.email.subject,
      html: input.email.html,
      text: input.email.text,
      replyTo: input.branding.replyTo,
      idempotencyKey: input.idempotencyKey,
    });
  }

  if (input.branding.tenantId) {
    await sender.log({ tenantId: input.branding.tenantId, kind: input.kind, result }).catch(() => {});
  } else if (!result.ok) {
    console.error(`[email] ${input.kind} send failed without a tenant: ${result.code}`);
  }
  return result;
}

/** integration_log writer (source = 'email'). Never throws. */
export function integrationLogWriter(admin: DbClient) {
  return async ({ tenantId, kind, result }: EmailLogEntry): Promise<void> => {
    try {
      const now = new Date().toISOString();
      const { error } = await admin.from("integration_log").insert({
        tenant_id: tenantId,
        source: "email",
        idempotency_key: `${kind}:${crypto.randomUUID()}`,
        status: result.ok ? "processed" : "failed",
        payload: result.ok
          ? { kind, provider: result.provider, message_id: result.messageId }
          : { kind, provider: result.provider, error_code: result.code, error_message: result.message },
        started_at: now,
        completed_at: now,
        error_count: result.ok ? 0 : 1,
      });
      if (error) console.error(`[email] integration_log write failed: ${error.message}`);
    } catch (err) {
      console.error("[email] integration_log write threw", err);
    }
  };
}

/** Sender wired from environment variables and a service-role client. */
export function senderFromEnv(admin: DbClient): EmailSender {
  return {
    provider: providerFromEnv(),
    fromAddress: Deno.env.get("EMAIL_FROM_ADDRESS")?.trim(),
    log: integrationLogWriter(admin),
  };
}

/** Error code and HTTP status a caller returns when a send was not accepted. */
export function sendFailure(result: Extract<SendResult, { ok: false }>): { code: string; status: number; message: string } {
  return result.code === "EMAIL_NOT_CONFIGURED"
    ? { code: "EMAIL_NOT_CONFIGURED", status: 503, message: "Email sending is not configured" }
    : { code: "EMAIL_SEND_FAILED", status: 502, message: "The email could not be sent" };
}
