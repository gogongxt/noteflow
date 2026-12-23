import type { SearchBody, SearchIndex } from "../../../src/render/search-index.js";
import { attachBody, lower, parseQuery, prepareIndex, rankPages, type Prepared } from "./search-model.js";
import { fill, uiStrings as t } from "./strings.js";
import { readStore, writeStore } from "./store.js";

interface Hit {
  start: number;
  end: number;
}

const ROW_LIMIT = 80;
const SECTION_LIMIT = 8;
const SNIPPET_WIDTH = 132;

let prepared: Prepared[] | null = null;
let layout = "";
let loading: "idle" | "pending" | "failed" | "stale" | "complete" = "idle";
let titlesOnly = false;
let dialog: HTMLDialogElement | null = null;
let input: HTMLInputElement | null = null;
let listBox: HTMLElement | null = null;
let statusEl: HTMLElement | null = null;
let footerNote: HTMLElement | null = null;
let footerEl: HTMLElement | null = null;
let rows: HTMLElement[] = [];
let active = -1;
let lastFocus: HTMLElement | null = null;
let composingNow = false;

const historyKey = () => `noteflow:search:${dataUrl("searchIndex")}`;
const HISTORY_LIMIT = 8;
const normalizeText = (s: string): string => s.replace(/\s+/g, " ").trim();

function readHistory(): string[] {
  try {
    const raw = JSON.parse(readStore(localStorage, historyKey()) || "[]");
    return Array.isArray(raw) ? raw.filter((q) => typeof q === "string" && q.trim()).slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

function writeHistory(list: string[]): void {
  writeStore(localStorage, historyKey(), JSON.stringify(list.slice(0, HISTORY_LIMIT)));
}

function recordHistory(query: string): void {
  const q = normalizeText(query);
  if (!q) return;
  writeHistory([q, ...readHistory().filter((h) => h !== q)]);
}

function dataUrl(name: "searchIndex" | "searchBody"): string {
  const el = document.querySelector<HTMLElement>("[data-search-index]");
  return (name === "searchIndex" ? el?.dataset.searchIndex : el?.dataset.searchBody) || "";
}

async function load(): Promise<void> {
  loading = "pending";
  try {
    const url = dataUrl(prepared ? "searchBody" : "searchIndex");
    if (!url) throw new Error("Missing search URL");
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!prepared) {
      const index: SearchIndex = await res.json();
      prepared = prepareIndex(index);
      layout = index.layout;
      loading = "idle";
    } else {
      const body: SearchBody = await res.json();
      loading = attachBody(prepared, layout, body) ? "complete" : "stale";
    }
  } catch {
    loading = "failed";
  }
  runSearch(true);
}

function retryButton(): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "sr-retry";
  btn.textContent = t().retry;
  btn.addEventListener("click", () => {
    if (loading === "stale") prepared = null;
    loading = "idle";
    input?.focus({ preventScroll: true });
    runSearch();
  });
  return btn;
}

function findHits(text: string, tokens: string[]): Hit[] {
  const hay = lower(text);
  if (hay.length !== text.length) return [];
  const hits: Hit[] = [];
  for (const tok of tokens) {
    if (!tok) continue;
    let found = false;
    let at = hay.indexOf(tok);
    while (at >= 0) {
      found = true;
      hits.push({ start: at, end: at + tok.length });
      if (hits.length > 48) break;
      at = hay.indexOf(tok, at + tok.length);
    }
    if (!found) hits.push(...compactHits(hay, tok));
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Hit[] = [];
  for (const h of hits) {
    const prev = merged[merged.length - 1];
    if (prev && h.start <= prev.end) prev.end = Math.max(prev.end, h.end);
    else merged.push({ ...h });
  }
  return merged;
}

/** Occurrences of tok ignoring whitespace; ranges span the skipped whitespace. */
function compactHits(text: string, tok: string): Hit[] {
  const hits: Hit[] = [];
  let ti = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
    if (ch === tok[ti]) {
      if (ti === 0) start = i;
      ti++;
      if (ti === tok.length) {
        hits.push({ start, end: i + 1 });
        if (hits.length > 48) break;
        ti = 0;
        start = -1;
      }
    } else {
      ti = 0;
      if (ch === tok[0]) {
        start = i;
        ti = 1;
      }
    }
  }
  return hits;
}

function appendHighlighted(parent: HTMLElement | DocumentFragment, text: string, hits: Hit[]): void {
  let cursor = 0;
  for (const hit of hits) {
    const start = Math.max(cursor, Math.min(hit.start, text.length));
    const end = Math.max(start, Math.min(hit.end, text.length));
    if (start > cursor) parent.append(text.slice(cursor, start));
    if (end > start) {
      const mark = document.createElement("mark");
      mark.className = "sr-hit";
      mark.textContent = text.slice(start, end);
      parent.append(mark);
    }
    cursor = end;
  }
  if (cursor < text.length) parent.append(text.slice(cursor));
}

function snippet(clean: string, tokens: string[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (!clean) return frag;
  const hay = lower(clean);
  let at = -1;
  if (hay.length === clean.length) {
    for (const tok of tokens) {
      const i = hay.indexOf(tok);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
  }
  if (at < 0) {
    for (const tok of tokens) {
      const h = compactHits(hay, tok)[0];
      if (h && (at < 0 || h.start < at)) at = h.start;
    }
  }
  if (at < 0) {
    frag.append(clean.length > SNIPPET_WIDTH ? clean.slice(0, SNIPPET_WIDTH) + "…" : clean);
    return frag;
  }
  const start = Math.max(0, Math.min(at - 28, clean.length - SNIPPET_WIDTH, at));
  const end = Math.min(clean.length, start + SNIPPET_WIDTH);
  const piece = clean.slice(start, end);
  const lead = start > 0 ? "…" : "";
  const tail = end < clean.length ? "…" : "";
  const local = findHits(piece, tokens).map((h) => ({ start: h.start + lead.length, end: h.end + lead.length }));
  appendHighlighted(frag, lead + piece + tail, local);
  return frag;
}

function topTags(docs: Prepared[], limit: number): [string, number][] {
  const counts = new Map<string, number>();
  for (const d of docs) {
    if (!d.doc.h) for (const tag of d.doc.g) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

function setFooter(note: string, status: string): void {
  if (footerNote) footerNote.textContent = note;
  if (statusEl) statusEl.textContent = status;
  if (footerEl) footerEl.hidden = !note && !status;
}

function setActive(next: number): void {
  if (!rows.length) {
    active = -1;
    input?.removeAttribute("aria-activedescendant");
    return;
  }
  const clamped = Math.max(0, Math.min(rows.length - 1, next));
  if (active >= 0 && rows[active]) {
    rows[active].classList.remove("is-active");
    rows[active].setAttribute("aria-selected", "false");
  }
  active = clamped;
  const el = rows[active];
  el.classList.add("is-active");
  el.setAttribute("aria-selected", "true");
  input?.setAttribute("aria-activedescendant", el.id);
  el.scrollIntoView({ block: "nearest" });
}

function moveActive(delta: number): void {
  if (!rows.length) return;
  const base = active < 0 ? (delta > 0 ? -1 : 0) : active;
  setActive(base + delta);
}

function option(prep: Prepared): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = "sr-row";
  a.href = prep.doc.u;
  a.id = `sr-opt-${rows.length}`;
  a.setAttribute("role", "option");
  a.setAttribute("aria-selected", "false");
  a.setAttribute("aria-label", prep.doc.h ? `${prep.doc.t} — ${prep.doc.h}` : prep.doc.t);
  const index = rows.push(a) - 1;
  a.addEventListener("pointermove", () => {
    if (index !== active) setActive(index);
  });
  return a;
}

function resultRow(prep: Prepared, tokens: string[], snippets: boolean): HTMLAnchorElement {
  const a = option(prep);
  const main = document.createElement("span");
  main.className = "sr-row-main";
  const headText = prep.doc.h;
  if (headText) {
    const head = document.createElement("span");
    head.className = "sr-row-head";
    appendHighlighted(head, headText, findHits(headText, tokens));
    main.append(head);
  }
  if (snippets && prep.doc.x) {
    const snip = document.createElement("span");
    snip.className = "sr-row-snip";
    snip.append(snippet(prep.doc.x, tokens));
    main.append(snip);
  }
  a.append(main);

  const go = document.createElement("span");
  go.className = "sr-row-go";
  go.setAttribute("aria-hidden", "true");
  go.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';
  a.append(go);

  return a;
}

/** `partial`: the OR fallback's matched tokens for this page, or null when
 *  every token matched and no label is needed. */
function groupHeader(prep: Prepared, tokens: string[], partial: string[] | null, standalone: boolean): HTMLElement {
  const head = standalone ? option(prep) : document.createElement("div");
  head.classList.add("sr-group");
  if (!standalone) head.setAttribute("role", "presentation");

  const icon = document.createElement("span");
  icon.className = "sr-group-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13 3v6h6"/></svg>';

  const text = document.createElement("span");
  text.className = "sr-group-text";

  const title = document.createElement(standalone ? "span" : "a");
  title.className = "sr-group-title";
  if (!standalone) title.setAttribute("href", prep.page);
  appendHighlighted(title, prep.doc.t, findHits(prep.doc.t, tokens));
  text.append(title);

  const path = prep.doc.p.join(" / ");
  const tags = prep.doc.g
    .filter((g) => !prep.doc.p.includes(g))
    .map((g) => "#" + g)
    .join(" ");
  const meta = [path, prep.doc.d, tags].filter(Boolean).join(" · ");
  if (meta) {
    const m = document.createElement("span");
    m.className = "sr-group-meta";
    m.textContent = meta;
    text.append(m);
  }

  // A partial hit says which words it did not cover; that is the label.
  if (partial && partial.length < tokens.length) {
    const missing = tokens.filter((tok) => !partial.includes(tok));
    const m = document.createElement("span");
    m.className = "sr-group-meta sr-partial";
    m.textContent = `${t().partialMatch}: ${missing.join(" ")}`;
    text.append(m);
  }

  head.append(icon, text);
  return head;
}

function messageBox(title: string, note: string, retry: boolean): HTMLElement {
  const box = document.createElement("div");
  box.className = "sr-empty";
  const h = document.createElement("p");
  h.className = "sr-empty-title";
  h.textContent = title;
  box.append(h);
  if (note) {
    const p = document.createElement("p");
    p.className = "sr-empty-note";
    p.textContent = note;
    box.append(p);
  }
  if (retry) box.append(retryButton());
  return box;
}

function resetResults(): void {
  listBox?.replaceChildren();
  if (listBox) listBox.scrollTop = 0;
  rows = [];
  active = -1;
  input?.removeAttribute("aria-activedescendant");
  listBox?.setAttribute("aria-label", t().searchResults);
  listBox?.setAttribute("aria-busy", "false");
}

function renderEmpty(): void {
  if (!listBox) return;
  resetResults();
  const history = readHistory();
  const tags = topTags(prepared || [], 14);
  if (!history.length && !tags.length) {
    renderMessage(t().searchNotes, t().searchHint, false);
    return;
  }

  const box = document.createElement("div");
  box.className = "sr-empty";

  if (history.length) {
    const heading = document.createElement("p");
    heading.className = "sr-empty-title";
    heading.textContent = t().recentSearches;
    const ul = document.createElement("ul");
    ul.className = "sr-hist";
    ul.setAttribute("role", "presentation");
    for (const q of history) {
      const li = document.createElement("li");
      li.className = "sr-hist-item";
      li.setAttribute("role", "presentation");

      const run = document.createElement("button");
      run.type = "button";
      run.className = "sr-hist-run";
      run.id = `sr-opt-${rows.length}`;
      run.setAttribute("role", "option");
      run.setAttribute("aria-selected", "false");
      run.title = q;
      run.textContent = q;
      li.addEventListener("pointermove", () => {
        const i = rows.indexOf(run);
        if (i >= 0 && i !== active) setActive(i);
      });
      run.addEventListener("click", () => {
        if (!input) return;
        input.value = q;
        input.focus({ preventScroll: true });
        runSearch();
      });
      rows.push(run);

      const x = document.createElement("button");
      x.type = "button";
      x.className = "sr-hist-x";
      x.setAttribute("aria-label", fill(t().removeHistory, { q }));
      x.textContent = "×";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        writeHistory(readHistory().filter((h) => h !== q));
        renderEmpty();
        input?.focus({ preventScroll: true });
      });

      li.append(run, x);
      ul.append(li);
    }
    box.append(heading, ul);
  }

  if (tags.length) {
    const tagHead = document.createElement("p");
    tagHead.className = "sr-empty-title sr-tag-head";
    tagHead.textContent = t().browseByTag;
    const cloud = document.createElement("div");
    cloud.className = "sr-tags";
    for (const [tag, count] of tags) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sr-tag";
      btn.textContent = tag;
      const n = document.createElement("span");
      n.className = "sr-tag-count";
      n.textContent = String(count);
      btn.append(n);
      btn.addEventListener("click", () => {
        if (!input) return;
        input.value = "#" + tag;
        input.focus({ preventScroll: true });
        runSearch();
      });
      cloud.append(btn);
    }
    box.append(tagHead, cloud);
  }
  listBox.append(box);
  setFooter("", "");
}

function renderMessage(title: string, note: string, retry: boolean): void {
  if (!listBox) return;
  resetResults();
  listBox.append(messageBox(title, note, retry));
  setFooter("", "");
}

function runSearch(refresh = false): void {
  if (!dialog?.open || !listBox || !input || composingNow) return;
  if (!prepared) {
    if (loading === "idle") void load();
    if (loading === "failed") renderMessage(t().searchFailed, t().searchFailedNote, true);
    else {
      renderMessage(t().loadingIndex, "", false);
      listBox.setAttribute("aria-busy", "true");
    }
    return;
  }
  const raw = normalizeText(input.value);
  const query = parseQuery(raw, titlesOnly);
  const { words, tags } = query;
  if (!words.length && !tags.length) return renderEmpty();

  const fullText = !titlesOnly && words.length > 0;
  if (fullText && loading === "idle") void load();
  const pending = fullText && loading === "pending";
  const failed = fullText && (loading === "failed" || loading === "stale");
  const notice = pending ? t().loadingBody : failed ? t().bodyFailed : "";
  let ranked = rankPages(prepared, query);
  let partial = false;
  if (!ranked.length && words.length > 1) {
    ranked = rankPages(prepared, query, false);
    partial = ranked.length > 0;
  }
  if (!ranked.length) {
    if (notice) {
      renderMessage(notice, failed ? t().searchFailedNote : "", failed);
      listBox.setAttribute("aria-busy", String(pending));
    } else {
      renderMessage(t().noMatches, fill(t().noMatchesNote, { q: raw }), false);
      setFooter("", fill(t().resultMany, { n: 0 }));
    }
    return;
  }

  const selected = refresh ? rows[active]?.getAttribute("href") : null;
  resetResults();
  const marks = words.length ? words : tags;
  const snippets = fullText && loading === "complete";
  let pagesShown = 0;
  for (const ph of ranked) {
    const budget = ROW_LIMIT - rows.length;
    if (budget <= 0) break;
    const lead = snippets && ph.matchesPage && !!ph.pageDoc.doc.x;
    const sections = ph.sections.slice(0, Math.min(SECTION_LIMIT, budget - Number(lead)));
    const group = document.createElement("div");
    group.className = "sr-result-group";
    group.setAttribute("role", "presentation");
    group.append(groupHeader(ph.pageDoc, marks, partial ? ph.terms : null, !lead && !sections.length));
    if (lead || sections.length) {
      const opts = document.createElement("div");
      opts.className = "sr-options";
      if (lead) opts.append(resultRow(ph.pageDoc, marks, true));
      for (const s of sections) opts.append(resultRow(s.prep, marks, snippets));
      group.append(opts);
    }
    listBox.append(group);
    pagesShown++;
  }

  listBox.setAttribute("aria-busy", String(pending));
  listBox.setAttribute("aria-label", fill(t().searchResultsCount, { n: ranked.length }));
  const truncated = pagesShown < ranked.length ? fill(t().showingFirst, { shown: pagesShown, total: ranked.length }) : "";
  setFooter(
    notice || truncated,
    partial ? fill(t().partialMatches, { n: ranked.length }) : ranked.length === 1 ? t().resultOne : fill(t().resultMany, { n: ranked.length })
  );
  if (failed) footerNote?.append(retryButton());
  setActive(selected ? rows.findIndex((row) => row.getAttribute("href") === selected) : 0);
}

function svgIcon(paths: string[]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "sr-bar-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const ICON_SEARCH = ["M10.8 4.6a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4Z", "M15.4 15.4 19.4 19.4"];

function buildDialog(): HTMLDialogElement {
  const d = document.createElement("dialog");
  d.className = "search-dialog";
  d.setAttribute("aria-label", t().searchNotes);

  const bar = document.createElement("div");
  bar.className = "sr-bar";

  const field = document.createElement("input");
  field.type = "text";
  field.className = "sr-input";
  field.id = "sr-input";
  field.placeholder = t().searchPlaceholder;
  field.autocomplete = "off";
  field.spellcheck = false;
  field.setAttribute("role", "combobox");
  field.setAttribute("aria-expanded", "true");
  field.setAttribute("aria-controls", "sr-results");
  field.setAttribute("aria-autocomplete", "list");
  field.setAttribute("aria-label", t().searchKeywords);

  const esc = document.createElement("button");
  esc.type = "button";
  esc.className = "sr-esc";
  esc.setAttribute("aria-label", t().closeSearch);
  esc.textContent = "Esc";
  esc.addEventListener("click", () => dialog?.close());

  bar.append(svgIcon(ICON_SEARCH), field, esc);

  const results = document.createElement("div");
  results.className = "sr-results";
  results.id = "sr-results";
  results.setAttribute("role", "listbox");
  results.setAttribute("aria-label", t().searchResults);

  const foot = document.createElement("div");
  foot.className = "sr-foot";
  const note = document.createElement("span");
  note.className = "sr-foot-note";
  const status = document.createElement("span");
  status.className = "sr-status";
  status.setAttribute("aria-live", "polite");
  foot.append(note, status);
  foot.hidden = true;

  const scopes = document.createElement("div");
  scopes.className = "sr-scopes";
  scopes.setAttribute("role", "group");
  scopes.setAttribute("aria-label", t().searchScope);
  for (const titles of [false, true]) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = titles ? t().searchTitles : t().searchAll;
    button.setAttribute("aria-pressed", String(titles === titlesOnly));
    button.addEventListener("click", () => {
      titlesOnly = titles;
      for (const item of scopes.children) item.setAttribute("aria-pressed", String(item === button));
      field.focus({ preventScroll: true });
      runSearch();
    });
    scopes.append(button);
  }
  d.append(bar, scopes, results, foot);
  document.body.append(d);

  input = field;
  listBox = results;
  statusEl = status;
  footerNote = note;
  footerEl = foot;

  const composing = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;

  field.addEventListener("compositionstart", () => {
    composingNow = true;
  });
  field.addEventListener("compositionend", () => {
    composingNow = false;
    runSearch();
  });

  field.addEventListener("input", () => {
    if (!composingNow) runSearch();
  });

  field.addEventListener("keydown", (e) => {
    if (composing(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      d.close();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === "Enter") {
      const target = rows[Math.max(0, active)];
      if (target) {
        e.preventDefault();
        target.click();
      }
    }
  });

  // Esc cancels the IME candidate first; only a second Esc closes the dialog.
  d.addEventListener("cancel", (e) => {
    if (composingNow) e.preventDefault();
  });

  d.addEventListener("close", () => {
    document.documentElement.classList.remove("search-open");
    lastFocus?.focus?.({ preventScroll: true });
    lastFocus = null;
  });

  d.addEventListener("click", (e) => {
    if (e.target === d) d.close();
  });

  results.addEventListener("click", (e) => {
    if ((e.target as Element).closest("a")) {
      recordHistory(input?.value || "");
      d.close();
    }
  });

  return d;
}

export function openSearch(): void {
  if (!dialog) dialog = buildDialog();
  if (dialog.open) return;
  lastFocus = (document.activeElement as HTMLElement | null) ?? null;
  document.documentElement.classList.add("search-open");
  dialog.showModal();
  if (input) input.value = "";
  input?.focus({ preventScroll: true });
  composingNow = false;
  if (loading === "failed") loading = "idle";
  runSearch();
}
