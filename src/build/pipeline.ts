// Build orchestration, in three stages so `lint` can run the first two and stop
// before anything is written: prepareBuild (config + tree), convertBuild
// (mermaid, pandoc, body pass), buildSite (write, audit, manifest).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { siteHostOf, basePathOf, sitePaths, ROOT, type SiteConfig, siteUrlOf, assertSeparateOutputs } from '../core/config.ts';
import { BuildError, boolArg, esc, log, nfc, toPosix, type CliArgs } from '../core/util.ts';
import { assertReserved, scanTree } from '../content/scan.ts';
import { buildCsp, CSP_META_TAG } from '../core/csp.ts';
import { buildSidebar, collectChildPages, resolveTree, rootHasIndex } from '../content/visibility.ts';
import { assignAbbrlinks } from '../content/abbrlink.ts';
import { PandocServer } from '../render/pandoc.ts';
import type { BrokenLink } from '../render/postprocess-types.ts';
import { RenderCache, renderCacheRoot } from './render-cache.ts';
import { convertWorker } from './worker.ts';
import { finishBuild } from './manifest.ts';
import { DerivedCache } from './derived-cache.ts';
import { CACHE_DIRS } from '../core/caches.ts';
import { assertOwnedDir, assertPreviousOutput } from './owned-dir.ts';
import { expandPageCards } from '../render/link-preview.ts';
import { externalImageUrls, loadImageSizes } from '../render/image-size.ts';
import type { ImageSizeCtx } from './worker.ts';
import { makeAssetNamer } from '../render/attachments.ts';
import { buildSearchIndex } from '../render/search-index.ts';
import { loadTheme, postHref, readingOrder, renderAll, renderFeed, renderSitemap, renderRobots, buildTagSlugs, byRecency, indexBacklinks, type SiteCtx, type PrevNext } from '../site/index.ts';
import { strings } from '../site/strings.ts';
import { redirectsJson, renderRedirectPage, resolveRedirects } from '../site/redirect.ts';
import { buildStaticAssets } from './static-assets.ts';
import { readInlineScript, stripTypes } from './frontend.ts';
import { cspHash, hashContent, writeAtomic, writeDiff, writeMissing } from './outputs.ts';
import { prepareMermaid, type MermaidState } from '../render/mermaid.ts';
import type { Page, PrivateItem, SidebarItem, TreeNode } from '../core/types.ts';
import type { AppConfig } from '../core/config.ts';
import type { UiStrings } from '../site/strings.ts';

const CONCURRENCY = 8;

/** What the stages share: the config, the page set, and what the per-page
 *  pass resolves against. */
export interface SitePlan {
  args: CliArgs;
  root: string;
  cfg: AppConfig;
  content: string;
  dist: string;
  manifestFile: string;
  /** True for the private-enabled tree (public + private pages); false for
   *  the public tree the static deployment ships. */
  includePrivate: boolean;
  authEnabled?: boolean;
  themeDir: string;
  /** A build writes abbrlinks back and fills the render cache; --check and lint do not. */
  fix: boolean;
  allowPrivateAssets: boolean;
  noMermaid: boolean;
  mermaidBin: string;
  site: SiteConfig;
  siteHost: string;
  basePath: string;
  buildTime: Date;
  t: UiStrings;
  realRoot: string;
  pages: Page[];
  privateItems: PrivateItem[];
  treeRoot: TreeNode;
  pageByNode: Map<TreeNode, Page>;
  pageByRel: Map<string, Page>;
  assigned: { labels: string[]; files: string[] };
  /** relPath → href of every public page. */
  urlMap: Map<string, string>;
  /** Public pages by abbrlink: what `[[abbrlink]]` resolves against. */
  byAbbrlink: Map<string, Page>;
  privateRel: Set<string>;
  isPrivatePage(rel: string): boolean;
  inPrivateSubtree(rel: string): boolean;
}

/** Stage one: the config, the tree, and every page's identity — href and title.
 *  `includePrivate` resolves the private-enabled tree: every page, private or
 *  not, as a first-class page of the site. */
export async function prepareBuild({ args, root, lint = false, includePrivate = false, buildTime: givenTime }: { args: CliArgs; root: string; lint?: boolean; includePrivate?: boolean; buildTime?: Date }): Promise<SitePlan> {
  const paths = await sitePaths(args, root);
  const { cfg: fullCfg, content, dist, manifestFile, themeDir } = paths;
  const fix = !lint && args.check !== true; // --fix by default; --check and lint are read-only
  const allowPrivateAssets = args['allow-private-assets'] === true;
  const noMermaid = args.mermaid === false || args['skip-mermaid'] === true;
  const mermaidBin = path.join(root, 'node_modules/mermaid/dist/mermaid.min.js');
  // Secrets (auth hashes, sync tokens) never travel into templates, output,
  // or the audit context the derived cache stores.
  const { auth: _auth, sync: _sync, ...publicCfg } = fullCfg;
  const cfg = publicCfg as AppConfig;
  const site: SiteConfig = { ...cfg };
  // Links to any other host open a new tab; loadConfig validated the URL.
  const siteHost = siteHostOf(site.url);
  const basePath = basePathOf(site.url);
  const buildTime = givenTime ?? buildTimeOf(args);
  // The interface's own text: the site.lang table reaches every template and
  // the client (as a JSON block); content never goes through it.
  const t = strings(site.lang || 'en');

  if (!fs.existsSync(content)) throw new BuildError(`Content directory not found: ${content}`);
  // Only a build owns the output directory; lint writes nothing.
  if (!lint) assertOwnedDir('outDir', dist, { content, themeDir });
  assertOwnedDir('cacheDir', path.resolve(root, cfg.cacheDir), { content, themeDir });
  if (!lint && args['private-pass'] !== true) assertSeparateOutputs(paths);
  if (!lint) assertPreviousOutput(dist);
  const loc = new Intl.Collator('zh-CN').resolvedOptions().locale;
  if (loc !== 'zh-CN') throw new BuildError(`Node lacks full ICU (zh-CN locale unavailable, got ${loc})`);

  // ---- scan + visibility, then abbrlink fill-in --------------------------
  const { root: tree, realRoot } = scanTree(content);
  assertReserved(tree);
  if (rootHasIndex(realRoot)) {
    log.warn('[visibility] index.md at the content root is not read: a top-level article is <name>.md; seal a directory with its own index.md');
  }
  const { pages, privateItems } = resolveTree(tree, { includePrivate });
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
  // In the public tree only public pages resolve (a private note never
  // resolves); in the private-enabled tree every page is a page. Either way
  // `assignAbbrlinks` refused a duplicate slug, so this map is one page per key.
  const byAbbrlink = new Map<string, Page>();
  for (const p of pages) byAbbrlink.set(p.abbrlink, p);
  // In the private-enabled tree nothing is fenced off: private pages and their
  // attachments participate like any other. The public tree keeps the fence.
  const privateRel = includePrivate ? new Set<string>() : new Set(privateItems.map((i) => i.relPath));
  const privatePrefixes = new Set(privateItems.map((i) => i.relPath + '/'));
  const isPrivatePage = includePrivate ? (_rel: string): boolean => false : (rel: string): boolean => privateRel.has(nfc(rel));
  const inPrivateSubtree = includePrivate
    ? (_rel: string): boolean => false
    : (rel: string): boolean => {
        const r = nfc(rel);
        return privateRel.has(r) || [...privatePrefixes].some((pre) => r.startsWith(pre));
      };
  return {
    args, root, cfg, content, dist, manifestFile, themeDir, includePrivate, fix, allowPrivateAssets, noMermaid, mermaidBin,
    site, siteHost, basePath, buildTime, t, realRoot, pages, privateItems, treeRoot, pageByNode, pageByRel,
    assigned, urlMap, byAbbrlink, privateRel, isPrivatePage, inPrivateSubtree,
  };
}

interface Converted {
  mermaid: MermaidState;
  assets: ReturnType<typeof makeAssetNamer>;
  /** Style and script bytes every page's CSP must cover. */
  inlineStyles: Set<string>;
  inlineScripts: Set<string>;
  pandocVersion: string | undefined;
  warnings: string[];
}

/** Stage two: mermaid, pandoc and the body pass over every page. Fills each
 *  page's html, toc, links and backlinks. An unresolved reference is marked on
 *  the page and warned about; in strict mode (`--check`, lint) it aborts. */
export async function convertBuild(
  p: SitePlan,
  opts: { noMermaid?: boolean; report?: boolean; strict?: boolean } = {},
): Promise<Converted> {
  const { args, root, cfg, fix, allowPrivateAssets, themeDir, mermaidBin, siteHost, basePath, t, realRoot, pages, urlMap, byAbbrlink, privateRel, pageByRel, isPrivatePage, inPrivateSubtree } = p;

  // ---- mermaid prerender ---------------------------------------------------
  const mermaid = await prepareMermaid({
    pages,
    themeDir,
    mermaidBin,
    noMermaid: opts.noMermaid ?? p.noMermaid,
    root,
    cacheDir: cfg.cacheDir,
    mermaid: cfg.mermaid,
    strict: args['strict-mermaid'] === true,
    strings: t,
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
    log.info(`pandoc ${pandoc.info?.version} server ready (:${pandoc.port}${pandoc.shared ? ', the watcher\'s' : ''})`);

    // External image sizes are known before the first pass, so a page's <img
    // box is part of its render-cache key. The pre-scan reads the Markdown
    // (a URL in a code block is probed too — harmless, and cached).
    const imageSizes: ImageSizeCtx = {
      siteHost,
      contentRoot: realRoot,
      known: await loadImageSizes(
        pages.flatMap((p) => externalImageUrls(p.content)),
        { cacheDir: path.resolve(root, cfg.cacheDir), network: fix && boolArg(args['image-probe'], true), siteHost },
      ),
    };
    const cache = new RenderCache({
      read: boolArg(args['render-cache'], true),
      dir: path.resolve(root, cfg.cacheDir, CACHE_DIRS.render),
      root: renderCacheRoot({
        pandocVersion: pandoc.info?.version ?? '',
        versions: dependencyVersions(),
        urlMap,
        privateRels: privateRel,
        basePath,
        siteHost,
        allowPrivateAssets,
        contentRoot: realRoot,
        strings: t,
        srcDirs: [path.join(ROOT, 'src'), path.join(themeDir, 'css')],
        imageSizes: Object.fromEntries(imageSizes.known),
      }),
      write: fix,
      contentRoot: realRoot,
      // What `[[abbrlink]]` pages are cached against (RenderCache.slugs).
      slugs: JSON.stringify([...byAbbrlink].map(([slug, p]) => [slug, p.href]).sort()),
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
          strings: t,
          inlineStyles,
          inlineScripts,
          pageByRel,
          byAbbrlink,
          isPrivatePage,
          inPrivateSubtree,
          allowPrivateAssets,
          mermaid,
          cache,
          imageSizes,
        }),
      ),
    );
    cache.prune();
    if (opts.report !== false) cache.report();
  } finally {
    await pandoc.waitExit();
    await mermaid.renderer?.close();
  }

  // --check (and lint's strict mode) is the gate: nothing is published, so an
  // unresolved reference fails it. A normal build publishes the pages with the
  // reference marked, and aborts only on a crossed security boundary.
  const fatal = broken.filter((b) => b.fatal);
  const strict = args.check === true || opts.strict === true;
  if (broken.length && (fatal.length || strict)) {
    // The fatal entries lead (they are the reason a non-strict build stopped) and
    // are never cut by the listing limit, so a security failure cannot be
    // hidden behind 20 broken links.
    const ordered = [...fatal, ...broken.filter((b) => !b.fatal)];
    const line = (b: BrokenLink): string => `  - ${b.relPath}${b.line ? `:${b.line}` : ''}${b.where ? ` › 「${b.where}」` : ''}: ${b.msg}`;
    const shown = ordered.slice(0, Math.max(20, fatal.length));
    const rest = ordered.length - shown.length;
    const more = rest > 0 ? `\n  … and ${rest} more` : '';
    throw new BuildError(
      `${strict ? 'Check' : 'Build'} failed: ${broken.length} unresolved reference(s)` +
        (fatal.length ? `, ${fatal.length} of them a crossed security boundary` : '') +
        `\n${shown.map(line).join('\n')}${more}\n` +
        '  Each line is the note, the heading it sits under, then the reference that could not be resolved.',
    );
  }
  if (broken.length) {
    // The pages shipped with the reference marked in place. The log still names
    // every one, so a build pipeline can read it too.
    const line = (b: BrokenLink): string => `  - ${b.relPath}${b.line ? `:${b.line}` : ''}${b.where ? ` › 「${b.where}」` : ''}: ${b.msg}`;
    log.warn(`${broken.length} unresolved reference(s); the pages were published with them marked in place:`);
    for (const b of broken.slice(0, 20)) log.warn(line(b).trim());
    if (broken.length > 20) log.warn(`  … and ${broken.length - 20} more`);
  }
  if (privateLeakWarns.length) {
    log.info(`  Note: public pages reference ${privateLeakWarns.length} attachments under private directories, published as public:`);
    for (const w of privateLeakWarns.slice(0, 10)) log.info(`    - ${w}`);
  }
  indexBacklinks(pages);
  return { mermaid, assets, inlineStyles, inlineScripts, pandocVersion: pandoc.info?.version, warnings };
}

/** A full build: the public tree into `outDir`, then — unless `publicOnly` —
 *  the private-enabled tree into `privateOutDir`. Both trees are audited like
 *  any other output; the private one simply contains every page. */
export async function buildSite({ args, root, t0 }: { args: CliArgs; root: string; t0: number }): Promise<void> {
  if (process.env.BLOG_LOG_LEVEL === 'quiet') log.info = () => {};

  const paths = await sitePaths(args, root);
  // One build time for both trees: pages rebuilt from cache stay byte-identical.
  const buildTime = buildTimeOf(args);
  const publicPlan = await prepareBuild({ args, root, buildTime });
  const flag = args['public-only'];
  const publicOnly = flag === undefined ? paths.cfg.publicOnly === true : boolArg(flag, false);
  publicPlan.authEnabled = !publicOnly && publicPlan.privateItems.length > 0;
  if (publicOnly) {
    await buildPass(publicPlan, t0);
    removePrivateOutput(paths, root);
    return;
  }
  const privArgs: CliArgs = { ...args, out: paths.privateDist, manifest: paths.privateManifestFile, 'private-pass': true };
  if (!publicPlan.privateItems.length) {
    await buildPass(publicPlan, t0);
    removePrivateOutput(paths, root);
    log.info(`✓ ${publicPlan.pages.length} pages; no private content — ${path.relative(root, paths.privateDist) || paths.privateDist}/ not built`);
    return;
  }
  const privatePlan = await prepareBuild({ args: privArgs, root, includePrivate: true, buildTime });
  await buildPass(publicPlan, t0);
  await buildPass(privatePlan, t0);
  // The sync daemon reads the public manifest to learn which frontmatter
  // fields the build pinned; notes first met by the private pass (a private
  // page is never touched by the public one) belong in it too.
  mergeAbbrlinkWrites(paths.manifestFile, paths.privateManifestFile);
}

/** Drop a previous private-enabled tree and its manifest (publicOnly). Only a
 *  directory a previous build left (build-info.json) is removed — anything
 *  else at privateOutDir is not ours to delete. */
function removePrivateOutput(paths: Awaited<ReturnType<typeof sitePaths>>, root: string): void {
  const dir = paths.privateDist;
  if (fs.existsSync(path.join(dir, 'build-info.json'))) {
    assertOwnedDir('outDir', dir, { content: paths.content, themeDir: paths.themeDir });
    assertPreviousOutput(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    log.info(`✓ Removed the previous private tree ${path.relative(root, dir) || dir}/`);
  }
  const mf = paths.privateManifestFile;
  try {
    if (typeof (JSON.parse(fs.readFileSync(mf, 'utf8')) as { buildId?: unknown }).buildId === 'string') fs.rmSync(mf, { force: true });
  } catch {
    /* absent, or not ours */
  }
}

/** Union the private manifest's abbrlinkWrites into the public manifest. */
function mergeAbbrlinkWrites(publicFile: string, privateFile: string): void {
  const pub = JSON.parse(fs.readFileSync(publicFile, 'utf8')) as { abbrlinkWrites?: string[] };
  const priv = JSON.parse(fs.readFileSync(privateFile, 'utf8')) as { abbrlinkWrites?: string[] };
  const merged = [...new Set([...(pub.abbrlinkWrites ?? []), ...(priv.abbrlinkWrites ?? [])])].sort();
  if (merged.length === (pub.abbrlinkWrites ?? []).length) return;
  pub.abbrlinkWrites = merged;
  writeAtomic(publicFile, JSON.stringify(pub, null, 2) + '\n');
}

async function buildPass(plan: SitePlan, t0: number): Promise<void> {
  const { cfg, dist, manifestFile, themeDir, includePrivate, fix, site, siteHost, basePath, buildTime, t, realRoot, pages, privateItems, treeRoot, pageByNode, pageByRel, assigned } = plan;
  const { args, root } = plan;
  // What the audit and the search documents were last computed from: only
  // what changed is parsed again.
  const derived = new DerivedCache({
    dir: path.resolve(root, cfg.cacheDir, CACHE_DIRS.derived),
    profile: [cfg.url, realRoot, includePrivate ? 'private' : 'public'],
    version: hashContent(path.join(ROOT, 'src')),
    read: boolArg(args['render-cache'], true),
    write: fix,
  });
  // Only the "style hashes are complete" claim, never the private-content probes.
  const skipAudit = args['skip-audit'] === true;
  const { mermaid, assets, inlineStyles, inlineScripts, pandocVersion, warnings } = await convertBuild(plan);

  // ---- link cards ----------------------------------------------------------
  await expandPageCards(pages, { args, root, cacheDir: cfg.cacheDir, siteHost, network: fix });

  // ---- site assembly -------------------------------------------------------
  for (const p of pages) p.childPages = collectChildPages(p.node, pageByNode);
  const sidebar = buildSidebar(treeRoot, pageByRel);
  const reading = readingOrder(sidebar, pageByRel);
  const prevNext = new Map<string, PrevNext>();
  reading.forEach((p, i) => prevNext.set(p.href, { prev: reading[i - 1] ?? null, next: reading[i + 1] ?? null }));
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
    t,
    pages,
    sidebar,
    ancestorsOf,
    prevNext,
    home: [...pages].sort(byRecency).slice(0, site.pageSize.home),
    counts: { published: pages.length },
    authEnabled: plan.authEnabled ?? (includePrivate && privateItems.length > 0),
    authAction: includePrivate ? 'logout' : 'login',
    tagSlugs: buildTagSlugs(pages),
    themeInitSrc,
    uiBootSrc,
    // Replaced with content-hashed URLs before rendering.
    assets: { style: '', app: '', spa: '', search: '', media: '', comments: '', favicon: '', touchIcon: '', mark: '', fonts: '', diagrams: '', searchIndex: '', searchBody: '' },
    builtAt: buildTime,
  };

  const theme = await loadTheme(themeDir);
  const search = buildSearchIndex(pages, {
    dirsOf: (p) => (ancestorsOf.get(p.relPath) ?? []).map((a) => a.title),
    memo: derived.of('page'),
  });
  const staticBundle = buildStaticAssets({
    themeDir,
    diagramsCss: mermaid.cssText,
    strip: stripTypes,
    basePath,
  });
  siteCtx.assets = {
    ...staticBundle.urls,
    searchIndex: siteUrlOf(cfg.url, '/search-index.json'),
    searchBody: siteUrlOf(cfg.url, '/search-body.json'),
  };

  // Content-hashed assets enter the map before the pages: writeDiff then
  // emits them first, so a request landing mid-rebuild never sees a page
  // referencing an asset that is not on disk yet.
  const outputs: Map<string, string | Buffer> = new Map([...staticBundle.files].map(([rel, content]) => [toPosix(rel), content]));
  outputs.set('search-index.json', JSON.stringify(search.index) + '\n');
  outputs.set('search-body.json', JSON.stringify(search.body) + '\n');
  for (const [rel, content] of renderAll(siteCtx, theme)) outputs.set(rel, content);
  outputs.set('feed.xml', renderFeed(siteCtx, derived.of('page')));
  outputs.set('sitemap.xml', renderSitemap(siteCtx));
  outputs.set('robots.txt', renderRobots(siteCtx));

  // Checked against the outputs above, so a key cannot collide with a page and
  // a target cannot be a 404 or private — and all before anything is written.
  // In the private-enabled tree a redirect may name a private page: every
  // page is served there.
  const redirects = resolveRedirects(cfg, outputs, assets.entries().map((a) => toPosix(a.outRel)), includePrivate ? [] : privateItems);
  if (redirects.size) {
    for (const e of redirects.values()) outputs.set(e.outRel, renderRedirectPage(e, cfg, t));
    outputs.set('redirects.json', redirectsJson(redirects));
  }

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
      // The public tree is probed for private content; the private-enabled
      // tree holds it by design, so there is nothing to probe for.
      privateItems: includePrivate ? [] : privateItems,
      privateCount: privateItems.length,
      includesPrivate: includePrivate,
      authEnabled: siteCtx.authEnabled,
      cfg,
      skipAudit,
      memo: derived,
      counts: { ...siteCtx.counts, assets: assets.count(), searchDocs: search.index.docs.length },
      buildTime,
      pandocVersion,
      scriptHashes,
      styleHashes,
      abbrlinkWrites: fix ? assigned.files.map((abs) => toPosix(path.relative(realRoot, abs))) : [],
    },
    manifestFile,
  );
  derived.flush();
  log.info(`✓ Output: ${written.written} written, ${written.removed} removed, ${written.total} total (unchanged files skipped) → ${path.relative(root, dist) || dist}/`);
  if (includePrivate) {
    log.info(
      `✓ Private tree complete: ${finished.counts.published} pages (${privateItems.length} private included), ` +
        `${finished.counts.assets} attachments, in ${Date.now() - t0}ms`,
    );
  } else {
    log.info(
      `✓ Build complete: ${finished.counts.published} public pages, ` +
        `${finished.counts.private} private, ${finished.counts.assets} attachments, in ${Date.now() - t0}ms`,
    );
  }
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
  // Only --check, never a real build or lint: a dry run is the moment an author
  // wonders whether a note slipped through, and a private title reaching real
  // output is exactly what the audit forbids. The terminal is not output.
  if (args.check === true && privateItems.length && !includePrivate) {
    const pages = privateItems.filter((i) => i.kind === 'page');
    log.info(`  ${privateItems.length} private item(s) skipped (never written to the output):`);
    for (const it of pages.slice(0, 15)) log.info(`    - ${it.relPath}  ${it.title}`);
    if (pages.length > 15) log.info(`    … and ${pages.length - 15} more`);
    const dirs = privateItems.length - pages.length;
    if (dirs) log.info(`    (${dirs} sealed director${dirs === 1 ? 'y' : 'ies'} not listed)`);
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
