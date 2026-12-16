// The site footer: the generator credit, then the © line and author credit on
// the left, the ICP filing number on the right. Every piece is config-driven.
import { esc } from '../core/util.ts';
import type { SiteCtx } from './layout.ts';
import { siteUrl } from './helpers.ts';
import { siteHostOf, type FooterConfig } from '../core/config.ts';
import { isOffsiteHref } from '../render/links.ts';
import { logoMark } from './logo.ts';
import { fill } from './strings.ts';

const PROJECT_REPO = 'https://github.com/gogongxt/noteflow';
const PROJECT_NAME = 'NoteFlow';
const ICP_QUERY = 'https://beian.miit.gov.cn/';
const DEFAULT_COPYRIGHT = '© {year} {site}';

function anchor(ctx: SiteCtx, inner: string, href: string, className: string): string {
  const url = href.startsWith('/') ? siteUrl(ctx.site, href) : href;
  const attrs = isOffsiteHref(url, siteHostOf(ctx.site.url)) ? ' target="_blank" rel="noopener noreferrer"' : '';
  return `<a class="${className}" href="${esc(url)}"${attrs}>${inner}</a>`;
}

/** `© {year} {site}`: the year expands to `since–year` once `since` is set. */
function copyrightText(footer: FooterConfig, siteName: string, now: Date): string {
  const template = footer.copyright?.trim() || DEFAULT_COPYRIGHT;
  const year = new Date(now).getUTCFullYear();
  const range = footer.since && footer.since < year ? `${footer.since}–${year}` : String(year);
  return esc(template).replace(/\{year\}/g, range).replace(/\{site\}/g, esc(siteName));
}

function credit(ctx: SiteCtx): string {
  if ((ctx.site.footer ?? {}).credit === false) return '';
  return (
    `<span class="foot-powered">${fill(esc(ctx.t.poweredBy), {
      name: anchor(ctx, logoMark(ctx.assets.mark) + PROJECT_NAME, PROJECT_REPO, 'foot-project'),
    })}</span>\n`
  );
}

function identity(ctx: SiteCtx): string {
  const cfg: FooterConfig = ctx.site.footer ?? {};
  const parts: string[] = [];
  const copy = copyrightText(cfg, ctx.site.siteName, ctx.builtAt);

  if (cfg.copyrightUrl) parts.push(anchor(ctx, copy, cfg.copyrightUrl, 'foot-copy'));
  else if (cfg.credit !== false) parts.push(anchor(ctx, copy, PROJECT_REPO, 'foot-copy'));
  else parts.push(`<span class="foot-copy">${copy}</span>`);

  if (cfg.author) {
    const author = esc(cfg.author);
    const by = cfg.authorUrl ? anchor(ctx, author, cfg.authorUrl, 'foot-author') : author;
    parts.push(`<span class="foot-by">${fill(esc(ctx.t.byAuthor), { author: by })}</span>`);
  }

  return `<div class="foot-identity">\n${parts.join('\n')}\n</div>\n`;
}

function filing(ctx: SiteCtx): string {
  const cfg: FooterConfig = ctx.site.footer ?? {};
  return cfg.icp ? anchor(ctx, esc(cfg.icp), cfg.icpUrl?.trim() || ICP_QUERY, 'foot-icp') + '\n' : '';
}

function signOut(ctx: SiteCtx): string {
  if (ctx.authAction !== 'logout') return '';
  return `<form class="foot-logout" method="post" action="${esc(siteUrl(ctx.site, '/__auth/logout'))}"><button type="submit">${esc(ctx.t.logout)}</button></form>`;
}

export function footer(ctx: SiteCtx): string {
  return `<footer class="site-footer" data-region="footer">\n<div class="foot-row">\n${credit(ctx)}${identity(ctx)}${signOut(ctx)}${filing(ctx)}</div>\n</footer>`;
}