// Sidebar collapse, resize, and scroll restoration.
import { readStore, writeStore } from "./store.js";
import { onNavigate } from "./spa.js";
import { uiStrings } from "./strings.js";
import { mqSidebarDock } from "./breakpoints.js";

const root = document.documentElement;

export function initSidebarCollapse(): void {
  if (!document.querySelector("[data-sidebar-collapse]")) return;

  const mqWide = window.matchMedia(mqSidebarDock);
  const isCollapsed = (): boolean => root.dataset.sidebar === "collapsed";

  const sync = (): void => {
    if (!mqWide.matches) return; // narrow viewports: the drawer module owns the button
    const collapsed = isCollapsed();
    for (const b of document.querySelectorAll<HTMLElement>("[data-sidebar-collapse]")) {
      b.setAttribute("aria-expanded", String(!collapsed));
      b.setAttribute("aria-label", collapsed ? uiStrings().expandSidebar : uiStrings().collapseSidebar);
      b.title = `${collapsed ? uiStrings().expandSidebar : uiStrings().collapseSidebar} (\\)`;
    }
  };
  window.matchMedia(mqSidebarDock).addEventListener?.("change", sync);

  const apply = (collapsed: boolean): void => {
    if (collapsed) root.dataset.sidebar = "collapsed";
    else delete root.dataset.sidebar;
    writeStore(localStorage, "sidebar", collapsed ? "collapsed" : "expanded");
    sync();
  };

  // Delegated: soft navigation replaces the header.
  document.addEventListener("click", (e) => {
    if (!(e.target as Element | null)?.closest?.("[data-sidebar-collapse]")) return;
    if (mqWide.matches) apply(!isCollapsed());
  });

  onNavigate(sync);

  document.addEventListener("keydown", (e) => {
    if (e.key !== "\\" || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (!mqWide.matches) return;
    apply(!isCollapsed());
  });

  sync();
}

interface Splitter {
  size: () => number;
  min: () => number;
  max: () => number;
  apply: (px: number) => void;
  key: string;
  collapse?: () => void;
  reset?: () => void;
}

function bindSplitter(handle: HTMLElement, { size, min, max, apply, key, collapse, reset }: Splitter): void {
  const height = handle.getAttribute("aria-orientation") === "horizontal";
  // The history pane grows upwards; the sidebar grows to the right.
  const position = (e: PointerEvent) => height ? -e.clientY : e.clientX;
  const set = (px: number): number => {
    const minimum = min();
    // Separate snap points keep small pointer movements from toggling the pane repeatedly.
    if (collapse && px < minimum * (size() === 0 ? 0.75 : 0.25)) {
      collapse();
      return 0;
    }
    const value = Math.round(Math.min(max(), Math.max(minimum, px)));
    apply(value);
    return value;
  };
  const commit = (value: number): void => {
    if (value > 0) writeStore(localStorage, key, String(value));
  };
  const sync = (): void => {
    if (!handle.getClientRects().length) return;
    handle.setAttribute("aria-valuemin", String(collapse ? 0 : Math.round(min())));
    handle.setAttribute("aria-valuemax", String(Math.round(max())));
    handle.setAttribute("aria-valuenow", String(Math.round(size())));
  };
  const observer = new ResizeObserver(sync);
  observer.observe(handle.parentElement!);
  window.addEventListener("resize", sync);

  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary || root.hasAttribute("data-resizing")) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    root.dataset.resizing = height ? "height" : "width";
    const start = position(e);
    const initial = size();
    let target: number | undefined;
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== e.pointerId) return;
      const delta = position(ev) - start;
      if (delta || target !== undefined) target = set(initial + delta);
    };
    const end = (ev: PointerEvent): void => {
      if (ev.pointerId !== e.pointerId) return;
      delete root.dataset.resizing;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", end);
      if (target !== undefined) commit(target);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", end);
  });

  handle.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 48 : 16;
    const current = size();
    let target: number;
    if (e.key === (height ? "ArrowUp" : "ArrowRight")) target = Math.max(min(), current + step);
    else if (e.key === (height ? "ArrowDown" : "ArrowLeft")) target = current <= min() ? 0 : current - step;
    else if (e.key === "Home") target = 0;
    else if (e.key === "End") target = max();
    else return;
    e.preventDefault();
    commit(set(target));
  });

  handle.addEventListener("dblclick", () => {
    if (reset) {
      reset();
      writeStore(localStorage, key, "");
    } else commit(set(min()));
  });
}

export function initReadingResize(handle: HTMLElement, body: HTMLElement, key: string, expand: (open: boolean) => void): void {
  const nav = document.querySelector<HTMLElement>("#sidebar .sidebar-nav")!;
  const size = () => body.getBoundingClientRect().height;
  const restore = (): void => {
    const saved = Number(readStore(localStorage, key));
    body.style.setProperty("--rh-height", Number.isFinite(saved) && saved > 0 ? `${saved}px` : "");
  };
  const resize = (px?: number): void => {
    if (body.hidden) expand(true);
    body.style.setProperty("--rh-height", px === undefined ? "" : `${px}px`);
  };
  restore();
  bindSplitter(handle, {
    size,
    min: () => parseFloat(getComputedStyle(body).minHeight),
    max: () => size() + nav.getBoundingClientRect().height - parseFloat(getComputedStyle(nav).minHeight),
    apply: resize,
    collapse: () => {
      if (body.hidden) return;
      expand(false);
      restore();
    },
    reset: resize,
    key,
  });
}

export function initSidebarResize(): void {
  const handle = document.querySelector<HTMLElement>("[data-sidebar-resizer]");
  const sidebar = document.getElementById("sidebar");
  if (!handle || !sidebar) return;

  // Custom properties resolve to tokens ("17rem"); parse rem against root size.
  const toPx = (raw: string): number => {
    const v = parseFloat(raw);
    if (!Number.isFinite(v)) return 0;
    const rootPx = parseFloat(getComputedStyle(root).fontSize) || 16;
    return /rem\b/.test(raw.trim()) ? v * rootPx : v;
  };
  const width = () => sidebar.getBoundingClientRect().width;
  const min = () => toPx(getComputedStyle(root).getPropertyValue("--sidebar-w-min"));
  const max = () => Math.max(min(), window.innerWidth / 2);
  const apply = (px: number) => root.style.setProperty("--sidebar-preferred", `${px}px`);
  bindSplitter(handle, { size: width, min, max, apply, key: "sidebar-w" });
}

export function initSidebarScroll(): void {
  const nav = document.querySelector<HTMLElement>(".sidebar .sidebar-nav");
  if (!nav) return;

  const KEY = "sidebar-scroll";
  const stored = (): number => Number(readStore(sessionStorage, KEY));

  const revealCurrent = (): void => {
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (!active) return;
    const top = nav.scrollTop + active.getBoundingClientRect().top - nav.getBoundingClientRect().top;
    const bottom = top + active.offsetHeight;
    if (top < nav.scrollTop || bottom > nav.scrollTop + nav.clientHeight) {
      nav.scrollTop = Math.max(0, top - nav.clientHeight / 3);
    }
  };

  const restore = (value: number): void => {
    if (Number.isFinite(value) && value > 0) nav.scrollTop = value;
    else revealCurrent();
  };

  restore(stored());
  onNavigate(revealCurrent);
  window.addEventListener("pagereveal", () => restore(stored() || NaN));
  window.addEventListener("load", () => restore(stored()));

  const persist = (): void => writeStore(sessionStorage, KEY, String(nav.scrollTop));
  window.addEventListener("pagehide", persist);

  let raf = 0;
  nav.addEventListener(
    "scroll",
    () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        persist();
      });
    },
    { passive: true }
  );
}
