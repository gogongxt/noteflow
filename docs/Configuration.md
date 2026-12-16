---
title: Configuration
public: true
description: site.config.mjs — every path and site setting resolves through here
abbrlink: "5ec70f90"
---

All configuration lives in `site.config.mjs`; CLI flags and environment variables (see [Command line](#command-line)) take precedence over it. Personal overrides go in a gitignored `site.config.local.mjs`, which merges on top.

# Where the personal override lives

One file name, two allowed locations — the project root wins if both exist:

- `./site.config.local.mjs` — the checkout's own personal values.
- `<contentDir>/site.config.local.mjs` — so the settings travel with the notes
  repo; drop the same file there and it keeps working unchanged.

The template and the override are the same kind of file — plain JavaScript with
a default-exported object and no imports — so `cp site.config.mjs
site.config.local.mjs` is a working starting point: delete what you do not need,
keep what you change. `.mjs` keeps it loading from a bare notes repo that has
no `package.json` declaring a module type. A named `--config` profile (e.g.
`site.config.docs.mjs`) replaces this whole stack; no local override is read then.

An unknown key — a typo like `siteNmae` — fails the build and names the file,
rather than silently leaving the setting at its default. The `@type` JSDoc
comment at the top of the template gives editors autocomplete; `npx tsc
--noEmit` checks both shipped profiles through it.

| Key | Meaning |
| --- | --- |
| `url` | Absolute site URL. Its **pathname is the base path**: `https://user.github.io/noteflow` makes every emitted link carry `/noteflow` (GitHub Pages project site); an empty path builds for a root deployment. |
| `siteName` / `lang` / `description` | Site identity. `lang` is the page's HTML language and selects the interface text: a code starting with `zh` gives the Chinese chrome, anything else the English one. Note text is never translated. |
| `contentDir` / `outDir` | Markdown tree and build output, repo-relative. `outDir` may not be, contain, or sit inside the content tree, `src/` or the theme, and may not be or contain the project root or your home directory: a build deletes whatever it did not just emit, so that would erase its own input. It must also be empty or a previous build's output — the build refuses to take over any other directory, whatever it holds. `cacheDir` follows the same overlap rule. |
| `themeDir` / `cacheDir` / `manifestFile` | Theme directory, caches (mermaid prerender, link-card metadata, per-page render results), and the build manifest. Path fields resolve against the project root; an absolute path is taken as-is, `~` is rejected (node never expands it). |
| `postPattern` | URL shape of a note, `/posts/{abbrlink}` by default. |
| `redirects` | Old addresses the site keeps answering: `{ '/old': '/new' }`, values are site paths or absolute `https://` URLs. The build writes a forwarding page per key and the preview server answers `301`; see below. |
| `mermaid` | Diagram theme: `theme` (see below) and CSS-colour `themeVariables` overrides. |
| `pageSize` | Entries per page for the home list and the feed. |
| `feedFullText` | Also carry each note's whole body in the feed, as `content:encoded`, for readers that show whole notes. On by default; the lead stays the `<description>`. |
| `giscus` | Comments via GitHub Discussions; remove the block to disable. |
| `repoUrl` | A repository URL shown as a GitHub icon in the header, opening in a new tab. Unset hides it — that is the default, so a site you deploy does not inherit this project's link. |
| `edit` | Links every page to its source file in a Git forge: hovering the page title reveals a pencil that opens the file's edit page. Unset hides it. See below. |
| `sync` | Turn the serving host into a mirror of the notes repository: clone, poll, rebuild on change. Unset: no syncing. See below. |
| `cspMeta` | Also carry the CSP in a `<meta>` tag — for hosts that cannot send response headers (GitHub Pages). |
| `footer` | The site footer. Every field is optional and renders only when set; see below. |
| `privateOutDir` / `privateManifestFile` / `publicOnly` | The private-enabled tree (default `outDir` with `-private` appended, manifest `manifestFile` with `.private.json`) and the switch that turns it off; see [Private content and the admin login](#private-content-and-the-admin-login). |
| `auth` | Admin login that unlocks the private-enabled tree: `passwordHash` (from `./start.sh auth password`), optional `totpSecret` (from `./start.sh auth totp`), `totpIssuer`, `totpAccount`, `sessionHours` (default 12), `rememberDays` (default 30), `maxAttempts` (default 5 per IP per `windowMinutes`, default 15). See below. |

# Diagram theme

Mermaid diagrams pick one of the packages' built-in themes; the default is `redux-color`, so diagrams are colour-coded without any configuration. The build renders both modes, so a light theme is paired with its dark twin automatically — pick one name and both follow:

```ts
mermaid: {
  theme: 'redux-color',                        // redux-color (default) | redux | neo | default
  themeVariables: { primaryColor: '#ECECFE' }, // optional CSS-colour overrides, both modes
},
```

| `theme` | Look |
| --- | --- |
| `redux-color` | mermaid.ai's own palette: each cluster, entity and participant gets a colour from a categorical set (the build's default). |
| `default` | mermaid's stock purple/slate theme. |
| `redux` | The same palette, without the per-element colouring. |
| `neo` | The neo shape language with gradient borders. |

`redux-color` and `redux` also switch the diagram's shape language to `look: 'neo'` (rounded, thicker borders, soft shadows), which is how they are drawn on mermaid.ai. Per-diagram `classDef`/`style` in a note still override the theme's colours. `themeVariables.fontFamily` is not accepted — label metrics are measured with the theme's font, so the two must agree; override the theme's font instead.

# Build cache

`cacheDir` holds five caches, all of them derived data you can delete at any time:

- `mermaid/` — rendered diagram SVGs, keyed by diagram source.
- `link-previews/` — fetched Open Graph metadata for link cards.
- `image-sizes/` — external images' pixel dimensions, so a lazy image reserves
  its box; a failed probe is retried after a short TTL.
- `render/` — each page's pandoc output and body HTML. A page is reused only
  when its source, its URL, the attachments it references, the builder's own
  source and the versions of `sanitize-html`/`parse5` are all unchanged, so a
  warm rebuild skips pandoc for every page you did not touch and a library
  upgrade still re-converts.
- `derived/` — what the build computes from finished output: the audit's
  result for each html/xml/json document, and each page's search documents.
  Each is kept under a hash of the bytes and of everything else it depends on,
  so a rebuild parses only the documents that changed — the build log says how
  many it kept. Any change under `src/` empties it.

`--check` writes none of them. To ignore them — for example to prove a suspicious page really is stale-proof —
add `--no-render-cache`: every page converts, every audit result and search
document is computed again, and existing entries are left alone (refreshed by
a normal build). `./start.sh check --no-render-cache` is
then a cold verification: nothing read, nothing written.

`./start.sh clean` removes `outDir` and these five directories — and
`cacheDir` itself only once nothing else is left in it, so a directory shared
with other tools keeps their files. Both paths pass the overlap checks above
first, so a mistyped `cacheDir` (the content tree, for instance) deletes
nothing.

# Private content and the admin login

Private pages never enter `dist/`. The build also writes the full site,
private pages included, to `privateOutDir` (default `dist-private/`). The Node
server (`./start.sh serve` or the container) serves that tree only after admin
login; anonymous requests get a sign-in prompt. Static hosts and `deploy` use
only `dist/`. Set `publicOnly: true` or `--public-only` to skip the second tree.

```ts
auth: {
  passwordHash: 'scrypt$16384$8$1$…',  // ./start.sh auth password
  totpSecret: 'BASE32…',               // ./start.sh auth totp (optional second factor)
  // totpIssuer: 'NoteFlow',           // authenticator label; default NoteFlow
  // totpAccount: 'admin',
  // sessionHours: 12,                 // session lifetime
  // rememberDays: 30,                 // "remember me" lifetime
  // maxAttempts: 5,                   // failed logins per IP per window before 429
  // windowMinutes: 15,
},
```

- **Guided setup.** On the serving host, run `./start.sh auth setup`. It asks
  for the authenticator's issuer and account display labels (these are not
  login credentials; Enter keeps `NoteFlow` and `admin`), then asks for a
  new password twice without echoing it, displays a QR code for your
  authenticator app, and asks for its 6-digit code to confirm enrollment. Only
  after that succeeds does it print a complete `auth` block to copy into the
  serving host's `site.config.local.mjs`. Default labels are omitted; changing
  them later does not change the secret or codes. The command changes no files
  and never opens a browser-accessible setup endpoint; rerunning it replaces
  the credentials only when you install the new block and restart the server.
  Keep `auth` in that local config or environment, not in the notes repository.
- **Individual steps.** `./start.sh auth password` generates a salted scrypt
  hash (minimum 8 characters). `./start.sh auth totp` generates a secret and
  displays the same QR code, plus an `otpauth://` URL for manual import; unlike
  `setup`, it does not ask for a code to confirm enrollment.
- **Optional TOTP.** Login requires the authenticator's 6-digit code whenever
  `totpSecret` is configured; accepted codes cannot be replayed.
- **Environment.** `NOTEFLOW_AUTH_PASSWORD_HASH` and
  `NOTEFLOW_AUTH_TOTP_SECRET` replace or supply the corresponding config
  values, useful for containers.
- **Sessions.** Login is at `<base>/login`. Cookies are `HttpOnly` and
  `SameSite=Lax`, with `Secure` behind HTTPS. Failures are rate-limited per
  client IP; sign-out is a same-origin POST. Remember-me sessions last at most
  `rememberDays`, even with regular use. Set `NOTEFLOW_AUTH_LOG=off` to silence auth logs.
- **Reverse proxies.** Only loopback and IPs/CIDRs in
  `NOTEFLOW_TRUSTED_PROXIES` may supply forwarding headers. The nearest
  trusted edge must set `X-Forwarded-For` to the client IP; do not expose Node
  directly to untrusted networks.
- **Fail closed.** Without a valid password hash, login answers `503` and the
  private tree is never served. Sessions live in memory: restarting signs
  everyone out, and multiple instances need sticky sessions.

# Footer

Every page ends in one quiet line: the "Powered by NoteFlow" credit carrying the theme mark, then the copyright line and an optional author credit on the left, with the filing number at the right end. Without configuration the © line reads `© <year> <siteName>` and links this project. The `footer` block changes any of those pieces:

```ts
footer: {
  copyright: '© {year} {site}',   // {year} → the build year, {site} → siteName
  since: 2024,                    // renders "2024–2026" once the year has moved on
  copyrightUrl: '/about',         // link the © line: a site path or an absolute URL
  author: 'you',                  // renders "By you" after the © line
  authorUrl: 'https://github.com/you',
  icp: '京ICP备00000000号',        // 备案号, linked to beian.miit.gov.cn
  icpUrl: 'https://beian.miit.gov.cn/',  // optional: point the 备案 link elsewhere
  credit: false,                  // drop "Powered by NoteFlow" and its links
},
```

- `copyright` supports `{year}` and `{site}`; without `since` the year is the build year.
- `copyrightUrl` and `authorUrl` accept `/site/paths` and `http(s)://`, `mailto:` and `tel:` URLs. Off-site links open in a new tab, matching the link policy used throughout the site.
- `author` renders `By <name>`, optionally linked; unset renders nothing.
- `icp` prints the filing number and links it to the MIIT query page. Set `icpUrl` if your filing is queried at another address.
- Without `copyrightUrl` the © line links this project; setting it retargets that one link.
- `credit` is on by default and renders `Powered by NoteFlow` — the theme mark and the name as one link back to this project — leading the row. `credit: false` drops that credit and the mark with it; an unconfigured © line then renders as plain text.

Footer links are audited like every other link: a site path must exist in the output, and an off-site link without a new-tab target fails the build.

# Edit links

The intended setup keeps the content tree in its own Git repository. An `edit` block connects the two: every page title gains a pencil on hover, and it opens that exact file in your forge's editor.

```ts
edit: {
  repoUrl: 'https://git.example.com/you/notes', // the repository's web URL
  branch: 'main',        // the branch the site builds from, 'main' by default
  provider: 'gitea',     // edit-route shape: 'gitea' (default), 'github' or 'gitlab'
  root: 'docs',          // where the content directory sits in the repo; omit when it is the repo root
},
```

The built URL is `{repoUrl}/_edit/{branch}/{path}` for Gitea — `/edit/…` on GitHub, `/-/edit/…` on GitLab. Files are addressed as they sit in the content tree: a leaf article is `Notes/foo.md`, a directory's own article is `Notes/foo/index.md`.

# Redirects

When a note is merged into another, gets a new `abbrlink`, or its directory moves, every link to the old URL — from other sites, search engines, chat logs — would otherwise be a 404. A `redirects` table keeps the old addresses answering:

```ts
redirects: {
  '/posts/0a1b2c3d': '/posts/5ec70f90',     // a note whose abbrlink changed
  '/notes/intro': '/guide/introduction',     // a directory that moved
  '/old-home': 'https://elsewhere.example/', // content that left the site
},
```

- Keys are site paths without the base path (`/posts/x`, `/guide/`, `/guide`); the base path of `url` is added like everywhere else. A key may not end in `.html` unless it is one of the legacy `/posts/<abbrlink>.html` URLs the server already redirects.
- Values are site paths (base path added) or absolute `https://` URLs.
- Every key becomes `<key>/index.html` in the output — a tiny page with a `<meta http-equiv="refresh">`, a canonical link to the target, `noindex`, and one plain link for readers whose browser ignores the refresh. No script, no style: it passes the output audit like any other page.
- The preview server answers each key with `301 Location` (the query string is kept), reading the table the build writes into `redirects.json` next to the pages; for nginx, `gen-nginx --redirects-out` writes the `location = … { return 301 …; }` block (see [Deployment](https://gogongxt.github.io/noteflow/posts/211fd193#self-hosting-with-nginx-production)).
- **The build fails closed, naming the key**, on: an empty or malformed key; a value that is a relative path or another scheme; a target that is neither an absolute URL nor an existing public page or file of the build output (so a redirect can never point at a 404 or at private content); a target that is itself a key (chains must be resolved by hand); the same key twice (also after trimming a trailing slash — `/a` and `/a/` are the same address); a key that is an existing page (two addresses for one page).

# Git mirroring (`sync`)

Edit your notes wherever you edit them, `git push`, and the site follows. A `sync` block configures the mirror daemon; on a serving host `./start.sh serve --sync --host 0.0.0.0` (the docker entrypoint passes both flags) arms it: it clones the repository on first start, polls `git ls-remote` every `intervalSec`, and when the branch tip has moved it fetches, hard-resets the content dir onto it and rebuilds. The flag is deliberate — the config block travels with the notes repository, and it alone must not turn every machine's preview into a resetting mirror; the container arms it only from the project-root copy (or a profile), so a notes-tree block cannot reset a bind mount.

```ts
sync: {
  remote: 'https://gdt_<token>@git.example.com/you/notes.git',  // or ssh://…
  branch: 'master',     // the branch the site follows, 'master' by default
  intervalSec: 15,      // poll interval in seconds; failures back off up to 5×
  proxy: 'http://127.0.0.1:7890',  // optional: http proxy for http(s) remotes
  webhookSecret: '<random token>',  // optional: a webhook triggers a poll now
},
```

`proxy` exists for hosts whose git remote sits behind a network restriction — a notes repository on GitHub, say. `''` explicitly disables proxies inherited from the environment (`http_proxy`/`https_proxy` reach git out of the box otherwise). It applies to http(s) remotes only; for ssh use `GIT_SSH_COMMAND` with your own ssh config.

`webhookSecret` shortens the latency from "up to `intervalSec`" to "one poll" when the forge tells the site a push just landed. Set it and the mirror answers `POST /__sync`: with the secret in the `X-Webhook-Token` header (or `Authorization: Bearer <secret>`) it arms a poll immediately and returns `202`; a wrong or missing secret is `401`, and without a configured secret the path does not exist (a `POST` is the ordinary `405`). Polling keeps running regardless, so the webhook is an accelerator, never a dependency. Point a Gitea/GitHub webhook at `https://your.site/__sync` (its payload is drained and ignored — only the secret matters). Keep the secret in the serving host's `site.config.local.mjs`, never a public config; the same `timingSafeEqual` compare means a wrong-length token leaks no timing.

An https remote carries the token in the URL (`https://<token>@host/you/notes.git`) — no ssh key, no host-key setup. The tool keeps the token out of harm's way: error messages have the credential redacted, and the mirror's clone is left without an `origin` so nothing sits in `.git/config`. Committing the token into a **private** notes repository is a deliberate trade: everyone who can read the repo can push to it (a Gitea token acts as your user, across all your repos on that host — scope it minimally when creating it). Prefer an ssh deploy key when you want a per-repository credential instead.

While `sync` is set, the content dir is a mirror, and the reset onto the remote tip is **unconditional** — a mirror never keeps local state. Two invariants follow:

- **Never merges, never preserves local edits.** `git pull` on a server invites divergence; a mirror has nothing to merge. Anything that differs from the remote — including the abbrlinks the build writes into new notes' frontmatter — is reset away on the next push without consequence: the slug is deterministic and the next build writes the same value again. Hand edits on a serving mirror are discarded just the same, so edit notes where you edit them. Untracked files are left alone (the mirror never runs `git clean`), unless the incoming commit adds a file at the same path.
- **A failed poll or build never takes the site down.** A failed poll backs off and retries; a failed build keeps serving the last good `dist/`. Only a first start with nothing to serve exits non-zero — fail-closed applies to publishing content, not to staying up.

A missing `abbrlink` is written into the note's frontmatter by the first build that meets it; the same build writes a `date` for that day when the note has none. The daemon then commits exactly those files (listed in the build manifest — never anything else) and pushes the commit back, so notes created anywhere — the gitea web UI, a plain notes checkout with no noteflow installed — get pinned and dated without any manual step. A push that loses a race to a newer commit drops the pin commit and retries after the next rebuild. The key therefore needs **push** access to the notes repository.

`./start.sh sync` runs one clone/fetch/reset/build/pin cycle and exits — enough for a cron job when you would rather not keep a process running. The ssh key and volume setup for the container are covered under [Deployment](https://gogongxt.github.io/noteflow/posts/211fd193#docker).

The `sync` block itself must survive the reset it configures: keep it in the serving host's project-root `site.config.local.mjs` (or a named profile), or commit it to the notes repository — a block edited into the notes-tree local config but left uncommitted is discarded by the first reset. And arm the daemon (`--sync`) only on serving hosts: on a machine where you edit notes, it would keep resetting your work-in-progress away.

# Command line

`./start.sh <command>` is the entry point; the Node scripts behind it (`node src/cli/build.ts …`) take the same flags. `./start.sh <command> --help` (or `-h`) prints that command's flags and exits without reading config, and every command accepts `--config <file>` for a [named profile](#named-profiles). Two spellings work everywhere: `--flag=value` and `--no-flag` (which sets a boolean flag off).

## build / check

```bash
./start.sh build [--config <file>] [--content <dir>] [--out <dir>] [flags]
./start.sh check [flags]     # the same build with --check implied
```

`build` converts the content tree into `outDir` and writes missing abbrlinks (and a date, when a note has none) into the notes' frontmatter. A new note's slug is deterministic, so a later title edit cannot change its URL.

| Flag | Meaning |
| --- | --- |
| `--config <file>` | Named profile; replaces the personal config stack. |
| `--content <dir>` | Content tree (default: `contentDir`). |
| `--out <dir>` | Output directory (default: `outDir`). |
| `--manifest <file>` | Build manifest (default: `manifestFile`). |
| `--check` | CI gate: writes `outDir`, but no abbrlinks, no cache entries and no network requests (missing abbrlinks are computed on the fly). It also prints the private notes it skipped and their titles to the terminal — a dry run is when an author wants to confirm nothing slipped through — which never enters `outDir`. `./start.sh check` implies this flag. Like a normal build it writes the private-enabled tree too unless `--public-only`. |
| `--reproducible` | Stamp the build from `SOURCE_DATE_EPOCH` (or epoch 0 when unset) instead of the current time. Setting `SOURCE_DATE_EPOCH` alone turns this on too. |
| `--no-render-cache` | Re-convert every page and recompute every kept audit result and search document; existing cache entries are left alone. |
| `--no-mermaid` | Skip diagram prerendering (alias `--skip-mermaid`); diagrams show as source blocks. |
| `--strict-mermaid` | Fail when Chromium is missing instead of degrading diagrams to source. |
| `--skip-audit` | Waive only the CSP hash-coverage check, the one that proves every inline style, script and handler in the output has a published hash. Link and private-content findings still fail the build, and `gen-nginx` refuses such a manifest. |
| `--allow-private-assets` | Publish attachments that sit under private content (prints a warning per file). Off by default. |
| `--public-only` | Build only `dist/`; skip the private-enabled tree (same as `publicOnly: true`). |
| `--private-out <dir>` | Output directory of the private-enabled tree (default: `privateOutDir`, else `<outDir>-private`). It must not be, contain, or sit inside `outDir`. |
| `--private-manifest <file>` | Build manifest of the private-enabled tree (default: `<manifestFile>` with `.private.json`). |
| `--no-link-fetch` | Use cached link-card metadata only; never touch the network (`--check` implies it). |
| `--refresh-links` | Refetch cached link-card metadata (needs the network). |
| `--link-cache <dir>` | Link-card cache directory (default: `cacheDir/link-previews`). |

## serve

```bash
./start.sh serve [port] [--config <file>] [--root <dir>] [--port <n>] [--host <addr>] [--sync]
```

Serves an existing build with production's CSP and cache policy, minus `upgrade-insecure-requests` (this is plain http). The positional `port` is the shorthand for `--port`. Only the machine itself can reach it: the preview listens on `127.0.0.1`, and answers nothing but `GET` and `HEAD`.

| Flag | Meaning |
| --- | --- |
| `--config <file>` | Named profile; resolves the site URL and base path. |
| `--content <dir>` | Content tree the config resolves against. |
| `--root <dir>` | Directory to serve (default: `outDir`). |
| `--port <n>` | Listen port (default: `PORT`, else 7060). |
| `--host <addr>` | Interface to listen on (default: `127.0.0.1`). `0.0.0.0` reaches every interface — for other devices on the LAN, and for a serving host, which should keep a TLS proxy in front. |
| `--dev` | Development preview: every page gets a small script, served by the preview and never written into the output, that reloads the page once a rebuild has landed. `./start.sh watch` passes it. |
| `--sync` | Also run the config's [`sync`](#git-mirroring-sync) block as a mirror daemon; requires one. |
| `--private-root <dir>` | Private-enabled tree behind the admin login (default: `privateOutDir`, else `<root>-private`). Served only with a valid session, and only while its `build-info.json` exists. |

## watch

```bash
./start.sh watch [--config <file>] [--content <dir>] [build flags]
```

Rebuilds on changes under the content tree, the theme, `src/` and the config files, and previews the result; pages open in a browser reload by themselves once a rebuild has landed. Every `build` flag is forwarded to each rebuild.

## sync

```bash
./start.sh sync [--config <file>] [--content <dir>] [--out <dir>] [--build] [build flags]
```

One clone/fetch/reset/build/pin cycle — enough for cron; see [Git mirroring](#git-mirroring-sync). It requires a `sync` block.

| Flag | Meaning |
| --- | --- |
| `--config <file>` | Named profile. |
| `--content <dir>` | Content tree (the clone target; default: `contentDir`). |
| `--out <dir>` | Output directory to check and build into (default: `outDir`). |
| `--build` | Rebuild even when the remote is already up to date. |

## clean

```bash
./start.sh clean [--config <file>] [--content <dir>] [--out <dir>]
```

Removes `outDir`, the private-enabled tree (`privateOutDir`) and the builder's caches (`render`, `mermaid`, `link-previews`) under `cacheDir` — `cacheDir` itself only once nothing else is left in it. The same overlap guards as the build run first, so a mistyped path deletes nothing.

## new

```bash
./start.sh new "Title" [--dir <subdir>] [--public] [--date YYYY-MM-DD] [--config <file>] [--content <dir>]
```

Scaffolds a loose leaf page with a fresh date and abbrlink. `--dir` places it in (and creates) a content subdirectory; `--public` asserts it is public and is refused inside a directory sealed with `public: false`; `--date` overrides today's local date. The title is the one positional argument, and a name the build would skip or refuse (hidden, reserved route, `sort.txt`, a directory's `index.md`) is rejected up front.

## lint

```bash
./start.sh lint [--config <file>] [--content <dir>]
```

A content check for the author — what a build cannot tell one page at a time. It reports, grouped and sorted, every path relative to the content root:

- **missing description** — public notes whose front matter has no `description`, the text that cards, the feed and share previews fall back to.
- **duplicate titles** — titles several public notes share, which are hard to tell apart in search and the sidebar, and titles a public and a private note share — the private note marked `(private)`.
- **orphan notes** — public notes that no other public note's text links to. The sidebar, subpage lists, breadcrumbs and the home page's list are navigation and never count; a body link (a path, or `[[abbrlink]]`) does. A directory's own page (`index.md`) is reached through the tree and is not listed.

It reads the tree the way `check` does (the render cache is reused, never written) and writes nothing at all: no output directory, no manifest, no abbrlinks. The exit status is 1 when there is a finding and 0 when the tree is clean, so it can gate. A tree with a broken reference has nothing to lint: the failure is reported and the exit status is 1.

## auth

```bash
./start.sh auth setup
./start.sh auth password [--password <pw>]
./start.sh auth totp
```

`setup` is the recommended local enrollment: on an interactive terminal it asks for the authenticator's display labels (not login credentials; Enter keeps the defaults) and the password twice without echo, prints a QR code for an authenticator app and requires a valid 6-digit code before printing the complete `auth` block. Copy that block into the serving host's `site.config.local.mjs` and restart or recreate the server; the command itself writes nothing. The separate commands remain available for scripting: `password` hashes a password (at least 8 characters) into `auth.passwordHash`; `totp` prints a QR code, a fresh base32 `auth.totpSecret`, its issuer/account labels and an `otpauth://` URL, without verifying enrollment. See [private content and the admin login](#private-content-and-the-admin-login).

## deploy / doctor

`./start.sh deploy` builds, then runs `scripts/deploy.sh` (see [Deployment](https://gogongxt.github.io/noteflow/posts/211fd193#self-hosting-with-nginx-production)). `./start.sh doctor` checks node, pandoc, the content directory and Chromium.

# Environment variables

The builder reads these; flags win over them, and `start.sh` exports `PANDOC_BIN` from `PANDOC` for its child processes.

| Variable | Meaning |
| --- | --- |
| `PANDOC_BIN` | pandoc executable to run (default: `pandoc` on `PATH`). |
| `PANDOC` | `start.sh` only: pandoc binary to check and export as `PANDOC_BIN`. |
| `NOTEFLOW_PANDOC_PORT` | `./start.sh watch` sets it (with `NOTEFLOW_PANDOC_VERSION`, the server's version) for the builds it starts: the pandoc server it keeps for them, which a build uses when it answers and otherwise starts its own. |
| `PORT` | Preview port for `serve` (default: 7060), and the container's port (default: 8080). |
| `MERMAID_CHROMIUM` | Explicit Chromium executable for diagram prerendering. |
| `PLAYWRIGHT_BROWSERS_PATH` | Where playwright-core installed its browsers; where the build looks for Chromium when `MERMAID_CHROMIUM` is unset. |
| `HOME` / `LOCALAPPDATA` | Also searched for a playwright Chromium (`~/.cache/ms-playwright`, `ms-playwright` on Windows). |
| `SOURCE_DATE_EPOCH` | Unix seconds to use as the build time; setting it enables reproducible mode even without `--reproducible` (epoch 0 when it is not a positive integer), so the build stamp no longer depends on when the build ran. |
| `BLOG_LOG_LEVEL=quiet` | Silence the builder's `info` lines (warnings and errors still print). |
| `NOTEFLOW_AUTH_PASSWORD_HASH` | Override (or supply) `auth.passwordHash` for the server's admin login. |
| `NOTEFLOW_AUTH_TOTP_SECRET` | Override (or supply) `auth.totpSecret`; enables the second factor. |
| `NOTEFLOW_TRUSTED_PROXIES` | Comma-separated proxy IPs/CIDRs allowed to supply forwarding headers (loopback is always trusted). Required for the Docker gateway; never `0.0.0.0/0`. |

`__NOTEFLOW_SPA_CONFIG__` and `__NOTEFLOW_CSP__` are build-time placeholders in the output, not environment settings. The container entrypoint additionally reads `CONFIG` (a `site.config.*` profile) and `CONTENT_DIR` (see [Docker](https://gogongxt.github.io/noteflow/posts/211fd193#docker)); the deploy script reads `DEPLOY_HOST`, `DEPLOY_ROOT` and the optional snippet paths (see [Deployment](https://gogongxt.github.io/noteflow/posts/211fd193#self-hosting-with-nginx-production)).

# Named profiles

`--config <file>` builds from a standalone profile that replaces the personal stack (no local overrides). This documentation site is one:

```bash
./start.sh build --config site.config.docs.mjs
./start.sh serve --config site.config.docs.mjs
```
