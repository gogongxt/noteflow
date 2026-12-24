import { pageRelOf, type ParsedNode } from '../content/scan.ts';
export type { ParsedNode };

export interface Frontmatter {
  title?: unknown;
  date?: unknown;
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
  abbrlink: string | null;
  content: string;
  raw: string;
  data: Frontmatter;
}

export interface TreeNode extends ParsedNode {
  state: NodeState;
  isPublic: boolean;
  /** Visible in the resolved tree: public content in the public tree, every
   *  page in the private-enabled tree. */
  hasContent: boolean;
  children: TreeNode[];
}

interface PageBase {
  relPath: string;
  abbrlink: string;
  href: string;
  title: string;
  date: string | null;
  tags: string[];
  /** A one-line subtitle for the cards, the meta tags and the feed. */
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
  /** The public pages this body links to, without fragment or query;
   *  template navigation is not part of it. Filled after conversion. */
  links: string[];
  /** The public pages whose body links here, newest first. Filled after conversion. */
  backlinks: Page[];
  /** References the body pass could not resolve, as one-line messages. The
   *  page ships with each marked in place; the note page repeats them above the
   *  body so an author sees them on the deployed site too. */
  brokenRefs: string[];
}

export interface Page extends PageBase {
  node: TreeNode;
  content: string;
  raw: string;
  data: Frontmatter;
  /** Sealed by `public: false` (own or inherited). Only the private-enabled
   *  tree builds such a page; the public tree never sees it. */
  private: boolean;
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
  /** Sealed by `public: false` (own or inherited). Only the private-enabled
   *  tree builds such a page; the sidebar marks it with a lock. */
  private?: boolean;
  /** Private links use an opaque key instead of persisting their URL in the browser. */
  historyId?: string;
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
  /** The site's header image, defaulting to the theme mark. */
  brand: string;
  favicon: string;
  faviconSizes: string;
  /** Empty when the site supplies only a vector icon. */
  touchIcon: string;
  /** The generator mark in the footer credit. */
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
