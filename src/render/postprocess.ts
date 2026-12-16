// One HTML pass: sanitize → parse5 → expand [[abbrlink]] wikilinks → rewrite
// links/images → semantic extras (code chrome, callouts, equations, TOC),
// serialized as a fragment.
//
// A reference this pass cannot resolve does not abort the build. It is
// reported (the log names it) and the page carries a visible marker where the
// reference stood, so the author sees it on the deployed page too. Only a
// security boundary (a style that fetches, private content) is fatal.
import { parseFragment, serialize } from 'parse5';
import { decodeURIComponentSafe, encodePath, nfc } from '../core/util.ts';
import { append, classesOf, dropAttr, element, getAttr, hasAncestor, setAttr, replaceWithText, SKIP, text, textOf, walk, type P5Any } from '../core/dom.ts';
import { expandEmbed, parseEmbed } from './embeds.ts';
import { reportBroken } from './broken.ts';
import { HANDLER_ATTR, INERT_SCRIPT_TYPE, sanitize } from './sanitize.ts';
import { cssValueUnsafe } from './css-safety.ts';
import { normalizeCodeBlock } from './code-blocks.ts';
import { normalizeTableStyle, TABLE_TAGS } from './table-styles.ts';
import { strings } from '../site/strings.ts';
import { normalizeCallout } from './callouts.ts';
import { assertNoRawRefs, numberEquations, rewriteMathRefs } from './math.ts';
import { allowsMedia, MEDIA_ORIGINS } from '../core/config.ts';
import { ATTACHMENT_PATH, isOffsiteHref, markExternal } from './links.ts';
import type { AssetRef, PostprocessCtx, PostprocessResult } from './postprocess-types.ts';
import type { TocItem } from '../core/types.ts';

// `[[slug]]`, `[[slug|alias]]`, `[[slug#anchor]]`. The slug is an abbrlink,
// not a title: a title is a moving name, the abbrlink is the URL itself.
const WIKILINK = /\[\[([^\[\]\n]*?)\]\]/g;
const ABBRLINK_OK = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function postprocess(fragment: string, ctx: PostprocessCtx): PostprocessResult {
  const t = ctx.strings ?? strings('en');
  const cleaned = sanitize(fragment);
  const root = parseFragment(cleaned) as unknown as P5Any;
  const toc: TocItem[] = [];
  const styles: string[] = [];
  const scripts: string[] = [];
  // The link graph: a link counts when its href, minus fragment and query, is
  // a public page's — however the author wrote it.
  const pageHrefs = new Set(ctx.urlMap.values());
  const links = new Set<string>();
  const brokenRefs: string[] = [];
  reportTo(ctx, brokenRefs);
  const toPage = (href: string): void => {
    const key = href.split('#')[0].split('?')[0].replace(/\/+$/, '');
    if (pageHrefs.has(key)) links.add(key);
  };

  walk(root, (node) => {
    const name = node.nodeName;
    if (name === '#text') {
      expandWikilinks(node, ctx, toPage);
      return;
    }
    if (name === 'style' || name === 'iframe' || name === 'object' || name === 'embed') {
      // A <style> block is live CSS the page's CSP must hash. The guard runs on
      // the decoded text for the same reason as the attribute case below.
      if (name === 'style') {
        const css = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (css.trim()) {
          if (cssValueUnsafe(css)) {
            // A style that fetches or executes is a security boundary, not a
            // broken reference: the page is never published in that shape.
            broken(ctx, 'a <style> block contains url()/image()/expression()/@import, which the CSP cannot make safe', node, true);
          } else {
            styles.push(css);
          }
        }
      }
      return SKIP;
    }
    if (name === 'script') {
      rewriteWidgetScript(node, ctx, scripts);
      return SKIP; // raw text children must not be visited
    }
    // Pandoc's structural table styling becomes classes before the style scan:
    // the generated rules ship in the theme sheet, so these bytes never enter
    // the CSP hash list. A note's own style value does not match and stays.
    if (TABLE_TAGS.test(name)) normalizeTableStyle(node);
    const style = getAttr(node, 'style');
    if (style !== undefined) {
      // Escape sequences are decoded before the check: `u\72l(…)` is url().
      if (cssValueUnsafe(style)) {
        broken(ctx, 'a style attribute contains url()/image()/expression()/@import, which the CSP cannot make safe', node, true);
        dropAttr(node, 'style');
      } else {
        // The CSP hashes the attribute value the parser decoded, so the scan
        // must see the decoded form too; the emitted bytes stay as written.
        styles.push(style);
      }
    }
    // Event handlers are executable script the CSP hashes, via 'unsafe-hashes'.
    for (const a of node.attrs ?? []) {
      if (HANDLER_ATTR.test(a.name) && a.value) scripts.push(a.value);
    }
    if (name === 'a') rewriteLink(node, ctx, toPage);
    else if (name === 'p') expandSoleEmbed(node, ctx);
    else if (name === 'img') rewriteImage(node, ctx);
    else if (name === 'video') rewriteVideo(node, ctx);
    else if (name === 'audio') rewriteAssetAttr(node, 'src', ctx, true);
    else if (name === 'source') rewriteAssetAttr(node, 'src', ctx, true);
    else if (name === 'track') rewriteAssetAttr(node, 'src', ctx, true);
    else if (name === 'link') rewriteStylesheetLink(node, ctx);
    else if (name === 'div') normalizeCallout(node);
    else if (name === 'input') floorTaskListCheckbox(node);
    else if (name === 'pre') {
      normalizeCodeBlock(node, t);
      return SKIP;
    }
    return undefined;
  });

  wrapLoneImages(root);
  const labels = numberEquations(root, ctx);
  rewriteMathRefs(root, labels, ctx);
  assertNoRawRefs(root, ctx);
  collectHeadings(root, toc);
  return { html: serialize(root as never), toc, links: [...links], csp: { styles, scripts }, brokenRefs };
}

/** `[[abbrlink]]` / `[[abbrlink|text]]` / `[[abbrlink#anchor]]` in prose. The
 *  alias is plain text. Code samples keep the syntax: a `<code>`/`<pre>`
 *  ancestor, or a link's own text, is never expanded. */
function expandWikilinks(node: P5Any, ctx: PostprocessCtx, toPage: (href: string) => void): void {
  const value = node.value ?? '';
  if (!value.includes('[[')) return;
  if (hasAncestor(node, (n) => n.nodeName === 'code' || n.nodeName === 'pre' || n.nodeName === 'a')) return;
  const parent = node.parentNode;
  if (!parent?.childNodes) return;
  let last = 0;
  const pieces: P5Any[] = [];
  for (const m of value.matchAll(WIKILINK)) {
    const at = m.index ?? 0;
    const [whole, inner] = m;
    const bar = inner.indexOf('|');
    const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    const alias = bar < 0 ? '' : inner.slice(bar + 1).trim();
    if (at > last) pieces.push(textEl(value.slice(last, at)));
    last = at + whole.length;
    const replaced = resolveWikilink(target, alias, whole, ctx, toPage, node);
    if (replaced) pieces.push(replaced);
    else pieces.push(textEl(whole));
  }
  if (last === 0) {
    // A pair whose inner text spans a line is prose, not a reference; one left
    // open ships literal, so name it when it looks like a reference opener.
    if (unclosedOpener(value)) reportBroken(ctx, `unclosed [[ in "${value.trim().slice(0, 60)}" (a missing ]])`, node);
    return;
  }
  if (last < value.length) pieces.push(textEl(value.slice(last)));
  for (const p of pieces) p.parentNode = parent;
  parent.childNodes.splice(parent.childNodes.indexOf(node), 1, ...pieces);
}

/** A `[[` with no `]]` after it, whose first word could have been a slug. */
function unclosedOpener(value: string): boolean {
  const at = value.lastIndexOf('[[');
  if (at < 0 || value.indexOf(']]', at) >= 0) return false;
  return ABBRLINK_OK.test(value.slice(at + 2).trim().split(/[\s\]|#]/)[0] ?? '');
}

function textEl(value: string): P5Any {
  return { nodeName: '#text', value, parentNode: null };
}

/** The link a `[[…]]` becomes, or a marker when it does not resolve. Returns
 *  null when the brackets never named a target at all (left as the text it
 *  was): `[[` and `]]` around prose is a typo, not a reference. */
function resolveWikilink(
  target: string,
  alias: string,
  whole: string,
  ctx: PostprocessCtx,
  toPage: (href: string) => void,
  node: P5Any,
): P5Any | null {
  const hash = target.indexOf('#');
  const slug = (hash < 0 ? target : target.slice(0, hash)).trim();
  const anchor = hash < 0 ? '' : target.slice(hash + 1).trim();
  if (!slug) return null; // `[[|text]]` is prose with brackets, not a reference
  const line = ctx.lineOf?.(slug);
  const fail = (msg: string): P5Any => {
    reportBroken(ctx, msg, node, line);
    return markerNode(msg);
  };
  if (!ABBRLINK_OK.test(slug)) return fail(`wikilink ${whole} does not name an abbrlink (letters, digits, '-' or '_')`);
  const page = ctx.pagesByAbbrlink?.(slug);
  if (!page) return fail(`wikilink ${whole} matches no public note (abbrlink ${slug})`);
  const show = alias || slug;
  const a = element('a');
  setAttr(a, 'href', anchor ? `${page.href}#${encodeURIComponent(decodeURIComponentSafe(anchor))}` : page.href);
  a.childNodes = [textEl(show)];
  for (const c of a.childNodes) c.parentNode = a;
  toPage(page.href);
  return a;
}

function markerNode(msg: string): P5Any {
  const marker = element('span', 'nf-broken');
  setAttr(marker, 'title', msg);
  marker.childNodes = [textEl(`⚠ ${firstLine(msg)}`)];
  marker.childNodes[0].parentNode = marker;
  return marker;
}

/** A done/undone checkbox inside pandoc's task list is a display of state, not
 *  a control: make it read-only. An authored checkbox anywhere else stays live. */
function floorTaskListCheckbox(node: P5Any): void {
  if (getAttr(node, 'type') !== 'checkbox') return;
  if (!hasAncestor(node, (n) => classesOf(n).includes('task-list'))) return;
  setAttr(node, 'disabled', '');
}

/** A paragraph holding only one `a.embed` becomes the provider's iframe. The
 *  link must stand alone so surrounding prose stays prose. */
function expandSoleEmbed(node: P5Any, ctx: PostprocessCtx): void {
  const meaningful = (node.childNodes ?? []).filter((n) => !(n.nodeName === '#text' && !(n.value ?? '').trim()));
  if (meaningful.length !== 1 || meaningful[0].nodeName !== 'a') return;
  const link = meaningful[0];
  if (!classesOf(link).includes('embed')) return;
  const href = getAttr(link, 'href') ?? '';
  const embed = parseEmbed(href);
  if (!embed) {
    // A `.embed` link that is not a provider URL is a mistake worth naming; an
    // in-site link keeps its normal rewrite (rewriteLink runs first on `a`).
    if (isOffsiteHref(href, ctx.siteHost)) broken(ctx, `a.embed is not a supported YouTube/Bilibili video: ${href}`, link);
    return;
  }
  const wrap = expandEmbed(link, embed);
  const parent = node.parentNode;
  if (!parent?.childNodes) return;
  wrap.parentNode = parent;
  parent.childNodes[parent.childNodes.indexOf(node)] = wrap;
}

/** Every failure message also reaches `brokenRefs`, so the rendered page can
 *  repeat the list an author would otherwise have to fetch from the log. */
function reportTo(ctx: PostprocessCtx, sink: string[]): void {
  const prev = ctx.onBroken;
  ctx.onBroken = (b) => {
    if (!b.fatal) sink.push(b.msg);
    prev?.(b);
  };
}

/** Report a failed reference and mark the page where it stood. The message is
 *  the log line; the inline marker points the author at the spot when they look
 *  at the deployed page. `fatal` is for a crossed security boundary: the build
 *  aborts on it, so the marker there is never published. */
function broken(ctx: PostprocessCtx, msg: string, node: P5Any, fatal = false, line?: number): void {
  reportBroken(ctx, msg, node, line, fatal);
  if (fatal) return;
  const marker = markerNode(msg);
  const parent = node.parentNode;
  if (!parent?.childNodes) return;
  const at = parent.childNodes.indexOf(node);
  // A void element (an image) cannot hold a child: the marker follows it.
  const VOID = new Set(['img', 'input', 'source', 'track', 'br', 'hr']);
  if (VOID.has(node.nodeName) || node.nodeName === 'video' || node.nodeName === 'audio') parent.childNodes.splice(at + 1, 0, marker);
  else if (at >= 0) parent.childNodes[at] = marker;
  marker.parentNode = parent;
}

function firstLine(msg: string): string {
  const line = msg.split('\n')[0].trim();
  return line.length > 120 ? line.slice(0, 119) + '…' : line;
}

/** Resolve an attachment through the context and report a failure like any
 *  other broken reference, instead of throwing an unlabelled error out of the
 *  worker (which would hide every other page's problems). */
function addAsset(ctx: PostprocessCtx, ref: AssetRef, node: P5Any): string | null {
  try {
    return ctx.assets.add(ref);
  } catch (err) {
    // An attachment under private content stays a hard boundary: publishing it
    // would leak private bytes.
    broken(ctx, (err as Error).message, node, /private/i.test((err as Error).message));
    return null;
  }
}

function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#');
}

function relDirOf(fileRelPath: string): string {
  const idx = fileRelPath.lastIndexOf('/');
  return idx < 0 ? '' : fileRelPath.slice(0, idx);
}

function resolveIn(relDir: string, ref: string): string | null {
  const parts = (relDir ? relDir.split('/') : []).concat(ref.split('/'));
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(p);
  }
  return out.join('/');
}

function rewriteLink(node: P5Any, ctx: PostprocessCtx, toPage: (href: string) => void): void {
  const href = getAttr(node, 'href');
  if (!href || isExternal(href)) {
    // Any absolute URL that leaves the site opens a new tab, as do attachment
    // downloads below — what must stay in-tab is page navigation.
    if (href && isOffsiteHref(href, ctx.siteHost)) markExternal(node);
    // The site's own absolute URL (the only absolute link not marked offsite)
    // counts as a link too.
    else if (href && /^https?:\/\//i.test(href)) toPage(ownHostPath(href));
    return;
  }

  const decoded = nfc(decodeURIComponentSafe(href));
  const [pathPart, hash = ''] = decoded.split('#');
  const relDir = relDirOf(ctx.pageRelPath);

  if (/\.(md|markdown)$/i.test(pathPart)) {
    // `x/index.md` (any case: the scanner accepts `Index.md` too) names node `x`;
    // a leaf link `x.md` names node `x`.
    const asPage = pathPart.replace(/(^|\/)index\.md$/i, '');
    const targetRel = resolveIn(relDir, asPage.replace(/\.(md|markdown)$/i, ''));
    if (targetRel == null) {
      broken(ctx, `link escapes the content root: ${pathPart}`, node);
      return;
    }
    if (ctx.isPrivatePage(targetRel)) {
      replaceWithText(node, '(page not public)');
      return;
    }
    const href2 = ctx.urlMap.get(targetRel);
    if (!href2) {
      broken(ctx, `link target does not exist: ${pathPart}`, node);
      return;
    }
    setAttr(node, 'href', withHash(href2, hash));
    toPage(href2);
    return;
  }

  if (pathPart === '') return; // pure anchor
  if (pathPart.startsWith('/')) {
    if (pathPart.startsWith('/posts/')) ctx.onWarn?.(`hand-written /posts/ link (not validated): ${ctx.pageRelPath} → ${pathPart}`);
    // A hand-written root-absolute attachment link is not validated (it may be
    // raw HTML), but it is a download like any other and follows the policy.
    if (ATTACHMENT_PATH.test(pathPart)) markExternal(node);
    // Root-absolute means site-root-relative: carry the base path. The raw
    // href keeps its original encoding, query and hash.
    if (ctx.basePath) {
      const i = href.indexOf('#');
      setAttr(node, 'href', ctx.basePath + href.split('#')[0] + (i >= 0 ? href.slice(i) : ''));
    }
    toPage(ctx.basePath + pathPart);
    return;
  }

  const dirRel = resolveIn(relDir, pathPart.replace(/\/+$/, ''));
  if (dirRel != null) {
    const idx = ctx.dirIndexHref?.(dirRel);
    if (idx) {
      setAttr(node, 'href', withHash(idx, hash));
      toPage(idx);
      return;
    }
    // A private directory has no public index page; never ship a dead link.
    if (ctx.inPrivateSubtree?.(dirRel)) {
      replaceWithText(node, '(directory not public)');
      return;
    }
  }

  // Attachment links: bare relative references work like ./-prefixed ones.
  if (/\.[a-z0-9]{1,8}$/i.test(pathPart) && !pathPart.endsWith('/')) {
    const assetRel = resolveIn(relDir, pathPart);
    if (assetRel == null) {
      broken(ctx, `attachment escapes the content root: ${pathPart}`, node);
      return;
    }
    if (!ctx.isPublicAsset(assetRel)) {
      replaceWithText(node, '(attachment not public)');
      return;
    }
    const out = addAsset(ctx, { srcRel: assetRel, origin: pathPart, attr: 'href', node: 'a' }, node);
    if (out) setAttr(node, 'href', withHash(ctx.basePath + '/' + encodePath(out), hash));
    markExternal(node); // a download, not page navigation: never replaces the reading page
    return;
  }

  // No recognizable shape: report it rather than ship a href that 404s.
  if (dirRel == null) {
    broken(ctx, `link escapes the content root: ${pathPart}`, node);
  } else {
    broken(ctx, `link target does not exist: ${pathPart}`, node);
  }
}

/** The path of an absolute URL; '' when the URL does not parse. */
function ownHostPath(href: string): string {
  try {
    return new URL(href).pathname;
  } catch {
    return '';
  }
}

function withHash(href: string, hash: string): string {
  if (!hash) return href;
  return href + '#' + encodeURIComponent(decodeURIComponentSafe(hash));
}

function rewriteVideo(node: P5Any, ctx: PostprocessCtx): void {
  // src is media-src (falling back to default-src 'self'): an off-site file
  // would never load, so it is reported. poster is an image (img-src allows
  // https:), so an external cover is fine.
  rewriteAssetAttr(node, 'src', ctx, true);
  rewriteAssetAttr(node, 'poster', ctx, false);
  if (!getAttr(node, 'preload')) setAttr(node, 'preload', 'metadata');
}

/** A widget script (relative src → hashed /assets/ URL) or a channel-2 inline
 *  script (no src; its body is the code, collected for the CSP hash). */
function rewriteWidgetScript(node: P5Any, ctx: PostprocessCtx, scripts: string[]): void {
  if (getAttr(node, 'src') === undefined) {
    // Channel 2: keep the body verbatim — the bytes the browser will run. A
    // JSON-LD/importmap block is inert data, not script, and is not hashed.
    const type = (getAttr(node, 'type') || '').trim();
    const body = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
    if (body.trim() && !INERT_SCRIPT_TYPE.test(type)) scripts.push(body);
    return; // keep childNodes as-is
  }
  node.childNodes = []; // a src script's body is dead weight; never ship it
  rewriteWidgetRef(node, 'src', ctx);
}

function rewriteStylesheetLink(node: P5Any, ctx: PostprocessCtx): void {
  rewriteWidgetRef(node, 'href', ctx);
}

function rewriteWidgetRef(node: P5Any, attr: string, ctx: PostprocessCtx): void {
  const value = getAttr(node, attr)!; // sanitize guarantees both form and value
  const pathPart = nfc(decodeURIComponentSafe(value)).split('#')[0].split('?')[0];
  const rel = resolveIn(relDirOf(ctx.pageRelPath), pathPart);
  if (rel == null) {
    broken(ctx, `widget ${attr} escapes the content root: ${pathPart}`, node);
    return;
  }
  if (!ctx.isPublicAsset(rel)) {
    replaceWithText(node, '');
    return;
  }
  const out = addAsset(ctx, { srcRel: rel, origin: pathPart, attr, node: node.nodeName }, node);
  if (out) setAttr(node, attr, ctx.basePath + '/' + encodePath(out));
}

/** Rewrite a local media reference to its hashed /assets/ URL. A root-absolute
 *  hand-written URL is only prefixed (base path), the audit checks it exists. */
function rewriteAssetAttr(node: P5Any, attr: string, ctx: PostprocessCtx, mediaSrc: boolean): void {
  const value = getAttr(node, attr);
  if (!value) return;
  if (mediaSrc && isOffsiteHref(value, ctx.siteHost)) {
    if (allowsMedia(value)) return;
    // A blocked URL must neither abort playback later nor ship in the output.
    dropAttr(node, attr);
    broken(ctx, `${attr} points off-site, which media-src (${MEDIA_ORIGINS.join(' ')}) blocks; use a link card: ${value}`, node, true);
    return;
  }
  if (isExternal(value)) return;
  const pathPart = nfc(decodeURIComponentSafe(value)).split('#')[0].split('?')[0];
  if (pathPart.startsWith('/')) {
    if (ctx.basePath) {
      const i = value.indexOf('#');
      setAttr(node, attr, ctx.basePath + value.split('#')[0] + (i >= 0 ? value.slice(i) : ''));
    }
    return;
  }
  const rel = resolveIn(relDirOf(ctx.pageRelPath), pathPart);
  if (rel == null) {
    broken(ctx, `${attr} escapes the content root: ${pathPart}`, node);
    return;
  }
  if (!ctx.isPublicAsset(rel)) {
    replaceWithText(node, '(media not public)');
    return;
  }
  const out = addAsset(ctx, { srcRel: rel, origin: pathPart, attr, node: node.nodeName }, node);
  if (out) setAttr(node, attr, ctx.basePath + '/' + encodePath(out));
}

function rewriteImage(node: P5Any, ctx: PostprocessCtx): void {
  const src = getAttr(node, 'src');
  if (!src) return;
  enhanceImage(node);
  if (/^data:image\//i.test(src)) return; // already whitelist-limited to bitmap types
  if (isExternal(src)) {
    // An off-site image cannot be measured from disk; the build's probe may
    // know it (image-size.ts, called after this pass).
    if (ctx.imageSize) setSize(node, ctx.imageSize({ url: src }));
    return;
  }
  const pathPart = nfc(decodeURIComponentSafe(src)).split('#')[0].split('?')[0];
  // Root-absolute means the site root: resolving it against relDir would
  // silently publish a different file.
  if (pathPart.startsWith('/')) {
    if (ctx.basePath) {
      const i = src.indexOf('#');
      setAttr(node, 'src', ctx.basePath + src.split('#')[0] + (i >= 0 ? src.slice(i) : ''));
    }
    return;
  }
  const rel = resolveIn(relDirOf(ctx.pageRelPath), pathPart);
  if (rel == null) {
    broken(ctx, `image escapes the content root: ${pathPart}`, node);
    return;
  }
  if (!ctx.isPublicAsset(rel)) {
    replaceWithText(node, '(image not public)');
    return;
  }
  const out = addAsset(ctx, { srcRel: rel, origin: src, attr: 'src', node: 'img' }, node);
  if (!out) return;
  setAttr(node, 'src', ctx.basePath + '/' + encodePath(out));
  if (ctx.imageSize) setSize(node, ctx.imageSize({ local: rel }));
}

/** Give a lazy image its box; the CSS keeps it fluid at width:100%, height:auto. */
function setSize(node: P5Any, s: { width: number; height: number } | null): void {
  if (!s || getAttr(node, 'width') || getAttr(node, 'height')) return;
  setAttr(node, 'width', String(s.width));
  setAttr(node, 'height', String(s.height));
}

function enhanceImage(node: P5Any): void {
  setAttr(node, 'loading', 'lazy');
  setAttr(node, 'decoding', 'async');
  const w = Number.parseInt(getAttr(node, 'width') || '', 10);
  if (Number.isFinite(w) && w > 0 && w <= 64) setAttr(node, 'data-inline', '');
}

// implicit_figures is off, so lone images become figures here.
function wrapLoneImages(root: P5Any): void {
  walk(root, (node) => {
    if (node.nodeName !== 'p' || !node.childNodes) return undefined;
    const meaningful = node.childNodes.filter(
      (n) => !(n.nodeName === '#text' && !(n.value ?? '').trim()),
    );
    if (meaningful.length !== 1 || meaningful[0].nodeName !== 'img') return undefined;
    const img = meaningful[0];
    if (getAttr(img, 'data-inline') !== undefined) return SKIP;
    const caption = (getAttr(img, 'alt') ?? '').trim();
    const parent = node.parentNode;
    if (!parent?.childNodes) return SKIP;
    const figure = element('figure');
    append(figure, img);
    if (caption) {
      const cap = element('figcaption');
      text(cap, caption);
      append(figure, cap);
    }
    figure.parentNode = parent;
    parent.childNodes[parent.childNodes.indexOf(node)] = figure;
    return SKIP;
  });
}

function collectHeadings(root: P5Any, toc: TocItem[]): void {
  walk(root, (node) => {
    if (!/^h[1-6]$/.test(node.nodeName)) return undefined;
    const level = Number(node.nodeName[1]);
    if (level > 3) return undefined;
    let id = getAttr(node, 'id');
    let cur: P5Any | null | undefined = node.parentNode;
    while (!id && cur) {
      if (cur.nodeName === 'section') id = getAttr(cur, 'id');
      cur = cur.parentNode;
    }
    if (!id) return undefined;
    const text = textOf(node);
    if (text) toc.push({ level: level as 1 | 2 | 3, id, text });
    return undefined;
  });
}
