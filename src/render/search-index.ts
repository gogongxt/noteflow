import crypto from 'node:crypto';
import { parseFragment } from 'parse5';
import { datePart } from '../core/util.ts';
import { getAttr, type P5Any } from '../core/dom.ts';
import { pinyinStream, pinyinInitials } from './pinyin.ts';
import type { Page } from '../core/types.ts';

export interface SearchDoc {
  u: string;
  t: string;
  f: string;
  h: string;
  p: string[];
  g: string[];
  d: string;
  x: string;
  /** Pinyin of the page title (lead entry only). */
  y?: string;
  /** First letters of title or heading ("td" -> 梯度). */
  i?: string;
  /** Pinyin of the section heading, alternates in a second '|' stream. */
  s?: string;
  /** Pinyin of the body prefix; capped, and no alternates (see BODY_PINYIN). */
  b?: string;
}

/** One page's documents, as the memo keeps them: the page row first, then its
 *  sections in order. Nothing here is duplicated across documents except the
 *  page's own fields — `p` (directory titles) is the caller's to fill. */
export type PageDocs = SearchDoc[];

type PageMeta = Pick<SearchDoc, 'u' | 't' | 'f' | 'p' | 'g' | 'd' | 'y'>;

interface DocMeta {
  p: number;
  /** Relative anchor, empty for the page row or an unanchored section. */
  u: string;
  h: string;
  i?: string;
  s?: string;
}

interface SearchLayout {
  v: 3;
  layout: string;
}

export interface SearchIndex extends SearchLayout {
  pages: PageMeta[];
  docs: DocMeta[];
}

export interface SearchBody extends SearchLayout {
  text: string[];
  pinyin: string[];
}

interface Section {
  id: string;
  heading: string;
  level: number;
  text: string;
}

const SKIP = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'math',
  'iframe', 'object', 'embed', 'button', 'input', 'select', 'textarea',
]);

const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'figure', 'figcaption', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'br', 'details', 'summary', 'caption',
]);

const MAX_TEXT = 5000;
/** Body pinyin covers a prefix only: full text triples the index for recall
 *  nobody scrolling past the top hits needs. */
const BODY_PINYIN = 180;

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function resolveId(node: P5Any): string {
  let cur: P5Any | null | undefined = node;
  while (cur) {
    const id = getAttr(cur, 'id');
    if (id) return id;
    cur = cur.parentNode;
  }
  return '';
}

export function splitSections(html: string): Section[] {
  const frag = parseFragment(html || '') as unknown as P5Any;
  const out: Section[] = [];
  let cur: { id: string; heading: string; level: number; buf: string[] } = {
    id: '',
    heading: '',
    level: 0,
    buf: [],
  };

  const flush = (): void => {
    const text = norm(cur.buf.join(''));
    if (cur.heading || text) out.push({ id: cur.id, heading: cur.heading, level: cur.level, text });
    cur = { id: '', heading: '', level: 0, buf: [] };
  };

  const visit = (node: P5Any): void => {
    if (SKIP.has(node.nodeName)) return;
    const cls = (getAttr(node, 'class') || '').split(/\s+/);
    // Build-time chrome (code-lang, code-title, the fold bar) and external og
    // text (link-card) are not the author's prose; keep them out of the corpus.
    if (cls.includes('code-lang') || cls.includes('code-title') || cls.includes('code-fold-bar') || cls.includes('link-card')) return;
    const hm = /^h([1-3])$/.exec(node.nodeName);
    if (hm) {
      const heading = norm(collect(node));
      // A textless heading (e.g. only an SVG) is not a section boundary.
      if (heading) {
        flush();
        cur.id = resolveId(node);
        cur.heading = heading;
        cur.level = Number(hm[1]);
      } else {
        cur.buf.push(' ');
      }
      return;
    }
    if (node.nodeName === '#text') {
      cur.buf.push(node.value ?? '');
      return;
    }
    if (node.nodeName === 'img') {
      const alt = getAttr(node, 'alt');
      if (alt) cur.buf.push(' ', alt, ' ');
      return;
    }
    if (node.nodeName === 'br' || node.nodeName === 'hr') {
      cur.buf.push(' ');
      return;
    }
    const block = BLOCK.has(node.nodeName);
    if (block) cur.buf.push(' ');
    for (const c of node.childNodes ?? []) visit(c);
    if (block) cur.buf.push(' ');
  };

  for (const c of frag.childNodes ?? []) visit(c);
  flush();
  return out;
}

function collect(node: P5Any): string {
  const out: string[] = [];
  const push = (n: P5Any): void => {
    if (SKIP.has(n.nodeName)) return;
    if (n.nodeName === '#text') {
      out.push(n.value ?? '');
      return;
    }
    if (n.nodeName === 'br' || n.nodeName === 'hr') {
      out.push(' ');
      return;
    }
    if (n.nodeName === 'img') {
      const alt = getAttr(n, 'alt');
      if (alt) out.push(' ', alt, ' ');
      return;
    }
    const block = BLOCK.has(n.nodeName);
    if (block) out.push(' ');
    for (const c of n.childNodes ?? []) push(c);
    if (block) out.push(' ');
  };
  push(node);
  return out.join('');
}

interface IndexOptions {
  dirsOf?: (page: Page) => string[];
  /** The build's memo for per-page results (`DerivedCache.of('page')`): a
   *  page's documents are kept under a hash of everything they are computed from. */
  memo?: <T>(key: string, valid: (x: unknown) => x is T, compute: () => T) => T;
}

export function buildSearchIndex(pages: Page[], opts: IndexOptions = {}): { index: SearchIndex; body: SearchBody } {
  const meta: PageMeta[] = [];
  const docs: DocMeta[] = [];
  const text: string[] = [];
  const pinyin: string[] = [];
  for (const page of pages) {
    if (!page.href) continue;
    const own = opts.memo ? opts.memo(keyOf(page), isDocs, () => docsOf(page)) : docsOf(page);
    if (!own.length) continue;
    const { u, t, f, g, d, y } = own[0];
    const p = meta.push({ u, t, f, p: opts.dirsOf?.(page) ?? [], g, d, y }) - 1;
    for (const row of own) {
      docs.push({ p, u: row.u.slice(u.length), h: row.h, i: row.i, s: row.s });
      text.push(row.x);
      pinyin.push(row.b ?? '');
    }
  }
  // The files may be fetched across builds. A prose-only edit leaves the row layout intact.
  const layout = crypto.hash('sha256', JSON.stringify([meta, docs]), 'hex');
  return { index: { v: 3, layout, pages: meta, docs }, body: { v: 3, layout, text, pinyin } };
}

/** Everything a page's documents are computed from, hashed: the memo's key. */
function keyOf(page: Page): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([page.title, page.relPath, page.tags, page.date, page.href, page.description, page.html]))
    .digest('hex');
}

const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

/** A kept result is trusted only with the fields the client's search reads. */
function isDocs(x: unknown): x is PageDocs {
  return (
    Array.isArray(x) &&
    x.every(
      (d) =>
        !!d &&
        typeof d === 'object' &&
        ['u', 't', 'f', 'h', 'x', 'd'].every((k) => typeof (d as Record<string, unknown>)[k] === 'string') &&
        isStrings((d as Record<string, unknown>).p) &&
        isStrings((d as Record<string, unknown>).g),
    )
  );
}

function docsOf(page: Page): SearchDoc[] {
  const file = page.relPath.split('/').pop() ?? '';
  const base: Omit<SearchDoc, 'u' | 'h' | 'x'> = {
    t: page.title,
    f: file.replace(/\.md$/i, ''),
    p: [],
    g: page.tags.filter(Boolean).map(String),
    d: datePart(page.date) ?? '',
  };
  const sections = splitSections(page.html || '');
  const leadParts: string[] = [];
  if (sections[0]?.level === 0) leadParts.push(sections.shift()!.text);
  // A leading h1 equal to the title would only repeat the group header.
  if (sections[0]?.level === 1 && norm(sections[0].heading) === norm(page.title)) {
    leadParts.push(sections.shift()!.text);
  }

  const description = page.description ? norm(page.description) : '';
  const leadText = norm([description, ...leadParts].filter(Boolean).join(' '));
  const docs: SearchDoc[] = [
    {
      ...base,
      u: page.href,
      h: '',
      x: leadText.slice(0, MAX_TEXT),
      y: pinyinStream(page.title) || undefined,
      i: pinyinInitials(page.title) || undefined,
      b: pinyinStream(leadText, BODY_PINYIN, false) || undefined,
    },
  ];

  const seen = new Set<string>();
  for (const s of sections) {
    if (!s.heading && !s.text) continue;
    const anchor = s.id ? `#${encodeURIComponent(s.id)}` : '';
    if (anchor) {
      if (seen.has(anchor)) continue;
      seen.add(anchor);
    }
    docs.push({
      ...base,
      u: page.href + anchor,
      h: s.heading,
      x: s.text.slice(0, MAX_TEXT),
      i: pinyinInitials(s.heading) || undefined,
      s: pinyinStream(s.heading) || undefined,
      b: pinyinStream(s.text, BODY_PINYIN, false) || undefined,
    });
  }
  return docs;
}
