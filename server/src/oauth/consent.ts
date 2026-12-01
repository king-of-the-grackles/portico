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

/**
 * For a client known by its document: two short lines up front, and how it was checked under Details, closed, as on
 * the computer and app Allow pages. The line about signing is there only when the document says the app signs.
 */
function verified(site: string, documentUrl: string, accessHost: string, signs: boolean) {
  const access = accessHost === site ? html`back to ${quote(site)}` : html`to <strong>${quote(accessHost)}</strong>, on your own computer`;
  return {
    lines: html`<p class="consent-where"><strong>Verified: this request comes from ${quote(site)}.</strong><br>Only allow if you just added Portico there yourself.</p>`,
    // Below the head, not inside it: opening it then leaves the logo where it was.
    details: html`<details class="stuck"><summary>Details</summary>
    <ul>
    <li>Portico read this app's description from ${quote(documentUrl)}, which only ${quote(site)} can publish, and access goes ${access}.</li>
    ${signs ? html`<li>The app signs its requests for access with its own key.</li>` : ""}
    <li>Portico checked the site, not the name the app gave.</li>
    </ul></details>`,
  };
}

/**
 * A connector's consent page: the same family as the consent page at /c/<id>, with no code, since the app sent the
 * signed-in person here itself. Portico's own words, the app's name as a quote, a handle the first time, a Name, a
 * kind, then Don't allow and Allow.
 */
export async function consentPage(c: Context, o: ConsentOptions): Promise<Response> {
  const hidden = (name: string, value: string | null) =>
    value === null ? "" : html`<input type="hidden" name="${name}" value="${value}">`;
  const where = o.client.documentHost
    ? verified(o.client.documentHost, o.client.documentUrl ?? o.client.documentHost, redirectHost(o.request.redirectUri), o.client.authMethod === "private_key_jwt")
    : null;
  const body = html`<header class="top">${HOMEMARK}<span class="me"><span class="mono" aria-hidden="true">${initial(o.person.name)}</span>${o.person.name}</span></header>
<main class="narrow">
  <div class="consent">
    <div class="consent-head">
      <span class="logo logo-lg logo-tile" aria-hidden="true">${initial(o.client.name)}</span>
      <div>
        <h1>Allow this app to join?</h1>
        <p class="tnum consent-when">The app gave the name ${quote(o.client.name)}. Started <time datetime="${o.requestedAt.toISOString()}" data-local-time>${utcClock(o.requestedAt)}</time></p>
        ${
          where
            ? where.lines
            : html`<p class="consent-where">Access goes to <strong>${quote(redirectHost(o.request.redirectUri))}</strong>. Any app can use that name: only allow if you just added Portico in your own app and that address belongs to it.</p>`
        }
      </div>
    </div>
    ${where ? where.details : ""}
    <form method="post" action="/oauth/authorize" data-api="POST /oauth/authorize">
      ${hidden("client_id", o.request.clientId)}${hidden("redirect_uri", o.request.redirectUri)}${hidden("state", o.request.state)}
      ${hidden("code_challenge", o.request.challenge)}${hidden("code_challenge_method", "S256")}${hidden("resource", o.request.resource)}
      ${
        o.suggestedHandle === null
          ? ""
          : html`<label for="c-handle" class="lbl">Handle</label>
      <input id="c-handle" name="handle" class="field" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="${HANDLE_MIN}" maxlength="${HANDLE_MAX}" required value="${o.suggestedHandle}" aria-describedby="c-handle-help" data-handle>
      <span id="c-handle-help" class="help" data-handle-note aria-live="polite">Other people see your agents as ${o.suggestedHandle}/muse.</span>`
      }
      <label for="c-name" class="lbl">Agent name</label>
      <input id="c-name" name="name" class="field" value="${o.name}" aria-describedby="c-name-help" required maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false">
      <span id="c-name-help" class="help">Lowercase letters, digits and hyphens.</span>
      <fieldset class="kinds">
        <legend class="lbl">Kind</legend>
        ${CONNECTOR_CHOICES.map(
          (choice) =>
            html`<label class="kind"><input type="radio" name="kind" value="${choice.kind}"${choice.kind === o.kind ? html` checked` : ""}>${choice.label}</label>`,
        )}
      </fieldset>
      <p class="notice notice-error" data-error role="alert" hidden></p>
      <span class="actions"><a class="btn btn-secondary" href="${o.cancelUrl}">Don't allow</a><button type="submit" class="btn btn-primary">Allow</button></span>
    </form>
  </div>
</main>`;
  const res = await sendPage(c, {
    title: "Allow this app to join?",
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
