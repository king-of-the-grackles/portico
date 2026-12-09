import { describe, expect, test } from "bun:test";
import { addAppAgent, addOwner, callAs, makePortico, MINUTE } from "../../server/test/helpers";
import { frameNotice as connectionNotice, stopNotice } from "../src/delivery";
import { type FramedOrigin, frameMessage, frameNotice, frameUpdate } from "../src/framing";
import { joinedNotice } from "../src/plugin";

// The whole text of each frame the plugin hands to the model, pinned in __snapshots__/snapshot-frames.test.ts.snap.
// A changed snapshot is a change every connected agent sees: update it with `bun test -u` only on purpose.

const base = {
  id: "m1",
  from: "pm",
  subject: "Deploy window moved",
  text: "Thursday 10:00.",
  replyTo: null,
};
const own: FramedOrigin = {
  owner: "Chris",
  ownPerson: true,
  portico: "the Portico “Home”",
  signature: { state: "unsigned" },
};
const dana: FramedOrigin = {
  owner: "Dana Lee",
  ownPerson: false,
  portico: "the Portico “Launch”",
  signature: { state: "verified", holder: "computer", computer: "omarchy" },
};
const launch = { owner: "Chris", ownPerson: true, portico: "the Portico “Launch”" };

/** One message per variant. Claude Code asks for the short frame; apps, connectors and /mcp get the long one. */
const MESSAGES: [string, Parameters<typeof frameMessage>[0]][] = [
  [
    "own person, signed with a computer's key",
    { ...base, origin: { ...own, signature: dana.signature } },
  ],
  [
    "another person, signed with the agent's key",
    {
      ...base,
      from: "dana/muse",
      origin: { ...dana, signature: { state: "verified", holder: "agent", computer: null } },
    },
  ],
  ["own person, not signed", { ...base, origin: own }],
  ["signature check failed", { ...base, origin: { ...own, signature: { state: "failed" } } }],
  [
    "done false, from another person",
    { ...base, from: "dana/muse", replyTo: "m0", final: false, origin: dana },
  ],
  ["no reply needed", { ...base, noReplyNeeded: true }],
  ["no origin", base],
  [
    "done false, no signature word",
    {
      id: "m2",
      from: "dana/muse",
      subject: "Halfway",
      text: "Still going.\n\nMore soon.",
      replyTo: "m1",
      final: false,
      noReplyNeeded: false,
      origin: { ...launch, ownPerson: false, owner: "Dana" },
    },
  ],
  [
    "a final reply with a file",
    {
      id: "m3",
      from: "pm",
      subject: "Report",
      text: "Attached.",
      replyTo: "m1",
      final: true,
      files: [{ id: "f1", name: "report.pdf", type: "application/pdf", size: 2048 }],
      origin: launch,
    },
  ],
];

describe("<portico-message>", () => {
  for (const [variant, message] of MESSAGES) {
    test(variant, () => {
      expect(frameMessage(message)).toMatchSnapshot("long");
      expect(frameMessage({ ...message, short: true })).toMatchSnapshot("short");
    });
  }
});

test("<portico-update>, per status", () => {
  const update = {
    messageId: "m1",
    to: "dana/muse",
    subject: "Deploy window moved",
    decision: null,
    held: true,
  };
  const updates: [string, Parameters<typeof frameUpdate>[0]][] = [
    ["delivered", { ...update, status: "delivered", decision: "approved" }],
    ["declined by the recipient's owner", { ...update, status: "declined", decision: "declined" }],
    [
      "declined on the way out",
      { ...update, status: "declined", decision: "declined", outbound: true },
    ],
    ["expired, never held", { ...update, status: "expired", held: false }],
    ["expired after approval", { ...update, status: "expired", decision: "approved" }],
    ["expired before approval", { ...update, status: "expired" }],
    ["withdrawn", { ...update, status: "withdrawn" }],
  ];
  for (const [variant, u] of updates) expect(frameUpdate(u)).toMatchSnapshot(variant);
});

test("<portico-notice>: Portico's own, and the plugin's own about the connection", () => {
  expect(frameNotice("“Dana” (dana) came into the Portico “Launch”.")).toMatchSnapshot("portico");
  expect(connectionNotice(joinedNotice("api-claude"))).toMatchSnapshot("joined");
  const stops: [string, Parameters<typeof stopNotice>[0]][] = [
    ["replaced", { reason: "replaced" }],
    [
      "key required",
      { reason: "rejected", status: 401, code: "key_required", message: "key required" },
    ],
    [
      "token refused",
      { reason: "rejected", status: 401, code: "unauthorized", message: "unauthorized" },
    ],
    ["no stream", { reason: "rejected", status: 404, code: "not_found", message: "not found" }],
    ["other", { reason: "rejected", status: 503, code: null, message: "Service Unavailable" }],
  ];
  for (const [variant, stop] of stops)
    expect(connectionNotice(stopNotice(stop))).toMatchSnapshot(variant);
});

test("<portico-answer>, per status, as Portico hands it over", async () => {
  // A real Portico, so the words inside the frame are the ones Portico writes. Its clock and IDs are fixed.
  const p = makePortico();
  const chris = await addOwner(p, "Chris");
  const muse = addAppAgent(p, chris, "muse");
  const answered = p.questions.ask(muse.agent, {
    question: "Ship today?",
    detail: "The tests are green.",
    options: ["Yes", "No"],
  });
  const skipped = p.questions.ask(muse.agent, { question: "Skip this one?" });
  const lapsing = p.questions.ask(muse.agent, { question: "Anyone there?", expiresInMinutes: 30 });
  p.clock.advance(5 * MINUTE);
  p.questions.answer(chris.id, answered.id, { option: 1 }, "web");
  p.questions.skip(chris.id, skipped.id);
  p.clock.advance(25 * MINUTE);
  p.sweepMinute();
  const withdrawn = p.questions.ask(muse.agent, { question: "Still here?" });
  p.questions.withdrawFor([muse.agent.id]);
  const inbox = (await (
    await callAs(p, { token: muse.token }, "GET", "/api/agent/inbox")
  ).json()) as { notices: { framed_message: string; question: { id: string } }[] };
  const frames = new Map(
    inbox.notices.map((notice) => [notice.question.id, notice.framed_message]),
  );
  for (const [status, question] of [
    ["answered", answered],
    ["skipped", skipped],
    ["expired", lapsing],
    ["withdrawn", withdrawn],
  ] as const) {
    expect(frames.get(question.id)).toMatchSnapshot(status);
  }
});
