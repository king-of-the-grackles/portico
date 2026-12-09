// "Deploy a branch to dev" (.github/workflows/deploy-dev-branch.yml): the scripts that decide whether a branch may go
// on dev (scripts/deploy/plan-dev-branch.sh, scripts/deploy/dev-busy.sh), and that the workflow can reach nothing but
// dev and never deploys at the same time as the Deploy workflow.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

describe("scripts/deploy/plan-dev-branch.sh", () => {
  const script = join(root, "scripts", "deploy", "plan-dev-branch.sh");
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
  const commit = (file: string, text: string) => {
    mkdirSync(join(repo, "server", "src"), { recursive: true });
    writeFileSync(join(repo, file), text);
    git("add", "-A");
    git("commit", "-q", "-m", `${file}: ${text}`);
    return git("rev-parse", "HEAD");
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "portico-dev-branch-"));
    git("init", "-q", "-b", "main");
    commit("server/src/migrations.ts", "one");
    at.base = commit("server/src/db.ts", "one");
    // Left main before main's migration, and changes no database code.
    git("checkout", "-q", "-b", "stale");
    at.stale = commit("app.ts", "stale");
    git("checkout", "-q", "main");
    at.main = commit("server/src/migrations.ts", "two");
    git("checkout", "-q", "-b", "plain");
    at.plain = commit("app.ts", "plain");
    git("checkout", "-q", "-b", "migrating", "main");
    at.migrating = commit("server/src/migrations.ts", "three");
    git("checkout", "-q", "-b", "schema", "main");
    at.schema = commit("server/src/db.ts", "two");
    git("checkout", "-q", "--orphan", "stranger");
    at.stranger = commit("app.ts", "stranger");
    git("checkout", "-q", "main");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  function plan(target: string, opts: { allow?: string; dev?: string; main?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "portico-dev-branch-out-"));
    const done = Bun.spawnSync(["bash", script, target, opts.main ?? at.main!], {
      cwd: repo,
      env: {
        PATH: process.env.PATH!,
        GITHUB_OUTPUT: join(dir, "out"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        DEV_LIVE_COMMIT: opts.dev ?? at.main!,
        ...(opts.allow === undefined ? {} : { ALLOW_MIGRATION: opts.allow }),
      },
    });
    const result = {
      code: done.exitCode,
      stderr: done.stderr.toString(),
      output: read(join(dir, "out")),
      summary: read(join(dir, "summary")),
    };
    rmSync(dir, { recursive: true, force: true });
    return result;
  }

  test("a branch with main's database code may go, and so may main itself", () => {
    for (const target of [at.plain!, at.main!]) {
      const r = plan(target);
      expect(r.code).toBe(0);
      expect(r.output).toContain("migration=false\n");
      expect(r.output).toContain(`dev_commit=${at.main}\n`);
      expect(r.summary).toContain(`Commit dev runs now: \`${at.main}\``);
    }
  });

  test("a branch that changes the database code is refused, and dev is said to be untouched", () => {
    for (const target of [at.migrating!, at.schema!]) {
      for (const allow of [undefined, "false", "", "yes", "TRUE"]) {
        const r = plan(target, { allow });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain("Not deploying to dev");
        expect(r.stderr).toContain("allow_migration was not set");
        expect(r.output).toBe("");
        expect(r.summary).toContain("Refused, dev was not touched");
      }
    }
  });

  test("with allow_migration it goes, marked as a migration, with what that means for main", () => {
    const r = plan(at.migrating!, { allow: "true" });
    expect(r.code).toBe(0);
    expect(r.output).toContain("migration=true\n");
    expect(r.output).toContain("reason=the branch changes server/src/migrations.ts");
    expect(r.summary).toContain("A snapshot of dev's volume is taken first");
    expect(r.summary).toContain("a Deploy run of main may fail at dev");
  });

  test("a branch that lacks main's database change is refused even with allow_migration", () => {
    for (const allow of [undefined, "true"]) {
      const r = plan(at.stale!, { allow });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        "main has changed server/src/migrations.ts since this branch left it",
      );
      expect(r.stderr).toContain("Bring main into the branch");
      expect(r.output).toBe("");
    }
  });

  test("a commit with no history in common with main, or that isn't there, is refused", () => {
    for (const target of [at.stranger!, "0123456789abcdef0123456789abcdef01234567", "; rm -rf /"]) {
      const r = plan(target, { allow: "true" });
      expect(r.code).toBe(1);
      expect(r.output).toBe("");
    }
  });

  test("what dev's /healthz says is only shown when it is a commit ID", () => {
    for (const dev of ["", "unknown", "$(touch pwned)", "<b>x</b>"]) {
      const r = plan(at.plain!, { dev });
      expect(r.code).toBe(0);
      expect(r.output).toContain("dev_commit=unknown\n");
      expect(r.summary).toContain("Commit dev runs now: `unknown`");
    }
    expect(Bun.spawnSync(["ls", repo]).stdout.toString()).not.toContain("pwned");
  });
});

describe("scripts/deploy/dev-busy.sh", () => {
  const script = join(root, "scripts", "deploy", "dev-busy.sh");
  const STATUSES = ["in_progress", "queued", "waiting", "pending", "requested"];
  const run = (id: number, path: string, name = "Deploy") => ({
    id,
    path,
    name,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
  });

  const DEV_JOB = "Dev and browser suite";
  /** `answers`: GitHub's runs per status (left out: an empty list; `null`: no answer). `jobs`: its jobs per run ID. */
  function busy(
    answers: Record<string, unknown[] | null> = {},
    jobs: Record<number, unknown> = {},
  ) {
    const api = mkdtempSync(join(tmpdir(), "portico-dev-busy-"));
    for (const status of STATUSES) {
      const answer = status in answers ? answers[status] : [];
      if (answer !== null)
        writeFileSync(join(api, `${status}.json`), JSON.stringify({ workflow_runs: answer }));
    }
    for (const [id, answer] of Object.entries(jobs))
      writeFileSync(join(api, `jobs_${id}.json`), JSON.stringify(answer));
    const done = Bun.spawnSync(["bash", script], {
      env: {
        PATH: process.env.PATH!,
        BUSY_API_DIR: api,
        GITHUB_RUN_ID: "100",
        GITHUB_STEP_SUMMARY: join(api, "summary"),
      },
    });
    const result = {
      code: done.exitCode,
      stderr: done.stderr.toString(),
      summary: read(join(api, "summary")),
    };
    rmSync(api, { recursive: true, force: true });
    return result;
  }

  test("dev is free when nothing deploys: this run itself and other workflows don't count", () => {
    expect(busy().code).toBe(0);
    const r = busy({
      in_progress: [
        run(100, ".github/workflows/deploy-dev-branch.yml"),
        run(7, ".github/workflows/ci.yml", "CI"),
      ],
      queued: [run(8, ".github/workflows/ci.yml", "CI")],
    });
    expect(r.code).toBe(0);
    expect(r.summary).toBe("");
  });

  test("a Deploy run that still has work on dev makes dev busy, in every state, and so does one GitHub says nothing about", () => {
    const notPast = [
      ...[undefined, { jobs: [] }, { message: "Not Found" }],
      { jobs: [{ name: DEV_JOB, status: "in_progress" }] },
      {
        jobs: [
          { name: DEV_JOB, status: "queued" },
          { name: "Wait for the approval", status: "completed" },
        ],
      },
      {
        jobs: [
          { name: "Deploy to dev", status: "completed" },
          { name: "Deploy to production", status: "waiting" },
        ],
      },
    ];
    for (const status of STATUSES) {
      for (const jobs of notPast) {
        const r = busy(
          { [status]: [run(41, ".github/workflows/deploy.yml")] },
          jobs === undefined ? {} : { 41: jobs },
        );
        expect(r.code).toBe(1);
        expect(r.stderr).toContain(
          `run 41 (Deploy, ${status}) https://github.com/o/r/actions/runs/41`,
        );
        expect(r.summary).toContain("Branch not put on dev: dev is in use");
      }
    }
  });

  test("a Deploy run that is past dev does not keep it: one waiting for its approval, or deploying to production", () => {
    const past = {
      jobs: [
        { name: DEV_JOB, status: "completed" },
        { name: "Wait for the approval", status: "waiting" },
      ],
    };
    for (const status of ["waiting", "in_progress"]) {
      const r = busy({ [status]: [run(41, ".github/workflows/deploy.yml")] }, { 41: past });
      expect(r.code).toBe(0);
      expect(r.summary).toBe("");
    }
    const r = busy(
      {
        waiting: [run(41, ".github/workflows/deploy.yml")],
        in_progress: [
          run(42, ".github/workflows/deploy-dev-branch.yml", "Deploy a branch to dev"),
          run(43, ".github/workflows/deploy.yml"),
        ],
      },
      { 41: past, 42: past },
    );
    expect(r.code).toBe(1);
    expect(r.summary).toContain("- run 42 (Deploy a branch to dev, in_progress)");
    expect(r.summary).toContain("- run 43 (Deploy, in_progress)");
    expect(r.summary).not.toContain("run 41");
    expect(read(join(root, ".github", "workflows", "deploy.yml"))).toContain(
      `\n  dev:\n    name: ${DEV_JOB}\n`,
    );
    expect(read(script)).toContain(`DEV_JOB="${DEV_JOB}"`);
  });

  test("another branch run makes dev busy too, and every busy run is named on its own line", () => {
    const r = busy({
      in_progress: [
        run(
          42,
          ".github/workflows/deploy-dev-branch.yml@refs/heads/main",
          "Deploy a branch to dev",
        ),
      ],
      waiting: [run(41, ".github/workflows/deploy.yml")],
    });
    expect(r.code).toBe(1);
    expect(r.summary).toContain(
      "- run 42 (Deploy a branch to dev, in_progress) https://github.com/o/r/actions/runs/42\n- run 41 (Deploy, waiting)",
    );
  });

  test("when GitHub doesn't answer, dev counts as busy", () => {
    for (const status of STATUSES) {
      const r = busy({ [status]: null });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("not deploying to dev");
    }
  });
});

describe("the workflow that puts a branch on dev", () => {
  const workflow = read(join(root, ".github", "workflows", "deploy-dev-branch.yml"));
  const deploy = read(join(root, ".github", "workflows", "deploy.yml"));
  const lines = workflow.split("\n");

  test("nothing in it names the live app, its environments, its config or its address", () => {
    expect(workflow.length).toBeGreaterThan(0);
    for (const word of [
      "production",
      "portico-chat",
      "app.portico.chat",
      "fly.hosted.toml",
      "fly.toml ",
      "PRODUCTION",
    ])
      expect(workflow.toLowerCase()).not.toContain(word.toLowerCase());
    // One environment, dev, written out: never an expression that something could steer.
    expect(lines.filter((l) => /^\s*environment:/.test(l))).toEqual(["    environment: dev"]);
    // One app and one address, fixed at the top; every flyctl call that names an app names that one.
    expect(workflow).toContain("  DEV_APP: portico-dev\n  DEV_URL: https://dev.portico.chat\n");
    expect(lines.filter((l) => /^\s*(DEV_APP|DEV_URL):/.test(l))).toHaveLength(2);
    for (const line of lines.filter((l) => / -a /.test(l))) expect(line).toContain('-a "$DEV_APP"');
    for (const line of lines.filter((l) => /flyctl deploy/.test(l)))
      expect(line).toContain("-c fly.dev.toml");
    // The only secrets asked for are the ones the dev environment holds.
    const secrets = [
      ...new Set([...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1])),
    ].sort();
    expect(secrets).toEqual(["DESCOPE_MANAGEMENT_KEY", "DESCOPE_PROJECT_ID", "FLY_API_TOKEN"]);
    expect(workflow).not.toContain("secrets: inherit");
    expect(workflow).not.toContain("uses: ./");
  });

  test("it starts only by hand, and its inputs can name a branch and two switches, nothing else", () => {
    const on = workflow.slice(workflow.indexOf("\non:\n"), workflow.indexOf("\npermissions:\n"));
    expect([...on.matchAll(/^  ([a-z_]+):/gm)].map((m) => m[1])).toEqual(["workflow_dispatch"]);
    expect([...on.matchAll(/^      ([a-z0-9_]+):\n/gm)].map((m) => m[1])).toEqual([
      "branch",
      "allow_migration",
      "run_e2e",
    ]);
    expect([...on.matchAll(/type: (\w+)/g)].map((m) => m[1])).toEqual([
      "string",
      "boolean",
      "boolean",
    ]);
    // The branch name reaches a shell only as an environment variable, and git only as refs/heads/<name> of this repository.
    const uses = lines.filter((l) => l.includes("inputs.branch"));
    expect(uses.map((l) => l.trim())).toEqual([
      "BRANCH: ${{ inputs.branch }}",
      "ref: refs/heads/${{ inputs.branch }}",
    ]);
    expect(lines.filter((l) => /^\s+repository:/.test(l))).toEqual([]);
    expect(workflow).toContain('if [ "$GITHUB_REF" != "refs/heads/main" ]; then');
    expect(workflow).toContain(
      '[[ "$BRANCH" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$ ]] || [[ "$BRANCH" == *..* ]] || [[ "$BRANCH" == refs/* ]]',
    );
    // No expression is pasted into a script: every ${{ }} sits on a key's own line (with:, env:, if:).
    const inRun = workflow
      .split(/\n\s+run: \|\n/)
      .slice(1)
      .map((part) => part.split(/\n\s+- (?:name|uses):|\n  [a-z-]+:\n/)[0]!);
    expect(inRun.length).toBeGreaterThan(5);
    for (const body of inRun) expect(body).not.toContain("${{");
    for (const line of lines.filter((l) => /^\s+run: [^|]/.test(l)))
      expect(line).not.toContain("${{");
  });

  test("the scripts that run are main's, and dev's settings are main's", () => {
    // The branch is checked out into its own folder; its copies of the deploy scripts are never called.
    expect(workflow).toContain("          path: branch\n");
    expect(workflow).not.toMatch(/branch\/scripts|\.\/scripts|\.\.\/scripts/);
    expect(workflow).toContain(
      '"$GITHUB_WORKSPACE/scripts/deploy/plan-dev-branch.sh" "$DEPLOY_SHA" "$GITHUB_SHA" "$DEV_URL"',
    );
    expect(workflow).toContain(
      '"$GITHUB_WORKSPACE/scripts/deploy/build-image.sh" fly.dev.toml "$DEV_APP" "$DEPLOY_SHA"',
    );
    expect(workflow).toContain("cp fly.dev.toml branch/fly.dev.toml");
    // No step runs anything out of the branch's folder. The two that work inside it call main's scripts on it, and
    // hold dev's Fly token at most; the steps that hold dev's sign-in keys run main's copy of the browser suite.
    const steps = workflow
      .slice(workflow.indexOf("\n  deploy:\n"))
      .split(/\n      - /)
      .slice(1);
    const inBranch = steps.filter((step) => /working-directory: branch/.test(step));
    expect(inBranch.map((step) => step.split("\n")[0])).toEqual([
      "name: Plan",
      "name: Build the image",
    ]);
    for (const step of inBranch)
      expect(step).toMatch(/run: \|\n\s+"\$GITHUB_WORKSPACE\/scripts\/deploy\/[a-z-]+\.sh" /);
    for (const step of steps)
      expect(step).not.toMatch(
        /(^|[\s"'(])\.?\/?branch\/[^\s]*\.(sh|ts|js)|bun (run|x|install)[^\n]*branch|cd branch/,
      );
    const withKeys = steps.filter((step) => step.includes("secrets.DESCOPE_"));
    expect(withKeys).toHaveLength(2);
    for (const step of withKeys) expect(step).toContain("working-directory: e2e\n");
    for (const step of steps.filter((s) => /bun install|playwright|run\.sh/.test(s)))
      expect(step).toContain("working-directory: e2e\n");
    // Every checkout drops its credentials.
    expect(workflow.match(/uses: actions\/checkout@/g)).toHaveLength(3);
    expect(workflow.match(/persist-credentials: false/g)).toHaveLength(3);
  });

  test("dev's data is never deleted or reset: the only volume command that writes adds a snapshot", () => {
    // Every flyctl command in the file: reading the image and the volumes, adding a snapshot, and deploying an image.
    const commands = [
      ...new Set(
        [
          ...lines
            .filter((l) => !l.trim().startsWith("#"))
            .join("\n")
            .matchAll(/flyctl ((?:image show|volumes list|volumes snapshots [a-z]+|[a-z]+))/g),
        ].map((m) => m[1]),
      ),
    ].sort();
    expect(commands).toEqual([
      "deploy",
      "image show",
      "volumes list",
      "volumes snapshots create",
      "volumes snapshots list",
    ]);
    for (const word of ["destroy", "delete", "volumes fork", "secrets set", "rm -"])
      expect(workflow).not.toContain(word);
    expect(workflow).toContain("if: steps.plan.outputs.migration == 'true'");
    // The plan comes before anything that touches dev, and nothing lets it be skipped.
    const order = [
      "- name: Plan",
      "- name: Snapshot dev's volume before a migration",
      "- name: Build the image",
      "- name: Deploy\n",
      "- name: Wait until dev answers with this commit",
    ].map((step) => workflow.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(workflow.slice(order[0], workflow.indexOf("\n\n", order[0]))).not.toMatch(
      /continue-on-error|\n\s+if:/,
    );
  });

  test("it never deploys while the Deploy workflow does: same group, never cancelled, and it asks first", () => {
    const group = "group: deploy\n";
    // In the Deploy workflow the group is held by the job that works on dev, not by the whole run: a run that waits
    const devJob = deploy.slice(
      deploy.indexOf("\n  dev:\n"),
      deploy.indexOf("\n  plan-production:\n"),
    );
    expect(devJob).toContain(`    concurrency:\n      ${group}      cancel-in-progress: false\n`);
    expect(deploy.match(/group: deploy\n/g)).toHaveLength(1);
    expect(workflow).toContain(`    concurrency:\n      ${group}      cancel-in-progress: false\n`);
    // The job that deploys needs the check, which runs dev-busy.sh and holds no secret and no environment.
    const check = workflow.slice(
      workflow.indexOf("\n  check:\n"),
      workflow.indexOf("\n  deploy:\n"),
    );
    expect(check).toContain("run: scripts/deploy/dev-busy.sh");
    expect(check).toContain("if: vars.DEPLOY_ENABLED == 'true'");
    expect(check).not.toContain("secrets.");
    expect(check).not.toContain("environment:");
    expect(check).not.toContain("concurrency:");
    const job = workflow.slice(workflow.indexOf("\n  deploy:\n"));
    expect(job).toContain("    needs: check\n");
    // The browser suite runs inside the job that holds the group, so nothing redeploys dev under it.
    expect(job).toContain("- name: Run the browser suite");
    expect([...workflow.matchAll(/\n  ([a-z0-9-]+):\n    name:/g)].map((m) => m[1])).toEqual([
      "check",
      "deploy",
    ]);
    // dev-busy.sh watches both workflows.
    expect(read(join(root, "scripts", "deploy", "dev-busy.sh"))).toContain(
      "WORKFLOWS=(.github/workflows/deploy.yml .github/workflows/deploy-dev-branch.yml)",
    );
  });

  test("a Deploy run of main always puts main on dev first, and the suite's result is for that commit", () => {
    const dev = deploy.slice(
      deploy.indexOf("\n  dev:\n"),
      deploy.indexOf("\n  plan-production:\n"),
    );
    // The release and the wait for this commit carry no condition: whatever dev ran before, it runs main's commit after.
    for (const step of [
      "- name: Build the image",
      "- name: Deploy\n",
      "- name: Wait until dev answers with this commit",
    ]) {
      const at = dev.indexOf(step);
      expect(at).toBeGreaterThan(0);
      expect(dev.slice(at, dev.indexOf("\n\n", at))).not.toMatch(/\n\s+if:|continue-on-error/);
    }
    expect(dev).toContain('run: scripts/deploy/wait-healthz.sh "$DEV_URL" "$DEPLOY_SHA" 300');
    expect(dev).toContain('scripts/deploy/build-image.sh fly.dev.toml "$DEV_APP" "$DEPLOY_SHA"');
    // The suite runs in the job that holds the group, and dev is asked once more which commit it runs when the suite
    const suite = dev.indexOf("- name: Run the suite");
    const again = dev.indexOf('run: scripts/deploy/wait-healthz.sh "$DEV_URL" "$DEPLOY_SHA" 60');
    expect(suite).toBeGreaterThan(dev.indexOf("- name: Wait until dev answers with this commit"));
    expect(again).toBeGreaterThan(suite);
    expect(deploy.indexOf("scripts/deploy/gate.sh")).toBeGreaterThan(
      deploy.indexOf("\n  plan-production:\n"),
    );
    expect(dev.slice(dev.lastIndexOf("\n      - ", again), again)).not.toMatch(
      /\n\s+if:|continue-on-error/,
    );
    // The Deploy workflow itself still deploys main only.
    expect(deploy).toContain(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    );
    expect(deploy).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(deploy).not.toContain("inputs.");
  });

  test("the run's summary says which commit dev runs now, read from dev itself", () => {
    expect(workflow).toContain('curl -fsS --max-time 10 --retry 2 "$DEV_URL/healthz"');
    expect(workflow).toContain('echo "- **Commit on dev now: \\`$now\\`** ($DEV_URL)"');
    const summary = workflow.slice(workflow.lastIndexOf("- name: Summary"));
    expect(summary).toContain("if: always()");
  });
});
