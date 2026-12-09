// Browser code for /join: one click copies the link, and an address that names a part of the page (#why, #wake)
// opens the folded part that holds it.
for (const button of document.querySelectorAll<HTMLButtonElement>("button[data-copy]")) {
  const label = button.textContent ?? "";
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy ?? "");
      button.textContent = button.dataset.copied ?? "Copied";
    } catch {
      button.textContent = "Select the link to copy";
    }
    setTimeout(() => (button.textContent = label), 2000);
  });
}

function openTarget(): void {
  const id = decodeURIComponent(location.hash.slice(1));
  const target = id ? document.getElementById(id) : null;
  if (!target) return;
  for (let el: HTMLElement | null = target; el; el = el.parentElement)
    if (el instanceof HTMLDetailsElement) el.open = true;
  target.scrollIntoView();
}

openTarget();
window.addEventListener("hashchange", openTarget);

export {};
