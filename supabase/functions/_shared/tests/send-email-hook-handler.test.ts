import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import { Webhook } from "npm:standardwebhooks@1.0.0";
import {
  handleSendEmailHook,
  type HookPayload,
  planAuthEmails,
  type SendEmailHookDeps,
} from "../../send-email-hook/handler.ts";
import { brandingFromRow, type Membership, neutralBranding } from "../email/branding.ts";
import type { EmailMessage, SendResult } from "../email/provider.ts";
import type { EmailLogEntry } from "../email/send.ts";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const SECRET = btoa("test-hook-secret-0123456789abcdef");
const SUPABASE_URL = "https://proj.supabase.test";

const TENANTS: Record<string, string> = { [T1]: "Acme Home Care", [T2]: "Other Agency" };

function payload(over: Partial<HookPayload["email_data"]> = {}, user: Partial<HookPayload["user"]> = {}): HookPayload {
  return {
    user: { id: "user-1", email: "person@example.com", ...user },
    email_data: {
      token: "123456",
      token_hash: "hash-1",
      redirect_to: "https://app.example.com/update-password",
      email_action_type: "recovery",
      site_url: "https://app.example.com",
      token_new: "",
      token_hash_new: "",
      ...over,
    },
  };
}

function signed(body: HookPayload, secret = SECRET): Request {
  const text = JSON.stringify(body);
  const id = "msg_1";
  const ts = new Date();
  const signature = new Webhook(secret).sign(id, ts, text);
  return new Request("http://local/send-email-hook", {
    method: "POST",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": Math.floor(ts.getTime() / 1000).toString(),
      "webhook-signature": signature,
      "content-type": "application/json",
    },
    body: text,
  });
}

function deps(memberships: Membership[], result: SendResult = { ok: true, provider: "resend", messageId: "m" }) {
  const sent: EmailMessage[] = [];
  const logs: EmailLogEntry[] = [];
  const lookups: string[] = [];
  const stub: SendEmailHookDeps = {
    verify: (body, headers) => new Webhook(SECRET).verify(body, headers) as HookPayload,
    findMemberships: (userId) => {
      lookups.push(userId);
      return Promise.resolve(memberships);
    },
    loadBranding: (tenantId) => Promise.resolve(brandingFromRow({ tenantId, name: TENANTS[tenantId] })),
    fallbackBranding: () => neutralBranding(),
    sender: {
      provider: {
        id: "resend",
        send: (m) => {
          sent.push(m);
          return Promise.resolve(result);
        },
      },
      fromAddress: "no-reply@platform.test",
      log: (e) => {
        logs.push(e);
        return Promise.resolve();
      },
    },
    supabaseUrl: SUPABASE_URL,
  };
  return { stub, sent, logs, lookups };
}

Deno.test("an unsigned request is rejected before any lookup", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }]);
  const req = new Request("http://local/send-email-hook", { method: "POST", body: JSON.stringify(payload()) });
  const res = await handleSendEmailHook(req, d.stub);
  assertEquals(res.status, 401);
  assertEquals(d.lookups, []);
  assertEquals(d.sent, []);
});

Deno.test("a request signed with another secret is rejected", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }]);
  const res = await handleSendEmailHook(signed(payload(), btoa("some-other-secret-value-000000")), d.stub);
  assertEquals(res.status, 401);
  assertEquals(d.lookups, []);
});

Deno.test("a tampered body is rejected", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }]);
  const good = signed(payload());
  const tampered = new Request(good.url, {
    method: "POST",
    headers: good.headers,
    body: JSON.stringify(payload({ redirect_to: "https://evil.test" })),
  });
  assertEquals((await handleSendEmailHook(tampered, d.stub)).status, 401);
  assertEquals(d.sent, []);
});

Deno.test("a member of one tenant gets that tenant's name on a recovery email", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }]);
  const res = await handleSendEmailHook(signed(payload()), d.stub);
  assertEquals(res.status, 200);
  assertEquals(d.lookups, ["user-1"]);
  assertEquals(d.sent[0].from, '"Acme Home Care" <no-reply@platform.test>');
  assertEquals(d.sent[0].to, ["person@example.com"]);
  assertStringIncludes(d.sent[0].subject, "Acme Home Care");
  assertEquals(d.logs.map((l) => [l.tenantId, l.kind]), [[T1, "auth_recovery"]]);
});

Deno.test("tenant in payload metadata is ignored", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }]);
  const body = payload();
  (body.user as unknown as Record<string, unknown>).app_metadata = { tenant_id: T2 };
  (body.user as unknown as Record<string, unknown>).user_metadata = { tenant_id: T2 };
  await handleSendEmailHook(signed(body), d.stub);
  assertEquals(d.sent[0].from, '"Acme Home Care" <no-reply@platform.test>');
});

for (
  const [label, rows] of [
    ["no membership", []],
    ["two tenants", [{ tenant_id: T1, status: "active" }, { tenant_id: T2, status: "active" }]],
    ["deactivated only", [{ tenant_id: T1, status: "deactivated" }]],
  ] as const
) {
  Deno.test(`${label} → neutral branding, no agency named`, async () => {
    const d = deps([...rows]);
    await handleSendEmailHook(signed(payload()), d.stub);
    assertEquals(d.sent[0].from, '"HOMS" <no-reply@platform.test>');
    for (const name of Object.values(TENANTS)) {
      assertEquals(d.sent[0].html.includes(name), false);
    }
    assertEquals(d.logs, []);
  });
}

Deno.test("a failed membership lookup falls back to neutral branding", async () => {
  const d = deps([]);
  d.stub.findMemberships = () => Promise.reject(new Error("db down"));
  const res = await handleSendEmailHook(signed(payload()), d.stub);
  assertEquals(res.status, 200);
  assertEquals(d.sent[0].from, '"HOMS" <no-reply@platform.test>');
});

Deno.test("a provider refusal is reported to Auth as an error and logged", async () => {
  const d = deps([{ tenant_id: T1, status: "active" }], { ok: false, provider: "resend", code: "HTTP_500", message: "x" });
  const res = await handleSendEmailHook(signed(payload()), d.stub);
  assertEquals(res.status, 500);
  assertEquals((await res.json()).error.http_code, 500);
  assertEquals(d.logs[0].result.ok, false);
});

Deno.test("an unsupported action is refused", async () => {
  const d = deps([]);
  const res = await handleSendEmailHook(signed(payload({ email_action_type: "something_new" })), d.stub);
  assertEquals(res.status, 400);
  assertEquals(d.sent, []);
});

Deno.test("GET is refused", async () => {
  const res = await handleSendEmailHook(new Request("http://local/x"), deps([]).stub);
  assertEquals(res.status, 405);
});

Deno.test("links point at Auth's verify endpoint with type and redirect", () => {
  for (const action of ["recovery", "invite", "signup", "magiclink"]) {
    const [p] = planAuthEmails(payload({ email_action_type: action }), SUPABASE_URL);
    const url = new URL(p.link!);
    assertEquals(url.origin + url.pathname, `${SUPABASE_URL}/auth/v1/verify`);
    assertEquals(url.searchParams.get("token"), "hash-1");
    assertEquals(url.searchParams.get("type"), action);
    assertEquals(url.searchParams.get("redirect_to"), "https://app.example.com/update-password");
  }
});

Deno.test("secure email change sends two emails with the reversed hash mapping", () => {
  const planned = planAuthEmails(
    payload(
      { email_action_type: "email_change", token_hash: "for-new", token_hash_new: "for-current" },
      { email: "old@example.com", new_email: "new@example.com" },
    ),
    SUPABASE_URL,
  );
  assertEquals(planned.map((p) => [p.to, p.kind, new URL(p.link!).searchParams.get("token")]), [
    ["new@example.com", "email_change", "for-new"],
    ["old@example.com", "email_change_current", "for-current"],
  ]);
});

Deno.test("single email change goes to the new address only", () => {
  const planned = planAuthEmails(
    payload({ email_action_type: "email_change", token_hash: "h" }, { email: "old@example.com", new_email: "new@example.com" }),
    SUPABASE_URL,
  );
  assertEquals(planned.map((p) => p.to), ["new@example.com"]);
});

Deno.test("reauthentication sends the code", () => {
  const [p] = planAuthEmails(payload({ email_action_type: "reauthentication" }), SUPABASE_URL);
  assertEquals([p.kind, p.code, p.link], ["reauthentication", "123456", undefined]);
});
