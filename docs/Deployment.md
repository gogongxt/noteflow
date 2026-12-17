---
title: Deployment
public: true
description: Deploy NoteFlow with Docker, nginx, or GitHub Pages
abbrlink: "211fd193"
---

# Docker

The image includes Node, pandoc, and Chromium. Mount a notes directory and it
builds and serves the site. Personal settings and admin credentials live in the
notes tree's `site.config.local.mjs`; the environment can override them:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/notes:/app/notes:rw" \
  -e NOTEFLOW_AUTH_PASSWORD_HASH='scrypt:16384:8:1:…' \
  -e NOTEFLOW_AUTH_TOTP_SECRET='BASE32…' \
  ghcr.io/gogongxt/noteflow:latest
```

Open <http://localhost:8080>. The mount must be writable because the first
build fills in missing abbrlinks and dates. The container builds both the public
`dist/` and the login-protected `dist-private/`; without admin credentials it
serves only the public tree. `docker compose up` is the equivalent declarative
setup.

`PORT`, `CONFIG`, and `CONTENT_DIR` override the container's port, profile, and
content directory. Password hashes use colon delimiters, so they need no `$`
escaping in a shell or Compose.

## Follow a notes repository

With `NOTEFLOW_SYNC_REMOTE` set, the container clones the notes, polls for
changes, rebuilds, and pushes generated abbrlinks back:

```bash
docker run -d -p 127.0.0.1:8080:8080 \
  -e NOTEFLOW_SYNC_REMOTE='https://<token>@git.example.com/you/notes.git' \
  -e NOTEFLOW_SYNC_BRANCH=master \
  -e NOTEFLOW_AUTH_PASSWORD_HASH='scrypt:16384:8:1:…' \
  -e NOTEFLOW_AUTH_TOTP_SECRET='BASE32…' \
  ghcr.io/gogongxt/noteflow:latest
```

The clone lands in `/app/notes`; its `site.config.local.mjs` supplies the site's
personal settings once the clone exists. Mount a named volume at `/app/notes` to
keep the clone across recreations. The Git credential needs push access. The
mirror hard-resets to the remote, so edit notes elsewhere. A failed update keeps
serving the previous successful build. Docker arms sync only from
`NOTEFLOW_SYNC_REMOTE`, never from the notes tree's own copy.

To run modified source, mount the checkout over `/app`; the entrypoint installs
dependencies when needed. Build a local image with `docker build -t noteflow .`.

## TLS proxy

For a public deployment, publish the container on loopback and terminate TLS in
nginx. `deploy/nginx/noteflow-proxy.conf` is a reference proxy configuration.
Set `NOTEFLOW_TRUSTED_PROXIES` to the Docker gateway address, not `0.0.0.0/0`.
The application supplies CSP and other security headers; do not add a second
CSP at nginx.

# Static nginx

The public `dist/` can also be served directly. Build it and generate the nginx
security-header and optional redirect snippets:

```bash
./start.sh build
node src/cli/gen-nginx.ts --out deploy/nginx/snippets/security-headers.conf
node src/cli/gen-nginx.ts --redirects-out deploy/nginx/snippets/redirects.conf
```

`deploy/nginx/noteflow.conf` is the reference static-server configuration.
Regenerate the snippets after builds or redirect changes; CSP hashes depend on
the output bytes. Never publish `dist-private/` on a static host.

# GitHub Pages

Set `url` to the Pages address and enable `cspMeta`, because Pages cannot send
custom security headers:

```ts
url: 'https://user.github.io/noteflow',
cspMeta: true,
```

The `/noteflow` pathname becomes the base path of all links. A custom domain or
user site at the root needs no pathname. `.github/workflows/pages.yml` builds
and deploys this documentation site.

# Authoring constraints

The output uses a strict CSP: scripts, styles, and fonts are self-hosted, and
Mermaid is rendered at build time. Video iframes are limited to the configured
providers; off-site media sources are rejected apart from the explicitly
allowlisted dictionary audio host. Private-content leaks and unsafe output fail
the build. Ordinary broken links are marked in the output, while `check` and
`lint` fail on them.

# Unicode data

The bundled pinyin table is generated from Unicode's Unihan data (Unicode
License v3). Regenerate it with `node scripts/pinyin-table.mjs <Unihan.zip>`.
