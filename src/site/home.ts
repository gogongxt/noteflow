// The home page: site intro, a few stats, and the most recent notes.
import { esc } from '../core/util.ts';
import { fill } from './strings.ts';
import type { SiteCtx, Theme } from './layout.ts';
import { absUrl, siteUrl } from './helpers.ts';
import { pageClass } from './header.ts';
import { card, pageShell } from './page.ts';
import { collectTags } from './tags.ts';

function homeStats(ctx: SiteCtx): string {
  const notes = ctx.pages;
  const tagCount = collectTags(ctx.pages).size;
  const items = [
    notes.length && `<li><strong>${notes.length}</strong><span>${esc(ctx.t.notesCount)}</span></li>`,
    tagCount && `<li><strong>${tagCount}</strong><span>${esc(ctx.t.tagsCount)}</span></li>`,
  ].filter(Boolean);
  return items.length ? `<ul class="home-stats">\n${items.join('\n')}\n</ul>` : '';
}

export function renderHome(ctx: SiteCtx, theme: Theme): string {
  // ctx.home is capped to pageSize.home in build.ts; a second cap here would
  // silently override the configured value.
  const home = ctx.home;
  const desc = ctx.site.description || fill(ctx.t.defaultDescription, { site: ctx.site.siteName });
  const recentHead = `<h2 id="recent-heading">${esc(ctx.t.recentUpdates)}</h2>`;
  const intro =
    '<header class="hero">\n' +
    `<p class="hero-eyebrow">${esc(ctx.t.heroEyebrow)}</p>\n` +
    `<h1 class="hero-title">${esc(ctx.site.siteName)}</h1>\n` +
    `<p class="hero-desc">${esc(desc)}</p>\n` +
    homeStats(ctx) + '\n' +
    `<nav class="hero-links" aria-label="${esc(ctx.t.siteSections)}">\n` +
    `<a class="btn btn-primary" href="${esc(siteUrl(ctx.site, '/archives'))}">${esc(ctx.t.browseArchives)}</a>` +
    `<a class="btn btn-primary" href="${esc(siteUrl(ctx.site, '/tags'))}">${esc(ctx.t.allTags)}</a>` +
    `<a class="btn btn-primary" href="${esc(siteUrl(ctx.site, '/feed.xml'))}">${esc(ctx.t.rssFeed)}</a>\n</nav>\n` +
    '</header>';
  const recent = home.length
    ? `<section class="recent" aria-labelledby="recent-heading">\n<div class="section-head">${recentHead}<a class="section-more" href="${esc(siteUrl(ctx.site, '/archives'))}">${esc(ctx.t.viewAll)}</a></div>\n<ul class="post-list">\n` +
      home.map((p) => card(p)).join('\n') +
      '\n</ul>\n</section>'
    : `<section class="recent" aria-labelledby="recent-heading">\n<div class="section-head">${recentHead}</div>\n<p class="empty">${esc(ctx.t.noPublicNotesHome)}</p>\n</section>`;
  return pageShell(ctx, theme, {
    page: null,
    kind: 'home',
    main: `<article class="${pageClass('home')} post-layout no-toc">\n${intro}\n${recent}\n</article>`,
    pageTitle: ctx.site.siteName,
    description: desc,
    canonical: absUrl(ctx.site, '/'),
    breadcrumbs: '',
  });
}
