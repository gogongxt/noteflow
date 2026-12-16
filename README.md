<div align="center">
  <img src="./assets/banner.svg" alt="NoteFlow" width="900">
</div>

<p align="center">
  <a href="https://gogongxt.github.io/noteflow/" title="Live demo + docs — this site is NoteFlow building its own documentation">Live demo + docs</a>
</p>

A static site generator for a personal knowledge base. Write Markdown in your own
git repository; the directory tree becomes the sidebar, and a `public: false`
keeps the drafts out — everything else publishes.

<!-- The screenshots below are generated from the docs site: `npm run shots`
     builds docs/ and recaptures every file in assets/shots/. -->

![An article page: sidebar tree, table of contents, and source/rendering comparison blocks](./assets/shots/article-light.png)

| The home page lists recent updates | The same article under the dark theme |
| --- | --- |
| ![Home page](./assets/shots/home-light.png) | ![Dark theme](./assets/shots/article-dark.png) |

Mermaid diagrams are pre-rendered at build time and follow the light and dark
themes — here in the default `redux-color` palette, with the source one switch
away:

![Mermaid diagrams: a colour-coded flowchart, pre-rendered at build time](./assets/shots/diagram.png)

Math renders as MathML and is self-hosted, so formulas look the same on any OS:

![Mathematics: inline and display math, numbered equations with cross-references](./assets/shots/math.png)

Every diagram and image on a page opens one full-screen viewer, with a thumbnail
rail for the rest:

![The media viewer: a thumbnail rail of every image and diagram on the page](./assets/shots/viewer.png)

![Search groups hits per page and matches sections, not just pages](./assets/shots/search.png)

<div align="center">
  <img src="./assets/shots/mobile.png" alt="The same site on a phone" width="260">
</div>

**[Browse the live demo + docs →](https://gogongxt.github.io/noteflow/)** — the site is NoteFlow
building its own documentation in [`docs/`](./docs), so it doubles as the demo.
More screenshots in [`assets/shots/`](./assets/shots) — regenerate them with `npm run shots`.

## Quick start

```bash
git clone https://github.com/gogongxt/noteflow.git
cd noteflow
npm install

./start.sh doctor              # check node / pandoc / content
./start.sh build               # build to dist/
./start.sh serve               # local preview at http://localhost:7060
./start.sh watch               # rebuild + preview while you edit; open pages reload
./start.sh new "My note"       # scaffold a note (flags: ./start.sh new --help)
npm run build:docs             # build the docs site (docs/, site.config.docs.mjs)
npm test                       # full test suite (includes a real build)
```

Every command answers `--help`; see [Command line](https://gogongxt.github.io/noteflow/posts/5ec70f90#command-line) for the full flag and environment-variable reference.

Without a content directory of your own, the build falls back to `docs/` — this
documentation tree, which doubles as the demo.

**No toolchain?** The container brings its own — Node, pandoc, Chromium:

```bash
docker run --rm -p 8080:8080 -v "$PWD/notes:/app/notes:rw" ghcr.io/gogongxt/noteflow:latest
```

It builds the mounted notes on every start and serves them at
<http://localhost:8080>. See [Docker in the deployment guide](https://gogongxt.github.io/noteflow/posts/211fd193).

## What it is

You keep everything — drafts, private notes, published posts — in one Markdown
tree under version control. NoteFlow turns that tree into a fast static site:

- **Directory tree = sidebar.** An article is a loose `<name>.md`; a directory's own article is its `index.md`; `sort.txt` pins ordering.
- **Privacy by physical exclusion.** `public: false` on an `index.md` seals its directory; on a leaf `.md` it seals that article. Private content never enters `dist/`. The separate `dist-private/` tree includes it behind admin login (password + optional TOTP) in the Node server — see [Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90#private-content-and-the-admin-login).
- **Stable URLs.** Every note gets a CRC32-based `abbrlink` written into its frontmatter on its first build; the URL `/posts/<abbrlink>` then survives renames and reorganization.
- **The site can follow the notes repository.** A `sync` block in the config turns the serving host into a git mirror: clone on first start, poll the remote, rebuild when the branch tip moves, and push new notes' `abbrlink`s back. Edit anywhere, `git push`, the site catches up.
- **pandoc-powered Markdown.** A long-lived `pandoc server` converts content; the Node side does link rewriting, sanitizing, and template rendering. On top of standard Markdown come callouts, GFM alerts, link cards, build-time mermaid SVG, tabs, columns, native media, and a `w-` component layer — all from plain Markdown.
- **Diagrams and math, drawn at build time.** Mermaid renders to SVG with no client-side charting script, colour-coded out of the box (`redux-color`, light and dark), with a source/diagram toggle per figure. Math renders to MathML with self-hosted fonts, so formulas look identical on every OS and print cleanly.
- **A viewer for every image and diagram.** One full-screen viewer with pan, zoom, rotate and a thumbnail rail — opening and closing never move the page.
- **Search that also reads pinyin.** A client-side index groups its hits per page and matches sections, not just titles. Chinese text is found from a Latin keyboard too — `tidu` or `td` for 梯度 — and a query no note holds in full falls back to the notes holding some of its words.
- **Notes can ship their own widgets.** A note may load a `.js` (and `.css`) placed beside it with a src-only `<script>`; the build hashes and publishes it same-origin, so the CSP stays unchanged.
- **Security-first output.** Strict CSP (no inline scripts/styles except build-time sha256-hashed ones), no CDN, no external fonts, fail-closed builds on security boundaries (private content, fetching styles), and unresolved links marked in place on the page instead of silently shipping. The local preview enforces the same CSP and cache policy as production nginx, minus the TLS-only directives.

### Scope: publishing, not editing

NoteFlow owns the **publish** side of a knowledge base. Authoring stays in whatever
writes Markdown — your editor, an agent, a script. There is no built-in WYSIWYG
editor, no backend, and no database: the source of truth is the git repository,
and the site is a pure function of it. (The preview server exists to look at the
result, not to edit.)

## Requirements

- **Node.js ≥ 22.18** (TypeScript runs on Node's native type stripping — no build step)
- **pandoc ≥ 3.0** with server support (`pandoc --version | grep server`)
- Headless Chromium (optional; only needed when content contains mermaid diagrams — `npx playwright-core install chromium`)

## Configuration

Everything lives in [`site.config.mjs`](./site.config.mjs): site name, URL, language, the content directory, page sizes, the optional giscus comments block, and the site footer (copyright, author credit, 备案号). Personal overrides go in a gitignored `site.config.local.mjs`, merged on top of `site.config.mjs`. It is the same plain-JavaScript shape, so `cp site.config.mjs site.config.local.mjs` is a working start — and the same file at the root of your **notes** directory works too, so the settings travel with the notes repo; a project-root copy still wins. An unknown key fails the build rather than being silently ignored.

CLI flags and env vars take precedence: `--content <dir>`, `--out <dir>`, `PANDOC_BIN` (the full set is in [Command line](https://gogongxt.github.io/noteflow/posts/5ec70f90#command-line)).

`--config <file>` builds from a standalone profile that replaces the personal stack
entirely — that is how the docs site (`site.config.docs.mjs`) is built. The site's
base path comes from the `url` pathname (`https://…/noteflow` makes every emitted
link carry `/noteflow`), so the same output serves a GitHub Pages project site.

## Content layout

```
notes/                    # your content — a separate private git repository
├── tech/                 # top-level sections become sidebar roots
│   ├── index.md          # the section's own article; add `public: false` to seal the whole tree
│   ├── sort.txt          # optional pinned ordering of children
│   ├── docker.md         # a leaf article (published by default)
│   └── Docker/
│       ├── index.md      # an article that also has child pages
│       └── network.md
└── private/              # `index.md` with `public: false` seals the whole subtree
```

Frontmatter:

```yaml
---
title: My note
date: 2026-11-16
public: false       # optional: seals this dir and everything under it (default: published)
abbrlink: "2fc9e7c4"  # written on the note's first build, with a date too if it has none
tags: [docker, ops]
---
```

`tests/fixtures/content/` in this repository is the purpose-built tree the test
suite builds; `docs/` is the project's own documentation, built by NoteFlow itself.

## Deployment

`dist/` is a fully static tree; any nginx (or other web server) can serve it:

```bash
./start.sh deploy     # build, then scripts/deploy.sh: rsync a release + atomic switch
```

The deploy script verifies the build manifest hash before uploading, syncs the
nginx security-header snippet (CSP hashes change per build; set
`DEPLOY_NGINX_SNIPPET` to the snippet's path on the server), and switches a
symlink atomically. See `deploy/nginx/` for the reference server config. The
content repository never goes on the server.

The docs site deploys to GitHub Pages through `.github/workflows/pages.yml`; see
[Deployment](https://gogongxt.github.io/noteflow/posts/211fd193) for the full
story on both.

## Documentation

- **[Getting Started](https://gogongxt.github.io/noteflow/posts/b0cf200a)** — install, build, preview
- **[Content Model](https://gogongxt.github.io/noteflow/posts/cb1b852e)** — directories, ordering, front matter, privacy
- **[Markdown Syntax](https://gogongxt.github.io/noteflow/posts/1142a6a4)** — [standard Markdown](https://gogongxt.github.io/noteflow/posts/c182255e) and [NoteFlow features](https://gogongxt.github.io/noteflow/posts/9d19226c), every construct source beside rendering
- **[Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90)** and **[Deployment](https://gogongxt.github.io/noteflow/posts/211fd193)**
- Source: [`docs/`](./docs) — built and published by NoteFlow itself

## License

[AGPL-3.0-or-later](./LICENSE). Your notes and the generated site output are
yours — the license covers NoteFlow itself, not what you build with it.