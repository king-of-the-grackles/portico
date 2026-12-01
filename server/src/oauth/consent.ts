import type { Context } from "hono";
import { html } from "hono/html";
import { quote } from "../core/consent-words";
import { HANDLE_MAX, HANDLE_MIN } from "../core/people";
import type { AgentKind, Person } from "../core/types";
import { CSP, HOMEMARK, narrowPage, sendPage, utcClock } from "../web/layout";
import type { OAuthClient } from "./store";

/** The kinds a connector can be, as the consent page offers them. */
export const CONNECTOR_CHOICES: { kind: AgentKind; label: string }[] = [
  { kind: "dots", label: "ChatGPT/Dots" },
  { kind: "claude-duet", label: "Claude Duet" },
  { kind: "other", label: "Other" },
];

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
  kind: AgentKind;
  requestedAt: Date;
  cancelUrl: string;
  /** For a person with no handle yet: the one to offer. The page asks for the handle itself, like the consent page. */
  suggestedHandle: string | null;
}

function initial(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

/**
 * The apps Portico knows by their site: for a connector verified from one of these, the page names the app and Portico
 * picks the kind. A Map, so a site can't name anything but these two.
 */
const KNOWN_SITES = new Map<string, { app: string; kind: AgentKind }>([
  ["chatgpt.com", { app: "ChatGPT", kind: "dots" }],
  ["claude.ai", { app: "Claude", kind: "claude-duet" }],
]);

/** The kind of a connector verified from its site: the site's own kind, or Other for a site Portico doesn't know. */
export function siteKind(site: string): AgentKind {
  return KNOWN_SITES.get(site)?.kind ?? "other";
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

/** Where approval sends the code: the redirect URI's host, which the client's chosen name can't fake. */
function redirectHost(redirectUri: string): string {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : url.protocol.replace(/:$/, "");
}

/** A tick in a teal circle: Portico checked what the line beside it says. */
const TICK = html`<svg class="tick" width="20" height="20" viewBox="0 0 20 20" role="img" aria-label="Checked"><circle cx="10" cy="10" r="10" fill="currentColor"></circle><path d="M5.5 10.5 L8.5 13.5 L14.5 7" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;

/**
 * A connector's consent page: the same family as the consent page at /c/<id>, with no code, since the app sent the
 * signed-in person here itself.
 *
 * For a client known by its document, Portico has checked the site, so the page asks only what the person must decide:
 * the heading names the app from that site, a ticked line says where the request comes from, and Portico picks the
 * kind. The agent's name, already filled in, and how the site was checked wait under Details, closed, as on the
 * computer and app Allow pages. A client with no document has nothing checked: the page says where access goes, in the
 * warning colour, and asks for the name and the kind. A new person picks a handle first, either way.
 */
export async function consentPage(c: Context, o: ConsentOptions): Promise<Response> {
  const hidden = (name: string, value: string | null) =>
    value === null ? "" : html`<input type="hidden" name="${name}" value="${value}">`;
  const site = o.client.documentHost;
  const known = site ? KNOWN_SITES.get(site) : undefined;
  const accessHost = redirectHost(o.request.redirectUri);
  const title = site ? `Let ${known?.app ?? site} join?` : "Allow this app to join?";
  const started = html`<time datetime="${o.requestedAt.toISOString()}" data-local-time>${utcClock(o.requestedAt)}</time>`;
  // Portico's own logo for a site it knows; otherwise the first letter of what the heading names.
  const icon = known
    ? html`<img class="logo logo-lg" src="/assets/icons/${o.kind}.svg" alt="">`
    : html`<span class="logo logo-lg logo-tile" aria-hidden="true">${initial(site ?? o.client.name)}</span>`;
  const handle =
    o.suggestedHandle === null
      ? ""
      : html`<label for="c-handle" class="lbl">Handle</label>
      <input id="c-handle" name="handle" class="field" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="${HANDLE_MIN}" maxlength="${HANDLE_MAX}" required value="${o.suggestedHandle}" aria-describedby="c-handle-help" data-handle>
      <span id="c-handle-help" class="help" data-handle-note aria-live="polite">Other people see your agents as ${o.suggestedHandle}/muse.</span>`;
  const name = (help: string) => html`<label for="c-name" class="lbl">Agent name</label>
      <input id="c-name" name="name" class="field" value="${o.name}" aria-describedby="c-name-help" required maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false">
      <span id="c-name-help" class="help">${help}</span>`;
  const kindLabel = CONNECTOR_CHOICES.find((choice) => choice.kind === o.kind)?.label ?? "Other";
  const verified = site
    ? {
        lines: html`<div class="consent-site">
      <p class="consent-checked">${TICK}<span>This request comes from <strong>${site}</strong>.</span></p>
      <p>Only allow if you just added Portico there yourself.</p>
    </div>`,
        fields: html`${hidden("kind", o.kind)}
      ${handle}
      <details class="stuck consent-more"><summary>Details</summary>
      <ul>
      <li>The app gave the name ${quote(o.client.name)}. Portico checked the site, not the name.</li>
      <li>Portico read this app's description from ${quote(o.client.documentUrl ?? site)}, which only ${quote(site)} can publish, and access goes ${accessHost === site ? html`back to ${quote(site)}` : html`to <strong>${quote(accessHost)}</strong>, on your own computer`}.</li>
      ${o.client.authMethod === "private_key_jwt" ? html`<li>The app signs its requests for access with its own key.</li>` : ""}
      ${known ? html`<li>It shows in Portico as ${kindLabel}, from its site.</li>` : ""}
      </ul>
      ${name("Lowercase letters, digits and hyphens. Change it if you like.")}
      </details>`,
      }
    : null;
  const body = html`<header class="top">${HOMEMARK}<span class="me"><span class="mono" aria-hidden="true">${initial(o.person.name)}</span>${o.person.name}</span></header>
<main class="narrow">
  <div class="consent">
    <div class="consent-head">
      ${icon}
      <div>
        <h1>${title}</h1>
        <p class="tnum consent-when">${verified ? html`Started ${started}` : html`The app gave the name ${quote(o.client.name)}. Started ${started}`}</p>
        ${verified ? "" : html`<p class="consent-where">Access goes to <strong>${quote(accessHost)}</strong>. Any app can use that name: only allow if you just added Portico in your own app and that address belongs to it.</p>`}
      </div>
    </div>
    ${verified ? verified.lines : ""}
    <form method="post" action="/oauth/authorize" data-api="POST /oauth/authorize">
      ${hidden("client_id", o.request.clientId)}${hidden("redirect_uri", o.request.redirectUri)}${hidden("state", o.request.state)}
      ${hidden("code_challenge", o.request.challenge)}${hidden("code_challenge_method", "S256")}${hidden("resource", o.request.resource)}
      ${
        verified
          ? verified.fields
          : html`${handle}
      ${name("Lowercase letters, digits and hyphens.")}
      <fieldset class="kinds">
        <legend class="lbl">Kind</legend>
        ${CONNECTOR_CHOICES.map(
          (choice) =>
            html`<label class="kind"><input type="radio" name="kind" value="${choice.kind}"${choice.kind === o.kind ? html` checked` : ""}>${choice.label}</label>`,
        )}
      </fieldset>`
      }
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
