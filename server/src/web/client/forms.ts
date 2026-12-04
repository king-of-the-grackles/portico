// Browser code for standalone pages (setup, sign in, invites, consent). A form with data-api posts its fields as JSON
// to the person API: data-api="POST /api/session". On success the page goes to data-next, or to the answer's `next`,
// or reloads. On failure the message shows in the form's [data-error] element.
import { api, ApiError } from "./api.js";
import { dashNameFields } from "./name-field.js";

dashNameFields();

function fields(form: HTMLFormElement, submitter: HTMLElement | null): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const el of Array.from(form.elements)) {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) continue;
    if (!el.name || el.disabled) continue;
    // A tick that widens an answer is not a field of its own: see below.
    if (el instanceof HTMLInputElement && el.dataset.sets !== undefined) continue;
    if (el instanceof HTMLInputElement && el.type === "checkbox" && el.dataset.list !== undefined) {
      // Ticks that make a list: every ticked value under the one name, and an empty list when none is ticked.
      const list = Array.isArray(body[el.name]) ? (body[el.name] as string[]) : [];
      if (el.checked) list.push(el.value);
      body[el.name] = list;
    } else if (el instanceof HTMLInputElement && el.type === "checkbox") body[el.name] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === "radio") {
      if (el.checked) body[el.name] = el.value;
    } else body[el.name] = el.value;
  }
  // Secrets ride in the link's fragment, which browsers never send: fields marked data-fragment take it from there.
  for (const el of Array.from(form.querySelectorAll<HTMLInputElement>("input[data-fragment]"))) {
    body[el.name] = decodeURIComponent(location.hash.replace(/^#/, ""));
  }
  // A form with two answers (Allow, Don't allow) names each on its button: the one pressed goes along.
  if (submitter instanceof HTMLButtonElement && submitter.name) body[submitter.name] = submitter.value;
  // A tick box that widens one answer: <input type="checkbox" data-sets="decision" data-when="allow_once"
  // value="always_allow">. Only while it is ticked, and only when the button pressed gave exactly the answer named in
  // data-when, the tick's own value goes in that answer's place. Every other press goes as the button says, so a
  // button never carries more than its label.
  for (const el of Array.from(form.querySelectorAll<HTMLInputElement>('input[type="checkbox"][data-sets]'))) {
    const field = el.dataset.sets!;
    if (el.checked && !el.disabled && el.dataset.when !== undefined && body[field] === el.dataset.when) body[field] = el.value;
  }
  return body;
}

async function submit(form: HTMLFormElement, submitter: HTMLElement | null): Promise<void> {
  const [method, path] = (form.dataset.api ?? "").split(" ");
  if (!method || !path) return;
  const error = form.querySelector<HTMLElement>("[data-error]");
  const buttons = Array.from(form.querySelectorAll<HTMLButtonElement>("button[type=submit]"));
  if (error) error.hidden = true;
  for (const button of buttons) button.disabled = true;
  try {
    const answer = (await api<{ next?: unknown } | null>(method, path, fields(form, submitter))) ?? {};
    form.dispatchEvent(new CustomEvent("portico:done"));
    const next = form.dataset.next ?? (typeof answer.next === "string" ? answer.next : null);
    if (next) location.assign(next);
    else location.reload();
  } catch (err) {
    if (error) {
      error.textContent = err instanceof ApiError ? err.message : "Something went wrong. Try again.";
      error.hidden = false;
    }
    for (const button of buttons) button.disabled = false;
  }
}

// A field the browser won't take, inside a closed Details: open it, so the browser can point at the field. Closed, the
// press does nothing and says nothing.
document.addEventListener(
  "invalid",
  (event) => {
    const details = event.target instanceof Element ? event.target.closest("details") : null;
    if (details) details.open = true;
  },
  true,
);

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !form.dataset.api) return;
  event.preventDefault();
  void submit(form, (event as SubmitEvent).submitter);
});
