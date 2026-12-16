---
title: NoteFlow
public: true
description: A pandoc-powered static site builder for a personal knowledge base
abbrlink: "26b90233"
---

A static site builder for a personal knowledge base: write Markdown in your own
git repository, publish by default, and use `public: false` for private notes.

- **The filesystem is the site.** Directories become the sidebar, `index.md`
  gives a directory its own article, and `sort.txt` controls ordering.
- **Private content is physically excluded.** Private pages never enter
  `dist/`; `dist-private/` includes them behind password and optional
  authenticator login.
- **Links stay stable.** Generated abbrlinks survive moves and title changes;
  notes also show backlinks from other public notes.
- **Rich content without a client framework.** Pandoc converts Markdown,
  Mermaid and math render at build time, and search supports Chinese and
  pinyin.
- **Strict security by default.** Same-origin assets, hashed inline content,
  no CDNs or external fonts, and fail-closed private-content checks.

Start with [Getting Started](./Getting%20Started.md), then read the
[Content model](./Content%20Model.md), [Configuration](./Configuration.md), and
[Deployment](./Deployment.md).
