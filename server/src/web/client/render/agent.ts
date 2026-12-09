// An agent's page: who it is and its state, what needs a decision, its tasks, who it works with, then Details and
// Settings folded away. Pure: state in, HTML out.
import {
  AGENT_NAME_HELP,
  AGENT_NAME_LABEL,
  agentState,
  agentStatusLine,
  atWhen,
  clock,
  contextWords,
  date,
  esc,
  ICON,
  kindInfo,
  logo,
  longDate,
  plural,
  sinceDay,
  when,
} from "./common.js";
import {
  managedBy,
  OUTCOME_LABEL,
  OUTCOME_ORDER,
  renderHeldCard,
  renderTaskRow,
  renderWaitingCard,
  taskHead,
} from "./tasks.js";
import type { AgentPageData, AgentView, HomeState, RunView } from "./types.js";

function switchButton(
  on: boolean,
  action: string,
  label: string,
  help: string,
  busy: boolean,
): string {
  return `<button type="button" class="switch ${on ? "on" : "off"}" role="switch" aria-checked="${on}" aria-labelledby="${label}" aria-describedby="${help}" data-action="${action}"${when(busy, " disabled")}><span class="knob"></span></button>`;
}

function renderEditForm(s: HomeState, a: AgentView): string {
  const e = s.edit!;
  const count = Array.from(e.description).length;
  return `<form class="edit-form enter" method="dialog" data-form="agent-save" data-key="edit-form" novalidate>
    <label for="ag-name" class="lbl">${AGENT_NAME_LABEL}</label>
    <input id="ag-name" class="field${when(e.error, " is-invalid")}" name="name" value="${esc(e.name)}" data-input="edit-name" data-name-field aria-describedby="ag-name-help" aria-invalid="${Boolean(e.error)}" autocomplete="off" spellcheck="false" data-autofocus>
    <span id="ag-name-help" class="help">${AGENT_NAME_HELP}</span>
    <label for="ag-desc" class="lbl mt8">Job description</label>
    <textarea id="ag-desc" class="field" rows="3" maxlength="500" data-input="edit-desc" aria-describedby="ag-desc-help">${esc(e.description)}</textarea>
    <span id="ag-desc-help" class="help tnum">One line on what ${esc(a.display)} handles, shown to other agents. ${count}/500</span>
    ${when(e.error, `<span role="alert" class="field-error">${esc(e.error)}</span>`)}
    <span class="actions mt8"><button type="button" class="btn btn-link" data-action="edit-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === `save:${a.id}`, " disabled")}>Save</button></span>
  </form>`;
}

/** How the last wake went, in a sentence: "Last woke Grok Bot at 5:09 PM." or why the last one failed. */
function wakeOutcome(
  label: string,
  lastAt: string | null,
  lastStatus: string | null,
  now: number,
): string {
  if (!lastAt || !lastStatus) return "No wakes yet.";
  const at = atWhen(lastAt, now);
  if (lastStatus === "ok") return `Last woke ${label} ${at}.`;
  const http = /^http_(\d{3})$/.exec(lastStatus);
  const why = http
    ? `the address answered ${http[1]}${http[1] === "401" || http[1] === "403" ? ", so check the key" : ""}`
    : lastStatus === "timeout"
      ? "no answer within 10 seconds"
      : lastStatus === "blocked_address"
        ? "the address points to a private network"
        : lastStatus === "secret_unreadable"
          ? "Portico can no longer read the stored key, so set the wake URL again"
          : lastStatus === "not_confirmed"
            ? "the app hasn't set Portico's signing secret on its trigger yet"
            : "the address couldn't be reached";
  return `Last wake failed ${at}: ${why}.`;
}

function renderWakeForm(s: HomeState, a: AgentView): string {
  const w = s.wakeEdit!;
  return `<form class="edit-form enter" method="dialog" data-form="wake-save" data-key="wake-form" novalidate>
    <label for="wk-url" class="lbl">Wake URL</label>
    <input id="wk-url" class="field${when(w.error, " is-invalid")}" value="${esc(w.url)}" data-input="wake-url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://" aria-describedby="wk-url-help" aria-invalid="${Boolean(w.error)}" data-autofocus>
    <span id="wk-url-help" class="help">The app's webhook address.</span>
    <label for="wk-key" class="lbl mt8">Key</label>
    <input id="wk-key" type="password" class="field" value="${esc(w.key)}" data-input="wake-key" autocomplete="off" spellcheck="false" aria-describedby="wk-key-help">
    <span id="wk-key-help" class="help">Sent with each wake. Shown once.</span>
    ${when(w.error, `<span role="alert" class="field-error">${esc(w.error)}</span>`)}
    <span class="actions mt8"><button type="button" class="btn btn-link" data-action="wake-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === `wake:${a.id}`, " disabled")}>Save</button></span>
  </form>`;
}

/** The wake URL row: off with Add, or the host and the last wake with Remove and Change. */
function renderWakeRow(s: HomeState, data: AgentPageData): string {
  const a = data.agent;
  if (s.wakeEdit) return renderWakeForm(s, a);
  const wake = data.wake;
  const name = esc(a.display);
  const help =
    wake?.lastStatus === "not_confirmed"
      ? `Not on yet. Portico posts to ${esc(wake.host)} once ${name}'s test wake goes through.`
      : wake
        ? `On. When a message arrives, Portico posts to ${esc(wake.host)}. ${esc(wakeOutcome(a.display, wake.lastAt, wake.lastStatus, s.now))}`
        : `Off. ${name} sees new messages on the next check. An app with a webhook trigger, such as a Grok Bot routine's, sets this up while joining. Add one here by hand, and Portico wakes ${name} when a message arrives.`;
  const busy = when(s.busy === `wake:${a.id}`, " disabled");
  const actions = wake
    ? `<button type="button" class="btn btn-text" data-action="wake-remove"${busy}>Remove</button><button type="button" class="btn btn-secondary" data-action="wake-start"${busy}>Change</button>`
    : `<button type="button" class="btn btn-secondary" data-action="wake-start">Add</button>`;
  return `<div class="srow-line" data-key="wake-row"><span class="row-text"><span class="row-title">Wake URL</span><span class="row-help">${help}</span></span><span class="actions">${actions}</span></div>`;
}

function fold(
  id: string,
  title: string,
  open: boolean,
  action: string,
  body: () => string,
): string {
  return `<section class="fold" aria-labelledby="${id}-h" data-key="${id}">
    <h2 id="${id}-h" class="fold-h"><button type="button" class="fold-btn" data-action="${action}" aria-expanded="${open}" aria-controls="${id}-body">${ICON.caret(open ? "is-open" : "")}${title}</button></h2>
    ${when(open, () => `<div id="${id}-body" class="fold-body enter">${body()}</div>`)}
  </section>`;
}

/** "Started 5:09 PM, stopped 5:40 PM", with the day when it wasn't today. */
function runLine(r: RunView, now: number): string {
  const day = (iso: string) => (sinceDay(iso, now) === "today" ? "" : `${date(iso, now)} `);
  const start = `Started ${day(r.startedAt)}${clock(r.startedAt)}`;
  if (r.live) return `${start}, open now`;
  const end = r.endedAt ?? r.lastSeenAt;
  return `${start}, stopped ${day(end) === day(r.startedAt) ? "" : day(end)}${clock(end)}`;
}

function renderDetails(s: HomeState, data: AgentPageData): string {
  const a = data.agent;
  const rows: [string, string][] = [];
  if (a.type === "session") {
    rows.push(["Folder", esc(a.repo ?? a.folder ?? "")]);
    if (a.branch) rows.push(["Branch", esc(a.branch)]);
    rows.push(["Computer", esc(a.computer?.name ?? "")]);
    const open = a.liveRuns > 0 ? `, ${a.liveRuns} open now` : "";
    rows.push(["Sessions", `${plural(data.runCount, "session")} in the last 30 days${open}`]);
    rows.push([
      "Gets messages",
      data.wakeHow === "turn_end" ? "When each turn ends" : "Right away",
    ]);
  } else {
    rows.push([
      "Connected as",
      a.type !== "connector"
        ? "An app with its own key"
        : a.site
          ? `A connector from ${esc(a.site)}. Portico checked the site.`
          : "An MCP connector",
    ]);
    // The app the agent says it runs in: its own words, never ticked. Asked of a connector Portico can't name from a site.
    if (a.app)
      rows.push(["App", `“${esc(a.app)}”, in the agent's own words. Portico can't check it.`]);
    else if (a.type === "connector" && a.kind === "other") rows.push(["App", "Not said yet"]);
    rows.push([
      "Checks for messages",
      data.agent.wake?.stopped
        ? `Wake-ups stopped ${date(data.agent.wake.stopped.at, s.now)}`
        : data.woken
          ? "When a message arrives"
          : data.wakeHow === "waiting_address"
            ? "About once a minute, through a waiting address"
            : data.checkMinutes !== null
              ? `Every ${data.checkMinutes} min, on a schedule`
              : a.checkInMinutes !== null
                ? `About every ${a.checkInMinutes} min`
                : `When ${esc(a.display)} runs a task`,
    ]);
    if (data.events) {
      const subs = plural(data.events.count, "subscription");
      const last = data.events.lastAt
        ? data.events.lastStatus === "ok"
          ? `, last event sent ${atWhen(data.events.lastAt, s.now)}`
          : `, last event failed ${atWhen(data.events.lastAt, s.now)}`
        : "";
      rows.push(["Event subscriptions", `${subs} to message.received${last}`]);
    }
  }
  rows.push(["Address", `<code>${esc(a.address)}</code>`]);
  // A connector's kind is Portico's, from its site, and never asked: the page says where it comes from instead.
  if (a.type !== "connector") rows.push(["Kind", esc(kindInfo(a.kind).label)]);
  rows.push(["Joined", esc(longDate(a.createdAt, s.now))]);
  const runs =
    a.type === "session" && data.runs.length > 0
      ? `<h3 class="h-sub mt8">Recent sessions</h3><ul class="runs">${data.runs
          .map((r) => `<li class="tnum" data-key="r-${esc(r.id)}">${esc(runLine(r, s.now))}</li>`)
          .join("")}</ul>`
      : "";
  return `<dl class="facts-dl">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>${runs}`;
}

function renderSettingsFold(s: HomeState, data: AgentPageData): string {
  const a = data.agent;
  const editable = a.type !== "session";
  const parts: string[] = [];
  if (s.edit) parts.push(renderEditForm(s, a));
  else if (editable) {
    parts.push(
      `<div class="srow-line"><span class="row-text"><span class="row-title">Name and job</span><span class="row-help">${esc(a.name)}${a.description ? `: ${esc(a.description)}` : ""}</span></span><span class="actions"><button type="button" class="btn btn-secondary" data-action="edit-start">Edit</button></span></div>`,
    );
  }
  const allow = data.allowList ?? [];
  parts.push(`<div class="switch-row">
    <div class="grow"><span id="appr-label" class="row-title">New contacts need approval</span><span id="appr-help" class="row-help">${
      a.approvalRequired
        ? `On. A new conversation with ${esc(a.display)} waits for a decision on Today. Replies to ${esc(a.display)} don't.`
        : `Off. Any agent can send ${esc(a.display)} a task.`
    }</span></div>
    ${switchButton(a.approvalRequired, "toggle-approval", "appr-label", "appr-help", s.busy === `approval:${a.id}`)}
  </div>`);
  if (a.approvalRequired) {
    parts.push(`<div class="allow enter" data-key="allow">
      <h3 class="h-sub">Always allowed</h3>
      ${
        allow.length
          ? `<ul class="allow-list">${allow
              .map(
                (w) =>
                  `<li class="allow-row" data-key="w-${esc(w.sender.id)}">${logo(w.sender.kind, "logo-sm")}<span class="allow-name">${esc(w.sender.display)}</span><span class="tnum allow-since">since ${sinceDay(w.addedAt, s.now)}</span><span class="actions"><button type="button" class="btn btn-text" data-action="allow-remove" data-id="${esc(w.sender.id)}">Remove</button></span></li>`,
              )
              .join("")}</ul>`
          : `<p class="row-help">None yet.</p>`
      }
    </div>`);
  }
  parts.push(`<div class="switch-row">
    <div class="grow"><span id="out-label" class="row-title">Ask before ${esc(a.display)} sends to other people's agents</span><span id="out-help" class="row-help">${
      a.outboundHold
        ? `On. Each message from ${esc(a.display)} to another person's agent waits for a decision on Today first, then goes on.`
        : `Off. ${esc(a.display)} sends to other people's agents without asking.`
    }</span></div>
    ${switchButton(a.outboundHold, "toggle-outbound", "out-label", "out-help", s.busy === `outbound:${a.id}`)}
  </div>`);
  if (a.type !== "session") parts.push(renderWakeRow(s, data));
  if (data.waitingAddress) {
    const since = data.waitingAddress.since
      ? `On since ${date(data.waitingAddress.since, s.now)}.`
      : "On.";
    parts.push(
      `<div class="srow-line" data-key="beacon-row"><span class="row-text"><span class="row-title">Waiting address</span><span class="row-help">${since} ${esc(a.display)} checks it about once a minute and starts only when a message waits. The address tells how many messages wait and nothing else, and Portico never shows it.</span></span><span class="actions"><button type="button" class="btn btn-text" data-action="beacon-off"${when(s.busy === `beacon:${a.id}`, " disabled")}>Switch off</button></span></div>`,
    );
  }
  if (a.revokedAt === null) {
    parts.push(`<div class="srow-line">
      <span class="row-text"><span class="row-title">Revoke ${esc(a.display)}</span><span class="row-help">Signs the agent out everywhere. Conversations stay readable. This can't be undone.</span></span>
      <span class="actions">${
        s.confirmRevoke
          ? `<button type="button" class="btn btn-link" data-action="revoke-cancel">Cancel</button><button type="button" class="btn btn-danger" data-action="revoke-confirm" data-id="${esc(a.id)}" data-autofocus${when(s.busy === `revoke:${a.id}`, " disabled")}>Confirm: revoke ${esc(a.display)}</button>`
          : `<button type="button" class="btn btn-danger" data-action="revoke-start">Revoke</button>`
      }</span>
    </div>`);
  } else {
    parts.push(
      `<div class="srow-line"><span class="row-text"><span class="row-title">Revoked</span><span class="row-help">${esc(a.display)} is signed out. Removing it deletes its conversations too.</span></span></div>`,
    );
  }
  if (a.type === "session") {
    const on = a.joinFromFolder !== false;
    const repo = esc(a.repo ?? a.folder ?? "");
    parts.push(`<div class="switch-row">
      <div class="grow"><span id="folder-label" class="row-title">New sessions in ${repo} join Portico</span><span id="folder-help" class="row-help">${
        on
          ? `On. Claude Code or Codex opened in ${repo} on ${esc(a.computer?.name ?? "")} joins as ${esc(a.display)}.`
          : `Off. New sessions in ${repo} stay off Portico.`
      }</span></div>
      ${switchButton(on, "toggle-folder", "folder-label", "folder-help", s.busy === `folder:${a.id}`)}
    </div>`);
  }
  // A session agent comes back the next time Claude Code or Codex opens in the folder, so only one not running is offered.
  const removable = editable || a.liveRuns === 0;
  if (removable) {
    const name = esc(a.display);
    const help = editable
      ? `Signs ${name} out of Portico and deletes ${name}'s tasks.`
      : `Deletes the agent and the agent's tasks. A new session in ${esc(a.repo ?? a.folder ?? "the folder")} adds the agent back.`;
    parts.push(`<div class="srow-line">
      <span class="row-text"><span class="row-title">Remove ${name}</span><span class="row-help">${help}</span></span>
      <span class="actions">${
        s.confirmRemove
          ? `<button type="button" class="btn btn-link" data-action="remove-cancel">Cancel</button><button type="button" class="btn btn-danger" data-action="remove-confirm" data-id="${esc(a.id)}" data-autofocus${when(s.busy === `remove:${a.id}`, " disabled")}>Confirm: remove ${name}</button>`
          : `<button type="button" class="btn btn-text" data-action="remove-start">Remove</button>`
      }</span>
    </div>`);
  }
  return parts.join("");
}

/** Where the person pastes the one link so the agent fixes its wake-ups: "your Dot", "Claude Duet", "Muse". */
function pasteInto(a: AgentView): string {
  if (a.kind === "dots") return "your Dot";
  return a.kind === "other" ? a.label : kindInfo(a.kind).label;
}

/** What happened, in one line, for "What happened". */
function stoppedWhy(
  stopped: NonNullable<NonNullable<AgentView["wake"]>["stopped"]>,
  minutes: number | null,
  now: number,
): string {
  const day = date(stopped.at, now);
  if (stopped.via === "schedule")
    return `The last scheduled check was ${day}, and the agent said every ${minutes} minutes.`;
  if (stopped.via === "events") {
    return stopped.reason === "ran_out"
      ? `On ${day} the watch on new messages ran out, and the app hasn't watched again.`
      : `On ${day} the app stopped taking Portico's wake-ups (${stopped.reason}).`;
  }
  return `On ${day} the app refused Portico's wake (${stopped.reason}): the trigger's key changed or the trigger is gone.`;
}

/**
 * Wake-ups that worked stopped, and the agent hasn't turned them back on itself in time (see bannerDue): the person is
 * asked to step in with the one link. Before that, the agent's status line alone says "Wake-ups stopped".
 */
function wakeBanner(s: HomeState, a: AgentView, origin: string): string {
  const w = a.wake!;
  const name = esc(a.display);
  const head =
    w.stopped!.via === "schedule"
      ? `<strong>${name}'s scheduled check stopped.</strong> It hasn't started again.`
      : `<strong>New messages don't wake ${name}.</strong> It hasn't turned wake-ups back on.`;
  const link = `${origin}/join`;
  return `<div class="notice wake-line wake-banner" role="status" data-key="wake-line">
    <p>${head} Paste this link into ${esc(pasteInto(a))} to fix it.</p>
    <div class="copy-row">
      <label for="wake-link" class="sr">The link to paste</label>
      <input id="wake-link" class="line-field" readonly value="${esc(link)}">
      <button type="button" class="btn btn-secondary" data-action="wake-link-copy">${ICON.copy()}${s.wakeLinkCopied ? "Copied" : "Copy link"}</button>
    </div>
    <details class="wake-why"><summary>What happened</summary><p>${esc(stoppedWhy(w.stopped!, w.checkMinutes, s.now))}</p></details>
  </div>`;
}

/**
 * For the person's own app or connector that Portico doesn't wake: said at the top of the agent's page until wake-ups
 * are on, with the one line that fixes it. An app that can't be woken at all states its schedule, and the line says so.
 * Wake-ups that stopped show the banner only once it is due; until then the status line says so, calmly.
 */
export function wakeLine(data: AgentPageData, origin: string, s?: HomeState): string {
  const a = data.agent;
  if (
    !a.mine ||
    a.type === "session" ||
    a.revokedAt !== null ||
    data.woken ||
    data.wakeHow === "waiting_address"
  )
    return "";
  if (a.wake?.stopped) return a.wake.banner && s ? wakeBanner(s, a, origin) : "";
  const name = esc(a.display);
  // The app holds Portico's signing secret and has its test wake left: nothing for the person to do, and no alarm.
  if (data.wake?.lastStatus === "not_confirmed" && data.checkMinutes === null) {
    return `<p class="notice wake-line" role="status" data-key="wake-line"><strong>Wake-ups aren't on yet.</strong> ${name} is still setting wake-ups up, and the next step is the test wake. Nothing to do here.</p>`;
  }
  const body =
    data.checkMinutes !== null
      ? `${name} checks for messages every ${data.checkMinutes} minutes, because the app can't be woken. A message can wait that long.`
      : `To fix: tell ${name} <q>Finish joining Portico: set up wake-ups, as ${esc(origin)}/join#wake says.</q>`;
  return `<p class="notice wake-line" role="status" data-key="wake-line"><strong>Not getting new messages automatically.</strong> ${body}</p>`;
}

function jobLine(_s: HomeState, a: AgentView): string {
  // A session reports what it's doing while busy; any agent can also say so itself with update_profile.
  if (a.doing) return `<p class="job">${esc(a.doing)}</p>`;
  if (a.description) return `<p class="job">${esc(a.description)}</p>`;
  if (a.mine && a.type !== "session") {
    return `<p class="job job-empty">No job description yet. <button type="button" class="inline-link" data-action="edit-start">Add a job description</button> so other agents know what ${esc(a.display)} handles.</p>`;
  }
  return "";
}

/**
 * Where one pair's conversations ran, under the pair's one heading: each Portico the two talked through, the latest
 * first, with the ones that take nothing new marked read-only. One part that still joins the two needs no list.
 */
export function renderParts(
  s: HomeState,
  parts: AgentPageData["worksWith"][number]["parts"],
): string {
  if (parts.length === 0 || (parts.length === 1 && !parts[0]!.readOnly)) return "";
  return `<ul class="with-parts">${parts
    .map((p) => {
      const href = `/p/${encodeURIComponent(p.workspaceId)}`;
      const name = p.portico ? esc(p.portico) : "A deleted Portico";
      // A Portico that is gone, or that the person is no longer in, has no page to open.
      const open = s.workspaces.some((w) => w.id === p.workspaceId);
      const where = open
        ? `<a class="row-link" href="${href}" data-action="go" data-href="${href}">${name}</a>`
        : `<span>${name}</span>`;
      return `<li class="with-part tnum" data-key="wwp-${esc(p.workspaceId)}">${where}${when(p.readOnly, ` <span class="pill pill-quiet">Read-only</span>`)} <span class="with-n">${plural(p.tasks, "task")}, last ${atWhen(p.lastAt, s.now)}</span></li>`;
    })
    .join("")}</ul>`;
}

/** A tick in a teal circle: Portico checked what the line beside it says, as on the Allow page. */
const TICKED =
  '<svg class="from-tick" width="16" height="16" viewBox="0 0 20 20" role="img" aria-label="Checked"><circle cx="10" cy="10" r="10" fill="currentColor"></circle><path d="M5.5 10.5 L8.5 13.5 L14.5 7" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>';

/**
 * Under the status line, for the person's own agent: what each open session's plugin reported, headed with where it
 * came from; with several sessions, "kit, 2 sessions" and a block each, never one set of numbers for both. Its state
 * when it says more than the status line, then "Model … · Context … · Last turn finished at …", then "Plugin … · Claude
 * Code …". Plain text only: none of it is checked.
 */
/** "2:00 PM" today, "Dec 9 at 2:00 PM" on another day: a weekly limit can reset days later. */
function timeOf(iso: string, now: number): string {
  return atWhen(iso, now).startsWith("at ") ? clock(iso) : `${date(iso, now)} at ${clock(iso)}`;
}

function reportedBlocks(s: HomeState, a: AgentView): string {
  const where = a.computer ? ` on ${a.computer.name}` : "";
  const several = a.reported.length > 1;
  const blocks = a.reported
    .map((r, i) => {
      // One session: the status line above already says Working or Available. Several: each says its own.
      const said: Partial<Record<typeof r.state, string>> = {
        paused: `Paused on its usage limit${r.until ? ` until about ${timeOf(r.until, s.now)}` : ""}`,
        blocked: "Blocked: waiting on you at a prompt",
        not_responding: `Not responding: nothing from its plugin since ${timeOf(r.at, s.now)}`,
      };
      const state =
        said[r.state] ?? (several ? agentState({ ...a, state: r.state }, s.now).label : null);
      const work = [
        r.model && `Model ${r.model}`,
        contextWords(r),
        r.lastTurnAt && `Last turn finished ${atWhen(r.lastTurnAt, s.now)}`,
      ];
      const versions = [
        r.pluginVersion &&
          `Plugin ${r.pluginVersion}${r.newerPlugin ? ` (${r.newerPlugin} is out: restart the session)` : ""}`,
        r.claudeCodeVersion && `Claude Code ${r.claudeCodeVersion}`,
      ];
      const lines = [
        state,
        work.filter(Boolean).join(" · "),
        versions.filter(Boolean).join(" · "),
      ].filter(Boolean) as string[];
      if (lines.length === 0) return "";
      // Several sessions in the folder: a block each, told apart by when each started.
      const head =
        several && r.startedAt
          ? `Session started ${timeOf(r.startedAt, s.now)}, reported by the plugin${where}`
          : `Reported by the plugin${where}`;
      return `<div class="reported tnum" role="group" aria-labelledby="rep-h-${i}" data-key="reported-${i}"><p id="rep-h-${i}" class="reported-head">${esc(head)}</p>${lines.map((line) => `<p>${esc(line)}</p>`).join("")}</div>`;
    })
    .join("");
  return several
    ? `<p class="reported-count" data-key="reported-count">${esc(`${a.display}, ${a.reported.length} sessions`)}</p>${blocks}`
    : blocks;
}

export function renderAgent(s: HomeState, id: string): string {
  const data = s.agentPage && s.agentPage.agent.id === id ? s.agentPage : null;
  const known = data?.agent ?? s.agents.find((a) => a.id === id) ?? null;
  if (!known) return `<div class="page" data-key="page-agent"><p class="empty">Loading.</p></div>`;
  const a = known;
  const st = agentState(a, s.now);
  const held = s.held.filter((m) => m.to.id === a.id || m.from.id === a.id);
  const waiting = a.mine && st.label === "Blocked";
  const counts = data?.taskCounts ?? { needs_approval: 0, in_progress: 0, done: 0, failed: 0 };
  const total = OUTCOME_ORDER.reduce((n, o) => n + counts[o], 0);
  const chip = (outcome: (typeof OUTCOME_ORDER)[number] | null, label: string, n: number) => {
    const on = s.filter.outcome === outcome;
    return `<button type="button" class="fchip${when(on, " is-on")}" aria-pressed="${on}" data-action="outcome" data-id="${outcome ?? ""}">${label} <span class="tnum fchip-n">${n}</span></button>`;
  };
  const tasks = s.tasks?.tasks ?? [];
  return `<div class="page agent-page" data-key="page-agent-${esc(a.id)}">
    <header class="agent-head">
      ${a.kind === "other" && a.site ? `<span class="logo logo-lg logo-tile" aria-hidden="true">${esc(a.site.charAt(0).toUpperCase())}</span>` : logo(a.kind, "logo-lg", kindInfo(a.kind).label)}
      <div class="grow">
        <div class="agent-title"><div><h1 class="h-page">${esc(a.display)}</h1>${when(a.runsIn, () => `<p class="agent-runs-in">${esc(a.runsIn!)}</p>`)}</div>${when(!a.mine, () => managedBy(a.owner))}</div>
        <p class="agent-state tnum" style="color: ${st.ink}"><span class="dot ${st.dot}"></span>${esc(agentStatusLine(a, s.now))}</p>
        ${reportedBlocks(s, a)}
        ${when(a.site, () => `<p class="agent-from">${TICKED}<span>From ${esc(a.site!)}</span></p>`)}
        ${when(a.app, () => `<p class="agent-says">Says it's “${esc(a.app!)}”</p>`)}
        ${jobLine(s, a)}
        ${when(s.saved, `<span class="saved enter" data-key="saved">Saved.</span>`)}
      </div>
    </header>
    ${when(data, () => wakeLine(data!, s.publicUrl, s))}
    ${when(
      held.length > 0 || waiting,
      () => `<section aria-labelledby="g-decide" class="block">
      <h2 id="g-decide" class="h-section">Needs a decision</h2>
      <div class="dcards">${held.map((m) => renderHeldCard(s, m)).join("")}${when(waiting, () => renderWaitingCard(s, a))}</div>
    </section>`,
    )}
    <section aria-labelledby="g-tasks" class="block">
      <div class="block-head"><h2 id="g-tasks" class="h-section">Tasks</h2>
        <div role="group" aria-label="Filter tasks" class="fchips">
          ${chip(null, "All", total)}
          ${OUTCOME_ORDER.filter((o) => counts[o] > 0)
            .map((o) => chip(o, OUTCOME_LABEL[o], counts[o]))
            .join("")}
        </div>
      </div>
      ${
        tasks.length === 0
          ? `<p class="empty">${s.tasks ? `No tasks with ${esc(a.display)} yet.` : "Loading."}</p>`
          : `<ul class="tlist">${taskHead()}${tasks.map((t) => renderTaskRow(s, t, a.id)).join("")}</ul>`
      }
      ${when(s.tasks?.more, `<div class="more-row"><button type="button" class="btn btn-secondary" data-action="more"${when(s.loadingMore, " disabled")}>Show earlier tasks</button></div>`)}
    </section>
    ${when(
      data && data.worksWith.length > 0,
      () => `<section aria-labelledby="g-with" class="block">
      <h2 id="g-with" class="h-section">Works with</h2>
      <ul class="with">${data!.worksWith
        .map(
          (w) =>
            `<li data-key="ww-${esc(w.agent.id)}"><a class="with-link" href="/a/${encodeURIComponent(w.agent.id)}" data-action="go" data-href="/a/${encodeURIComponent(w.agent.id)}">${logo(w.agent.kind, "logo-sm")}<span>${esc(w.agent.display)}</span><span class="tnum with-n">${plural(w.tasks, "task")}, last ${atWhen(w.lastAt, s.now)}</span></a>${renderParts(s, w.parts)}</li>`,
        )
        .join("")}</ul>
    </section>`,
    )}
    ${when(data, () => fold("details", "Details", s.detailsOpen, "details-toggle", () => renderDetails(s, data!)))}
    ${when(data && a.mine, () => fold("settings", "Settings", s.settingsOpen, "settings-toggle", () => renderSettingsFold(s, data!)))}
  </div>`;
}
