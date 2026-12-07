---
title: Getting Started
public: true
description: Install, build, and preview your first NoteFlow site
abbrlink: "b0cf200a"
---

# Requirements

- **Node.js ≥ 22.18** (TypeScript runs on Node's native type stripping — no build step)
- **pandoc ≥ 3.0** with server support (`pandoc --version | grep server`)
- Headless Chromium, optional — only needed when content contains mermaid diagrams (`npx playwright-core install chromium`)

# First build

```bash
git clone https://github.com/gogongxt/noteflow.git
cd noteflow
npm install

./start.sh doctor     # check node / pandoc / content
./start.sh build      # build to dist/
./start.sh serve      # local preview at http://localhost:7060
./start.sh new "My note"  # scaffold a note (flags: ./start.sh new --help)
./start.sh lint       # content check: missing descriptions, duplicate titles, orphan notes
```

Every command answers `--help`; the full flag and environment-variable reference is in [Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90#command-line).

Without a content directory of your own, the build falls back to `docs/` — this documentation tree, which doubles as the demo. Point `contentDir` in `site.config.mjs` at your own tree (a separate private repository, typically) to build the real site.

`./start.sh watch` rebuilds, re-previews and reloads your open pages while you edit; `./start.sh check` is the CI gate — it writes the output but never touches your notes, the cache or the network. `./start.sh lint` checks the content itself — notes without a description, duplicate titles, notes nothing links to — and writes nothing at all; see [Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90#command-line). A new note gets its `abbrlink` written into the frontmatter by the first build (and a `date` for that day, if it has none) — commit that change with the note, so a later title edit cannot change the URL.

# This documentation site

The docs you are reading are themselves built by NoteFlow and deployed to GitHub Pages under the repository's sub-path — see [Deployment](./Deployment.md).
