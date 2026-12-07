import { pageRelOf, type ParsedNode } from '../content/scan.ts';
export type { ParsedNode };

export interface Frontmatter {
  title?: unknown;
  date?: unknown;
  updated?: unknown;
  description?: unknown;
  tags?: unknown;
  public?: unknown;
  abbrlink?: unknown;
  comments?: unknown;
  [unknownField: string]: unknown;
}

/** What the node's page file (`index.md` or `<name>.md`) says, before visibility
 *  is resolved. */
export interface NodeState {
  title: string;
  date: string | null;
  tags: string[];
  description: string | null;
  updated: string | null;
  abbrlink: string | null;
  content: string;
  raw: string;
  data: Frontmatter;
}

export interface TreeNode extends ParsedNode {
  state: NodeState;
  isPublic: boolean;
  hasPublicContent: boolean;
  children: TreeNode[];
}

interface PageBase {
  relPath: string;
  abbrlink: string;
  href: string;
  title: string;
  date: string | null;
  updated: string | null;
  tags: string[];
  /** Raw frontmatter text: a one-line subtitle for cards and meta tags, or —
   *  when it spans blocks or a list — an abstract the page renders above the
   *  body. parseDescription (content/description.ts) owns the grammar. */
  description: string | null;
  html: string;
  toc: TocItem[];
  /** Only an explicit `comments: false` makes this false; otherwise it follows whether the site configured giscus. */
  comments: boolean;
  /** Public child pages, surfaced through grouping nodes; empty for leaves.
   *  Filled after conversion in the pipeline. */
  childPages: Page[];
  /** The page carries a rendered mermaid diagram, so it alone links the
   *  diagram stylesheet. Filled after conversion in the pipeline. */
  diagrams: boolean;
  /** The share image named by `cover:` in the front matter, for the page's
   *  link preview: the author's https URL, or the URL of an image published
   *  with the page. Filled after conversion in the pipeline. */
  cover: string | null;
  /** The public pages this body links to, without fragment or query;
   *  template navigation is not part of it. Filled after conversion. */
  links: string[];
  /** The public pages whose body links here, newest first. Filled after conversion. */
  backlinks: Page[];
}

export interface Page extends PageBase {
  node: TreeNode;
  content: string;
  raw: string;
  data: Frontmatter;
}

/** The page's Markdown file, relative to the content root. */
export function sourceRelOf(page: Page): string {
  return pageRelOf(page.node);
}

export interface TocItem {
  /** The page title comes from frontmatter and is never a TOC entry, so a
   *  level 1 here is always the author's own body heading. */
  level: 1 | 2 | 3;
  id: string;
  text: string;
}

export interface SidebarItem {
  name: string;
  relPath: string;
  title: string;
  href: string | null;
  children: SidebarItem[];
}

export interface PrivateItem {
  /** `page` is a sealed article (a leaf `.md` or a directory's `index.md`); `dir`
   *  is a bare directory sealed from above, guarding the whole prefix. */
  kind: 'page' | 'dir';
  absPath: string;
  relPath: string;
  title: string;
  abbrlink?: string | null;
}

/** Content-hashed static asset URLs the layout links to (filled by the build). */
export interface AssetUrls {
  style: string;
  app: string;
  /** The soft-navigation module; app.js imports it by its hashed name. */
  spa: string;
  search: string;
  media: string;
  /** Lazy-loaded in pages that render comments. */
  comments: string;
  favicon: string;
  /** The square touch icon for home-screen bookmarks. */
  touchIcon: string;
  /** The theme mark, used by the header brand and the footer credit. */
  mark: string;
  /** Empty when the theme ships no fonts. */
  fonts: string;
  /** Empty when no page has a mermaid diagram. */
  diagrams: string;
  /** Written beside the pages, not under /static/: a content hash would change
   *  with nearly every note, and every page names this URL. */
  searchIndex: string;
  /** The prose half of the index, fetched once the reader searches. */
  searchBody: string;
}
