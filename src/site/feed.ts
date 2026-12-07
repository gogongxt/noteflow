// The RSS feed.
import crypto from 'node:crypto';
import { datePart } from '../core/util.ts';
import type { SiteConfig } from '../core/config.ts';
import type { Page } from '../core/types.ts';
import type { SiteCtx } from './layout.ts';
import { absUrl, descriptionOf, titleOf } from './helpers.ts';
import { byRecency } from './aggregates.ts';
import { xmlEsc } from './sitemap.ts';
import { fill } from './strings.ts';
import { feedBody } from './feed-html.ts';

/** 'YYYY-MM-DD' to the RFC-822 string for that day, 00:00:00 UTC. */
function rfc822(dateStr: unknown): string | null {
  const d = datePart(dateStr);
  if (!d) return null;
  const dt = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toUTCString();
}

/** `DerivedCache.of('page')`: what keeps a note's full text from one build to the next. */
type Remember = <T>(key: string, valid: (x: unknown) => x is T, compute: () => T) => T;

export function renderFeed(ctx: SiteCtx, memo?: Remember): string {
  const site = ctx.site;
  // Newest first: ctx.pages is in directory-walk order.
  const items = ctx.pages
    .filter((p) => datePart(p.date))
    .sort(byRecency)
    .slice(0, site.pageSize.feed);
  const lastBuild = ctx.builtAt.toUTCString();
  const home = absUrl(site, '/');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">',
    '<channel>',
    `<title>${xmlEsc(site.siteName)}</title>`,
    `<link>${xmlEsc(home)}</link>`,
    `<description>${xmlEsc(site.description || fill(ctx.t.defaultDescription, { site: site.siteName }))}</description>`,
    `<language>${xmlEsc(site.lang || 'en')}</language>`,
    `<lastBuildDate>${xmlEsc(lastBuild)}</lastBuildDate>`,
    `<atom:link href="${xmlEsc(absUrl(site, '/feed.xml'))}" rel="self" type="application/rss+xml"/>`,
  ];
  for (const p of items) {
    const link = absUrl(site, p.href);
    const desc = descriptionOf(p, 200);
    lines.push(
      '<item>',
      `<title>${xmlEsc(titleOf(p))}</title>`,
      `<link>${xmlEsc(link)}</link>`,
      `<guid isPermaLink="true">${xmlEsc(link)}</guid>`,
      `<pubDate>${xmlEsc(rfc822(p.date))}</pubDate>`,
      `<description>${xmlEsc(desc)}</description>`,
      // The lead stays the description for readers that ignore content:encoded.
      ...(site.feedFullText === false ? [] : [`<content:encoded>${xmlEsc(fullText(p, site, link, memo))}</content:encoded>`]),
      '</item>',
    );
  }
  lines.push('</channel>', '</rss>', '');
  return lines.join('\n');
}

const isText = (x: unknown): x is string => typeof x === 'string';

/** Kept while the page, its address and the site are the same: parsing the
 *  note is the feed's whole cost, and the address of every URL in it is these. */
function fullText(p: Page, site: SiteConfig, link: string, memo?: Remember): string {
  const compute = (): string => feedBody(p.html, site, link);
  if (!memo) return compute();
  return memo(crypto.createHash('sha256').update(JSON.stringify(['feed', p.html, site, link])).digest('hex'), isText, compute);
}
