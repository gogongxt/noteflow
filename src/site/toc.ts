// On-this-page rail: the TOC nav, the scrollspy minimap and the rail chrome.
import { esc } from '../core/util.ts';
import type { TocItem } from '../core/types.ts';
import type { UiStrings } from './strings.ts';

const tocItems = (toc: TocItem[]): TocItem[] => toc.filter((t) => t.id);

export function tocNav(t: UiStrings, toc: TocItem[]): string {
  const items = tocItems(toc);
  if (!items.length) return '';
  return (
    `<nav class="toc" aria-label="${esc(t.tableOfContents)}">\n<ul class="toc">\n` +
    items.map((t) => `<li class="lvl${t.level}"><a href="#${esc(encodeURIComponent(t.id))}">${esc(t.text)}</a></li>`).join('\n') +
    '\n</ul>\n</nav>'
  );
}

// One tick per heading; the scrollspy highlights the one being read.
export function tocMinimap(toc: TocItem[]): string {
  const items = tocItems(toc);
  if (!items.length) return '';
  return (
    '<span class="toc-marks" aria-hidden="true">\n' +
    items.map((t) => `<i class="m lvl${t.level}" data-for="${esc(encodeURIComponent(t.id))}"></i>`).join('') +
    '\n</span>'
  );
}

const ICON_TOC_LIST =
  '<svg class="icon i-list" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">' +
  '<path d="M4 6h16"/><path d="M4 12h10"/><path d="M4 18h16"/></svg>';

const ICON_TOC_CHEVRON =
  '<svg class="icon i-chev" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">' +
  '<path d="M10 6.5 15.5 12 10 17.5"/></svg>';

const ICON_TOC_PIN =
  '<svg class="icon i-pin" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">' +
  '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';

export function tocRail(t: UiStrings, toc: string, marks: string, comments: boolean): string {
  if (!marks) marks = '<span class="toc-marks" aria-hidden="true"><i class="m"></i></span>';
  const foot = comments
    ? '\n<div class="toc-foot">' +
      '<a class="toc-comments" href="#comments" data-scroll-comments>' +
      `<span class="toc-comments-label">${esc(t.jumpToComments)}</span>` +
      '</a></div>'
    : '';
  const tocTitle = esc(t.tableOfContents);
  return (
    '<aside class="toc-rail">\n' +
    `<div class="toc-head">\n<button type="button" class="toc-title" data-scroll-top>${ICON_TOC_LIST}` +
    `<span class="toc-title-label"><span class="toc-title-name">${esc(t.onThisPage)}</span><span class="toc-title-action">${esc(t.jumpToTop)}</span></span></button>\n` +
    `<button type="button" class="toc-toggle" aria-label="${esc(t.tocExpand)}" aria-expanded="true" aria-controls="toc-panel" title="${tocTitle}">${marks}${ICON_TOC_CHEVRON}</button>\n` +
    '</div>\n' +
    `<button type="button" class="toc-pin" aria-label="${esc(t.tocPin)}" aria-controls="toc-panel" title="${esc(t.tocPin)}">${ICON_TOC_PIN}</button>\n` +
    `<div class="toc-panel" id="toc-panel" tabindex="-1">\n${toc}${foot}\n</div>\n` +
    '</aside>\n'
  );
}
