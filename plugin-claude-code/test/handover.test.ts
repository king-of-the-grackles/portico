import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HandOver, RESET_GRACE_MS, SETTLE_MS } from "../src/handover";
import { type HookState, recordHookEvent, type SessionFacts, sessionFacts } from "../src/session-state";
import { SocketError } from "../src/socket";
import { captureLog, tempDir } from "./helpers";

const T0 = Date.parse("2026-12-03T12:00:00Z");
const BASE = sessionFacts({ registry: null, hooks: null, line: null, transcript: null, now: 0 });
const facts = (state: SessionFacts["state"], until: number | null = null): SessionFacts => ({ ...BASE, state, until });
const frame = (id: string) => `<portico-message id="${id}" from="grok" own_person="true" signed="no">\nSubject: Port\n\nWhich port?\n</portico-message>`;
const tick = () => new Promise((done) => setTimeout(done, 0));

function setup(dir = tempDir()) {
  let now = T0;
  const posts: string[] = [];
  let refuse = 0;
  const handover = new HandOver({
    dir,
    post: async (text) => {
      if (refuse > 0) {
        refuse--;
        throw new SocketError("refused", "refused");
      }
      posts.push(text);
    },
    log: captureLog().log,
    now: () => now,
  });
  /** Moves the clock to `at` and tells the hand-over what a poll saw. */
  const poll = async (at: number, f: SessionFacts, hooks: HookState) => {
    now = at;
    handover.observe(f, hooks, "s-1");
    await tick();
  };
  const post = (at: number, id: string) => {
    now = at;
    handover.posted(id, frame(id));
  };
  return { dir, handover, posts, poll, post, refuseNext: () => refuse++ };
}

describe("hand-over of messages that arrived while the session couldn't work", () => {
  test("paused on the usage limit: handed over once, after the reset time and a minute, when the session is idle", async () => {
    const s = setup();
    await s.poll(T0, facts("available"), {});
    s.post(T0 + 1_000, "m1");
    // The message started a turn, which stopped on the usage limit.
    const until = T0 + 3_600_000;
    const limited: HookState = { prompt: T0 + 1_100, failure: { at: T0 + 2_000, error: "rate_limit" } };
    await s.poll(T0 + 5_000, facts("paused", until), limited);
    expect(JSON.parse(readFileSync(join(s.dir, "s-1.handover.json"), "utf8")).waiting.map((w: { id: string }) => w.id)).toEqual(["m1"]);
    // Past the reset time, but within the minute's grace: not yet.
    await s.poll(until + 1_000, facts("available"), limited);
    await s.poll(until + 1_000 + SETTLE_MS, facts("available"), limited);
    expect(s.posts).toEqual([]);
    await s.poll(until + RESET_GRACE_MS + SETTLE_MS, facts("available"), limited);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toStartWith("<portico-notice>\nHanded over again: this message arrived while this session was paused on its usage limit, so no turn worked on it.");
    expect(s.posts[0]).toEndWith(`</portico-notice>\n${frame("m1")}`);
    // Never twice.
    await s.poll(until + RESET_GRACE_MS + 2 * SETTLE_MS, facts("available"), limited);
    s.post(until + RESET_GRACE_MS + 2 * SETTLE_MS, "m1");
    await s.poll(until + RESET_GRACE_MS + 3 * SETTLE_MS, facts("paused"), limited);
    await s.poll(until + 2 * RESET_GRACE_MS, facts("available"), { ...limited, stop: until + 2 * RESET_GRACE_MS });
    await s.poll(until + 3 * RESET_GRACE_MS, facts("available"), { ...limited, stop: until + 2 * RESET_GRACE_MS });
    expect(s.posts).toHaveLength(1);
  });

  test("with no reset time, a turn that finished after the limit means the session can work again", async () => {
    const s = setup();
    await s.poll(T0, facts("paused"), { failure: { at: T0 - 1_000, error: "rate_limit" } });
    s.post(T0 + 100, "m1");
    await s.poll(T0 + 60_000, facts("paused"), { prompt: T0 + 200, failure: { at: T0 + 300, error: "rate_limit" } });
    // Its person typed later, and that turn finished.
    const worked: HookState = { prompt: T0 + 600_000, failure: { at: T0 + 300, error: "rate_limit" }, stop: T0 + 660_000 };
    await s.poll(T0 + 661_000, facts("available"), worked);
    await s.poll(T0 + 661_000 + SETTLE_MS, facts("available"), worked);
    expect(s.posts).toHaveLength(1);
  });

  test("a message a turn finished after is not handed over, even if the session is paused later", async () => {
    const s = setup();
    await s.poll(T0, facts("available"), {});
    s.post(T0 + 100, "m1");
    await s.poll(T0 + 5_000, facts("available"), { prompt: T0 + 200, stop: T0 + 4_000 });
    const limited: HookState = { prompt: T0 + 10_000, stop: T0 + 4_000, failure: { at: T0 + 11_000, error: "rate_limit" } };
    await s.poll(T0 + 15_000, facts("paused", T0 + 20_000), limited);
    await s.poll(T0 + 20_000 + RESET_GRACE_MS, facts("available"), limited);
    await s.poll(T0 + 20_000 + RESET_GRACE_MS + SETTLE_MS, facts("available"), limited);
    expect(s.posts).toEqual([]);
    expect(existsSync(join(s.dir, "s-1.handover.json"))).toBe(false);
  });

  test("blocked at a prompt: handed over once the session is idle, unless Claude Code ran a turn for it after the prompt", async () => {
    const blocked: HookState = { prompt: T0 - 60_000, permission: T0 };
    // No turn ran for it after the prompt was answered: handed over, saying why.
    const s = setup();
    await s.poll(T0 + 1_000, facts("blocked"), blocked);
    s.post(T0 + 2_000, "m1");
    const answered = { ...blocked, stop: T0 + 30_000 };
    await s.poll(T0 + 31_000, facts("available"), answered);
    await s.poll(T0 + 31_000 + SETTLE_MS, facts("available"), answered);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toContain("arrived while this session was blocked, waiting on its person at a prompt, and no turn ran for it after.");
    // Claude Code queued it and ran a turn for it once the prompt was answered: nothing to hand over.
    const q = setup();
    await q.poll(T0 + 1_000, facts("blocked"), blocked);
    q.post(T0 + 2_000, "m2");
    const ran = { ...blocked, prompt: T0 + 31_000, stop: T0 + 40_000 };
    await q.poll(T0 + 41_000, facts("available"), ran);
    await q.poll(T0 + 41_000 + SETTLE_MS, facts("available"), ran);
    expect(q.posts).toEqual([]);
  });

  test("a permission prompt that opened since the last poll counts: the hooks say so when the message arrives", async () => {
    const s = setup();
    await s.poll(T0, facts("working"), { prompt: T0 - 1_000 });
    // The prompt opens, the message arrives, and the turn ends, all between two polls.
    recordHookEvent(s.dir, { session: "s-1", kind: "prompt" }, T0 - 1_000);
    recordHookEvent(s.dir, { session: "s-1", kind: "permission" }, T0 + 1_000);
    s.post(T0 + 2_000, "m1");
    const ended: HookState = { prompt: T0 - 1_000, permission: T0 + 1_000, stop: T0 + 3_000 };
    await s.poll(T0 + 4_000, facts("available"), ended);
    await s.poll(T0 + 4_000 + SETTLE_MS, facts("available"), ended);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toContain("blocked, waiting on its person at a prompt");
  });

  test("a session resumed before its limit's reset time waits for it, though its hooks started empty", async () => {
    const dir = tempDir();
    const until = T0 + 3_600_000;
    const first = setup(dir);
    await first.poll(T0 + 1_000, facts("paused", until), { failure: { at: T0, error: "rate_limit" } });
    first.post(T0 + 2_000, "m1");
    // Claude Code quit and was resumed: the session's end took the hooks' file, and the session looks available.
    const resumed = setup(dir);
    await resumed.poll(T0 + 600_000, facts("available"), {});
    await resumed.poll(T0 + 600_000 + SETTLE_MS, facts("available"), {});
    expect(resumed.posts).toEqual([]);
    await resumed.poll(until + RESET_GRACE_MS + SETTLE_MS, facts("available"), {});
    expect(resumed.posts).toHaveLength(1);
  });

  test("a restarted plugin hands over what waited, and never an ID already handed over", async () => {
    const dir = tempDir();
    const limited: HookState = { failure: { at: T0, error: "rate_limit" } };
    const first = setup(dir);
    await first.poll(T0 + 1_000, facts("paused", T0 + 60_000), limited);
    first.post(T0 + 2_000, "m1");
    // The plugin restarts before the limit is over.
    const second = setup(dir);
    await second.poll(T0 + 60_000, facts("available"), limited);
    await second.poll(T0 + 60_000 + RESET_GRACE_MS, facts("available"), limited);
    await second.poll(T0 + 60_000 + RESET_GRACE_MS + SETTLE_MS, facts("available"), limited);
    expect(second.posts).toHaveLength(1);
    expect(second.posts[0]).toContain(frame("m1"));
    // And again: the ID was recorded as handed over before the post.
    const third = setup(dir);
    await third.poll(T0 + 60_000 + RESET_GRACE_MS, facts("available"), limited);
    await third.poll(T0 + 60_000 + RESET_GRACE_MS + SETTLE_MS, facts("available"), limited);
    third.post(T0 + 60_000 + RESET_GRACE_MS + SETTLE_MS, "m1");
    expect(third.posts).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "s-1.handover.json"), "utf8"))).toMatchObject({ waiting: [], handed: ["m1"] });
  });

  test("a post the socket didn't take waits for the next poll", async () => {
    const s = setup();
    await s.poll(T0, facts("blocked"), { permission: T0 - 1_000 });
    s.post(T0 + 100, "m1");
    s.refuseNext();
    await s.poll(T0 + 1_000, facts("available"), { permission: T0 - 1_000, stop: T0 + 500 });
    await s.poll(T0 + 1_000 + SETTLE_MS, facts("available"), { permission: T0 - 1_000, stop: T0 + 500 });
    expect(s.posts).toEqual([]);
    await s.poll(T0 + 2_000 + SETTLE_MS, facts("available"), { permission: T0 - 1_000, stop: T0 + 500 });
    expect(s.posts).toHaveLength(1);
  });
});
