/*
 * One polite live region for the whole app, for changes a screen reader would otherwise miss (a table column moved).
 * Created at the end of <body> when this module loads (some screen readers skip the first change of a region that was
 * just inserted), so it adds no element next to the component that announces.
 */

let region: HTMLElement | null = null;
let pending: ReturnType<typeof setTimeout> | undefined;

function ensureRegion(): HTMLElement {
  if (!region?.isConnected) {
    region = document.createElement("div");
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    region.className = "sr-only";
    document.body.append(region);
  }
  return region;
}

if (typeof document !== "undefined" && document.body) ensureRegion();

export function announce(message: string): void {
  if (typeof document === "undefined") return;
  const el = ensureRegion();
  // Emptied first and filled a moment later: the same message twice in a row is read again, and a focus change made
  // together with the announcement (the moved header) is read before it, not over it.
  el.textContent = "";
  clearTimeout(pending);
  pending = setTimeout(() => {
    el.textContent = message;
  }, 100);
}
