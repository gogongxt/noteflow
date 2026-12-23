// Narrow-viewport sidebar drawer (open/close, backdrop, Escape, focus restore).
import { onNavigate } from "./spa.js";
import { mqSidebarDrawer, mqSidebarDock } from "./breakpoints.js";

export function initDrawer(): void {
  const sidebar = document.getElementById("sidebar");
  if (!sidebar) return;

  const backdrop = document.getElementById("nav-backdrop");
  const mqDrawer = window.matchMedia(mqSidebarDrawer);
  let lastFocus: HTMLElement | null = null;

  const isOpen = (): boolean => document.body.classList.contains("nav-open");
  // The toggle (the brand mark) lives in the header, which soft navigation replaces.
  const toggle = (): HTMLElement | null => document.getElementById("menu-toggle");

  const open = (): void => {
    if (isOpen()) return;
    lastFocus = document.activeElement as HTMLElement | null;
    document.body.classList.add("nav-open");
    toggle()?.setAttribute("aria-expanded", "true");
    if (backdrop) backdrop.hidden = false;
    const home = sidebar.querySelector<HTMLElement>(".drawer-nav a");
    const first = home?.getClientRects().length ? home : sidebar.querySelector<HTMLElement>("[data-tree-all]");
    first?.focus({ preventScroll: true });
  };

  const close = (restore = true): void => {
    if (!isOpen()) return;
    document.body.classList.remove("nav-open");
    toggle()?.setAttribute("aria-expanded", "false");
    if (backdrop) setTimeout(() => !isOpen() && (backdrop.hidden = true), 220);
    if (restore) lastFocus?.focus?.({ preventScroll: true });
  };

  document.addEventListener("click", (e) => {
    const target = e.target as Element | null;
    if (target?.closest?.("#menu-toggle")) {
      if (mqDrawer.matches) isOpen() ? close() : open();
      return;
    }
    if (target?.closest?.("#nav-backdrop")) close();
  });

  // tree.ts may prevent the click (a group title that only expanded); a next
  // task is the first point after every listener has run.
  sidebar.addEventListener("click", (e) => {
    if (!mqDrawer.matches) return;
    const link = (e.target as Element).closest("a[href]");
    if (!link) return;
    if (link.closest(".drawer-nav")) return close();
    setTimeout(() => {
      if (!e.defaultPrevented) close(false);
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) close();
  });

  // The button reflects the drawer only on narrow screens.
  const syncBtn = (): void => {
    if (mqDrawer.matches) toggle()?.setAttribute("aria-expanded", String(isOpen()));
  };
  window.matchMedia(mqSidebarDock).addEventListener?.("change", (e) => {
    if (e.matches) close(false);
    else syncBtn();
  });

  // Close an open drawer so the swapped-in page is not hidden behind it.
  onNavigate(() => close(false));
  onNavigate(syncBtn);
  syncBtn();
}
