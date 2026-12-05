// Sidebar tree, breadcrumbs and their fly-out menus.
import { esc } from '../core/util.ts';
import type { Page, SidebarItem } from '../core/types.ts';
import type { SiteCtx } from './layout.ts';
import { siteUrl } from './helpers.ts';

// Groups ship closed; ui-boot.ts opens the current chain before paint.
function sidebarItemHtml(ctx: SiteCtx, item: SidebarItem, page: Page | null): string {
  const href = item.href ? String(item.href) : null;
  const active = !!page && !!href && href === page.href;
  const children = item.children;
  const label = href
    ? `<a class="tree-link" href="${esc(href)}"${active ? ' aria-current="page"' : ''}>${esc(item.title)}</a>`
    : `<span class="tree-label">${esc(item.title)}</span>`;

  if (!children.length) return `<li class="tree-item">${label}</li>`;

  const ul = '<ul>\n' + children.map((c) => sidebarItemHtml(ctx, c, page)).join('\n') + '\n</ul>';
  const tw =
    `<button type="button" class="tw" data-tree-toggle aria-expanded="false" aria-label="${esc(ctx.t.expandOrCollapse)}">` +
    '<svg class="tw-icon" viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" focusable="false">' +
    '<path d="M6 3.5 10.5 8 6 12.5"/></svg></button>';
  return (
    `<li class="tree-item has-children">\n<details data-key="${esc(item.relPath)}"${href ? ` data-href="${esc(href)}"` : ''}>\n` +
    `<summary>${tw}${label}</summary>\n${ul}\n</details>\n</li>`
  );
}

/** Every group's relPath, which the client uses as its open-state key. */
export function sidebarKeys(items: SidebarItem[]): string[] {
  const out: string[] = [];
  const walk = (list: SidebarItem[]): void => {
    for (const it of list) {
      if (it.children.length) out.push(it.relPath);
      walk(it.children);
    }
  };
  walk(items);
  return out;
}

export function countNotes(items: SidebarItem[]): number {
  let n = 0;
  for (const it of items) {
    if (it.href) n++;
    n += countNotes(it.children);
  }
  return n;
}

export function sidebar(ctx: SiteCtx, { currentPage = null }: { currentPage?: Page | null } = {}): string {
  const items: SidebarItem[] = Array.isArray(ctx.sidebar) ? ctx.sidebar : [];
  const tree = items.length
    ? '<ul class="tree">\n' + items.map((i) => sidebarItemHtml(ctx, i, currentPage)).join('\n') + '\n</ul>'
    : `<p class="tree-empty">${esc(ctx.t.noPublicNotes)}</p>`;
  const keys = esc(JSON.stringify(sidebarKeys(items)));
  return (
    '<aside id="sidebar" class="sidebar" data-tree-groups="' + keys + '">\n' +
    '<div class="sidebar-filter">\n' +
    '<svg class="tf-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M10.8 4.6a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4Z"/><path d="M15.4 15.4 19.4 19.4"/></svg>\n' +
    `<input type="text" id="tree-filter" class="tree-filter" placeholder="${esc(ctx.t.filterNotes)}" autocomplete="off" spellcheck="false" aria-label="${esc(ctx.t.filterNotesAria)}">\n` +
    `<button type="button" class="tf-clear" aria-label="${esc(ctx.t.clearFilter)}" hidden>` +
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg></button>\n' +
    '<span class="tf-count"></span>\n' +
    `<button type="button" class="tf-all" data-tree-all aria-label="${esc(ctx.t.expandAll)}" title="${esc(ctx.t.expandAll)}" aria-expanded="false">` +
    '<svg class="tf-all-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
    '<g class="tf-all-out"><path d="M9.5 9.5 4.5 4.5M8.5 4.5H4.5V8.5M14.5 14.5 19.5 19.5M15.5 19.5H19.5V15.5"/></g>' +
    '<g class="tf-all-in"><path d="M4.5 4.5 9.5 9.5M5.5 9.5H9.5V5.5M19.5 19.5 14.5 14.5M18.5 14.5H14.5V18.5"/></g></svg></button>\n' +
    '</div>\n' +
    `<nav class="sidebar-nav" aria-label="${esc(ctx.t.noteDirectory)}">\n` +
    tree + '\n' +
    '</nav>\n' +
    `<nav class="sidebar-foot" aria-label="${esc(ctx.t.siteNav)}">\n` +
    // Phones hide the brand name and their mark opens the drawer: the home
    // link lives here (shown on phones only).
    `<a class="foot-home" href="${esc(siteUrl(ctx.site, '/'))}">${esc(ctx.t.home)}</a><a href="${esc(siteUrl(ctx.site, '/archives'))}">${esc(ctx.t.archives)}</a><a href="${esc(siteUrl(ctx.site, '/tags'))}">${esc(ctx.t.tags)}</a><a href="${esc(siteUrl(ctx.site, '/feed.xml'))}">${esc(ctx.t.rss)}</a>\n</nav>\n` +
    `<div class="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="${esc(ctx.t.resizeSidebar)}" tabindex="0" data-sidebar-resizer></div>\n` +
    '</aside>'
  );
}

export interface Crumb {
  title: string;
  href?: string | null;
  level?: SidebarItem[];
  current?: boolean;
}

/** Menu panels live in one flat layer beside the breadcrumb, not nested inside
 *  its <ul>s: the client (js/crumb-menu.ts) positions each panel at its trigger
 *  and keeps exactly one open chain. A trigger and its panel share a key. */
function crumbItem(item: SidebarItem, id: number[], currentHref: string | null, crumbHref: string | null, panels: PanelHtml[]): string {
  const key = id.join('.');
  const isCurrent = !!item.href && item.href === currentHref;
  const isCrumb = !isCurrent && !!item.href && item.href === crumbHref;
  const cls = isCurrent ? ' is-current' : isCrumb ? ' is-crumb' : '';
  const mark = isCurrent ? ' aria-current="page"' : '';
  const label = item.href
    ? `<a class="crumb-item-link${cls}" href="${esc(item.href)}"${mark}>${esc(item.title)}</a>`
    : `<span class="crumb-item-link${cls}">${esc(item.title)}</span>`;
  if (!item.children.length) return `<li class="crumb-item">${label}</li>`;
  panels.push({ depth: id.length, html: crumbPanel(item.children, id, currentHref, panels) });
  return `<li class="crumb-item has-sub" data-crumb-key="${key}" aria-haspopup="true" aria-expanded="false">${label}</li>`;
}

interface PanelHtml {
  depth: number;
  html: string;
}

function crumbPanel(items: SidebarItem[], id: number[], currentHref: string | null, panels: PanelHtml[], crumbHref: string | null = null): string {
  const lis = items.map((it, i) => crumbItem(it, [...id, i], currentHref, crumbHref, panels));
  return `<ul class="crumb-panel" data-crumb-panel="${id.join('.')}" hidden>${lis.join('')}</ul>`;
}

export function breadcrumbs(ctx: SiteCtx, items: Crumb[], currentHref: string | null): string {
  const all: Crumb[] = [{ title: ctx.t.home, href: siteUrl(ctx.site, '/'), level: ctx.sidebar }, ...items];
  const panels: PanelHtml[] = [];
  const lis = all.map((c, i) => {
    const hasPanel = !!c.level?.length;
    if (hasPanel) panels.push({ depth: 1, html: crumbPanel(c.level!, [i], currentHref, panels, c.current ? null : (c.href ?? null)) });
    const key = hasPanel ? ` data-crumb-key="${i}" aria-haspopup="true" aria-expanded="false"` : '';
    const label = c.href
      ? `<a class="crumb-label" href="${esc(c.href)}">${esc(c.title)}</a>`
      : `<span class="crumb-label"${hasPanel ? ' tabindex="0"' : ''}>${esc(c.title)}</span>`;
    return `<li class="crumb${c.current ? ' current' : ''}"${c.current ? ' aria-current="page"' : ''}${key}>${label}</li>`;
  });
  // Depth-first collection emits children before parents; sort so a deeper
  // panel always paints above the one that spawned it where they touch.
  const ordered = [...panels].sort((a, b) => a.depth - b.depth).map((p) => p.html);
  return (
    `<nav class="crumbs" aria-label="${esc(ctx.t.breadcrumb)}">\n<ol>\n` + lis.join('\n') + '\n</ol>\n</nav>\n' +
    `<div class="crumb-layer" data-crumb-layer hidden>${ordered.join('')}</div>`
  );
}
