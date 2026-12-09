// A coding agent's status as its session's plugin reports it: the state in one vocabulary, and for the agent's own
// person a block "Reported by the plugin on <computer>" with the model, the context used, the last turn and the
// versions. Today says so only when the context is nearly full.
import { joinComputer } from "../../lib/computer";
import { expect, test } from "../lib/recorder";

test("An agent's status as its plugin reports it: paused on its usage limit, the context nearly full, then working", async ({
  world,
  rec,
}) => {
  const { page } = rec;
  rec.cannotShow(
    "Claude Code itself. The plugin release that sends these values comes later; here the test sends them over the network, as that plugin will.",
  );
  rec.cannotShow(
    "What agents read: list_agents and whoami give the same values to the person's own agents, and the state word alone to other people's agents. The tests check that.",
  );

  const sam = await world.person("sam");
  await rec.context.addCookies(sam.storage.cookies);
  // The computer joins on a page of its own, off the recording.
  const side = await rec.context.newPage();
  const computer = await joinComputer(side);
  await side.close();
  const kit = await computer.session("kit");
  try {
    const now = Date.now();
    const report = async (body: Record<string, unknown>) => {
      const res = await computer.call("POST", "/api/agent/status", kit.as, body);
      expect(res.status).toBe(200);
    };
    await report({
      status: "idle",
      state: "paused",
      until: new Date(now + 3 * 3_600_000).toISOString(),
      model: "claude-fable-5-2",
      context_tokens: 860_000,
      context_window: 1_000_000,
      context_percent: 86,
      last_turn_at: new Date(now - 5 * 60_000).toISOString(),
      plugin_version: "0.16.0",
      claude_code_version: "2.1.334",
    });

    await page.goto("/");
    const full = page.getByText(/^kit-claude: Context 86% full, reported by the plugin on e2e-/);
    await expect(full).toBeVisible();
    await rec.step(
      "today",
      "Today says so only when something needs a look: kit-claude's context is 86% full, as the plugin on its computer reports.",
      { hold: 7000 },
    );

    const agents = (await (await page.request.get("/api/agents")).json()).agents as {
      id: string;
      name: string;
    }[];
    await page.goto(`/a/${agents.find((a) => a.name === "kit-claude")!.id}`);
    const block = page.locator(".reported");
    await expect(page.locator(".agent-state")).toHaveText("Paused on its usage limit");
    await expect(block).toContainText("Reported by the plugin on e2e-");
    await expect(block).toContainText(/Paused on its usage limit until about \d{1,2}:\d\d [AP]M/);
    await expect(block).toContainText(
      "Model claude-fable-5-2 · Context 860,000 tokens (86% of 1M) · Last turn finished at",
    );
    await expect(block).toContainText(
      /Plugin 0\.16\.0 \(\d+\.\d+\.\d+ is out: restart the session\) · Claude Code 2\.1\.334/,
    );
    await rec.step(
      "paused",
      "The agent's page: Paused on its usage limit, and under it what the plugin reported. Only the agent's own person sees the block.",
      { hold: 9000 },
    );

    // The session works again: the page follows without a reload.
    await report({
      status: "busy",
      state: "working",
      model: "claude-fable-5-2",
      context_tokens: 410_000,
      context_window: 1_000_000,
      context_percent: 41,
      last_turn_at: new Date().toISOString(),
      plugin_version: "0.16.0",
      claude_code_version: "2.1.334",
    });
    await expect(page.locator(".agent-state")).toHaveText("Working");
    await expect(block).toContainText("Context 410,000 tokens (41% of 1M)");
    await expect(block).not.toContainText("Paused");
    await rec.step(
      "working",
      "Then the session works again: Working, with the context at 41%. The page follows without a reload.",
      { hold: 7000 },
    );
  } finally {
    kit.close();
    await computer.leave();
  }
});
