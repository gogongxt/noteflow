// Build orchestration: scan → abbrlink → mermaid → pandoc → postprocess →
// link cards → render → write → audit → manifest. Pure sequencing only.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadConfig, siteHostOf, basePathOf, ROOT, type AppConfig, type SiteConfig } from '../core/config.ts';
import { BuildError, argPath, boolArg, esc, log, nfc, realPath, toPosix, underPath, type CliArgs } from '../core/util.ts';
import { assertReserved, scanTree } from '../content/scan.ts';
import { buildCsp, CSP_META_TAG } from '../core/csp.ts';
import { buildSidebar, collectChildPages, resolveTree, rootHasIndex } from '../content/visibility.ts';
import { assignAbbrlinks } from '../content/abbrlink.ts';
import { PandocServer } from '../render/pandoc.ts';
import type { BrokenLink } from '../render/postprocess-types.ts';
import { RenderCache, renderCacheRoot } from './render-cache.ts';
import { convertWorker } from './worker.ts';
import { finishBuild } from './manifest.ts';
import { prepareMermaid } from '../render/mermaid.ts';
import { expandPageCards } from '../render/link-preview.ts';
import { makeAssetNamer } from '../render/attachments.ts';
import { buildSearchIndex } from '../render/search-index.ts';
import { loadTheme, postHref, renderAll, renderFeed, renderSitemap, renderRobots, buildTagSlugs, byRecency, type SiteCtx } from '../site/index.ts';
import { buildStaticAssets } from './static-assets.ts';
import { readInlineScript, stripTypes } from './frontend.ts';
import { cspHash, writeDiff, writeMissing } from './outputs.ts';
import type { Page, SidebarItem, TreeNode } from '../core/types.ts';

const CONCURRENCY = 8;

export async function buildSite({ args, root, t0 }: { args: CliArgs; root: string; t0: number }): Promise<void> {
  if (process.env.BLOG_LOG_LEVEL === 'quiet') log.info = () => {};

  const contentArg = typeof args.content === 'string' ? argPath('--content', args.content, root) : undefined;
  const cfg: AppConfig = await loadConfig(
    args.config ? argPath('--config', String(args.config), root) : undefined,
    contentArg,
  );
  const content = contentArg ?? path.resolve(root, cfg.contentDir);
  const dist = args.out !== undefined ? argPath('--out', String(args.out), root) : path.resolve(root, cfg.outDir);
  const manifestFile = args.manifest !== undefined ? argPath('--manifest', String(args.manifest), root) : path.resolve(root, cfg.manifestFile);
  const themeDir = path.resolve(root, cfg.themeDir);
  const fix = args.check !== true; // --fix by default; --check is read-only
  // Only the "style hashes are complete" claim, never the private-content probes.
  const skipAudit = args['skip-audit'] === true;
  const allowPrivateAssets = args['allow-private-assets'] === true;
  const noMermaid = args.mermaid === false || args['skip-mermaid'] === true;
  const mermaidBin = path.join(root, 'node_modules/mermaid/dist/mermaid.min.js');
  const site: SiteConfig = { ...cfg };
  // Links to any other host open a new tab; loadConfig validated the URL.
  const siteHost = siteHostOf(site.url);
  const basePath = basePathOf(site.url);
  const buildTime = buildTimeOf(args);

  if (!fs.existsSync(content)) throw new BuildError(`Content directory not found: ${content}`);
  assertSafeOutput({ root, content, dist, themeDir });
  const loc = new Intl.Collator('zh-CN').resolvedOptions().locale;
  if (loc !== 'zh-CN') throw new BuildError(`Node lacks full ICU (zh-CN locale unavailable, got ${loc})`);

  // ---- scan + visibility, then abbrlink fill-in --------------------------
  const { root: tree, realRoot } = scanTree(content);
  assertReserved(tree);
  if (rootHasIndex(realRoot)) {
    log.warn('[visibility] index.md at the content root is not read: a top-level article is <name>.md; seal a directory with its own index.md');
  }
  const { pages, privateItems } = resolveTree(tree);
  const treeRoot = tree as TreeNode;
  const pageByNode = new Map<TreeNode, Page>(pages.map((p) => [p.node, p]));
  const pageByRel = new Map(pages.map((p) => [p.relPath, p]));

  // The date written into a note with none: local today, so a note created
  // past midnight in UTC+8 is dated the day its author saw.
  const assigned = assignAbbrlinks(treeRoot, pageByNode, fix, localDateOf(buildTime));

  const urlMap = new Map<string, string>();
  for (const p of pages) {
    p.href = postHref(site, p.abbrlink);
    urlMap.set(p.relPath, p.href);
  }
  const privateRel = new Set(privateItems.map((i) => i.relPath));
  const privatePrefixes = new Set(privateItems.map((i) => i.relPath + '/'));
  const isPrivatePage = (rel: string): boolean => privateRel.has(nfc(rel));
  const inPrivateSubtree = (rel: string): boolean => {
    const r = nfc(rel);
    return privateRel.has(r) || [...privatePrefixes].some((pre) => r.startsWith(pre));
  };

  const globalOrder = [...pages].sort(byRecency);
  const prevNext = new Map<string, { prev: Page | null; next: Page | null }>();
  globalOrder.forEach((p, i) => prevNext.set(p.href, { prev: globalOrder[i - 1] ?? null, next: globalOrder[i + 1] ?? null }));

  // ---- mermaid prerender ---------------------------------------------------
  const mermaid = await prepareMermaid({
    pages,
    themeDir,
    mermaidBin,
    noMermaid,
    root,
    cacheDir: cfg.cacheDir,
    mermaid: cfg.mermaid,
    strict: args['strict-mermaid'] === true,
  });

  // ---- pandoc conversion ---------------------------------------------------
  const pandoc = new PandocServer({ bin: process.env.PANDOC_BIN || 'pandoc' });
  const broken: BrokenLink[] = [];
  const warnings: string[] = [];
  const privateLeakWarns: string[] = [];
  // The <meta> CSP's hashes must be known before rendering.
  const inlineStyles = new Set<string>();
  const inlineScripts = new Set<string>();
  const assets = makeAssetNamer(realRoot);
  try {
    await pandoc.start();
    await pandoc.smokeTest();
    log.info(`pandoc ${pandoc.info?.version} server ready (:${pandoc.port})`);

    // --check is read-only; --no-render-cache converts every page.
    const cache = new RenderCache({
      read: boolArg(args['render-cache'], true),
      dir: path.resolve(root, cfg.cacheDir, 'render'),
      root: renderCacheRoot({
        pandocVersion: pandoc.info?.version ?? '',
        versions: dependencyVersions(),
        urlMap,
        privateRels: privateRel,
        basePath,
        siteHost,
        allowPrivateAssets,
        contentRoot: realRoot,
        srcDirs: [path.join(ROOT, 'src'), path.join(themeDir, 'css')],
      }),
      write: fix,
      contentRoot: realRoot,
    });
    const cursor = { next: 0 };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, pages.length || 1) }, () =>
        convertWorker(pages, cursor, {
          pandoc,
          broken,
          warnings,
          privateLeakWarns,
          assets,
          urlMap,
          siteHost,
          basePath,
          inlineStyles,
          inlineScripts,
          pageByRel,
          isPrivatePage,
          inPrivateSubtree,
          allowPrivateAssets,
          mermaid,
          cache,
        }),
      ),
    );
    cache.prune();
    cache.report();
  } finally {
    await pandoc.waitExit();
    await mermaid.renderer?.close();
  }

  if (broken.length) {
    const lines = broken.slice(0, 20).map((b) => `  - ${b.relPath}${b.where ? ` › 「${b.where}」` : ''}: ${b.msg}`);
    const more = broken.length > 20 ? `\n  … and ${broken.length - 20} more` : '';
    throw new BuildError(
      `Build failed: ${broken.length} broken reference(s)\n${lines.join('\n')}${more}\n` +
        '  Each line is the note, the heading it sits under, then the reference that could not be resolved.',
    );
  }
  if (privateLeakWarns.length) {
    log.info(`  Note: public pages reference ${privateLeakWarns.length} attachments under private directories, published as public:`);
    for (const w of privateLeakWarns.slice(0, 10)) log.info(`    - ${w}`);
  }

  // ---- link cards ----------------------------------------------------------
  await expandPageCards(pages, { args, root, cacheDir: cfg.cacheDir, siteHost, network: fix });

  // ---- site assembly -------------------------------------------------------
  for (const p of pages) p.childPages = collectChildPages(p.node, pageByNode);
  const sidebar = buildSidebar(treeRoot, pageByRel);
  const ancestorsOf = new Map<string, SidebarItem[]>();
  const indexAncestors = (items: SidebarItem[], chain: SidebarItem[]): void => {
    for (const it of items) {
      ancestorsOf.set(it.relPath, chain);
      indexAncestors(it.children, [...chain, it]);
    }
  };
  indexAncestors(sidebar, []);

  const themeInitSrc = readInlineScript(path.join(themeDir, 'theme-init.ts'));
  const uiBootSrc = readInlineScript(path.join(themeDir, 'ui-boot.ts'));
  // The theme's two scripts, then every body inline <script> body and on…
  // handler; both lists hash the exact bytes the browser runs.
  const scriptHashes = [themeInitSrc, uiBootSrc, ...inlineScripts].map(cspHash);
  const styleHashes = [...inlineStyles].map(cspHash);

  const siteCtx: SiteCtx = {
    site,
    pages,
    sidebar,
    ancestorsOf,
    prevNext,
    home: globalOrder.slice(0, site.pageSize.home),
    counts: { published: pages.length },
    tagSlugs: buildTagSlugs(pages),
    themeInitSrc,
    uiBootSrc,
    // Replaced with content-hashed URLs before rendering.
    assets: { style: '', app: '', spa: '', search: '', media: '', comments: '', favicon: '', touchIcon: '', mark: '', fonts: '', diagrams: '', searchIndex: '' },
    builtAt: buildTime,
  };

  const theme = await loadTheme(themeDir);
  const searchIndex = buildSearchIndex(pages, { dirsOf: (p) => (ancestorsOf.get(p.relPath) ?? []).map((a) => a.title) });
  const staticBundle = buildStaticAssets({
    themeDir,
    diagramsCss: mermaid.cssText,
    searchIndexJson: JSON.stringify(searchIndex) + '\n',
    strip: stripTypes,
    basePath,
  });
  siteCtx.assets = staticBundle.urls;

  // Content-hashed assets enter the map before the pages: writeDiff then
  // emits them first, so a request landing mid-rebuild never sees a page
  // referencing an asset that is not on disk yet.
  const outputs: Map<string, string | Buffer> = new Map([...staticBundle.files].map(([rel, content]) => [toPosix(rel), content]));
  for (const [rel, content] of renderAll(siteCtx, theme)) outputs.set(rel, content);
  outputs.set('feed.xml', renderFeed(siteCtx));
  outputs.set('sitemap.xml', renderSitemap(siteCtx));
  outputs.set('robots.txt', renderRobots(siteCtx));

  // ---- meta CSP (hosts that cannot send headers, e.g. GitHub Pages) --------
  // No upgrade-insecure-requests: the same dist/ must stay previewable over
  // plain http. The audit cross-checks the style hashes after writing.
  if (cfg.cspMeta) {
    const tag = `<meta http-equiv="Content-Security-Policy" content="${esc(buildCsp({ script: scriptHashes, style: styleHashes }, cfg))}">`;
    for (const [rel, content] of outputs) {
      if (rel.endsWith('.html') && typeof content === 'string') {
        outputs.set(rel, content.split(CSP_META_TAG).join(tag));
      }
    }
  }

  // ---- write + attachments -------------------------------------------------
  const keep = new Set(assets.entries().map((a) => toPosix(a.outRel)));
  keep.add('build-info.json');
  const written = writeDiff(dist, outputs, keep);
  for (const a of assets.entries()) writeMissing(dist, toPosix(a.outRel), a.abs, a.stat);

  // ---- audit + manifest ----------------------------------------------------
  const finished = finishBuild(
    {
      dist,
      contentRoot: realRoot,
      pages,
      privateItems,
      cfg,
      skipAudit,
      counts: { ...siteCtx.counts, assets: assets.count(), searchDocs: searchIndex.docs.length },
      buildTime,
      pandocVersion: pandoc.info?.version,
      scriptHashes,
      styleHashes,
      abbrlinkWrites: fix ? assigned.files.map((abs) => toPosix(path.relative(realRoot, abs))) : [],
    },
    manifestFile,
  );
  log.info(`✓ Output: ${written.written} written, ${written.removed} removed, ${written.total} total (unchanged files skipped)`);
  log.info(
    `✓ Build complete: ${finished.counts.published} public pages, ` +
      `${finished.counts.private} private, ${finished.counts.assets} attachments, in ${Date.now() - t0}ms`,
  );
  if (warnings.length) {
    log.info(`  ${warnings.length} notes:`);
    for (const w of warnings.slice(0, 10)) log.info(`    - ${w}`);
  }
  if (!fix && assigned.labels.length) {
    log.info(`  Note: ${assigned.labels.length} note(s) without an abbrlink (--check computed theirs on the fly):`);
    for (const u of assigned.labels.slice(0, 10)) log.info(`    - ${u}`);
    if (assigned.labels.length > 10) log.info(`    … and ${assigned.labels.length - 10} more`);
    log.info('    A normal build writes them into the notes.');
  }
}

/** Sanitize + parse5 versions: a library upgrade can change the cached bytes
 *  without a byte of `src/` changing. Found by resolving the package the way
 *  this file imports it — a hoisted or nested node_modules keys the version
 *  actually in use. Unreadable → '' (one extra rebuild). */
export function dependencyVersions(): { sanitizeHtml: string; parse5: string } {
  const req = createRequire(import.meta.url);
  const versionOf = (name: string): string => {
    let dir: string;
    try {
      dir = path.dirname(req.resolve(name));
    } catch {
      return '';
    }
    // Walk up to the owning package.json: an exports map may hide
    // `<pkg>/package.json`, and the entry may sit in a subdirectory.
    for (;;) {
      try {
        const json = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
        if (json.name === name) return String(json.version ?? '');
      } catch {
        /* no package.json here; keep walking */
      }
      const up = path.dirname(dir);
      if (up === dir) return '';
      dir = up;
    }
  };
  return { sanitizeHtml: versionOf('sanitize-html'), parse5: versionOf('parse5') };
}

function localDateOf(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function buildTimeOf(args: CliArgs): Date {
  const reproducible = args.reproducible === true || !!process.env.SOURCE_DATE_EPOCH;
  if (!reproducible) return new Date();
  const epoch = Number(process.env.SOURCE_DATE_EPOCH);
  return Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : new Date(0);
}

/** writeDiff deletes everything in dist/ it did not just emit, so a mistyped
 *  outDir ('.', '/', the content tree, 'src') would erase the files the build
 *  reads. realPath resolves a not-yet-existing dist through its deepest
 *  existing ancestor, so a symlinked content dir cannot hide an overlap. */
function assertSafeOutput({ root, content, dist, themeDir }: { root: string; content: string; dist: string; themeDir: string }): void {
  const out = realPath(dist);
  const label = path.relative(process.cwd(), dist) || dist;
  // dist/ is normally inside the project, so only "outDir is the root or
  // contains it" is fatal there; for the others either direction is unsafe.
  const surrounds = (a: string, b: string): boolean => underPath(a, b) || underPath(b, a);
  if (underPath(out, realPath(root))) {
    throw new BuildError(`outDir contains the project root: ${label} (a build would delete this repository)`);
  }
  for (const [what, x] of [
    ['the builder source', path.join(ROOT, 'src')],
    ['the content directory', content],
    ['the theme', themeDir],
  ] as const) {
    if (surrounds(out, realPath(x))) throw new BuildError(`outDir overlaps ${what}: ${label} (a build would delete its input files)`);
  }
}
