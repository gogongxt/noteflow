---
title: Content model
public: true
description: How Markdown files, directories, ordering, and privacy become the site
abbrlink: "cb1b852e"
---

# Directory structure

The filesystem defines the page tree. A loose `name.md` is an article; a
directory's optional `index.md` is its own article. A directory without one is a
sidebar group, and a directory with one may also contain child pages.

```text
notes/
├── topic.md
└── guide/
    ├── index.md
    ├── install.md
    └── advanced/
        └── index.md
```

A leaf and a directory cannot share the same name (`topic.md` plus `topic/`).
Entries beginning with `.` or `_` are ignored. Attachments and `sort.txt` do not
become pages. A root-level `index.md` is not a page.

Each page lists its direct child pages. Children of grouping-only directories
appear on the nearest ancestor that has a page. Every note also shows the public
notes whose body links to it.

# Ordering

A directory's optional `sort.txt` lists its direct children, one name per line,
without `.md` for articles. Other children follow in pinyin/numeric order:

```text
introduction
install
advanced
```

Unknown names produce a warning rather than stopping the build.

# Front matter

```yaml
---
title: Docker practice notes
description: One-line subtitle for cards, feeds, and sharing
abbrlink: "796542b0"
date: 2026-09-12
tags: [docker, ops]
public: false
---
```

Everything is public by default. `public: false` on a leaf makes that article
private; on a directory's `index.md` it seals the whole subtree, which children
cannot reopen. Private content never enters the public output.

The first normal build fills in a missing `abbrlink`, and a missing `date` at
the same time. The abbrlink gives the page a stable `/posts/<abbrlink>` URL that
survives moves and title changes. Commit these generated frontmatter values with
the note. Only dated pages enter the archives and feed.

Link between notes with relative Markdown paths (`./other.md` or `../guide/`)
or a stable abbrlink wikilink (`[[c182255e]]`, optionally with `|alias` or
`#anchor`). The build rewrites them to page URLs. Broken references are marked
on the page and reported by the build; `check` and `lint` fail on them.

The page title comes from front matter, so the body does not need another H1.
See [Markdown syntax](./Syntax/index.md) for the supported markup.

# Privacy

The public `dist/` tree physically excludes private pages, attachments, search
entries, feeds, and sitemap entries. The separate `dist-private/` tree includes
them behind [admin login](./Configuration.md#private-content-and-admin-login).
Static hosts should publish only `dist/`; `publicOnly: true` or `--public-only`
skips the second tree entirely.

A public note linking to a private page or attachment does not expose it. Any
private-content probe found in public output aborts the build.
