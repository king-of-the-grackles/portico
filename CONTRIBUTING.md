# Contributing to Portico

This page is for people working on Portico's code. To use Portico or run your own server, see the [README](README.md).

Checks before a pull request: `bun run typecheck`, `bun run lint`, `bun run deadcode`, `bun test`, `bun run rules`, and `bun run typecheck` in `e2e/`.

## Local development

```sh
bun install
bun test
bun run typecheck                 # both packages: server and plugin
export PORTICO_SECRETS_KEY="$(bun server/src/cli.ts key)"   # once per data folder: keep the key to start that folder again
bun server/src/cli.ts serve       # http://localhost:8790; prints the setup link at first start
```

To skip the setup page and start with something on every page, run `e2e/preview.sh`: a Portico from this checkout on a
free port and a throwaway data folder, seeded by `server/scripts/dev-seed.ts`. It prints the address and a sign-in
cookie for each person; `e2e/preview.sh stop` stops it and removes the folder (see `e2e/README.md`).

`e2e/local.sh` runs the browser suite against a server started from the current checkout, on a free port with a throwaway data folder: how a branch is tested before it is merged (see `e2e/README.md`).

## Build

- `bun run build` writes single-file executables for macOS arm64, Linux x64 and Linux arm64 to `dist/` (`bun run build host` for this computer only).
- `docker build -t portico .` builds the image. It keeps all data in `/data` and needs no config mount.

## Deploys

This is how the hosted app (`app.portico.chat`) and its dev copy (`dev.portico.chat`) are deployed. Your own Portico doesn't need any of it.

`.github/workflows/deploy.yml` runs after CI passes for a push to `main`, or when started by hand on `main`. It deploys the exact commit CI tested:

1. **Dev.** Deploys to `portico-dev` and waits until `dev.portico.chat/healthz` answers with that commit. If either fails, the image that ran before is deployed again, migration or not, because dev's data is disposable, and the run stops there.
2. **Browser suite.** Runs `e2e/` against dev. One run: a failure stops the deploy before production, with no second try. When the suite has finished, dev is asked once more which commit it runs, so the result is for this commit.
3. **Plan.** Reads the commit live on `app.portico.chat/healthz`. The deploy counts as a migration when that commit is unknown, isn't an ancestor of the new one, or the changes since touch `server/src/migrations.ts` or `server/src/db.ts`.
4. **Approval only for a migration.** A deploy with no migration goes out without approval: nobody is asked, and the run goes straight on to production. A deploy that counts as a migration, which includes a plan that can't be read, stops here until a person approves it, once. The summary of the run's job "Plan production" starts with which of the two it is and why, then says what goes out: the commits, whether users will see a change, whether the database may change, and what happens if the deploy fails. Both paths pass through the job "Wait for the approval": a migration waits there in the one of the environments `production` and `production-migration` that has a required reviewer, everything else passes in the one that has none (`scripts/deploy/gate.sh`). If a person must be asked and neither has a reviewer, or GitHub can't be asked, the run fails here instead of deploying with nobody asked. Rejecting stops the run, and production stays as it is.
5. **A visible change is recorded, not watched first.** When a pull request behind one of the commits going out carries the label `visible`, the run records the named flows on dev with `e2e/smoke.sh` (below), in the job that holds dev, right after the suite, and keeps the recording as the run's artifact `smoke-recording.<flows>`; the plan's summary links it. A flow that fails stops the run before production. When not every flow can be named (GitHub gives no answer, the live commit is unknown, or a labelled pull request names none or one that doesn't exist), or the run has no recording, the deploy waits for one approval as a migration does, with that reason first in the summary.
6. **Production.** In a job of its own. Unless the plan said "no migration" and asked nobody, it first reads GitHub's own record (`scripts/deploy/approved-by-person.sh`): the approval job of this try of the run must have got through the gate's environment, with one approval by a person, not a bot, for each job of this try that got through it. GitHub's review history has no time and no try, so when an earlier try of the same run already asked in that environment the deploy stops, and a new run is needed. Then it reads the live commit again: production never goes backwards, so unless the commit is still ahead of what is live, the job stops without deploying and says so. With a migration, the volume is snapshotted next. After the deploy it checks, with GETs only, that `/healthz` answers with the commit and that the sign-in page and `/api/agent/openapi.json` answer 200.
7. **If that check fails.** Without a migration, the previous image is deployed again automatically and the run fails; nobody was asked before, and nobody is needed for the way back. With one, nothing is rolled back, because the old code would run on a changed database: the run fails and its summary names the snapshot, for a person to decide.

After a deploy, `/healthz` says more than the commit: `schema` and `content_schema` are the database versions the build runs, so they show whether its migrations ran, and `warnings` names what the start warned about (such as `signing_key_in_data_folder`). Read them there: Fly's log gives only its last 100 lines, and the start's lines are often gone.

**A run that waits for its approval holds nothing up.** Only a migration waits, but the same holds for every run. Steps 1 and 2 are one job, and only one run at a time is in it; when it ends, dev is free. So every merge goes to dev and through the suite straight away, whether or not an earlier commit still waits for production. When merges land close together, the newest one does: a commit that is no longer the head of `main` when its turn comes goes to dev and through the suite as part of the head, in the head's own run. What this means while a commit waits:

- **Dev moves on.** The approval is for the commit that passed the suite, which may no longer be the one on dev. Which commit dev runs by then is not the approver's concern.
- **One approval is open at a time, for the newest commit that passed.** Which commit that is, is written in one place: the branch `deploy/passed`, which the workflow moves forward when a commit passes the suite and which GitHub refuses to move any other way (`scripts/deploy/newest-passed.sh`). The run that moves it cancels the runs of older commits that still wait for their approval. Nobody cancels a waiting run by hand, and nobody pushes to that branch. A commit that fails the suite moves nothing: the older approval stays open.
- **The open approval is always at one address:** <https://github.com/king-of-the-grackles/portico/actions/workflows/deploy.yml?query=is%3Awaiting>. It lists the one run that is waiting, whichever run that is; open it and choose **Review deployments**. A link to a single run goes stale when a newer commit passes, so send this one.
- **A production deploy that has started is never cancelled,** and two never run together. One approved while another is deploying waits for it, then checks the live commit as in step 6.
- **Newest means the newest commit, not the last run to arrive.** A run asks that record three times: when it writes itself in, before its approval job starts, and after that job before anything is deployed. A run whose commit is behind the record stops. So an older commit whose CI was slow, or an old run that is run again, never reaches production, asked or not, in whatever order runs arrive and however many there are.
- **Dev only ever gets the head of `main`, so dev never goes backwards either.** A run whose commit `main` had already left behind when its CI finished is skipped whole: it shows as skipped, not failed, touches nothing and asks for nothing. Every other run asks GitHub again once it holds dev, before anything is deployed, and stops there, failed and with the reason in its summary, if `main` has moved on in between (a merge while it waited for dev, or an old run started again). Nothing is lost either way: the head's own run carries those commits. What follows from it: while the head of `main` fails CI, nothing new goes to dev until `main` is green again; and an old run started again while a newer one waits for dev can push that one out of GitHub's queue (it keeps one waiting run), so run the newest again and leave old runs alone.
- **To deploy a run's commit again** (after a failed build, say), run all its jobs again (`gh run rerun <run>`) when nobody was asked to approve it; when somebody was, start a new run instead (`gh workflow run deploy.yml --ref main`), because GitHub's review history does not say which try an approval was for and a second try of such a run stops before it deploys. Either way it goes through dev and the suite and the gate again. That works while the commit is still the head of `main`; after that, the fix is a new commit. Running single jobs again deploys nothing: the approval is asked only in the try of the run in which the plan was written, and the deploy runs only in the try in which it was approved. GitHub drops a run that nobody approves after 30 days.

On dev and on production the image is built and pushed first (`scripts/deploy/build-image.sh`), and released from that image in a second step. The build changes nothing that runs, so one that hangs is cut off after 8 minutes and tried once more, on Fly's own builder instead of Depot. The release is never tried again by itself; one that takes over 10 minutes is stopped and counts as failed, so the rollback that follows always has its time.

Nothing runs unless the repository variable `DEPLOY_ENABLED` is `true`; unset it to stop deploys. Each run's summary page says what was deployed and how it went.

| Where in GitHub's settings | What to create |
| --- | --- |
| Repository variable | `DEPLOY_ENABLED` = `true` |
| Environment `dev` | Secrets `FLY_API_TOKEN` (a deploy token for `portico-dev`: `fly tokens create deploy -a portico-dev`), `DESCOPE_PROJECT_ID` and `DESCOPE_MANAGEMENT_KEY` (the dev-only Descope project) |
| Environment `production-migration` | A required reviewer: the person who approves a migration. A migration waits here. Its own secret `FLY_API_TOKEN` for `portico-chat` |
| Environment `production` | Secret `FLY_API_TOKEN` (a deploy token for `portico-chat`) no required reviewer, and deployment branches limited to `main`. A deploy with no migration passes through here with nobody asked, and the deploy job takes the token from here |
| Label `visible` | On pull requests that change what a user sees or does |
| Branch `deploy/passed` | Nothing to create: the workflow makes it on its first run. Leave it alone, and don't delete it or put a rule on it that stops the workflow moving it forward |

The approval is only as good as the environment's settings: a required reviewer with "Prevent self-review" off (the person who merges is the one who approves), and administrators who bypass the rule skip the wait. A deploy with no migration is not approved at all: what keeps other code from production's token is that the environment `production` accepts the branch `main` alone, and whatever protects `main`. The environment `visible-change` is no longer used and can be deleted.

Why two environments: GitHub asks once for every job in an environment that has a reviewer, and the approval and the deploy are two jobs, so that a waiting approval can be withdrawn without ever cancelling a deploy. The workflow finds out which environment has the reviewer and which has none (`scripts/deploy/gate.sh`), whichever way round they are set. The deploy job is kept behind the approval by the workflow file, not by its own environment: it needs the approval job, in the same try of the run, and for a migration it checks GitHub's review history itself. That holds only for `main`'s copy of the workflow file, so `gate.sh` uses the environment without a reviewer only when GitHub says it accepts the branch `main` and no other. If both environments have a reviewer, or that one is open to other branches, GitHub itself guards the token too and asks a second time when the deploy starts; that second wait is not replaced by a newer commit.

### A branch on dev

`.github/workflows/deploy-dev-branch.yml` puts an unmerged branch on dev, to test it there and fix forward. It is started by hand, on `main`, with the branch named in an input:

```sh
gh workflow run deploy-dev-branch.yml --ref main -f branch=agent/my-fix
gh workflow run deploy-dev-branch.yml --ref main -f branch=agent/my-fix -f run_e2e=true           # and main's browser suite
gh workflow run deploy-dev-branch.yml --ref main -f branch=agent/my-fix -f allow_migration=true   # see below first
gh workflow run deploy-dev-branch.yml --ref main -f branch=main                                    # put main back on dev
```

- **Who can start it:** anyone who can push to this repository. The branch's code then runs on dev with dev's own settings and data, unreviewed, so dev's app must hold no secret that production also uses.
- **Dev only.** The file names one app (`portico-dev`) and one environment (`dev`), and no input can name another. The steps and deploy scripts that run are `main`'s, and so is `fly.dev.toml`: the branch is only what gets built. `main` through the Deploy workflow stays the only way to production.
- **Only this repository's branches.** The input is a branch name, checked out as `refs/heads/<name>` here: not a tag, a pull request or a fork.
- **Never together with a Deploy run.** Both share one concurrency group for their work on dev, so they never deploy to dev at the same time. A branch run also refuses to start while a Deploy run is queued or still busy on dev (deploy and suite); start it again afterwards. A Deploy run that only waits for its production approval, or is deploying there, does not keep dev: a branch can go on dev meanwhile.
- **Dev then runs the branch, not main.** The run's summary says which commit dev runs. The next Deploy run of `main` deploys `main` to dev before the browser suite, and checks dev's commit again when the suite has finished, so nothing reaches production on a branch build. To put `main` back sooner, run the workflow with `branch=main`.
- **Dev's data is kept.** Nothing is deleted or reset. The server refuses to start on a database written by newer code than itself, so database code decides what may go:
  - A branch whose `server/src/migrations.ts` and `server/src/db.ts` are `main`'s goes.
  - A branch that lacks a change `main` made to those files is refused. Bring `main` into the branch first.
  - A branch that changes them is refused unless `allow_migration=true`. With it, dev's volume is snapshotted first and the branch's migration runs on dev. From then until that change is merged, `main`'s code may refuse to start on dev: a Deploy run of `main` then fails at dev, puts the branch build back, and nothing reaches production. The ways back are to merge the change, or for a person to restore the snapshot the run's summary names. Use it for a migration that is about to be merged, not for an experiment.
- After the deploy the run waits for `dev.portico.chat/healthz` to answer with the branch's commit; if the deploy or that wait fails, the image that ran before is deployed again. `run_e2e=true` then runs the browser suite against dev: `main`'s copy of it, because those steps hold dev's sign-in keys and a branch's unreviewed code doesn't run next to them. A test the branch adds or changes is run with `e2e/local.sh`.

It needs no settings beyond the ones above: the `dev` environment's secrets, and `DEPLOY_ENABLED`.

### Recording a visible change

A change is visible when a user would see or do something differently: a screen, its wording, a flow, an email. Its pull request gets the label `visible` and a line naming the flows to record, `Smoke flows: join`. A change to code, tests or the deploy that leaves every screen and email as it was is not visible.

Each flow is a small file in `e2e/smoke/flows/`. The Deploy run records the named flows itself, on dev right after the suite, and keeps them for 90 days as the artifact `smoke-recording.<flows>`. To record by hand, for a pull request or when the run could not, use a computer with the repository, `ffmpeg` and the dev Descope keys (from the environment, `fleet-secret` or `~/.descope/projects.json`: see "What it needs" in `e2e/README.md`):

```sh
e2e/smoke.sh --commit <commit> join     # the run's summary page prints this line with the commit and flows filled in
```

It refuses to start unless `dev.portico.chat/healthz` reports that commit. If dev has moved on, put `main` back with the branch workflow, or record the newer commit. It writes `smoke.mp4` (H.264, phone size, a caption under each step), numbered screenshots and `steps.md` to `~/portico-smoke/<commit>/<flow>/`, never into the repository, and removes the test person's sign-in and agents from dev afterwards, as the browser suite does. See `e2e/README.md` for writing a flow and for how the recording is sent.
