// The wait in front of production: the script that says whether a deploy is a visible change
// (scripts/deploy/visible.sh), the gate that asks a person only for a migration (scripts/deploy/gate.sh), the deploy
// job's own look at that approval (approved-by-person.sh), the Deploy workflow's wiring of both, and the captions of
// the recording made on dev (e2e/smoke/).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Step,
  CAPTION_LINE_CHARS,
  VIDEO,
  captions,
  problem,
  stepsMarkdown,
  videoFilter,
  wrap,
} from "../../e2e/smoke/lib/captions";
import { smokeLines } from "../../scripts/check-rules";

const root = join(import.meta.dir, "..", "..");
const script = join(root, "scripts", "deploy", "visible.sh");
const gateScript = join(root, "scripts", "deploy", "gate.sh");
const approvedScript = join(root, "scripts", "deploy", "approved-by-person.sh");
const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const mainOnly = { custom_branch_policies: true, protected_branches: false };
const reviewed = {
  protection_rules: [
    { type: "branch_policy" },
    { type: "required_reviewers", reviewers: [{ type: "User" }] },
  ],
};
const unreviewed = [
  undefined,
  { protection_rules: [] },
  { protection_rules: [{ type: "branch_policy" }] },
  { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
];

describe("scripts/deploy/visible.sh", () => {
  let repo: string;
  let commits: string[];
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo },
    );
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

  const pull = (number: number, labels: string[], body = "", merged = true) => ({
    number,
    merged_at: merged ? "2026-11-24T00:00:00Z" : null,
    labels: labels.map((name) => ({ name })),
    body,
  });

  /** Runs the script for live..two with GitHub's answers read from files. `pulls` is per commit: [one, two]. */
  function run(pulls: (unknown[] | null)[], opts: { live?: string } = {}) {
    const api = mkdtempSync(join(tmpdir(), "portico-visible-api-"));
    const out = join(api, "output");
    const summary = join(api, "summary");
    pulls.forEach((answer, i) => {
      if (answer !== null)
        writeFileSync(join(api, `commits_${commits[i + 1]}_pulls.json`), JSON.stringify(answer));
    });
    const done = Bun.spawnSync(["bash", script, commits[2]!, opts.live ?? commits[0]!], {
      cwd: repo,
      env: {
        PATH: process.env.PATH!,
        VISIBLE_API_DIR: api,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    const read = (file: string) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };
    const outputs = Object.fromEntries(
      read(out)
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    const result = {
      code: done.exitCode,
      stderr: done.stderr.toString(),
      outputs,
      summary: read(summary),
    };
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
    // A flow that could not be named leaves the list incomplete: the gate then asks a person.
    expect(r.outputs.smoke_flows_complete).toBe("false");
    const line = pull(21, ["visible"], "Smoke flows: join");
    expect(run([[line], []]).outputs.smoke_flows_complete).toBe("true");
    // Another visible pull request names no flow: on another commit, or on the same one.
    const none = pull(20, ["visible"], "none");
    expect(run([[line], [none]]).outputs.smoke_flows_complete).toBe("false");
    expect(run([[line, none], []]).outputs.smoke_flows_complete).toBe("false");
    expect(run([[line], null]).outputs.smoke_flows_complete).toBe("false");
    expect(r.summary).toContain(`e2e/smoke.sh --commit ${commits[2]!.slice(0, 12)} join`);
    expect(r.summary).toContain("Named but not in `e2e/smoke/flows/`: no-such-flow");
  });

  test('a "Smoke flows:" line inside an HTML comment is not read, the same in visible.sh and in the check "Visible change"', () => {
    const template = readFileSync(join(root, ".github", "pull_request_template.md"), "utf8");
    expect(template).toMatch(/<!--[^>]*\nSmoke flows: join\n[\s\S]*-->/);
    const real = "Smoke flows: names";
    for (const [body, flows] of [
      [template, ""], // the template's example alone names nothing
      [real, "names"],
      [`${template}\n${real}\n`, "names"], // together, only the real line
      ["<!-- Smoke flows: join", ""], // a comment left open
      ["<!--\nSmoke flows: join", ""],
      ["<!-- picked -->Smoke flows: names", ""], // the line starts inside the comment
      ["<!--\nnote\n-->\nSmoke flows: join, names\r\n", "join names"], // after a closed one
      ["🎉é <!-- a --><!-- b\n-->Smoke flows: join\nSmoke flows: wake-ups", "wake-ups"],
    ] as const) {
      const fromScript = run([[pull(21, ["visible"], body)], []]).outputs.smoke_flows;
      const fromCheck = [...new Set(smokeLines(body).flatMap((l) => l.names))].sort().join(" ");
      expect({ body, fromScript: fromScript?.split(" ").sort().join(" "), fromCheck }).toEqual({
        body,
        fromScript: flows,
        fromCheck: flows,
      });
    }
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
    for (const live of [
      "missing",
      "unreadable",
      "0123456789abcdef0123456789abcdef01234567",
      "; rm -rf /",
    ]) {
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
    const run = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo },
    );
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-gate-"));
    git("init", "-q", "-b", "main");
    commits = [
      "live",
      "fix: a plain change (#51)",
      "feat: a <b>new</b> `screen` $(touch pwned) (#52)",
    ].map((subject) => {
      writeFileSync(join(repo, "file"), subject);
      git("add", "file");
      git("commit", "-q", "-m", subject);
      return git("rev-parse", "HEAD");
    });
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  type Plan = {
    migration?: string;
    visible?: string;
    live?: string;
    flows?: string;
    artifacts?: unknown;
    complete?: string;
  };
  /** Runs the script for live..newest. `environments` is GitHub's answer per environment name; a missing name gets none. */
  function gate(environments: Record<string, unknown>, plan: Plan = {}) {
    const api = mkdtempSync(join(tmpdir(), "portico-gate-api-"));
    const out = join(api, "output");
    const summary = join(api, "summary");
    for (const [name, answer] of Object.entries(environments))
      if (answer !== undefined)
        writeFileSync(join(api, `environments_${name}.json`), JSON.stringify(answer));
    if (plan.artifacts !== undefined)
      writeFileSync(join(api, "actions_runs_77_artifacts.json"), JSON.stringify(plan.artifacts));
    const done = Bun.spawnSync(["bash", gateScript, commits[2]!, plan.live ?? commits[0]!], {
      cwd: repo,
      env: {
        PATH: process.env.PATH!,
        GATE_API_DIR: api,
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_RUN_ID: "77",
        MIGRATION: plan.migration ?? "false",
        PLAN_REASON: "the plan's reason",
        VISIBLE: plan.visible ?? "false",
        VISIBLE_REASON: "the visible reason",
        SMOKE_FLOWS: plan.flows ?? "",
        SMOKE_FLOWS_COMPLETE: plan.complete ?? "true",
      },
    });
    const read = (file: string) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    };
    const result = {
      code: done.exitCode,
      stderr: done.stderr.toString(),
      output: read(out),
      summary: read(summary),
    };
    rmSync(api, { recursive: true, force: true });
    return result;
  }
  const plain = {
    protection_rules: [{ type: "branch_policy" }],
    deployment_branch_policy: mainOnly,
  };
  const onlyMain = { branch_policies: [{ name: "main", type: "branch" }] };
  const today = {
    production: plain,
    "production-migration": reviewed,
    "production_deployment-branch-policies": onlyMain,
    "production-migration_deployment-branch-policies": onlyMain,
  };

  const out = (gateIs: string, deployIs: string, approval: string, reason = "") =>
    `gate_environment=${gateIs}\ndeploy_environment=${deployIs}\napproval=${approval}\napproval_reason=${reason}\n`;
  const WAITS = out("production-migration", "production", "person", "migration");
  const recorded = { artifacts: [{ id: 9, name: "smoke-recording.join.share", expired: false }] };

  test("no migration: the deploy goes out with nobody asked, through the environment that only main can reach", () => {
    const r = gate(today);
    expect(r.code).toBe(0);
    expect(r.output).toBe(out("production", "production", "none"));
    expect(r.summary).toStartWith(
      "### Production: going out without approval (no migration)\nThe browser suite passed",
    );
    expect(r.summary).toContain("Nobody is asked.");
    expect(r.summary).not.toMatch(/Review deployments|waiting for one approval|Why it waits/);
    expect(r.summary).toContain(`Commit to deploy: \`${commits[2]}\``);
    expect(r.summary).toContain(`Commit live now: \`${commits[0]}\``);
    expect(r.summary).toContain("What goes out: 2 commit(s)");
    expect(r.summary).toContain(
      `[\`${commits[1]!.slice(0, 7)}\`](https://github.com/o/r/commit/${commits[1]}) fix: a plain change (#51)`,
    );
    expect(r.summary).toContain("**Visible to users: no.** Why: the visible reason.");
    expect(r.summary).toContain("**Database migration: no.** Why: the plan's reason.");
    expect(r.summary).toContain("the image running now is deployed again automatically");
    expect(r.summary).not.toContain("snapshot of the production volume");
    expect(r.summary).toContain("takes production's token from the environment `production`");
  });

  test("a migration, or a plan that can't be read, waits for one approval in the environment with the reviewer", () => {
    for (const migration of ["true", "", "maybe", "False", "false "]) {
      for (const visible of ["false", "true"]) {
        const r = gate(today, { migration, visible, flows: "join", ...{ artifacts: recorded } });
        expect(r.code).toBe(0);
        expect(r.output).toBe(WAITS);
        expect(r.summary).toStartWith(
          migration === "true"
            ? "### Production: waiting for one approval (migration)\n**Why it waits:** the database may change: the plan's reason.\n"
            : `### Production: waiting for one approval (migration)\n**Why it waits:** the plan could not be read (migration='${migration}'), so the deploy counts as a migration.\n`,
        );
        expect(r.summary).toContain("tick `production-migration`, **Approve and deploy**");
        expect(r.summary).toContain("may no longer be the one on dev");
        expect(r.summary).toContain("this request goes away by itself");
        expect(r.summary).toContain(
          "One approval, in the environment `production-migration`, covers all of the above. Nothing else is asked.",
        );
        expect(r.summary).toContain("**Database migration: yes.** Why: the plan's reason.");
        expect(r.summary).toContain("snapshot of the production volume is taken before the deploy");
        expect(r.summary).toContain("**not rolled back automatically**");
        expect(r.summary).not.toMatch(/without approval|Nobody is asked/);
      }
    }
  });

  test("a visible change goes out unasked only with its recording; with no flow named or no recording it waits, reason first", () => {
    const r = gate(today, { visible: "true", flows: "join share", ...{ artifacts: recorded } });
    expect(r.output).toBe(out("production", "production", "none"));
    expect(r.summary).toStartWith("### Production: going out without approval (no migration)\n");
    expect(r.summary).toContain(
      "Recorded on dev before this, flows: join share. [The recording](https://github.com/o/r/actions/runs/77/artifacts/9)",
    );
    expect(r.summary).not.toContain("smoke.sh");
    // A migration that users will see waits all the same, and its summary links what dev recorded.
    const both = gate(today, {
      migration: "true",
      visible: "true",
      flows: "join share",
      artifacts: recorded,
    });
    expect(both.output).toBe(WAITS);
    expect(both.summary).toContain(
      "[The recording](https://github.com/o/r/actions/runs/77/artifacts/9)",
    );
    const WAITS_UNSEEN = out(
      "production-migration",
      "production",
      "person",
      "visible change with no recording",
    );
    // The flows could not be named: GitHub gave no answer, the live commit is unknown, or no pull request names one.
    for (const visible of ["true", "", "maybe"]) {
      const none = gate(today, { visible, ...{ artifacts: recorded } });
      expect(none.code).toBe(0);
      expect(none.output).toBe(WAITS_UNSEEN);
      expect(none.summary).toStartWith(
        "### Production: waiting for one approval (visible change with no recording)\n**Why it waits:** users will see a change and the flows to record could not be named (the visible reason), so nothing was recorded on dev.\n",
      );
      expect(none.summary).toContain("**Database migration: no.**");
      expect(none.summary).toContain(`e2e/smoke.sh --commit ${commits[2]!.slice(0, 12)} <flow>`);
    }
    // Flows were named, but this run holds no recording of them.
    for (const artifacts of [
      undefined,
      { artifacts: [] },
      { artifacts: [{ id: 9, name: "smoke-recording.join", expired: true }] },
      // A recording of other flows than the ones the plan names: the pull request's line changed in between.
      recorded,
      { artifacts: [{ id: 9, name: "smoke-recording.names", expired: false }] },
      { artifacts: [{ id: 9, name: "e2e-test-results", expired: false }] },
      { artifacts: [{ id: "9; rm -rf /", name: "smoke-recording.join" }] },
      { message: "Not Found" },
    ]) {
      const unseen = gate(today, { visible: "true", flows: "join", artifacts });
      expect(unseen.output).toBe(WAITS_UNSEEN);
      expect(unseen.summary).toContain(
        "**Why it waits:** users will see a change and this run has no artifact 'smoke-recording.join'",
      );
      expect(unseen.summary).toContain(`e2e/smoke.sh --commit ${commits[2]!.slice(0, 12)} join`);
    }
    // The name is the one the job 'dev' uploads under.
    const deployYml = text(join(root, ".github", "workflows", "deploy.yml"));
    expect(deployYml).toContain("          name: ${{ steps.flows.outputs.recording }}\n");
    expect(deployYml).toContain(
      'echo "recording=smoke-recording.${flows// /.}" >>"$GITHUB_OUTPUT"\n',
    );
    expect(deployYml).toContain(
      "SMOKE_FLOWS_COMPLETE: ${{ steps.visible.outputs.smoke_flows_complete }}\n",
    );
    // Flows were named and recorded, but not for every visible change going out.
    for (const complete of ["false", "", "maybe"]) {
      const part = gate(today, {
        visible: "true",
        flows: "join share",
        artifacts: recorded,
        complete,
      });
      expect(part.output).toBe(WAITS_UNSEEN);
      expect(part.summary).toContain(
        "**Why it waits:** users will see a change and only some of its flows could be named (join share;",
      );
    }
  });

  test("with no required reviewer anywhere, the deploy is refused and no environment is named", () => {
    for (const production of unreviewed) {
      for (const migration of unreviewed) {
        const r = gate(
          { production, "production-migration": migration },
          { migration: "true", visible: "true" },
        );
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("not deploying to production");
        expect(r.output).toBe("");
        expect(r.summary).toContain("Production deploy refused");
        expect(r.summary).not.toContain("waiting for one approval");
      }
    }
    // A reviewer on an environment that holds no production token is not a gate, and with no environment GitHub
    // describes, a plain deploy does not go out either.
    for (const migration of ["false", "true"]) {
      const r = gate({ "visible-change": reviewed, dev: reviewed }, { migration });
      expect([r.code, r.output]).toEqual([1, ""]);
    }
    // A migration with only the unreviewed environment is refused: nobody would be asked.
    const r = gate({ ...today, "production-migration": undefined }, { migration: "true" });
    expect([r.code, r.output]).toEqual([1, ""]);
    expect(r.stderr).toContain("This deploy needs one approval (migration).");
  });

  test("whichever way round the two environments are set, and with none that asks nobody, a plain deploy waits too", () => {
    const swapped = {
      production: reviewed,
      "production-migration": plain,
      "production-migration_deployment-branch-policies": onlyMain,
    };
    expect(gate(swapped).output).toBe(out("production-migration", "production-migration", "none"));
    expect(gate(swapped, { migration: "true" }).output).toBe(
      out("production", "production-migration", "person", "migration"),
    );
    // No environment that GitHub described as having no reviewer and as open to main alone: the deploy job sits in
    const anyBranch = { protection_rules: [], deployment_branch_policy: null };
    const protectedOnly = {
      protection_rules: [],
      deployment_branch_policy: { custom_branch_policies: false, protected_branches: true },
    };
    const others: [unknown, unknown][] = [
      undefined,
      reviewed,
      {
        protection_rules: [{ type: "required_reviewers", reviewers: [] }],
        deployment_branch_policy: mainOnly,
      },
      { message: "Not Found" },
      "nonsense",
      anyBranch,
      protectedOnly,
    ].map((other) => [other, onlyMain]);
    for (const branches of [
      undefined,
      { branch_policies: [] },
      {
        branch_policies: [
          { name: "main", type: "branch" },
          { name: "agent/*", type: "branch" },
        ],
      },
      { branch_policies: [{ name: "*", type: "branch" }] },
      { branch_policies: [{ name: "main", type: "tag" }] },
      { message: "Not Found" },
    ])
      others.push([plain, branches]);
    for (const [other, branches] of others) {
      for (const [first, second] of [
        ["production", "production-migration"],
        ["production-migration", "production"],
      ] as const) {
        const environments = {
          [first]: reviewed,
          [second]: other,
          [`${second}_deployment-branch-policies`]: branches,
        };
        const gateIs = other === reviewed ? "production" : first;
        expect(gate(environments, { migration: "true" }).output).toBe(
          out(gateIs, gateIs, "person", "migration"),
        );
        const r = gate(environments);
        expect(r.output).toBe(out(gateIs, gateIs, "person", "no environment without a reviewer"));
        expect(r.summary).toStartWith(
          "### Production: waiting for one approval (no environment without a reviewer)\n**Why it waits:** neither of the environments",
        );
        expect(r.summary).toContain("**GitHub will ask a second time when the deploy starts**");
        expect(r.summary).not.toContain("Nothing else is asked.");
      }
    }
  });

  test("an unknown live commit can't be listed, and what a commit says is never run", () => {
    for (const live of [
      "missing",
      "unreadable",
      "0123456789abcdef0123456789abcdef01234567",
      "; rm -rf /",
    ]) {
      const r = gate(today, { live, migration: "true", visible: "true" });
      expect(r.code).toBe(0);
      expect(r.summary).toContain("What goes out: can't be listed.");
    }
    const r = gate(today);
    expect(r.summary).toContain("feat: a bnew/b screen $(touch pwned) (#52)");
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
    expect(gate(today, { live: commits[2] }).summary).toContain(
      "What goes out: nothing new.** This is the commit already live; nothing is deployed",
    );
    expect(r.summary).toContain("**Production never goes backwards:**");
  });

  test("a missing or odd migration or visible answer is shown as yes, never as no", () => {
    const r = gate(today, { migration: "", visible: "maybe" });
    expect(r.summary).toContain("**Database migration: yes.**");
    expect(r.summary).toContain("**Visible to users: yes.**");
  });
});

describe("scripts/deploy/approved-by-person.sh", () => {
  type Answers = Record<string, unknown>;
  const GATE = "production-migration";
  const by = (login: string, type = "User") => ({
    state: "approved",
    user: { login, type },
    environments: [{ name: GATE }],
  });
  const asked = (id: number, run_attempt = 2, conclusion = "success") => ({
    id,
    name: "Wait for the approval",
    run_attempt,
    conclusion,
  });
  /** GitHub's answers for run 7, try 2: the approval job ran in this try, in the gate's environment, and a person approved. */
  const ok: Answers = {
    [`environments_${GATE}`]: reviewed,
    actions_runs_7_attempts_2: { run_started_at: "2026-12-10T16:25:37Z" },
    actions_runs_7_attempts_2_jobs: {
      jobs: [
        // A job GitHub carried over from the first try: listed in this one, started before it.
        {
          id: 50,
          name: "Dev and browser suite",
          conclusion: "success",
          started_at: "2026-12-10T16:19:17Z",
        },
        {
          id: 55,
          name: "Wait for the approval",
          conclusion: "success",
          started_at: "2026-12-10T16:30:58Z",
        },
      ],
    },
    "check-runs_55": { id: 55, deployment: { id: 900, environment: GATE } },
    // The approval jobs of every try: the first try asked nobody.
    actions_runs_7_jobs: { total_count: 2, jobs: [asked(45, 1, "skipped"), asked(55)] },
    deployments_900_statuses: [{ state: "success" }, { state: "queued" }, { state: "waiting" }],
    actions_runs_7_approvals: [by("sam")],
  };
  function approved(
    answers: Answers,
    plan: { migration?: string; approval?: string; gate?: string } = {},
  ) {
    const api = mkdtempSync(join(tmpdir(), "portico-approved-api-"));
    for (const [name, answer] of Object.entries(answers))
      if (answer !== undefined) writeFileSync(join(api, `${name}.json`), JSON.stringify(answer));
    const done = Bun.spawnSync(["bash", approvedScript, plan.gate ?? GATE], {
      env: {
        PATH: process.env.PATH!,
        APPROVAL_API_DIR: api,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_RUN_ID: "7",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_STEP_SUMMARY: join(api, "summary"),
        MIGRATION: plan.migration ?? "true",
        APPROVAL: plan.approval ?? "person",
      },
    });
    const result = {
      code: done.exitCode,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
      summary: text(join(api, "summary")),
    };
    rmSync(api, { recursive: true, force: true });
    return result;
  }
  const job = (change: Answers) => ({
    ...ok,
    actions_runs_7_attempts_2_jobs: {
      jobs: [
        {
          id: 55,
          name: "Wait for the approval",
          conclusion: "success",
          started_at: "2026-12-10T16:30:58Z",
          ...change,
        },
      ],
    },
  });
  const review = (change: Answers) => ({
    ...ok,
    actions_runs_7_approvals: [{ ...(ok.actions_runs_7_approvals as Answers[])[0], ...change }],
  });

  test("an approval by a person, for the gate's environment, in this try of the run, lets the deploy go on", () => {
    const r = approved(ok);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Approved by sam in the environment 'production-migration'");
    expect(r.summary).toBe("");
    // Also when the plan asked a person for another reason than a migration.
    expect(approved(ok, { migration: "false" }).code).toBe(0);
  });

  test("only 'no migration' with nobody asked skips the check; anything else without approval=person stops", () => {
    expect(approved({}, { migration: "false", approval: "none" }).code).toBe(0);
    for (const migration of ["true", "", "maybe"])
      for (const approval of ["none", "", "maybe"]) {
        const r = approved(ok, { migration, approval });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("needs approval=person");
        expect(r.summary).toContain("Nothing was deployed.");
      }
    expect(approved({}, { migration: "false", approval: "person" }).code).toBe(1);
    expect(approved(ok, { migration: "false", approval: "" }).code).toBe(1);
    expect(approved(ok, { gate: "" }).code).toBe(1);
  });

  test("an approval of an earlier try of the run does not count", () => {
    // The history still holds the first try's approval, but in this try the approval job was carried over, did not
    // succeed, or is not there.
    for (const change of [
      { started_at: "2026-12-10T16:20:00Z" },
      { started_at: null },
      { conclusion: "skipped" },
      { conclusion: "failure" },
      { conclusion: "cancelled" },
      { name: "Deploy to production" },
    ]) {
      const r = approved(job(change));
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("an approval of an earlier try does not count");
    }
    expect(approved({ ...ok, actions_runs_7_attempts_2: { run_started_at: null } }).code).toBe(1);
  });

  test("a new approval job with an old review: a try stops when an earlier try asked in the gate's environment", () => {
    const again = (
      reviews: unknown[],
      first: unknown = [{ state: "success" }, { state: "waiting" }],
    ) => ({
      ...ok,
      actions_runs_7_jobs: { total_count: 2, jobs: [asked(45, 1), asked(55)] },
      "check-runs_45": { id: 45, deployment: { id: 800, environment: GATE } },
      deployments_800_statuses: first,
      actions_runs_7_approvals: reviews,
    });
    const stops = (answers: Answers) => {
      const r = approved(answers);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        "an earlier try of this run already asked in 'production-migration'",
      );
      expect(r.summary).toContain("Nothing was deployed.");
    };
    // A person approved try 1 (job 45). Try 2 got through by a bot, by nobody or by a person: none is taken.
    stops(again([by("sam"), by("some-app[bot]", "Bot")]));
    stops(again([by("sam")]));
    stops(again([by("sam"), by("kim")]));
    // The first try was approved and then withdrawn while it still waited, or GitHub does not say what it did.
    stops(again([by("sam")], [{ state: "error" }, { state: "waiting" }]));
    stops({ ...again([by("sam")]), "check-runs_45": {} });
    // In the first try it asked in another environment (the plan said 'no migration' then): that is not this gate.
    const other = { id: 45, deployment: { id: 800, environment: "production" } };
    expect(approved({ ...again([by("sam")]), "check-runs_45": other }).code).toBe(0);
    // Both environments have a reviewer, so this try's deploy job waits in the gate's too: one approval for each.
    const deploy = {
      ...ok,
      actions_runs_7_jobs: { total_count: 2, jobs: [asked(55), asked(60)] },
      "check-runs_60": { id: 60, deployment: { id: 950, environment: GATE } },
      deployments_950_statuses: [{ state: "in_progress" }, { state: "waiting" }],
    };
    expect(approved(deploy).stderr).toContain("got through 'production-migration' 2 time(s)");
    expect(approved({ ...deploy, actions_runs_7_approvals: [by("sam"), by("sam")] }).code).toBe(0);
    // More approvals than times through, or a list of jobs that is cut short, stops too.
    expect(approved({ ...ok, actions_runs_7_approvals: [by("sam"), by("kim")] }).code).toBe(1);
    expect(
      approved({ ...ok, actions_runs_7_jobs: { total_count: 120, jobs: [asked(55)] } }).code,
    ).toBe(1);
  });

  test("an approval of another environment does not count", () => {
    // The approval job of this try ran somewhere else: in the environment that asks nobody, or in none.
    for (const deployment of [
      { environment: "production" },
      { environment: "visible-change" },
      null,
    ]) {
      const r = approved({ ...ok, "check-runs_55": { deployment } });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("not in 'production-migration'");
    }
    for (const environments of [
      [{ name: "production" }],
      [{ name: "visible-change" }, { name: "dev" }],
      [],
    ]) {
      const r = approved(review({ environments }));
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        "no approval by a person for the environment 'production-migration'",
      );
    }
    // The gate's environment has lost its reviewer since the plan: it asked nobody.
    for (const environment of unreviewed)
      expect(approved({ ...ok, [`environments_${GATE}`]: environment }).code).toBe(1);
  });

  test("a bot, an app or the run's own token is not a person, and a rejection is not an approval", () => {
    for (const change of [
      { user: { login: "github-actions[bot]", type: "Bot" } },
      { user: { login: "some-app", type: "Bot" } },
      { user: { login: "some-app[bot]", type: "User" } },
      { user: { login: "an-org", type: "Organization" } },
      { user: null },
      { state: "rejected" },
      { state: "pending" },
    ])
      expect(approved(review(change)).code).toBe(1);
  });

  test("whatever GitHub does not answer stops the deploy", () => {
    for (const name of Object.keys(ok)) {
      for (const answer of [undefined, { message: "Not Found" }, "nonsense"]) {
        const r = approved({ ...ok, [name]: answer });
        expect(r.code).toBe(1);
        expect(r.stderr).toStartWith("Not deploying to production: ");
        expect(r.summary).toContain("### Production deploy stopped: no approval by a person");
      }
    }
  });
});

describe("scripts/deploy/still-ahead.sh and newest-passed.sh", () => {
  const aheadScript = join(root, "scripts", "deploy", "still-ahead.sh");
  let repo: string;
  const at: Record<string, string> = {};
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo },
    );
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
    const env = {
      PATH: process.env.PATH!,
      AHEAD_LIVE_COMMIT: live,
      GITHUB_STEP_SUMMARY: summary,
      MIGRATION: opts.migration ?? "false",
    };
    const done = Bun.spawnSync(["bash", aheadScript, opts.target ?? at.approved!], {
      cwd: repo,
      env,
    });
    const written = text(summary);
    rmSync(dir, { recursive: true, force: true });
    return {
      code: done.exitCode,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
      summary: written,
    };
  }

  test("point 4: production never goes backwards: only a commit ahead of the live one goes on", () => {
    for (const live of [at.older!, at.older!.slice(0, 12)])
      expect(ahead(live)).toMatchObject({ code: 0, summary: "" });
    for (const live of [at.newer!, at.side!]) {
      const r = ahead(live, { migration: "true" });
      expect(r.code).toBe(1);
      expect(r.summary).toContain(
        "### Production deploy stopped: this commit is not ahead of what is live",
      );
      expect(r.summary).toContain(
        `production now runs \`${live}\`, which is not behind this commit`,
      );
      expect(r.summary).toContain("Nothing was deployed.");
    }
    expect(ahead(at.approved!.slice(0, 7), { migration: "true" }).summary).toContain(
      "production already runs this commit.",
    );
  });

  test("point 4: a live commit that can't be read stops it too, unless the plan already took the careful path", () => {
    for (const live of [
      "",
      "unknown",
      "0123456789abcdef0123456789abcdef01234567",
      "$(touch pwned)",
      "--help",
      "main",
    ]) {
      const stopped = ahead(live);
      expect(stopped.code).toBe(1);
      expect(stopped.summary).toContain("can't be read or is not in this repository");
      expect(stopped.summary).not.toContain("pwned");
      expect(ahead(live, { migration: "true" }).stdout).toContain("with the snapshot first");
    }
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
    expect(ahead(at.older!, { target: "0123456789abcdef0123456789abcdef01234567" }).code).toBe(1);
  });

  // scripts/deploy/newest-passed.sh on the same history. A is 'approved', B is 'newer' (B holds A), 'older' is behind
  // both. `github` is a folder that stands in for GitHub: the record, the runs in flight, their jobs.
  let github: string;
  const calls = () => text(join(github, "calls")).trim().split("\n").filter(Boolean);
  const put = (key: string, answer: unknown) =>
    writeFileSync(
      join(github, `${key}.json`),
      typeof answer === "string" ? answer : JSON.stringify(answer),
    );
  const recordIs = (sha: string) => put("record", { object: { sha } });
  /** Runs one action for a commit. A record that GitHub accepts is written back, as GitHub would. */
  function newest(action: string, sha: string, runId = "100") {
    const before = calls().length;
    const done = Bun.spawnSync(
      ["bash", join(root, "scripts", "deploy", "newest-passed.sh"), action, sha],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH!,
          NEWEST_API_DIR: github,
          GITHUB_RUN_ID: runId,
          GITHUB_STEP_SUMMARY: join(github, "summary"),
          // A record read again waits no time here; the waits themselves are the script's own business.
          NEWEST_READ_WAIT: "0",
        },
      },
    );
    const made = calls().slice(before);
    if (done.exitCode === 0 && action === "record" && made.length > 0) recordIs(sha);
    return {
      ok: done.exitCode === 0,
      stdout: done.stdout.toString(),
      stderr: done.stderr.toString(),
      made,
    };
  }
  /** How many times the record was read since the folder was made. */
  const reads = () =>
    text(join(github, "gets"))
      .split("\n")
      .filter((key) => key === "record").length;
  /** The n-th read of the record (counted since the folder was made) answers `sha`, as a read GitHub answers late. */
  const nthReadIs = (n: number, sha: string) => put(`record.${n}`, { object: { sha } });
  const run = (id: number, sha: string, more: Record<string, unknown> = {}) => ({
    id,
    display_title: `Deploy ${sha}`,
    head_branch: "main",
    path: ".github/workflows/deploy.yml",
    event: "workflow_run",
    ...more,
  });
  const flying = (status: string, runs: unknown[], page = 1) =>
    put(`runs_${status}_${page}`, { workflow_runs: runs });
  const jobs = (id: number, approval?: string | null, recorded = "success") =>
    put(`jobs_${id}`, {
      jobs: [
        { name: "Newest commit that passed", conclusion: recorded },
        ...(approval === undefined
          ? []
          : [{ name: "Wait for the approval", conclusion: approval }]),
      ],
    });
  const cancelled = (id: number) => `POST actions/runs/${id}/cancel`;
  const fresh = () => {
    if (github) rmSync(github, { recursive: true, force: true });
    github = mkdtempSync(join(tmpdir(), "portico-newest-"));
  };
  afterAll(() => rmSync(github, { recursive: true, force: true }));

  test("ordering 1, A then B: B takes the record, A's waiting run is cancelled, and only B may ask or deploy", () => {
    fresh();
    expect(newest("record", at.approved!).made).toEqual([
      `POST git/refs {"ref":"refs/heads/deploy/passed","sha":"${at.approved}"}`,
    ]);
    expect(newest("is", at.approved!).ok).toBe(true);
    flying("waiting", [run(7, at.approved!)]);
    jobs(7, null);
    expect(newest("record", at.newer!).made).toEqual([
      `PATCH git/refs/heads/deploy/passed {"sha":"${at.newer}","force":false}`,
    ]);
    expect(newest("sweep", at.newer!).made).toEqual([cancelled(7)]);
    expect(newest("is", at.newer!).ok).toBe(true);
    // Approved in that same moment, A still deploys nothing: its deploy job asks the record first.
    expect(newest("is", at.approved!)).toMatchObject({
      ok: false,
      stderr: expect.stringContaining(`A newer commit, \`${at.newer}\`, has already passed`),
    });
  });

  test("ordering 2, B then A (A's CI was slow), and A run again later: A stops at every place the record is asked", () => {
    fresh();
    recordIs(at.newer!);
    for (const action of ["record", "sweep", "is"]) {
      const r = newest(action, at.approved!);
      expect(r).toMatchObject({ ok: false, made: [] });
      expect(r.stderr).toContain("has already passed the browser suite on dev");
    }
    expect(newest("record", at.newer!)).toMatchObject({ ok: true, made: [] });
    expect(newest("is", at.newer!).ok).toBe(true);
  });

  test("ordering 3, A held up at each job boundary while B passes: A never gets the record back or keeps its approval", () => {
    // Between the suite and the record: B recorded first, A's record is refused without asking GitHub to write.
    fresh();
    recordIs(at.newer!);
    expect(newest("record", at.approved!)).toMatchObject({ ok: false, made: [] });
    // Both record in the same moment: the update is sent without force, and when GitHub refuses it A stops.
    fresh();
    recordIs(at.older!);
    writeFileSync(join(github, "record.code"), "422");
    const refused = newest("record", at.approved!);
    expect(refused.made).toEqual([
      `PATCH git/refs/heads/deploy/passed {"sha":"${at.approved}","force":false}`,
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.stderr).toContain(
      "GitHub did not record this commit as the newest that passed (422)",
    );
    // Between the record and the approval job: A's run is in flight with no approval job yet. B cancels the run.
    fresh();
    recordIs(at.newer!);
    flying("in_progress", [run(7, at.approved!), run(100, at.newer!)]);
    jobs(7);
    expect(newest("sweep", at.newer!).made).toEqual([cancelled(7)]);
    // Between the approval and the deploy: an approved run is never cancelled; its deploy job stops by itself.
    fresh();
    recordIs(at.newer!);
    flying("queued", [run(7, at.approved!)]);
    jobs(7, "success");
    expect(newest("sweep", at.newer!)).toMatchObject({ ok: true, made: [] });
    expect(newest("is", at.approved!).ok).toBe(false);
    // A that has not recorded (its record job waits, failed or was skipped) is left alone: it stops at its record.
    for (const recorded of [null, "failure", "skipped"]) {
      jobs(7, undefined, recorded as string);
      expect(newest("sweep", at.newer!)).toMatchObject({ ok: true, made: [] });
    }
    expect(newest("record", at.approved!)).toMatchObject({ ok: false, made: [] });
  });

  test("dev only gets the head of main: an older commit stops before dev whatever the record says, and so does a doubt", () => {
    fresh();
    // B is the head and has not recorded yet (no record, or an older one): A stops all the same, B goes on.
    for (const record of [undefined, at.older!, at.approved!, at.newer!]) {
      put("main", { object: { sha: at.newer } });
      if (record) recordIs(record);
      expect(newest("head", at.approved!)).toMatchObject({
        ok: false,
        made: [],
        stderr: expect.stringContaining(`main is now at \`${at.newer}\``),
      });
      expect(newest("head", at.newer!)).toMatchObject({ ok: true, made: [] });
    }
    for (const answer of [
      undefined,
      "nonsense",
      { object: {} },
      { object: { sha: "$(touch pwned)" } },
      { object: { sha: at.newer!.slice(0, 12) } },
    ]) {
      if (answer) put("main", answer);
      else rmSync(join(github, "main.json"));
      expect(newest("head", at.newer!)).toMatchObject({
        ok: false,
        stderr: expect.stringContaining("GitHub did not say which commit main is at"),
      });
    }
  });

  test("two runs of one commit: the sweep cancels neither (it could land on a deploy); the approval job's group settles them", () => {
    fresh();
    recordIs(at.newer!);
    flying("waiting", [run(7, at.newer!), run(300, at.newer!)]);
    jobs(7, null);
    jobs(300, null);
    expect(newest("sweep", at.newer!, "200")).toMatchObject({ ok: true, made: [] });
    expect(readFileSync(join(root, ".github", "workflows", "deploy.yml"), "utf8")).toContain(
      "    concurrency:\n      group: production-approval\n      cancel-in-progress: true\n",
    );
  });

  test("ordering 4, B fails the suite after A waits: B never records, so A's approval stays and A may deploy", () => {
    fresh();
    recordIs(at.approved!);
    // B's record job needs the dev job and has no condition of its own ("point 2"), so a failed suite writes nothing.
    flying("waiting", [run(7, at.approved!)]);
    jobs(7, null);
    expect(newest("is", at.approved!).ok).toBe(true);
    for (const action of ["sweep", "is"])
      expect(newest(action, at.newer!)).toMatchObject({ ok: false, made: [] });
    expect(calls()).toEqual([]);
  });

  test("any number of runs: the record is one place, and the sweep reads every page of what is in flight", () => {
    fresh();
    recordIs(at.newer!);
    expect(newest("is", at.approved!).ok).toBe(false);
    flying(
      "waiting",
      Array.from({ length: 100 }, (_, i) => run(1000 + i, at.side!)),
    );
    flying("waiting", [run(7, at.approved!), run(8, at.older!)], 2);
    jobs(7, null);
    jobs(8, null);
    expect(newest("sweep", at.newer!).made).toEqual([cancelled(7), cancelled(8)]);
  });

  test("the sweep cancels only older commits' runs of main's own workflow, and stops when GitHub leaves a doubt", () => {
    fresh();
    recordIs(at.approved!);
    const others = [
      run(100, at.older!),
      run(1, at.newer!),
      run(2, at.side!),
      run(300, at.approved!),
      run(4, at.older!, { head_branch: "agent/x" }),
      run(5, at.older!, { path: ".github/workflows/deploy.yml@refs/heads/x" }),
    ];
    const odd = [
      {
        id: 6,
        display_title: "Deploy $(touch pwned)",
        head_branch: "main",
        path: ".github/workflows/deploy.yml",
      },
      { ...run(8, at.older!), display_title: at.older },
      run(9, "0123456789abcdef0123456789abcdef01234567"),
    ];
    flying("in_progress", [...others, ...odd]);
    expect(newest("sweep", at.approved!)).toMatchObject({ ok: true, made: [] });
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
    // An older run whose jobs GitHub does not list, or that it will not cancel, stops this run before its approval.
    flying("in_progress", [run(7, at.older!)]);
    expect(newest("sweep", at.approved!).stderr).toContain("GitHub did not list the jobs of run 7");
    jobs(7, null);
    writeFileSync(join(github, "cancel_7.code"), "500");
    expect(newest("sweep", at.approved!).stderr).toContain("GitHub did not cancel run 7");
    writeFileSync(join(github, "cancel_7.code"), "409");
    expect(newest("sweep", at.approved!).ok).toBe(true);
    put("runs_waiting_1", "nonsense");
    expect(newest("sweep", at.approved!).stderr).toContain(
      "GitHub did not list the runs that are waiting",
    );
  });

  test("a record that can't be read, or is on another line of history, stops every action", () => {
    for (const record of [
      "nonsense",
      { object: {} },
      { object: { sha: "$(touch pwned)" } },
      { object: { sha: at.side } },
      { object: { sha: "0123456789abcdef0123456789abcdef01234567" } },
    ]) {
      fresh();
      put("record", record);
      for (const action of ["record", "sweep", "is"])
        expect(newest(action, at.approved!)).toMatchObject({ ok: false, made: [] });
    }
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
  });

  test("a read GitHub answers late, straight after the write, is read again: run 48591220119 goes on", () => {
    // That run: 'record' moved the record from the older commit to its own, and the 'sweep' right after read the older
    // one back. Here the second read of the record is that late answer; the third has caught up.
    fresh();
    recordIs(at.older!);
    expect(newest("record", at.approved!).made).toEqual([
      `PATCH git/refs/heads/deploy/passed {"sha":"${at.approved}","force":false}`,
    ]);
    expect(reads()).toBe(1);
    nthReadIs(2, at.older!);
    flying("waiting", [run(7, at.older!)]);
    jobs(7, null);
    const swept = newest("sweep", at.approved!);
    expect(swept).toMatchObject({ ok: true, made: [cancelled(7)] });
    expect(swept.stdout).toContain("reading it again");
    expect(reads()).toBe(3);
    // The approval job's 'is' answered late the same way goes on too.
    nthReadIs(4, at.older!);
    expect(newest("is", at.approved!).ok).toBe(true);
    expect(reads()).toBe(5);
  });

  test("a record that stays older, or missing, still stops 'is' and 'sweep', after six reads", () => {
    for (const record of [at.approved!, undefined]) {
      for (const action of ["is", "sweep"]) {
        fresh();
        if (record) recordIs(record);
        const r = newest(action, at.newer!);
        expect(r).toMatchObject({ ok: false, made: [] });
        expect(r.stderr).toContain("is not recorded as the newest that passed");
        expect(reads()).toBe(6);
      }
    }
  });

  test("a newer record, or one on another line, is final: read once, never waited on", () => {
    for (const [record, says] of [
      [at.newer!, "has already passed the browser suite on dev"],
      [at.side!, "are on different lines of history"],
    ] as const) {
      for (const action of ["record", "sweep", "is"]) {
        fresh();
        recordIs(record);
        const r = newest(action, at.approved!);
        expect(r).toMatchObject({ ok: false, made: [] });
        expect(r.stderr).toContain(says);
        expect(reads()).toBe(1);
      }
    }
  });

  test("'record' reads once before it writes; after a refusal it reads until the record settles", () => {
    // An older record: one read, then the write without force, which GitHub refuses unless it is a fast-forward.
    fresh();
    recordIs(at.older!);
    expect(newest("record", at.approved!).made).toHaveLength(1);
    expect(reads()).toBe(1);
    // Refused, and read back late (the older commit) before the newer one shows: this commit was superseded.
    fresh();
    nthReadIs(1, at.older!);
    nthReadIs(2, at.older!);
    recordIs(at.newer!);
    writeFileSync(join(github, "record.code"), "422");
    const superseded = newest("record", at.approved!);
    expect(superseded).toMatchObject({ ok: false });
    expect(superseded.stderr).toContain("has already passed the browser suite on dev");
    expect(reads()).toBe(3);
    // Refused because another run of this same commit recorded it in that moment: it is recorded, so this goes on.
    fresh();
    nthReadIs(1, at.older!);
    recordIs(at.approved!);
    writeFileSync(join(github, "record.code"), "422");
    const same = newest("record", at.approved!);
    expect(same).toMatchObject({ ok: true });
    expect(same.stdout).toContain("is already recorded as the newest commit that passed");
    expect(reads()).toBe(2);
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
  const jobNames = [
    ...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/\n  ([a-z0-9-]+):\n/g),
  ].map((m) => m[1]!);
  /** A job's steps, each from its "- " to the next one's, without the comment lines. */
  const steps = (name: string) => {
    const text = job(name)
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    return text
      .slice(text.indexOf("\n    steps:\n"))
      .split(/\n      - /)
      .slice(1);
  };
  const ENVIRONMENTS = `fromJSON('["production", "production-migration"]')`;

  test("one job stands between the plan and the deploy on both paths: it waits only in the gate's environment, and holds nothing", () => {
    expect(jobNames).toEqual([
      "dev",
      "newest-passed",
      "plan-production",
      "approve-production",
      "deploy-production",
    ]);
    const environments = [...workflow.matchAll(/^    environment: (.*)$/gm)].map((m) => m[1]);
    expect(environments).toEqual([
      "dev",
      "${{ needs.plan-production.outputs.gate_environment }}",
      "${{ needs.plan-production.outputs.deploy_environment }}",
    ]);
    // The old second wait is gone, and the environment no longer depends on what the deploy carries.
    expect(workflow).not.toContain("visible-change");
    expect(workflow).not.toContain("watch-dev");
    for (const name of ["approve-production", "deploy-production"]) {
      for (const line of job(name)
        .split("\n")
        .filter((l) => /^    (environment|if):/.test(l)))
        expect(line).not.toMatch(/migration ==|visible ==/);
    }
    const approve = job("approve-production");
    expect(approve).toContain("    needs: plan-production\n");
    expect(steps("approve-production")).toEqual([
      'name: Approved\n        id: approved\n        run: echo "attempt=$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"\n',
    ]);
    expect(approve).not.toContain("secrets.");
    const condition = approve.slice(approve.indexOf("    if: >-"), approve.indexOf("    runs-on:"));
    expect(condition).toContain("needs.plan-production.result == 'success'");
    expect(condition).toContain(
      "needs.plan-production.outputs.attempt == format('{0}', github.run_attempt)",
    );
    expect(condition).not.toContain("||");
    expect(condition).toContain(
      `contains(${ENVIRONMENTS}, needs.plan-production.outputs.gate_environment)`,
    );
    expect(condition).not.toContain("always()");
    expect(condition).not.toContain("cancelled()");
  });

  test("point 2: which commit the approval is for is decided by the record, at every boundary, never by a group", () => {
    expect(workflow.match(/cancel-in-progress: true$/gm)).toHaveLength(1);
    expect(workflow.match(/^\s*group: /gm)).toHaveLength(3);
    expect(workflow.slice(0, workflow.indexOf("\njobs:\n"))).not.toMatch(/^concurrency:/m);
    const dev = job("dev");
    const order = [
      "- name: Deploy\n",
      "- name: Run the suite",
      "- name: Dev ran this commit to the end of the suite",
    ].map((step) => dev.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(dev).toContain(
      "    concurrency:\n      group: deploy\n      cancel-in-progress: false\n",
    );
    const call = (action: string) => `scripts/deploy/newest-passed.sh ${action} "$DEPLOY_SHA"`;
    // Dev only gets the head of main: asked inside the job that holds dev, before any step that has dev's token.
    expect(steps("dev")[1]).toBe(
      `name: Still the head of main\n        env:\n          GH_TOKEN: \${{ github.token }}\n        run: ${call("head")}\n`,
    );
    expect(steps("dev")[0]).not.toContain("secrets.");
    expect(dev.slice(dev.indexOf("    if: >-"), dev.indexOf("    runs-on:"))).toContain(
      "&& github.event.workflow_run.head_sha == github.sha)\n",
    );
    const record = job("newest-passed");
    expect(record).toContain("    needs: dev\n");
    expect(record).toContain("    permissions:\n      contents: write\n      actions: write\n");
    expect(workflow.match(/: write$/gm)).toHaveLength(2);
    expect(steps("newest-passed").map((step) => step.split("\n").at(-2)!.trim())).toEqual([
      "persist-credentials: false",
      `run: ${call("record")}`,
      `run: ${call("sweep")}`,
    ]);
    for (const word of ["secrets.", "environment:", "continue-on-error", "if:", "bun ", "npm "])
      expect(record).not.toContain(word);
    expect(job("plan-production")).toContain("    needs: newest-passed\n");
    expect(steps("plan-production").at(-1)).toBe(
      `name: This commit is the newest that passed\n        id: newest\n        env:\n          GH_TOKEN: \${{ github.token }}\n        run: |\n          ${call("is")}\n          echo "attempt=$GITHUB_RUN_ATTEMPT" >>"$GITHUB_OUTPUT"\n`,
    );
    expect(job("plan-production")).toContain(
      "      attempt: ${{ steps.newest.outputs.attempt }}\n",
    );
    const deploy = steps("deploy-production");
    expect(deploy[3]).toBe(
      `name: This commit is still the newest that passed\n        id: newest\n        env:\n          GH_TOKEN: \${{ github.token }}\n        run: ${call("is")}\n`,
    );
    expect(deploy.slice(0, 4).join("")).not.toContain("secrets.");
    expect(workflow).toContain(
      "\nrun-name: Deploy ${{ github.event.workflow_run.head_sha || github.sha }}\n",
    );
    expect(workflow).toContain(
      "  DEPLOY_SHA: ${{ github.event.workflow_run.head_sha || github.sha }}\n",
    );
    const script = readFileSync(join(root, "scripts", "deploy", "newest-passed.sh"), "utf8");
    expect(script).toContain(
      'RECORD_JOB="Newest commit that passed"\nAPPROVAL_JOB="Wait for the approval"\nTITLE_PREFIX="Deploy "\n',
    );
    expect(record).toContain("    name: Newest commit that passed\n");
    // The sweep lists every page before it cancels anything.
    expect(script.indexOf('done < <(sort -u <<<"$listed")')).toBeGreaterThan(
      script.lastIndexOf("page=$((page + 1))"),
    );
    expect(job("approve-production")).toContain("    name: Wait for the approval\n");
    expect(script).toContain('\\"force\\":false');
  });

  test("point 3: a production deploy that has started is never cancelled, and two never overlap", () => {
    const production = job("deploy-production");
    expect(production).toContain(
      "    concurrency:\n      group: production-deploy\n      cancel-in-progress: false\n",
    );
    expect(workflow.match(/^\s*group: production-deploy$/gm)).toHaveLength(1);
    expect(workflow.match(/cancel-in-progress: false$/gm)).toHaveLength(2);
    // Every step that can reach production is in this one job: the token is asked for nowhere else outside dev's job.
    for (const step of [...steps("approve-production")])
      expect(step).not.toContain("FLY_API_TOKEN");
    for (const step of steps("dev")) expect(step).not.toMatch(/PRODUCTION_APP|fly\.hosted\.toml/);
  });

  test("point 4: the deploy job reads the live commit again before any step that holds the token", () => {
    const list = steps("deploy-production");
    const ahead = list.findIndex((step) =>
      step.includes('run: scripts/deploy/still-ahead.sh "$DEPLOY_SHA" "$PRODUCTION_URL"'),
    );
    expect(ahead).toBe(2);
    // Before it, and so before every secret too: GitHub's own record of the approval, read by main's script.
    expect(list[1]).toBe(
      'name: A person approved this try, when one had to\n        id: approved\n        env:\n          GH_TOKEN: ${{ github.token }}\n        run: scripts/deploy/approved-by-person.sh "$GATE_ENVIRONMENT"\n',
    );
    const production = job("deploy-production");
    expect(production).toContain(
      "    permissions:\n      contents: read\n      actions: read\n      checks: read\n      deployments: read\n",
    );
    for (const name of ["MIGRATION", "GATE_ENVIRONMENT", "APPROVAL"])
      expect(production).toMatch(
        new RegExp(
          `\\n      ${name}: \\$\\{\\{ needs\\.plan-production\\.outputs\\.[a-z_]+ \\}\\}\\n`,
        ),
      );
    expect(production).toContain("APPROVED_OUTCOME: ${{ steps.approved.outcome }}");
    expect(list[0]).toMatch(/^uses: actions\/checkout@v7\n[\s\S]*fetch-depth: 0/);
    expect(list[ahead]).not.toMatch(/\n\s+if:|continue-on-error/);
    const withToken = list
      .map((step, i) => (step.includes("secrets.") ? i : -1))
      .filter((i) => i >= 0);
    expect(withToken.length).toBeGreaterThan(3);
    expect(Math.min(...withToken)).toBeGreaterThan(ahead);
    for (const step of list.slice(ahead + 1)) {
      const condition = step.match(/\n\s+if: (.*)/)?.[1] ?? "";
      if (condition.includes("always()")) expect(step.split("\n")[0]).toBe("name: Summary");
      else if (condition.includes("failure()"))
        expect(condition).toContain(
          "steps.deploy.outcome == 'failure' || steps.smoke.outcome == 'failure'",
        );
    }
    expect(job("deploy-production")).toContain("AHEAD_OUTCOME: ${{ steps.ahead.outcome }}");
  });

  test("point 5: no job that can reach production's token runs before the approval, in the same try of the run", () => {
    const production = job("deploy-production");
    expect(production).toContain("    needs: [plan-production, approve-production]\n");
    const condition = production.slice(
      production.indexOf("    if: >-"),
      production.indexOf("    runs-on:"),
    );
    expect(condition).toContain("needs.plan-production.result == 'success'");
    expect(condition).toContain("needs.approve-production.result == 'success'");
    expect(condition).toContain(
      "needs.approve-production.outputs.attempt == format('{0}', github.run_attempt)",
    );
    expect(job("approve-production")).toContain(
      "      attempt: ${{ steps.approved.outputs.attempt }}\n",
    );
    expect(condition).toContain(
      `contains(${ENVIRONMENTS}, needs.plan-production.outputs.deploy_environment)`,
    );
    // Never always() or a bare !cancelled(): a failed suite, plan or gate check, or an approval that was cancelled,
    expect(condition).not.toMatch(/always\(\)|cancelled\(\)/);
    // The one "or": a plan that says anything but a plain "no migration" deploys only with the approval behind a
    // reviewer. Every other part is joined by "and".
    expect(condition.match(/\|\|/g)).toHaveLength(1);
    expect(condition).toEndWith(
      "\n      && (needs.plan-production.outputs.migration == 'false' || needs.plan-production.outputs.approval == 'person')\n",
    );
    expect(condition.match(/[()]/g)).toHaveLength(8);
    // The names the workflow accepts are the ones the script can answer with.
    expect(readFileSync(gateScript, "utf8")).toContain(
      "GATE_ENVIRONMENTS=(production production-migration)",
    );
    for (const name of ["dev", "newest-passed", "plan-production", "approve-production"])
      for (const step of steps(name))
        expect(step).not.toMatch(/-a "\$PRODUCTION_APP"|fly\.hosted\.toml/);
  });

  test("the plan is a job of its own after dev's suite, on a computer that ran nothing else, and holds no secret", () => {
    const plan = job("plan-production");
    expect(plan).toContain("    needs: newest-passed\n");
    expect(plan).toContain('run: scripts/deploy/gate.sh "$DEPLOY_SHA" "$LIVE_COMMIT"');
    expect(plan).toContain("gate_environment: ${{ steps.gate.outputs.gate_environment }}");
    expect(plan).toContain("deploy_environment: ${{ steps.gate.outputs.deploy_environment }}");
    expect(plan).toContain("      approval: ${{ steps.gate.outputs.approval }}\n");
    for (const name of ["MIGRATION", "PLAN_REASON", "VISIBLE", "VISIBLE_REASON", "SMOKE_FLOWS"])
      expect(plan).toContain(`          ${name}: \${{ steps.`);
    // What it says decides where the approval is asked: nothing is installed or run in it but main's own scripts,
    expect(steps("plan-production").map((step) => step.split("\n")[0])).toEqual([
      "uses: actions/checkout@v7",
      "name: Compare with the commit live now",
      "name: Look for a visible change",
      "name: Check the gate and say what is waiting",
      "name: This commit is the newest that passed",
    ]);
    for (const word of ["secrets.", "continue-on-error", "bun ", "npm ", "always()"])
      expect(plan).not.toContain(word);
    expect(plan).not.toMatch(/\n\s+(if|environment|concurrency):/);
    expect(job("dev")).not.toMatch(/\n    outputs:/);
    expect(workflow).not.toContain("needs.dev.outputs");
  });

  test("a visible change is recorded in the job that holds dev, with the suite's two secrets and no other", () => {
    const dev = steps("dev");
    const names = dev.map((step) => step.split("\n")[0]);
    const at = (name: string) => names.indexOf(`name: ${name}`);
    const [suite, ran, flows, tools, record, upload] = [
      "Run the suite",
      "Dev ran this commit to the end of the suite",
      "Flows to record for a visible change",
      "Install ffmpeg and a font for the recording",
      "Record the visible change on dev",
      "Upload the recording",
    ].map(at) as [number, number, number, number, number, number];
    expect([suite, ran, flows, tools, record, upload]).toEqual([
      suite,
      suite + 1,
      suite + 2,
      suite + 3,
      suite + 4,
      suite + 5,
    ]);
    expect(suite).toBeGreaterThan(0);
    // The flows come from main's two scripts, with a token that only reads; installing the tools holds nothing.
    expect(dev[flows]).toContain(
      'scripts/deploy/plan-production.sh "$DEPLOY_SHA" "$PRODUCTION_URL"',
    );
    expect(dev[flows]).toContain('scripts/deploy/visible.sh "$DEPLOY_SHA" "$live"');
    for (const step of [dev[flows]!, dev[tools]!, dev[upload]!])
      expect(step).not.toContain("secrets.");
    expect(job("dev")).toContain(
      "    permissions:\n      contents: read\n      pull-requests: read\n",
    );
    // The recording step names exactly the secrets the suite's step names, and runs main's e2e/smoke.sh.
    const secrets = (step: string) => [...step.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    expect(secrets(dev[record]!)).toEqual(["DESCOPE_PROJECT_ID", "DESCOPE_MANAGEMENT_KEY"]);
    expect(secrets(dev[record]!)).toEqual(secrets(dev[suite]!));
    expect(dev[record]).toContain(
      'for flow in "${flows[@]}"; do\n            ./smoke.sh --commit "$DEPLOY_SHA" --out "$RUNNER_TEMP/smoke" "$flow"\n',
    );
    // Nothing is recorded when no flow is named, a failed recording fails the job, and nothing here is always().
    for (const step of [dev[tools]!, dev[record]!, dev[upload]!]) {
      expect(step).toContain("\n        if: steps.flows.outputs.smoke_flows != ''\n");
      expect(step).not.toContain("continue-on-error");
    }
    expect(dev[flows]).not.toMatch(/\n\s+if:|continue-on-error/);
    expect(dev[upload]).toContain("if-no-files-found: error");
    expect(readFileSync(gateScript, "utf8")).toContain("\nRECORDING=smoke-recording\n");
  });

  test("a manual run takes the same path: nothing after the first condition looks at how the run was started", () => {
    expect(workflow.match(/github\.event_name/g)).toHaveLength(2);
    for (const name of ["plan-production", "approve-production", "deploy-production"])
      expect(job(name)).not.toContain("github.event_name");
    for (const step of steps("dev")) expect(step).not.toContain("github.event_name");
  });

  test("what a migration changes is kept: the snapshot first, and no automatic rollback after it", () => {
    const production = job("deploy-production");
    expect(production).toContain(
      "- name: Snapshot the volume before a migration\n        id: snapshot\n        if: env.MIGRATION != 'false'",
    );
    expect(production).toContain(
      "if: failure() && env.MIGRATION == 'false' && (steps.deploy.outcome == 'failure' || steps.smoke.outcome == 'failure')",
    );
    const order = [
      "- name: Snapshot the volume before a migration",
      "- name: Build the image",
      "- name: Deploy\n",
    ].map((step) => production.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the scripts and the docs name the same environments, label and address", () => {
    expect(readFileSync(script, "utf8")).toContain("LABEL=visible");
    const contributing = readFileSync(join(root, "CONTRIBUTING.md"), "utf8");
    expect(contributing).toContain("Environment `production`");
    expect(contributing).toContain("Environment `production-migration`");
    expect(contributing).not.toContain("waits twice");
    expect(contributing).toContain("/actions/workflows/deploy.yml?query=is%3Awaiting");
    // No doc still says that every production deploy waits for a person.
    for (const file of ["CLAUDE.md", "CONTRIBUTING.md", "README.md", join("e2e", "README.md")])
      expect(readFileSync(join(root, file), "utf8")).not.toMatch(
        /Every production deploy (stops|waits)|Production always waits|as every production deploy does|before approving production/,
      );
    expect(contributing).toContain("goes out without approval");
  });
});

describe("the recording's captions (e2e/smoke/lib/captions.ts)", () => {
  const step = (at: number, says: string, hold = 4.7, shot: string | null = "01-x.png"): Step => ({
    at,
    says,
    hold,
    shot,
  });

  test("a sentence wraps at spaces to the bar's width", () => {
    const lines = wrap(
      "An agent called research-helper asks to join. The person opens its link and is asked to allow it.",
    );
    expect(lines.length).toBe(3);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(CAPTION_LINE_CHARS);
    expect(lines.join(" ")).toBe(
      "An agent called research-helper asks to join. The person opens its link and is asked to allow it.",
    );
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
    for (let i = 1; i < caps.length; i++)
      expect(caps[i]!.from).toBeGreaterThanOrEqual(caps[i - 1]!.to);
  });

  test("a recording outside what is wanted is refused with the reason", () => {
    const five = Array.from({ length: 5 }, (_, i) => step(i * 8, `Step ${i}.`));
    expect(problem({ steps: five, total: 50 })).toBeNull();
    // Steps only the video shows don't count as screenshots.
    expect(problem({ steps: [...five, step(40, "Video only.", 4.7, null)], total: 50 })).toBeNull();
    expect(problem({ steps: [], total: 50 })).toContain("no steps");
    expect(problem({ steps: five.slice(0, 2), total: 50 })).toContain("2 screenshots");
    // Every screenshot is a file of its own, and five is what one message should hold.
    expect(problem({ steps: [...five, step(40, "A sixth.")], total: 50 })).toContain(
      "6 screenshots: 3 to 5",
    );
    expect(problem({ steps: five, total: 12 })).toContain("12 seconds");
    expect(problem({ steps: five, total: 140 })).toContain("140 seconds");
    expect(
      problem({ steps: [...five.slice(0, 4), step(40, "word ".repeat(60))], total: 50 }),
    ).toContain("does not fit");
  });

  test("the video filter doubles the phone, adds the bar, and reads caption text from files", () => {
    const filter = videoFilter(
      captions([step(1, "It's 5:00, isn't it?")], 30),
      "/tmp/out dir/captions-ab",
      "/usr/share/fonts/a:b.ttf",
    );
    expect(filter).toStartWith(
      `scale=${VIDEO.width}:${VIDEO.height}:flags=lanczos,pad=${VIDEO.width}:${VIDEO.height + VIDEO.bar}:0:0`,
    );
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
