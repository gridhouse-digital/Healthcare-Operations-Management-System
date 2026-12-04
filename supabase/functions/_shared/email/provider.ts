// Transactional email provider boundary (DECISIONS 2026-06-21, 2026-12-04).
//
// Every email the platform sends goes through `EmailProvider.send`. A send is
// successful only when the provider returns an accepted message id; callers must
// never report success otherwise. Only `resend` is implemented; `ses` and `brevo`
// are reserved ids so a later provider can slot in without touching callers.

export type EmailProviderId = "resend" | "ses" | "brevo";

export interface EmailMessage {
  /** Full From header, e.g. `"Agency Name" <no-reply@example.com>` */
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /** Lets the provider drop an accidental duplicate of the same send. */
  idempotencyKey?: string;
}

export type SendResult =
  | { ok: true; provider: EmailProviderId; messageId: string }
  | { ok: false; provider: EmailProviderId | "none"; code: string; message: string };

export interface EmailProvider {
  readonly id: EmailProviderId;
  send(message: EmailMessage): Promise<SendResult>;
}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export function createResendProvider(apiKey: string, fetchImpl: FetchFn = fetch): EmailProvider {
  return {
    id: "resend",
    async send(message) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      };
      if (message.idempotencyKey) headers["Idempotency-Key"] = message.idempotencyKey;

      let res: Response;
      try {
        res = await fetchImpl("https://api.resend.com/emails", {
          method: "POST",
          headers,
          body: JSON.stringify({
            from: message.from,
            to: message.to,
            subject: message.subject,
            html: message.html,
            text: message.text,
            ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          }),
        });
      } catch (err) {
        return { ok: false, provider: "resend", code: "NETWORK_ERROR", message: errMessage(err) };
      }

      const body = await res.json().catch(() => null) as
        | { id?: unknown; name?: unknown; message?: unknown }
        | null;

      if (res.ok && typeof body?.id === "string" && body.id) {
        return { ok: true, provider: "resend", messageId: body.id };
      }
      return {
        ok: false,
        provider: "resend",
        code: typeof body?.name === "string" ? body.name : `HTTP_${res.status}`,
        message: typeof body?.message === "string" ? body.message : "Provider did not accept the message",
      };
    },
  };
}

/** A provider that refuses every send, used when nothing is configured. */
export function unconfiguredProvider(reason: string): EmailProvider {
  return {
    id: "resend",
    send: () => Promise.resolve({ ok: false, provider: "none", code: "EMAIL_NOT_CONFIGURED", message: reason }),
  };
}

/** Reads EMAIL_PROVIDER (default `resend`) and its key from the environment. */
export function providerFromEnv(env: (name: string) => string | undefined = (n) => Deno.env.get(n)): EmailProvider {
  const id = (env("EMAIL_PROVIDER") ?? "resend").trim().toLowerCase();
  if (id !== "resend") return unconfiguredProvider(`Email provider "${id}" is not implemented`);
  const key = env("RESEND_API_KEY");
  if (!key) return unconfiguredProvider("RESEND_API_KEY is not set");
  return createResendProvider(key);
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
