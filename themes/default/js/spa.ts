// Soft navigation: fetch the next page and swap only what changes (<main>, the
// header's inner bar, the sidebar highlight, title, page kind), then run the
// registered onNavigate hooks. The router owns no page markup of its own.

import { flashTarget, jumpTo } from "./anchor.js";
import { openTabOf, revealAnchor } from "./tabs.js";
import { revealCodeFold } from "./code-block.js";

interface SpaConfig {
  /** URL-space base path ('' or '/repo'); internal URLs carry it. */
  basePath?: string;
}

// Injected by src/build/static-assets.ts at build time. Declared so the file typechecks
// as-is; the build replaces the whole initializer.
declare const __NOTEFLOW_SPA_CONFIG__: SpaConfig;
const __SPA__ = __NOTEFLOW_SPA_CONFIG__;
const CONFIG: SpaConfig = __SPA__;

export type NavigateHook = (root: Document) => void;

const hooks: NavigateHook[] = [];

/** Register work that must run against freshly swapped content. */
export function onNavigate(hook: NavigateHook): void {
  hooks.push(hook);
}

let controller: AbortController | null = null;
let pendingUrl: string | null = null;

/** The navigation under way, if any, is superseded: its page must not land. */
function cancelNavigation(): void {
  if (!controller) return;
  controller.abort();
  controller = null;
  pendingUrl = null;
  spinner.done();
}

const INSTANT = "instant" as ScrollBehavior;

/** Path and query name a document; a hash only names a place in it. */
const docKey = (url: URL | Location): string => url.pathname + url.search;

/** The document on screen. A popstate moves `location` before it runs, so its
 *  entry is compared against this: the same document is only scrolled, another
 *  one is fetched. */
let shownDoc = docKey(location);

// Pages fetched on hover or focus, for the click that usually follows:
// navigate() takes the bytes from here instead of asking again. Few and
// short-lived, so a page rebuilt meanwhile is not served from here for long.
const PREFETCHES = 8;
const PREFETCH_TTL_MS = 30_000;
const prefetched = new Map<string, { at: number; body: Promise<string | null> }>();

function requestPage(url: URL, init: RequestInit = {}): Promise<string> {
  return fetch(url.href, { credentials: "same-origin", headers: { accept: "text/html" }, ...init }).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  });
}

function prefetch(url: URL): void {
  if (prefetched.has(url.href)) return;
  if (prefetched.size >= PREFETCHES) prefetched.delete(prefetched.keys().next().value as string);
  prefetched.set(url.href, { at: Date.now(), body: requestPage(url, { priority: "low" } as RequestInit).catch(() => null) });
}

/** A fresh prefetch when there is one (used once), else a request of our own.
 *  Prefetched bytes are not tied to `signal`: the caller checks it instead. */
function pageBody(url: URL, signal: AbortSignal): Promise<string> {
  const hit = prefetched.get(url.href);
  prefetched.delete(url.href);
  if (hit && Date.now() - hit.at < PREFETCH_TTL_MS) return hit.body.then((body) => body ?? requestPage(url, { signal }));
  return requestPage(url, { signal });
}

/** `y` in a history entry is where that entry was left, to return to. */
const entryState = (y: number): object => ({ ...history.state, y });

/** A history entry for an in-page anchor. The one before it keeps where the
 *  reader was standing, so Back returns there. */
export function pushAnchor(hash: string): void {
  const y = window.scrollY;
  history.replaceState(entryState(y), "", location.href);
  history.pushState(entryState(y), "", hash);
}

/** A block of the article, named so that the page's next copy can find it:
 *  its tag and its rank among the blocks of that tag inside <main>. */
interface Anchor {
  tag: string;
  n: number;
  /** Its top edge, in pixels below the top of the window; negative when scrolled past. */
  top: number;
}

/** Where a document was left. The offset alone would do if the page kept its
 *  height, but a page returned to starts without the images that gave it one. */
interface Place {
  y: number;
  a: Anchor | null;
}

const TOP: Place = { y: 0, a: null };

/** Blocks of the prose. The theme's scripts add none of these inside <main>, so
 *  a rank names the same block before they have run as after. An image is not
 *  one: until it has loaded it has no box to stand in for its place. */
const PROSE = new Set(["section", "p", "li", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "table", "td", "figure", "figcaption", "hr", "dl", "dt", "dd", "ul", "ol"]);

/** The block that heads the window: the first to begin at or below its top
 *  edge, so that the margin above it is not mistaken for the block before.
 *  When the first screen holds none — the window cuts into a block taller than
 *  it — that block stands in. Read while the page is on screen. */
function anchorAt(): Anchor | null {
  const main = document.getElementById("main");
  if (!main) return null;
  const block = (el: Element): Anchor => {
    const same = main.getElementsByTagName(el.localName);
    let n = 0;
    while (same[n] !== el) n++;
    return { tag: el.localName, n, top: el.getBoundingClientRect().top };
  };
  let cut: Anchor | null = null;
  for (let y = 0; y < innerHeight; y += 4) {
    const el = document.elementsFromPoint(innerWidth / 2, y).find((e) => main.contains(e) && PROSE.has(e.localName));
    if (!el) continue;
    const top = el.getBoundingClientRect().top;
    if (top >= 0) return block(el);
    cut ??= block(el);
  }
  return cut;
}

const here = (): Place => ({ y: window.scrollY, a: anchorAt() });

/** Where each document was last left, for Back/Forward to return to. It lives
 *  here rather than in the history entry: the entry left by a popstate cannot
 *  be written (popstate runs after the move), and one written while its page
 *  unloads is dropped. Memory serves this page's lifetime, session storage a
 *  reload; a document never left has no entry. */
const SCROLL_KEY = "noteflow:scroll:";
const leftAt = new Map<string, Place>();

function noteLeft(doc: string, place: Place): void {
  leftAt.set(doc, place);
  try {
    sessionStorage.setItem(SCROLL_KEY + doc, JSON.stringify(place));
  } catch {
    /* storage unavailable: returning after a reload then starts at the top */
  }
}

function leftOf(doc: string): Place | null {
  if (!leftAt.has(doc)) {
    try {
      const stored = JSON.parse(sessionStorage.getItem(SCROLL_KEY + doc) ?? "null") as Place | null;
      if (typeof stored?.y === "number") leftAt.set(doc, stored);
    } catch {
      /* storage unavailable */
    }
  }
  return leftAt.get(doc) ?? null;
}

/** Ends the hold that returnTo() set up, if any. */
let release: (() => void) | null = null;

/** Put the page back where it was left: on the block that headed the window.
 *  That block is then held there while images and web fonts arrive and resize
 *  what is above it. The browser's own scroll anchoring cannot be trusted
 *  with that: it keeps whatever happens to be the first thing on screen before
 *  they have loaded. Anchoring is switched off for the hold, so the window now
 *  moves by one of two hands only: this one, or the reader's — and the first
 *  move of the reader's ends the hold. */
function returnTo(place: Place): void {
  release?.();
  const a = place.a;
  const main = document.getElementById("main");
  const block = a && main ? (main.getElementsByTagName(a.tag)[a.n] as HTMLElement | undefined) : undefined;
  // No block to go by: the offset is all there is, and anchoring stays with the browser.
  if (!a || !block) {
    window.scrollTo({ top: place.y, behavior: INSTANT });
    return;
  }
  let held = 0;
  let readerActed = false;
  const INPUT = ["pointerdown", "keydown", "click"] as const;
  const end = (): void => {
    document.documentElement.style.overflowAnchor = "";
    removeEventListener("scroll", moved, true);
    for (const type of INPUT) removeEventListener(type, input, true);
    size.disconnect();
    release = null;
  };
  // Scripted clicks are not the reader's — the reopen's own tab click least of all.
  const input = (e: Event): void => {
    if (e.isTrusted) readerActed = true;
  };
  const align = (): void => {
    // The build shows every tab panel and <details> closed, and the page's
    // scripts close them again after the return: what the reader had open
    // there opens once more. Closed after they have acted, it is their doing.
    if (!block.getClientRects().length || block.closest("details:not([open])")) {
      if (readerActed) {
        end();
        return;
      }
      for (let d = block.closest<HTMLDetailsElement>("details:not([open])"); d; d = block.closest<HTMLDetailsElement>("details:not([open])")) d.open = true;
      openTabOf(block);
      // Shown by neither: the offset is all that is left.
      if (!block.getClientRects().length) {
        end();
        window.scrollTo({ top: place.y, behavior: INSTANT });
        return;
      }
    }
    window.scrollTo({ top: window.scrollY + block.getBoundingClientRect().top - a.top, behavior: INSTANT });
    held = window.scrollY;
  };
  const size = new ResizeObserver(align);
  const moved = (): void => {
    if (Math.abs(window.scrollY - held) > 1) end();
  };
  document.documentElement.style.overflowAnchor = "none";
  addEventListener("scroll", moved, { capture: true, passive: true });
  for (const type of INPUT) addEventListener(type, input, { capture: true, passive: true });
  size.observe(main!);
  release = end;
  align();
}

// Beside the theme toggle; appears only after a short delay so instant
// navigations show nothing.
const SPINNER_DELAY = 160;
const spinner = (() => {
  if (typeof document === "undefined") return { start() {}, done() {}, fail() {} };
  let timer = 0;
  let running = false;

  const el = (): HTMLElement | null => document.querySelector<HTMLElement>("[data-nav-spinner]");

  const show = (): void => {
    running = true;
    const node = el();
    if (!node) return;
    node.dataset.state = "run";
    node.setAttribute("aria-hidden", "false");
  };

  const hide = (failed: boolean): void => {
    running = false;
    clearTimeout(timer);
    const node = el();
    if (!node) return;
    node.dataset.state = failed ? "error" : "idle";
    node.setAttribute("aria-hidden", "true");
  };

  const start = (): void => {
    if (running) return;
    running = true;
    // Do not flash anything for navigations that finish within the delay.
    timer = window.setTimeout(show, SPINNER_DELAY);
  };

  const finish = (failed: boolean): void => {
    const wasVisible = running && el()?.dataset.state === "run";
    clearTimeout(timer);
    running = false;
    if (!wasVisible && !failed) hide(false); // never-visible: cancel the timer
    else hide(failed);
  };

  return {
    start,
    done: (): void => finish(false),
    fail: (): void => finish(true),
  };
})();

/** Same-origin, GET-only, not a file download or a cross-document hash jump. */
function isSoftNavigable(a: HTMLAnchorElement, e: MouseEvent): boolean {
  if (e.defaultPrevented || e.button !== 0) return false;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (a.target && a.target !== "_self") return false;
  if (a.hasAttribute("download")) return false;
  const raw = a.getAttribute("href");
  if (!raw || raw.startsWith("#")) return false;
  let url: URL;
  try {
    url = new URL(a.href, location.href);
  } catch {
    return false;
  }
  if (url.origin !== location.origin) return false;
  // The base path lives on every internal URL; strip it before the shape checks.
  const base = CONFIG.basePath ?? "";
  const path = base && url.pathname.startsWith(base + "/") ? url.pathname.slice(base.length) : url.pathname;
  // Static assets, the feed and anything else non-page stays a normal request.
  if (path.startsWith("/static/") || path.startsWith("/assets/")) return false;
  // Server endpoints (the admin login/session, sync webhook, dev reload) are
  // never pages: a full navigation lets the server answer (redirects, cookies).
  if (path.startsWith("/__")) return false;
  if (/\.(xml|json|txt|woff2?|png|jpe?g|gif|webp|avif|svg|ico|pdf)$/i.test(path)) return false;
  return true;
}

/** Hash-only links (TOC, heading anchors) are handled in-page, not fetched. */
function sameDocument(url: URL): boolean {
  return docKey(url) === docKey(location);
}

function parsePage(html: string): Document {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.querySelector("main#main")) {
    throw new Error("Unexpected page structure (missing main#main)");
  }
  // No <base>: CSP forbids base-uri; every URL is root-absolute anyway.
  return doc;
}

function setCurrentInSidebar(root: Document): void {
  const sidebar = document.getElementById("sidebar");
  if (!sidebar) return;

  const current = (root.getElementById("sidebar")?.querySelector('[aria-current="page"]') as HTMLElement | null) ?? null;
  const target = current?.getAttribute("href") ?? null;
  for (const a of sidebar.querySelectorAll<HTMLElement>(".tree-link")) {
    if (a.getAttribute("href") === target && target) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }

  // Only ever *open* ancestors: server groups ship closed, so walk the current
  // link's ancestors in the fetched sidebar and map them by relPath key.
  const nextLink = current?.closest('#sidebar');
  for (const d of nextLink?.querySelectorAll<HTMLDetailsElement>('details[data-href]') ?? []) {
    if (!d.querySelector('[aria-current="page"]')) continue;
    const key = d.dataset.key;
    if (!key) continue;
    const local = sidebar.querySelector<HTMLDetailsElement>(`details[data-key="${CSS.escape(key)}"]`);
    if (local && !local.open) local.open = true;
  }

  const active = sidebar.querySelector<HTMLElement>('[aria-current="page"]');
  const nav = sidebar.querySelector<HTMLElement>(".sidebar-nav");
  if (!active || !nav) return;
  const top = nav.scrollTop + active.getBoundingClientRect().top - nav.getBoundingClientRect().top;
  const bottom = top + active.offsetHeight;
  if (top < nav.scrollTop || bottom > nav.scrollTop + nav.clientHeight) {
    nav.scrollTop = Math.max(0, top - nav.clientHeight / 3);
  }
}

/** Replace the header's contents, not the element: it keeps its identity, so
 *  the sticky backdrop is never repainted. */
function setHeader(root: Document): void {
  const next = root.querySelector(".site-header > .header-inner");
  const current = document.querySelector(".site-header > .header-inner");
  if (!next || !current) return;
  current.replaceWith(document.importNode(next, true));
  // The search trigger carries the index URL; re-bind the one-shot prefetch.
  document.dispatchEvent(new CustomEvent("noteflow:header", { bubbles: false }));
}

/** Swapped rather than kept: it renders from config, so a profile change shows
 *  without a reload. */
function setFooter(root: Document): void {
  const next = root.querySelector(".site-footer[data-region='footer']");
  const current = document.querySelector(".site-footer[data-region='footer']");
  if (!next) {
    current?.remove();
    return;
  }
  if (current) {
    current.replaceWith(document.importNode(next, true));
    return;
  }
  // A stale cached page has no footer of its own; keep the old one.
  const shell = document.querySelector(".shell");
  if (shell) shell.appendChild(document.importNode(next, true));
}

/** Last navigation's channel-2 <style> blocks and executed inline <script>
 *  copies: removed on the next navigation so a page's own CSS/global scripts
 *  never leak onto the page after it. */
let pageStyles: HTMLElement[] = [];
let pageScripts: HTMLElement[] = [];

function clearPageCode(): void {
  for (const el of pageStyles) el.remove();
  for (const el of pageScripts) el.remove();
  pageStyles = [];
  pageScripts = [];
}

/** Move channel-2 <style> blocks from the new <main> into <head> (a body
 *  <style> would apply, but head placement matches a real load and keeps the
 *  cleanup list in one place). The block keeps its bytes, so the CSP hash the
 *  build computed still matches. */
function adoptPageStyles(main: HTMLElement): void {
  for (const style of main.querySelectorAll("style")) {
    const live = document.createElement("style");
    if (style.hasAttribute("media")) live.setAttribute("media", style.getAttribute("media")!);
    live.textContent = style.textContent; // verbatim: the hashed bytes
    document.head.appendChild(live);
    pageStyles.push(live);
    style.remove();
  }
}

/** Run the new page's inline <script> bodies once. importNode leaves them
 *  inert, so each is re-created from its exact text; a src script is handled
 *  by runWidgetScripts. The build only lets a src-less script through with no
 *  type (live code) or an inert data type (JSON-LD/importmap); the latter must
 *  stay put, the former is re-created verbatim so the build's hash covers it. */
function runInlineScripts(): void {
  for (const script of document.querySelectorAll<HTMLScriptElement>("main script:not([src])")) {
    if (script.hasAttribute("type")) continue;
    const live = document.createElement("script");
    for (const a of script.attributes) live.setAttribute(a.name, a.value);
    live.textContent = script.textContent; // verbatim: the hashed bytes
    document.head.appendChild(live);
    pageScripts.push(live);
    script.remove(); // the dead inline copy never ships twice
  }
}

/** Stylesheets the next page needs and this document lacks. Only a diagram
 *  page has one to add (its diagram sheet, linked by that page alone); it goes
 *  in before the swap and is waited for, so diagrams never paint unstyled —
 *  but not forever: a sheet that fails must not hold the navigation. */
const SHEET_WAIT_MS = 4000;

function ensureStyles(root: Document): Promise<void> {
  const loading: Promise<void>[] = [];
  const add = (href: string): void => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    loading.push(
      new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(done, SHEET_WAIT_MS);
        link.addEventListener("load", done, { once: true });
        link.addEventListener("error", done, { once: true });
      }),
    );
    document.head.appendChild(link);
  };
  for (const link of root.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = link.getAttribute("href");
    if (href && !document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(href)}"]`)) add(href);
  }
  return Promise.all(loading).then(() => undefined);
}

/** Scroll to an entry's anchor, or back to where the page was left. Without
 *  either (an entry the browser created itself) the window stays where it is. */
function restoreScroll(url: URL, place: Place | null): void {
  let id = url.hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep the raw fragment */
  }
  const target = id ? document.getElementById(id) : null;
  if (!target) {
    if (place) returnTo(place);
    return;
  }
  release?.();
  revealAnchor(id);
  revealCodeFold(target);
  jumpTo(target);
  flashTarget(id);
}

/** Screen readers are not told that the document title changed; the live
 *  region in the layout says it for every navigation. */
function announce(text: string): void {
  const region = document.querySelector<HTMLElement>("[data-nav-status]");
  if (region) region.textContent = text;
}

/** Swapped-in note widgets (<script src> under main) are inert — importNode
 *  never executes a script. Replace each with a fresh copy so it runs; the
 *  copies re-run on every navigation into the page, so widgets must be
 *  idempotent initializers (they re-query their mounts). Inline <script>
 *  bodies (channel 2) get the same treatment: a fresh src-less copy runs once.
 *  A module-typed inline script is left as-is — a re-created module cannot be
 *  evaluated without a resolvable specifier, and channel 2 never ships one. */
function runWidgetScripts(): void {
  for (const s of document.querySelectorAll<HTMLScriptElement>("main script[src]")) {
    const fresh = document.createElement("script");
    for (const a of s.attributes) fresh.setAttribute(a.name, a.value);
    s.replaceWith(fresh);
  }
}

const titleOf = (root: Document): string => root.querySelector("title")?.textContent || document.title;

/** Per-page head tags: the canonical URL, the description (giscus sends it to
 *  its widget) and the social-preview tags. CSP, the inline scripts and the
 *  stylesheet are build output and stay. */
const NAV_TECH_HEAD = "link[rel='canonical'], meta[name='description'], meta[property^='og:'], meta[name^='twitter:']";

/** Replace the whole selected set at once: a key can repeat (several
 *  og:image), so nothing is looked up by key and kept or removed individually. */
function setHeadMeta(root: Document): void {
  const frag = document.createDocumentFragment();
  for (const el of root.head.querySelectorAll(NAV_TECH_HEAD)) frag.appendChild(document.importNode(el, true));
  document.head.querySelectorAll(NAV_TECH_HEAD).forEach((el) => el.remove());
  document.head.appendChild(frag);
}

async function navigate(url: URL, opts: { pop?: boolean } = {}): Promise<void> {
  const href = url.pathname + url.search;
  if (pendingUrl === href) return;
  cancelNavigation();
  const ac = new AbortController();
  controller = ac;
  pendingUrl = href;
  spinner.start();

  try {
    const root = parsePage(await pageBody(url, ac.signal));
    await ensureStyles(root);
    // Prefetched bytes and a stylesheet wait are not abortable: a newer
    // navigation supersedes this one all the same.
    if (ac.signal.aborted) return;

    const main = document.getElementById("main");
    const nextMain = root.getElementById("main");
    if (!main || !nextMain) throw new Error("Page is missing main#main");

    document.title = titleOf(root);
    announce(document.title);
    setHeadMeta(root);
    const pageKind = root.body.dataset.page;
    if (pageKind) document.body.dataset.page = pageKind;

    // Read before the swap: after it the window shows the next page.
    if (!opts.pop) noteLeft(shownDoc, here());
    clearPageCode();
    main.replaceWith(document.importNode(nextMain, true));
    const liveMain = document.getElementById("main")!;
    // The clicked link lived in the swapped <main>; without this, focus would
    // fall to <body> and the next Tab would restart at the header.
    liveMain.focus({ preventScroll: true });
    adoptPageStyles(liveMain);
    runInlineScripts();
    setHeader(root);
    setFooter(root);
    setCurrentInSidebar(root);
    runWidgetScripts();

    // Hooks reshape the layout (table wrappers, tab panels): run before measuring.
    for (const hook of hooks) {
      try {
        hook(root);
      } catch (err) {
        console.error("[soft-nav] hook failed", err);
      }
    }

    // Back/forward returns a document to where it was left; a fresh push goes
    // to the top or to the link's heading (revealed before measuring).
    restoreScroll(url, opts.pop ? leftOf(docKey(url)) ?? TOP : TOP);
    if (!opts.pop) history.pushState(entryState(0), "", url.href);
    shownDoc = docKey(url);

    document.dispatchEvent(new CustomEvent("noteflow:navigated", { detail: { url: url.href } }));
    spinner.done();
  } catch (err) {
    if ((err as Error).name === "AbortError") return;
    // Any failure falls back to a real navigation so the site stays usable.
    spinner.fail();
    console.error("[soft-nav] falling back to full navigation", err);
    location.assign(url.href);
  } finally {
    if (pendingUrl === href) {
      pendingUrl = null;
      controller = null;
    }
  }
}

export function initSoftNav(): void {
  // Baseline features; the escape hatch is for debugging.
  if (typeof history?.pushState !== "function" || typeof fetch !== "function") return;
  if (document.documentElement.dataset.softNav === "off") return;
  document.documentElement.dataset.softNav = "on";
  // The browser restores a traversed entry's scroll position onto whatever is
  // on screen, which here is still the page being left: restoration is ours.
  history.scrollRestoration = "manual";

  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return;
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || !isSoftNavigable(a, e as MouseEvent)) return;
    const url = new URL(a.href, location.href);
    if (sameDocument(url)) {
      // A link by full path to a place in this page is an in-page link too. A
      // real navigation re-scrolls even when the fragment is unchanged (the
      // reader may have scrolled away since), and a link to the page root
      // returns to the top; preventDefault() would swallow both, so do it here.
      e.preventDefault();
      if (url.hash === location.hash) {
        // Same address: no entry, but re-reveal the section (the reader may
        // have scrolled away since the fragment was set), or return to the top.
        if (url.hash) restoreScroll(url, null);
        else window.scrollTo({ top: 0, behavior: INSTANT });
      } else if (!url.hash) {
        // A navigation to the article root drops the fragment; like any
        // in-page link it gets its own entry, so Back returns to the section.
        history.replaceState(entryState(window.scrollY), "", location.href);
        history.pushState(entryState(0), "", location.pathname + location.search);
        window.scrollTo({ top: 0, behavior: INSTANT });
      } else {
        pushAnchor(url.hash);
        restoreScroll(url, null);
      }
      return;
    }
    e.preventDefault();
    void navigate(url);
  });

  window.addEventListener("popstate", () => {
    const url = new URL(location.href);
    // Between entries of the page already on screen (its in-page anchors) only
    // the scroll position changes: nothing is fetched or rendered again.
    const y = history.state?.y;
    if (docKey(url) === shownDoc) {
      cancelNavigation();
      restoreScroll(url, typeof y === "number" ? { y, a: null } : null);
      return;
    }
    // The window still shows the page being left; after the swap it will not.
    noteLeft(shownDoc, here());
    void navigate(url, { pop: true });
  });

  // Data Saver asks for no speculative loads.
  const saveData = (): boolean => !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
  const onHoverOrFocus = (e: Event): void => {
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || !isSoftNavigable(a, { defaultPrevented: false, button: 0 } as MouseEvent)) return;
    const url = new URL(a.href, location.href);
    if (!sameDocument(url) && !saveData()) prefetch(url);
  };
  document.addEventListener("pointerover", onHoverOrFocus, { passive: true });
  document.addEventListener("focusin", onHoverOrFocus, { passive: true });

  // Without the browser's restoration a reload, or a return from another site,
  // starts from where the page last stood. That is recorded as the page unloads
  // — also on its way into the back/forward cache, from which it is put back
  // the same way. A page opened afresh (to a fragment included) does not.
  let restored = false;
  const putBack = (): void => {
    if (restored) return;
    const left = leftOf(docKey(location));
    if (!left) return;
    restored = true;
    returnTo(left);
  };
  addEventListener("pagehide", () => noteLeft(docKey(location), here()));
  addEventListener("pageshow", (e) => e.persisted && putBack());
  const arrival = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;
  // A reload hands the restore to load, when the first screen of the page has
  // been laid out: until then a changed scroll position is pinned to the top,
  // and the measured place would move with images still arriving at the top
  // (a page that carries no image at all arrives well before load does).
  if (arrival === "back_forward") putBack();
  else if (arrival === "reload") {
    if (document.readyState === "complete") putBack();
    else addEventListener("load", putBack, { once: true });
  }
}
