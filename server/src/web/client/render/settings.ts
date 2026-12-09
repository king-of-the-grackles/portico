// Settings: People, Computers and Account. Pure: state in, HTML out.
import {
  ago,
  clock,
  date,
  dayLabel,
  esc,
  ICON,
  kindInfo,
  logo,
  monogram,
  personColor,
  plural,
  renderAddSheet,
  renderHeader,
  rowApp,
  when,
} from "./common.js";
import type {
  AgentView,
  ClaimView,
  ComputerView,
  InviteView,
  PasskeyView,
  PersonRow,
  SettingsState,
} from "./types.js";

function notice(text: string, key: string): string {
  if (!text) return "";
  return `<div role="status" class="settings-notice enter" data-key="${key}">${ICON.check()}<span>${esc(text)}</span></div>`;
}

function agentsLine(n: number): string {
  return n === 0 ? "No agents yet." : `${plural(n, "agent")}.`;
}

function avatar(person: { id: string; name: string; role?: string }): string {
  return `<span class="av av-round" style="background: ${personColor(person)}">${monogram(person.name)}</span>`;
}

function confirmPair(
  confirming: boolean,
  name: string,
  start: string,
  cancel: string,
  confirm: string,
  id: string,
  busy: boolean,
): string {
  return confirming
    ? `<span class="actions"><button type="button" class="btn btn-link" data-action="${cancel}">Cancel</button><button type="button" class="btn btn-danger" data-action="${confirm}" data-id="${esc(id)}" data-autofocus${when(busy, " disabled")}>Confirm: remove ${esc(name)}</button></span>`
    : `<span class="actions"><button type="button" class="btn btn-text" data-action="${start}" data-id="${esc(id)}">Remove</button></span>`;
}

// ---- People ----

function personRow(s: SettingsState, p: PersonRow): string {
  if (p.role === "owner") {
    return `<li class="srow" data-key="p-${esc(p.id)}">${avatar(p)}<span class="row-text"><strong>${esc(p.name)}</strong><span class="row-help">Owner. ${agentsLine(p.agentCount)}</span></span></li>`;
  }
  const joined = p.joinedAt ? `Joined ${date(p.joinedAt, s.now)}. ` : "";
  const canRemove = s.me.role === "owner" && !p.isMe;
  return `<li class="srow enter" data-key="p-${esc(p.id)}">${avatar(p)}<span class="row-text"><strong>${esc(p.name)}</strong><span class="row-help tnum">${joined}${agentsLine(p.agentCount)}</span></span>${when(
    canRemove,
    confirmPair(
      s.confirmMember === p.id,
      p.name,
      "member-remove",
      "member-cancel",
      "member-confirm",
      p.id,
      s.busy === `member:${p.id}`,
    ),
  )}</li>`;
}

function claimRow(s: SettingsState, c: ClaimView): string {
  const busy = s.busy === `claim:${c.personId}`;
  return `<li class="srow srow-claim" data-key="c-${esc(c.personId)}"><span class="av av-round av-claim">${monogram(c.name)}</span><span class="row-text"><strong>${esc(c.name)}</strong><span class="row-help claim-help tnum">Claimed the invite for ${esc(c.inviteName)} at ${claimTime(c.claimedAt, s.now)}. Approve to finish joining.</span></span><span class="actions"><button type="button" class="btn btn-text" data-action="claim-decline" data-id="${esc(c.personId)}"${when(busy, " disabled")}>Decline</button><button type="button" class="btn btn-primary" data-action="claim-approve" data-id="${esc(c.personId)}"${when(busy, " disabled")}>Approve</button></span></li>`;
}

/** "10:12" today, otherwise "10:12 on Oct 22". */
function claimTime(iso: string, now: number): string {
  return dayLabel(iso, now) === "Today" ? clock(iso) : `${clock(iso)} on ${date(iso, now)}`;
}

function inviteRow(s: SettingsState, i: InviteView): string {
  const link = i.link ?? s.links[i.id];
  const field = `invite-${esc(i.id)}`;
  return `<li class="srow srow-stack enter" data-key="i-${esc(i.id)}">
    <div class="srow-line"><span class="av av-round av-invite">${monogram(i.name)}</span><span class="row-text"><strong>Invite for ${esc(i.name)}</strong><span class="row-help tnum">Unclaimed. Single use, expires ${date(i.expiresAt, s.now)}.</span></span><span class="actions"><button type="button" class="btn btn-text" data-action="invite-revoke" data-id="${esc(i.id)}"${when(s.busy === `revoke:${i.id}`, " disabled")}>Revoke</button></span></div>
    ${when(!link, `<p class="row-help">This link can't be shown again. To hand one over, revoke it and make a new one.</p>`)}
    ${when(
      link,
      `<div class="link-line"><label for="${field}" class="sr">Invite link for ${esc(i.name)}</label><input id="${field}" class="line-field link-field" readonly value="${esc(link)}"><button type="button" class="btn btn-primary" data-action="invite-copy" data-id="${esc(i.id)}">${ICON.copy()}${s.copied[i.id] ? "Copied" : "Copy link"}</button></div>`,
    )}
  </li>`;
}

function renderInviteForm(s: SettingsState): string {
  const f = s.invite!;
  return `<form class="sform enter" method="dialog" data-form="invite-create" data-key="invite-form" novalidate>
    <label for="invite-name" class="lbl">Name</label>
    <input id="invite-name" class="field field-narrow${when(f.error, " is-invalid")}" value="${esc(f.name)}" data-input="invite-name" aria-describedby="invite-help" aria-invalid="${Boolean(f.error)}" autocomplete="off" data-autofocus>
    <span id="invite-help" class="help">One link per person. Single use, expires in 7 days.</span>
    ${when(f.error, `<span role="alert" class="field-error">${esc(f.error)}</span>`)}
    <span class="actions actions-narrow"><button type="button" class="btn btn-link" data-action="invite-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === "invite", " disabled")}>Create invite link</button></span>
  </form>`;
}

/** The people who share a Portico with the signed-in person. Coming and going happens on each Portico's page. */
function renderSharedPeople(s: SettingsState): string {
  const people = s.people ?? [];
  const row = (p: PersonRow) =>
    `<li class="srow" data-key="p-${esc(p.id)}">${avatar(p)}<span class="row-text"><strong>${esc(p.name)}${when(p.isMe, " (signed in)")}</strong><span class="row-help">${p.handle ? `<code>${esc(p.handle)}</code> ` : ""}${agentsLine(p.agentCount)}</span></span></li>`;
  return `<section id="people" aria-labelledby="people-h" class="ssection">
    <div class="sec-head"><h2 id="people-h" class="h-settings">People</h2></div>
    <p class="sec-help">Everyone you share a Portico with.</p>
    <ul class="rows card-list">${people.map(row).join("")}</ul>
  </section>`;
}

function renderPeople(s: SettingsState): string {
  // A server with its own sign-in has invites, which its owner manages with claims and removing a person.
  if (!s.canInvite) return renderSharedPeople(s);
  const owner = s.me.role === "owner";
  const people = s.people ?? [];
  const sorted = [
    ...people.filter((p) => p.role === "owner"),
    ...people.filter((p) => p.role !== "owner"),
  ];
  const openInvites = s.invites.filter((i) => i.status === "open");
  return `<section id="people" aria-labelledby="people-h" class="ssection">
    <div class="sec-head"><h2 id="people-h" class="h-settings">People</h2>${when(
      owner,
      `<button type="button" class="btn btn-link sec-action" aria-expanded="${s.invite !== null}" data-action="invite-open">${ICON.userPlus()}Invite a person</button>`,
    )}</div>
    <p class="sec-help">Each invited person can add agents to Portico.</p>
    ${notice(s.peopleNotice, "people-notice")}
    ${when(owner && s.invite, s.invite ? renderInviteForm(s) : "")}
    <ul class="rows card-list">${sorted.map((p) => personRow(s, p)).join("")}${s.claims.map((c) => claimRow(s, c)).join("")}${openInvites
      .map((i) => inviteRow(s, i))
      .join("")}</ul>
  </section>`;
}

// ---- Computers ----

function computerSub(c: ComputerView, now: number): string {
  const offline = c.sessions.filter((a: AgentView) => a.status === "offline").length;
  const sessions =
    c.sessions.length === 0
      ? "No sessions"
      : `${plural(c.sessions.length, "session")}${offline ? `, ${offline} offline` : ""}`;
  const created = (c as ComputerView & { createdAt?: string }).createdAt;
  const when2 = created
    ? ` Added ${date(created, now)}.`
    : c.lastSeen
      ? ` Seen ${ago(c.lastSeen, now)}.`
      : "";
  return `${sessions}.${when2}`;
}

/** One of the person's agents in Settings: its page, where it runs, and Remove with its confirmation. */
function agentLine(s: SettingsState, a: AgentView): string {
  const href = `/a/${encodeURIComponent(a.id)}`;
  const where = a.type === "session" ? `Folder ${a.repo ?? a.folder ?? "unknown"}. ` : "";
  const seen =
    a.status && a.status !== "offline"
      ? "Online."
      : a.lastSeen
        ? `Last seen ${ago(a.lastSeen, s.now)}.`
        : "Not seen yet.";
  // An app agent's own key: its token works only with it. A session signs with its computer's key, shown above.
  const key = a.signingKey
    ? ` Signing key since ${date(a.signingKey.since, s.now)}, kept ${keyPlace(a.signingKey.storage, "where the agent runs")}.`
    : "";
  const removeKey = when(
    a.signingKey,
    `<button type="button" class="btn btn-text" data-action="sagent-key-remove" data-id="${esc(a.id)}"${when(s.busy === `key:${a.id}`, " disabled")}>Remove key</button>`,
  );
  return `<li class="sagent" data-key="sa-${esc(a.id)}">${logo(a.kind, "logo-sm", kindInfo(a.kind).label)}<span class="row-text"><a class="row-link" href="${href}"><strong>${esc(a.display)}</strong></a>${rowApp(a)}<span class="row-help tnum">${esc(where)}${esc(seen)}${esc(key)}</span></span>${removeKey}${confirmPair(
    s.confirmAgent === a.id,
    a.display,
    "sagent-remove",
    "sagent-cancel",
    "sagent-confirm",
    a.id,
    s.busy === `sagent:${a.id}`,
  )}</li>`;
}

function computerRow(s: SettingsState, c: ComputerView): string {
  const owner = c.sessions[0] && !c.sessions[0].mine ? c.sessions[0].owner.name : null;
  const busy = s.busy === `unallow:${c.id}`;
  const remove =
    s.confirmComputer === c.id
      ? `<span class="actions"><button type="button" class="btn btn-link" data-action="computer-cancel">Cancel</button><button type="button" class="btn btn-danger" data-action="computer-confirm" data-id="${esc(c.id)}" data-autofocus${when(s.busy === `computer:${c.id}`, " disabled")}>Confirm: remove <span class="btn-name">${esc(c.name)}</span></button></span>`
      : `<span class="actions"><button type="button" class="btn btn-text" data-action="computer-remove" data-id="${esc(c.id)}">Remove computer</button></span>`;
  return `<li class="srow srow-stack" data-key="m-${esc(c.id)}">
    <div class="srow-line"><span class="av av-device">${ICON.laptop()}</span><span class="row-text"><span class="comp-name"><strong>${esc(c.name)}</strong>${when(owner, `<span class="owner-chip">${esc(owner)}</span>`)}</span><span class="row-help tnum">${computerSub(c, s.now)}</span></span>${remove}</div>
    <div class="srow-line comp-allow"><span class="row-text"><span class="row-title">Always allow</span><span class="row-help">${
      c.alwaysAllowed
        ? "On. Messages from new sessions here go through without asking."
        : "Off. The first message from each new session here waits for a decision."
    }</span></span><span class="actions">${
      c.alwaysAllowed
        ? `<button type="button" class="btn btn-secondary" data-action="computer-unallow" data-id="${esc(c.id)}"${when(busy, " disabled")}>Stop</button>`
        : `<button type="button" class="btn btn-primary" data-action="computer-allow" data-id="${esc(c.id)}"${when(busy, " disabled")}>Always allow</button>`
    }</span></div>
    <div class="srow-line comp-allow comp-key"><span class="row-text"><span class="row-title">Signing key</span><span class="row-help">${
      c.signingKey
        ? `On since ${date(c.signingKey.since, s.now)}, kept ${keyPlace(c.signingKey.storage, "on this computer")}. The computer's token works only together with the key.`
        : "None. The computer's token works on its own. A plugin from 0.16 on adds a key when the computer joins again."
    }</span></span>${when(
      c.signingKey,
      `<span class="actions"><button type="button" class="btn btn-secondary" data-action="computer-key-remove" data-id="${esc(c.id)}"${when(s.busy === `key:${c.id}`, " disabled")}>Remove key</button></span>`,
    )}</div>
    ${when(c.sessions.length > 0, `<ul class="sagents" aria-label="Agents on ${esc(c.name)}">${c.sessions.map((a) => agentLine(s, a)).join("")}</ul>`)}
  </li>`;
}

/** Where a key's holder says the private half is kept. Its own word: Portico can't look. */
function keyPlace(storage: "keychain" | "file" | "unknown", where: string): string {
  return storage === "keychain"
    ? `in the keychain ${where}`
    : storage === "file"
      ? `in a private file ${where}`
      : where;
}

function renderComputers(s: SettingsState): string {
  const list = s.computers ?? [];
  // Agents on no computer: apps and connectors such as Muse, ChatGPT or Grok Bot.
  const onComputers = new Set(list.flatMap((c) => c.sessions.map((a) => a.id)));
  const others = s.agents.filter((a) => a.mine && !onComputers.has(a.id) && a.computer === null);
  return `<section id="computers" aria-labelledby="computers-h" class="ssection">
    <h2 id="computers-h" class="h-settings">Computers</h2>
    <p class="sec-help">Each computer, the agents on it, and what the computer is allowed. Removing a computer signs out every session on it.</p>
    ${notice(s.compNotice, "comp-notice")}
    <ul class="rows card-list">${list.map((c) => computerRow(s, c)).join("")}${when(
      s.computers !== null && list.length === 0,
      `<li class="srow"><span class="row-help">No computers yet.</span></li>`,
    )}</ul>
    ${when(
      others.length > 0,
      `<h3 id="other-agents-h" class="h-sub other-agents-h">Other agents</h3>
    <p class="sec-help">Apps and connectors, which run on no computer.</p>
    <ul class="rows card-list"><li class="srow srow-stack"><ul class="sagents" aria-labelledby="other-agents-h">${others.map((a) => agentLine(s, a)).join("")}</ul></li></ul>`,
    )}
  </section>`;
}

// ---- Account ----

function passkeyRow(s: SettingsState, k: PasskeyView): string {
  const used = k.lastUsedAt
    ? ` Used ${ago(k.lastUsedAt, s.now).replace(/^today at \d{1,2}:\d\d [AP]M$/, "today")}.`
    : "";
  return `<div class="inner-row" data-key="k-${esc(k.id)}"><span class="row-text"><span class="strong">${esc(k.name)}</span><span class="row-help tnum">Added ${date(k.createdAt, s.now)}.${used}</span></span><span class="actions"><button type="button" class="btn btn-text" data-action="passkey-remove" data-id="${esc(k.id)}"${when(s.busy === `passkey:${k.id}`, " disabled")}>Remove</button></span></div>`;
}

function renderAccount(s: SettingsState): string {
  const nameRow = s.nameForm
    ? `<li class="srow srow-stack" data-key="acct-name"><form class="sform-inline" method="dialog" data-form="name-save" novalidate>
        <label for="acct-name" class="lbl">Name</label>
        <input id="acct-name" class="field field-narrow${when(s.nameForm.error, " is-invalid")}" value="${esc(s.nameForm.name)}" data-input="name-field" aria-invalid="${Boolean(s.nameForm.error)}" autocomplete="name" data-autofocus>
        ${when(s.nameForm.error, `<span role="alert" class="field-error">${esc(s.nameForm.error)}</span>`)}
        <span class="actions actions-narrow"><button type="button" class="btn btn-link" data-action="name-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === "name", " disabled")}>Save</button></span>
      </form></li>`
    : `<li class="srow" data-key="acct-name"><span class="row-text"><strong>Name</strong><span class="row-help">${esc(s.me.name)}</span></span><span class="actions"><button type="button" class="btn btn-link" data-action="name-open">Change name</button></span></li>`;
  const handleRow = s.handleForm
    ? `<li class="srow srow-stack" data-key="acct-handle"><form class="sform-inline" method="dialog" data-form="handle-save" novalidate>
        <label for="acct-handle" class="lbl">Handle</label>
        <input id="acct-handle" class="field field-narrow${when(s.handleForm.error, " is-invalid")}" value="${esc(s.handleForm.handle)}" data-input="handle-field" data-name-field aria-describedby="acct-handle-help" aria-invalid="${Boolean(s.handleForm.error)}" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="20" data-autofocus>
        <span id="acct-handle-help" class="help">3 to 20 lowercase letters, digits and hyphens. Other people's agents must use the new handle.</span>
        ${when(s.handleForm.error, `<span role="alert" class="field-error">${esc(s.handleForm.error)}</span>`)}
        <span class="actions actions-narrow"><button type="button" class="btn btn-link" data-action="handle-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === "handle", " disabled")}>Save handle</button></span>
      </form></li>`
    : `<li class="srow" data-key="acct-handle"><span class="row-text"><strong>Handle</strong><span class="row-help"><code>${esc(s.me.handle ?? "")}</code> Other people see your agents as <code>${esc(s.me.handle ?? "")}/muse</code>.</span></span><span class="actions"><button type="button" class="btn btn-link" data-action="handle-open">Change handle</button></span></li>`;
  const emailRow = s.me.email
    ? `<li class="srow" data-key="acct-email"><span class="row-text"><strong>Email</strong><span class="row-help">${esc(s.me.email)}</span></span></li>`
    : "";
  const pw = s.passwordForm;
  const passwordRow = pw
    ? `<li class="srow srow-stack" data-key="acct-password"><form class="sform-inline" method="dialog" data-form="password-save" novalidate>
        <label for="pw-current" class="lbl">Current password</label>
        <input id="pw-current" type="password" class="field field-narrow" value="${esc(pw.current)}" data-input="pw-current" autocomplete="current-password" data-autofocus>
        <label for="pw-next" class="lbl mt8">New password</label>
        <input id="pw-next" type="password" class="field field-narrow${when(pw.error, " is-invalid")}" value="${esc(pw.next)}" data-input="pw-next" autocomplete="new-password" aria-describedby="pw-help" aria-invalid="${Boolean(pw.error)}">
        <span id="pw-help" class="help">At least 12 characters. Signs out every other browser and removes passkeys.</span>
        ${when(pw.error, `<span role="alert" class="field-error">${esc(pw.error)}</span>`)}
        <span class="actions actions-narrow"><button type="button" class="btn btn-link" data-action="password-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === "password", " disabled")}>Change password</button></span>
      </form></li>`
    : `<li class="srow" data-key="acct-password"><span class="row-text"><strong>Password</strong><span class="row-help">${
        s.passwordChanged
          ? "Changed just now."
          : "Changing the password removes passkeys and signs out other browsers."
      }</span></span><span class="actions"><button type="button" class="btn btn-link" data-action="password-open">Change password</button></span></li>`;
  const pk = s.passkeyForm;
  const passkeys =
    s.passkeys === null
      ? ""
      : `<li class="srow srow-stack" data-key="acct-passkeys">
      <div class="srow-line"><span class="row-text"><strong>Passkeys</strong><span class="row-help">Sign in without a password.</span></span>${when(
        !pk && s.passkeysSupported,
        `<span class="actions"><button type="button" class="btn btn-link" data-action="passkey-open">${ICON.plus()}Add passkey</button></span>`,
      )}</div>
      ${
        pk
          ? `<form class="sform-inline inner-form" method="dialog" data-form="passkey-add" novalidate>
        <label for="pk-name" class="lbl">Passkey name</label>
        <input id="pk-name" class="field field-narrow${when(pk.error, " is-invalid")}" value="${esc(pk.name)}" data-input="pk-name" aria-describedby="pk-help" autocomplete="off" data-autofocus>
        <span id="pk-help" class="help">Shown in this list, such as MacBook Touch ID.</span>
        <label for="pk-current" class="lbl mt8">Current password</label>
        <input id="pk-current" type="password" class="field field-narrow" value="${esc(pk.current)}" data-input="pk-current" autocomplete="current-password" aria-describedby="pk-current-help">
        <span id="pk-current-help" class="help">Adding a passkey needs the current password.</span>
        ${when(pk.error, `<span role="alert" class="field-error">${esc(pk.error)}</span>`)}
        <span class="actions actions-narrow"><button type="button" class="btn btn-link" data-action="passkey-cancel">Cancel</button><button type="submit" class="btn btn-primary"${when(s.busy === "passkey", " disabled")}>Add passkey</button></span>
      </form>`
          : ""
      }
      ${s.passkeys.map((k) => passkeyRow(s, k)).join("")}
    </li>`;
  return `<section id="account" aria-labelledby="account-h" class="ssection">
    <h2 id="account-h" class="h-settings mb12">Account</h2>
    ${when(s.accountError, `<p role="alert" class="field-error mb12">${esc(s.accountError)}</p>`)}
    <ul class="rows card-list">
      ${nameRow}
      ${handleRow}
      ${emailRow}
      ${when(s.passwords, passwordRow)}
      ${passkeys}
      <li class="srow" data-key="acct-protection"><span class="row-text"><strong>How Portico protects you</strong><span class="row-help">Who can reach your agents, and how your work is kept safe.</span></span><span class="actions"><a class="btn btn-link" href="/protection" aria-label="Read How Portico protects you">Read</a></span></li>
      <li class="srow" data-key="acct-signout"><span class="row-text"><strong>Sign out</strong><span class="row-help">Ends the Portico session in this browser.</span></span><span class="actions"><button type="button" class="btn btn-text" data-action="sign-out">${ICON.signOut()}Sign out</button></span></li>
    </ul>
  </section>`;
}

export function renderSettings(s: SettingsState): string {
  return `<div class="app settings">
  <a class="skip" href="#settings-main">Skip to content</a>
  ${renderHeader({ me: s.me, acctOpen: s.acctOpen, page: "settings" })}
  ${renderAddSheet(s.add, { publicUrl: s.publicUrl, now: s.now, agents: s.agents })}
  <main id="settings-main" class="settings-main">
    <a class="linkbtn back" href="/">${ICON.arrowLeft()}Today</a>
    <h1 class="h-page">Settings</h1>
    ${when(s.reconnecting, `<div role="status" class="reconnecting enter" data-key="reconnecting"><span class="dot dot-pending"></span>Updates paused. Reconnecting.</div>`)}
    <div class="settings-cols">
      <nav aria-label="Settings sections" class="side"><ul class="side-list">
        <li><a class="sidelink" href="#people">People</a></li>
        <li><a class="sidelink" href="#computers">Computers</a></li>
        <li><a class="sidelink" href="#account">Account</a></li>
      </ul></nav>
      <div class="sections">
        ${renderPeople(s)}
        ${renderComputers(s)}
        ${renderAccount(s)}
      </div>
    </div>
  </main>
</div>`;
}

/** A fresh Settings state from the server's first data. */
export function settingsState(data: {
  me: SettingsState["me"];
  publicUrl: string;
  agents: AgentView[];
  people: { people: PersonRow[]; invites: InviteView[]; claims: ClaimView[] } | null;
  computers: ComputerView[] | null;
  passkeys: PasskeyView[] | null;
  passwords?: boolean;
  canInvite?: boolean;
  now: number;
}): SettingsState {
  return {
    now: data.now,
    me: data.me,
    publicUrl: data.publicUrl,
    agents: data.agents,
    people: data.people?.people ?? null,
    invites: data.people?.invites ?? [],
    claims: data.people?.claims ?? [],
    computers: data.computers,
    passkeys: data.passkeys,
    passwords: data.passwords ?? true,
    canInvite: data.canInvite ?? false,
    handleForm: null,
    acctOpen: false,
    add: null,
    reconnecting: false,
    links: {},
    copied: {},
    invite: null,
    peopleNotice: "",
    compNotice: "",
    confirmMember: null,
    confirmComputer: null,
    confirmAgent: null,
    nameForm: null,
    passwordForm: null,
    passwordChanged: false,
    passkeyForm: null,
    passkeysSupported: false,
    accountError: "",
    busy: null,
  };
}
