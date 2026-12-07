// The output audit: it re-reads the tree that was written and refuses what must
// not ship — private content, code the CSP does not cover, dead and dangerous
// links. Attribute checks must parse the HTML: code samples legitimately
// contain strings like "javascript:".
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'parse5';
import { BITMAP_DATA_MIMES, decodeEntities, decodeURIComponentSafe, toPosix, walkFiles } from '../core/util.ts';
import { allowsFrame } from '../core/csp.ts';
import { getAttr, hasAncestor, SKIP, textOf, walk, type P5Any } from '../core/dom.ts';
import { HANDLER_ATTR, INERT_SCRIPT_TYPE } from '../render/sanitize.ts';
import { cssValueUnsafe } from '../render/css-safety.ts';
import { ATTACHMENT_PATH, isOffsiteHref, newTabRel } from '../render/links.ts';
import { siteHostOf, basePathOf, type AppConfig } from '../core/config.ts';
import { CSP_META_TAG } from '../core/csp.ts';
import type { DerivedCache } from './derived-cache.ts';
import type { Page, PrivateItem } from '../core/types.ts';

interface Finding {
  file: string;
  msg: string;
}

export interface AuditResult {
  findings: Finding[];
  /** The html/xml/json output files the audit parsed. */
  parsed: number;
  /** Parsed files whose bytes and context a previous build already audited. */
  reused: number;
  /** The CSP inputs the written tree carries: <style> bodies + style attribute
   *  values, and inline <script> bodies + `on…` handler values. */
  inlineStyles: string[];
  inlineScripts: string[];
  inlineHandlers: string[];
}

export interface AuditInput {
  dist: string;
  pages: Page[];
  privateItems: PrivateItem[];
  cfg: AppConfig;
  /** What a previous build found, file by file (the build's DerivedCache).
   *  Without it every file is audited. */
  memo?: DerivedCache;
}

/** Everything a file's checks need besides the file itself. */
interface AuditCtx {
  cfg: AppConfig;
  cspMeta: boolean;
  siteHost: string;
  base: string;
  /** Every output file, dist-relative: an internal link must resolve to one.
   *  Not part of the memo's context — see runAuditDetailed. */
  exists: Set<string>;
  titles: string[];
  paths: string[];
}

interface AuditPlan {
  ctx: AuditCtx;
  /** The html, xml and json output files, in walkFiles order. */
  targets: { abs: string; rel: string }[];
  /** Findings about the tree, reported before and after the per-file ones. */
  before: Finding[];
  after: Finding[];
}

/** One file: what the probes and the markup checks found, and the code the CSP
 *  must cover — what the memo keeps for as long as the file does not change. */
interface FileAudit {
  rel: string;
  probes: Finding[];
  html: Finding[];
  /** The site's own addresses the document links to. Whether each resolves is
   *  decided when the findings are assembled, against the tree as it is now. */
  links: { url: string; path: string }[];
  inlineStyles: string[];
  inlineScripts: string[];
  inlineHandlers: string[];
}

const DANGEROUS_SCHEME = /^(javascript|vbscript|file|data):/i;
// BITMAP_DATA_MIMES is shared with sanitize and the card generator; only <img>
// may additionally carry the generator's x-icon favicons.
const SAFE_DATA = new RegExp(`^data:(?:${BITMAP_DATA_MIMES.join('|')});base64,`, 'i');
const SAFE_DATA_IMG = new RegExp(`^data:(?:${[...BITMAP_DATA_MIMES, 'image/x-icon'].join('|')});base64,`, 'i');

/** URL attributes that must be scheme-checked and, when local, exist on disk.
 *  Media URLs are passive content too; a missing local file is a dead player. */
const URL_ATTRS: Record<string, string[]> = {
  a: ['href'], link: ['href'], script: ['src'], img: ['src'],
  video: ['src', 'poster'], audio: ['src'], source: ['src'], track: ['src'],
};

const PROBE_FILE = /\.(?:html|xml|json)$/;

/** The whole audit. A parsed file's result is a pure function of its bytes, its
 *  path and the context below, so it is kept in the memo under a hash of just
 *  that: a rebuild parses only the documents that changed. The tree-level
 *  findings, whether each internal link still resolves, and the context itself
 *  are recomputed every time — and a context that differs voids every kept
 *  result, so a title that became private is looked for in every document. */
export function runAuditDetailed(input: AuditInput): AuditResult {
  const plan = planAudit(input);
  const { memo } = input;
  if (memo) {
    const { exists, ...context } = plan.ctx;
    memo.auditScope(JSON.stringify(context));
  }
  let computed = 0;
  const reports = plan.targets.map(({ abs, rel }) => {
    const audit = (): FileAudit => {
      computed++;
      return auditFile(fs.readFileSync(abs, 'utf8'), rel, plan.ctx);
    };
    if (!memo) return audit();
    const key = crypto.createHash('sha256').update(rel).update('\0').update(fs.readFileSync(abs)).digest('hex');
    return memo.remember('audit', key, (x): x is FileAudit => isFileAudit(x, rel), audit);
  });
  return { ...assembleAudit(plan, reports), parsed: plan.targets.length, reused: plan.targets.length - computed };
}

/** A kept result is trusted only in the shape the audit produces, and only as
 *  the result of the file it was stored under. */
function isFileAudit(x: unknown, rel: string): x is FileAudit {
  if (!x || typeof x !== 'object' || (x as { rel?: unknown }).rel !== rel) return false;
  const r = x as Record<string, unknown>;
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string');
  const findings = (v: unknown): boolean =>
    Array.isArray(v) && v.every((f) => !!f && typeof f === 'object' && (f as Finding).file === rel && typeof (f as Finding).msg === 'string');
  const links = (v: unknown): boolean =>
    Array.isArray(v) && v.every((l) => !!l && typeof l === 'object' && typeof (l as { url?: unknown }).url === 'string' && typeof (l as { path?: unknown }).path === 'string');
  return findings(r.probes) && findings(r.html) && links(r.links) && strings(r.inlineStyles) && strings(r.inlineScripts) && strings(r.inlineHandlers);
}

/** The tree-level checks, plus what every per-file check needs. */
function planAudit(input: AuditInput): AuditPlan {
  const dist = input.dist;
  const files = walkFiles(dist);
  const relOf = (abs: string): string => toPosix(path.relative(dist, abs));

  const before: Finding[] = [];
  for (const f of files) {
    const rel = relOf(f);
    const base = path.posix.basename(rel);
    if (base.endsWith('.md') || base === 'sort.txt' ||
        base === '.env' || rel.split('/').includes('.git') || rel.split('/').some((s) => s.startsWith('.'))) {
      before.push({ file: rel, msg: 'file that must not be published found in output' });
    }
  }
  for (const f of files) {
    if (fs.lstatSync(f).isSymbolicLink()) before.push({ file: relOf(f), msg: 'symbolic link found in output' });
  }

  const pageAbbrs = new Set(input.pages.map((p) => p.abbrlink));
  const after: Finding[] = [];
  for (const f of files) {
    const rel = relOf(f);
    const m = rel.match(/^assets\/([^/]+)\//);
    if (m && !pageAbbrs.has(m[1])) after.push({ file: rel, msg: 'attachment cannot be traced back to a public page' });
  }

  return {
    ctx: {
      cfg: input.cfg,
      cspMeta: !!input.cfg.cspMeta,
      siteHost: siteHostOf(input.cfg.url),
      base: basePathOf(input.cfg.url),
      exists: new Set(files.map(relOf)),
      titles: privateTitleProbes(input.privateItems),
      paths: privatePathProbes(input.privateItems),
    },
    targets: files.filter((f) => PROBE_FILE.test(f)).map((abs) => ({ abs, rel: relOf(abs) })),
    before,
    after,
  };
}

/** The private-content probes of one file and, for a page, its markup checks. */
function auditFile(raw: string, rel: string, ctx: AuditCtx): FileAudit {
  const out: FileAudit = { rel, probes: [], html: [], links: [], inlineStyles: [], inlineScripts: [], inlineHandlers: [] };
  const decoded = decodeEntities(decodeJsonEscapes(raw).normalize('NFC'));
  for (const p of ctx.paths) {
    if (decoded.includes(p)) out.probes.push({ file: rel, msg: 'private content probe (path) found in output' });
  }
  let fields: string | null = null;
  for (const t of ctx.titles) {
    if (!decoded.includes(t)) continue;
    // A title is only a leak where it names the page: a heading, a document
    // title, a card or a feed item. The same word in a code sample or in
    // another note's prose is an accidental homograph, not exposure.
    fields ??= rel.endsWith('.html') ? structuredText(raw) : rel.endsWith('.json') ? structuredJson(raw) : structuredXml(raw);
    // structuredText collapses runs of whitespace, so a title with a double
    // space or a tab compares against its collapsed form too; structuredJson/
    // structuredXml keep the bytes, so both spellings are checked.
    if (fields.includes(t) || fields.includes(t.replace(/\s+/g, ' '))) out.probes.push({ file: rel, msg: 'private content probe (title) found in output' });
  }
  if (rel.endsWith('.html')) auditHtml(raw, rel, ctx, out);
  return out;
}

/** Findings and CSP inputs in the audit's order: tree, then per file (probes,
 *  markup, dead links), then tree again. */
function assembleAudit(plan: AuditPlan, reports: FileAudit[]): Omit<AuditResult, 'parsed' | 'reused'> {
  const inlineStyles = new Set<string>();
  const inlineScripts = new Set<string>();
  const inlineHandlers = new Set<string>();
  for (const r of reports) {
    for (const s of r.inlineStyles) inlineStyles.add(s);
    for (const s of r.inlineScripts) inlineScripts.add(s);
    for (const s of r.inlineHandlers) inlineHandlers.add(s);
  }
  // A directory address resolves to its index.html too.
  const dead = (r: FileAudit): Finding[] =>
    r.links.flatMap(({ url, path }) => {
      const base = path.replace(/\/$/, '');
      return [path, `${base}/index.html`].some((c) => plan.ctx.exists.has(c)) ? [] : [{ file: r.rel, msg: `internal link points to a nonexistent file: ${url}` }];
    });
  const findings = [...plan.before, ...reports.flatMap((r) => [...r.probes, ...r.html, ...dead(r)]), ...plan.after];
  return { findings: dedupe(findings), inlineStyles: [...inlineStyles], inlineScripts: [...inlineScripts], inlineHandlers: [...inlineHandlers] };
}

function auditHtml(src: string, rel: string, ctx: AuditCtx, out: FileAudit): void {
  if (ctx.cspMeta && src.includes(CSP_META_TAG)) {
    out.html.push({ file: rel, msg: 'meta CSP placeholder was not replaced' });
  }
  const tree = parse(src) as unknown as P5Any;
  // Code blocks quote markup: a `&lt;style&gt;` or an onclick= sample is
  // text, not a live element. Only real elements are hashed/checked.
  walk(tree, (node) => {
    for (const a of node.attrs ?? []) {
      const name = a.name.toLowerCase();
      if (HANDLER_ATTR.test(name)) {
        // Event handlers are channel-2 script the CSP hashes. A javascript:
        // value would slip past the scheme check (URL attrs only), so refuse.
        if (/^\s*(?:javascript|vbscript|data:text\/html):/i.test(a.value)) {
          out.html.push({ file: rel, msg: `event handler with a script URL: ${a.name}` });
        } else {
          out.inlineHandlers.push(a.value);
        }
      }
      if (a.name === 'style') {
        if (cssValueUnsafe(a.value)) out.html.push({ file: rel, msg: 'style attribute fetches or executes (url()/expression()/@import)' });
        else out.inlineStyles.push(a.value);
      }
    }
    if (node.nodeName === 'style') {
      const css = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
      if (css.trim()) {
        if (cssValueUnsafe(css) || /javascript:/i.test(css)) out.html.push({ file: rel, msg: '<style> block fetches or executes (url()/expression()/@import)' });
        else out.inlineStyles.push(css);
      }
      return SKIP;
    }
    if (node.nodeName === 'script') {
      const body = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
      const src = node.attrs?.find((a) => a.name === 'src')?.value;
      const type = (node.attrs?.find((a) => a.name === 'type')?.value || '').trim();
      if (body.includes('/*BLOG_THEME_INIT*/')) out.html.push({ file: rel, msg: 'theme init script was not replaced' });
      if (src && body.trim()) out.html.push({ file: rel, msg: 'script with src must have an empty body (inline code is not allowed)' });
      if (!src && body.trim()) {
        // Channel-2 inline script (or the theme's own two inline scripts):
        // collect it for the CSP hash. A module body was dropped by sanitize
        // and cannot reach here; an inert JSON block is not executable.
        if (!INERT_SCRIPT_TYPE.test(type)) out.inlineScripts.push(body);
      } else if (!src && !body.trim()) {
        out.html.push({ file: rel, msg: 'empty inline script' });
      }
      return SKIP;
    }
    if (node.nodeName === 'iframe') {
      // The only frame the CSP allows is the comments widget.
      const src = node.attrs?.find((a) => a.name === 'src')?.value ?? '';
      if (src && !allowsFrame(src, ctx.cfg)) {
        out.html.push({ file: rel, msg: `iframe points to an unauthorized origin: ${src.slice(0, 60)}` });
      }
    }
    for (const attr of URL_ATTRS[node.nodeName] ?? []) {
      const url = node.attrs?.find((a) => a.name === attr)?.value;
      if (!url) continue;
      if (DANGEROUS_SCHEME.test(url) && !(node.nodeName === 'img' ? SAFE_DATA_IMG : SAFE_DATA).test(url)) {
        out.html.push({ file: rel, msg: `<${node.nodeName}> uses a dangerous scheme: ${url.slice(0, 40)}` });
        continue;
      }
      if (url.startsWith('//')) out.html.push({ file: rel, msg: `protocol-relative URL: ${url.slice(0, 60)}` });
      if (url.startsWith('/') && !url.startsWith('//')) {
        const stripped = stripBase(url.split('#')[0].split('?')[0], ctx.base);
        if (stripped === null) {
          out.html.push({ file: rel, msg: `internal link lacks the site's base path: ${url.slice(0, 60)}` });
        } else {
          const pathOnly = decodeURIComponentSafe(stripped).slice(1);
          if (pathOnly) out.links.push({ url, path: pathOnly });
        }
      }
      // Off-site and attachment links open a new tab; everything else is
      // page navigation. Code blocks quote markup, so they are exempt.
      if (node.nodeName === 'a' && !insideCode(node)) {
        const target = node.attrs?.find((a) => a.name === 'target')?.value;
        const relValue = node.attrs?.find((a) => a.name === 'rel')?.value ?? '';
        // Attachment URLs carry the base path like every internal URL.
        const policyUrl = url.startsWith('/') && !url.startsWith('//') ? stripBase(url, ctx.base) ?? url : url;
        if (isOffsiteHref(policyUrl, ctx.siteHost) || ATTACHMENT_PATH.test(policyUrl)) {
          const relTokens = new Set(relValue.split(/\s+/));
          const needed = newTabRel(relValue).split(' ');
          const missing = needed.filter((t) => !relTokens.has(t));
          if (target !== '_blank' || missing.length) {
            out.html.push({ file: rel, msg: `off-site link must open a new tab (add target="_blank" rel="${needed.join(' ')}"): ${url.slice(0, 60)}` });
          }
        } else if (url.startsWith('/') && !url.startsWith('//') && target === '_blank') {
          out.html.push({ file: rel, msg: `internal link must stay in the current tab (drop target): ${url.slice(0, 60)}` });
        }
      }
    }
    if (node.nodeName === '#text' && /\/Users\/|\/home\/[a-z]+\/|\/private\/tmp\//.test(node.value ?? '')) {
      // Fenced samples and link-card og text legitimately quote local paths.
      if (!insidePre(node) && !insideLinkCard(node)) out.html.push({ file: rel, msg: 'absolute local path found in body text' });
    }
    if (node.nodeName === '#text') {
      const tag = (node.value ?? '').match(/\{%\s*([a-z_]+)/i);
      if (tag && !insideCode(node) && !insideLinkCard(node)) {
        out.html.push({ file: rel, msg: `unconverted template tag in body text: ${tag[0]}…` });
      }
    }
  });
}

/** Without the site's base path the URL 404s in production. */
function stripBase(url: string, base: string): string | null {
  if (!base) return url;
  if (url === base) return '/';
  if (url.startsWith(base + '/')) return url.slice(base.length);
  return null;
}

/** Titles of private pages. Probed against structured text only. */
function privateTitleProbes(items: PrivateItem[]): string[] {
  const out = new Set<string>();
  for (const it of items) {
    const title = it.title.normalize('NFC').trim();
    // Short generic titles ("CSS", "plugins") collide with ordinary prose; the
    // path probes still cover those pages.
    if (it.kind === 'page' && title.length >= 6) out.add(title);
  }
  return [...out];
}

/** Paths a private page or its attachments could leak under; any occurrence is a leak. */
function privatePathProbes(items: PrivateItem[]): string[] {
  const out = new Set<string>();
  for (const it of items) {
    out.add('/' + it.relPath + '.html');
    out.add('/' + it.relPath + '/');
    if (it.abbrlink) {
      // Both URL shapes: the old site used .html, the new one is directory-style with no extension.
      out.add(`/posts/${it.abbrlink}.html`);
      out.add(`/posts/${it.abbrlink}`);
      out.add(`/posts/${it.abbrlink}/`);
      out.add(`assets/${it.abbrlink}/`);
    }
  }
  return [...out];
}

/** Every structural place a page title appears: the document title, its
 *  headings, meta content (description, og:title) and the title links the site
 *  builds. Anchors and summary labels count too, so a card built from a stale
 *  template is still caught; only `summary` (which wraps every card and
 *  details block) is skipped. */
const TITLE_HOLDERS = new Set(['title', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'meta', 'a']);
const TITLE_CLASSES = new Set(['post-title', 'tree-link', 'tree-label', 'crumb-label', 'card-title', 'archive-title', 'e404-dir-name']);
const TITLE_SKIP = new Set(['summary']);

function structuredText(html: string): string {
  const parts: string[] = [];
  walk(parse(html) as unknown as P5Any, (node) => {
    if (TITLE_SKIP.has(node.nodeName)) return SKIP;
    if (!TITLE_HOLDERS.has(node.nodeName) && !hasTitleClass(node)) return;
    for (const a of node.attrs ?? []) if (a.name === 'content' || a.name === 'alt') parts.push(a.value);
    parts.push(textOf(node));
  });
  return decodeEntities(parts.join('\n').normalize('NFC').replace(/\s+/g, ' '));
}

function hasTitleClass(node: P5Any): boolean {
  const cls = getAttr(node, 'class');
  return !!cls && cls.split(/\s+/).some((c) => TITLE_CLASSES.has(c));
}

/** The search index's `x` field is the page's prose and `y`/`i`/`s`/`b` are
 *  its pinyin transliteration (which keeps body Latin runs); titles, headings
 *  and directory names are the naming fields. Returns plain text, so a title
 *  with a quote or an entity compares directly against the probe. */
const SEARCH_PROSE_FIELDS = new Set(['x', 'y', 'i', 's', 'b']);
function structuredJson(raw: string): string {
  try {
    const values: string[] = [];
    JSON.parse(raw, (key, value) => {
      if (!SEARCH_PROSE_FIELDS.has(key) && typeof value === 'string') values.push(decodeEntities(value));
      return value;
    });
    return values.join('\n');
  } catch {
    return decodeEntities(raw); // not JSON after all: fall back to the whole text
  }
}

/** The feed's naming fields: item and channel titles, entity-decoded. A
 *  description (the page's first paragraph) may legitimately repeat a word. */
function structuredXml(raw: string): string {
  return decodeEntities([...raw.matchAll(/<title>([\s\S]*?)<\/title>/g)].map((m) => m[1]).join('\n'));
}

/** Every JSON string escape a title can carry; `\uXXXX` plus the punctuation
 *  and control escapes. Without the latter, a probe gate on the raw text would
 *  miss a title that contains a quote or a backslash. */
const JSON_ESCAPE: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
function decodeJsonEscapes(s: string): string {
  return s.replace(/\\(u[0-9a-f]{4}|[^u])/gi, (m, esc: string) =>
    esc.length === 1 ? (JSON_ESCAPE[esc] ?? m) : String.fromCharCode(parseInt(esc.slice(1), 16)),
  );
}

/** True when the node sits inside <pre>/<code>, where syntax is quoted, not live. */
function insideCode(node: P5Any): boolean {
  return insidePre(node) || hasAncestor(node as never, (n) => (n.tagName || n.nodeName) === 'code');
}

/** True only inside fenced/indented blocks (<pre>), not inline `<code>` in prose. */
function insidePre(node: P5Any): boolean {
  return hasAncestor(node as never, (n) => (n.tagName || n.nodeName) === 'pre');
}

/** True inside link-card text: fetched og metadata, where a linked site
 *  quoting "/home/…" or "{% raw %}" in its description is content, not a leak. */
function insideLinkCard(node: P5Any): boolean {
  for (let p = node.parentNode; p; p = p.parentNode) {
    const cls = p.attrs?.find((a) => a.name === 'class')?.value ?? '';
    if (cls.split(/\s+/).includes('link-card')) return true;
  }
  return false;
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const k = f.file + '\0' + f.msg;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
