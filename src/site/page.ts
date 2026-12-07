// Note pages and the shared page shell.
import { datePart, esc } from '../core/util.ts';
import { editUrlOf } from '../core/config.ts';
import { CSP_META_TAG } from '../core/csp.ts';
import { fillLayout } from './layout.ts';
import type { SiteCtx, Theme } from './layout.ts';
import { sourceRelOf, type Page } from '../core/types.ts';
import { absImageUrl, absUrl, ancestorsOf, descriptionOf, firstParagraph, fmtDate, siteUrl, titleOf } from './helpers.ts';
import { header, pageClass } from './header.ts';
import type { PageKind } from './header.ts';
import { breadcrumbs, sidebar } from './sidebar.ts';
import type { Crumb } from './sidebar.ts';
import { tocMinimap, tocNav, tocRail } from './toc.ts';
import { giscusComments } from './comments.ts';
import { footer } from './footer.ts';
import { descriptionPlainText, isLongDescription, parseDescription } from '../content/description.ts';
import { tagLink } from './tags.ts';
import { fill, uiStringsScript } from './strings.ts';

function pager(t: SiteCtx['t'], prev: Page | null, next: Page | null): string {
  if (!prev && !next) return '';
  const parts: string[] = [];
  if (prev) parts.push(`<a class="prev" rel="prev" href="${esc(prev.href)}"><span class="pager-dir">← ${esc(t.prev)}</span> <span class="pager-title">${esc(titleOf(prev))}</span></a>`);
  if (next) parts.push(`<a class="next" rel="next" href="${esc(next.href)}"><span class="pager-dir">${esc(t.next)} →</span> <span class="pager-title">${esc(titleOf(next))}</span></a>`);
  return `<nav class="pager" aria-label="${esc(t.pagination)}">\n` + parts.join('\n') + '\n</nav>';
}

export function card(page: Page, heading = 'h2'): string {
  const date = fmtDate(page.date);
  const fallback = page.description
    ? descriptionPlainText(page.description)
    : page.html
      ? firstParagraph(page.html, 90)
      : '';
  const desc = fallback ? `<p class="card-desc">${esc(fallback)}</p>` : '';
  return (
    '<li class="card">\n' +
    `<${heading} class="card-title"><a href="${esc(page.href)}">${esc(titleOf(page))}</a></${heading}>\n` +
    (date ? `<p class="card-meta">${date}</p>\n` : '') +
    desc + '\n' +
    '</li>'
  );
}

function tagListHtml(t: SiteCtx['t'], ctx: SiteCtx, tags: string[]): string {
  if (!tags.length) return '';
  const item = (name: string) => `<li><a class="tag" rel="tag" href="${esc(tagLink(ctx, name))}">${esc(name)}</a></li>`;
  const head = tags.slice(0, 4).map(item).join('\n');
  if (tags.length <= 4) return `<ul class="tag-list">\n${head}\n</ul>`;
  const rest = tags.slice(4).map(item).join('\n');
  return (
    `<ul class="tag-list">\n${head}\n</ul>\n` +
    `<details class="tag-more">\n<summary>${esc(fill(t.moreTags, { n: tags.length - 4 }))}</summary>\n<ul class="tag-list">\n${rest}\n</ul>\n</details>`
  );
}

function childList(t: SiteCtx['t'], children: Page[] | undefined): string {
  const list = (children || []).filter(Boolean);
  if (!list.length) return '';
  return (
    '<section class="children" aria-labelledby="children-heading">\n' +
    `<h2 id="children-heading" class="children-title">${esc(t.subpages)}</h2>\n` +
    '<ul class="child-list">\n' +
    list.map((p) => card(p, 'h3')).join('\n') +
    '\n</ul>\n</section>'
  );
}

const BACKLINKS_SHOWN = 8;

/** The notes linking here, newest first: the first few open, the rest behind
 *  a <details>. */
function backlinksNav(t: SiteCtx['t'], page: Page): string {
  const from = page.backlinks;
  if (!from.length) return '';
  const item = (p: Page): string => `<li><a href="${esc(p.href)}">${esc(titleOf(p))}</a></li>`;
  const head = from.slice(0, BACKLINKS_SHOWN).map(item).join('\n');
  const rest = from.slice(BACKLINKS_SHOWN);
  const more = rest.length
    ? `<details class="backlinks-more">\n<summary>${esc(fill(t.moreBacklinks, { n: rest.length }))}</summary>\n<ul class="backlink-list">\n${rest.map(item).join('\n')}\n</ul>\n</details>\n`
    : '';
  return (
    '<nav class="backlinks" aria-labelledby="backlinks-heading">\n' +
    `<h2 id="backlinks-heading" class="backlinks-title">${esc(t.linkedFrom)}</h2>\n` +
    `<ul class="backlink-list">\n${head}\n</ul>\n` +
    more +
    '</nav>'
  );
}

function postMeta(page: Page, ctx: SiteCtx): string {
  const parts: string[] = [];
  const d = datePart(page.date);
  const u = datePart(page.updated);
  if (d) parts.push(`<span class="meta-date"><time datetime="${esc(d)}">${esc(d)}</time></span>`);
  if (u && u !== d) parts.push(`<span class="meta-updated">${esc(ctx.t.updated)} <time datetime="${esc(u)}">${esc(u)}</time></span>`);
  const meta = parts.length ? `<p class="post-meta">${parts.join('<span class="sep" aria-hidden="true">·</span>')}</p>` : '';
  const tags = Array.isArray(page.tags) ? page.tags.filter(Boolean) : [];
  const tagHtml = tagListHtml(ctx.t, ctx, tags);
  if (!meta && !tagHtml) return '';
  return `<div class="post-header-meta">\n${meta}${tagHtml ? '\n' + tagHtml : ''}\n</div>`;
}

const ICON_PENCIL =
  '<svg class="icon i-pencil" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" ' +
  'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

function articleTitle(ctx: SiteCtx, page: Page): string {
  const edit = editUrlOf(ctx.site, sourceRelOf(page));
  const btn = edit
    ? `<a class="post-edit" href="${esc(edit)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(ctx.t.editPage)}" title="${esc(ctx.t.editPage)}">${ICON_PENCIL}</a>`
    : '';
  return `<h1 class="post-title">${esc(titleOf(page))}${btn}</h1>\n`;
}

const ICON_SUMMARY =
  '<svg class="icon i-spark" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">' +
  '<path d="M12 3.5 13.9 9a3 3 0 0 0 1.8 1.8L21 12l-5.3 1.2a3 3 0 0 0-1.8 1.8L12 20.5l-1.9-5.5a3 3 0 0 0-1.8-1.8L3 12l5.3-1.2a3 3 0 0 0 1.8-1.8z"/></svg>';

// Down-pointing, unlike the TOC rail's chevron.
const ICON_SUMMARY_CHEVRON =
  '<svg class="icon i-chev" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">' +
  '<path d="M6.5 9 12 14.5 17.5 9"/></svg>';

function descriptionBlocks(text: string): string {
  return parseDescription(text)
    .map((b) => {
      if (b.kind === 'p') return `<p>${esc(b.text)}</p>`;
      // Re-validate: the attribute must always be a plain integer.
      const start = b.kind === 'ol' && Number.isInteger(b.start) && b.start !== 1 ? ` start="${b.start}"` : '';
      return `<${b.kind}${start}>\n` + b.items.map((item) => `<li>${esc(item)}</li>`).join('\n') + `\n</${b.kind}>`;
    })
    .join('\n');
}

/** A description that is more than a one-line subtitle renders as a
 *  collapsible abstract above the body; native <details> keeps it
 *  keyboard-accessible. A single sentence stays in the card/meta only. */
function descriptionCard(t: SiteCtx['t'], page: Page): string {
  if (!page.description || !isLongDescription(page.description)) return '';
  const body = descriptionBlocks(page.description);
  if (!body) return '';
  return (
    '<details class="description-card" open>\n' +
    '<summary>\n' +
    ICON_SUMMARY + '\n' +
    `<span class="description-card-label">${esc(t.description)}</span>\n` +
    ICON_SUMMARY_CHEVRON + '\n' +
    '</summary>\n' +
    '<div class="description-card-body">\n' + body + '\n</div>\n' +
    '</details>\n'
  );
}

function crumbsFor(ctx: SiteCtx, page: Page): string {
  const chain = ancestorsOf(ctx, page);
  const items: Crumb[] = chain.map((a, i) => ({
    title: a.title,
    href: a.href,
    level: i === 0 ? ctx.sidebar : chain[i - 1].children,
  }));
  const level = chain.length ? chain[chain.length - 1].children : ctx.sidebar;
  items.push({ title: titleOf(page), current: true, level });
  return breadcrumbs(ctx, items);
}

export function notePage(ctx: SiteCtx, theme: Theme, page: Page): string {
  const pn = ctx.prevNext.get(String(page.href)) ?? { prev: null, next: null };
  const toc = tocNav(ctx.t, page.toc);
  const kind: PageKind = 'post';
  const comments = giscusComments(ctx, page);
  const rail = tocRail(ctx.t, toc, tocMinimap(page.toc), !!comments);
  const main =
    `<article class="${pageClass(kind)}">\n` +
    '<div class="post-layout">\n' +
    '<div class="post-col">\n' +
    `<header class="post-header">\n${articleTitle(ctx, page)}${postMeta(page, ctx)}\n</header>\n` +
    descriptionCard(ctx.t, page) +
    `<div class="post-body">\n${page.html}\n</div>\n` +
    childList(ctx.t, page.childPages) + '\n' +
    backlinksNav(ctx.t, page) + '\n' +
    pager(ctx.t, pn.prev, pn.next) + '\n' +
    comments +
    '</div>\n' +
    rail +
    '</div>\n' +
    '</article>';
  return pageShell(ctx, theme, {
    page,
    kind,
    main,
    pageTitle: titleOf(page),
    description: descriptionOf(page),
    canonical: absUrl(ctx.site, page.href),
    breadcrumbs: crumbsFor(ctx, page),
    hasToc: !!toc,
    diagrams: page.diagrams,
  });
}

function inlineScript(src: string): string {
  return src ? `<script>${src}</script>` : '';
}

interface ShellOpts {
  page: Page | null;
  kind: PageKind;
  main: string;
  /** Plain text. The <title> adds the site name — the home page is the site
   *  itself — and a share card shows this name alone. */
  pageTitle: string;
  /** Plain text; the description tag and the share cards both carry it. */
  description: string;
  canonical: string;
  breadcrumbs: string;
  robots?: string;
  hasToc?: boolean;
  /** The page carries a rendered diagram and so links the diagram stylesheet;
   *  on every other page that sheet would only block first paint. */
  diagrams?: boolean;
}

/** Link-preview tags: Open Graph, plus the Twitter names that older clients
 *  read instead of it. With an image the preview is a large card. */
function socialMeta(ctx: SiteCtx, o: ShellOpts): string {
  const image = o.page?.cover ? absImageUrl(ctx.site, o.page.cover) : null;
  const tags: [string, string][] = [
    ['property="og:type"', o.page ? 'article' : 'website'],
    ['property="og:site_name"', ctx.site.siteName],
    ['property="og:title"', o.pageTitle],
    ['property="og:description"', o.description],
    ['property="og:url"', o.canonical],
    ['name="twitter:card"', image ? 'summary_large_image' : 'summary'],
    ['name="twitter:title"', o.pageTitle],
    ['name="twitter:description"', o.description],
  ];
  if (image) tags.push(['property="og:image"', image], ['property="og:image:alt"', o.pageTitle], ['name="twitter:image"', image]);
  return tags.map(([attr, content]) => `<meta ${attr} content="${esc(content)}">\n`).join('');
}

export function pageShell(ctx: SiteCtx, theme: Theme, opts: ShellOpts): string {
  const hasSidebar = ctx.sidebar.length > 0;
  const breadcrumbs = opts.breadcrumbs || '';
  const a = ctx.assets;
  const heading = esc(opts.pageTitle);
  return fillLayout(theme.layout, {
    lang: esc(ctx.site.lang || 'en'),
    title: opts.kind === 'home' ? heading : `${heading} · ${esc(ctx.site.siteName)}`,
    description: esc(opts.description),
    robots: opts.robots ?? 'index, follow, max-image-preview:large',
    theme_init_inline: inlineScript(ctx.themeInitSrc),
    ui_boot_inline: inlineScript(ctx.uiBootSrc),
    ui_strings: uiStringsScript(ctx.site.lang || 'en'),
    t_skip: esc(ctx.t.skip),
    canonical: esc(opts.canonical),
    social_meta: socialMeta(ctx, opts),
    site_name: esc(ctx.site.siteName),
    csp_meta: ctx.site.cspMeta ? CSP_META_TAG : '',
    feed_url: esc(siteUrl(ctx.site, '/feed.xml')),
    fonts_css: a.fonts ? `<link rel="stylesheet" href="${esc(a.fonts)}">\n` : '',
    diagrams_css: opts.diagrams && a.diagrams ? `<link rel="stylesheet" href="${esc(a.diagrams)}">\n` : '',
    style_css: esc(a.style),
    favicon: esc(a.favicon),
    touch_icon: esc(a.touchIcon),
    app_js: esc(a.app),
    page_kind: opts.kind,
    shell_class: hasSidebar ? '' : ' no-sidebar',
    header: header(ctx, { kind: opts.kind, hasSidebar, hasToc: opts.hasToc, breadcrumbs }),
    sidebar: sidebar(ctx, { currentPage: opts.page }),
    main: opts.main,
    footer: footer(ctx),
  });
}
