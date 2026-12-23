import type { SearchBody, SearchDoc, SearchIndex } from "../../../src/render/search-index.js";

export interface Prepared {
  doc: SearchDoc;
  idx: number;
  page: string;
  lt: string;
  lf: string;
  lh: string;
  tags: string[];
  lp: string;
  lx: string;
  ct: string;
  ch: string;
  cx: string;
  /** Pinyin streams keep their syllable capitals (see pyAt). */
  ly: string[];
  li: string;
  ls: string[];
}

export const lower = (s: string): string => s.normalize("NFKC").toLowerCase();
// "单用户 root 模式" (spaces around Latin) must match a query typed without them
const compact = (s: string): string => s.replace(/\s+/g, "");
const streams = (s: string | undefined): string[] => (s || "").split("|").filter(Boolean);

export function prepare(doc: SearchDoc, idx: number): Prepared {
  const lt = lower(doc.t);
  const lh = lower(doc.h);
  const lx = lower(doc.x);
  return {
    doc,
    idx,
    page: doc.u.split("#")[0] || doc.u,
    lt,
    lf: lower(doc.f || ""),
    lh,
    tags: doc.g.map(lower),
    lp: lower(doc.p.join(" ")),
    lx,
    ct: compact(lt),
    ch: compact(lh),
    cx: compact(lx),
    ly: streams(doc.y),
    li: doc.i?.toLowerCase() ?? "",
    ls: streams(doc.s),
  };
}

export function prepareIndex(index: SearchIndex): Prepared[] {
  if (index.v !== 3 || !index.layout) throw new Error("Unsupported search index");
  return index.docs.map(({ p, u, h, i, s }, idx) => {
    const page = index.pages[p];
    return prepare({ ...page, u: page.u + u, y: h ? undefined : page.y, h, i, s, x: "" }, idx);
  });
}

/** Validate the entire join before changing the live title results. */
export function attachBody(docs: Prepared[], layout: string, body: SearchBody): boolean {
  if (body.v !== 3 || body.layout !== layout) return false;
  for (const column of [body.text, body.pinyin]) {
    if (!Array.isArray(column) || column.length !== docs.length || column.some((v) => typeof v !== "string")) {
      throw new Error("Invalid search column");
    }
  }
  for (const row of docs) {
    row.doc.x = body.text[row.idx];
    row.doc.b = body.pinyin[row.idx] || undefined;
    row.lx = lower(row.doc.x);
    row.cx = compact(row.lx);
  }
  return true;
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

interface PageHit {
  tier: number;
  score: number;
  /** Index of the page's first matching doc; keeps ties in content order. */
  order: number;
  pageDoc: Prepared;
  matchesPage: boolean;
  sections: { prep: Prepared; score: number }[];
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

/** A Latin token's pinyin-side hit: its score, and the field it landed in so
 *  a body transliteration cannot outrank a real heading match. Null for none. */
function pinyinHit(doc: Prepared, tok: string, titlesOnly: boolean): { score: number; tier: number } | null {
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
  if (tok.length > 1 && doc.li.includes(tok)) take(12, doc.lh ? TIER_NAME : TIER_TITLE);
  for (const h of doc.ls) if (pyAt(h, tok) >= 0) take(8, TIER_NAME);
  if (!titlesOnly && doc.doc.b && pyAt(doc.doc.b, tok) >= 0) take(4, TIER_BODY);
  return hit;
}

function matchDoc(doc: Prepared, tokens: string[], all: boolean, titlesOnly: boolean): DocMatch | null {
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
    if (!titlesOnly) {
      const gf = grade(doc.lf, "", tok);
      if (gf < 3) {
        s += gf === 0 ? 20 : 9;
        tokTier = Math.min(tokTier, TIER_NAME);
      }
      if (doc.tags.some((tag) => tag.includes(tok))) {
        s += 8;
        tokTier = Math.min(tokTier, TIER_TAG);
      }
      if (doc.lp.includes(tok)) s += 5;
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
    }
    if (!s) {
      const py = pinyinHit(doc, tok, titlesOnly);
      if (py) {
        s = py.score;
        tokTier = py.tier;
        own ||= py.tier !== TIER_TITLE;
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

export function parseQuery(raw: string, titlesOnly = false) {
  const words: string[] = [];
  const tags: string[] = [];
  for (const token of lower(raw).split(/\s+/)) {
    if (!token || token === "#" || token === "tag:") continue;
    const tag = /^(?:#|tag:)(.+)$/.exec(token);
    if (tag) tags.push(tag[1]);
    else words.push(token);
  }
  return { words, tags, titlesOnly };
}

export function rankPages(docs: Prepared[], query: ReturnType<typeof parseQuery>, all = true): PageHit[] {
  const pageDocs = pageDocMap(docs);
  const { words, tags, titlesOnly } = query;
  const pages = new Map<string, PageHit>();
  for (const prep of words.length ? docs : pageDocs.values()) {
    if (tags.some((tag) => !prep.tags.includes(tag))) continue;
    const m: DocMatch | null = words.length
      ? matchDoc(prep, words, all, titlesOnly)
      : { tier: TIER_TAG, score: 0, own: false, terms: tags };
    if (!m) continue;
    let ph = pages.get(prep.page);
    if (!ph) {
      ph = {
        tier: m.tier,
        score: m.score,
        order: prep.idx,
        pageDoc: pageDocs.get(prep.page) ?? prep,
        matchesPage: false,
        sections: [],
        terms: [],
      };
      pages.set(prep.page, ph);
    } else {
      ph.tier = Math.min(ph.tier, m.tier);
      ph.score = Math.max(ph.score, m.score);
    }
    for (const tok of m.terms) if (!ph.terms.includes(tok)) ph.terms.push(tok);
    // Section rows need the section's own heading/body match; a title or tag
    // hit belongs to the page, not to every section under it.
    if (!prep.doc.h) ph.matchesPage = true;
    else if (m.own) ph.sections.push({ prep, score: m.score });
  }
  for (const ph of pages.values()) {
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
