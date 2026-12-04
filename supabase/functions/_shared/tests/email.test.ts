import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  brandingFromRow,
  formatFrom,
  neutralBranding,
  pickBrandingTenant,
  sanitizeDisplayName,
} from "../email/branding.ts";
import { escapeHtml, renderAuthEmail, renderOfferNotice } from "../email/auth-templates.ts";
import { htmlToText } from "../email/text.ts";
import { createResendProvider, providerFromEnv, type SendResult } from "../email/provider.ts";
import { type EmailLogEntry, sendBranded, sendFailure } from "../email/send.ts";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";

// ---------------------------------------------------------------- branding

Deno.test("display names cannot inject header content", () => {
  assertEquals(sanitizeDisplayName('Acme "Care"\r\nBcc: x@evil.test <a>'), "Acme Care Bcc: x@evil.test a");
});

Deno.test("formatFrom quotes the tenant name on the platform address", () => {
  assertEquals(
    formatFrom({ name: "Acme Home Care" }, "no-reply@platform.test"),
    '"Acme Home Care" <no-reply@platform.test>',
  );
});

Deno.test("neutral branding names no agency and defaults to HOMS", () => {
  assertEquals(neutralBranding(), { name: "HOMS" });
  assertEquals(neutralBranding("Platform"), { name: "Platform" });
});

Deno.test("a tenant with an empty name falls back to neutral branding", () => {
  assertEquals(brandingFromRow({ tenantId: T1, name: "  " }), { name: "HOMS" });
});

Deno.test("only https logos and valid reply-to addresses are used", () => {
  const b = brandingFromRow({ tenantId: T1, name: "Acme", logoLight: "http://x.test/l.png", replyTo: "not-an-email" });
  assertEquals(b, { tenantId: T1, name: "Acme", logoUrl: undefined, replyTo: undefined });
  const ok = brandingFromRow({ tenantId: T1, name: "Acme", logoLight: "https://x.test/l.png", replyTo: " hr@acme.test " });
  assertEquals(ok.logoUrl, "https://x.test/l.png");
  assertEquals(ok.replyTo, "hr@acme.test");
});

Deno.test("pickBrandingTenant: one active tenant", () => {
  assertEquals(pickBrandingTenant([{ tenant_id: T1, status: "active" }]), T1);
});

Deno.test("pickBrandingTenant: a pending invite counts when nothing is active", () => {
  assertEquals(pickBrandingTenant([{ tenant_id: T1, status: "pending" }]), T1);
});

Deno.test("pickBrandingTenant: active wins over a pending row elsewhere", () => {
  assertEquals(pickBrandingTenant([{ tenant_id: T2, status: "pending" }, { tenant_id: T1, status: "active" }]), T1);
});

Deno.test("pickBrandingTenant: zero, deactivated-only and ambiguous rows give null", () => {
  assertEquals(pickBrandingTenant([]), null);
  assertEquals(pickBrandingTenant([{ tenant_id: T1, status: "deactivated" }]), null);
  assertEquals(pickBrandingTenant([{ tenant_id: T1, status: "active" }, { tenant_id: T2, status: "active" }]), null);
  assertEquals(pickBrandingTenant([{ tenant_id: T1, status: "pending" }, { tenant_id: T2, status: "pending" }]), null);
});

// ---------------------------------------------------------------- templates

Deno.test("templates escape the tenant name and link", () => {
  const email = renderAuthEmail({
    kind: "invite",
    branding: { name: "<b>Acme</b>" },
    link: 'https://x.test/?a=1&b="2"',
  });
  assert(!email.html.includes("<b>Acme</b>"));
  assertStringIncludes(email.html, escapeHtml("<b>Acme</b>"));
  assertStringIncludes(email.html, "a=1&amp;b=&quot;2&quot;");
  assertStringIncludes(email.text, 'https://x.test/?a=1&b="2"');
});

Deno.test("each template names the tenant and never another one", () => {
  for (const kind of ["invite", "recovery", "email_change", "email_change_current", "signup", "magiclink"] as const) {
    const email = renderAuthEmail({ kind, branding: { name: "Acme Care" }, link: "https://x.test/v" });
    assertStringIncludes(email.html + email.subject, "Acme Care");
    assertStringIncludes(email.text, "https://x.test/v");
  }
});

Deno.test("reauthentication shows the code and no link", () => {
  const email = renderAuthEmail({ kind: "reauthentication", branding: neutralBranding(), code: "123456" });
  assertStringIncludes(email.html, "123456");
  assert(!email.html.includes("href="));
});

Deno.test("a logo replaces the text header only when present", () => {
  const withLogo = renderAuthEmail({ kind: "recovery", branding: { name: "Acme", logoUrl: "https://x.test/l.png" }, link: "https://x.test" });
  assertStringIncludes(withLogo.html, '<img src="https://x.test/l.png"');
  const without = renderAuthEmail({ kind: "recovery", branding: { name: "Acme" }, link: "https://x.test" });
  assert(!without.html.includes("<img"));
});

// ---------------------------------------------------------------- provider

Deno.test("resend provider succeeds only with an accepted message id", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const provider = createResendProvider("key", (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify({ id: "msg-1" }), { status: 200 }));
  });
  const result = await provider.send({
    from: '"Acme" <no-reply@p.test>',
    to: ["a@b.test"],
    subject: "s",
    html: "<p>h</p>",
    text: "h",
    replyTo: "hr@acme.test",
    idempotencyKey: "k-1",
  });
  assertEquals(result, { ok: true, provider: "resend", messageId: "msg-1" });
  assertEquals(calls[0].url, "https://api.resend.com/emails");
  const headers = calls[0].init.headers as Record<string, string>;
  assertEquals(headers["Authorization"], "Bearer key");
  assertEquals(headers["Idempotency-Key"], "k-1");
  const body = JSON.parse(calls[0].init.body as string);
  assertEquals(body.reply_to, "hr@acme.test");
  assertEquals(body.from, '"Acme" <no-reply@p.test>');
});

Deno.test("resend provider: a 2xx without an id is not success", async () => {
  const provider = createResendProvider("key", () => Promise.resolve(new Response("{}", { status: 200 })));
  const result = await provider.send({ from: "f", to: ["a@b.test"], subject: "s", html: "h", text: "t" });
  assertEquals(result.ok, false);
});

Deno.test("resend provider: API errors and network errors are failures", async () => {
  const rejected = createResendProvider("key", () =>
    Promise.resolve(new Response(JSON.stringify({ name: "validation_error", message: "bad from" }), { status: 422 })));
  assertEquals(await rejected.send({ from: "f", to: ["a@b.test"], subject: "s", html: "h", text: "t" }), {
    ok: false,
    provider: "resend",
    code: "validation_error",
    message: "bad from",
  });
  const down = createResendProvider("key", () => Promise.reject(new Error("offline")));
  const result = await down.send({ from: "f", to: ["a@b.test"], subject: "s", html: "h", text: "t" });
  assertEquals(result.ok ? "" : result.code, "NETWORK_ERROR");
});

Deno.test("providerFromEnv refuses when no key or an unimplemented provider is set", async () => {
  const msg = { from: "f", to: ["a@b.test"], subject: "s", html: "h", text: "t" };
  const noKey = await providerFromEnv(() => undefined).send(msg);
  assertEquals(noKey.ok ? "" : noKey.code, "EMAIL_NOT_CONFIGURED");
  const ses = await providerFromEnv((n) => (n === "EMAIL_PROVIDER" ? "ses" : "k")).send(msg);
  assertEquals(ses.ok ? "" : ses.code, "EMAIL_NOT_CONFIGURED");
});

// ---------------------------------------------------------------- sendBranded

function fakeSender(result: SendResult, fromAddress: string | undefined = "no-reply@p.test") {
  const sentMessages: unknown[] = [];
  const logs: EmailLogEntry[] = [];
  return {
    sentMessages,
    logs,
    sender: {
      provider: {
        id: "resend" as const,
        send: (m: unknown) => {
          sentMessages.push(m);
          return Promise.resolve(result);
        },
      },
      fromAddress,
      log: (e: EmailLogEntry) => {
        logs.push(e);
        return Promise.resolve();
      },
    },
  };
}

const rendered = { subject: "s", html: "h", text: "t" };

Deno.test("sendBranded uses tenant name, reply-to, and logs to the tenant", async () => {
  const f = fakeSender({ ok: true, provider: "resend", messageId: "m" });
  await sendBranded(f.sender, {
    branding: { tenantId: T1, name: "Acme", replyTo: "hr@acme.test" },
    kind: "offer",
    to: "a@b.test",
    email: rendered,
  });
  const msg = f.sentMessages[0] as { from: string; replyTo: string };
  assertEquals(msg.from, '"Acme" <no-reply@p.test>');
  assertEquals(msg.replyTo, "hr@acme.test");
  assertEquals(f.logs.map((l) => [l.tenantId, l.kind, l.result.ok]), [[T1, "offer", true]]);
});

Deno.test("sendBranded without a from address fails without calling the provider", async () => {
  const f = fakeSender({ ok: true, provider: "resend", messageId: "m" }, "");
  const result = await sendBranded(f.sender, { branding: { tenantId: T1, name: "Acme" }, kind: "x", to: "a@b.test", email: rendered });
  assertEquals(result.ok ? "" : result.code, "EMAIL_NOT_CONFIGURED");
  assertEquals(f.sentMessages, []);
  assertEquals(f.logs[0].result.ok, false);
});

Deno.test("sendBranded does not write integration_log for neutral branding", async () => {
  const f = fakeSender({ ok: false, provider: "resend", code: "x", message: "y" });
  await sendBranded(f.sender, { branding: neutralBranding(), kind: "x", to: "a@b.test", email: rendered });
  assertEquals(f.logs, []);
});

Deno.test("sendFailure maps configuration and provider failures", () => {
  assertEquals(sendFailure({ ok: false, provider: "none", code: "EMAIL_NOT_CONFIGURED", message: "" }).status, 503);
  assertEquals(sendFailure({ ok: false, provider: "resend", code: "HTTP_500", message: "" }).code, "EMAIL_SEND_FAILED");
});

// ---------------------------------------------------------------- app emails

Deno.test("offer notice carries only context and the secure link", () => {
  const email = renderOfferNotice({
    branding: { name: "Acme" },
    companyName: "Acme Care LLC",
    position: "Caregiver",
    candidateName: "Sam",
    link: "https://app.test/offer/tok",
  });
  assertEquals(email.subject, "Your offer from Acme Care LLC");
  assertStringIncludes(email.text, "Hello Sam, Acme Care LLC has sent you an offer for the Caregiver position.");
  assertStringIncludes(email.text, "https://app.test/offer/tok");
  assert(!/patient|rate|\$/i.test(email.text));
});

Deno.test("htmlToText keeps link targets and drops markup", () => {
  const text = htmlToText('<html><head><style>p{}</style></head><body><p>Hi &amp; welcome</p><a href="https://x.test/u">Upload</a></body></html>');
  assertEquals(text, "Hi & welcome\nUpload (https://x.test/u)");
});
