// The per-page conversion loop shared by every worker: pandoc, the body HTML
// pass, and the render cache that lets an unchanged page skip both.
import { BuildError, nfc } from '../core/util.ts';
import { hasBracketLinks, postprocess, resolveCover } from '../render/postprocess.ts';
import type { AssetRef, BrokenLink, PostprocessCtx } from '../render/postprocess-types.ts';
import type { PinnedAsset, makeAssetNamer } from '../render/attachments.ts';
import type { RenderCache, CachedRender } from './render-cache.ts';
import { applyMermaid, type MermaidState } from '../render/mermaid.ts';
import type { PandocServer } from '../render/pandoc.ts';
import { sourceRelOf, type Page } from '../core/types.ts';
import type { UiStrings } from '../site/strings.ts';
import { localImageSize } from '../render/image-size.ts';
import path from 'node:path';

/** External image sizes the build measured before converting (image-size.ts). */
export interface ImageSizeCtx {
  /** The site's own host is served from disk, never probed. */
  siteHost: string;
  contentRoot: string;
  /** url → size, from the cache or the network before the pass. */
  known: Map<string, { width: number; height: number }>;
}

export interface WorkerCtx {
  pandoc: PandocServer;
  broken: BrokenLink[];
  warnings: string[];
  privateLeakWarns: string[];
  assets: ReturnType<typeof makeAssetNamer>;
  urlMap: Map<string, string>;
  siteHost: string;
  basePath: string;
  /** The interface's text for site.lang; part of the render-cache key. */
  strings: UiStrings;
  /** Style and script bytes every page's CSP must cover. */
  inlineStyles: Set<string>;
  inlineScripts: Set<string>;
  pageByRel: Map<string, Page>;
  /** What `[[Title]]` resolves against. */
  byTitle: ReadonlyMap<string, readonly Page[]>;
  isPrivatePage: (rel: string) => boolean;
  inPrivateSubtree: (rel: string) => boolean;
  allowPrivateAssets: boolean;
  mermaid: MermaidState;
  cache: RenderCache;
  imageSizes: ImageSizeCtx;
}

/** One worker loop; all workers share `cursor`, so each page converts once. */
export async function convertWorker(pages: Page[], cursor: { next: number }, w: WorkerCtx): Promise<void> {
  let pandocDead: string | null = null;
  while (cursor.next < pages.length) {
    if (pandocDead) throw new BuildError(pandocDead);
    const page = pages[cursor.next++];
    const sourceRel = sourceRelOf(page);

    const cached = w.cache.get(page);
    w.cache.note(!!cached);
    let render: CachedRender;
    if (cached) {
      render = cached;
      w.broken.push(...cached.broken);
      w.warnings.push(...cached.warnings);
      w.privateLeakWarns.push(...cached.privateWarns);
      for (const a of cached.assets) w.assets.restore(page.abbrlink, a);
    } else {
      let titleLinks = true;
      let html: string;
      try {
        const res = await w.pandoc.convert(page.content);
        if (res.error || res.html == null) {
          w.broken.push({ relPath: sourceRel, msg: `pandoc conversion failed: ${res.error}` });
          continue;
        }
        html = res.html;
        // `[[x]](url)` reads as a title link there: read the page again without it.
        if (hasBracketLinks(html)) {
          const plain = await w.pandoc.convert(page.content, { titleLinks: false });
          if (plain.error || plain.html == null) {
            w.broken.push({ relPath: sourceRel, msg: `pandoc conversion failed: ${plain.error}` });
            continue;
          }
          titleLinks = false;
          html = plain.html;
        }
      } catch (err) {
        // Transport failure = the server is gone; fail with the single cause.
        pandocDead = `pandoc server failed while converting ${sourceRel}: ${(err as Error).message}`;
        throw new BuildError(pandocDead);
      }

      const broken: BrokenLink[] = [];
      const warnings: string[] = [];
      const privateWarns: string[] = [];
      const assigned: PinnedAsset[] = [];
      const ctx: PostprocessCtx = {
        pageRelPath: sourceRel,
        siteHost: w.siteHost,
        basePath: w.basePath,
        strings: w.strings,
        urlMap: w.urlMap,
        assets: {
          add: ({ srcRel, origin, attr, node }: AssetRef): string | null => {
            if (w.inPrivateSubtree(srcRel) && !w.allowPrivateAssets) {
              throw new BuildError(
                `references an attachment under private content: ${srcRel}\n` +
                  `  Refused by default (fail-closed). After confirming the file is safe to publish, rebuild with --allow-private-assets.`,
              );
            }
            if (w.inPrivateSubtree(srcRel)) privateWarns.push(`${sourceRel} references private file ${srcRel} (published via --allow-private-assets)`);
            try {
              const out = w.assets.assign(page.abbrlink, srcRel);
              assigned.push(w.assets.pinOf(page.abbrlink, srcRel)!);
              return out;
            } catch (err) {
              throw new BuildError(`<${node} ${attr}="${origin}"> → ${(err as Error).message}`);
            }
          },
        },
        isPublicAsset: (srcRel: string): boolean => !w.inPrivateSubtree(srcRel),
        imageSize: (ref) => {
          if (ref.local != null) {
            try {
              return localImageSize(path.resolve(w.imageSizes.contentRoot, ref.local));
            } catch {
              return null;
            }
          }
          if (!ref.url) return null;
          const known = w.imageSizes.known.get(ref.url);
          if (known) return known;
          try {
            if (new URL(ref.url).host.toLowerCase() === w.imageSizes.siteHost.toLowerCase()) return null;
          } catch {
            return null;
          }
          return null;
        },
        isPrivatePage: w.isPrivatePage,
        inPrivateSubtree: w.inPrivateSubtree,
        dirIndexHref: (dirRel: string): string | null => w.pageByRel.get(nfc(dirRel))?.href ?? null,
        pagesByTitle: w.byTitle,
        titleLinks,
        lineOf: (needle: string): number | undefined => {
          const at = page.raw.split('\n').findIndex((l) => l.includes(needle));
          return at < 0 ? undefined : at + 1;
        },
        onBroken: (b) => broken.push(b),
        onWarn: (m) => warnings.push(m),
      };
      const r = postprocess(html, ctx);
      render = {
        html: r.html,
        toc: r.toc,
        links: r.links,
        csp: r.csp,
        assets: assigned,
        cover: resolveCover(page.data.cover, ctx),
        broken,
        warnings,
        privateWarns,
      };
      // A page with failures is never reused: its next build must re-report them.
      if (!broken.length) w.cache.put(page, render);
      w.broken.push(...broken);
      w.warnings.push(...warnings);
      w.privateLeakWarns.push(...privateWarns);
    }

    page.cover = render.cover;
    page.html = applyMermaid(render.html, page, w.mermaid);
    page.diagrams = [...(w.mermaid.sourceByPage.get(page.relPath) ?? [])].some(([key]) => !!w.mermaid.rendered.get(key)?.svg);
    page.toc = render.toc;
    page.links = render.links;
    for (const s of render.csp.styles) w.inlineStyles.add(s);
    for (const s of render.csp.scripts) w.inlineScripts.add(s);
  }
}