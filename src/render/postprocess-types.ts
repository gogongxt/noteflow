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
  /** A security boundary the content crossed, not a reference that failed to
   *  resolve: the build aborts rather than publishing the page. */
  fatal?: boolean;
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
  /** An image's pixel size for <img width height>, so a lazy image reserves
   *  its box. `local` is a content-relative path (absent for external URLs,
   *  which come from the probe in image-size.ts). Null → no attributes. */
  imageSize?(ref: { local?: string; url?: string }): { width: number; height: number } | null;
  isPrivatePage(rel: string): boolean;
  /** True when rel is inside (or is) a private subtree — pages and directories alike. */
  inPrivateSubtree?(rel: string): boolean;
  dirIndexHref?(relDir: string): string | null;
  /** What `[[abbrlink]]` resolves against: public pages, by slug. */
  pagesByAbbrlink?: (slug: string) => Page | undefined;
  /** The 1-based line of the source file holding `needle`, if it does. */
  lineOf?(needle: string): number | undefined;
  onBroken?(b: BrokenLink): void;
  onWarn?(msg: string): void;
}

export interface PostprocessResult {
  html: string;
  toc: TocItem[];
  /** The site's pages this body links to, as rewriteLink resolved them. */
  links: string[];
  /** Everything the page's CSP must cover, as the exact bytes the browser
   *  hashes: `<style>` bodies and style attribute values in `styles`; inline
   *  `<script>` bodies and `on…` handler values in `scripts` (handlers need
   *  script-src 'unsafe-hashes', which is set for the site as a whole). */
  csp: { styles: string[]; scripts: string[] };
  /** Unresolved references, as the same one-line messages the log carries. */
  brokenRefs: string[];
}
