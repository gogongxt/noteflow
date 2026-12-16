---
title: NoteFlow
public: true
description: A pandoc-powered static site builder for a personal knowledge base
abbrlink: "26b90233"
---

A static site builder for a personal knowledge base — write Markdown in your own git repository, publish only what you mark public.

You keep everything — drafts, private notes, published posts — in one Markdown tree under version control. NoteFlow turns that tree into a fast static site:

- **Directory tree = sidebar.** An article is a loose `<name>.md`; a directory's own article is its `index.md`; directories without one are grouping nodes; `sort.txt` pins ordering.
- **Privacy by physical exclusion.** `public: false` on an `index.md` seals its directory; on a leaf `.md` it seals that article. Private content never enters `dist/`. The separate `dist-private/` tree includes it behind admin login (password + optional TOTP) in the Node server — see [Configuration](https://gogongxt.github.io/noteflow/posts/5ec70f90#private-content-and-the-admin-login).
- **Stable URLs.** Every note gets a CRC32-based `abbrlink` written back into its frontmatter once; the URL `/posts/<abbrlink>` then survives renames and reorganization. A `[[link by abbrlink]]` survives them too.
- **Backlinks.** Every note lists the public notes that link to it, newest first — the link graph reads in both directions.
- **pandoc-powered Markdown.** A long-lived `pandoc server` converts content; the Node side does link rewriting, sanitizing, and template rendering. Mermaid diagrams are pre-rendered in headless Chromium at build time; audio and video use native `<audio>`/`<video>` with content-addressed attachments, so no player library is needed under strict CSP.
- **Search that also reads pinyin.** A client-side index groups its hits per page and matches sections, not just titles. Chinese text is found from a Latin keyboard too — `tidu` or `td` for 梯度 — and a query no note holds in full falls back to the notes holding some of its words, and `tag:name` keeps a search inside one tag.
- **Security-first output.** Strict CSP (no inline scripts/styles except build-time sha256-hashed ones), no CDN, no external fonts, fail-closed builds on security boundaries (private content, fetching styles), and unresolved links marked in place on the page instead of silently shipping. The local preview enforces the same CSP and cache policy as production nginx, minus the TLS-only directives.

Start with [Getting Started](./Getting%20Started.md), or read [Content model](./Content%20Model.md) for the directory, ordering and privacy conventions.
