// The name fields: an agent's name and a person's handle, which hold lowercase letters, digits and single dashes. A space
// typed or pasted into one becomes a dash as it lands, as Slack does with channel names. Every field marked
// data-name-field gets this, on every page that loads app.js or forms.js. It only saves a correction: the page and the
// server check each name by the same rules as before.

/** A name with each run of spaces made one dash, and where the caret goes: "launch |" is "launch-|". */
export function dashSpaces(value: string, caret: number): { value: string; caret: number } {
  const before = value.slice(0, caret).replace(/\s+/g, "-");
  return { value: before + value.slice(caret).replace(/\s+/g, "-"), caret: before.length };
}

/** Puts the dashes in a name field's value. True when it changed. */
function dash(field: HTMLInputElement): boolean {
  if (!/\s/.test(field.value)) return false;
  const next = dashSpaces(field.value, field.selectionStart ?? field.value.length);
  field.value = next.value;
  field.setSelectionRange(next.caret, next.caret);
  return true;
}

function nameField(target: EventTarget | null): HTMLInputElement | null {
  return target instanceof HTMLInputElement && target.hasAttribute("data-name-field")
    ? target
    : null;
}

/** Listens on the whole page in the capture phase, so a name field holds its dashes before the page's own listeners read it. */
export function dashNameFields(): void {
  document.addEventListener(
    "input",
    (event) => {
      const field = nameField(event.target);
      // A word a phone keyboard is still composing is left alone until it is done.
      if (field && !(event instanceof InputEvent && event.isComposing)) dash(field);
    },
    true,
  );
  document.addEventListener(
    "compositionend",
    (event) => {
      const field = nameField(event.target);
      if (field && dash(field)) field.dispatchEvent(new Event("input", { bubbles: true }));
    },
    true,
  );
}
