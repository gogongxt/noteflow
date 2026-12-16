import fs from 'node:fs';
import path from 'node:path';
import { BuildError, log, toPosix } from '../core/util.ts';

export const SORT_FILE = 'sort.txt';
/** Inside a directory, `index.md` is that directory's own page. */
export const PAGE_FILE = 'index.md';

export interface ParsedNode {
  name: string;
  relPath: string;
  /** The node's page file: `<dir>/index.md` for a directory, `<name>.md` for a leaf. */
  pagePath: string | null;
  /** The directory behind the node; null for a leaf page. */
  dirPath: string | null;
  children: ParsedNode[];
}

/** Where a node's page file sits, relative to the content root. The on-disk name
 *  wins, so an `Index.md` written on a case-sensitive volume reports itself. */
export function pageRelOf(node: Pick<ParsedNode, 'relPath' | 'dirPath' | 'pagePath'>): string {
  if (!node.dirPath) return `${node.relPath}.md`;
  return `${node.relPath}/${node.pagePath ? path.basename(node.pagePath) : PAGE_FILE}`;
}

interface NodeShape {
  dir: boolean;
  md: boolean;
  /** On-disk names. Keys are NFC for comparison and URLs; a macOS (NFD)
   *  volume needs the original bytes to open the file. */
  dirName?: string;
  mdName?: string;
}

/** The directory's own page on disk, in whatever case it was written, or null.
 *  Two files that fold to `index.md` (only possible on a case-sensitive volume)
 *  are ambiguous and refused. */
export function pageFileOf(absDir: string): string | null {
  const hits = fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.normalize('NFC').toLowerCase() === PAGE_FILE);
  if (hits.length > 1) {
    throw new BuildError(`${toPosix(absDir)}: several files differ only by case but all name the directory's page (${hits.map((e) => e.name).join(', ')})`);
  }
  return hits.length ? path.join(absDir, hits[0].name.normalize('NFC')) : null;
}

const COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

function readSortList(dir: string): string[] {
  const file = path.join(dir, SORT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.normalize('NFC'));
}

/** Child nodes of `dir`: every visible subdirectory, plus every visible `<name>.md`
 *  as a leaf page. `index.md` is the directory's own page, not a child. */
export function collectNodes(dir: string, relDir = ''): Map<string, NodeShape> {
  const nodes = new Map<string, NodeShape>();
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = e.name.normalize('NFC');
    if (name.startsWith('.') || name.startsWith('_')) continue;
    if (e.isSymbolicLink()) {
      throw new BuildError(`symbolic links are not allowed in the content tree: ${toPosix(path.join(relDir, e.name))}`);
    }
    if (e.isDirectory()) {
      const cur = nodes.get(name) ?? { dir: false, md: false };
      if (cur.dir && cur.dirName !== e.name) normalizeCollision(relDir, cur.dirName!, e.name);
      cur.dir = true;
      cur.dirName = e.name;
      nodes.set(name, cur);
    } else if (e.isFile()) {
      // The directory's own page is recognised whatever its case: on a
      // case-insensitive volume `Index.md` IS `index.md`, and the two must not
      // become a leaf and a page of the same directory.
      if (!name.endsWith('.md') || name.toLowerCase() === PAGE_FILE) continue; // sort.txt, attachments
      const base = name.slice(0, -3);
      if (!base) continue; // a file literally named ".md"
      const cur = nodes.get(base) ?? { dir: false, md: false };
      if (cur.md && cur.mdName !== e.name) normalizeCollision(relDir, cur.mdName!, e.name);
      cur.md = true;
      cur.mdName = e.name;
      nodes.set(base, cur);
    } else {
      throw new BuildError(`non-regular file in the content tree: ${toPosix(path.join(relDir, e.name))}`);
    }
  }
  return nodes;
}

function normalizeCollision(relDir: string, a: string, b: string): never {
  throw new BuildError(
    `nodes differing only by Unicode normalization in the same directory: ${toPosix(path.join(relDir, a))} and ${toPosix(path.join(relDir, b))}`,
  );
}

export function assertNoCaseCollision(nodes: Map<string, unknown>, relDir: string): void {
  const seen = new Map<string, string>();
  for (const name of nodes.keys()) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new BuildError(
        `nodes differing only by case in the same directory: ${toPosix(path.join(relDir, seen.get(key)!))} and ${toPosix(path.join(relDir, name))}`,
      );
    }
    seen.set(key, name);
  }
}

function sortChildren(nodes: Map<string, unknown>, declared: string[], relDir: string): string[] {
  const names = new Set(nodes.keys());
  const ordered: string[] = [];
  const declaredSet = new Set<string>();
  for (const raw of declared) {
    // A node is named without its extension, but `x.md` is a natural way to
    // write a leaf's line; accept it unless a directory is called `x.md`.
    const bare = raw.replace(/\.md$/i, '');
    const name = names.has(raw) ? raw : names.has(bare) ? bare : raw;
    if (names.has(name)) {
      declaredSet.add(name);
      if (!ordered.includes(name)) ordered.push(name);
    } else {
      log.warn(`[sort] ${toPosix(relDir) || '.'}/sort.txt declares a node that does not exist: ${raw}`);
    }
  }
  const rest = [...names].filter((n) => !declaredSet.has(n)).sort(COLLATOR.compare);
  return [...ordered, ...rest];
}

interface ScanResult {
  root: ParsedNode;
  realRoot: string;
}

export function scanTree(contentRoot: string): ScanResult {
  const realRoot = fs.realpathSync(contentRoot);
  const root: ParsedNode = { name: '', relPath: '', pagePath: null, dirPath: realRoot, children: [] };
  buildNode(root, realRoot, '');
  return { root, realRoot };
}

function buildNode(node: ParsedNode, absDir: string, relDir: string): void {
  const nodes = collectNodes(absDir, relDir);
  assertNoCaseCollision(nodes, relDir);
  const declared = readSortList(absDir);
  for (const name of sortChildren(nodes, declared, relDir)) {
    const shape = nodes.get(name)!;
    const rel = toPosix(path.join(relDir, name));
    if (shape.dir && shape.md) {
      throw new BuildError(`${rel}: both ${name}.md and ${name}/ exist — a page and a directory cannot share a name. Move the page to ${rel}/index.md`);
    }
    if (!shape.dir) {
      node.children.push({ name, relPath: rel, pagePath: path.join(absDir, shape.mdName!), dirPath: null, children: [] });
      continue;
    }
    const dirPath = fs.realpathSync(path.join(absDir, shape.dirName!));
    const child: ParsedNode = {
      name,
      relPath: rel,
      pagePath: pageFileOf(dirPath),
      dirPath,
      children: [],
    };
    node.children.push(child);
    buildNode(child, dirPath, rel);
  }
}

export const RESERVED_ROOT = new Set(['archives', 'tags', 'feed.xml', 'sitemap.xml', '404.html', 'robots.txt', 'login', 'logout']);

export function assertReserved(root: ParsedNode): void {
  for (const child of root.children) {
    // A leaf is keyed by its extension-stripped name, so `archives.md` and an
    // `archives/` directory both collide here.
    if (RESERVED_ROOT.has(child.name.toLowerCase())) {
      throw new BuildError(`root-level node name collides with a builder fixed route: ${child.name}`);
    }
  }
}
