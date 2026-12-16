---
title: Deployment
public: true
description: Self-hosting with nginx, GitHub Pages, and custom domains
abbrlink: "211fd193"
---

`dist/` is a fully static tree — no application server, no runtime. Any static host works. Next to the pages it holds `feed.xml` (RSS), `sitemap.xml` (every public page, absolute URLs, one `<lastmod>` per entry) and a `robots.txt` that points at the sitemap.

# Docker

The published image bundles everything the build needs — Node, pandoc with `+server`, headless Chromium for mermaid — and serves the result. Mount a notes directory and it becomes a site:

```bash
docker run --rm -p 8080:8080 -v "$PWD/notes:/app/notes:rw" ghcr.io/gogongxt/noteflow:latest
```

Open <http://localhost:8080>. The container builds and serves `dist/`; it also writes `dist-private/`, available only after [admin login](https://gogongxt.github.io/noteflow/posts/5ec70f90#private-content-and-the-admin-login). Without login configured, only the public tree is served. Two deliberate choices:

- **It builds on every start**, because CSP hashes are computed over the output bytes and a baked-in `dist/` would go stale the moment you edit a note. A build failure exits non-zero rather than serving the previous tree.
- **No `upgrade-insecure-requests`**, which the production nginx headers carry. That directive only makes sense behind TLS; on plain http it would rewrite same-origin requests to `https://` and break them.

The `:rw` matters: a note's abbrlink — and, if it has no date, a build-day date — is written into its frontmatter on its first build, so a read-only mount fails with an explanation of exactly that. Mount a directory you own or can write to.

`docker-compose.yml` does the same thing declaratively:

```bash
docker compose up
```

Compose interpolates `$`: in `NOTEFLOW_AUTH_PASSWORD_HASH`, write every literal `$` as `$$`, as the commented compose example shows. `docker run -e` and a mounted local config need no such escaping. The compose file also drops unnecessary Linux capabilities and forbids privilege escalation.

## The container as a mirror of your notes repository

Mounting is one option; following the notes with git is the other. Configure [`sync`](https://gogongxt.github.io/noteflow/posts/5ec70f90#git-mirroring-sync) in the **project-root** `site.config.local.mjs` (or a `CONFIG` profile) and the entrypoint hands everything to the serve daemon — no notes mount, no pre-build. A `sync` block inside the notes tree is ignored, so the bind-mount recipe above never resets the mounted notes:

```bash
docker run -d -p 127.0.0.1:8080:8080 \
  -v notes-store:/app/notes \
  -v "$PWD/site.config.local.mjs:/app/site.config.local.mjs:ro" \
  -v "$HOME/.ssh/id_ed25519:/root/.ssh/id_ed25519:ro" \
  ghcr.io/gogongxt/noteflow:latest
```

(Loopback publishing assumes a [TLS proxy](#tls-in-front-of-the-container) in front — drop the `127.0.0.1:` prefix while trying it out locally.)

On first start the container clones the notes repository into `/app/notes` (give it a volume so the clone survives restarts) and builds; afterwards it polls the remote and rebuilds whenever the branch tip moves. The ssh key must be readable inside the container and needs **push** access — after each successful build the container commits the frontmatter it wrote into new notes (an abbrlink, plus a build-day date when the note had none; exactly those files, nothing else) and pushes the commit back, so notes created in the gitea web UI or on a machine without noteflow get pinned and dated too. The first contact with your git host accepts its host key (`GIT_SSH_COMMAND` is overridable for your own ssh setup). The reset onto the remote tip is unconditional — hand edits on the mirror are simply discarded, so edit notes where you edit them; a failed poll or failed build keeps the previous site up.

Without docker the same daemon is `./start.sh serve --sync --host 0.0.0.0` on the serving host — without `--host` the preview listens on loopback only; a `sync.proxy` setting routes git through an http proxy when the remote (a GitHub repository, say) sits behind a network restriction.

**Use your own config.** The image carries the neutral `site.config.mjs`. Your personal values go in `site.config.local.mjs` — the same plain-JavaScript shape, so copying the template is a working start — at the project root, or in the mounted notes directory (it travels with the notes). The project root wins if both exist. Mount the root one directly:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD/notes:/app/notes:rw" \
  -v "$PWD/site.config.local.mjs:/app/site.config.local.mjs:ro" \
  ghcr.io/gogongxt/noteflow:latest
```

**Push access is code access.** Notes-root config runs on the mirror host, so trust its editors accordingly. Keep admin credentials in the project-root `site.config.local.mjs` or the container environment (`NOTEFLOW_AUTH_PASSWORD_HASH`, `NOTEFLOW_AUTH_TOTP_SECRET`), not in the notes repository — even a private Gitea repository is not the serving host's secret store.

Your `siteName`, copyright line and [footer options](https://gogongxt.github.io/noteflow/posts/5ec70f90#footer) go in the same file: the neutral config ships no `repoUrl`, so the header never points at this project's repository on your site, and the footer's backlinks are the linked © line and the "Powered by NoteFlow" credit (`footer.credit: false` removes the mark and that credit, leaving the © line as plain text unless you give it a `copyrightUrl`.)

Setting `contentDir` there to anything but `notes` points the build elsewhere — though the notes-root copy cannot set `contentDir` (it was found by it); use the project-root copy for that. A `CONFIG=site.config.docs.mjs` profile replaces the whole stack instead — no local file is read then — so a profile's `siteName`, `url` and `contentDir` are yours to edit: mount the file, and point the notes mount at its `contentDir`.

One limit: a profile whose `url` carries a **base path** (a GitHub Pages project site) builds for a sub-path, and the audit requires every internal link to carry that prefix — this container serves at `/`, so use a root URL (a domain, or plain `http://localhost:8080`) for it. Pages is the right host for sub-path builds, without a container.

**Use the latest code, or your own fork.** Mount the source tree over `/app`; the entrypoint runs `npm ci` when `node_modules` is missing or older than `package.json`:

```bash
docker run --rm -p 8080:8080 \
  -v "$PWD:/app" \
  -v "$PWD/notes:/app/notes:rw" \
  ghcr.io/gogongxt/noteflow:latest
```

The source mount must be writable when the checkout has no `node_modules`: the entrypoint installs dependencies once per mount.

The image is published from a version tag by `.github/workflows/docker.yml` — `linux/amd64` and `linux/arm64`, so Apple Silicon pulls a native build rather than emulating. It goes to GHCR, and to Docker Hub too once the `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` repository secrets exist. To build it yourself, `docker build -t noteflow .` from the repository root.

## TLS in front of the container

For a public host, terminate TLS in nginx and proxy to the container. Publish the container on the loopback interface only, so nothing but the proxy can reach its plain http:

```bash
docker run -d -p 127.0.0.1:8080:8080 … ghcr.io/gogongxt/noteflow:latest
```

With Docker port publishing, nginx usually appears as the bridge gateway. Set `NOTEFLOW_TRUSTED_PROXIES` to that address (for example `172.17.0.1`, confirmed with `docker network inspect`), never `0.0.0.0/0`. Only trusted proxies may supply forwarding headers; the nearest edge must set `X-Forwarded-For` to the client IP.

`deploy/nginx/noteflow-proxy.conf` is the reference server block. The container supplies CSP and the other security headers; do not add a second CSP at nginx. HTTPS forwarding marks session cookies `Secure`, and failed logins are rate-limited by client IP.

(The nginx setup further down serves `dist/` straight from disk — that is the non-container path, when you deploy with `./start.sh deploy` instead of Docker.)

# Self-hosting with nginx (production)

`./start.sh deploy` builds and then runs `scripts/deploy.sh`, the single entry point: it refuses to upload if `dist/` no longer matches the audited manifest hash, rsyncs into `releases/<buildId>/`, and switches the `current` symlink atomically. It reads `DEPLOY_HOST` / `DEPLOY_ROOT` from a gitignored `.env.deploy` (see `.env.example`).

CSP hashes change with every build, so the server's snippet must be refreshed too. Set `DEPLOY_NGINX_SNIPPET` to its path on the server and the deploy script writes the freshly generated file there, runs `nginx -t` and reloads; without that variable it warns and skips, leaving a stale policy that blocks the new hashes. To write the snippet locally instead — into the file nginx actually includes:

```bash
./start.sh build
node src/cli/gen-nginx.ts --out deploy/nginx/snippets/security-headers.conf
```

A configured [`redirects{}` table](https://gogongxt.github.io/noteflow/posts/5ec70f90#redirects) has its own form: `gen-nginx.ts` also writes one `location = /old { return 301 /new; }` block per key (absolute targets unchanged, the query string kept), into a second file:

```bash
node src/cli/gen-nginx.ts --redirects-out deploy/nginx/snippets/redirects.conf
```

Include it inside the `server{}` block — the reference config carries the line commented in `deploy/nginx/noteflow.conf` — and regenerate it whenever the table changes. Without the include, every host still works: the build writes a forwarding page at `<key>/index.html` (a meta refresh with a canonical link and a plain fallback link), which is also how header-less hosts such as GitHub Pages serve the table. The include just turns those into real `301` responses that search engines act on immediately.

`deploy/nginx/` holds the reference server config: content-addressed `/static/` and `/assets/` paths cache forever, HTML and the search index (`/search-index.json`) revalidate, and directory-style URLs (`/posts/<abbrlink>`) resolve without redirects. The proxy in front of a container needs a `proxy_buffer_size` that fits the response headers; the reference server block sets one.

Next to the CSP, every response carries `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, a `Permissions-Policy`, COOP, CORP and `Origin-Agent-Cluster`. They have one table, `src/core/headers.ts`: the container sends it and `gen-nginx.ts` writes it into the snippet.

# GitHub Pages

The site can serve under a repository sub-path (`https://<user>.github.io/<repo>/`). Set `url` to that address — the `/repo` pathname becomes the base path every emitted link and asset carries — and enable `cspMeta`, because Pages cannot send response headers:

```ts
url: 'https://user.github.io/noteflow',
cspMeta: true,
```

`.github/workflows/pages.yml` in this repository builds exactly this documentation site that way: pandoc 3.13 + Node + Chromium for mermaid prerendering, then the standard Pages deploy actions.

# Custom domain

A custom domain (or a `*.github.io` user site) serves at the root: point `url` at it with no pathname and the base path disappears — nothing else changes.

# What the security model costs you

The output is built to run under a strict Content Security Policy, and a few
authoring habits follow from that. Worth knowing before you write notes:

- **No third-party scripts or styles.** No CDN, no externally hosted fonts, no
  embed snippets that pull in JS. Images may come from anywhere (passive
  content); anything executable must be self-hosted and hashed at build time.
- **Mermaid diagrams are rendered at build time**, not in the browser — the
  runtime's injected styles would be blocked. This is why the build wants
  headless Chromium when the content has diagrams.
- **Audio and video are native HTML elements** with attached files or the
  allowlisted Youdao dictionary voice origin in the CSP's `media-src`; any
  other off-site `src` aborts the build. Third-party video is an iframe from a
  fixed allowlist (Bilibili, YouTube).
- **Security boundaries are fail-closed**: a private-content leak, a style that
  fetches, or any audit hit aborts the build. An ordinary unresolved reference
  (a link or `[[abbrlink]]` that matches nothing) does not: it is named in the
  build log *and* marked in place on the page, so you see it on the deployed
  site too. `./start.sh check` and `./start.sh lint` are the strict gates that
  fail on any unresolved reference.

# Unicode data

The search index transliterates hanzi to pinyin with a table generated from the
[Unicode Character Database](https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip)
(Unihan readings). This data is © Unicode, Inc., distributed under the
[Unicode License v3](https://www.unicode.org/license.txt) and redistributed with
NoteFlow as `src/render/pinyin-table.ts`; regenerate it with
`node scripts/pinyin-table.mjs <Unihan.zip>`.
