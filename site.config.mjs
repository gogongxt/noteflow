// Site configuration — the only file you need to edit to run NoteFlow on your
// own content. CLI flags (--content, --out) and the PANDOC_BIN env var take
// precedence over the values here.
//
// Plain JavaScript on purpose: copy this file to site.config.local.mjs at the
// root of your notes repository and keep only your overrides. That personal
// override (gitignored) is merged on top of this one and travels with the notes.
//
// The @type comment is checked by `npx tsc --noEmit` (checkJs) and costs
// nothing at runtime.
/** @type {import('./src/core/config.ts').AppConfig} */
export default {
  url: 'https://example.com',
  siteName: 'my notes',
  lang: 'en',
  description: 'Personal knowledge base and blog',

  // With the default notes/ absent, start.sh uses docs/ as a demo. Explicit
  // profiles and custom content directories never fall back.
  contentDir: 'notes',
  outDir: 'dist',
  themeDir: 'themes/default',
  cacheDir: '.cache',
  manifestFile: '.build-manifest.json',

  // Note URLs: built as posts/<abbrlink>/index.html, exposed as extensionless paths.
  postPattern: '/posts/{abbrlink}',
  pageSize: { home: 20, feed: 20 },

  // Diagram theme: 'redux-color' (default), 'redux', 'neo' or mermaid's stock 'default'.
  // See docs/Configuration.md; the dark mode is derived from the same choice.
  // mermaid: { theme: 'neo' },

  // Optional: a trusted, square SVG or PNG for the header and browser tab.
  // siteIcon: 'notes/icon.svg',

  // Optional: a header GitHub icon linking to your repository. Remove to hide.
  // repoUrl: 'https://github.com/you/your-notes',

  // Optional: hovering a note's title shows a pencil that opens that file's
  // edit page in your forge (Gitea by default; 'github' and 'gitlab' supported).
  // edit: {
  //   repoUrl: 'https://git.example.com/you/notes',
  //   branch: 'main',        // default 'main'
  //   provider: 'gitea',     // default 'gitea'
  //   root: 'docs',          // where the content dir sits in the repo; '' when it is the repo root
  // },

  // Footer: omit the block for "© <year> <siteName>", the "Powered by NoteFlow"
  // credit and the author line. Every field is optional and renders only when
  // set; the generator credit is the only piece on by default.
  // footer: {
  //   copyright: '© {year} {site}',      // {year} and {site} are filled in
  //   since: 2024,                       // makes the year a 2024–<this year> range
  //   copyrightUrl: '/about',            // link the © line (site path or URL)
  //   author: 'you',                     // renders "By you" after the © line
  //   authorUrl: 'https://github.com/you',
  //   icp: '京ICP备00000000号',        // 备案号, linked to beian.miit.gov.cn
  //   credit: false,                     // drop "Powered by NoteFlow" and its links
  // },

  // Comments via GitHub Discussions: add a giscus block (repo, repoId, …)
  // to enable; remove it to disable (frame-src becomes 'none').
  // giscus: { repo: 'user/repo', repoId: '…', category: 'Announcements', categoryId: '…' },

  // Admin login for the private-enabled tree (dist-private/, built by default;
  // `publicOnly: true` skips it). Generate values with `./start.sh auth
  // password` and `./start.sh auth totp`; set them in the serving host's
  // environment: NOTEFLOW_AUTH_PASSWORD_HASH / NOTEFLOW_AUTH_TOTP_SECRET.
  // Environment variables override the notes config when set.
  // auth: {
  //   passwordHash: 'scrypt:16384:8:1:…',
  //   totpSecret: 'BASE32…',            // optional second factor
  //   sessionHours: 12,
  // },
  // privateOutDir: 'dist-private',      // default: <outDir>-private
  // publicOnly: false,                  // build only dist/
};
