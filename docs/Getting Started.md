---
title: Getting Started
public: true
description: Install, build, and preview a NoteFlow site
abbrlink: "b0cf200a"
---

# Requirements

- Node.js ≥ 22.18
- pandoc ≥ 3.0 with server support
- Headless Chromium, optional for Mermaid diagrams (`npx playwright-core install chromium`)

# First build

```bash
git clone https://github.com/gogongxt/noteflow.git
cd noteflow
npm install
./start.sh watch
```

Open <http://localhost:7060>. Without a `notes/` directory, NoteFlow builds its
own documentation as a demo. Point `contentDir` in `site.config.mjs` at your
Markdown repository to use real notes.

`watch` rebuilds and reloads open pages while you edit. `./start.sh build`
performs one build; `./start.sh check` is the strict CI gate and never modifies
notes or caches. `./start.sh lint` reports missing descriptions, duplicate
titles, orphan notes, and broken links. Every command answers `--help`.

Press **Ctrl K** (Mac: **⌘ K**) or **/** to search. **Titles & headings**
finds notes and sections without downloading the full text. Use `#docker`
to list notes with that tag, or `#docker network` to search within them.
Switch back to **Full text** to include the body without retyping your search.

Open **Recently read** below the sidebar directory to revisit the last 30
notes in this browser. Drag the divider down to the bottom to collapse the
list. Drag it up to open it again, or click **Recently read** to restore its
previous height. Use ↑ and ↓ to resize or double-click the divider to return
to automatic sizing.

Selecting a note highlights it and updates its time without moving the rows
or scrolling the list. Collapse and reopen the list, or open a note from
elsewhere, to see the most recent visits first. Remove a single entry with
**×**, or use the trash button to clear the list. History stays on this
device; only notes in the current directory tree appear, so private notes
are hidden when signed out.

The first normal build fills in missing `abbrlink` and `date` frontmatter;
commit those changes with the notes to keep URLs stable. See
[Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90) for all
settings and [Deployment](./Deployment.md) for Docker and static hosting.
