// The interface between the build pipeline and the body HTML pass.
import type { Page, TocItem } from '../core/types.ts';
import type { UiStrings } from '../site/strings.ts';

export interface BrokenLink {
  relPath: string;
  msg: string;
  /** The heading of the section the broken element sits under, if any. */
  where?: string;
  /** 1-based line in the source file, when the reference was found there. */
  line?: number;
}

/** Argument to `assets.add`: what the author wrote, so a failure can name the
 *  element, the attribute and the literal reference instead of only the
 *  resolved internal path. */
export interface AssetRef {
  srcRel: string;
  origin: string;
  attr: string;
  node: string;
}

export interface PostprocessCtx {
  pageRelPath: string;
  /** The interface's text for `site.lang`; absent → English. */
  strings?: UiStrings;
  /** The site's own host; links to any other host open in a new tab. */
  siteHost: string;
  /** URL-space base path ('' or '/repo'); emitted attachment URLs carry it. */
  basePath: string;
  urlMap: ReadonlyMap<string, string>;
  assets: { add(ref: AssetRef): string | null };
  isPublicAsset(rel: string): boolean;
  isPrivatePage(rel: string): boolean;
  /** True when rel is inside (or is) a private subtree — pages and directories alike. */
  inPrivateSubtree?(rel: string): boolean;
  dirIndexHref?(relDir: string): string | null;
  /** Public pages by trimmed title: what a `[[Title]]` link resolves against. */
  pagesByTitle?: ReadonlyMap<string, readonly Page[]>;
  /** False on a page converted without the title-link reader — one that has
   *  `[[x]](url)`, a link whose text is in brackets (see `hasBracketLinks`). A
   *  `[[` left in its prose is then reported, not shipped as plain text. */
  titleLinks?: boolean;
  /** The 1-based line of the source file holding `needle`, if it does. */
  lineOf?(needle: string): number | undefined;
  onBroken?(b: BrokenLink): void;
  onWarn?(msg: string): void;
}

export interface PostprocessResult {
  html: string;
  toc: TocItem[];
  /** Hrefs of the site's pages the body links to, each once, without fragment
   *  or query: the site's link graph, as the exact set rewriteLink resolved. */
  links: string[];
  /** Everything the page's CSP must cover, as the exact bytes the browser
   *  hashes: `<style>` bodies and style attribute values in `styles`; inline
   *  `<script>` bodies and `on…` handler values in `scripts` (handlers need
   *  script-src 'unsafe-hashes', which is set for the site as a whole). */
  csp: { styles: string[]; scripts: string[] };
}
