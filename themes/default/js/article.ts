// Article-body enhancements: code copy, table scrolling wrappers, heading
// permalink buttons, and smooth in-page anchors.
import { glideToAnchor } from "./anchor.js";
import { revealAnchor } from "./tabs.js";
import { copyText } from "./clipboard.js";
import { revealCodeFold } from "./code-block.js";
import { pushAnchor } from "./spa.js";
import { uiStrings } from "./strings.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const svgIcon = (d: string, extra: Record<string, string> = {}): SVGSVGElement => {
  const s = document.createElementNS(SVG_NS, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  for (const [k, v] of Object.entries(extra)) s.setAttribute(k, v);
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("d", d);
  s.appendChild(p);
  return s;
};

const ICON_CHECK = "M5 12.5l4.5 4.5L19 7.5";

// Build ships div.sourceCode > .code-wrap > (.code-head + pre); only the click is wired here,
// delegated once so it survives <main> swaps.
export function initCodeCopy(): void {
  document.addEventListener("click", (e) => {
    const btn = (e.target as Element | null)?.closest?.(".code-copy");
    if (!(btn instanceof HTMLButtonElement)) return;
    const pre = btn.closest(".code-wrap")?.querySelector("pre");
    if (!pre) return;
    const code = (pre.querySelector("code") || pre) as HTMLElement;
    void copyText(code.innerText.replace(/\n$/, ""), btn);
  });
}

export function setupTables(): void {
  const scope = document.getElementById("main");
  if (!scope) return;
  for (const table of scope.querySelectorAll<HTMLTableElement>("table")) {
    if (table.closest(".table-wrap, figure, .callout, .pager, .child-list")) continue;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", table.caption?.textContent?.trim() || uiStrings().table);
    table.replaceWith(wrap);
    wrap.appendChild(table);
  }
}

export function setupHeadingLinks(): void {
  const body = document.querySelector<HTMLElement>(".post-body");
  if (!body) return;

  for (const h of body.querySelectorAll<HTMLElement>("h1, h2, h3, h4")) {
    if (h.closest(".callout, .demo, .sourceCode, figure, .toc")) continue;
    if (h.querySelector(":scope > .heading-anchor")) continue;
    const section = h.closest<HTMLElement>("section[id]");
    const id = h.id || section?.id;
    if (!id) continue;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "heading-anchor";
    btn.title = uiStrings().copyLinkSection;
    btn.setAttribute("aria-label", uiStrings().copyLinkSection);
    btn.dataset.copied = "false";

    const hash = document.createElement("span");
    hash.className = "anchor-hash";
    hash.textContent = "#";
    const iconCheck = svgIcon(ICON_CHECK);
    iconCheck.classList.add("icon-done");
    btn.append(hash, iconCheck);

    btn.addEventListener("click", () => {
      const url = new URL(location.href);
      url.hash = encodeURIComponent(id);
      void copyText(url.href, btn);
      // The entry keeps its state: it holds where the reader was, for Back to return to.
      try {
        history.replaceState(history.state, "", url.hash);
      } catch {
      }
    });
    h.append(btn);
  }
}

export function initAnchors(): void {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element).closest?.('a[href^="#"]');
    if (!a || a.hasAttribute("aria-hidden")) return;
    // The skip link moves focus to <main>: no history entry, no landing flash.
    if (a.classList.contains("skip-link")) {
      e.preventDefault();
      document.getElementById("main")?.focus();
      return;
    }
    const id = decodeURIComponent(a.getAttribute("href")!.slice(1));
    if (!id) return;
    const target = document.getElementById(id);
    if (!target) return;
    e.preventDefault();
    revealAnchor(id);
    revealCodeFold(target);
    // First, so the entry keeps where the reader stood: under reduced motion
    // the glide lands at once.
    try {
      pushAnchor("#" + encodeURIComponent(id));
    } catch {
      location.hash = id;
      return;
    }
    glideToAnchor(id);
  });
}
