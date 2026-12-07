import type { UiStrings } from "./strings.js";

export interface SearchDoc {
  u: string;
  t: string;
  f: string;
  h: string;
  p: string[];
  g: string[];
  d: string;
  x: string;
  /** Title pinyin, syllable-cased; section docs omit it (a page-level hit
   *  names the page, not every section under it). */
  y?: string;
  /** Title/heading pinyin initials ("td" for 梯度). */
  i?: string;
  /** Section-heading pinyin. */
  s?: string;
  /** Body pinyin prefix (no alternates). */
  b?: string;
}

/** The core index: each page's metadata once, and every document with only
 *  its page, anchor, heading and pinyin. The bodies live in a second file. */
export interface SearchIndex {
  v: number;
  pages: { u: string; t: string; f: string; p: string[]; g: string[]; d: string; y?: string; i?: string }[];
  docs: { p: number; u: string; h: string; i?: string; s?: string }[];
}

/** The second file, fetched on the first keystroke: the page rows' lead text
 *  by page index, and the section bodies by doc index. */
export interface SearchBody {
  v: number;
  lead: string[];
  text: Record<string, string>;
  pinyin: Record<string, string>;
}

interface Prepared {
  doc: SearchDoc;
  idx: number;
  page: string;
  lt: string;
  lf: string;
  lh: string;
  lg: string;
  lp: string;
  lx: string;
  ct: string;
  ch: string;
  cx: string;
  /** Pinyin streams keep their syllable capitals (see pyAt); the initials
   *  field is already all capitals. */
  ly: string[];
  li: string;
  ls: string[];
  lb: string;
}

interface Hit {
  start: number;
  end: number;
}

interface SearchGlobal {
  __NOTEFLOW_SEARCH__?: { open: () => void };
}

const PAGE_LIMIT = 80;
const SECTION_LIMIT = 8;
const MAX_TEXT = 5000;
const SNIPPET_WIDTH = 132;

let prepared: Prepared[] | null = null;
let loading: Promise<void> | null = null;
let loadFailed = false;
/** Whether the body file (the prose) is in; titles and headings alone match
 *  before that, and the dialog re-runs the query once it arrives. */
let bodiesIn = false;
let bodyLoading: Promise<void> | null = null;
/** The parsed core index, kept so a body can be folded in once it arrives. */
let core: SearchIndex | null = null;
/** What the dialog currently shows, re-run when the bodies land. */
let lastQuery = "";

/** The UI text table, injected by the loader (initSearch); this module is
 *  also imported directly by tests, so it carries no sibling value import. */
let UI: UiStrings | null = null;

const fill = (template: string, vars: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

const t = (): UiStrings => UI as UiStrings;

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

const lower = (s: string): string => s.normalize("NFKC").toLowerCase();
const normalizeText = (s: string): string => s.replace(/\s+/g, " ").trim();
// "单用户 root 模式" (spaces around Latin) must match a query typed without them
const compact = (s: string): string => s.replace(/\s+/g, "");
const streams = (s: string | undefined): string[] => (s || "").split("|").filter(Boolean);

export function prepare(doc: SearchDoc, idx: number): Prepared {
  const x = normalizeText(doc.x).slice(0, MAX_TEXT);
  const lt = lower(doc.t);
  const lh = lower(doc.h);
  const lx = lower(x);
  return {
    doc: { ...doc, x },
    idx,
    page: doc.u.split("#")[0] || doc.u,
    lt,
    lf: lower(doc.f || ""),
    lh,
    lg: lower(doc.g.join(" ")),
    lp: lower(doc.p.join(" ")),
    lx,
    ct: compact(lt),
    ch: compact(lh),
    cx: compact(lx),
    ly: streams(doc.y),
    li: doc.i || "",
    ls: streams(doc.s),
    lb: doc.b || "",
  };
}

const HISTORY_KEY = "search-history";
const HISTORY_LIMIT = 8;

function readHistory(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((q) => typeof q === "string" && q.trim()) : [];
  } catch {
    return [];
  }
}

function writeHistory(list: string[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_LIMIT)));
  } catch {
    /* private mode etc. — history is best-effort */
  }
}

function recordHistory(query: string): void {
  const q = normalizeText(query);
  if (!q) return;
  writeHistory([q, ...readHistory().filter((h) => h !== q)].slice(0, HISTORY_LIMIT));
}

function dataUrl(name: "searchIndex" | "searchBody"): string {
  const el = document.querySelector<HTMLElement>("[data-search-index]");
  return (name === "searchIndex" ? el?.dataset.searchIndex : el?.dataset.searchBody) || "";
}

/** Expand the core index into one document per entry, page fields filled in.
 *  `body` (when it has landed) adds the prose; before that every `x` is "". */
export function expand(index: SearchIndex, body: SearchBody | null): SearchDoc[] {
  return index.docs.map((d, i) => {
    const page = index.pages[d.p];
    return {
      u: page.u + d.u,
      t: page.t,
      f: page.f,
      p: page.p,
      g: page.g,
      d: page.d,
      y: d.u ? undefined : page.y,
      h: d.h,
      i: d.i,
      s: d.s,
      x: d.u ? body?.text[i] ?? "" : body?.lead[d.p] ?? "",
      b: body?.pinyin[i],
    } as SearchDoc;
  });
}

/** expand() + prepare(), for the whole index in one pass. */
function prepareAll(index: SearchIndex, body: SearchBody | null): Prepared[] {
  return expand(index, body).map((doc, i) => prepare(doc, i));
}

function ensureLoaded(): Promise<void> {
  if (prepared) return Promise.resolve();
  if (loading) return loading;
  const url = dataUrl("searchIndex");
  if (!url) {
    loadFailed = true;
    return Promise.resolve();
  }
  loading = fetch(url, { credentials: "same-origin" })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<SearchIndex>;
    })
    .then((index) => {
      core = index;
      prepared = prepareAll(index, null);
      loadFailed = false;
    })
    .catch(() => {
      loadFailed = true;
      prepared = null;
      loading = null;
      throw new Error("index load failed");
    });
  return loading.catch(() => undefined);
}

/** The prose file. When it lands, the dialog re-runs what it shows, ranked
 *  with the bodies now known. */
function ensureBodies(): Promise<void> {
  if (bodiesIn || !core) return Promise.resolve();
  if (bodyLoading) return bodyLoading;
  const url = dataUrl("searchBody");
  if (!url) {
    bodiesIn = true; // nothing to add; keep ranking on titles
    return Promise.resolve();
  }
  bodyLoading = fetch(url, { credentials: "same-origin" })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<SearchBody>;
    })
    .then((body) => {
      prepared = prepareAll(core!, body);
      bodiesIn = true;
      if (lastQuery) runSearch(lastQuery);
    })
    .catch(() => {
      bodyLoading = null; // a later keystroke retries
    });
  return bodyLoading;
}

// Ranking is tiered, not additive: title > section heading/filename > tag >
// body. The score only orders pages within a tier, and a doc's tier is only as
// good as its weakest token's best field.
const TIER_TITLE = 0;
const TIER_NAME = 1;
const TIER_TAG = 2;
const TIER_BODY = 3;

interface DocMatch {
  tier: number;
  score: number;
  /** Matched on this doc's own fields (heading/body), not just page metadata. */
  own: boolean;
  /** Query tokens this doc's fields matched. */
  terms: string[];
}

export interface PageHit {
  tier: number;
  score: number;
  /** Index of the page's first matching doc; keeps ties in content order. */
  order: number;
  pageDoc: Prepared;
  sections: { prep: Prepared; score: number; terms: string[] }[];
  /** The distinct query tokens any doc of this page matched. */
  terms: string[];
}

/** 0 = exact, 1 = contains, 2 = contains once whitespace is stripped, 3 = no match. */
function grade(v: string, cv: string, tok: string): number {
  if (v === tok) return 0;
  if (v.includes(tok)) return 1;
  if (cv.includes(tok)) return 2;
  return 3;
}

/** A pinyin stream capitalises each syllable, so a lowercase token matches
 *  case-insensitively but counts only where it begins one: "tidu" hits 梯度
 *  (TiDu), "idu" does not. Returns the match offset, -1 for none. */
function pyAt(stream: string, tok: string): number {
  const lower = stream.toLowerCase();
  for (let at = lower.indexOf(tok); at >= 0; at = lower.indexOf(tok, at + 1)) {
    if (at === 0 || (stream[at] >= "A" && stream[at] <= "Z")) return at;
  }
  return -1;
}

/** Pinyin initials are one capital per syllable, so a run of consecutive
 *  capitals at a syllable start matches too ("td" -> 梯度). */
function initialsAt(stream: string, tok: string): number {
  return stream.toUpperCase().indexOf(tok.toUpperCase());
}

/** A Latin token's pinyin-side hit: its score, and the field it landed in so
 *  a body transliteration cannot outrank a real heading match. Null for none. */
function pinyinHit(doc: Prepared, tok: string): { score: number; tier: number } | null {
  if (!/^[a-z0-9]+$/.test(tok)) return null;
  let hit: { score: number; tier: number } | null = null;
  const take = (score: number, tier: number): void => {
    if (!hit || score > hit.score) hit = { score, tier };
  };
  for (const y of doc.ly) {
    if (y.toLowerCase() === tok) take(22, TIER_TITLE);
    else if (pyAt(y, tok) >= 0) take(10, TIER_TITLE);
  }
  // Initials are one letter per syllable: two-char runs only ("td" -> 梯度).
  if (doc.li && tok.length > 1 && initialsAt(doc.li, tok) >= 0) take(12, TIER_TITLE);
  for (const h of doc.ls) if (pyAt(h, tok) >= 0) take(8, TIER_NAME);
  if (doc.lb && pyAt(doc.lb, tok) >= 0) take(4, TIER_BODY);
  return hit;
}

function matchDoc(doc: Prepared, tokens: string[], all: boolean): DocMatch | null {
  let score = 0;
  let tier = TIER_TITLE;
  let own = false;
  const terms: string[] = [];
  for (const tok of tokens) {
    let s = 0;
    let tokTier = TIER_BODY;
    const gt = grade(doc.lt, doc.ct, tok);
    if (gt < 3) {
      s += gt === 0 ? 26 : 11;
      tokTier = TIER_TITLE;
    }
    const gh = grade(doc.lh, doc.ch, tok);
    if (gh < 3) {
      s += gh === 0 ? 34 : 16;
      tokTier = Math.min(tokTier, TIER_NAME);
      own = true;
    }
    const gf = grade(doc.lf, "", tok);
    if (gf < 3) {
      s += gf === 0 ? 20 : 9;
      tokTier = Math.min(tokTier, TIER_NAME);
    }
    if (doc.lg.includes(tok)) {
      s += 8;
      tokTier = Math.min(tokTier, TIER_TAG);
    }
    if (doc.lp.includes(tok)) s += 5;
    if (!s && doc.li && tok.length > 1 && initialsAt(doc.li, tok) >= 0) {
      // Initials of a title or heading ("td" -> 梯度).
      s += 12;
      own = true;
    }
    const at = doc.lx.indexOf(tok);
    if (at >= 0) {
      let hits = 0;
      let pos = at;
      while (pos >= 0 && hits < 4) {
        hits++;
        pos = doc.lx.indexOf(tok, pos + tok.length);
      }
      s += 3 + (hits - 1) + (at < 60 ? 3 : at < 180 ? 1 : 0);
      own = true;
    } else if (doc.cx.includes(tok)) {
      s += 3;
      own = true;
    }
    if (!s) {
      const py = pinyinHit(doc, tok);
      if (py) {
        s = py.score;
        tokTier = py.tier;
        own = py.tier <= TIER_NAME;
      }
    }
    if (!s) {
      if (all) return null;
      continue;
    }
    terms.push(tok);
    score += s;
    tier = Math.max(tier, tokTier);
  }
  if (!terms.length) return null;
  if (tokens.length > 1) {
    const phrase = tokens.join(" ");
    if (doc.lh.includes(phrase)) score += 12;
    if (doc.lt.includes(phrase)) score += 8;
  }
  return { tier, score, own, terms };
}

// The map is fixed once the index loads; built once per `prepared` array.
const pageDocMaps = new WeakMap<Prepared[], Map<string, Prepared>>();

function pageDocMap(docs: Prepared[]): Map<string, Prepared> {
  let m = pageDocMaps.get(docs);
  if (!m) {
    m = new Map();
    for (const p of docs) if (!p.doc.h) m.set(p.page, p);
    pageDocMaps.set(docs, m);
  }
  return m;
}

/** `all` requires every token in one doc (the normal search). The caller
 *  retries with `all: false` when that finds nothing: a doc may match any
 *  subset of the tokens, and pages sort by how many distinct tokens their docs
 *  matched first — "sg lang 调度" then finds every note holding any of them. */
const TAG_FILTER = /^tag:(.+)$/i;

/** `tag:x` tokens are filters rather than words: every hit must carry the tag.
 *  Tag mode (`#x`) is a filter with no words. */
function splitQuery(tokens: string[], tagMode: boolean): { words: string[]; tags: string[] } {
  if (tagMode) return { words: [], tags: tokens };
  return {
    words: tokens.filter((tok) => !TAG_FILTER.test(tok)),
    tags: tokens.flatMap((tok) => TAG_FILTER.exec(tok)?.[1].toLowerCase() ?? []),
  };
}

export function rankPages(docs: Prepared[], tokens: string[], tagMode: boolean, all = true): PageHit[] {
  const pageDocs = pageDocMap(docs);
  const { words, tags } = splitQuery(tokens, tagMode);
  const pages = new Map<string, PageHit>();
  const terms = new Map<string, Set<string>>();
  for (const prep of docs) {
    if (tags.some((tag) => !prep.doc.g.some((g) => lower(g) === tag))) continue;
    const m: DocMatch | null = words.length
      ? matchDoc(prep, words, all)
      : { tier: TIER_TAG, score: 0, own: false, terms: tags };
    if (!m) continue;
    let ph = pages.get(prep.page);
    if (!ph) {
      ph = {
        tier: m.tier,
        score: m.score,
        order: prep.idx,
        pageDoc: pageDocs.get(prep.page) ?? prep,
        sections: [],
        terms: [],
      };
      pages.set(prep.page, ph);
      terms.set(prep.page, new Set());
    } else {
      ph.tier = Math.min(ph.tier, m.tier);
      ph.score = Math.max(ph.score, m.score);
    }
    for (const tok of m.terms) terms.get(prep.page)!.add(tok);
    // Section rows need the section's own heading/body match; a title or tag
    // hit belongs to the page, not to every section under it.
    if (prep.doc.h && m.own) ph.sections.push({ prep, score: m.score, terms: m.terms });
  }
  for (const ph of pages.values()) {
    ph.terms = [...terms.get(ph.pageDoc.page)!];
    ph.sections.sort((a, b) => b.score - a.score || a.prep.idx - b.prep.idx);
  }
  return [...pages.values()].sort(
    (a, b) =>
      (all ? 0 : b.terms.length - a.terms.length) ||
      a.tier - b.tier ||
      b.score - a.score ||
      a.order - b.order
  );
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

function snippet(text: string, tokens: string[]): DocumentFragment {
  const frag = document.createDocumentFragment();
  const clean = normalizeText(text);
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

function pathOf(doc: SearchDoc): string {
  return doc.p.filter(Boolean).join(" / ");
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

function resultRow(prep: Prepared, tokens: string[], isPageRow: boolean): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = "sr-row";
  a.href = prep.doc.u;
  a.id = `sr-opt-${rows.length}`;
  a.setAttribute("role", "option");
  a.setAttribute("aria-selected", "false");
  // Group headers are presentation-only in the listbox; each option names itself.
  a.setAttribute("aria-label", prep.doc.h ? `${prep.doc.t} — ${prep.doc.h}` : prep.doc.t);

  const main = document.createElement("span");
  main.className = "sr-row-main";
  // The group header already shows the title, so the page row carries only the
  // lead snippet; the title stands in for a page with no lead text at all.
  const headText = isPageRow ? (prep.doc.x ? "" : prep.doc.t) : prep.doc.h;
  if (headText) {
    const head = document.createElement("span");
    head.className = "sr-row-head";
    appendHighlighted(head, headText, findHits(headText, tokens));
    main.append(head);
  }
  const snip = document.createElement("span");
  snip.className = "sr-row-snip";
  snip.append(snippet(prep.doc.x, tokens));
  main.append(snip);
  a.append(main);

  const go = document.createElement("span");
  go.className = "sr-row-go";
  go.setAttribute("aria-hidden", "true");
  go.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';
  a.append(go);

  a.addEventListener("pointermove", () => {
    const i = rows.indexOf(a);
    if (i >= 0 && i !== active) setActive(i);
  });
  rows.push(a);
  return a;
}

/** `partial`: the OR fallback's matched tokens for this page, or null when
 *  every token matched and no label is needed. */
function groupHeader(prep: Prepared, tokens: string[], partial: string[] | null): HTMLElement {
  const head = document.createElement("div");
  head.className = "sr-group";
  head.setAttribute("role", "presentation");

  const icon = document.createElement("span");
  icon.className = "sr-group-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13 3v6h6"/></svg>';

  const text = document.createElement("span");
  text.className = "sr-group-text";

  const title = document.createElement("a");
  title.className = "sr-group-title";
  title.href = prep.page;
  appendHighlighted(title, prep.doc.t, findHits(prep.doc.t, tokens));
  text.append(title);

  const path = pathOf(prep.doc);
  const tags = prep.doc.g
    .filter((g) => !path.split(" / ").includes(g))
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
  if (retry) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.textContent = t().retry;
    btn.addEventListener("click", () => {
      // loadFailed cleared, so ensureLoaded() fetches the index again.
      loading = null;
      loadFailed = false;
      renderMessage(t().loadingIndex, "", false);
      void ensureLoaded().then(() => {
        if (!dialog?.open) return;
        if (loadFailed) renderMessage(t().searchFailed, t().searchFailedNote, true);
        else runSearch(input?.value || "");
      });
    });
    box.append(btn);
  }
  return box;
}

function resetResults(): void {
  listBox?.replaceChildren();
  rows = [];
  active = -1;
  input?.removeAttribute("aria-activedescendant");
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
        runSearch(q);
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
    box.append(ul);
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
        runSearch(input.value);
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

function runSearch(raw: string): void {
  if (!listBox) return;
  const query = normalizeText(raw);
  lastQuery = query;
  if (!prepared) {
    if (loadFailed) renderMessage(t().searchFailed, t().searchFailedNote, true);
    else renderMessage(t().loadingIndex, "", false);
    return;
  }
  if (!query) {
    renderEmpty();
    return;
  }

  // The first real query asks for the prose; until it lands, titles and
  // headings rank on their own.
  void ensureBodies();

  const tagMatch = /^#(\S+)$/.exec(query);
  const tagMode = !!tagMatch;
  const tokens = tagMode ? [lower(tagMatch[1])] : lower(query).split(/\s+/).filter(Boolean);
  if (!tokens[0]) {
    renderEmpty();
    return;
  }

  let ranked = rankPages(prepared, tokens, tagMode);
  let partial = false;
  if (!ranked.length && !tagMode && tokens.length > 1) {
    ranked = rankPages(prepared, tokens, tagMode, false);
    partial = ranked.length > 0;
  }

  resetResults();

  // A filter is not a word to highlight; a tag-only query still marks its tag.
  const marks = tagMode ? tokens : tokens.filter((tok) => !TAG_FILTER.test(tok));
  if (!ranked.length) {
    renderMessage(t().noMatches, fill(t().noMatchesNote, { q: query }), false);
    listBox.setAttribute("aria-label", fill(t().searchResultsCount, { n: 0 }));
    setFooter("", fill(t().resultMany, { n: 0 }));
    return;
  }

  let shown = 0;
  let pagesShown = 0;
  let truncated = false;
  for (const ph of ranked) {
    const budget = PAGE_LIMIT - shown;
    if (budget <= 0) {
      truncated = true;
      break;
    }
    const sections = ph.sections.slice(0, Math.min(SECTION_LIMIT, budget - 1));
    if (sections.length < ph.sections.length) truncated = true;
    // Skip the page row when it has no lead text and section rows exist; a
    // group always keeps at least one row as its keyboard option.
    const showPageRow = !!ph.pageDoc.doc.x || sections.length === 0;

    const group = document.createElement("div");
    group.className = "sr-result-group";
    group.setAttribute("role", "presentation");
    group.append(groupHeader(ph.pageDoc, marks, partial ? ph.terms : null));
    const opts = document.createElement("div");
    opts.className = "sr-options";
    if (showPageRow) opts.append(resultRow(ph.pageDoc, marks, true));
    for (const s of sections) opts.append(resultRow(s.prep, marks, false));
    group.append(opts);
    listBox.append(group);
    shown += (showPageRow ? 1 : 0) + sections.length;
    pagesShown += 1;
  }

  listBox.setAttribute("aria-label", fill(t().searchResultsCount, { n: ranked.length }));
  setFooter(
    truncated ? fill(t().showingFirst, { shown: pagesShown, total: ranked.length }) : "",
    partial
      ? fill(t().partialMatches, { n: ranked.length })
      : ranked.length === 1
        ? t().resultOne
        : fill(t().resultMany, { n: ranked.length })
  );
  if (rows.length) setActive(0);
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

  d.append(bar, results, foot);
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
    runSearch(field.value);
  });

  field.addEventListener("input", () => {
    if (!composingNow) runSearch(field.value);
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

function open(): void {
  if (!dialog) dialog = buildDialog();
  if (dialog.open) return;
  lastFocus = (document.activeElement as HTMLElement | null) ?? null;
  document.documentElement.classList.add("search-open");
  dialog.showModal();
  if (input) input.value = "";
  input?.focus({ preventScroll: true });
  if (prepared) runSearch("");
  else {
    renderMessage(loadFailed ? t().searchFailed : t().loadingIndex, "", loadFailed);
    void ensureLoaded().then(() => {
      if (dialog?.open) runSearch("");
    });
  }
}

export function initSearch(strings: UiStrings): void {
  const existing = (window as unknown as SearchGlobal).__NOTEFLOW_SEARCH__;
  if (existing) return;
  UI = strings;

  (window as unknown as SearchGlobal).__NOTEFLOW_SEARCH__ = { open };
}
