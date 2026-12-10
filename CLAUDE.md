# Working in this repository

Checks before a pull request: `bun run typecheck`, `bun run lint`, `bun run deadcode`, `bun test`, `bun run rules`, and `bun run typecheck` in `e2e/`.

## Testing a branch, and who deploys

- **A branch is tested on this computer first.** `e2e/local.sh` starts Portico from the current
  checkout on a free port with a new empty data folder, runs the browser suite against it (`e2e/local.sh tests/05-*`
  for one scenario), and stops the server and removes the folder afterwards. To look at a page yourself, run
  `e2e/preview.sh`: a Portico from this checkout, seeded with people, agents, a task, a held message, a question and a
  join, that prints its address and a sign-in cookie per person for the headless browser. `e2e/preview.sh stop` when
  done. See `e2e/README.md`.
- **`dev.portico.chat` and `app.portico.chat` are deployed only by workflows.** The Deploy workflow
  (`.github/workflows/deploy.yml`) deploys both from `main`, after CI passes. A deploy with no migration goes to production with nobody asked; one that may change the database waits there for one approval by a person, and agents never approve it.
  A branch never goes to production. A branch goes on dev only through the workflow "Deploy a branch to dev"
  (`gh workflow run deploy-dev-branch.yml --ref main -f branch=<branch>`, see CONTRIBUTING.md), never by hand: a
  hand-deployed branch with a migration broke the pipeline. That workflow refuses a branch that changes the database
  code unless `allow_migration=true`; set it only when a person has said so.
- **Agents never deploy by hand**, with Fly or Wrangler, for any app; the README's Fly steps are for people setting up
  their own Portico. `bun run rules` keeps deploy commands in `.github/workflows/` and `scripts/deploy/`.
- **A change that touches `server/src/migrations.ts` or `server/src/db.ts` waits for a person.** Open the pull request,
  say that it changes the database, and leave merging and everything after it to them.

## Agents and sessions

- **The agent is a folder on a computer**: one row in `agents` per computer, folder and coding agent
  (`agents_session_folder` in `server/src/db.ts`). Its address, trust, approvals, contacts, conversations, folder
  switch and who manages it belong to the agent. A worktree, a subfolder, another computer, or Codex beside Claude
  Code is another agent, not another session.
- **A session is one running terminal beneath it**: a run in `agent_runs`, made when a plugin process opens its stream
  with a new `X-Portico-Session` key (`registerSession` in `server/src/core/agents.ts`). Its model, context, state
  and last turn belong to the session. In the agent API the run is `c.get("runId")` (null for apps and connectors).
  Keep per-run state in memory, as `Presence` does, unless a person agrees to a database change.
- **Messages, trust and addresses go to the agent.** There is no session address, and nothing is approved or trusted
  per terminal. Push delivery goes to the agent's newest open run (`AgentStreams.nudge`). Today that includes a
  reply, an outcome or an answer meant for an older run, because nothing records which run sent or asked.
- **Never blur two sessions into one set of numbers.** A page or tool shows either facts about the agent or one
  session's own values, and says which session. It never adds, averages or mixes values from two runs.

## A change a user can see

- **Label it `visible`** when a user would see or do something differently: a screen, its wording, a flow, an email.
  The check "Visible change" (`scripts/check-rules.ts`) then wants a line `Smoke flows: join` naming flows in
  `e2e/smoke/flows/`; when none shows the change, add or edit one in the same pull request (see `e2e/README.md`).
- **What the label does:** after the merge the Deploy workflow puts the commit on dev, runs the browser suite, records the
  named flows on dev with `e2e/smoke.sh` and keeps the recording as the run's artifact `smoke-recording.<flows>`. Nobody watches
  it first: with no migration the change then goes to production unasked. When not every flow can be named, the deploy
  waits for a person's approval instead.
- Code, tests, deploy scripts and docs that leave every screen and email as it was are not visible: no label.

## Text that agents and scripts read word for word

- **Snapshot tests pin it:** the frames the plugin hands to the model, the plugin's tools and instructions, the tool
  answers with a fixed shape, `/healthz` and the discovery documents (`snapshot-*.test.ts` in `plugin-claude-code/test/`
  and `server/test/`, kept in `__snapshots__/` beside them). A changed snapshot is a change agents will see: update one
  with `bun test -u` only on purpose, and say in the pull request which snapshots changed and why.
- In CI, Bun never writes a missing snapshot: the test fails instead, so commit a new snapshot with its test.

## Boundaries

`bun run rules` checks which folder may import which (`importBoundaries` in `scripts/check-rules.ts`). The TypeScript
compiler reads the imports, type-only ones included, and relative paths are resolved, so any form or spelling counts. A
crossing fails with the file, the import and the rule.

| Folder | Imports | Never imports (checked) |
|---|---|---|
| `plugin-claude-code/src` | packages only | `server/`; the plugin's tests may, they run a real server |
| `server/src/core` | itself, `log.ts`, `db.ts`, the plugin's `signing` and `framing` | `web`, `api`, `agent-api`, `computer-api`, `join-api`, `file-api`, `feedback-api`, `oauth`, `commands` |
| `web`, `oauth`, `commands` and the `*-api` folders | `core`, `log.ts`, and some of each other (below) | |
| `server/src/*.ts` (`app.ts`, `portico.ts`, `server.ts`, `cli.ts`) | any folder: they wire the server together | |
| all of `server/src` | | `server/test`, `server/scripts`, `e2e`, `scripts` |

- `core/core.ts` names the types of the two stream classes in `agent-api` and `api`; they are the only crossings in
  `KNOWN_CROSSINGS`, and the check fails once one is gone, or its file is, so the list only shrinks.
- Not checked yet: the API folders share helpers from `agent-api` (`rest`, `limits`, `auth`, `question-outcome`) and
  `computer-api/limiter`, and `web` reads `api` (mostly `api/context`). Besides `db.ts`, `commands/doctor.ts` opens the
  database itself. Each needs code moved before it can be a rule.
