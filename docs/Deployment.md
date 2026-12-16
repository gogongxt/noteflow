---
title: Deployment
public: true
description: Deploy NoteFlow with Docker, nginx, or GitHub Pages
abbrlink: "211fd193"
---

# Docker

The image includes Node, pandoc, and Chromium. Mount a notes directory and it
builds and serves the site:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/notes:/app/notes:rw" \
  ghcr.io/gogongxt/noteflow:latest
```

Open <http://localhost:8080>. The mount must be writable because the first
build fills in missing abbrlinks and dates. The container builds both the public
`dist/` and the login-protected `dist-private/`; without admin credentials it
serves only the public tree. `docker compose up` is the equivalent declarative
setup.

Mount `site.config.local.mjs` for personal settings and admin login:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/notes:/app/notes:rw" \
  -v "$PWD/site.config.local.mjs:/app/site.config.local.mjs:ro" \
  ghcr.io/gogongxt/noteflow:latest
```

`PORT`, `CONFIG`, and `CONTENT_DIR` override the container's port, profile, and
content directory. Compose requires `$$` for every literal `$` in environment
values such as the password hash.

## Follow a notes repository

With [`sync`](https://gogongxt.github.io/noteflow/posts/5ec70f90#git-mirroring-sync)
in the project-root config or profile, the container clones the notes, polls for
changes, rebuilds, and pushes generated abbrlinks back:

```bash
docker run -d -p 127.0.0.1:8080:8080 \
  -v notes-store:/app/notes \
  -v "$PWD/site.config.local.mjs:/app/site.config.local.mjs:ro" \
  -v "$HOME/.ssh/id_ed25519:/root/.ssh/id_ed25519:ro" \
  ghcr.io/gogongxt/noteflow:latest
```

The Git credential needs push access. The mirror hard-resets to the remote, so
edit notes elsewhere. A failed update keeps serving the previous successful
build. Docker only arms sync from the project-root config or explicit profile,
not from a bind-mounted notes tree.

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
