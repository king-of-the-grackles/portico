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
const mainOnly = { custom_branch_policies: true, protected_branches: false };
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
  const plain = { protection_rules: [{ type: "branch_policy" }], deployment_branch_policy: mainOnly };
  const onlyMain = { branch_policies: [{ name: "main", type: "branch" }] };
  const today = { production: plain, "production-migration": reviewed, "production_deployment-branch-policies": onlyMain, "production-migration_deployment-branch-policies": onlyMain };

  test("a plain change waits: the gate names a reviewed environment and says what goes out", () => {
    const r = gate(today);
    expect(r.code).toBe(0);
    expect(r.output).toBe("gate_environment=production-migration\ndeploy_environment=production\n");
    expect(r.summary).toContain("### Production is waiting for one approval");
    // Point 5: the summary says the approved commit may no longer be dev's, and that this is not the approver's concern.
    expect(r.summary).toContain("may no longer be the one on dev");
    expect(r.summary).toContain("that is not part of this approval");
    expect(r.summary).toContain("this request goes away by itself");
    expect(r.summary).toContain("Nothing else is asked.");
    expect(r.summary).not.toContain("ask a second time");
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
      // The same two environments, whatever the deploy carries.
      expect(r.output).toBe("gate_environment=production-migration\ndeploy_environment=production\n");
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

  test("the gate is the first environment with a reviewer, and the deploy job's is the other one only when it will not ask", () => {
    expect(gate(today).output).toBe("gate_environment=production-migration\ndeploy_environment=production\n");
    expect(gate({ production: reviewed, "production-migration": plain, "production-migration_deployment-branch-policies": onlyMain }).output).toBe("gate_environment=production\ndeploy_environment=production-migration\n");
    // No environment that GitHub described as having no reviewer and as open to main alone: the deploy job sits in
    // the gate's own, and the person is asked a second time rather than the token being reached with nobody asked.
    const anyBranch = { protection_rules: [], deployment_branch_policy: null };
    const protectedOnly = { protection_rules: [], deployment_branch_policy: { custom_branch_policies: false, protected_branches: true } };
    const others: [unknown, unknown][] = [undefined, reviewed, { protection_rules: [{ type: "required_reviewers", reviewers: [] }], deployment_branch_policy: mainOnly }, { message: "Not Found" }, "nonsense", anyBranch, protectedOnly].map((other) => [other, onlyMain]);
    // Its own list of branches, but not main alone, or a list GitHub did not give.
    for (const branches of [undefined, { branch_policies: [] }, { branch_policies: [{ name: "main", type: "branch" }, { name: "agent/*", type: "branch" }] }, { branch_policies: [{ name: "*", type: "branch" }] }, { branch_policies: [{ name: "main", type: "tag" }] }, { message: "Not Found" }]) others.push([plain, branches]);
    for (const [other, branches] of others) {
      for (const [first, second] of [["production", "production-migration"], ["production-migration", "production"]] as const) {
        const r = gate({ [first]: reviewed, [second]: other, [`${second}_deployment-branch-policies`]: branches });
        const gateIs = other === reviewed ? "production" : first;
        expect(r.output).toBe(`gate_environment=${gateIs}\ndeploy_environment=${gateIs}\n`);
        expect(r.summary).toContain("**GitHub will ask a second time when the deploy starts**");
        expect(r.summary).not.toContain("Nothing else is asked.");
      }
    }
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
    expect(gate(today, { live: commits[2] }).summary).toContain("What goes out: nothing new.** This is the commit already live; approving deploys nothing");
    expect(r.summary).toContain("**Production never goes backwards:**");
  });

  test("a missing or odd migration or visible answer is shown as yes, never as no", () => {
    const r = gate(today, { migration: "", visible: "maybe" });
    expect(r.summary).toContain("**Database migration: yes.**");
    expect(r.summary).toContain("**Visible to users: yes.**");
  });
});

describe("scripts/deploy/still-ahead.sh and superseded.sh", () => {
  const DEV_JOB = "Dev and browser suite";
  const aheadScript = join(root, "scripts", "deploy", "still-ahead.sh");
  let repo: string;
  const at: Record<string, string> = {};
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  const commit = (subject: string) => {
    writeFileSync(join(repo, "file"), subject);
    git("add", "file");
    git("commit", "-q", "-m", subject);
    return git("rev-parse", "HEAD");
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-ahead-"));
    git("init", "-q", "-b", "main");
    at.older = commit("older");
    at.approved = commit("approved");
    at.newer = commit("newer");
    git("checkout", "-q", "-b", "side", at.older!);
    at.side = commit("side");
    git("checkout", "-q", "main");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  function ahead(live: string, opts: { target?: string; migration?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "portico-ahead-out-"));
    const summary = join(dir, "summary");
    const done = Bun.spawnSync(["bash", aheadScript, opts.target ?? at.approved!], {
      cwd: repo,
      env: { PATH: process.env.PATH!, AHEAD_LIVE_COMMIT: live, GITHUB_STEP_SUMMARY: summary, MIGRATION: opts.migration ?? "false" },
    });
    let written = "";
    try {
      written = readFileSync(summary, "utf8");
    } catch {}
    rmSync(dir, { recursive: true, force: true });
    return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), summary: written };
  }

  test("a commit ahead of the live one goes on, by its full or its short ID", () => {
    for (const live of [at.older!, at.older!.slice(0, 12)]) {
      const r = ahead(live);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("going on");
      expect(r.summary).toBe("");
    }
  });

  test("production never goes backwards: a live commit that is newer, or from another line, stops the job and says so", () => {
    for (const live of [at.newer!, at.side!]) {
      for (const migration of ["false", "true"]) {
        const r = ahead(live, { migration });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(`Not deploying ${at.approved} to production`);
        expect(r.summary).toContain("### Production deploy stopped: this commit is not ahead of what is live");
        expect(r.summary).toContain(`production now runs \`${live}\`, which is not behind this commit`);
        expect(r.summary).toContain("Nothing was deployed.");
      }
    }
  });

  test("the commit already live is not ahead of itself: nothing is deployed again", () => {
    for (const live of [at.approved!, at.approved!.slice(0, 7)]) {
      const r = ahead(live, { migration: "true" });
      expect(r.code).toBe(1);
      expect(r.summary).toContain("production already runs this commit.");
    }
  });

  test("a live commit that can't be read stops it too, unless the plan already took the careful path", () => {
    for (const live of ["", "unknown", "0123456789abcdef0123456789abcdef01234567", "$(touch pwned)", "--help", "main"]) {
      const stopped = ahead(live);
      expect(stopped.code).toBe(1);
      expect(stopped.summary).toContain("can't be read or is not in this repository");
      // What /healthz says is never shown back or run.
      expect(stopped.summary).not.toContain("pwned");
      const careful = ahead(live, { migration: "true" });
      expect(careful.code).toBe(0);
      expect(careful.stdout).toContain("with the snapshot first");
    }
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
    expect(ahead(at.older!, { target: "0123456789abcdef0123456789abcdef01234567" }).code).toBe(1);
  });

  // scripts/deploy/superseded.sh, on the same history: older < approved < newer on main, 'side' on another line.
  const passed = { jobs: [{ name: DEV_JOB, conclusion: "success" }, { name: "Wait for the approval", conclusion: null }] };
  function superseded(runs: unknown, jobs: Record<number, unknown> = {}, target = at.approved!) {
    const api = mkdtempSync(join(tmpdir(), "portico-superseded-"));
    if (runs !== undefined) writeFileSync(join(api, "runs.json"), JSON.stringify(runs));
    for (const [id, answer] of Object.entries(jobs)) writeFileSync(join(api, `jobs_${id}.json`), JSON.stringify(answer));
    const done = Bun.spawnSync(["bash", join(root, "scripts", "deploy", "superseded.sh"), target], {
      cwd: repo,
      env: { PATH: process.env.PATH!, SUPERSEDED_API_DIR: api, GITHUB_RUN_ID: "100", GITHUB_STEP_SUMMARY: join(api, "summary") },
    });
    let summary = "";
    try {
      summary = readFileSync(join(api, "summary"), "utf8");
    } catch {}
    rmSync(api, { recursive: true, force: true });
    return { code: done.exitCode, stderr: done.stderr.toString(), summary };
  }
  const run = (id: number, sha: string, more: Record<string, unknown> = {}) => ({ id, display_title: `Deploy ${sha}`, head_branch: "main", path: ".github/workflows/deploy.yml", event: "workflow_run", ...more });

  test("point 2: a run for a commit behind one that already passed the suite stops before dev", () => {
    const r = superseded({ workflow_runs: [run(100, at.approved!), run(7, at.newer!)] }, { 7: passed });
    expect(r.code).toBe(1);
    expect(r.summary).toContain("### This run stops here: a newer commit has already passed");
    expect(r.summary).toContain(`Run 7 already took the newer commit \`${at.newer}\` through dev and the browser suite`);
  });

  test("point 2: nothing else supersedes a run: older commits, other lines, itself, failed or unfinished newer ones, odd titles", () => {
    const failed = { jobs: [{ name: DEV_JOB, conclusion: "failure" }, { name: "Deploy to dev", conclusion: "success" }] };
    const others = [run(100, at.newer!), run(1, at.older!), run(2, at.side!), run(3, at.approved!), run(4, at.newer!), run(5, at.newer!)];
    const odd = [{ id: 6, display_title: "Deploy $(touch pwned)" }, { id: 8, display_title: `Deploy ${at.newer!.slice(0, 12)}` }, { id: 9, display_title: at.newer }, { id: 10 }, run(11, "0123456789abcdef0123456789abcdef01234567")];
    const r = superseded({ workflow_runs: [...others, ...odd] }, { 1: passed, 2: passed, 3: passed, 4: failed, 5: { jobs: [{ name: DEV_JOB, conclusion: null }] }, 6: passed, 8: passed, 9: passed, 10: passed, 11: passed, 100: passed });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(superseded({ workflow_runs: [] }).code).toBe(0);
    // Only main's copy of the workflow is believed: a run started on another branch writes its own title and job names.
    const spoofed = [run(21, at.newer!, { head_branch: "agent/x", event: "workflow_dispatch" }), run(22, at.newer!, { path: ".github/workflows/other.yml" }), run(23, at.newer!, { event: "pull_request" }), run(24, at.newer!, { head_branch: null })];
    expect(superseded({ workflow_runs: spoofed }, { 21: passed, 22: passed, 23: passed, 24: passed }).code).toBe(0);
    expect(superseded({ workflow_runs: [run(25, at.newer!, { event: "workflow_dispatch", path: ".github/workflows/deploy.yml@refs/heads/main" })] }, { 25: passed }).code).toBe(1);
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
  });

  test("when GitHub doesn't answer, the run stops rather than guess that it is the newest", () => {
    for (const runs of [undefined, { message: "Not Found" }, "nonsense"]) expect(superseded(runs).summary).toContain("This run stops here: GitHub did not answer");
    const r = superseded({ workflow_runs: [run(7, at.newer!)] });
    expect(r.code).toBe(1);
    expect(r.summary).toContain("GitHub did not list the jobs of run 7");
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
  /** A job's steps, each from its "- " to the next one's, without the comment lines. */
  const steps = (name: string) => {
    const text = job(name).split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    return text.slice(text.indexOf("\n    steps:\n")).split(/\n      - /).slice(1);
  };
  const ENVIRONMENTS = `fromJSON('["production", "production-migration"]')`;

  test("there is exactly one job that waits for a person, the same for every kind of deploy, and it holds nothing", () => {
    expect(jobNames).toEqual(["dev", "plan-production", "approve-production", "deploy-production"]);
    const environments = [...workflow.matchAll(/^    environment: (.*)$/gm)].map((m) => m[1]);
    expect(environments).toEqual(["dev", "${{ needs.plan-production.outputs.gate_environment }}", "${{ needs.plan-production.outputs.deploy_environment }}"]);
    // The old second wait is gone, and the environment no longer depends on what the deploy carries.
    expect(workflow).not.toContain("visible-change");
    expect(workflow).not.toContain("watch-dev");
    for (const name of ["approve-production", "deploy-production"]) {
      for (const line of job(name).split("\n").filter((l) => /^    (environment|if):/.test(l))) expect(line).not.toMatch(/migration ==|visible ==/);
    }
    // The waiting job is one step that writes down which try of the run was approved: no secret, no checkout, no deploy.
    const approve = job("approve-production");
    expect(approve).toContain("    needs: plan-production\n");
    expect(steps("approve-production")).toEqual(['name: Approved\n        id: approved\n        run: echo "attempt=$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"\n']);
    expect(approve).not.toContain("secrets.");
    const condition = approve.slice(approve.indexOf("    if: >-"), approve.indexOf("    runs-on:"));
    expect(condition).toContain("needs.plan-production.result == 'success'");
    // Run alone again, it would take the approval from a newer commit: only in the try in which the dev job ran.
    expect(condition).toContain("needs.plan-production.outputs.attempt == format('{0}', github.run_attempt)");
    expect(condition).not.toContain("||");
    expect(condition).toContain(`contains(${ENVIRONMENTS}, needs.plan-production.outputs.gate_environment)`);
    expect(condition).not.toContain("always()");
    expect(condition).not.toContain("cancelled()");
  });

  test("point 2: one open approval, for the newest commit that passed; a newer run's takes the older one's place", () => {
    // The approval job has a group of its own, and a newer job in it cancels the one that waits.
    expect(job("approve-production")).toContain("    concurrency:\n      group: production-approval\n      cancel-in-progress: true\n");
    // It is the only place anything is ever cancelled, and the only job in that group.
    expect(workflow.match(/^\s*cancel-in-progress: true$/gm)).toHaveLength(1);
    expect(workflow.match(/^\s*group: production-approval$/gm)).toHaveLength(1);
    // The dev deploy and the suite are one job in one group, so the suite's result is for the commit it deployed.
    const dev = job("dev");
    const order = ["- name: Deploy\n", "- name: Run the suite", "- name: Dev ran this commit to the end of the suite"].map((step) => dev.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(dev).toContain("    concurrency:\n      group: deploy\n      cancel-in-progress: false\n");
    // Newest by commit, not by arrival: a run asks whether a newer commit has already passed before dev is touched,
    // and again as the last step before its approval is asked.
    const list = steps("dev");
    expect(list[0]).toContain("fetch-depth: 0");
    expect(list[1]).toBe('name: No newer commit has already passed\n        env:\n          GH_TOKEN: ${{ github.token }}\n        run: scripts/deploy/superseded.sh "$DEPLOY_SHA"\n');
    expect(steps("plan-production").at(-1)).toBe('name: Still no newer commit has passed\n        id: newest\n        env:\n          GH_TOKEN: ${{ github.token }}\n        run: |\n          scripts/deploy/superseded.sh "$DEPLOY_SHA"\n          echo "attempt=$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"\n');
    expect(job("plan-production")).toContain("      attempt: ${{ steps.newest.outputs.attempt }}\n");
    // The title the script reads the commit from is the commit the run deploys.
    expect(workflow).toContain("\nrun-name: Deploy ${{ github.event.workflow_run.head_sha || github.sha }}\n");
    expect(workflow).toContain("  DEPLOY_SHA: ${{ github.event.workflow_run.head_sha || github.sha }}\n");
    expect(readFileSync(join(root, "scripts", "deploy", "superseded.sh"), "utf8")).toContain('TITLE_PREFIX="Deploy "\nDEV_JOB="Dev and browser suite"\n');
    // No group for the whole run: a run waiting for its approval holds nothing that dev needs.
    expect(workflow.slice(0, workflow.indexOf("\njobs:\n"))).not.toMatch(/^concurrency:/m);
    expect(workflow.match(/^\s*group: /gm)).toHaveLength(3);
  });

  test("point 3: a production deploy that has started is never cancelled, and two never overlap", () => {
    const production = job("deploy-production");
    expect(production).toContain("    concurrency:\n      group: production-deploy\n      cancel-in-progress: false\n");
    expect(workflow.match(/^\s*group: production-deploy$/gm)).toHaveLength(1);
    // Not in the group where waiting jobs are cancelled, and no step of it can be skipped past a failure by a cancel.
    expect(production).not.toContain("production-approval");
    // Every step that can reach production is in this one job: the token is asked for nowhere else outside dev's job.
    for (const step of [...steps("approve-production")]) expect(step).not.toContain("FLY_API_TOKEN");
    for (const step of steps("dev")) expect(step).not.toMatch(/PRODUCTION_APP|fly\.hosted\.toml/);
  });

  test("point 4: the deploy job reads the live commit again before any step that holds the token", () => {
    const list = steps("deploy-production");
    const ahead = list.findIndex((step) => step.includes('run: scripts/deploy/still-ahead.sh "$DEPLOY_SHA" "$PRODUCTION_URL"'));
    expect(ahead).toBe(1);
    expect(list[0]).toContain("uses: actions/checkout@v7");
    expect(list[0]).toContain("fetch-depth: 0");
    // No condition on it, and nothing lets a failure of it pass.
    expect(list[ahead]).not.toMatch(/\n\s+if:|continue-on-error/);
    const withToken = list.map((step, i) => (step.includes("secrets.") ? i : -1)).filter((i) => i >= 0);
    expect(withToken.length).toBeGreaterThan(3);
    expect(Math.min(...withToken)).toBeGreaterThan(ahead);
    // Every step after it runs only when it passed, except the summary and the rollback, which then has nothing to do.
    for (const step of list.slice(ahead + 1)) {
      const condition = step.match(/\n\s+if: (.*)/)?.[1] ?? "";
      if (condition.includes("always()")) expect(step.split("\n")[0]).toBe("name: Summary");
      else if (condition.includes("failure()")) expect(condition).toContain("steps.deploy.outcome == 'failure' || steps.smoke.outcome == 'failure'");
    }
    expect(job("deploy-production")).toContain("AHEAD_OUTCOME: ${{ steps.ahead.outcome }}");
  });

  test("point 5: no job that can reach production's token runs before the approval, in the same try of the run", () => {
    const production = job("deploy-production");
    expect(production).toContain("    needs: [plan-production, approve-production]\n");
    const condition = production.slice(production.indexOf("    if: >-"), production.indexOf("    runs-on:"));
    expect(condition).toContain("needs.plan-production.result == 'success'");
    expect(condition).toContain("needs.approve-production.result == 'success'");
    // Running this job alone again keeps the approval job's old result: the try it was given in must be this one.
    expect(condition).toContain("needs.approve-production.outputs.attempt == format('{0}', github.run_attempt)");
    expect(job("approve-production")).toContain("      attempt: ${{ steps.approved.outputs.attempt }}\n");
    expect(condition).toContain(`contains(${ENVIRONMENTS}, needs.plan-production.outputs.deploy_environment)`);
    // Never always() or a bare !cancelled(): a failed suite, plan or gate check, or an approval that was cancelled,
    // rejected or skipped, must stop it.
    expect(condition).not.toContain("always()");
    expect(condition).not.toContain("cancelled()");
    expect(condition).not.toContain("||");
    // The names the workflow accepts are the ones the script can answer with.
    expect(readFileSync(gateScript, "utf8")).toContain("GATE_ENVIRONMENTS=(production production-migration)");
    // Production's app and config are named in that one job's steps and nowhere else.
    for (const name of ["dev", "plan-production", "approve-production"]) for (const step of steps(name)) expect(step).not.toMatch(/-a "\$PRODUCTION_APP"|fly\.hosted\.toml/);
  });

  test("the plan is a job of its own after dev's suite, on a computer that ran nothing else, and holds no secret", () => {
    const plan = job("plan-production");
    expect(plan).toContain("    needs: dev\n");
    expect(plan).toContain('run: scripts/deploy/gate.sh "$DEPLOY_SHA" "$LIVE_COMMIT"');
    expect(plan).toContain("gate_environment: ${{ steps.gate.outputs.gate_environment }}");
    expect(plan).toContain("deploy_environment: ${{ steps.gate.outputs.deploy_environment }}");
    for (const name of ["MIGRATION", "PLAN_REASON", "VISIBLE", "VISIBLE_REASON", "SMOKE_FLOWS"]) expect(plan).toContain(`          ${name}: \${{ steps.`);
    // What it says decides where the approval is asked: nothing is installed or run in it but main's own scripts,
    // and it has no environment, no group that could leave it waiting, and no way past a failed step.
    expect(steps("plan-production").map((step) => step.split("\n")[0])).toEqual(["uses: actions/checkout@v7", "name: Compare with the commit live now", "name: Look for a visible change", "name: Check the gate and say what is waiting", "name: Still no newer commit has passed"]);
    for (const word of ["secrets.", "continue-on-error", "bun ", "npm ", "always()"]) expect(plan).not.toContain(word);
    expect(plan).not.toMatch(/\n\s+(if|environment|concurrency):/);
    // And the job that runs the suite and what it installs writes nothing the later jobs read.
    expect(job("dev")).not.toMatch(/\n    outputs:/);
    expect(workflow).not.toContain("needs.dev.outputs");
  });

  test("a manual run takes the same path: nothing after the first condition looks at how the run was started", () => {
    expect(workflow.match(/github\.event_name/g)).toHaveLength(2);
    for (const name of ["plan-production", "approve-production", "deploy-production"]) expect(job(name)).not.toContain("github.event_name");
    for (const step of steps("dev")) expect(step).not.toContain("github.event_name");
  });

  test("what a migration changes is kept: the snapshot first, and no automatic rollback after it", () => {
    const production = job("deploy-production");
    expect(production).toContain("- name: Snapshot the volume before a migration\n        id: snapshot\n        if: env.MIGRATION == 'true'");
    expect(production).toContain("if: failure() && env.MIGRATION == 'false' && (steps.deploy.outcome == 'failure' || steps.smoke.outcome == 'failure')");
    const order = ["- name: Snapshot the volume before a migration", "- name: Build the image", "- name: Deploy\n"].map((step) => production.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the scripts and the docs name the same environments, label and address", () => {
    expect(readFileSync(script, "utf8")).toContain("LABEL=visible");
    const contributing = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
    expect(contributing).toContain("Environment `production`");
    expect(contributing).toContain("Environment `production-migration`");
    expect(contributing).not.toContain("waits twice");
    // Point 6: the one address that shows the open approval, whatever run it is in.
    expect(contributing).toContain("/actions/workflows/deploy.yml?query=is%3Awaiting");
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
