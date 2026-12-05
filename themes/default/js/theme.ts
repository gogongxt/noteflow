// Theme toggle; delegated because soft navigation replaces the header.
import { readStore, writeStore } from "./store.js";
import { onNavigate } from "./spa.js";
import { uiStrings } from "./strings.js";

const root = document.documentElement;
const mqDark = window.matchMedia("(prefers-color-scheme: dark)");

export function initTheme(): void {
  if (!document.querySelector("[data-theme-toggle]")) return;

  const effective = (): string => root.dataset.theme || (mqDark.matches ? "dark" : "light");

  const sync = (): void => {
    const dark = effective() === "dark";
    for (const btn of document.querySelectorAll<HTMLElement>("[data-theme-toggle]")) {
      btn.setAttribute("aria-pressed", String(dark));
      btn.title = dark ? uiStrings().switchLight : uiStrings().switchDark;
    }
  };

  document.addEventListener("click", (e) => {
    if (!(e.target as Element | null)?.closest?.("[data-theme-toggle]")) return;
    const next = effective() === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    writeStore(localStorage, "theme", next);
    sync();
  });

  // Without a stored choice the page follows the system (theme-init.ts decides
  // the same way), so a scheme change while the tab is open must repaint it.
  const onScheme = (): void => {
    const stored = readStore(localStorage, "theme");
    if (stored !== "dark" && stored !== "light") root.dataset.theme = mqDark.matches ? "dark" : "light";
    sync();
  };
  mqDark.addEventListener?.("change", onScheme);

  sync();
  onNavigate(sync);
}
