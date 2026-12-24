---
title: Configuration
public: true
description: Site settings, admin login, git mirroring, and command-line options
abbrlink: "5ec70f90"
---

# Configuration files

`site.config.mjs` contains the defaults. Personal overrides go in a gitignored
`site.config.local.mjs` at the root of the notes repository, so the settings
travel with the content (a cloning container reads it once the clone exists).
Copy the template into the notes tree and keep only the values you need:

```bash
cp site.config.mjs notes/site.config.local.mjs
```

A `--config <file>` profile replaces this stack entirely, which is how the docs
site is built. Unknown keys and invalid paths fail the build. `url` sets the
absolute site URL; its pathname becomes the base path of every emitted link.
The other keys are documented beside their defaults in `site.config.mjs`.

# Site icon

Set `siteIcon` to a square SVG or PNG to use your own artwork in the header
and browser tab. Like `themeDir`, a relative path starts at the NoteFlow
project root. For a profile in another repository, resolve the file next to
that profile instead:

```js
import { fileURLToPath } from 'node:url';

export default {
  siteName: 'Project docs',
  url: 'https://example.org/project',
  siteIcon: fileURLToPath(new URL('./logo.svg', import.meta.url)),
};
```

Choose a trusted local file suitable for public distribution. NoteFlow copies
it unchanged to a content-hashed URL under the site's base path. A PNG also
serves as the Apple touch icon. Omit `siteIcon` to keep the theme's icons.
The **Powered by NoteFlow** credit keeps its own mark either way.

# Private content and admin login

Private pages are excluded from `dist/`. The build also creates `dist-private/`,
which includes them behind the Node server's admin login. Use `publicOnly: true`
or `--public-only` when only the public tree is needed.

Run the guided setup on the serving host:

```bash
./start.sh auth setup
```

It asks for a password, shows an authenticator QR code, verifies a six-digit
code, and prints the `NOTEFLOW_AUTH_PASSWORD_HASH` / `NOTEFLOW_AUTH_TOTP_SECRET`
environment variables. Set them on the serving host (for Docker Compose, in its
`environment:`) to override the notes config, or put them in the `auth` block
below. Restart the server after changing credentials. The command itself writes
no files. `auth password` and `auth totp`
are the separate steps when scripting is more convenient. Colon-delimited
password hashes can be pasted without `$` escaping.

An `auth` block in `site.config.local.mjs` also works:

```ts
auth: {
  passwordHash: 'scrypt:16384:8:1:…',
  totpSecret: 'BASE32…', // optional second factor
  // sessionHours: 12,
  // rememberDays: 30,
},
```

Login is at `/login`; sessions use secure cookies, failed attempts are
rate-limited, and accepted authenticator codes cannot be replayed. Sessions live
in memory, so restarting signs everyone out. Behind a reverse proxy, set
`NOTEFLOW_TRUSTED_PROXIES` to the proxy's IP or CIDR, never `0.0.0.0/0`.

# Git mirroring (`sync`)

A `sync` block lets the serving host follow a notes repository: clone, poll,
rebuild on change, and push generated abbrlinks back. The `NOTEFLOW_SYNC_*`
environment variables override it and work before the clone exists; Docker arms
the daemon only when `NOTEFLOW_SYNC_REMOTE` is set. Without Docker, use
`./start.sh serve --sync --host 0.0.0.0`.

```ts
sync: {
  remote: 'ssh://git@git.example.com/you/notes.git',
  branch: 'master',
  intervalSec: 15,
  // proxy: 'http://127.0.0.1:7890',
  // webhookSecret: '<random token>',
},
```

The mirror resets unconditionally to the remote branch, so edit notes elsewhere,
not on the serving host. Its credential needs push access for generated
abbrlinks. A notes-root `site.config.local.mjs` executes on the host, so only
trusted editors may change it. Docker ignores that copy when deciding whether
to arm sync; a notes mount is never reset merely because its config contains a
`sync` block. An optional webhook token lets a forge trigger an immediate poll
with `POST /__sync`; polling continues without it.

# Redirects, edit links, and footer

Use `redirects` to keep old addresses working. Keys are site paths; values are
existing public paths or absolute HTTPS URLs. The build emits forwarding pages
and the preview answers redirects:

```ts
redirects: {
  '/old-note': '/posts/5ec70f90',
},
```

An `edit` block links page titles to their source in Gitea, GitHub, or GitLab:

```ts
edit: {
  repoUrl: 'https://git.example.com/you/notes',
  branch: 'main',
  provider: 'gitea',
  root: 'docs', // omit when content is at the repository root
},
```

The optional `footer` block controls copyright, author, ICP filing, and the
NoteFlow credit; see the commented example in `site.config.mjs`.

# Diagrams and caches

Mermaid defaults to `redux-color` and renders both light and dark variants at
build time. Override it with `mermaid: { theme: 'neo' }`; available themes are
`redux-color`, `redux`, `neo`, and Mermaid's `default`. `themeVariables` accepts
CSS colour overrides.

`cacheDir` contains derived rendering, diagram, link-preview, image-size, and
audit data. It is safe to delete between builds. `--check` does not write it;
`--no-render-cache` rebuilds without reusing existing entries.

# Command line

```bash
./start.sh                    # same as watch
./start.sh watch              # rebuild and preview while editing
./start.sh build              # build dist/ and dist-private/
./start.sh check              # strict CI build; no content, cache, or network writes
./start.sh serve [port]       # preview an existing build
./start.sh lint               # descriptions, duplicate titles, orphans, broken links
./start.sh auth setup         # password + authenticator enrollment
```

Every command answers `--help` with its complete flags. Build, serve, watch,
and lint accept `--config <file>`; build-like commands also accept `--content`
and `--out`.
`build` writes missing abbrlinks and dates into the notes, while `check` never
modifies the content tree and fails on unresolved references. `lint` performs
content-quality checks and writes nothing.

Useful build options include `--public-only`, `--no-mermaid`,
`--strict-mermaid`, `--no-render-cache`, and `--no-link-fetch`. `serve` accepts
`--root`, `--private-root`, and the production-only `--sync` mirror mode.
Both `serve` and `watch` accept `--host` and `--port` (default: `127.0.0.1:7060`).
If that port is busy, the listener is left running. Pick another port with
`./start.sh watch --port 7061` or `./start.sh serve 7061`.

# Environment variables

| Variable | Purpose |
| --- | --- |
| `PANDOC` / `PANDOC_BIN` | Select the pandoc executable. |
| `PORT` | Preview port (Docker defaults to 8080). |
| `MERMAID_CHROMIUM` | Explicit Chromium executable for diagrams. |
| `SOURCE_DATE_EPOCH` | Reproducible build timestamp. |
| `NOTEFLOW_AUTH_PASSWORD_HASH` / `NOTEFLOW_AUTH_TOTP_SECRET` | Admin credentials. |
| `NOTEFLOW_SYNC_REMOTE` / `NOTEFLOW_SYNC_BRANCH` / `NOTEFLOW_SYNC_INTERVAL_SEC` / `NOTEFLOW_SYNC_PROXY` / `NOTEFLOW_SYNC_WEBHOOK_SECRET` | Sync bootstrap; `NOTEFLOW_SYNC_REMOTE` alone enables sync. |
| `NOTEFLOW_TRUSTED_PROXIES` | Trusted reverse-proxy IPs or CIDRs. |
| `CONFIG` / `CONTENT_DIR` | Docker profile and content directory. |

For a standalone docs build:

```bash
./start.sh build --config site.config.docs.mjs
./start.sh serve --config site.config.docs.mjs
```
