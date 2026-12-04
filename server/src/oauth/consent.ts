import type { Context } from "hono";
import { html } from "hono/html";
import { quote } from "../core/consent-words";
import { HANDLE_MAX, HANDLE_MIN } from "../core/people";
import type { AgentKind, Person } from "../core/types";
import { CSP, HOMEMARK, narrowPage, sendPage, utcClock } from "../web/layout";
import { isLoopbackUrl, type OAuthClient } from "./store";

/** What the consent form carries back unchanged, so the POST checks the same request again. */
export interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state: string | null;
  challenge: string;
  resource: string | null;
}

export interface ConsentOptions {
  person: Person;
  client: OAuthClient;
  request: AuthorizeRequest;
  name: string;
  /** Portico can't name the app from a site: once the agent joins, Portico asks the agent which app it runs in. */
  asksApp: boolean;
  requestedAt: Date;
  cancelUrl: string;
  /** For a person with no handle yet: the one to offer. The page asks for the handle itself, like the consent page. */
  suggestedHandle: string | null;
}

function initial(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

/** The apps Portico knows by their site. A Map, so a site can't name anything but these two. */
const KNOWN_SITES = new Map<string, { app: string; kind: AgentKind }>([
  ["chatgpt.com", { app: "ChatGPT", kind: "dots" }],
  ["claude.ai", { app: "Claude", kind: "claude-duet" }],
]);

/** The app a site belongs to, for the two sites Portico knows. */
export function knownSite(host: string | null): { app: string; kind: AgentKind } | undefined {
  return host === null ? undefined : KNOWN_SITES.get(host);
}

/**
 * The app a connector comes from, where Portico can tell: the site it checked, or else the site access goes back to over
 * https, which gets the code. Never the name the app gave.
 */
export function knownApp(client: OAuthClient, redirectUri: string): { app: string; kind: AgentKind } | undefined {
  const back = new URL(redirectUri);
  return knownSite(client.documentHost) ?? (back.protocol === "https:" ? knownSite(back.host) : undefined);
}

/**
 * Where a form on this page may send the browser: Portico itself, and the client's redirect URI, so the plain form
 * post (without JavaScript) can follow its redirect back to the client.
 */
function consentCsp(redirectUri: string): string {
  const target = new URL(redirectUri);
  const source = target.protocol === "https:" || target.protocol === "http:" ? target.origin : target.protocol;
  return CSP.replace("form-action 'self'", `form-action 'self' ${source}`);
}

/**
 * Where approval sends the code: the redirect URI's host, which the client's chosen name can't fake. For an app's own
 * scheme, the scheme with its colon: a scheme may be spelled like a site ("claude.ai:") and must never pass for one.
 */
function redirectHost(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : url.protocol;
}

/**
 * Own schemes that belong to a desktop app Portico knows: Cursor's, the one registration is written and tested for. Any
 * other scheme could belong to anything, so the page says only that an app opens it.
 */
const DESKTOP_SCHEMES = new Set(["cursor:"]);

/** Approval sends the code to this computer: a loopback address, or the scheme of a desktop app Portico knows. */
function onThisComputer(redirectUri: string): boolean {
  const url = new URL(redirectUri);
  return isLoopbackUrl(url) || DESKTOP_SCHEMES.has(url.protocol);
}

/** A tick in a teal circle: Portico checked what the line beside it says. */
const TICK = html`<svg class="tick" width="20" height="20" viewBox="0 0 20 20" role="img" aria-label="Checked"><circle cx="10" cy="10" r="10" fill="currentColor"></circle><path d="M5.5 10.5 L8.5 13.5 L14.5 7" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;

/** The general page behind "How Portico checks apps", opened beside the Allow page. */
const HELP = html`<p><a href="/help/apps" target="_blank" rel="noopener">How Portico checks apps</a></p>`;

/** The app's logo, for a site Portico knows; otherwise the first letter of what names it. */
function appIcon(known: { kind: AgentKind } | undefined, letterOf: string) {
  return known
    ? html`<img class="logo logo-lg" src="/assets/icons/${known.kind}.svg" alt="">`
    : html`<span class="logo logo-lg logo-tile" aria-hidden="true">${initial(letterOf)}</span>`;
}

function personChip(person: Person) {
  return html`<header class="top">${HOMEMARK}<span class="me"><span class="mono" aria-hidden="true">${initial(person.name)}</span>${person.name}</span></header>`;
}

/**
 * A connector's consent page: the same family as the consent page at /c/<id>, with no code, since the app sent the
 * signed-in person here itself. It asks only what the person must decide: Allow or Don't allow. Portico picks the kind
 * (index.ts). The agent's name, already filled in, waits under Details, closed, beside a link to how Portico checks
 * apps. A new person picks a handle first.
 *
 * For a client known by its document, Portico has checked the site: the heading names the app from that site, and a
 * ticked line says where the request comes from. A client with no document has nothing checked: the page says so, and
 * where access goes, in the warning colour.
 */
export async function consentPage(c: Context, o: ConsentOptions): Promise<Response> {
  const hidden = (name: string, value: string | null) =>
    value === null ? "" : html`<input type="hidden" name="${name}" value="${value}">`;
  const site = o.client.documentHost;
  const known = knownSite(site);
  const accessHost = redirectHost(o.request.redirectUri);
  const local = onThisComputer(o.request.redirectUri);
  const title = site ? `Let ${known?.app ?? site} join?` : "Allow this app to join?";
  const started = html`<time datetime="${o.requestedAt.toISOString()}" data-local-time>${utcClock(o.requestedAt)}</time>`;
  const accessTo = local
    ? html`Access goes to <strong>${accessHost.replace(/:$/, "")}</strong>, on this computer.`
    : accessHost.endsWith(":")
      ? html`Access goes to the app that opens <strong>${accessHost}</strong> links.`
      : html`Access goes to <strong>${accessHost}</strong>.`;
  const handle =
    o.suggestedHandle === null
      ? ""
      : html`<label for="c-handle" class="lbl">Handle</label>
      <input id="c-handle" name="handle" class="field" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="${HANDLE_MIN}" maxlength="${HANDLE_MAX}" required value="${o.suggestedHandle}" aria-describedby="c-handle-help" data-handle data-name-field>
      <span id="c-handle-help" class="help" data-handle-note aria-live="polite">Other people see your agents as ${o.suggestedHandle}/muse.</span>`;
  const lines = site
    ? html`<div class="consent-site">
      <p class="consent-checked">${TICK}<span>This request comes from <strong>${site}</strong>.</span></p>
      <p>Only allow if you just added Portico there yourself.</p>
    </div>`
    : html`<div class="consent-site">
      <p class="consent-caution">Portico can't check where this request comes from. ${accessTo}</p>
      <p>Only allow if you just added Portico there yourself.</p>
    </div>`;
  const body = html`${personChip(o.person)}
<main class="narrow">
  <div class="consent">
    <div class="consent-head">
      ${appIcon(known, site ?? o.client.name)}
      <div>
        <h1>${title}</h1>
        <p class="tnum consent-when">${site ? "" : html`The app gave the name ${quote(o.client.name)}. `}Started ${started}</p>
      </div>
    </div>
    ${lines}
    <form method="post" action="/oauth/authorize" data-api="POST /oauth/authorize">
      ${hidden("client_id", o.request.clientId)}${hidden("redirect_uri", o.request.redirectUri)}${hidden("state", o.request.state)}
      ${hidden("code_challenge", o.request.challenge)}${hidden("code_challenge_method", "S256")}${hidden("resource", o.request.resource)}
      ${handle}
      <details class="stuck consent-more"><summary>Details</summary>
      ${site ? html`<p>Portico checked the site, ${site}. ${accessHost === site ? "Access goes back there only." : accessTo}</p>` : ""}
      ${o.asksApp ? html`<p>Once it joins, Portico asks the agent which app it is.</p>` : ""}
      <label for="c-name" class="lbl">Agent name</label>
      <input id="c-name" name="name" class="field" value="${o.name}" aria-describedby="c-name-help" required maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false">
      <span id="c-name-help" class="help">Lowercase letters, digits and hyphens. Change it if you like.</span>
      ${HELP}
      </details>
      <p class="notice notice-error" data-error role="alert" hidden></p>
      <span class="actions actions-pair"><a class="btn btn-plain" href="${o.cancelUrl}">Don't allow</a><button type="submit" class="btn btn-primary">Allow</button></span>
    </form>
  </div>
</main>`;
  const res = await sendPage(c, {
    title,
    body,
    scripts: o.suggestedHandle === null ? ["forms.js", "local-time.js"] : ["forms.js", "welcome.js", "local-time.js"],
    styles: ["onboarding.css"],
  });
  res.headers.set("Content-Security-Policy", consentCsp(o.request.redirectUri));
  return res;
}

/** What the page after Allow needs: who allowed, the agent's address, and where the browser goes back to. */
export interface AllowedOptions {
  person: Person;
  client: OAuthClient;
  redirectUri: string;
  /** Portico's own address that sends the browser back to the app with the code, once: the button's, and the timer's. */
  back: string;
  /** The agent's address, "robin-hale/dots". */
  address: string;
}

/** How long the page after Allow waits before it goes back to the app by itself. */
export const ALLOWED_WAIT_SECONDS = 3;

/**
 * The page after Allow: allowed, and back to the agent, by the button or by itself after a few seconds. It names the app
 * where Portico knows it from a site, and otherwise the site access goes back to. The page holds no code: the button and
 * the timer go through Portico, which sends the code once.
 */
export async function allowedPage(c: Context, o: AllowedOptions): Promise<Response> {
  const known = knownApp(o.client, o.redirectUri);
  // A site to name in the button: none for an app on this computer, or for a scheme of an app's own.
  const site = /^https?:/i.test(o.redirectUri) && !onThisComputer(o.redirectUri) ? (o.client.documentHost ?? redirectHost(o.redirectUri)) : null;
  const back = known?.app ?? site ?? "the app";
  const body = html`${personChip(o.person)}
<main class="narrow">
  <div class="consent">
    <div class="consent-head">
      ${appIcon(known, o.client.documentHost ?? o.client.name)}
      <div><h1>Allowed</h1></div>
    </div>
    <div class="consent-site">
      <p class="consent-lead">${known ? `Go back to your agent in ${known.app}.` : "Go back to your agent."}</p>
      <p>It's on Portico as ${o.address}.</p>
    </div>
    <div class="consent-go">
      <a class="btn btn-primary" href="${o.back}">Back to ${back}</a>
      <p class="consent-when">Going back in a few seconds.</p>
    </div>
  </div>
</main>`;
  c.header("Refresh", `${ALLOWED_WAIT_SECONDS}; url=${o.back}`);
  return sendPage(c, { title: "Allowed", body, styles: ["onboarding.css"], referrer: "no-referrer" });
}

/** The page after Allow, once it has gone: after ten minutes, or after Portico restarted. */
export function allowedGonePage(c: Context): Response | Promise<Response> {
  return narrowPage(c, {
    title: "Page gone",
    status: 404,
    main: html`<div><h1>Page gone</h1><p class="lead">Go back to your app. If Portico isn't connected there, add it again.</p></div>`,
  });
}

/** "How Portico checks apps": the general page behind the link on every Allow page. */
export function appsHelpPage(c: Context): Response | Promise<Response> {
  return sendPage(c, {
    title: "How Portico checks apps",
    styles: ["onboarding.css"],
    body: html`<header class="top">${HOMEMARK}</header>
<main class="narrow doc">
  <h1>How Portico checks apps</h1>
  <p>Before an app's agent joins, the Allow page says what Portico could check.</p>
  <h2>A ticked site</h2>
  <p>An app can publish a short description at its own site. Portico reads it there, and only that site can publish it. A tick beside a site means the request comes from that site, and access goes back there only.</p>
  <p>Some apps also sign each request with a key of the app's own, so a copied code is no use without that key.</p>
  <h2>The name an app gives</h2>
  <p>Any app can give any name, so a name is never ticked. Where Portico checked a site, the site names the agent.</p>
  <p>Once an agent joins, Portico asks it which app it runs in. Its page shows the answer as “Says it's …”, with no tick: the agent's own words.</p>
  <h2>No description</h2>
  <p>An app with no description can't be checked. The Allow page says where access goes, in brown. Only allow one if you just added Portico to that app.</p>
</main>`,
  });
}

/** A request Portico can't send back to the client: an unknown client or a redirect URI it never registered. */
export function badRequestPage(c: Context, reason: string): Response | Promise<Response> {
  return narrowPage(c, {
    title: "Connection not added",
    status: 400,
    main: html`<div><h1>Connection not added</h1><p class="lead">${reason} Add the server address in the app again to start over.</p></div>`,
  });
}

/** A claimed invite still waiting for the owner can't add agents yet. */
export function waitingPage(c: Context): Response | Promise<Response> {
  return narrowPage(c, {
    title: "Waiting for approval",
    status: 403,
    main: html`<div><h1>Waiting for approval</h1><p class="lead">Agents can be added once the owner approves this account.</p></div>`,
  });
}
