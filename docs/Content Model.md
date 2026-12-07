---
title: Content model
public: true
description: Nodes, ordering, frontmatter and privacy — how your Markdown tree becomes the page tree
abbrlink: "cb1b852e"
---

The page tree is derived entirely from **filesystem paths**. No parent-child
relationships or ordering are declared inside Markdown; the directory layout is
the structure.

# Nodes

A **node** is either a directory or a loose Markdown file. A plain article is
just `<name>.md`; a directory's own article, when it has one, is `index.md`
inside it:

```
x.md          →  a leaf article
x/            →  a grouping node, no article of its own
x/index.md    →  the article for x (optional)
```

A directory without `index.md` is a grouping node: it holds children and appears
in the sidebar, but has no body. A directory may both carry an `index.md` and
hold child pages — that is how a section gets its own introduction. A leaf file
and a directory cannot share a name (`x.md` and `x/` together is an error); an
article that needs children becomes `x/index.md`.

Every page ends with a **Subpages** list, and a grouping node has no page to host
it. So a grouping node's pages surface on the nearest page-owning ancestor
instead: in the tree above, `page2`'s Subpages lists `page2-1` and `page2-2-1`,
not just `page2-1`. A child that has its own page is one card, and its own
children stay off the list — a page never pulls up a grandchild through a
page-owning intermediary.

```text
notes/
├── page1.md                  # a leaf article
├── page2/
│   ├── index.md              # page2's own article
│   ├── sort.txt              # order of page2's children
│   ├── page2-1.md            # a leaf child
│   └── page2-2/              # grouping node, no article
│       └── page2-2-1.md
└── sort.txt                  # order of root-level nodes
```

# Ordering

Each directory may contain a `sort.txt` listing its **direct child nodes** in
order, one name per line — a leaf without its `.md` (`page2-1`), a directory by
its bare name. `#` comments and blank lines are ignored. Ordering is
non-recursive: a subdirectory orders itself.

The final order is:

```
declared nodes that exist (in declared order)
  + undeclared nodes, sorted by pinyin, appended as a block at the tail
```

Fault tolerance is deliberate — writing should never block publishing:

- A declared name that does not exist → a warning, the build continues.
- No `sort.txt` → the whole directory sorts by pinyin.
- Pinyin ordering uses `Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })`,
  so `page2` precedes `page10` and case or accents never reorder anything.
  (Latin text falls back to the same collation's default ordering.)

# Collection rules

- Every directory and every visible `.md` file is a node. A directory's page is
  its `index.md`; a loose `x.md` is a leaf article. `sort.txt` and attachments
  are ignored by the tree.
- Hidden entries (starting with `.` or `_`) are skipped — use them for drafts.
- Names are case-sensitive, matching the filesystem. A leaf `x.md` and a
  directory `x/` in the same place collide and fail the build.

# Front matter

```yaml
---
title: Docker practice notes
description: optional; a one-line subtitle, or a short abstract (see below)
abbrlink: "796542b0"   # written into the page on its first build, never change it by hand
date: 2026-09-12       # optional; enables archives, feed and the date display
tags: [docker, ops]
cover: https://example.com/share.png   # optional; the image of the page's link preview
---
```

- Everything is **published by default**; add `public: false` to keep a page —
  and everything below it — private. On a directory's `index.md` this is the
  directory switch: it seals the whole subtree — see [Privacy](#privacy). On a
  leaf `x.md` it keeps just that article private.
  Whatever stays private never enters the output: not the page, its attachments,
  its search entry, nor its title. `public: true` is accepted but redundant; a
  quoted `"false"` counts the same; other spellings (`yes`, `on`, `1`) fail the
  build rather than being guessed at.
- `abbrlink` pins the page's URL forever, surviving renames and reorganizations.
  The first build that meets a page without one writes it into the frontmatter
  (`crc32(title + '|' + date)`); commit that change with the page.
- `date` is optional; only dated pages enter archives and the RSS feed. When
  that same first build writes a page's `abbrlink` and the page has no `date`,
  it writes one too — the local day of the build — so a note dropped into the
  tree undated gets dated once and joins the timeline. A page that already has
  a `date` keeps it; the build never rewrites an existing one.
  `updated` shows a separate "updated" line when it differs from the date.
- `description` is one field with two shapes. A single sentence is a subtitle:
  it fills the cards on the home, tag and archive pages, the `<meta>`
  description, the share card and the feed. Give it a blank line, a paragraph
  break or a `- `/`1. ` list and it becomes an abstract — still a one-line
  subtitle where those are shown, but also a collapsible card above the page
  body. The text is plain, not Markdown: it is rendered literally and escaped.
- Links between pages use relative Markdown paths — `./other.md` for a leaf,
  `../section/index.md` or just `../section/` for a directory; the build rewrites
  them to stable `/posts/<abbrlink>` URLs and fails on any broken one. A link
  may also name its target by title, `[[Note title]]`, which survives a move —
  see [Links by title](./Syntax/Features.md#links-by-title).
- Every note page ends with a **Linked from** block naming the public notes
  whose text links to it, newest first (the rest behind a "more" toggle). Only
  links in a note's text count — the sidebar, subpage lists and breadcrumbs are
  navigation — and a private note is never listed.
- `title` is the page title, so the body doesn't need an H1 of its own: headings
  inside the page start at `#` and read as the page's own outline.
- Every page carries the tags a link preview reads (`og:title`, `og:description`,
  `og:url` and their Twitter counterparts), so a shared link shows the page's
  title and description. `cover` adds the picture: an `https:` URL is used as
  written, and a path relative to the note must name a public png, jpg, gif,
  webp or avif, which the build publishes with the page like its other images.
  Any other form — plain `http:`, a root-absolute path, another file type, a
  file under private content — fails the build naming the note.

# Privacy

Privacy works by **physical exclusion**: private content is never built, so it
cannot leak through search, feeds, archives or the sitemap. A page's title
still reaches the build-failure report when *that page* has a broken link —
the build refuses to publish and exits non-zero, so nothing is exposed.

Everything publishes by default. `public: false` on an `index.md` seals that
directory and everything below it; on a leaf `x.md` it keeps that one article
private. There is no way to reopen a sealed branch from inside it.

| The node's own `public` | No ancestor seals it | An ancestor seals it |
|---|---|---|
| `true` / not written | **Public** | Private |
| `false` | Private | Private |

: Rows are the node's own `public`; columns are what its ancestors say. A page is private only when it or an ancestor says `false`.

- **Sealing.** `public: false` on a directory's `index.md` keeps it and
  everything below it private, whatever the pages there say: a nested page
  cannot reopen a sealed branch.
- **A leaf seals only itself.** `public: false` on `x.md` keeps that article
  private and has no effect on anything else.
- **The content root has no switch.** The root has no `index.md` of its own, so
  a `public: false` in a root-level `index.md` is ignored (with a warning); seal
  each top-level directory (or leaf) individually.
- A public page referencing a private attachment is downgraded to plain text
  rather than shipping a link to a file that is not there.
- The build is fail-closed: any private-content probe found in the output aborts
  the build. Paths and abbrlinks are searched everywhere; a private title is
  searched only where it names a page (its heading, a card, a feed item), so a
  public note that happens to use the same word — `plugins` in a code sample —
  does not fail the build.

See [Markdown syntax](./Syntax/index.md) for every supported construct, with source
and rendering side by side.
