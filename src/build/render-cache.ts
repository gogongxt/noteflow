// Per-page cache for the expensive half of the build: pandoc conversion plus
// the body HTML pass. The entry is keyed on everything those two steps read, so
// a stale entry is impossible rather than merely unlikely.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hashFile8, toPosix, walkFiles } from '../core/util.ts';
import { resolveAsset, type PinnedAsset } from '../render/attachments.ts';
import type { Page, TocItem } from '../core/types.ts';
import type { BrokenLink } from '../render/postprocess-types.ts';

export interface CachedRender {
  html: string;
  toc: TocItem[];
  /** Hrefs of the pages the body links to (the link graph). */
  links: string[];
  /** The page's own inline style/script bytes, for the CSP hash set. */
  csp: { styles: string[]; scripts: string[] };
  assets: PinnedAsset[];
  cover: string | null;
  broken: BrokenLink[];
  warnings: string[];
  privateWarns: string[];
}

const VERSION = 'r4'; // r4: build-time chrome text comes from site.lang

function isRender(r: CachedRender | undefined): r is CachedRender {
  return (
    !!r &&
    typeof r.html === 'string' &&
    Array.isArray(r.toc) &&
    Array.isArray(r.links) &&
    Array.isArray(r.csp?.styles) &&
    Array.isArray(r.csp?.scripts) &&
    Array.isArray(r.assets) &&
    (typeof r.cover === 'string' || r.cover === null) &&
    Array.isArray(r.broken) &&
    Array.isArray(r.warnings) &&
    Array.isArray(r.privateWarns)
  );
}

/** What every page's conversion depends on, hashed once per build. The source
 *  tree rides in whole: any edit to the renderer invalidates all entries, which
 *  costs one full rebuild and needs no revision constant kept in sync.
 *  `versions` covers the libraries whose output the sanitizer and DOM pass
 *  produce: they can change the bytes without a byte of `src/` changing. */
export function renderCacheRoot(opts: {
  pandocVersion: string;
  versions?: { sanitizeHtml: string; parse5: string };
  urlMap: ReadonlyMap<string, string>;
  privateRels: Iterable<string>;
  basePath: string;
  siteHost: string;
  allowPrivateAssets: boolean;
  /** The interface's text the per-page pass folds into the body; a language
   *  switch must not reuse English chrome. */
  strings?: Record<string, string>;
  /** The real content root: the same abbrlink under a different tree renders
   *  different bytes. */
  contentRoot: string;
  /** Directories whose every file the two cached steps read. */
  srcDirs: string[];
  /** External image sizes the pass folds into <img width> (image-size.ts). */
  imageSizes?: Record<string, { width: number; height: number }>;
}): string {
  const h = crypto.createHash('sha256');
  h.update(VERSION);
  h.update('\0');
  h.update(opts.pandocVersion);
  h.update('\0');
  if (opts.versions) h.update(`${opts.versions.sanitizeHtml}\0${opts.versions.parse5}\0`);
  for (const [rel, href] of [...opts.urlMap].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    h.update(rel);
    h.update('\0');
    h.update(href);
    h.update('\0');
  }
  h.update('\0');
  for (const rel of [...opts.privateRels].sort()) h.update(rel + '\0');
  h.update('\0');
  h.update(opts.basePath);
  h.update('\0');
  h.update(opts.siteHost);
  h.update('\0');
  h.update(String(opts.allowPrivateAssets));
  h.update('\0');
  if (opts.strings) h.update(JSON.stringify(opts.strings));
  h.update('\0');
  h.update(opts.contentRoot);
  h.update('\0');
  for (const dir of opts.srcDirs) {
    for (const abs of walkFiles(dir)) {
      h.update(toPosix(path.relative(dir, abs)));
      h.update('\0');
      h.update(fs.readFileSync(abs));
      h.update('\0');
    }
  }
  if (opts.imageSizes) {
    for (const [url, s] of Object.entries(opts.imageSizes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      h.update(url);
      h.update(`\0${s.width}x${s.height}\0`);
    }
  }
  return h.digest('hex');
}

export class RenderCache {
  private readonly dir: string;
  private readonly root: string;
  private readonly write: boolean;
  /** False for --no-render-cache: existing entries are ignored, not deleted. */
  private readonly read: boolean;
  private readonly contentRoot: string;
  /** What `[[Title]]` links resolve against. Only pages whose Markdown holds
   *  `[[` are keyed on it, so an added or renamed note re-converts those alone —
   *  but does re-convert them: a cached page must not hide a link that stopped
   *  resolving. */
  private readonly titles: string;
  private readonly live = new Set<string>();
  /** Entries carry the build digest in their name: the docs profile and the
   *  personal build share `cacheDir`, and neither prune() may delete the
   *  other's work. */
  private readonly ns: string;
  private reused = 0;
  private converted = 0;
  private seq = 0;

  constructor({
    dir, root, write, read = true, contentRoot, titles = '',
  }: { dir: string; root: string; write: boolean; read?: boolean; contentRoot: string; titles?: string }) {
    this.dir = dir;
    this.root = root;
    this.write = write;
    this.read = read;
    this.contentRoot = contentRoot;
    this.titles = titles;
    this.ns = root.slice(0, 16);
  }

  /** The worker's final outcome for one page, counted once per page. */
  note(reused: boolean): void {
    if (reused) this.reused++;
    else this.converted++;
  }

  /** The recorded files still resolve and their bytes are unchanged, else the
   *  rendered URLs would point at a file `writeMissing` cannot reproduce. An
   *  attachment that vanished between builds fails here (rather than anywhere
   *  else) and the page re-converts to a clean, named error. The bytes are
   *  re-hashed, not trusted from size+mtime: an edit that preserves both
   *  (cp -p, rsync -a, touch -r) would otherwise pin a URL whose embedded hash
   *  no longer matches its content. */
  private intact(render: CachedRender): boolean {
    for (const a of render.assets) {
      let abs: string;
      let st: fs.Stats;
      try {
        abs = resolveAsset(this.contentRoot, a.srcRel);
        st = fs.statSync(abs);
      } catch {
        return false; // gone or unreadable now; a hit must not survive a vanished file
      }
      if (st.size !== a.size) return false;
      if (hashFile8(abs) !== a.hash) return false;
    }
    return true;
  }

  private keyOf(page: Page): string {
    const h = crypto.createHash('sha256').update(this.root).update('\0').update(page.relPath).update('\0').update(page.abbrlink).update('\0').update(page.content);
    if (page.content.includes('[[')) h.update('\0').update(this.titles);
    return h.digest('hex');
  }

  private fileOf(page: Page): string {
    return path.join(this.dir, `${this.ns}-${page.abbrlink}.json`);
  }

  /** Returns the entry only when it was written for exactly this page state. */
  get(page: Page): CachedRender | null {
    this.live.add(page.abbrlink);
    if (!this.read) return null;
    let raw: string;
    try {
      raw = fs.readFileSync(this.fileOf(page), 'utf8');
    } catch {
      return null;
    }
    try {
      const entry = JSON.parse(raw) as { key?: string; render?: CachedRender };
      if (entry.key !== this.keyOf(page) || !isRender(entry.render) || !this.intact(entry.render)) return null;
      return entry.render;
    } catch {
      return null;
    }
  }

  /** A miss is never fatal: two builds may share this directory, so an entry
   *  can vanish between the read and the rename, or a parallel build may finalize
   *  the destination first. A lost write only costs one re-conversion. */
  put(page: Page, render: CachedRender): void {
    if (!this.write) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const dest = this.fileOf(page);
    const tmp = `${dest}.${process.pid}-${this.seq++}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ key: this.keyOf(page), render }));
      fs.renameSync(tmp, dest);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Drop entries for pages that are gone or private now. */
  prune(): void {
    if (!this.write) return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      // A temp file from a concurrent build: its own put() will rename or drop it.
      if (name.endsWith('.tmp')) continue;
      if (!name.startsWith(`${this.ns}-`) || !name.endsWith('.json')) continue;
      if (this.live.has(name.slice(this.ns.length + 1, -5))) continue;
      fs.rmSync(path.join(this.dir, name), { force: true });
    }
  }

  report(): void {
    if (!this.reused && !this.converted) return;
    const total = this.reused + this.converted;
    process.stdout.write(`  render cache: ${this.reused} of ${total} pages reused${this.read ? '' : ' (disabled)'}\n`);
  }
}