import { describe, expect, test } from "bun:test";
import type { AgentPageData } from "../src/api/agents";
import type { AgentView } from "../src/api/views";
import { BANNER_AFTER_STOPPED_MS, BANNER_AFTER_WAITING_MS, bannerDue, type WakeStopped } from "../src/core/wake-setup";
import { wakeLine } from "../src/web/client/render/agent";
import { agentState, date } from "../src/web/client/render/common";
import type { HomeState } from "../src/web/client/render/types";
import { addAppAgent, addMember, addOwner, callAs, callPerson, copyProblems, fakeWebhooks, flush, HOUR, makePortico, MINUTE, signIn, together, visibleCopy } from "./helpers";

const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const CALLBACK = "https://chatgpt.com/mcp-events/callback_123";
const echo = (req: { body: string }) => {
  const body = JSON.parse(req.body) as { type?: string; challenge?: string };
  return body.type === "verification" ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) } : { status: 200, body: "" };
};

describe("when the person hears that wake-ups stopped", () => {
  test("the banner waits a day for the agent to fix them itself, or until a message has waited an hour", () => {
    const t0 = Date.parse("2026-12-30T10:00:00.000Z");
    const stopped: WakeStopped = { via: "events", at: new Date(t0).toISOString(), reason: "ran_out" };
    expect(bannerDue(null, new Date(t0 - 5 * HOUR).toISOString(), t0)).toBe(false);
    expect(bannerDue(stopped, null, t0 + BANNER_AFTER_STOPPED_MS - 1)).toBe(false);
    expect(bannerDue(stopped, null, t0 + BANNER_AFTER_STOPPED_MS)).toBe(true);
    const waiting = t0 + 10 * MINUTE;
    expect(bannerDue(stopped, new Date(waiting).toISOString(), waiting + BANNER_AFTER_WAITING_MS - 1)).toBe(false);
    expect(bannerDue(stopped, new Date(waiting).toISOString(), waiting + BANNER_AFTER_WAITING_MS)).toBe(true);
  });

  test("a Dot whose watch ran out: its person's list says so at once, the banner comes once a message waited an hour", async () => {
    const p = makePortico({ webhooks: fakeWebhooks(echo) });
    const robin = await addOwner(p, "Robin Hale");
    const cookie = signIn(p, robin);
    const dots = addAppAgent(p, robin, "dots", { kind: "dots" });
    const muse = addAppAgent(p, robin, "muse");
    await p.events.subscribe(p.agents.require(dots.agent.id), {
      name: "message.received",
      arguments: {},
      delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
      ttlMs: HOUR,
    });
    const list = async (c = cookie) => ((await (await callPerson(p, c, "GET", "/api/agents")).json()) as { agents: AgentView[] }).agents;
    const wakeOf = async (c = cookie) => (await list(c)).find((a) => a.id === dots.agent.id)?.wake;
    expect(await wakeOf()).toEqual({ on: true, how: "events", checkMinutes: null, stopped: null, banner: false, recheckAt: null });

    p.clock.advance(HOUR);
    p.sweepMinute();
    const end = p.clock.now().toISOString();
    // An open page reads the view again when the banner falls due: a day after the end, or an hour after a message.
    const dayOn = new Date(Date.parse(end) + BANNER_AFTER_STOPPED_MS).toISOString();
    expect(await wakeOf()).toEqual({ on: false, how: "none", checkMinutes: null, stopped: { via: "events", at: end, reason: "ran_out" }, banner: false, recheckAt: dayOn });
    p.messages.send(p.agents.require(muse.agent.id), { to: "dots", subject: "Ping", text: "Hello" });
    await flush();
    const hourOn = new Date(p.clock.now().getTime() + BANNER_AFTER_WAITING_MS).toISOString();
    expect((await wakeOf())?.recheckAt).toBe(hourOn);
    p.clock.advance(HOUR - MINUTE);
    expect((await wakeOf())?.banner).toBe(false);
    p.clock.advance(MINUTE);
    expect(await wakeOf()).toMatchObject({ banner: true, recheckAt: null });

    // Another person who reaches the agent sees nothing of its wake-ups.
    const maya = await addMember(p, "Maya");
    const scout = addAppAgent(p, maya, "scout");
    together(p, p.agents.require(dots.agent.id), scout.agent);
    expect(await wakeOf(signIn(p, maya))).toBeNull();
  });
});

describe("an open page reads the wake-ups view again when time alone changes it", () => {
  test("a schedule's view is read again a moment past its missed checks, counted from the last check", async () => {
    const p = makePortico();
    const robin = await addOwner(p, "Robin Hale");
    const cookie = signIn(p, robin);
    const larkspur = addAppAgent(p, robin, "larkspur", { kind: "other" });
    await callAs(p, larkspur, "PUT", "/api/agent/wake", { schedule_minutes: 30 });
    const stated = p.agents.require(larkspur.agent.id).lastSeenAt!;
    const view = async () => ((await (await callPerson(p, cookie, "GET", "/api/agents")).json()) as { agents: AgentView[] }).agents.find((a) => a.name === "larkspur")?.wake;
    expect((await view())?.recheckAt).toBe(new Date(Date.parse(stated) + 90 * MINUTE + 1).toISOString());
    p.clock.advance(90 * MINUTE + 1);
    expect(await view()).toMatchObject({ stopped: { via: "schedule", at: stated }, banner: false, recheckAt: new Date(Date.parse(stated) + BANNER_AFTER_STOPPED_MS).toISOString() });
  });
});

describe("what the person sees", () => {
  const NOW = Date.parse("2026-12-31T12:00:00.000Z");
  const STOPPED = "2026-12-30T09:00:00.000Z";
  const view = (o: Partial<AgentView>): AgentView =>
    ({
      id: "a-dots",
      name: "dots",
      label: "dots",
      display: "dots",
      kind: "dots",
      type: "connector",
      mine: true,
      status: null,
      lastSeen: null,
      createdAt: "2026-12-01T11:32:52.000Z",
      revokedAt: null,
      wake: null,
      ...o,
    }) as AgentView;
  const wake = (o: Partial<NonNullable<AgentView["wake"]>>): AgentView["wake"] => ({ on: false, how: "none", checkMinutes: null, stopped: null, banner: false, recheckAt: null, ...o });

  test("the row: right away, on a schedule, stopped with the day, and a Codex app conversation that gets messages when each turn ends", () => {
    expect(agentState(view({ wake: wake({ on: true, how: "events" }) }), NOW).label).toBe("Messages reach it right away");
    expect(agentState(view({ wake: wake({ how: "schedule", checkMinutes: 30 }) }), NOW).label).toBe("Checks for messages every 30 minutes");
    const stopped = agentState(view({ wake: wake({ stopped: { via: "events", at: STOPPED, reason: "ran_out" } }) }), NOW);
    expect(stopped.label).toBe(`Wake-ups stopped ${date(STOPPED, NOW)}`);
    expect(stopped.dot).toBe("dot-pending");
    const session = { type: "session" as const, kind: "codex" as const, status: "idle" as const };
    expect(agentState(view({ ...session, wake: wake({ how: "turn_end" }) }), NOW).label).toBe("Available. Gets messages when each turn ends");
    expect(agentState(view({ ...session, wake: wake({ on: true, how: "pushed" }) }), NOW).label).toBe("Available");
    // Another person's agent carries no wake view, and shows as before.
    expect(agentState(view({ mine: false, lastSeen: "2026-12-31T11:00:00.000Z" }), NOW).label).toBe("Available");
  });

  test("the agent's page: nothing more while the agent may still fix it; then the banner with the one link", () => {
    const s = { now: NOW, wakeLinkCopied: false } as HomeState;
    const page = (a: AgentView) => ({ agent: a, woken: false, checkMinutes: a.wake?.checkMinutes ?? null }) as unknown as AgentPageData;
    const events = { via: "events" as const, at: STOPPED, reason: "ran_out" };
    expect(wakeLine(page(view({ wake: wake({ stopped: events }) })), "https://app.portico.chat", s)).toBe("");

    const banner = wakeLine(page(view({ wake: wake({ stopped: events, banner: true }) })), "https://app.portico.chat", s);
    const copy = visibleCopy(banner);
    expect(copy).toContain("New messages don't wake dots.");
    expect(copy).toContain("It hasn't turned wake-ups back on. Paste this link into your Dot to fix it.");
    expect(banner).toContain('value="https://app.portico.chat/join"');
    expect(banner).toContain('data-action="wake-link-copy"');
    expect(copy).toContain("What happened");
    expect(copy).toContain("the watch on new messages ran out, and the app hasn t watched again.");
    expect(copyProblems(copy)).toEqual([]);

    const muse = view({ id: "a-muse", name: "muse", label: "muse", kind: "muse", type: "app", wake: wake({ how: "schedule", checkMinutes: 30, stopped: { via: "schedule", at: STOPPED, reason: null }, banner: true }) });
    const schedule = visibleCopy(wakeLine(page(muse), "https://app.portico.chat", s));
    expect(schedule).toContain("muse's scheduled check stopped.");
    expect(schedule).toContain("It hasn't started again. Paste this link into Muse to fix it.");
    expect(schedule).toContain("the agent said every 30 minutes.");
    expect(copyProblems(schedule)).toEqual([]);
  });
});
