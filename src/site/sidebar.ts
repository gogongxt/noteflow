import { esc } from '../core/util.ts';
import type { Page, SidebarItem } from '../core/types.ts';
import type { SiteCtx } from './layout.ts';
import { siteUrl } from './helpers.ts';

// Groups ship closed; ui-boot.ts opens the current chain before paint.
const LOCK_ICON =
  '<svg class="tree-lock" viewBox="0 0 24 24" width="11" height="11" aria-hidden="true" focusable="false" fill="none" ' +
  'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg>';

function sidebarItemHtml(ctx: SiteCtx, item: SidebarItem, page: Page | null): string {
  const href = item.href ? String(item.href) : null;
  const active = !!page && !!href && href === page.href;
  const children = item.children;
  const lock = item.private ? LOCK_ICON : '';
  const historyId = item.historyId ? ` data-history-id="${esc(item.historyId)}"` : '';
  const label = href
    ? `<a class="tree-link${item.private ? ' is-private' : ''}" href="${esc(href)}"${historyId}${active ? ' aria-current="page"' : ''}>${lock}${esc(item.title)}</a>`
    : `<span class="tree-label${item.private ? ' is-private' : ''}">${lock}${esc(item.title)}</span>`;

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

function readingHistory({ t, site }: SiteCtx): string {
  const title = esc(t.recentlyRead);
  const clear = esc(t.clearReadingHistory);
  const resize = esc(t.resizeReadingHistory);
  return `<nav class="reading-history" data-base="${esc(siteUrl(site, '/'))}" aria-label="${title}" hidden>
<div class="rh-resizer" role="separator" aria-orientation="horizontal" aria-controls="reading-list" aria-label="${resize}" tabindex="0"></div>
<div class="rh-head">
<button class="rh-toggle" type="button" aria-expanded="true" aria-controls="reading-list">
<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M3 4v5h5M3.5 9a9 9 0 1 1 0 6M12 7.5V12l3 2"/></svg>
${title}<span class="rh-count" aria-hidden="true"></span>
<svg class="rh-arrow" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
</button>
<button class="rh-clear" type="button" aria-label="${clear}" title="${clear}" hidden>
<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>
</button>
</div>
<div id="reading-list"><ol></ol><p>${esc(t.noReadingHistory)}</p></div>
</nav>\n`;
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
    readingHistory(ctx) +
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
  /** The sidebar level this crumb's menu lists. */
  level?: SidebarItem[];
  current?: boolean;
}

/** The index path of the node whose children are `level` ('' for the top
 *  level); null when `items` has no such level. */
function levelPath(items: SidebarItem[], level: SidebarItem[], prefix = ''): string | null {
  if (items === level) return prefix;
  for (let i = 0; i < items.length; i++) {
    const hit = levelPath(items[i].children, level, prefix ? `${prefix}.${i}` : String(i));
    if (hit !== null) return hit;
  }
  return null;
}

/** The breadcrumb row alone. A crumb with a level behind it is a menu trigger
 *  keyed `<crumb>.<level path>`; the client (js/crumb-menu.ts) builds the menu
 *  from that part of the sidebar tree when it first opens. */
export function breadcrumbs(ctx: SiteCtx, items: Crumb[]): string {
  const all: Crumb[] = [{ title: ctx.t.home, href: siteUrl(ctx.site, '/'), level: ctx.sidebar }, ...items];
  const lis = all.map((c, i) => {
    const path = c.level?.length ? levelPath(ctx.sidebar, c.level) : null;
    if (c.level?.length && path === null) throw new Error('breadcrumbs(): a crumb level is not a level of the sidebar');
    const hasMenu = path !== null;
    const key = hasMenu ? ` data-crumb-key="${i}${path ? `.${path}` : ''}" aria-haspopup="true" aria-expanded="false"` : '';
    const label = c.href
      ? `<a class="crumb-label" href="${esc(c.href)}">${esc(c.title)}</a>`
      : `<span class="crumb-label"${hasMenu ? ' tabindex="0"' : ''}>${esc(c.title)}</span>`;
    return `<li class="crumb${c.current ? ' current' : ''}"${c.current ? ' aria-current="page"' : ''}${key}>${label}</li>`;
  });
  return `<nav class="crumbs" aria-label="${esc(ctx.t.breadcrumb)}">\n<ol>\n` + lis.join('\n') + '\n</ol>\n</nav>\n';
}
