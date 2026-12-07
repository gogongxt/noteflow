// Visibility: published by default. A directory's `index.md` may carry
// `public: false` to seal that directory and everything below it; a page with
// no `public` publishes. `public: true` is allowed and redundant. A directory
// without `index.md` is a bare grouping node: it has no page and does not switch.
import fs from 'node:fs';
import path from 'node:path';
import { BuildError, datePart, nfc, toPosix } from '../core/util.ts';
import { PAGE_FILE, pageFileOf, pageRelOf } from './scan.ts';
import { parseNote, readAbbrlink, splitSource } from './frontmatter.ts';
import { rawDateString } from './abbrlink.ts';
import type { Frontmatter, NodeState, Page, ParsedNode, PrivateItem, SidebarItem, TreeNode } from '../core/types.ts';

/** What a node hands its children: `gate` off means a `public: false` above
 *  has sealed this branch. */
export interface Scope {
  gate: boolean;
}

const ROOT_SCOPE: Scope = { gate: true };

/** A YAML boolean or its bare quoted spelling (`"true"`, `"FALSE"`). */
function boolOf(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return undefined;
}

/** The flag a frontmatter field declares: undefined when absent. A misspelling
 *  (`yes`, `1`, …) fails the build rather than being guessed at. */
function declared(value: unknown, field: string, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  const flag = boolOf(value);
  if (flag === undefined) throw new BuildError(`${label}: frontmatter field ${field} must be a YAML boolean (true/false), got ${JSON.stringify(value)}`);
  return flag;
}

function readNote(file: string, label: string): { data: Frontmatter; content: string } {
  const parsed = parseNote(fs.readFileSync(file, 'utf8'));
  if (parsed.error) throw new BuildError(`${label}: ${parsed.error}`);
  return { data: parsed.data ?? {}, content: parsed.content };
}

/** One node's visibility, and the scope it hands down. Everything publishes
 *  unless a `public: false` (on this node or an ancestor) seals it. A bare
 *  directory passes the scope through untouched. */
function step(scope: Scope, own: boolean | undefined): { isPublic: boolean; sealed: boolean; scope: Scope } {
  const sealed = !scope.gate || own === false;
  const isPublic = !sealed;
  return { isPublic, sealed, scope: { gate: isPublic } };
}

interface ResolveResult {
  root: TreeNode;
  pages: Page[];
  privateItems: PrivateItem[];
}

export function resolveTree(parsedRoot: ParsedNode): ResolveResult {
  const privateItems: PrivateItem[] = [];
  const root = parsedRoot as TreeNode;
  root.state = emptyState();
  root.isPublic = true;
  for (const child of root.children) visit(child as TreeNode, ROOT_SCOPE);
  root.hasPublicContent = root.children.some((c) => (c as TreeNode).hasPublicContent);

  const pages: Page[] = [];
  for (const child of root.children) collect(child as TreeNode, pages);
  return { root, pages, privateItems };

  function visit(node: TreeNode, scope: Scope): void {
    const label = pageRelOf(node);

    let data: Frontmatter = {};
    let raw = '';
    let content = '';
    let title = node.name;
    let abbrlink: string | null = null;
    let date: string | null = null;
    let updated: string | null = null;
    let own: boolean | undefined;

    if (node.pagePath) {
      raw = fs.readFileSync(node.pagePath, 'utf8');
      const parsed = parseNote(raw);
      if (parsed.error) throw new BuildError(`${label}: ${parsed.error}`);
      data = parsed.data ?? {};
      content = parsed.content;
      if (data.title != null) title = nfc(String(data.title));
      abbrlink = readAbbrlink(data);
      const src = splitSource(raw);
      date = checkDate(rawDateString(src.yaml, data), label);
      updated = normalizeUpdated(rawDateString(src.yaml, data, 'updated'), data, label);
      own = declared(data.public, 'public', label);
    }

    const { isPublic, scope: below } = step(scope, own);

    node.state = {
      title,
      date,
      tags: normalizeTags(data.tags),
      description: data.description == null ? null : String(data.description),
      summary: normalizeSummary(data.summary, label),
      updated,
      abbrlink,
      content,
      raw,
      data,
    };
    node.isPublic = isPublic;

    // The directory that seals the branch is recorded once; its relPath already
    // prefixes every private child, attachments included.
    if (!isPublic && (node.pagePath || scope.gate /* the seal starts here */)) {
      privateItems.push({ kind: node.pagePath ? 'page' : 'dir', absPath: node.pagePath ?? node.dirPath!, relPath: node.relPath, title, abbrlink });
    }

    for (const child of node.children) visit(child as TreeNode, below);

    node.hasPublicContent = (!!node.pagePath && isPublic) || node.children.some((c) => c.hasPublicContent);
  }
}

function collect(node: TreeNode, out: Page[]): void {
  if (!node.hasPublicContent) return;
  const st = node.state;
  if (node.pagePath && node.isPublic) {
    out.push({
      node,
      relPath: node.relPath,
      title: st.title,
      date: st.date,
      updated: st.updated,
      tags: st.tags,
      description: st.description,
      summary: st.summary,
      abbrlink: st.abbrlink ?? '',
      href: '',
      html: '',
      toc: [],
      // Absent field means enabled; a wrong type fails the build rather than silently loosening.
      comments: st.data.comments == null || declared(st.data.comments, 'comments', pageRelOf(node)) === true,
      childPages: [],
      diagrams: false,
      cover: null,
      links: [],
      backlinks: [],
      content: st.content,
      raw: st.raw,
      data: st.data,
    });
  }
  for (const c of node.children) collect(c as TreeNode, out);
}

/** The node's public child pages, depth-first. A grouping node (no `index.md`)
 *  has no page to carry its children, so it is transparent: its pages surface
 *  on the nearest page-owning ancestor. A child with its own page is one card
 *  and is never expanded — its children stay off this list. */
export function collectChildPages(node: TreeNode, pageByNode: Map<TreeNode, Page>): Page[] {
  const out: Page[] = [];
  const visit = (n: TreeNode): void => {
    for (const c of n.children) {
      if (!c.hasPublicContent) continue;
      const page = c.pagePath ? pageByNode.get(c) : undefined;
      if (page) out.push(page);
      else visit(c);
    }
  };
  visit(node);
  return out;
}

/** A file's `public` flag. */
function flagAt(file: string, label: string): boolean | undefined {
  return fs.existsSync(file) ? declared(readNote(file, label).data.public, 'public', label) : undefined;
}

/** What a node created in `absDir` would inherit. Only ancestors that exist
 *  count. */
function scopeAt(contentRoot: string, absDir: string): Scope {
  const rel = toPosix(path.relative(contentRoot, absDir));
  if (rel.startsWith('..')) return ROOT_SCOPE;
  let scope = ROOT_SCOPE;
  let dir = contentRoot;
  for (const name of rel.split('/')) {
    if (!name) break;
    dir = path.join(dir, name);
    if (!fs.existsSync(dir)) break;
    const page = pageFileOf(dir);
    const label = `${toPosix(path.relative(contentRoot, dir))}/${page ? path.basename(page) : PAGE_FILE}`;
    scope = step(scope, page ? flagAt(page, label) : undefined).scope;
  }
  return scope;
}

/** What the build would do with a page placed in `absDir` carrying `own`. */
export function pageAt(contentRoot: string, absDir: string, own?: boolean): { isPublic: boolean; sealed: boolean; scope: Scope } {
  return step(scopeAt(contentRoot, absDir), own);
}

/** The content root has no page of its own, so a root-level `index.md` is
 *  ignored whatever it says — a top-level article is `<name>.md`, a sealed
 *  directory has its own `index.md`. */
export function rootHasIndex(contentRoot: string): boolean {
  return pageFileOf(contentRoot) !== null;
}

function normalizeTags(tags: unknown): string[] {
  if (tags == null) return [];
  const arr: unknown[] = Array.isArray(tags) ? tags : [tags];
  return arr.map((t) => nfc(String(t)).trim()).filter(Boolean);
}

/** Free text handed to parseSummary; numbers and dates are stringified so `summary: 42` / `2026-11-14` work. */
function normalizeSummary(value: unknown, label: string): string | null {
  if (value == null) return null;
  if (Array.isArray(value) || (typeof value === 'object' && !(value instanceof Date))) {
    throw new BuildError(`${label}: frontmatter field summary must be a string, got ${JSON.stringify(value)}`);
  }
  const raw = value instanceof Date ? asDate(value, 'summary', label) : String(value);
  const text = nfc(raw).replace(/\r\n?/g, '\n').trim();
  return text || null;
}

/** A YAML date is midnight UTC: its UTC day is the author's day. */
function asDate(value: Date, field: string, label: string): string {
  const part = datePart(value.toISOString());
  if (!part) throw new BuildError(`${label}: frontmatter field ${field} is an invalid date`);
  return part;
}

/** An unparseable `date` would silently drop the note from archives and the feed. */
function checkDate(raw: string | null, label: string): string | null {
  if (raw == null) return null;
  const part = datePart(raw);
  if (!part) throw new BuildError(`${label}: frontmatter field date is not a valid YYYY-MM-DD date: ${JSON.stringify(raw)}`);
  return part;
}

/** The raw text wins: YAML turns `2026-01-30 07:00:00 +08:00` into a Date whose
 *  UTC day is the 29th. */
function normalizeUpdated(raw: string | null, data: Frontmatter, label: string): string | null {
  if (data.updated == null) return null;
  const fromRaw = datePart(raw);
  if (fromRaw) return fromRaw;
  const value = data.updated;
  if (value instanceof Date) return asDate(value, 'updated', label);
  throw new BuildError(`${label}: frontmatter field updated is not a valid YYYY-MM-DD date: ${JSON.stringify(String(value).trim())}`);
}

function emptyState(): NodeState {
  return { title: '', date: null, tags: [], description: null, summary: null, updated: null, abbrlink: null, content: '', raw: '', data: {} };
}

export function buildSidebar(root: TreeNode, pageByRelPath: Map<string, Page>): SidebarItem[] {
  return root.children.map((c) => sidebarItem(c as TreeNode, pageByRelPath)).filter((x): x is SidebarItem => x !== null);

  function sidebarItem(node: TreeNode, pageMap: Map<string, Page>): SidebarItem | null {
    if (!node.hasPublicContent) return null;
    const own = pageMap.get(node.relPath) ?? null;
    const children = node.children.map((c) => sidebarItem(c as TreeNode, pageMap)).filter((x): x is SidebarItem => x !== null);
    return {
      name: node.name,
      relPath: node.relPath,
      title: own?.title ?? node.state.title,
      href: own ? own.href : null,
      children,
    };
  }
}
