<div align="center">
  <img src="./assets/banner.svg" alt="NoteFlow" width="900">
</div>

<p align="center">
  <a href="https://gogongxt.github.io/noteflow/">Live demo + docs</a>
</p>

A static site generator for a personal knowledge base. Write Markdown in your
own git repository; directories become the sidebar, and `public: false` keeps
private notes out of the public site.

![An article page with sidebar, contents, and source/rendering comparison](./assets/shots/article-light.png)

| Home page | Dark theme |
| --- | --- |
| ![Home page](./assets/shots/home-light.png) | ![Dark theme](./assets/shots/article-dark.png) |

Mermaid diagrams and math are rendered at build time. Search supports Chinese
and pinyin, images and diagrams share a full-screen viewer, and notes can link
by stable abbrlink or carry their own same-origin widgets. Everything runs under
a strict CSP without CDNs or external fonts.

More screenshots are in [`assets/shots/`](./assets/shots); regenerate them with
`npm run shots`.

## Quick start

Requirements: Node.js ≥ 22.18, pandoc ≥ 3.0 with server support, and optionally
headless Chromium for Mermaid.

```bash
git clone https://github.com/gogongxt/noteflow.git
cd noteflow
npm install

./start.sh                    # watch + preview at http://localhost:7060
./start.sh build              # one build into dist/ and dist-private/
./start.sh check              # CI verification without modifying notes or caches
./start.sh lint               # content-quality checks
./start.sh auth setup         # password + authenticator QR enrollment
npm run build:docs            # build this documentation site
npm test                      # full test suite, including a real build
```

Every command answers `--help`. Without `notes/`, the personal build uses
`docs/` as a demo. Point `contentDir` in `site.config.local.mjs` at your own
Markdown repository for a real site. See the
[command-line reference](https://gogongxt.github.io/noteflow/posts/5ec70f90#command-line).

## Docker

The container includes the complete toolchain:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/notes:/app/notes:rw" \
  ghcr.io/gogongxt/noteflow:latest
```

It builds on start and serves at <http://localhost:8080>. With a `sync` block in
the project-root config, it instead follows the notes git repository, rebuilds
on pushes, and pushes generated abbrlinks back. See
[Docker deployment](https://gogongxt.github.io/noteflow/posts/211fd193#docker).

## Content

```text
notes/
├── tech/
│   ├── index.md          # section article; public: false seals the subtree
│   ├── sort.txt          # optional child ordering
│   └── docker.md
└── private/
    └── index.md
```

```yaml
---
title: My note
description: One-line subtitle
date: 2026-11-16
public: false
abbrlink: "2fc9e7c4"
tags: [docker, ops]
---
```

Notes publish by default. Private pages never enter `dist/`; the separate
`dist-private/` tree includes them behind admin login. The first build fills in
missing abbrlinks and dates so URLs remain stable across moves and renames.
There is no web editor: the notes git repository is the source of truth.

## Configuration and deployment

Copy `site.config.mjs` to the gitignored `site.config.local.mjs` and keep only
your overrides. The same file can live at the notes repository root. A named
`--config` profile replaces this stack; the docs profile also demonstrates a
GitHub Pages base path.

Docker is the recommended deployment. The public `dist/` is also an ordinary
static tree for nginx or other static hosts; `node src/cli/gen-nginx.ts`
generates the matching security-header and redirect snippets. Never publish
`dist-private/` on a static host.

## Documentation

- [Getting Started](https://gogongxt.github.io/noteflow/posts/b0cf200a)
- [Content model](https://gogongxt.github.io/noteflow/posts/cb1b852e)
- [Markdown syntax](https://gogongxt.github.io/noteflow/posts/1142a6a4)
- [Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90)
- [Deployment](https://gogongxt.github.io/noteflow/posts/211fd193)

The source is in [`docs/`](./docs), built and published by NoteFlow itself.

## License

[AGPL-3.0-or-later](./LICENSE). Your notes and generated output are yours.
