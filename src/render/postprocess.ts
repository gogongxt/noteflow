// One HTML pass: sanitize → parse5 → rewrite links/images → semantic extras
// (code chrome, callouts, equations, TOC), serialized as a fragment.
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
import { ATTACHMENT_PATH, isOffsiteHref, markExternal } from './links.ts';
import type { AssetRef, PostprocessCtx, PostprocessResult } from './postprocess-types.ts';
import { sourceRelOf, type TocItem } from '../core/types.ts';

/** True when pandoc's title-link reader took `[[x]](url)` — a link whose text
 *  is in brackets — for a title link to `x\`, leaving the destination as text:
 *  the page must be converted without that reader (`titleLinks: false`). */
export function hasBracketLinks(pandocHtml: string): boolean {
  if (!pandocHtml.includes('class="wikilink"')) return false;
  let found = false;
  walk(parseFragment(pandocHtml) as unknown as P5Any, (node) => {
    const siblings = node.parentNode?.childNodes;
    if (found || !siblings || node.nodeName !== 'a' || !classesOf(node).includes('wikilink')) return;
    const next = siblings[siblings.indexOf(node) + 1];
    found = next?.nodeName === '#text' && !!next.value?.startsWith('(');
  });
  return found;
}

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
  const toPage = (href: string): void => {
    const key = href.split('#')[0].split('?')[0].replace(/\/+$/, '');
    if (pageHrefs.has(key)) links.add(key);
  };

  walk(root, (node) => {
    const name = node.nodeName;
    if (name === '#text') {
      if (ctx.titleLinks === false) titleLinkLeftAsText(node, ctx);
      return;
    }
    if (name === 'style' || name === 'iframe' || name === 'object' || name === 'embed') {
      // A <style> block is live CSS the page's CSP must hash. The guard runs on
      // the decoded text for the same reason as the attribute case below.
      if (name === 'style') {
        const css = (node.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (css.trim()) {
          if (cssValueUnsafe(css)) {
            broken(ctx, 'a <style> block contains url()/image()/expression()/@import, which the CSP cannot make safe', node);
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
        broken(ctx, 'a style attribute contains url()/image()/expression()/@import, which the CSP cannot make safe', node);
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
  return { html: serialize(root as never), toc, links: [...links], csp: { styles, scripts } };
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

function broken(ctx: PostprocessCtx, msg: string, node: P5Any): void {
  reportBroken(ctx, msg, node);
}

/** Under `titleLinks: false` a `[[Title]]` left in the prose is an error. */
function titleLinkLeftAsText(node: P5Any, ctx: PostprocessCtx): void {
  const value = node.value ?? '';
  if (!value.includes('[[') || hasAncestor(node, (n) => n.nodeName === 'code' || n.nodeName === 'pre')) return;
  for (let at = value.indexOf('[['); at >= 0; ) {
    const end = value.indexOf(']]', at);
    const shown = end < 0 ? `${value.slice(at, at + 40)}…` : value.slice(at, end + 2);
    const title = value.slice(at + 2, end < 0 ? undefined : end).split('|')[0];
    reportBroken(
      ctx,
      `wikilink ${shown} is not resolved: this note also has [[x]](url), which pandoc cannot tell from a title link followed by a parenthesis. ` +
        'Escape the inner bracket of the bracketed link ([\\[x]](url)) or put a space before the parenthesis.',
      node,
      ctx.lineOf?.(title),
    );
    at = value.indexOf('[[', (end < 0 ? at : end) + 2);
  }
}

/** Resolve an attachment through the context and report a failure like any
 *  other broken reference, instead of throwing an unlabelled error out of the
 *  worker (which would hide every other page's problems). */
function addAsset(ctx: PostprocessCtx, ref: AssetRef, node: P5Any): string | null {
  try {
    return ctx.assets.add(ref);
  } catch (err) {
    broken(ctx, (err as Error).message, node);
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
  // Before the href checks: a wikilink whose href was dropped must still fail.
  if (classesOf(node).includes('wikilink')) return rewriteWikilink(node, ctx, toPage);
  const href = getAttr(node, 'href');
  if (!href || isExternal(href)) {
    // Any absolute URL that leaves the site opens a new tab, as do attachment
    // downloads below — what must stay in-tab is page navigation.
    if (href && isOffsiteHref(href, ctx.siteHost)) markExternal(node);
    // The site's own absolute URL counts as a link too.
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

/** `[[Title]]` / `[[Title|text]]` (pandoc's `wikilink` class): the href is a
 *  note's title, not a path. Public notes only — a private one never resolves,
 *  never makes a title ambiguous, and is never named by a failure. */
function rewriteWikilink(node: P5Any, ctx: PostprocessCtx, toPage: (href: string) => void): void {
  const raw = getAttr(node, 'href');
  const text = textOf(node);
  // As written: the title alone, or with the text after the pipe.
  const shown = raw === undefined ? `[[${text}]]` : text === raw ? `[[${raw}]]` : `[[${raw}|${text}]]`;
  // The source line is searched in the raw Markdown, by the title as written.
  const line = ctx.lineOf?.(raw ?? text);
  const fail = (msg: string): void => reportBroken(ctx, `wikilink ${shown} ${msg}`, node, line);
  if (raw === undefined) {
    return fail('lost its title: a ":" in the first word, a leading "//" or an empty title reads as a URL, which the sanitizer drops');
  }
  if (!text.trim()) return fail('has no link text');
  const found = ctx.pagesByTitle?.get(nfc(raw).trim()) ?? [];
  if (found.length === 1) {
    setAttr(node, 'href', found[0].href);
    const rest = classesOf(node).filter((c) => c !== 'wikilink');
    if (rest.length) setAttr(node, 'class', rest.join(' '));
    else dropAttr(node, 'class');
    toPage(found[0].href);
    return;
  }
  if (!found.length) return fail('matches no public note');
  fail(`is ambiguous between ${found.length} public notes: ${found.map((p) => sourceRelOf(p)).join(', ')}`);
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
  // would never load, so fail the build. poster is an image (img-src allows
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

/** Rewrite a local media reference to its hashed /assets/ URL, fail-closed
 *  like images. A root-absolute hand-written URL is only prefixed (base path),
 *  the audit checks it exists. */
function rewriteAssetAttr(node: P5Any, attr: string, ctx: PostprocessCtx, mediaSrc: boolean): void {
  const value = getAttr(node, attr);
  if (!value) return;
  if (mediaSrc && isOffsiteHref(value, ctx.siteHost)) {
    broken(ctx, `${attr} points off-site, which media-src (default-src 'self') blocks; use a link card: ${value}`, node);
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

/** The share image `cover:` names in a note's front matter: the author's https
 *  URL is used as written, and a path relative to the note is a bitmap image
 *  published like the note's other images. Returns its URL, or null for a note
 *  without a cover and for one the build reports. */
export function resolveCover(value: unknown, ctx: PostprocessCtx): string | null {
  if (value == null) return null;
  const reject = (msg: string): null => {
    ctx.onBroken?.({ relPath: ctx.pageRelPath, msg });
    return null;
  };
  if (typeof value !== 'string') return reject(`cover must be an https URL or a relative path, not ${typeof value}`);
  const cover = value.trim();
  if (!cover) return null;
  const unusable = (): null => reject(`cover must be an https URL or a relative path to a png, jpg, gif, webp or avif image: ${cover}`);
  if (isExternal(cover) || cover.startsWith('/')) {
    try {
      if (new URL(cover).protocol === 'https:') return cover;
    } catch {
      /* not a URL */
    }
    return unusable();
  }
  const pathPart = nfc(decodeURIComponentSafe(cover)).split('#')[0].split('?')[0];
  if (!/\.(png|jpe?g|gif|webp|avif)$/i.test(pathPart)) return unusable();
  const rel = resolveIn(relDirOf(ctx.pageRelPath), pathPart);
  if (rel == null) return reject(`cover escapes the content root: ${cover}`);
  // Unlike an image in the body there is no placeholder to fall back to: a
  // cover that cannot be published is a failure, never a silent omission.
  if (!ctx.isPublicAsset(rel)) return reject(`cover is under private content, so it cannot be published: ${cover}`);
  try {
    const out = ctx.assets.add({ srcRel: rel, origin: cover, attr: 'cover', node: 'frontmatter' });
    return out && ctx.basePath + '/' + encodePath(out);
  } catch (err) {
    return reject((err as Error).message);
  }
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

