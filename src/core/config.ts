// Site configuration: every value and path resolves through here. site.config.mjs
// plus the content-root site.config.local.mjs are merged over DEFAULTS; each file
// is validated as it is read, so an error names the file to edit.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { argPath, BuildError, realPath, underPath, type CliArgs } from './util.ts';
import { redirectShapeProblems } from '../site/redirect.ts';
import { authShapeProblems, type AuthConfig } from './auth.ts';

/** The project root (this file lives at <root>/src/core/config.ts). */
export const ROOT = path.resolve(import.meta.dirname, '..', '..');

export const EDIT_PROVIDERS = ['gitea', 'github', 'gitlab'] as const;
export type EditProvider = (typeof EDIT_PROVIDERS)[number];

/** The content tree's source repository; enables the per-page edit link. */
export interface EditConfig {
  /** Web URL of the repository, e.g. https://git.example.com/you/notes. */
  repoUrl: string;
  /** Branch the site builds from. Default 'main'. */
  branch?: string;
  /** Default 'gitea'; the edit route differs per forge. */
  provider?: EditProvider;
  /** The content dir's path inside the repo; '' when it is the repo root. */
  root?: string;
}

/** Official giscus widget configuration; the only third-party frame the CSP allows. */
export interface GiscusConfig {
  repo: string;
  repoId: string;
  category?: string;
  categoryId?: string;
  /** Widget UI language, e.g. en; falls back to the site lang. */
  lang?: string;
  reactionsEnabled?: boolean;
  inputPosition?: 'top' | 'bottom';
}

/** Git mirror mode for a serving host: poll the notes repository's remote and
 *  hard-reset the content dir onto it, rebuilding when the tip moves. The
 *  reset is unconditional — edit notes where you edit them, never on the
 *  mirror. */
export interface SyncConfig {
  /** Any `git` remote URL (ssh://…, https://…, a local path). */
  remote: string;
  /** Branch to follow. Default 'master'. */
  branch?: string;
  /** Poll interval in seconds; a failed poll backs off up to 5×. Default 15, min 2. */
  intervalSec?: number;
  /** An http proxy for http(s) remotes (e.g. 'http://127.0.0.1:7890'), for
   *  hosts whose git remote is behind a network restriction. `''` explicitly
   *  disables proxies inherited from the environment. Ignored for ssh. */
  proxy?: string;
  /** A shared secret the notes host may POST to `/__sync` to trigger an
   *  immediate poll (a git webhook). Unset disables the endpoint — polling alone
   *  keeps working; set it in `site.config.local.mjs` (never the public config). */
  webhookSecret?: string;
}

/** The site footer: the credit and identity on the left, the filing number on
 *  the right. Every piece renders only when configured. */
export interface FooterConfig {
  /** The © line; `{year}` becomes the build year (a `since`–year range when
   *  `since` is set), `{site}` the site name. Defaults to `© {year} {site}`. */
  copyright?: string;
  /** First year of a `2020–2026` copyright range. */
  since?: number;
  /** Wrap the © line in a link: a site path or an absolute URL. */
  copyrightUrl?: string;
  /** Author credit after the © line: `By <author>`. Unset renders nothing. */
  author?: string;
  /** Link target for the author name. */
  authorUrl?: string;
  /** ICP 备案号, linked to the MIIT query page in a new tab. */
  icp?: string;
  /** Override the ICP link target. */
  icpUrl?: string;
  /** The "Powered by NoteFlow" credit (theme mark + name) and the © line's
   *  link back to this project; on by default. */
  credit?: boolean;
}

/** Selectable mermaid themes; each has a real dark twin. */
export const MERMAID_THEMES = ['redux-color', 'redux', 'neo', 'default'] as const;
export type MermaidTheme = (typeof MERMAID_THEMES)[number];

export interface MermaidConfig {
  /** Light-mode theme; the build pairs it with its dark twin. Default 'redux-color'. */
  theme?: MermaidTheme;
  /** CSS-colour overrides applied to both modes. */
  themeVariables?: Record<string, string>;
}

/** Rendering-facing site settings (everything a template may read). */
export interface SiteConfig {
  url: string;
  siteName: string;
  lang: string;
  description?: string;
  /** `/posts/{abbrlink}` → the URL of every note. */
  postPattern: string;
  pageSize: { home: number; feed: number };
  /** Also carry each note's whole body in the feed (`content:encoded`). On by
   *  default; a reader then shows whole notes instead of the lead. */
  feedFullText?: boolean;
  /** Mermaid diagram theme. */
  mermaid?: MermaidConfig;
  /** When set, public notes show comments by default; `comments: false` opts out per note. */
  giscus?: GiscusConfig;
  /** Repository URL shown as a GitHub icon in the header; hidden when unset. */
  repoUrl?: string;
  /** Source repository of the notes; page titles gain an edit link into their
   *  file. Hidden when unset. */
  edit?: EditConfig;
  /** Also carry the CSP in a <meta> tag — for hosts that cannot send headers
   *  (GitHub Pages). nginx and serve.ts keep sending theirs. */
  cspMeta?: boolean;
  /** Site footer. Omit for the default footer (copyright + credit). */
  footer?: FooterConfig;
}

/** SiteConfig plus the builder's own paths — relative to the project root,
 *  absolute taken as-is. */
export interface AppConfig extends SiteConfig {
  /** Markdown content root; in real use a separate private repository. */
  contentDir: string;
  /** Build output. */
  outDir: string;
  /** Theme directory (layout, css, fonts, inline scripts). */
  themeDir: string;
  /** Build caches (mermaid prerender, link-card metadata, …). */
  cacheDir: string;
  /** Build manifest, written next to the output for serve/deploy. */
  manifestFile: string;
  /** Old addresses the site still answers: site path or absolute https URL.
   *  Served as a 301 (nginx, preview) and as a forwarding page everywhere. */
  redirects?: Record<string, string>;
  /** Poll-and-reset mirroring of the content repo. Absent: no syncing. */
  sync?: SyncConfig;
  /** Admin login that unlocks the private-enabled tree (dist-private/). */
  auth?: AuthConfig;
  /** Output directory of the private-enabled tree (public + private pages).
   *  Default: `<outDir>-private`. Never served without a valid session. */
  privateOutDir?: string;
  /** Build manifest of the private-enabled tree. Default: `<manifestFile>` with `.private.json`. */
  privateManifestFile?: string;
  /** Build only the public tree, never the private-enabled one. Off by default:
   *  every build writes both trees, and `serve.ts` gates the second behind auth. */
  publicOnly?: boolean;
}

/** Everything a config file may omit. `url` and `siteName` have no default. */
type ConfigDefaults = Omit<AppConfig, 'url' | 'siteName'>;

const DEFAULTS: ConfigDefaults = {
  lang: 'en',
  postPattern: '/posts/{abbrlink}',
  pageSize: { home: 20, feed: 20 },
  contentDir: 'notes',
  outDir: 'dist',
  themeDir: 'themes/default',
  cacheDir: '.cache',
  manifestFile: '.build-manifest.json',
};

/** The neutral site profile, and the personal override that merges on top. */
export const SITE_CONFIG_FILE = 'site.config.mjs';

/** `.mjs` rather than `.ts`: it must load from a bare notes repo with no
 *  package.json declaring a module type. Lives at the content root (the notes
 *  repository), so the settings travel with the content. */
export const LOCAL_CONFIG_FILE = 'site.config.local.mjs';

/** Every key a config file may set; anything else is a typo. A Record over
 *  AppConfig's keys, so adding a field without listing it here is a compile error. */
const CONFIG_KEYS = new Set<string>(
  Object.keys({
    url: true, siteName: true, lang: true, description: true, postPattern: true,
    pageSize: true, feedFullText: true, mermaid: true, giscus: true, repoUrl: true, edit: true, cspMeta: true,
    footer: true, contentDir: true, outDir: true, themeDir: true, cacheDir: true,
    manifestFile: true, redirects: true, sync: true, auth: true,
    privateOutDir: true, privateManifestFile: true, publicOnly: true,
  } satisfies Record<keyof AppConfig, true>),
);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

/** An absolute http(s) URL. The header renders it as an href, so a `javascript:`
 *  or relative value would be a broken or dangerous link. */
function isHttpUrl(v: unknown): boolean {
  if (!nonEmpty(v)) return false;
  try {
    return /^https?:$/.test(new URL(v).protocol);
  } catch {
    return false;
  }
}

/** Import a config module, reject unknown keys, and validate every value it
 *  sets. `label` names the file in every error. */
async function readConfig(file: string, label: string): Promise<Record<string, unknown>> {
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    throw new BuildError(`config file not found: ${label}`);
  }
  // The mtime query defeats ESM's per-URL module cache, so a file edited in
  // place (watch mode, tests) is re-read — and an unchanged file is not.
  const mod = (await import(`${pathToFileURL(file).href}?v=${mtime}`)) as { default?: unknown };
  if (!isObject(mod.default)) throw new BuildError(`${label}: must \`export default { … }\``);
  const cfg = mod.default;
  const unknown = Object.keys(cfg).filter((k) => !CONFIG_KEYS.has(k));
  if (unknown.length) throw new BuildError(`${label}: unknown key ${unknown.map((k) => `'${k}'`).join(', ')}`);
  checkFields(cfg, label);
  return cfg;
}

/** A config error naming the file it came from. A declaration (not an arrow
 *  const) so TypeScript narrows the preceding type guards after the call. */
function bad(origin: string, msg: string): never {
  throw new BuildError(`${origin}: ${msg}`);
}

/** Validate the values a single file sets; omitted keys are defaults. */
function checkFields(cfg: Record<string, unknown>, origin: string): void {
  if (cfg.url !== undefined && !isHttpUrl(cfg.url)) {
    bad(origin, 'url must be an absolute http(s) URL, e.g. https://example.com');
  }
  for (const k of ['siteName', 'lang'] as const) {
    if (cfg[k] !== undefined && !nonEmpty(cfg[k])) bad(origin, `${k} must be a non-empty string`);
  }
  // `~` is never expanded by node; a backslash is not a separator here.
  for (const k of ['contentDir', 'outDir', 'themeDir', 'cacheDir', 'manifestFile', 'privateOutDir', 'privateManifestFile'] as const) {
    if (cfg[k] === undefined) continue;
    if (!nonEmpty(cfg[k])) bad(origin, `${k} must be a non-empty string`);
    const v = cfg[k] as string;
    if (v.startsWith('~')) bad(origin, `${k} must not start with ~ (node never expands it), got ${JSON.stringify(v)}`);
    if (v.includes('\\')) bad(origin, `${k} must use / separators, got ${JSON.stringify(v)}`);
  }
  if (cfg.description !== undefined && typeof cfg.description !== 'string') bad(origin, 'description must be a string');
  if (cfg.postPattern !== undefined && (typeof cfg.postPattern !== 'string' || !cfg.postPattern.includes('{abbrlink}'))) {
    bad(origin, 'postPattern must contain {abbrlink}');
  }
  if (cfg.repoUrl !== undefined && !isHttpUrl(cfg.repoUrl)) bad(origin, 'repoUrl must be an absolute http(s) URL');
  for (const k of ['cspMeta', 'feedFullText', 'publicOnly'] as const) {
    if (cfg[k] !== undefined && typeof cfg[k] !== 'boolean') bad(origin, `${k} must be a boolean`);
  }

  if (cfg.pageSize !== undefined) {
    const size = cfg.pageSize;
    if (!isObject(size)) bad(origin, 'pageSize must be an object { home, feed }');
    for (const k of ['home', 'feed'] as const) {
      if (!Number.isInteger(size[k]) || (size[k] as number) <= 0) bad(origin, `pageSize.${k} must be a positive integer`);
    }
  }
  checkMermaid(cfg.mermaid, origin);
  checkGiscus(cfg.giscus, origin);
  checkEdit(cfg.edit, origin);
  checkFooter(cfg.footer, origin);
  checkSync(cfg.sync, origin);
  for (const problem of authShapeProblems(cfg.auth)) bad(origin, problem);
  for (const problem of redirectShapeProblems(cfg.redirects)) bad(origin, problem);
}

function checkSync(s: unknown, origin: string): void {
  if (s === undefined) return;
  if (!isObject(s)) bad(origin, 'sync must be an object');
  if (!nonEmpty(s.remote)) bad(origin, 'sync.remote must be a non-empty git remote URL');
  if (s.branch !== undefined && !nonEmpty(s.branch)) bad(origin, 'sync.branch must be a non-empty string');
  if (s.intervalSec !== undefined && (!Number.isFinite(s.intervalSec) || (s.intervalSec as number) < 2)) {
    bad(origin, 'sync.intervalSec must be a number of seconds >= 2');
  }
  if (s.proxy !== undefined && typeof s.proxy !== 'string') bad(origin, 'sync.proxy must be a proxy URL string (or "" to disable inherited proxies)');
  if (s.webhookSecret !== undefined && !nonEmpty(s.webhookSecret)) bad(origin, 'sync.webhookSecret must be a non-empty string (omit it to disable the webhook endpoint)');
}

/** #rgb, #rrggbb, rgb()/rgba() or a colour name; `url(...)` stays out. */
const MERMAID_COLOR = /^(#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)|[a-z]{3,24})$/i;

function checkMermaid(m: unknown, origin: string): void {
  if (m === undefined) return;
  if (!isObject(m)) bad(origin, 'mermaid must be an object');
  if (m.theme !== undefined && !MERMAID_THEMES.includes(m.theme as MermaidTheme)) {
    bad(origin, `mermaid.theme must be one of ${MERMAID_THEMES.join(', ')}`);
  }
  if (m.themeVariables !== undefined) {
    if (!isObject(m.themeVariables)) bad(origin, 'mermaid.themeVariables must be an object of colour strings');
    for (const [k, v] of Object.entries(m.themeVariables)) {
      if (k === 'fontFamily') bad(origin, 'mermaid.themeVariables.fontFamily is set from the theme; override the theme font instead');
      if (typeof v !== 'string' || !MERMAID_COLOR.test(v.trim())) {
        bad(origin, `mermaid.themeVariables.${k} must be a CSS colour, got ${JSON.stringify(v)}`);
      }
    }
  }
}

function checkGiscus(g: unknown, origin: string): void {
  if (g === undefined) return;
  if (!isObject(g)) bad(origin, 'giscus must be an object');
  if (!nonEmpty(g.repo) || !nonEmpty(g.repoId)) bad(origin, 'giscus needs at least { repo, repoId } string fields');
  for (const k of ['category', 'categoryId', 'lang'] as const) {
    if (g[k] !== undefined && !nonEmpty(g[k])) bad(origin, `giscus.${k} must be a non-empty string`);
  }
  if (g.reactionsEnabled !== undefined && typeof g.reactionsEnabled !== 'boolean') {
    bad(origin, 'giscus.reactionsEnabled must be a boolean');
  }
  if (g.inputPosition !== undefined && g.inputPosition !== 'top' && g.inputPosition !== 'bottom') {
    bad(origin, "giscus.inputPosition must be 'top' or 'bottom'");
  }
}

function checkEdit(e: unknown, origin: string): void {
  if (e === undefined) return;
  if (!isObject(e)) bad(origin, 'edit must be an object');
  if (!isHttpUrl(e.repoUrl)) bad(origin, 'edit.repoUrl must be an absolute http(s) URL');
  const repo = new URL(String(e.repoUrl));
  // editUrlOf concatenates onto repoUrl; a ?query or #hash would land after the
  // file path and silently point at the wrong page.
  if (repo.search || repo.hash) bad(origin, 'edit.repoUrl must not carry a query string or fragment');
  if (e.branch !== undefined && !nonEmpty(e.branch)) bad(origin, 'edit.branch must be a non-empty string');
  if (e.provider !== undefined && !EDIT_PROVIDERS.includes(e.provider as EditProvider)) {
    bad(origin, `edit.provider must be one of ${EDIT_PROVIDERS.join(', ')}`);
  }
  const root = e.root;
  if (
    root !== undefined &&
    (typeof root !== 'string' ||
      (root !== '' &&
        (root.startsWith('/') || root.endsWith('/') || root.includes('\\') ||
          root.split('/').some((s) => !s || s === '.' || s === '..'))))
  ) {
    bad(origin, "edit.root must be a repo-relative path like 'docs' ('' when the content dir is the repo root)");
  }
}

/** A footer href: a site path or an absolute http(s)/mailto/tel URL. `//host`
 *  is protocol-relative, so the leading-slash check cannot be naive. */
function checkFooterHref(href: unknown, key: string, origin: string): void {
  const ok = nonEmpty(href) && !/^\/(?:\/|\\|\/\\|\\)/.test(href) && (href.startsWith('/') || /^(https?:\/\/|mailto:|tel:)/i.test(href));
  if (!ok) bad(origin, `${key} must start with / , http(s)://, mailto: or tel:`);
}

function checkFooter(f: unknown, origin: string): void {
  if (f === undefined) return;
  if (!isObject(f)) bad(origin, 'footer must be an object');
  for (const k of ['copyright', 'author', 'icp'] as const) {
    if (f[k] !== undefined && !nonEmpty(f[k])) bad(origin, `footer.${k} must be a non-empty string`);
  }
  if (f.since !== undefined && (!Number.isInteger(f.since) || (f.since as number) < 1900)) {
    bad(origin, 'footer.since must be a four-digit year');
  }
  for (const k of ['copyrightUrl', 'authorUrl', 'icpUrl'] as const) {
    if (f[k] !== undefined) checkFooterHref(f[k], `footer.${k}`, origin);
  }
  if (f.credit !== undefined && typeof f.credit !== 'boolean') bad(origin, 'footer.credit must be a boolean');
}

/** Sync settings from the environment. A container must arm its mirror before
 *  the clone it follows (and the clone's site.config.local.mjs) exists; the
 *  NOTEFLOW_SYNC_* variables override the config files, and NOTEFLOW_SYNC_REMOTE
 *  alone enables sync. */
function envSync(cfgSync: unknown): unknown {
  const env = process.env;
  const remote = env.NOTEFLOW_SYNC_REMOTE?.trim();
  const branch = env.NOTEFLOW_SYNC_BRANCH?.trim();
  const intervalSec = env.NOTEFLOW_SYNC_INTERVAL_SEC?.trim();
  const proxy = env.NOTEFLOW_SYNC_PROXY;
  const webhookSecret = env.NOTEFLOW_SYNC_WEBHOOK_SECRET?.trim();
  if (!remote && !branch && !intervalSec && proxy === undefined && !webhookSecret) return cfgSync;
  const out: Record<string, unknown> = isObject(cfgSync) ? { ...cfgSync } : {};
  if (remote) out.remote = remote;
  if (branch) out.branch = branch;
  if (intervalSec) {
    const sec = Number(intervalSec);
    if (!Number.isFinite(sec) || sec < 2) {
      throw new BuildError('NOTEFLOW_SYNC_INTERVAL_SEC must be a number of seconds >= 2');
    }
    out.intervalSec = sec;
  }
  if (proxy !== undefined) out.proxy = proxy;
  if (webhookSecret) out.webhookSecret = webhookSecret;
  if (!nonEmpty(out.remote)) {
    throw new BuildError('sync.remote must also be set when other NOTEFLOW_SYNC_* variables are set');
  }
  checkSync(out, 'NOTEFLOW_SYNC_*');
  return out;
}

/** Load site.config.mjs plus the personal override at the content root.
 *  With `file` (--config) the profile replaces the whole stack: CI and docs
 *  never see a developer's personal values. */
export async function loadConfig(
  file?: string,
  contentDir?: string,
  root: string = ROOT,
): Promise<AppConfig> {
  const baseLabel = file ? path.relative(process.cwd(), file) || file : SITE_CONFIG_FILE;
  const base = await readConfig(file ?? path.join(root, SITE_CONFIG_FILE), baseLabel);
  let merged: Record<string, unknown> = { ...DEFAULTS, ...base };
  if (!file) {
    const local = path.resolve(root, contentDir ?? String(base.contentDir ?? DEFAULTS.contentDir), LOCAL_CONFIG_FILE);
    if (fs.existsSync(local)) {
      const over = await readConfig(local, LOCAL_CONFIG_FILE);
      // The file lives inside the content tree; re-pointing contentDir would
      // move the build while the file keeps being read from the old tree.
      if (over.contentDir !== undefined) bad(LOCAL_CONFIG_FILE, 'cannot set contentDir (the file lives inside the content tree)');
      merged = { ...merged, ...over };
    }
  }
  for (const k of ['url', 'siteName'] as const) {
    if (merged[k] === undefined) throw new BuildError(`${baseLabel}: ${k} is required`);
  }
  merged.sync = envSync(merged.sync);
  if (merged.sync !== undefined) {
    merged.sync = { branch: 'master', intervalSec: 15, ...(merged.sync as Record<string, unknown>) };
  }
  return merged as unknown as AppConfig;
}

/** Where a build or a clean reads from and writes to. */
export interface SitePaths {
  cfg: AppConfig;
  content: string;
  dist: string;
  cache: string;
  themeDir: string;
  manifestFile: string;
  /** The private-enabled tree (public + private pages) and its manifest. */
  privateDist: string;
  privateManifestFile: string;
}

/** The private tree's manifest next to the public one: `x.json` → `x.private.json`. */
export function privateManifestOf(manifestFile: string): string {
  return /\.json$/i.test(manifestFile) ? manifestFile.replace(/\.json$/i, '.private.json') : manifestFile + '.private.json';
}

/** The public/private trees and manifests must never overlap. Shared by build
 *  and clean, before either writes or deletes anything. */
export function assertSeparateOutputs(paths: Pick<SitePaths, 'dist' | 'privateDist' | 'manifestFile' | 'privateManifestFile'>): void {
  const dist = realPath(paths.dist);
  const privateDist = realPath(paths.privateDist);
  if (underPath(dist, privateDist) || underPath(privateDist, dist)) {
    throw new BuildError(`privateOutDir (${paths.privateDist}) must be separate from outDir (${paths.dist}): one cannot contain the other`);
  }
  if (realPath(paths.manifestFile) === realPath(paths.privateManifestFile)) {
    throw new BuildError(`privateManifestFile (${paths.privateManifestFile}) must differ from manifestFile (${paths.manifestFile}): the private tree would overwrite the public manifest`);
  }
}

/** The config the command line selects, and the directories it names unless a
 *  flag overrides them. The build and clean resolve them here, not each on its
 *  own: what one writes is what the other removes. */
export async function sitePaths(args: CliArgs, root: string = ROOT): Promise<SitePaths> {
  const content = typeof args.content === 'string' ? argPath('--content', args.content, root) : undefined;
  const cfg = await loadConfig(typeof args.config === 'string' ? argPath('--config', args.config, root) : undefined, content);
  const at = (flag: string, value: unknown, configured: string): string =>
    value !== undefined ? argPath(flag, String(value), root) : path.resolve(root, configured);
  const dist = at('--out', args.out, cfg.outDir);
  const manifestFile = at('--manifest', args.manifest, cfg.manifestFile);
  // An internal pass (buildSite's private-enabled tree) resolves outDir as the
  // private tree itself, so no second directory is derived or checked.
  const privatePass = args['private-pass'] === true;
  const privateDist = privatePass
    ? dist
    : args['private-out'] !== undefined
      ? argPath('--private-out', String(args['private-out']), root)
      : cfg.privateOutDir !== undefined
        ? path.resolve(root, cfg.privateOutDir)
        : dist + '-private';
  const privateManifestFile = privatePass
    ? manifestFile
    : args['private-manifest'] !== undefined
      ? argPath('--private-manifest', String(args['private-manifest']), root)
      : cfg.privateManifestFile !== undefined
        ? path.resolve(root, cfg.privateManifestFile)
        : privateManifestOf(manifestFile);
  return {
    cfg,
    content: content ?? path.resolve(root, cfg.contentDir),
    dist,
    cache: path.resolve(root, cfg.cacheDir),
    themeDir: path.resolve(root, cfg.themeDir),
    manifestFile,
    privateDist,
    privateManifestFile,
  };
}

/** The site's own host:port, as the link policy compares against. `url` was
 *  validated in loadConfig, so a bad value can only arrive from a hand-built
 *  config in tests. */
export function siteHostOf(siteUrl: string): string {
  try {
    return new URL(siteUrl).host;
  } catch {
    throw new BuildError(`url is not a valid absolute URL: ${siteUrl}`);
  }
}

/** The URL path prefix every emitted URL carries, from `url`'s pathname (a
 *  GitHub Pages project site has one). '' for root; dist/ stays unprefixed. */
export function basePathOf(siteUrl: string): string {
  const pathname = new URL(siteUrl).pathname.replace(/\/+$/, '');
  return pathname === '/' ? '' : pathname;
}

/** A site-root-relative path (`/posts/x`) as it appears in hrefs. */
export function siteUrlOf(siteUrl: string, p: string): string {
  return basePathOf(siteUrl) + (p.startsWith('/') ? p : `/${p}`);
}

/** Inverse of siteUrlOf. Fail-closed: without the prefix a link 404s in production. */
export function siteRelOf(siteUrl: string, href: string): string {
  const base = basePathOf(siteUrl);
  if (!base) return href;
  if (href === base) return '/';
  if (href.startsWith(base + '/')) return href.slice(base.length);
  throw new BuildError(`URL is missing the site's base path ${base}: ${href}`);
}

/** Third-party video players a note may embed. Any iframe in the output must
 *  point at one of these or at the comments widget; the output audit enforces
 *  it, and the CSP's frame-src lists them. */
export const EMBED_ORIGINS = ['https://player.bilibili.com', 'https://www.youtube-nocookie.com'] as const;

/** Off-site media origins allowed by the build, output audit and CSP. */
export const MEDIA_ORIGINS = ['https://dict.youdao.com'] as const;

export function allowsMedia(src: string): boolean {
  try {
    return MEDIA_ORIGINS.includes(new URL(src).origin as typeof MEDIA_ORIGINS[number]);
  } catch {
    return false;
  }
}

/** Origins the site may iframe: the comments widget (when configured) plus the
 *  video embed hosts. `'none'` only when nothing at all is allowed. */
export function frameOriginsOf(cfg: { giscus?: GiscusConfig }): string[] {
  return [...(cfg.giscus ? ['https://giscus.app'] : []), ...EMBED_ORIGINS];
}

export function frameSrcOf(cfg: { giscus?: GiscusConfig }): string {
  const origins = frameOriginsOf(cfg);
  return origins.length ? origins.join(' ') : "'none'";
}

const EDIT_ROUTES: Record<EditProvider, string> = {
  gitea: '/_edit/',
  github: '/edit/',
  gitlab: '/-/edit/',
};

/** Encode each segment so '/' survives as a separator. */
const encPath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');

/** The forge edit page for a file relative to the content root; `edit.root`
 *  prefixes where that root sits in the repository. */
export function editUrlOf(cfg: { edit?: EditConfig }, srcRel: string): string | null {
  const e = cfg.edit;
  if (!e) return null;
  const repo = e.repoUrl.replace(/\/+$/, '');
  const branch = e.branch?.trim() || 'main';
  const file = [e.root, srcRel]
    .filter((p): p is string => !!p && p.trim() !== '')
    .map((p) => encPath(p.replace(/^\/+|\/+$/g, '')))
    .join('/');
  return `${repo}${EDIT_ROUTES[e.provider ?? 'gitea']}${encPath(branch)}/${file}`;
}

/** Resolve against the project root; an absolute segment wins (path.join
 *  would mis-join it into the repo). */
export function repoPath(...rel: string[]): string {
  return path.resolve(ROOT, ...rel);
}
