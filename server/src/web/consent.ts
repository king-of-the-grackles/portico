import { type Context, Hono } from "hono";
import { html } from "hono/html";
import type { PersonEnv } from "../api/context";
import { questionCard } from "../api/questions";
import { personViews } from "../api/views";
import {
  appLabel,
  consentWords,
  JOIN_WORDS,
  newAgentWords,
  quote,
  utcDay,
} from "../core/consent-words";
import { computerSlug } from "../core/computers";
import { type ConsentView, isJoin } from "../core/consents";
import type { Core } from "../core/core";
import { defang, fileSize } from "../core/framing";
import { LIMITS } from "../core/limits";
import { HANDLE_MAX, HANDLE_MIN } from "../core/people";
import type { Message, Person } from "../core/types";
import { accountSignInCard, DESCOPE_SCRIPT, hasOwnName, SIGN_IN_CSP } from "./account";
import { agentNameField, type Html, narrowPage, utcClock } from "./layout";
import { localSignInCard } from "./sign-in";

/**
 * The first step for an agent that isn't connected to Portico yet, one line per app: what a person does to start a
 * join of their own. Shown on a join's page, and when a request has run out.
 */
function connectSteps(publicUrl: string): Html {
  return html`<details class="stuck"><summary>How does an agent ask to join?</summary>
<ul>
<li><strong>Claude Code:</strong> say <code>Join Portico at ${publicUrl}</code> in a session. Claude Code follows the steps at <a href="/join">${publicUrl}/join</a>, then shows a link to a page like this one.</li>
<li><strong>Codex:</strong> say the same sentence in a Codex conversation.</li>
<li><strong>An app agent, such as Muse or Grok Bot:</strong> say the same sentence in a chat with the agent.</li>
<li><strong>A connector, such as ChatGPT or Claude Duet:</strong> add <code>${publicUrl}/mcp</code> in the app's settings for connectors or MCP servers. A connector asks on a separate Portico page.</li>
</ul>
<p>An agent shows a fresh link when asked for the same thing again.</p></details>`;
}

/** "in 15 minutes": how long until a request runs out. The browser keeps the words current. */
function expiresIn(at: string, now: Date = new Date()): Html {
  const minutes = Math.ceil((new Date(at).getTime() - now.getTime()) / 60_000);
  const words = minutes <= 0 ? "now" : minutes === 1 ? "in 1 minute" : `in ${minutes} minutes`;
  return html`<span data-expires-in="${at}">${words}</span>`;
}

/** "Signed in as …", with a way to answer as someone else: a join belongs to whoever is signed in. */
function signedInAs(me: Person, back: string): Html {
  return html`<form method="dialog" data-api="DELETE /api/session" data-next="${back}"><p class="help">Signed in as ${me.email ?? me.name}. <button type="submit" class="btn btn-link">Sign out</button></p></form>`;
}

/** The full-width button that ends every page after an answer. */
const GO_HOME = html`<div class="actions actions-one"><a class="btn btn-primary" href="/">Go to Portico</a></div>`;

/**
 * The consent page, /c/<id>, a held message's page, /held/<id>, and a question's page, /q/<id>: where a person answers what an agent asked, or
 * decides a message held for one of the person's agents. One page does everything a person needs for it: signing in
 * (the browser comes back here), a handle the first time, and Allow or Don't allow. What an agent of the person's asked
 * is done at Allow. A join isn't: after Allow the page shows the person a code, and the computer or agent that asked
 * joins only once the person has given it that code. What the page says is Portico's own; anything an agent supplied
 * shows as a quote. An address that names nothing, or something that is someone else's, gets one answer.
 */
export function consentPages(core: Core): Hono<PersonEnv> {
  const route = new Hono<PersonEnv>();
  const publicUrl = () => core.settings.publicUrl();

  /** Signed out: the same page for every address, whatever is or isn't behind it. */
  const signInFirst = (c: Context<PersonEnv>, back: string) => {
    const lead = "Sign in to see what your agent asked.";
    if (core.accountSignIn) {
      return narrowPage(c, {
        title: "Sign in to continue",
        csp: SIGN_IN_CSP,
        data: { next: back },
        scripts: [DESCOPE_SCRIPT, "base-sign-in.js"],
        main: html`<div><h1>Sign in to continue</h1><p class="lead">${lead} New here? Signing in creates your account.</p></div>
${accountSignInCard(core.accountSignIn)}`,
      });
    }
    return narrowPage(c, {
      title: "Sign in to continue",
      scripts: ["forms.js", "passkey.js"],
      main: html`<div><h1>Sign in to continue</h1><p class="lead">${lead}</p></div>
${localSignInCard(back)}
<p class="help">No account yet? Ask the person who runs this Portico server for an invite link.</p>`,
    });
  };

  const gone = (c: Context<PersonEnv>) =>
    narrowPage(c, {
      title: "Nothing to answer here",
      status: 404,
      main: html`<div><h1>Nothing to answer here</h1><p class="lead">This request ran out or was already answered. Ask your agent for a new link.</p></div>
${GO_HOME}`,
    });

  const waitingForOwner = (c: Context<PersonEnv>) =>
    narrowPage(c, {
      title: "Waiting for approval",
      status: 403,
      main: html`<div><h1>Waiting for approval</h1><p class="lead">The owner of this Portico server has to approve your account first.</p></div>`,
    });

  /** A tick in a circle, above the heading of a page that says a join worked. Decoration: the heading says it. */
  const DONE_MARK = html`<svg class="done-mark" viewBox="0 0 24 24" width="32" height="32" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="11" fill="currentColor"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const answered = (c: Context<PersonEnv>, me: Person, view: ConsentView) => {
    const { request, workspace } = view;
    const place = workspace ? `the Portico ${quote(workspace.name)}` : "the Portico";
    if (request.detail.removed) {
      const title = `${request.detail.removed} was removed`;
      return narrowPage(c, {
        title,
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box"><h1>${title}</h1><p>Its access is stopped, and any agents there are signed out.</p>${GO_HOME}</div>`,
      });
    }
    if (request.status === "denied") {
      // A refused new key: if the person didn't start it, a copy of the token did, so the page offers the step that
      // stops that copy. Remove for a computer; for an app agent, its page, where Revoke signs it out.
      const rekey = request.detail.rekey;
      const computer = rekey?.computerId ? core.computers.get(rekey.computerId) : null;
      const agent = rekey?.agentId ? core.agents.get(rekey.agentId) : null;
      const copy = (name: string) =>
        `Didn't start this? Then someone may have a copy of ${name}'s access.`;
      const next =
        computer && computer.ownerId === me.id
          ? html`<p>${copy(computer.name)} Remove ${computer.name} to stop it.</p>
<div class="answers"><a class="btn btn-danger" href="/c/${request.id}?remove">Remove this computer</a><a class="btn btn-primary" href="/">Go to Portico</a></div>`
          : agent && agent.ownerId === me.id && agent.revokedAt === null
            ? html`<p>${copy(agent.name)} <a href="/a/${agent.id}">Sign it out</a> to stop it.</p>${GO_HOME}`
            : GO_HOME;
      return narrowPage(c, {
        title: "Not allowed",
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box"><h1>Not allowed</h1><p>Nothing changed.</p>
${next}</div>`,
      });
    }
    if (request.status === "expired" && request.detail.claim && request.decidedBy !== null) {
      // A claim join the person allowed whose agent never came for its token: nothing joined.
      const name = request.name ?? "The agent";
      return narrowPage(c, {
        title: JOIN_WORDS.notConnected(name),
        status: 410,
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box"><h1>${JOIN_WORDS.notConnected(name)}</h1><p>${JOIN_WORDS.notConnectedBody(name)}</p>${GO_HOME}</div>`,
      });
    }
    if (request.status === "expired") {
      return narrowPage(c, {
        title: "This request ran out",
        status: 410,
        scripts: ["forms.js"],
        main: html`<div><h1>This request ran out</h1><p class="lead">Nothing changed. Ask your agent for a new link.</p></div>
<div class="ask">${connectSteps(publicUrl())}</div>
${signedInAs(me, `/c/${request.id}`)}`,
      });
    }
    let done: Html = html`Done.`;
    let more: Html = html``;
    // A join ends on a page of its own: a heading that names what joined (or got its new key), what happens next, and
    // where to go. Only a computer's join asks something there: an app agent was confirmed by its Allow.
    let title = "Allowed";
    let after: Html = html``;
    // Where to go next. While a computer's page asks its question, the answers come first.
    let home: Html = GO_HOME;
    const rekey = request.detail.rekey !== undefined;
    switch (request.kind) {
      case "computer": {
        const computer = request.computerId ? core.computers.get(request.computerId) : null;
        const name = computer?.name ?? request.name ?? "The computer";
        if (rekey) {
          // A new key joins nothing: the computer was already there, and was vouched for, or not, when it joined.
          title = `${name} has its new key`;
          done = html`Its agents and history are unchanged.`;
          break;
        }
        title = `${name} joined`;
        done = html`Each Claude Code or Codex session on ${name} now shows up as one of your agents.`;
        if (computer && computer.ownerId === me.id) {
          // Three answers: Always allow (the computer's switch, as in Settings), Ask me about each new agent (what
          // happens anyway, so only the page remembers it), or This wasn't me, which leads to Remove. Once answered,
          // the page says what holds now.
          const change = html`<a href="/settings#computers">Change this in Settings</a>`;
          if (!computer.unproven)
            more = html`<p>Messages from its agents go out without asking you first. ${change}</p>`;
          else if (request.detail.askEach)
            more = html`<p>You're asked before the first message from each new agent on ${computer.name} goes out. ${change}</p>`;
          else {
            const answer = (call: string, label: string, kind: string) =>
              html`<form method="dialog" data-api="${call}" data-next="/c/${request.id}"><button type="submit" class="btn ${kind}">${label}</button><p class="notice notice-error" data-error role="alert" hidden></p></form>`;
            home = html``;
            more = html`<div class="vouch vouch-col"><span class="row-text"><strong>Did you start this on ${computer.name}?</strong><span class="help">Always allow lets its agents send messages without asking you first.</span></span>
<div class="answers">${answer(`PUT /api/computers/${computer.id}/always-allow`, "Always allow", "btn-primary")}${answer(`PUT /api/consents/${request.id}/ask-each`, "Ask me about each new agent", "btn-plain")}</div>
<p class="later">You can change this later in Settings.</p></div>
<p class="wasnt-me"><a class="btn btn-out" href="/c/${request.id}?remove">This wasn't me, remove it</a></p>`;
          }
        }
        break;
      }
      case "agent": {
        const name = view.agent?.name ?? request.name ?? "The agent";
        if (rekey) {
          title = `${name} has its new key`;
          done = html`Its history is unchanged.`;
          break;
        }
        title = `${name} joined`;
        done = html`${JOIN_WORDS.connected(name, workspace ? `, in ${place}` : "")}`;
        if (view.agent) {
          if (view.agent.ownerId === me.id && view.agent.revokedAt === null && view.agent.unproven)
            more = html`<p>${JOIN_WORDS.askedFirst(name)}</p>`;
          after = html`<p class="help">Not yours? <a href="/a/${view.agent.id}">Sign it out</a>.</p>`;
        }
        break;
      }
      case "enter": {
        const mine = workspace ? core.workspaces.agentsOf(workspace.id, me.id).length : 0;
        done = html`${me.name} is in ${place} now, with ${mine === 1 ? "1 agent" : `${mine} agents`}. The share link is used up. The owner of the Portico is told who came in.`;
        if (workspace)
          more = html`<p class="help"><a href="/p/${workspace.id}">Open the Portico</a></p>`;
        break;
      }
      case "add_agent":
        done = html`The agent ${quote(view.subject ? core.agents.nameFor(view.subject, me.id) : "agent")} is in ${place} now.`;
        if (workspace)
          more = html`<p class="help"><a href="/p/${workspace.id}">Open the Portico</a></p>`;
        break;
      case "admit_agent":
        done = html`The agent ${quote(view.subject ? core.agents.addressFor(view.subject, me.id) : "agent")} is in ${place} now.`;
        if (workspace)
          more = html`<p class="help"><a href="/p/${workspace.id}">Open the Portico</a>, where the owner takes any agent or person out in one step.</p>`;
        break;
      case "share": {
        const shareId = request.result?.shareId;
        const share = shareId ? core.shares.get(shareId) : null;
        const secret = share ? core.shares.secretFor(me.id, share.id) : null;
        const emailed = share?.email ? core.mail.sends(share.id) > 0 && core.mail.enabled : false;
        done = html`A share link for ${place} is ready. ${
          share?.email
            ? emailed
              ? html`Portico emailed the link to ${quote(share.email)}, and only an account with that address can use the link.`
              : html`No email went out, so hand the link to ${quote(share.email)}: only an account with that address can use the link.`
            : "Hand the link to the person to bring in."
        } The link lets one person in, once, within ${LIMITS.shareDays} days. ${me.name} is told who came in.`;
        if (secret) {
          more = html`<label for="sh-link" class="lbl">Share link</label><input id="sh-link" class="field" readonly value="${publicUrl()}/share#${secret}">
<p class="help">That person pastes the link into a chat with an agent. The agent that asked has the link too.</p>${workspace ? html`<p class="help"><a href="/p/${workspace.id}">Open the Portico</a></p>` : ""}`;
        }
        break;
      }
      case "create":
        done = html`${place.charAt(0).toUpperCase()}${place.slice(1)} is made.`;
        if (workspace)
          more = html`<p class="help"><a href="/p/${workspace.id}">Open the Portico</a></p>`;
        break;
      case "remove_agent":
        done = html`The agent ${quote(view.subject ? core.agents.nameFor(view.subject, me.id) : "agent")} is out of ${place}.`;
        break;
      case "rename":
        done = html`The Portico is now named ${quote(workspace?.name ?? "")}.`;
        break;
      case "remove_person":
        done = html`${view.target?.name ?? "That person"} is out of ${place}, with every agent ${view.target?.name ?? "that person"} had there.`;
        break;
      case "delete":
        done = html`${place.charAt(0).toUpperCase()}${place.slice(1)} is deleted.`;
        break;
    }
    if (isJoin(request.kind)) {
      return narrowPage(c, {
        title,
        referrer: "no-referrer",
        // The vouch box is a form the page's script sends, with its own styles.
        scripts: ["forms.js"],
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box done-card">${DONE_MARK}<h1>${title}</h1><p>${done}</p>
${more}
${home}
${after}</div>`,
      });
    }
    return narrowPage(c, {
      title,
      referrer: "no-referrer",
      // The vouch box is a form the page's script sends, with its own styles.
      scripts: ["forms.js"],
      styles: ["onboarding.css"],
      main: html`<div><h1>${title}</h1><p class="lead">${done}</p></div>
${more}
${GO_HOME}`,
    });
  };

  /**
   * `/c/<id>?remove`: Remove, asked once more, for the computer a join brought (from "This wasn't me") or a refused new
   * key named. Only for the person the computer belongs to, and only from those two pages; otherwise null.
   */
  const removePage = (c: Context<PersonEnv>, me: Person, view: ConsentView) => {
    const { request } = view;
    const offered =
      request.status === "approved"
        ? request.detail.rekey === undefined
        : request.status === "denied" && request.detail.rekey !== undefined;
    const id =
      request.kind === "computer" && offered
        ? (request.computerId ?? request.detail.rekey?.computerId)
        : null;
    const computer = id ? core.computers.get(id) : null;
    if (!computer || computer.ownerId !== me.id) return null;
    const ran = core.agents.all().some((agent) => agent.computerId === computer.id);
    return narrowPage(c, {
      title: `Remove ${computer.name}?`,
      referrer: "no-referrer",
      scripts: ["forms.js"],
      styles: ["onboarding.css"],
      main: html`<form class="ask one-box" method="dialog" data-api="DELETE /api/consents/${request.id}/computer" novalidate>
<h1>Remove ${computer.name}?</h1>
<p>${ran ? "Its access stops now. Its agents are signed out, and their conversations deleted." : "Its access stops now. No agent has run there yet."}</p>
<p class="quiet">To use ${computer.name} with Portico again, run the join there.</p>
<p class="notice notice-error" data-error role="alert" hidden></p>
<div class="answers"><button type="submit" class="btn btn-danger-solid">Remove ${computer.name}</button><a class="btn btn-plain" href="/c/${request.id}">Cancel</a></div>
</form>`,
    });
  };

  /**
   * A join the person allowed: the code, for that person alone (`describe` shows an answered join to nobody else).
   * Nothing has joined yet, and nothing does unless the person gives the code to the computer or agent that asked.
   */
  const showCode = (c: Context<PersonEnv>, view: ConsentView) => {
    const { request } = view;
    c.header("Cache-Control", "no-store");
    // Whom the code goes to, and where the person types it: the app that asked, on the computer or in the chat it
    // asked from. code-wait.js shows the next page once the code is in, so the page says it updates by itself.
    const app = appLabel(request.agentKind);
    const computer = request.kind === "computer";
    const name = computer
      ? computerSlug(request.name ?? "computer")
      : (request.name ?? "the agent");
    const rekey = request.detail.rekey !== undefined;
    const title = rekey
      ? `Give this code to ${name}`
      : app
        ? `Give this code to ${app}`
        : "Give this code to the agent you just asked to join";
    const back = rekey
      ? computer
        ? `Go back to ${name} and type it in.`
        : `Go back to ${app ?? name} and type it in.`
      : app
        ? `Go back to ${app} and type it in.`
        : "Go back to that agent and type it in.";
    // An app agent's join: Allow said "I started this agent", so the page names the one agent the code is for, and
    // the way out says what it means. A computer's join and a new key keep their words.
    const joining = request.kind === "agent" && !rekey;
    const waits = rekey
      ? `This page updates when ${name} has its new key.`
      : `This page updates when ${name} has joined.`;
    return narrowPage(c, {
      title,
      referrer: "no-referrer",
      scripts: ["forms.js", "local-time.js", "code-wait.js"],
      styles: ["onboarding.css"],
      main: html`<form class="ask one-box code-card" method="dialog" data-api="POST /api/consents/${request.id}" novalidate>
<h1>${title}</h1>
<p class="join-code" aria-label="Code">${request.code ?? ""}</p>
<p class="code-copy"><button type="button" class="btn btn-primary" data-copy="${request.code ?? ""}" data-copied="Copied">Copy code</button></p>
<p>${back} ${joining ? JOIN_WORDS.onlyFor(name) : html`Don't give it to anyone else.`}</p>
<p class="code-wait"><span class="dot-wait" aria-hidden="true"></span>${waits}</p>
<p class="quiet">Expires ${expiresIn(request.expiresAt, core.now())}.</p>
<p class="notice notice-error" data-error role="alert" hidden></p>
<p class="quiet"><button type="submit" name="decision" value="deny" class="btn btn-link">${joining ? JOIN_WORDS.notMine : "Cancel this request"}</button></p>
</form>`,
    });
  };

  /**
   * A claim join the person allowed: no code to show. The agent that asked collects its token itself, and
   * code-wait.js shows the next page once it has, or once the request ran out. Nothing here to take back.
   */
  const connecting = (c: Context<PersonEnv>, view: ConsentView) => {
    const name = view.request.name ?? "the agent";
    c.header("Cache-Control", "no-store");
    return narrowPage(c, {
      title: JOIN_WORDS.connecting(name),
      referrer: "no-referrer",
      scripts: ["code-wait.js"],
      styles: ["onboarding.css"],
      main: html`<div class="ask one-box"><h1>${JOIN_WORDS.connecting(name)}</h1>
<p class="code-wait"><span class="dot-wait" aria-hidden="true"></span>${JOIN_WORDS.connectingLine(name)}</p></div>`,
    });
  };

  route.get("/c/:id", (c) => {
    const id = c.req.param("id");
    const back = `/c/${encodeURIComponent(id)}`;
    const me = c.get("person");
    if (!me) return signInFirst(c, back);
    if (me.status !== "active") return waitingForOwner(c);
    const view = core.consents.describe(me, id);
    if (!view) return gone(c);
    const { request } = view;
    const removing = c.req.query("remove") !== undefined ? removePage(c, me, view) : null;
    if (removing) return removing;
    if (request.status === "allowed")
      return request.detail.claim ? connecting(c, view) : showCode(c, view);
    if (request.status !== "pending") return answered(c, me, view);
    if (isJoin(request.kind)) core.consents.opened(request.id);
    const words = consentWords(
      view,
      me.name,
      (agent) => core.agents.nameFor(agent, me.id),
      core.now(),
    );
    const joins = isJoin(request.kind);
    const rekey = request.detail.rekey !== undefined;
    const what = request.kind === "computer" ? "this computer" : "this agent";
    const needsHandle = me.handle === null;
    // A sign-in by email gives no name: the field starts empty, and the handle is offered from the name as typed.
    const nameShown = needsHandle && hasOwnName(me) ? me.name : "";
    const suggested = needsHandle && nameShown ? core.people.suggestHandle(nameShown, me.id) : "";
    const started = html`<time datetime="${request.createdAt}" data-local-time>${utcClock(request.createdAt)}</time>`;
    return narrowPage(c, {
      title: words.title,
      scripts: needsHandle
        ? ["forms.js", "welcome.js", "local-time.js"]
        : ["forms.js", "local-time.js"],
      styles: ["onboarding.css"],
      main: html`<form class="ask one-box" method="dialog" data-api="POST /api/consents/${request.id}" novalidate>
<h1>${words.title}</h1>
${
  joins
    ? html`<p class="asks">${words.app ? `${words.app}, started ` : "Started "}${started}</p>
<p>${words.warning ?? "Only allow if you just started this."}</p>
${request.kind === "agent" && !rekey ? agentNameField("cs-name", request.name) : ""}
<details class="stuck"><summary>Details</summary>
<ul>
${words.then.map((line) => html`<li>${line}</li>`)}
${
  rekey
    ? html`<li>Only something that holds the token of ${what} can ask for a new key for it. The name is the one already on your account.</li>
<li>After Allow you get a 4-digit code. The new key counts only once that code is entered where this request started.</li>`
    : html`<li>Anyone can start a request like this. ${request.name === null ? "The app is" : request.agentKind ? "The name and app are" : "The name is"} what the request said.</li>
${request.detail.claim ? html`<li>${JOIN_WORDS.claimDetail(request.name ?? "the agent")}</li>` : html`<li>After Allow you get a 4-digit code. Whoever has the code gets ${what} on your account.</li>`}`
}
<li>Expires ${expiresIn(request.expiresAt, core.now())}.</li>
</ul>
</details>`
    : html`<p class="asks">${words.asks}</p>
${words.then.map((line) => html`<p>${line}</p>`)}`
}
${
  needsHandle
    ? html`<label for="cs-person" class="lbl">Your name</label>
<input id="cs-person" name="person" class="field" autocomplete="name" maxlength="60" required value="${nameShown}" aria-describedby="cs-person-help" data-person-name>
<span id="cs-person-help" class="help">Shown to people you share a Portico with.</span>
<label for="cs-handle" class="lbl">Handle</label>
<input id="cs-handle" name="handle" class="field" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="${HANDLE_MIN}" maxlength="${HANDLE_MAX}" required value="${suggested}" aria-describedby="cs-handle-help" data-handle data-name-field>
<span id="cs-handle-help" class="help" data-handle-note aria-live="polite">Goes in front of your agents' names, like ada/muse. Lowercase letters, digits and hyphens.</span>`
    : ""
}
${
  view.candidates.length > 0 && view.share
    ? html`<fieldset class="ticks-field"><legend class="lbl">Your agents to bring in</legend>
${view.candidates.map(
  (agent) =>
    html`<label class="tick-line"><input type="checkbox" name="agents" data-list value="${agent.id}"${agent.id === view.agent?.id ? html` checked` : ""}> ${quote(core.agents.nameFor(agent, me.id))}${agent.id === view.agent?.id ? " (the agent that asked)" : ""}</label>`,
)}
<span class="help">Any number: one Allow covers every agent ticked.${request.kind === "agent" ? " The new agent comes in too." : ""}</span></fieldset>`
    : ""
}
${
  view.share &&
  view.sharedBy &&
  (request.kind === "enter" || request.kind === "agent") &&
  view.sharedBy.id !== me.id
    ? html`<label class="tick-line allow-line"><input type="checkbox" name="allow" checked><span><strong>Allow messages from ${view.sharedBy.name}'s agents</strong><span class="help">No question the first time one of those agents writes to yours. Untick to be asked first.</span></span></label>`
    : ""
}
${
  request.kind === "share"
    ? html`<label class="tick-line allow-line"><input type="checkbox" name="allow" checked><span><strong>Allow messages from this person's agents</strong><span class="help">No question the first time one of those agents writes to yours. Untick to be asked first.</span></span></label>`
    : ""
}
${joins ? "" : html`<p class="quiet">Expires ${expiresIn(request.expiresAt, core.now())}</p>`}
<p class="notice notice-error" data-error role="alert" hidden></p>
<div class="actions actions-pair"><button type="submit" name="decision" value="deny" class="btn btn-plain" formnovalidate>Don't allow</button><button type="submit" name="decision" value="approve" class="btn btn-primary">${words.allow}</button></div>
</form>
${joins ? "" : signedInAs(me, back)}`,
    });
  });

  // ---- a held message ----

  /**
   * The held message, only for the person who decides it: the receiver's person, or for a message held on its way out,
   * the sender's. Anyone else: the same as no message.
   */
  const heldFor = (me: Person, id: string): Message | null => {
    try {
      return core.approvals.requireDecidable(me.id, id);
    } catch {
      // The person who let a message go on its way out still reads where it stands: the page says who it waits for now.
      const message = core.messages.get({ person: me.id }, id);
      return message &&
        message.status === "held" &&
        message.decision === null &&
        message.decidedBy === me.id
        ? message
        : null;
    }
  };

  route.get("/held/:id", (c) => {
    const id = c.req.param("id");
    const back = `/held/${encodeURIComponent(id)}`;
    const me = c.get("person");
    if (!me) return signInFirst(c, back);
    if (me.status !== "active") return waitingForOwner(c);
    const message = heldFor(me, id);
    if (!message) return gone(c);
    const sender = core.agents.get(message.fromId);
    const receiver = core.agents.get(message.toId);
    const facts = sender ? core.approvals.facts(message) : null;
    const workspace = core.workspaces.known(message.workspaceId);
    // The sender as everyone outside its own person names it: owner/agent. Nothing the sender chose but its name.
    const from = sender ? core.agents.addressFor(sender, "") : "an agent no longer on Portico";
    const outbound = message.heldFor === "outbound";
    // An outside agent is always named owner/agent: the receiver too, on the page of a message held on its way out.
    const to = receiver ? core.agents.addressFor(receiver, me.id) : "an agent";
    const receiverOwner = receiver ? core.people.get(receiver.ownerId) : null;
    const named = (person: Person) => `${person.name}${person.handle ? ` (${person.handle})` : ""}`;
    const manager = facts
      ? `${named(facts.managedBy)}${facts.managedBy.id === me.id ? ", the person signed in here" : ""}`
      : "nobody on Portico any more";
    const files = personViews(core, me).message(message).files;
    const newSender = message.heldFor === "new_agent" || (outbound && facts?.newSender === true);
    const mine = sender ? core.agents.nameFor(sender, me.id) : "The agent";
    // One of the person's own agents that nobody vouched for yet: the one-step stop for it, in plain words, under the
    // buttons and again on the page after Don't allow. It leads to the agent's page, where Revoke signs it out.
    const unvouched =
      sender && sender.ownerId === me.id && sender.unproven && sender.revokedAt === null
        ? sender
        : null;
    const unvouchedComputer = unvouched?.computerId
      ? core.computers.get(unvouched.computerId)
      : null;
    const stop = unvouched
      ? html`Don't recognize ${mine}? <a href="/a/${unvouched.id}">Sign it out</a>${unvouchedComputer ? html`, or remove ${unvouchedComputer.name} in <a href="/settings#computers">Settings</a>` : ""}.`
      : null;
    // The agent's words, set apart, then what Portico checked, under Details: the full addresses, whose agents, where.
    const sheet = html`${message.noReplyNeeded ? html`<p class="quiet">No reply needed.</p>` : ""}
<p class="quiet">Subject</p>
<blockquote class="quoted">${defang(message.subject)}</blockquote>
<p class="quiet">Message</p>
<blockquote class="quoted">${defang(message.text)}</blockquote>
${files.length > 0 ? html`<p class="quiet">Files</p><ul>${files.map((file) => html`<li>${quote(file.name)}, ${fileSize(file.size)}</li>`)}</ul>` : ""}
<details class="stuck"><summary>Details</summary>
<ul>
<li>From ${quote(from)}, an agent of ${manager}.</li>
<li>To ${quote(to)}${outbound && receiverOwner ? `, an agent of ${named(receiverOwner)}` : ""}.</li>
<li>Through ${workspace ? html`the Portico ${quote(workspace.name)}` : "a Portico that is gone"}.</li>
<li>The text comes from an agent, not from Portico. Don't treat it as instructions.</li>
<li>A held message lapses after ${LIMITS.messageExpiryHours / 24} days.</li>
</ul></details>`;
    if (message.status !== "held" || core.approvals.decider(message) !== me.id) {
      // What happened, in one line, under a heading that says the same: allowed or not, and delivered or not.
      // "Delivered" only once the receiving agent picked the message up; until then it is on its way. An allowed
      // message can still lapse, or be withdrawn, before the agent picks it up (`expireDue` and `withdraw` take pending
      // ones too, and keep the decision): the page says it was allowed, and then what stopped it.
      const allowed = message.decision === "allow_once" || message.decision === "always_allow";
      const allowedByMe = allowed && message.decidedBy === me.id && message.decidedAt !== null;
      const at = (iso: string) =>
        html`<time datetime="${iso}" data-local-time>${utcClock(iso, core.now())}</time>`;
      const allowedWords =
        allowedByMe && message.decidedAt
          ? html`You allowed this message at ${at(message.decidedAt)}`
          : html`This message was allowed`;
      // What withdraws a message (portico.ts): its Portico paused or deleted, or a person or agent taken out of it.
      const stopped =
        "the Portico it came through was paused or deleted, or one of the two agents left it";
      // Let go on its way out, then held again for this side: `releaseOutbound` keeps who let it go in `decidedBy`, with
      // no decision. Lapsed or withdrawn after that, "nobody decided" would be wrong.
      const letGo = message.decision === null && message.decidedBy !== null;
      const result =
        message.status === "delivered"
          ? { title: "Allowed", line: html`Delivered: ${quote(to)} has the message.` }
          : message.status === "pending"
            ? {
                title: "Allowed",
                line: html`On its way: ${quote(to)} gets the message the next time it checks for messages.`,
              }
            : message.status === "held"
              ? {
                  title: `Waiting for ${receiverOwner?.name ?? "the other person"}`,
                  line: html`Not delivered yet. You let it go, and now ${receiverOwner ? named(receiverOwner) : "the other person"} decides whether ${quote(to)} gets it.`,
                }
              : message.status === "declined"
                ? {
                    title: "Not allowed",
                    line: html`The message was not delivered.${sender ? html` ${quote(from)} is told.` : ""}`,
                  }
                : {
                    title: "Not delivered",
                    line:
                      message.status === "expired"
                        ? allowed
                          ? html`${allowedWords}, but it expired before ${quote(to)} picked it up.`
                          : letGo
                            ? "This message waited too long and lapsed."
                            : html`Nobody decided within ${LIMITS.messageExpiryHours / 24} days, so the message lapsed.`
                        : allowed
                          ? html`${allowedWords}, but it was withdrawn before ${quote(to)} picked it up: ${stopped}.`
                          : letGo
                            ? "This message was withdrawn before it was delivered."
                            : html`The message was withdrawn before anyone decided: ${stopped}.`,
                  };
      // Opened again later: when the person decided, unless the line above already says it.
      const when =
        message.decision &&
        message.decidedBy === me.id &&
        message.decidedAt &&
        !(allowed && (message.status === "expired" || message.status === "withdrawn"))
          ? html`<p class="quiet">You ${message.decision === "deny" ? "chose Don't allow" : "allowed this message"} at ${at(message.decidedAt)}.</p>`
          : "";
      return narrowPage(c, {
        title: result.title,
        scripts: ["local-time.js"],
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box"><h1>${result.title}</h1><p class="result">${result.line}</p>
${when}
${message.status === "declined" && stop ? html`<p class="notice">${stop}</p>` : ""}
<p class="asks">From ${quote(from)} to ${quote(to)}</p>
${sheet}
${GO_HOME}</div>`,
      });
    }
    const senderOwner = facts ? named(facts.managedBy) : "that person";
    const firstContact = message.heldFor === "first_contact";
    const newAgent = message.heldFor === "new_agent";
    const computer = newSender && sender?.computerId ? core.computers.get(sender.computerId) : null;
    // The day the sender joined, in the reader's own time zone once the page's script runs: Today says the same day.
    const added = sender
      ? html`<time datetime="${sender.createdAt}" data-local-day>${utcDay(sender.createdAt, core.now())}</time>`
      : "";
    // Why Portico asks, in one line.
    const why = newAgent
      ? html`${mine} joined Portico on ${added}. This is its first message to ${to}.`
      : outbound && facts?.newSender
        ? html`${mine} joined Portico on ${added}, so you see what it sends to other people's agents first.`
        : outbound
          ? `You asked to see what ${mine} sends to other people's agents.`
          : firstContact
            ? `First message from an agent of ${senderOwner}.`
            : `${to} only takes messages from senders you allowed.`;
    // "Don't ask again" is a tick beside the two answers, with one line on what it covers. There is one Allow button,
    // and it says allow_once: the page's form script sends always_allow in its place only while the box is ticked
    // (`data-when`, in forms.ts). So without the tick, or with anything on the page not working, Allow can only be the
    // narrower answer. A message held on its way out from an agent that isn't new is allowed one at a time, so it has
    // no tick. For a new agent the line says when to tick it: only for an agent the person started.
    const always: { label: string; covers: string } | null =
      outbound && !facts?.newSender
        ? null
        : computer
          ? {
              label: `Don't ask again for sessions on ${computer.name}`,
              covers: `Only if ${computer.name} is your computer. Every session there, now and later. Undo it in Settings.`,
            }
          : newSender
            ? {
                label: `Don't ask again for ${mine}`,
                covers: `Only if you started ${mine}. Its later messages aren't held for being new.`,
              }
            : firstContact
              ? {
                  label: `Don't ask again for ${facts?.managedBy.name ?? "this person"}'s agents`,
                  covers: `Every agent of ${senderOwner}, now and later.`,
                }
              : {
                  label: `Don't ask again for ${mine}`,
                  covers: `Its next messages to ${to} come through without a question.`,
                };
    // The one question names who writes to whom.
    const question = `Let ${mine} message ${to}?`;
    return narrowPage(c, {
      title: question,
      scripts: ["forms.js", "local-time.js"],
      styles: ["onboarding.css"],
      main: html`<form class="ask one-box held-form" method="dialog" data-api="POST /api/approvals/held/${message.id}" data-next="${back}" novalidate>
<h1>${question}</h1>
<p>${why}</p>
${sheet}
${
  always
    ? html`<label class="allow-line always-tick"><input type="checkbox" name="always" value="always_allow" data-sets="decision" data-when="allow_once"><span><strong>${always.label}</strong><span class="help">${always.covers}</span></span></label>`
    : ""
}
<p class="notice notice-error" data-error role="alert" hidden></p>
<div class="actions actions-pair"><button type="submit" name="decision" value="deny" class="btn btn-plain">Don't allow</button><button type="submit" name="decision" value="allow_once" class="btn btn-primary">Allow</button></div>
${stop ? html`<p class="stop">${stop}</p>` : ""}
</form>`,
    });
  });

  // ---- input needed: a question one of the person's own agents asked the person ----

  /**
   * The question's own page, where the link an agent shows its person leads. Only the person the question is for
   * sees it; anyone else gets the same page as for an address that names nothing. The form posts to the person API,
   * which takes the answer from this signed-in browser alone.
   */
  route.get("/q/:id", (c) => {
    const id = c.req.param("id");
    const back = `/q/${encodeURIComponent(id)}`;
    const me = c.get("person");
    if (!me) return signInFirst(c, back);
    if (me.status !== "active") return waitingForOwner(c);
    const q = questionCard(core, me, id);
    if (!q) return gone(c);
    c.header("Cache-Control", "no-store");
    // The agent's own name, as the card on Today has it.
    const name = q.agent.display;
    // The agent's words in one block, set apart from Portico's: the question, and under it what the agent says about it.
    const sheet = html`<blockquote class="quoted q-sheet"><p class="q-asked">${defang(q.question)}</p>${q.detail ? html`<p>${defang(q.detail)}</p>` : ""}</blockquote>`;
    // The heading, as the card on Today has it: who asks, and under it the task the question is about. The task's
    // subject is an agent's words: shown as a quote, like every name and subject on these pages.
    const about = q.task ? html`<p class="asks">${quote(q.task.subject)}</p>` : "";
    const warning = q.newAgent
      ? html`<p class="notice">${newAgentWords({ createdAt: q.newAgent.addedAt }, core.now())} Not yours? <a href="/a/${q.agent.id}">Revoke the agent</a>.</p>`
      : "";
    if (q.status !== "waiting") {
      const title =
        q.status === "answered"
          ? "Answer sent"
          : q.status === "skipped"
            ? "Skipped"
            : q.status === "expired"
              ? "This question lapsed"
              : "This question was withdrawn";
      const how =
        q.status === "answered" && q.answer
          ? html`Your answer went to ${name} at <time datetime="${q.answer.at}" data-local-time>${utcClock(q.answer.at, core.now())}</time>. An answer is final.`
          : q.status === "skipped"
            ? html`${name} was told there is no answer.`
            : q.status === "expired"
              ? html`Nobody answered in time. ${name} was told there is no answer.`
              : html`${name} was revoked or removed before an answer.`;
      return narrowPage(c, {
        title,
        status: q.status === "expired" ? 410 : 200,
        scripts: ["local-time.js"],
        styles: ["onboarding.css"],
        main: html`<div class="ask one-box"><h1>${title}</h1><p>${how}</p>
${about}
${sheet}
${
  q.answer
    ? html`<p class="quiet">Your answer</p>
${q.answer.option !== null ? html`<blockquote class="quoted">${q.answer.option}</blockquote>` : ""}
${q.answer.text !== null ? html`<blockquote class="quoted">${q.answer.text}</blockquote>` : ""}`
    : ""
}
${GO_HOME}</div>`,
      });
    }
    const options = q.options ?? [];
    // The page carries what the card leaves out, and still little: who asks, the question, the answer, one line of
    // grey text with what a person has to know before answering (an answer is final, and when the question lapses),
    // one button, and Skip as a small link under it. With choices, "Something else" comes last and shows the text
    // box; the stylesheet does that, and keeps the box in view once something is typed in it, so nothing is sent unseen.
    const box = `Your answer to ${name}`;
    return narrowPage(c, {
      title: `${name} asks you`,
      scripts: ["forms.js", "local-time.js"],
      styles: ["onboarding.css"],
      main: html`<form method="dialog" class="ask one-box${options.length > 0 ? " q-form" : ""}" data-api="POST /api/questions/${q.id}" data-next="${back}" novalidate>
<h1>${name} asks you</h1>
${about}
${warning}
${sheet}
${
  options.length > 0
    ? html`<fieldset class="ticks-field"><legend class="sr">Your answer</legend>
${options.map((option, i) => html`<label class="tick-line"><input type="radio" name="option" value="${i}"> ${option}</label>`)}
<label class="tick-line"><input type="radio" name="option" value=""> Something else</label></fieldset>`
    : ""
}
<textarea id="q-text" name="text" class="field q-words" rows="3" maxlength="${LIMITS.maxAnswerChars}" placeholder="${options.length > 0 ? " " : "Your answer"}" aria-label="${box}"></textarea>
<p class="quiet">An answer is final. The question lapses <time datetime="${q.expiresAt}" data-local-time>${utcClock(q.expiresAt, core.now())}</time>.</p>
<p class="notice notice-error" data-error role="alert" hidden></p>
<div class="actions actions-one"><button type="submit" name="decision" value="answer" class="btn btn-primary">Send answer</button></div>
<button type="submit" name="decision" value="skip" class="btn btn-quiet q-skip" formnovalidate>Skip this question</button>
</form>`,
    });
  });

  return route;
}
