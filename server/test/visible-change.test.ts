// The wait in front of production: the script that says whether a deploy is a visible change
// (scripts/deploy/visible.sh), the one gate every production deploy waits at (scripts/deploy/gate.sh), the Deploy
// workflow's wiring of that wait, and the captions of the recording made on dev (e2e/smoke/).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Step, CAPTION_LINE_CHARS, VIDEO, captions, problem, stepsMarkdown, videoFilter, wrap } from "../../e2e/smoke/lib/captions";

const root = join(import.meta.dir, "..", "..");
const script = join(root, "scripts", "deploy", "visible.sh");
const gateScript = join(root, "scripts", "deploy", "gate.sh");
const reviewed = { protection_rules: [{ type: "branch_policy" }, { type: "required_reviewers", reviewers: [{ type: "User" }] }] };
const unreviewed = [undefined, { protection_rules: [] }, { protection_rules: [{ type: "branch_policy" }] }, { protection_rules: [{ type: "required_reviewers", reviewers: [] }] }];

describe("scripts/deploy/visible.sh", () => {
  let repo: string;
  let commits: string[];
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-visible-"));
    git("init", "-q", "-b", "main");
    commits = ["live", "one", "two"].map((name) => {
      writeFileSync(join(repo, "file"), name);
      git("add", "file");
      git("commit", "-q", "-m", name);
      return git("rev-parse", "HEAD");
    });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  const pull = (number: number, labels: string[], body = "", merged = true) => ({ number, merged_at: merged ? "2026-11-24T00:00:00Z" : null, labels: labels.map((name) => ({ name })), body });

  /** Runs the script for live..two with GitHub's answers read from files. `pulls` is per commit: [one, two]. */
  function run(pulls: (unknown[] | null)[], opts: { live?: string } = {}) {
    const api = mkdtempSync(join(tmpdir(), "portico-visible-api-"));
    const out = join(api, "output");
    const summary = join(api, "summary");
    pulls.forEach((answer, i) => {
      if (answer !== null) writeFileSync(join(api, `commits_${commits[i + 1]}_pulls.json`), JSON.stringify(answer));
    });
    const done = Bun.spawnSync(["bash", script, commits[2]!, opts.live ?? commits[0]!], {
      cwd: repo,
      env: { PATH: process.env.PATH!, VISIBLE_API_DIR: api, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary },
    });
    const read = (file: string) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };
    const outputs = Object.fromEntries(read(out).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    const result = { code: done.exitCode, stderr: done.stderr.toString(), outputs, summary: read(summary) };
    rmSync(api, { recursive: true, force: true });
    return result;
  }

  test("without the label the deploy is not a visible change", () => {
    const r = run([[pull(21, ["bug"])], [pull(22, [])]]);
    expect(r.code).toBe(0);
    expect(r.outputs.visible).toBe("false");
    expect(r.outputs.visible_prs).toBe("");
    expect(r.summary).toContain("visible=false");
    expect(r.summary).not.toContain("smoke.sh");
  });

  test("a merged pull request with the label makes the deploy visible, and names the flows that exist", () => {
    const body = "What changed\n\n- Smoke flows: `join`, no-such-flow\n";
    const r = run([[pull(21, ["visible"], body)], [pull(22, [])]]);
    expect(r.code).toBe(0);
    expect(r.outputs.visible).toBe("true");
    expect(r.outputs.visible_prs).toBe("#21");
    expect(r.outputs.smoke_flows).toBe("join");
    expect(r.summary).toContain(`e2e/smoke.sh --commit ${commits[2]!.slice(0, 12)} join`);
    expect(r.summary).toContain("Named but not in `e2e/smoke/flows/`: no-such-flow");
  });

  test("a labelled pull request that was never merged doesn't count", () => {
    expect(run([[pull(21, ["visible"], "", false)], []]).outputs.visible).toBe("false");
  });

  test("what a pull request writes is never run: only plain flow names get through", () => {
    const body = "Smoke flows: $(touch pwned) `id`; join && ../../etc/passwd JOIN";
    const r = run([[pull(21, ["visible"], body)], []]);
    expect(r.code).toBe(0);
    expect(r.outputs.smoke_flows).toBe("join");
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
  });

  test("when it can't be worked out, the deploy counts as visible rather than guessing", () => {
    // GitHub gives no answer for a commit.
    expect(run([[pull(21, [])], null]).outputs.visible).toBe("true");
    // The live commit is unknown, unreadable, or not in the history.
    for (const live of ["missing", "unreadable", "0123456789abcdef0123456789abcdef01234567", "; rm -rf /"]) {
      const r = run([[], []], { live });
      expect(r.code).toBe(0);
      expect(r.outputs.visible).toBe("true");
    }
  });

  test("a deploy of the commit already live is not a visible change", () => {
    const r = run([], { live: commits[2] });
    expect(r.code).toBe(0);
    expect(r.outputs.visible).toBe("false");
  });
});

describe("scripts/deploy/gate.sh", () => {
  let repo: string;
  let commits: string[];
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-gate-"));
    git("init", "-q", "-b", "main");
    commits = ["live", "fix: a plain change (#51)", "feat: a <b>new</b> `screen` $(touch pwned) (#52)"].map((subject) => {
      writeFileSync(join(repo, "file"), subject);
      git("add", "file");
      git("commit", "-q", "-m", subject);
      return git("rev-parse", "HEAD");
    });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  type Plan = { migration?: string; visible?: string; live?: string; flows?: string };
  /** Runs the script for live..newest. `environments` is GitHub's answer per environment name; a missing name gets none. */
  function gate(environments: Record<string, unknown>, plan: Plan = {}) {
    const api = mkdtempSync(join(tmpdir(), "portico-gate-api-"));
    const out = join(api, "output");
    const summary = join(api, "summary");
    for (const [name, answer] of Object.entries(environments)) if (answer !== undefined) writeFileSync(join(api, `environments_${name}.json`), JSON.stringify(answer));
    const done = Bun.spawnSync(["bash", gateScript, commits[2]!, plan.live ?? commits[0]!], {
      cwd: repo,
      env: {
        PATH: process.env.PATH!,
        GATE_API_DIR: api,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: "o/r",
        MIGRATION: plan.migration ?? "false",
        PLAN_REASON: "the plan's reason",
        VISIBLE: plan.visible ?? "false",
        VISIBLE_REASON: "the visible reason",
        SMOKE_FLOWS: plan.flows ?? "",
      },
    });
    const read = (file: string) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };
    const result = { code: done.exitCode, stderr: done.stderr.toString(), output: read(out), summary: read(summary) };
    rmSync(api, { recursive: true, force: true });
    return result;
  }
  const today = { production: { protection_rules: [{ type: "branch_policy" }] }, "production-migration": reviewed };

  test("a plain change waits: the gate names a reviewed environment and says what goes out", () => {
    const r = gate(today);
    expect(r.code).toBe(0);
    expect(r.output).toBe("gate_environment=production-migration\n");
    expect(r.summary).toContain("### Production is waiting for one approval");
    expect(r.summary).toContain(`Commit to deploy: \`${commits[2]}\``);
    expect(r.summary).toContain(`Commit live now: \`${commits[0]}\``);
    expect(r.summary).toContain("What goes out: 2 commit(s)");
    expect(r.summary).toContain(`[\`${commits[1]!.slice(0, 7)}\`](https://github.com/o/r/commit/${commits[1]}) fix: a plain change (#51)`);
    expect(r.summary).toContain("**Visible to users: no.**");
    expect(r.summary).toContain("**Database migration: no.**");
    expect(r.summary).toContain("the image running now is deployed again automatically");
    expect(r.summary).not.toContain("snapshot of the production volume");
  });

  test("visible, migration, or both: still one environment and one approval, and the summary says which it is", () => {
    for (const [migration, visible] of [["false", "false"], ["false", "true"], ["true", "false"], ["true", "true"]] as const) {
      const r = gate(today, { migration, visible, flows: "join" });
      expect(r.code).toBe(0);
      // One line of output: one environment, whatever the deploy carries.
      expect(r.output).toBe("gate_environment=production-migration\n");
      expect(r.summary.match(/Production is waiting for one approval/g)).toHaveLength(1);
      expect(r.summary).toContain("One approval, in the environment `production-migration`, covers all of the above.");
      expect(r.summary).toContain(`**Visible to users: ${visible === "true" ? "yes" : "no"}.** Why: the visible reason.`);
      expect(r.summary).toContain(`**Database migration: ${migration === "true" ? "yes" : "no"}.** Why: the plan's reason.`);
      expect(r.summary.includes(`e2e/smoke.sh --commit ${commits[2]!.slice(0, 12)} join`)).toBe(visible === "true");
      expect(r.summary.includes("snapshot of the production volume is taken before the deploy")).toBe(migration === "true");
      expect(r.summary.includes("**not rolled back automatically**")).toBe(migration === "true");
    }
  });

  test("with no required reviewer anywhere, the deploy is refused and no environment is named", () => {
    for (const production of unreviewed) {
      for (const migration of unreviewed) {
        const r = gate({ production, "production-migration": migration }, { migration: "true", visible: "true" });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("not deploying to production");
        expect(r.output).toBe("");
        expect(r.summary).toContain("Production deploy refused");
        expect(r.summary).not.toContain("waiting for one approval");
      }
    }
    // A reviewer on an environment that holds no production token is not a gate.
    expect(gate({ "visible-change": reviewed, dev: reviewed }).code).toBe(1);
  });

  test("'production' is the gate once it has a reviewer; until then 'production-migration' is", () => {
    expect(gate({ production: reviewed, "production-migration": reviewed }).output).toBe("gate_environment=production\n");
    expect(gate({ production: reviewed }).output).toBe("gate_environment=production\n");
    expect(gate({ "production-migration": reviewed }).output).toBe("gate_environment=production-migration\n");
  });

  test("an unknown live commit can't be listed, and what a commit says is never run", () => {
    for (const live of ["missing", "unreadable", "0123456789abcdef0123456789abcdef01234567", "; rm -rf /"]) {
      const r = gate(today, { live, migration: "true", visible: "true" });
      expect(r.code).toBe(0);
      expect(r.summary).toContain("What goes out: can't be listed.");
    }
    const r = gate(today);
    expect(r.summary).toContain("feat: a bnew/b screen $(touch pwned) (#52)");
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
    expect(gate(today, { live: commits[2] }).summary).toContain("What goes out: nothing new.");
  });

  test("a missing or odd migration or visible answer is shown as yes, never as no", () => {
    const r = gate(today, { migration: "", visible: "maybe" });
    expect(r.summary).toContain("**Database migration: yes.**");
    expect(r.summary).toContain("**Visible to users: yes.**");
  });
});

describe("the Deploy workflow's one wait in front of production", () => {
  const workflow = readFileSync(join(root, ".github", "workflows", "deploy.yml"), "utf8");
  const job = (name: string) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    expect(start).toBeGreaterThan(-1);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(3).search(/\n  [a-z0-9-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 3);
  };
  const jobNames = [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/\n  ([a-z0-9-]+):\n/g)].map((m) => m[1]!);

  test("there is exactly one waiting job: production itself, the same for every kind of deploy", () => {
    expect(jobNames).toEqual(["deploy-dev", "e2e-dev", "plan-production", "deploy-production"]);
    // Every job's environment, in order. Only the last one is not dev, so only one approval can ever be asked.
    const environments = [...workflow.matchAll(/^    environment: (.*)$/gm)].map((m) => m[1]);
    expect(environments).toEqual(["dev", "dev", "${{ needs.plan-production.outputs.gate_environment }}"]);
    // The old second wait is gone, and the environment no longer depends on what the deploy carries.
    expect(workflow).not.toContain("visible-change");
    expect(workflow).not.toContain("watch-dev");
    const production = job("deploy-production");
    expect(production).toContain("needs: plan-production\n");
    for (const line of production.split("\n").filter((l) => /^    (environment|if):/.test(l))) expect(line).not.toMatch(/migration ==|visible ==/);
  });

  test("production runs only after a plan that succeeded and named an environment the gate script checks", () => {
    const production = job("deploy-production");
    const condition = production.slice(production.indexOf("    if: >-"), production.indexOf("    runs-on:"));
    expect(condition).toContain("needs.plan-production.result == 'success'");
    expect(condition).toContain(`contains(fromJSON('["production", "production-migration"]'), needs.plan-production.outputs.gate_environment)`);
    // Never always() or a bare !cancelled(): a failed suite, plan or gate check must stop it.
    expect(condition).not.toContain("always()");
    expect(condition).not.toContain("cancelled()");
    // The names the workflow accepts are the ones the script can answer with.
    expect(readFileSync(gateScript, "utf8")).toContain("GATE_ENVIRONMENTS=(production production-migration)");
  });

  test("the plan job runs the gate check after dev's suite, with what the approver needs, and holds no secret", () => {
    const plan = job("plan-production");
    expect(plan).toContain("needs: e2e-dev");
    expect(job("e2e-dev")).toContain("needs: deploy-dev");
    expect(plan).toContain('run: scripts/deploy/gate.sh "$DEPLOY_SHA" "$LIVE_COMMIT"');
    expect(plan).toContain("gate_environment: ${{ steps.gate.outputs.gate_environment }}");
    for (const name of ["MIGRATION", "PLAN_REASON", "VISIBLE", "VISIBLE_REASON", "SMOKE_FLOWS"]) expect(plan).toContain(`          ${name}: \${{ steps.`);
    expect(plan).not.toContain("secrets.");
    expect(plan).not.toContain("continue-on-error");
  });

  test("a manual run takes the same path: nothing in the later jobs looks at how the run was started", () => {
    for (const name of ["e2e-dev", "plan-production", "deploy-production"]) expect(job(name)).not.toContain("github.event_name");
  });

  test("what a migration changes is kept: the snapshot first, and no automatic rollback after it", () => {
    const production = job("deploy-production");
    expect(production).toContain("- name: Snapshot the volume before a migration\n        id: snapshot\n        if: env.MIGRATION == 'true'");
    expect(production).toContain("if: failure() && env.MIGRATION == 'false' && (steps.deploy.outcome == 'failure' || steps.smoke.outcome == 'failure')");
  });

  test("the scripts and the docs name the same environments and label", () => {
    expect(readFileSync(script, "utf8")).toContain("LABEL=visible");
    const contributing = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
    expect(contributing).toContain("Environment `production`");
    expect(contributing).toContain("Environment `production-migration`");
    expect(contributing).not.toContain("waits twice");
  });
});

describe("the recording's captions (e2e/smoke/lib/captions.ts)", () => {
  const step = (at: number, says: string, hold = 4.7, shot: string | null = "01-x.png"): Step => ({ at, says, hold, shot });

  test("a sentence wraps at spaces to the bar's width", () => {
    const lines = wrap("An agent called research-helper asks to join. The person opens its link and is asked to allow it.");
    expect(lines.length).toBe(3);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(CAPTION_LINE_CHARS);
    expect(lines.join(" ")).toBe("An agent called research-helper asks to join. The person opens its link and is asked to allow it.");
    expect(wrap("  ")).toEqual([]);
  });

  test("each caption starts when the step before has been held, never overlaps the next, and the last stays to the end", () => {
    const caps = captions([step(3, "One."), step(11, "Two.", 3.7), step(15, "Three.")], 25);
    expect(caps.map((c) => [c.from, c.to])).toEqual([
      [0, 7.7],
      [7.7, 14.7],
      [14.7, 25],
    ]);
    expect(caps[1]!.lines).toEqual(["2 of 3", "Two."]);
    for (let i = 1; i < caps.length; i++) expect(caps[i]!.from).toBeGreaterThanOrEqual(caps[i - 1]!.to);
  });

  test("a recording outside what is wanted is refused with the reason", () => {
    const five = Array.from({ length: 5 }, (_, i) => step(i * 8, `Step ${i}.`));
    expect(problem({ steps: five, total: 50 })).toBeNull();
    // Steps only the video shows don't count as screenshots.
    expect(problem({ steps: [...five, step(40, "Video only.", 4.7, null)], total: 50 })).toBeNull();
    expect(problem({ steps: [], total: 50 })).toContain("no steps");
    expect(problem({ steps: five.slice(0, 2), total: 50 })).toContain("2 screenshots");
    // Every screenshot is a file of its own, and five is what one message should hold.
    expect(problem({ steps: [...five, step(40, "A sixth.")], total: 50 })).toContain("6 screenshots: 3 to 5");
    expect(problem({ steps: five, total: 12 })).toContain("12 seconds");
    expect(problem({ steps: five, total: 140 })).toContain("140 seconds");
    expect(problem({ steps: [...five.slice(0, 4), step(40, "word ".repeat(60))], total: 50 })).toContain("does not fit");
  });

  test("the video filter doubles the phone, adds the bar, and reads caption text from files", () => {
    const filter = videoFilter(captions([step(1, "It's 5:00, isn't it?")], 30), "/tmp/out dir/captions-ab", "/usr/share/fonts/a:b.ttf");
    expect(filter).toStartWith(`scale=${VIDEO.width}:${VIDEO.height}:flags=lanczos,pad=${VIDEO.width}:${VIDEO.height + VIDEO.bar}:0:0`);
    expect(filter).toContain("textfile=/tmp/out dir/captions-ab/0.txt");
    expect(filter).toContain("fontfile=/usr/share/fonts/a\\:b.ttf");
    expect(filter).toContain("enable='between(t,0,30)'");
    expect(filter).not.toContain("5:00");
  });

  test("steps.md has one line per step and says what is not shown", () => {
    const md = stepsMarkdown({
      flow: "join",
      title: "A person signs in",
      target: "https://dev.portico.chat",
      commit: "a4dcb2a",
      recordedAt: "2026-11-24T17:50:32Z",
      total: 52.4,
      notShown: ["Typing into the sign-in screen."],
      steps: [step(3, "The sign-in page."), step(11, "A | in the text.", 4.7, null)],
    });
    expect(md).toContain("# A person signs in");
    expect(md).toContain("Recorded on https://dev.portico.chat at commit `a4dcb2a`");
    expect(md).toContain("| 1 | 0 | 01-x.png | The sign-in page. |");
    expect(md).toContain("| 2 | 8 | video only | A \\| in the text. |");
    expect(md).toContain("- Typing into the sign-in screen.");
  });
});
