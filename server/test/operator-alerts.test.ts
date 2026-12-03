import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, parseEnv } from "../src/config";
import { healthLines } from "../src/commands/doctor";
import { ALERT_EMAILS_PER_HOUR, ALERT_GATHER_MS, ALERT_QUIET_MS, alertWorthy, eventName, OperatorAlerts, safeFields, safeText, TEXT_LEFT_OUT } from "../src/core/operator-alerts";
import type { WebhookRequest, WebhookResult } from "../src/core/webhooks";
import { log, onLog } from "../src/log";
import { DAY, HOUR, makePortico, MINUTE, T0, TEST_SECRETS_KEY } from "./helpers";

const MAIL = { apiKey: "re_test_key", from: "Portico <no-reply@mail.portico.example>", webhookSecret: null };
const OPERATOR = "ops@portico.example";

/** Alerts over a clock and timers the test moves: `pass` lets time go by and runs whatever came due, in order. */
function alerts() {
  let at = T0.getTime();
  const timers: { fn: () => void; due: number }[] = [];
  const world = {
    sent: [] as { subject: string; text: string; to: string[]; from: string; at: number; request: WebhookRequest }[],
    said: [] as { level: string; msg: string; fields: Record<string, unknown> }[],
    answer: (): WebhookResult | Promise<WebhookResult> => ({ status: 200, body: "" }),
    now: () => new Date(at),
    async pass(ms: number) {
      const end = at + ms;
      for (;;) {
        const next = timers.filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers.splice(timers.indexOf(next), 1);
        at = Math.max(at, next.due);
        next.fn();
        await new Promise((done) => setTimeout(done, 0));
      }
      at = end;
    },
    alerts: null as unknown as OperatorAlerts,
  };
  world.alerts = new OperatorAlerts({
    to: OPERATOR,
    mail: MAIL,
    post: async (request) => {
      world.sent.push({ ...(JSON.parse(request.body) as { subject: string; text: string; to: string[]; from: string }), at, request });
      return world.answer();
    },
    publicUrl: () => "https://app.portico.example",
    commit: "abc1234",
    now: world.now,
    schedule: (fn, ms) => void timers.push({ fn, due: at + ms }),
    // As in a server: the class's own lines come back through the log's listener.
    log: (level, msg, fields) => {
      world.said.push({ level, msg, fields });
      world.alerts.note(level, msg, fields);
    },
  });
  return world;
}

describe("which lines of the log alert", () => {
  test("every error, and of the warnings only the listed security events", () => {
    for (const name of ["message_signature_failed", "record_check_failed", "unhandled_error", "an_error_added_later"]) expect(alertWorthy("error", name)).toBe(true);
    for (const name of ["signing_key_file_differs", "oauth_refresh_reused", "oauth_code_reused"]) expect(alertWorthy("warn", name)).toBe(true);
    for (const name of ["oauth_refresh_retried", "signing_key_file_left", "analytics_flush_failed", "operator_alert_failed", "operator_alert_dropped"]) expect(alertWorthy("warn", name)).toBe(false);
    expect(alertWorthy("info", "message_signature_failed")).toBe(false);
  });
});

describe("what an alert may carry", () => {
  test("IDs, kind, route, status, path and a named error; every other field is left out", () => {
    expect(
      safeFields({ message_id: "id-0007", workspace_id: "w_1", kind: "held", route: "/api/agent/:id", status: 503, error: "TypeError", path: "/data/signing.key", body: "hello Robert", email: "robert@example.com", token: "tok_live_12345678", next: "delete the file", host: "evil.example", id: "x" }),
    ).toEqual({ message_id: "id-0007", workspace_id: "w_1", kind: "held", route: "/api/agent/:id", status: 503, error: "TypeError", path: "/data/signing.key" });
  });

  test("an error that is text, not a name, keeps a cleaned first line: no address, query, token or key", () => {
    const hostile = [
      "  Could not send to robert.smith+x@example.co.uk via https://api.example.com/v1/send?api_key=sk_live_abcdef123456&to=robert#frag with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "second line: the message said 'meet at the harbour at nine'",
    ].join("\n");
    const cleaned = safeText(hostile);
    expect(cleaned.length).toBeLessThanOrEqual(100);
    for (const leak of ["robert", "example.co.uk", "api_key", "sk_live", "eyJ", "harbour", "frag", "\n"]) expect(cleaned).not.toContain(leak);
    expect(cleaned).toStartWith("Could not send to [address] via https://api.example.com/v1/send?[removed]");
    // Each kind of secret on its own, short enough to survive the cut.
    expect(safeText("token=abc123 rest")).toBe("token=[removed] rest");
    expect(safeText("key 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef bad")).toBe("key [removed] bad");
    expect(safeText("sealed q83vAb9Z0xYt7LmN2pQr5sUw8zC1dEfG== end")).toBe("sealed [removed] end");
    expect(safeText("whsec_c2VjcmV0LXZhbHVl refused")).toBe("[removed] refused");
    expect(safeText("Authorization: DPoP abc.def.ghi")).not.toContain("abc.def.ghi");
    expect(safeText("mailto:chris@hire.example failed")).toBe("mailto:[address] failed");
    // Through the fields: a named error passes as it is; text is not sent at all, cleaned or not; one word is cleaned.
    expect(safeFields({ error: "ECONNRESET" })).toEqual({ error: "ECONNRESET" });
    expect(safeFields({ error: hostile, what: "to chris@example.com", kind: "meet at the harbour\tat nine", route: "a\nb", path: "   " })).toEqual({ error: TEXT_LEFT_OUT, what: TEXT_LEFT_OUT, kind: TEXT_LEFT_OUT, route: TEXT_LEFT_OUT });
    expect(safeFields({ what: " chris@example.com ", client_id: "https://client.example/oauth.json?state=abc123" })).toEqual({ what: "[address]", client_id: "https://client.example/oauth.json?[removed]" });
  });

  test("a value shaped like a bare name or code is cleaned like any other: a token in any field is taken out, a name stays", async () => {
    const tokens = ["sk_live_abcdef123456", "tok_live_12345678", "whsec_c2VjcmV0LXZhbHVl", "re_123abcDEF456", "ghp_abcdefghijklmnop", "xoxb-1234-abcdefgh", "key-abcdef123456", "0123456789abcdef0123456789abcdef", "q83vAb9Z0xYt7LmN2pQr5sUw8zC1dEfG"];
    for (const token of tokens) {
      // Each is one word with no space: what used to pass as "a name".
      expect(token).toMatch(/^[A-Za-z_0-9][A-Za-z0-9_.-]*$/);
      for (const field of ["error", "kind", "what", "route", "path", "status", "agent_id", "client_id"]) expect(safeFields({ [field]: token })).toEqual({ [field]: "[removed]" });
    }
    expect(safeText('refused {"token":"abc123","key": \'k9\'}')).not.toMatch(/abc123|k9/);
    // Names, codes and IDs come through as they were.
    const names = { error: "TypeError", kind: "person_removed", what: "ECONNRESET", route: "/api/agent/:id", path: "/data/signing.key", agent_id: "id-0007", client_id: "3f2b8c1e-7a4d-4e9b-9c1a-5d6e7f8a9b0c", status: "ERR_HTTP2_STREAM_CANCEL" };
    expect(safeFields(names)).toEqual(names);
    // The event's own name: a line whose name holds a token goes out unnamed.
    for (const name of ["stream_failed", "event_6_failed", "http2_stream_failed", "token_refresh_failed", "oauth_code_reused"]) expect(eventName(name)).toBe(name);
    for (const name of ["sk_live_abcdef123456", "tok_live_12345678", "0123456789abcdef0123456789abcdef", "Not A Name", "x".repeat(65), ""]) expect(eventName(name)).toBe("unnamed_event");
    // All the way to the email.
    const w = alerts();
    w.alerts.note("error", "tok_live_12345678", { error: "sk_live_abcdef123456", kind: "re_123abcDEF456", agent_id: "whsec_c2VjcmV0LXZhbHVl" });
    await w.pass(ALERT_GATHER_MS);
    expect(w.sent).toHaveLength(1);
    const mail = w.sent[0]!.subject + w.sent[0]!.text;
    for (const leak of ["tok_live", "12345678", "sk_live", "abcdef123456", "re_123", "whsec", "c2Vjcm"]) expect(mail).not.toContain(leak);
    expect(w.sent[0]!.subject).toBe("Portico app.portico.example: unnamed_event");
  });

  test("the email carries the cleaned fields only, even when a log line carried content", async () => {
    const w = alerts();
    w.alerts.note("error", "mail_failed", { what: "alert", error: "sent 'the launch is on Friday' to robert@example.com?token=abc", body: "the launch is on Friday", agent_id: "id-0003" });
    await w.pass(ALERT_GATHER_MS);
    expect(w.sent).toHaveLength(1);
    const { text, subject } = w.sent[0]!;
    expect(text).toContain("agent_id: id-0003");
    expect(text).toContain("what: alert");
    expect(text).toContain(`error: ${TEXT_LEFT_OUT}`);
    // Not the field's name, and above all not one word of what was written, from whichever field it came.
    for (const leak of ["robert", "token=abc", "body", "launch", "Friday", "sent '"]) expect(text + subject).not.toContain(leak);
  });
});

describe("the email to whoever runs Portico", () => {
  test("one email after the gather time: the subject names the server and the worst event, each security event says what it means", async () => {
    const w = alerts();
    w.alerts.note("error", "unhandled_error", { error: "TypeError", route: "/api/agent/messages" });
    w.alerts.note("warn", "oauth_refresh_reused", { agent_id: "id-0002", client_id: "https://client.example/oauth.json" });
    w.alerts.note("error", "message_signature_failed", { message_id: "id-0009", workspace_id: "id-0001" });
    w.alerts.note("error", "message_signature_failed", { message_id: "id-0010", workspace_id: "id-0001" });
    w.alerts.note("info", "message_sent", { message_id: "id-0011" });
    expect(w.sent).toHaveLength(0);
    await w.pass(ALERT_GATHER_MS - 1);
    expect(w.sent).toHaveLength(0);
    await w.pass(1);
    expect(w.sent).toHaveLength(1);
    const mail = w.sent[0]!;
    expect(mail.to).toEqual([OPERATOR]);
    expect(mail.from).toBe(MAIL.from);
    expect(mail.request.url).toBe("https://api.resend.com/emails");
    expect(mail.request.headers.authorization).toBe("Bearer re_test_key");
    expect(mail.subject).toBe("Portico app.portico.example: message_signature_failed (2 times) and 2 other events");
    expect(mail.text).toContain("commit abc1234");
    expect(mail.text).toContain(`message_signature_failed: 2 times, from ${T0.toISOString()} to ${T0.toISOString()}`);
    expect(mail.text).toContain("message_id: id-0009");
    expect(mail.text).not.toContain("id-0010");
    expect(mail.text).toContain("What it means: A stored message no longer matches its sender's signature");
    expect(mail.text).toContain("Check first: Run `portico doctor --record` on the host");
    expect(mail.text).toContain("What it means: A refresh token that had already been exchanged was handed in again");
    expect(mail.text).toContain(`unhandled_error: once, at ${T0.toISOString()}`);
    expect(mail.text).toContain("What it means: Something failed inside Portico.");
    expect(mail.text).not.toContain("message_sent");
    // Worst first: the security events before the plain error.
    expect(mail.text.indexOf("message_signature_failed:")).toBeLessThan(mail.text.indexOf("oauth_refresh_reused:"));
    expect(mail.text.indexOf("oauth_refresh_reused:")).toBeLessThan(mail.text.indexOf("unhandled_error:"));
    expect(w.alerts.count).toBe(4);
  });

  test("a burst is one email, then one more with the count once the event's quiet time is over", async () => {
    const w = alerts();
    for (let i = 0; i < 500; i++) w.alerts.note("error", "stream_failed", { agent_id: `id-${i}` });
    await w.pass(ALERT_GATHER_MS);
    expect(w.sent.map((m) => m.subject)).toEqual(["Portico app.portico.example: stream_failed (500 times)"]);
    for (let i = 0; i < 40; i++) {
      w.alerts.note("error", "stream_failed", {});
      await w.pass(10_000);
    }
    expect(w.sent).toHaveLength(1);
    // Another event is not held back by the first one's quiet time.
    w.alerts.note("error", "record_check_failed", { workspace_id: "id-0001" });
    await w.pass(ALERT_GATHER_MS);
    expect(w.sent.map((m) => m.subject)).toEqual(["Portico app.portico.example: stream_failed (500 times)", "Portico app.portico.example: record_check_failed"]);
    await w.pass(ALERT_QUIET_MS);
    expect(w.sent).toHaveLength(3);
    expect(w.sent[2]!.subject).toBe("Portico app.portico.example: stream_failed (40 times)");
    await w.pass(DAY);
    expect(w.sent).toHaveLength(3);
    expect(w.alerts.count).toBe(541);
  });

  test("never more emails in an hour than the cap: what is over waits, counted, for the next hour", async () => {
    const w = alerts();
    for (let i = 0; i < 20; i++) {
      w.alerts.note("error", `event_${i}_failed`, {});
      await w.pass(2 * MINUTE);
    }
    expect(w.sent).toHaveLength(ALERT_EMAILS_PER_HOUR);
    await w.pass(HOUR);
    expect(w.sent).toHaveLength(ALERT_EMAILS_PER_HOUR + 1);
    expect(w.sent.at(-1)!.subject).toBe("Portico app.portico.example: event_6_failed and 13 other events");
    // No hour, wherever it starts, holds more than the cap.
    for (const first of w.sent) expect(w.sent.filter((m) => m.at >= first.at && m.at < first.at + HOUR).length).toBeLessThanOrEqual(ALERT_EMAILS_PER_HOUR);
  });

  test("email down: the events wait and are tried again, the failure is logged and never alerts, and a day on they are dropped", async () => {
    const w = alerts();
    w.answer = () => ({ status: 503, body: "" });
    w.alerts.note("error", "record_check_failed", { workspace_id: "id-0001" });
    await w.pass(ALERT_GATHER_MS);
    expect(w.sent).toHaveLength(1);
    expect(w.said).toEqual([{ level: "warn", msg: "operator_alert_failed", fields: { status: 503, events: 1 } }]);
    expect(w.alerts.count).toBe(1);
    w.alerts.note("error", "record_check_failed", { workspace_id: "id-0002" });
    // Tried again and again, never past the cap, and each failure adds no alert of its own.
    await w.pass(3 * HOUR);
    expect(w.sent.length).toBeGreaterThan(3);
    for (const first of w.sent) expect(w.sent.filter((m) => m.at >= first.at && m.at < first.at + HOUR).length).toBeLessThanOrEqual(ALERT_EMAILS_PER_HOUR);
    expect(w.alerts.count).toBe(2);
    expect(w.sent.every((m) => !m.text.includes("operator_alert"))).toBe(true);
    // Email back: one email with both.
    w.answer = () => ({ status: 200, body: "" });
    const before = w.sent.length;
    await w.pass(HOUR);
    expect(w.sent).toHaveLength(before + 1);
    expect(w.sent.at(-1)!.subject).toBe("Portico app.portico.example: record_check_failed (2 times)");
    // Down for more than a day: dropped with a line in the log, and nothing left to send.
    w.answer = () => ({ status: null, error: "timeout" });
    w.alerts.note("error", "files_sweep_failed", { error: "Error" });
    await w.pass(DAY + HOUR);
    expect(w.said.some((s) => s.msg === "operator_alert_dropped" && s.fields.event === "files_sweep_failed")).toBe(true);
    const after = w.sent.length;
    w.answer = () => ({ status: 200, body: "" });
    await w.pass(DAY);
    expect(w.sent).toHaveLength(after);
  });

  test("an event noted while an email is on its way is in the next email, not lost", async () => {
    const w = alerts();
    let release: (result: WebhookResult) => void = () => undefined;
    w.answer = () => new Promise<WebhookResult>((done) => (release = done));
    w.alerts.note("error", "stream_failed", {});
    await w.pass(ALERT_GATHER_MS);
    w.alerts.note("error", "stream_failed", {});
    w.alerts.note("error", "unhandled_error", {});
    release({ status: 200, body: "" });
    w.answer = () => ({ status: 200, body: "" });
    await w.pass(ALERT_QUIET_MS);
    expect(w.sent.map((m) => m.subject)).toEqual([
      "Portico app.portico.example: stream_failed",
      "Portico app.portico.example: unhandled_error",
      "Portico app.portico.example: stream_failed",
    ]);
  });

  test("what is noted while an email is on its way is a batch of its own: its own line, its own times, whether the email arrives or not", async () => {
    const iso = (ms: number) => new Date(T0.getTime() + ms).toISOString();
    for (const arrives of [true, false]) {
      const w = alerts();
      let release: (result: WebhookResult) => void = () => undefined;
      w.answer = () => new Promise<WebhookResult>((done) => (release = done));
      w.alerts.note("error", "file_release_failed", { message_id: "id-000A" });
      await w.pass(ALERT_GATHER_MS);
      expect(w.sent).toHaveLength(1);
      await w.pass(1000);
      w.alerts.note("error", "file_release_failed", { message_id: "id-000B" });
      await w.pass(1000);
      w.alerts.note("error", "file_release_failed", { message_id: "id-000C" });
      w.answer = () => ({ status: 200, body: "" });
      release({ status: arrives ? 200 : 503, body: "" });
      await new Promise((done) => setTimeout(done, 0));
      await w.pass(ALERT_QUIET_MS);
      expect(w.sent).toHaveLength(2);
      const { text } = w.sent[1]!;
      if (arrives) {
        // A was emailed: the next email is about B and C only.
        expect(text).toContain(`file_release_failed: 2 times, from ${iso(ALERT_GATHER_MS + 1000)} to ${iso(ALERT_GATHER_MS + 2000)}`);
        expect(text).toContain("message_id: id-000B");
        expect(text).not.toContain("id-000A");
        expect(w.sent[1]!.at).toBe(T0.getTime() + ALERT_GATHER_MS + ALERT_QUIET_MS);
      } else {
        // A was not: the next try carries all three, A's line first.
        expect(text).toContain(`file_release_failed: 3 times, from ${iso(0)} to ${iso(ALERT_GATHER_MS + 2000)}`);
        expect(text).toContain("message_id: id-000A");
        expect(text).not.toContain("id-000B");
        expect(w.sent[1]!.at).toBe(T0.getTime() + ALERT_GATHER_MS + 5 * MINUTE);
      }
      expect(text).not.toContain("id-000C");
      await w.pass(DAY);
      expect(w.sent).toHaveLength(2);
    }
  });

  test("every event gathers for its own minute: an email leaving for another event, or another event's timer, does not take it early", async () => {
    const subjects = (w: ReturnType<typeof alerts>) => w.sent.map((m) => `${(m.at - T0.getTime()) / 1000}s ${m.subject.replace("Portico app.portico.example: ", "")}`);
    // A second event one second before the first one's email.
    let w = alerts();
    w.alerts.note("error", "stream_failed", {});
    await w.pass(ALERT_GATHER_MS - 1000);
    w.alerts.note("error", "record_check_failed", {});
    await w.pass(1000);
    expect(subjects(w)).toEqual(["60s stream_failed"]);
    await w.pass(ALERT_GATHER_MS - 1001);
    expect(w.sent).toHaveLength(1);
    await w.pass(DAY);
    expect(subjects(w)).toEqual(["60s stream_failed", "119s record_check_failed"]);
    // A new event one second before the timer for an event whose quiet time ends.
    w = alerts();
    w.alerts.note("error", "stream_failed", {});
    await w.pass(ALERT_GATHER_MS);
    w.alerts.note("error", "stream_failed", {});
    await w.pass(ALERT_QUIET_MS - 1000);
    w.alerts.note("error", "record_check_failed", {});
    await w.pass(DAY);
    expect(subjects(w)).toEqual(["60s stream_failed", "960s stream_failed", "1019s record_check_failed"]);
    // Email down: a new event's timer is not a try before the next one is due, and the new event goes with that try.
    w = alerts();
    w.answer = () => ({ status: 503, body: "" });
    w.alerts.note("error", "stream_failed", {});
    await w.pass(ALERT_GATHER_MS);
    w.alerts.note("error", "mail_failed", {});
    w.answer = () => ({ status: 200, body: "" });
    await w.pass(DAY);
    expect(subjects(w)).toEqual(["60s stream_failed", "360s stream_failed and 1 other event"]);
  });

  test("noting never throws and never waits, whatever it is given or whatever the sender does", async () => {
    const boom = new OperatorAlerts({
      to: OPERATOR,
      mail: MAIL,
      post: () => {
        throw new Error("no network");
      },
      publicUrl: () => {
        throw new Error("no settings");
      },
      commit: "abc",
      now: () => T0,
      schedule: (fn) => fn(),
      log: () => {
        throw new Error("no log");
      },
    });
    const hostile = { get error(): string { throw new Error("getter"); } };
    expect(boom.note("error", "x".repeat(500), hostile)).toBeUndefined();
    expect(boom.note("error", "unhandled_error", { error: "E" })).toBeUndefined();
    await new Promise((done) => setTimeout(done, 0));
    // Both were counted, though the first could not be read.
    expect(boom.count).toBe(2);
    // A listener that throws never reaches whoever logged.
    const stop = onLog(() => {
      throw new Error("listener");
    });
    expect(() => log("error", "unhandled_error", {})).not.toThrow();
    stop();
  });
});

describe("the setting", () => {
  const base = { PORTICO_SECRETS_KEY: TEST_SECRETS_KEY, PORTICO_PUBLIC_URL: "https://portico.example.com" };

  test("PORTICO_OPERATOR_EMAIL is one address; unset, there is none", () => {
    expect(parseEnv(base, "k").operatorEmail).toBeNull();
    expect(parseEnv({ ...base, PORTICO_OPERATOR_EMAIL: ` ${OPERATOR} ` }, "k").operatorEmail).toBe(OPERATOR);
    for (const bad of ["ops", "a@b.example, c@d.example", "Ops <ops@portico.example>"]) expect(() => parseEnv({ ...base, PORTICO_OPERATOR_EMAIL: bad }, "k")).toThrow(ConfigError);
  });

  test("an address with no way to email is a warning at the start, by name", () => {
    const dir = mkdtempSync(join(tmpdir(), "portico-alerts-"));
    const env = { ...base, PORTICO_DATA_DIR: dir, PORTICO_SIGNING_KEY: "a".repeat(64), PORTICO_OPERATOR_EMAIL: OPERATOR };
    const said: string[] = [];
    expect(loadConfig(env, (msg) => said.push(msg)).startWarnings).toEqual(["operator_email_without_mail"]);
    expect(said).toEqual(["operator_email_without_mail"]);
    expect(loadConfig({ ...env, PORTICO_RESEND_API_KEY: "re_x" }, (msg) => said.push(msg)).startWarnings).toEqual([]);
  });
});

describe("in a running Portico", () => {
  const health = async (p: ReturnType<typeof makePortico>) => (await p.app.request("/healthz")).json() as Promise<Record<string, unknown>>;

  test("off without the address, or without email: nothing listens, nothing is sent, /healthz is as before", async () => {
    const sent: WebhookRequest[] = [];
    const post = async (req: WebhookRequest) => (sent.push(req), { status: 200, body: "" });
    for (const config of [{ mail: MAIL }, { operatorEmail: OPERATOR }]) {
      const p = makePortico({ config, mailPost: post });
      expect(p.operatorAlerts).toBeNull();
      log("error", "message_signature_failed", { message_id: "id-1" });
      expect(await health(p)).not.toHaveProperty("alerts");
      p.close();
    }
    expect(sent).toHaveLength(0);
  });

  test("on: an error in the log is emailed, a start warning on the list too, and /healthz gives the count and no name", async () => {
    const sent: { subject: string; text: string }[] = [];
    const p = makePortico({
      config: { mail: MAIL, operatorEmail: OPERATOR, startWarnings: ["signing_key_file_differs", "signing_key_file_left"] },
      mailPost: async (req) => (sent.push(JSON.parse(req.body) as { subject: string; text: string }), { status: 200, body: "" }),
    });
    try {
      expect(await health(p)).toMatchObject({ alerts: 1 });
      log("error", "message_signature_failed", { message_id: "id-0042", workspace_id: "id-0001", body: "secret words" });
      log("warn", "oauth_refresh_reused", { agent_id: "id-0002", client_id: "client-1" });
      log("warn", "oauth_refresh_retried", { agent_id: "id-0002" });
      log("info", "message_sent", {});
      p.clock.advance(ALERT_GATHER_MS);
      await p.operatorAlerts!.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.subject).toBe("Portico portico.example.com: message_signature_failed and 2 other events");
      expect(sent[0]!.text).toContain("signing_key_file_differs: once");
      expect(sent[0]!.text).not.toContain("secret words");
      expect(sent[0]!.text).not.toContain("signing_key_file_left");
      // The health check is open to anyone: the number, and not one name, ID or field of what was logged.
      const body = await health(p);
      expect(body.alerts).toBe(3);
      expect(Object.keys(body).sort()).toEqual(["alerts", "commit", "content_schema", "ok", "schema", "warnings"]);
      const said = JSON.stringify({ ...body, warnings: [] });
      for (const name of ["message_signature_failed", "oauth_refresh_reused", "id-0042", "id-0002", "client-1", "secret"]) expect(said).not.toContain(name);
    } finally {
      p.close();
    }
    // Closed: this Portico no longer listens to the log.
    log("error", "message_signature_failed", {});
    expect(p.operatorAlerts!.count).toBe(3);
  });

  test("doctor says how many, and only for a whole number above zero", () => {
    expect(healthLines({ alerts: 3 })).toEqual(["3 alert events since this server started. The email to PORTICO_OPERATOR_EMAIL and the server's log say which."]);
    expect(healthLines({ alerts: 1 })[0]).toStartWith("1 alert event since");
    for (const alerts of [0, -1, 1.5, "message_signature_failed", ["x"], null]) expect(healthLines({ alerts })).toEqual([]);
  });
});
