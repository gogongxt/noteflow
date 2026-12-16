// `--help` for the CLI commands: one registry, printed by each command before
// it reads config or starts work (maybeHelp), and by start.sh before dispatch
// (`node src/cli/help.ts <command>`), so a help request never builds or serves.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface HelpSpec {
  usage: string;
  summary: string;
  sections: { title: string; rows: [flag: string, text: string][] }[];
}

const HELP: Record<string, HelpSpec> = {
  build: {
    usage: './start.sh build [--config <file>] [--content <dir>] [--out <dir>] [flags]',
    summary:
      'Convert the content tree into outDir; the first build writes missing abbrlinks (and dates) into the notes\' frontmatter.',
    sections: [
      {
        title: 'Paths',
        rows: [
          ['--config <file>', 'named profile (e.g. site.config.docs.mjs); replaces the personal config stack'],
          ['--content <dir>', 'content tree (default: contentDir)'],
          ['--out <dir>', 'output directory (default: outDir)'],
          ['--manifest <file>', 'build manifest (default: manifestFile)'],
        ],
      },
      {
        title: 'Modes',
        rows: [
          ['--check', 'CI gate: writes outDir, but no abbrlinks, cache entries or network requests'],
          ['--reproducible', 'stamp the build from SOURCE_DATE_EPOCH (0 when unset) instead of now'],
          ['--public-only', 'build only the public tree (skip the private-enabled tree); also config publicOnly'],
          ['--private-out <dir>', 'output of the private-enabled tree (default: privateOutDir, else <outDir>-private)'],
          ['--private-manifest <file>', 'manifest of the private-enabled tree (default: <manifestFile> with .private.json)'],
        ],
      },
      {
        title: 'Build',
        rows: [
          ['--no-render-cache', 're-convert every page and recompute every kept result; existing cache entries are left alone'],
          ['--no-mermaid', 'skip diagram prerendering (alias: --skip-mermaid)'],
          ['--strict-mermaid', 'fail when Chromium is missing instead of showing diagrams as source'],
          ['--skip-audit', 'waive only the "style hashes are complete" claim; other audit findings still fail'],
          ['--allow-private-assets', 'publish attachments under private content (warns; off by default)'],
        ],
      },
      {
        title: 'Link cards and images',
        rows: [
          ['--no-link-fetch', 'use cached metadata only; never touch the network'],
          ['--refresh-links', 'refetch cached entries (needs network)'],
          ['--link-cache <dir>', 'cache directory (default: cacheDir/link-previews)'],
          ['--no-image-probe', 'measure external image sizes from cache only; never touch the network'],
        ],
      },
    ],
  },
  serve: {
    usage: './start.sh serve [port] [--config <file>] [--root <dir>] [--port <n>] [--host <addr>] [--dev] [flags]',
    summary: "Preview an existing build with production's CSP and cache policy (minus upgrade-insecure-requests).",
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile; resolves the site URL and base path'],
          ['--content <dir>', 'content tree the config resolves against'],
          ['--root <dir>', 'directory to serve (default: outDir)'],
          ['--private-root <dir>', 'private-enabled tree behind the admin login (default: privateOutDir, else <root>-private)'],
          ['--port <n>', 'listen port (default: PORT, else 7060)'],
          ['--host <addr>', 'interface to listen on (default: 127.0.0.1; a container passes 0.0.0.0)'],
          ['--dev', 'reload open pages once a rebuild lands (./start.sh watch passes it)'],
          ['--sync', "also run the config's sync block as a mirror daemon (requires one); with sync.webhookSecret set it answers POST /__sync to poll on demand"],
        ],
      },
    ],
  },
  watch: {
    usage: './start.sh watch [--config <file>] [--content <dir>] [build flags]',
    summary:
      'Rebuild on changes under the content tree, theme, src/ and the config files, preview the result, and reload open pages once a build lands.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile'],
          ['--content <dir>', 'content tree'],
          ['<build flags>', 'every flag of ./start.sh build is forwarded to each rebuild'],
        ],
      },
    ],
  },
  sync: {
    usage: './start.sh sync [--config <file>] [--content <dir>] [--out <dir>] [--build] [build flags]',
    summary:
      'Mirror the notes from their git remote once: clone or reset onto its tip, rebuild when anything moved (or outDir has no build), push new abbrlinks back. Requires a sync block in the config.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile'],
          ['--content <dir>', 'content tree (clone target; default: contentDir)'],
          ['--out <dir>', 'output directory to check and build into (default: outDir)'],
          ['--build', 'rebuild even when the remote is already up to date'],
          ['<build flags>', 'remaining flags are passed to the build child'],
        ],
      },
    ],
  },
  clean: {
    usage: './start.sh clean [--config <file>] [--content <dir>] [--out <dir>]',
    summary:
      "Remove outDir and the builder's caches (render, mermaid, link-previews) under cacheDir; cacheDir itself only once nothing else is left in it.",
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile'],
          ['--content <dir>', 'content tree (a delete target may never be or contain it)'],
          ['--out <dir>', 'output directory (default: outDir)'],
        ],
      },
    ],
  },
  new: {
    usage: './start.sh new "Title" [--dir <subdir>] [--public] [--date YYYY-MM-DD] [--config <file>] [--content <dir>]',
    summary: 'Scaffold a loose leaf page with a fresh date and abbrlink.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--dir <subdir>', 'place the note in this content subdirectory (created if missing)'],
          ['--public', 'assert the page is public; inside a sealed directory the command refuses'],
          ['--date <YYYY-MM-DD>', 'frontmatter date (default: today, local time)'],
          ['--config <file>', 'named profile whose contentDir is the target'],
          ['--content <dir>', 'target content tree (default: contentDir)'],
        ],
      },
    ],
  },
  lint: {
    usage: './start.sh lint [--config <file>] [--content <dir>]',
    summary:
      'Check the content for the author: public notes without a description, duplicate titles (ones several public notes share, and ones a private note shares), and orphan notes that nothing links to. Any unresolved reference fails it. Writes nothing; exit 1 when there is a finding.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile'],
          ['--content <dir>', 'content tree (default: contentDir)'],
        ],
      },
    ],
  },
  'config-print': {
    usage: 'node src/cli/config-print.ts [--config <file>] <key> [key...] | --exists <key>',
    summary: 'Print resolved config values for shell scripts: one per line, or an exit status with --exists.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['--config <file>', 'named profile'],
          ['--exists <key>', 'exit 0 when the key has a value, 1 when not'],
          ['--project-root-config', 'ignore a site.config.local.mjs at the content root'],
          ['<key>...', 'config keys to print, one value per line'],
        ],
      },
    ],
  },
  'gen-nginx': {
    usage: 'node src/cli/gen-nginx.ts [<manifest>] [--config <file>] [--out <file>] [--redirects-out <file>]',
    summary: 'Emit the nginx security-header snippet (CSP hashes) from a build manifest and the redirects{} table as location blocks; each block goes to its file, else to stdout.',
    sections: [
      {
        title: 'Flags',
        rows: [
          ['<manifest>', 'build manifest to read (default: manifestFile)'],
          ['--config <file>', 'config for the site URL and framing origins'],
          ['--out <file>', 'write the snippet here instead of stdout'],
          ['--redirects-out <file>', 'write the redirect location blocks here instead of stdout'],
        ],
      },
    ],
  },
  auth: {
    usage: './start.sh auth setup | ./start.sh auth password [--password <pw>] | ./start.sh auth totp',
    summary:
      'Local admin-login setup for the private-enabled tree: setup asks for authenticator display labels (not login credentials) and a password twice, prints a QR code, verifies its 6-digit code, then prints a complete auth block. Install it in the serving host\'s site.config.local.mjs (or use the NOTEFLOW_AUTH_* env vars), never in the notes repository. No files are changed. Requires an interactive terminal.',
    sections: [
      {
        title: 'Subcommands',
        rows: [
          ['setup', 'recommended: password confirmation + QR enrollment + code verification'],
          ['password', 'hash a password (prompts without echo on a tty, else reads stdin); at least 8 characters'],
          ['--password <pw>', 'non-interactive password input (a shell history hazard)'],
          ['totp', 'print a fresh TOTP QR code, secret and otpauth:// URL; no code verification'],
        ],
      },
    ],
  },
  doctor: {
    usage: './start.sh doctor',
    summary: 'Check the local dependencies: node ≥ 22.18, pandoc ≥ 3.0, the content directory, and Chromium when the content has diagrams.',
    sections: [],
  },
  deploy: {
    usage: './start.sh deploy',
    summary:
      'Build the personal stack, then run scripts/deploy.sh: verify the manifest hash, rsync a release, switch the current symlink. No flags (use ./start.sh build + scripts/deploy.sh for a profile).',
    sections: [],
  },
  'hash-dist': {
    usage: 'node src/cli/hash-dist.ts [<dir>]',
    summary: 'Print the dist hash exactly as the build computes it; deploy.sh compares it with the manifest.',
    sections: [
      {
        title: 'Arguments',
        rows: [['<dir>', 'directory to hash (default: outDir)']],
      },
    ],
  },
};

const COL = 26;

export function printHelp(command: string): never {
  const spec = HELP[command];
  if (!spec) {
    console.error(`unknown command: ${command} (see ./start.sh --help)`);
    process.exit(1);
  }
  const out = [`Usage: ${spec.usage}`, '', spec.summary];
  for (const { title, rows } of spec.sections) {
    out.push('', `${title}:`);
    for (const [flag, text] of rows) out.push(`  ${flag.padEnd(COL)}${text}`);
  }
  out.push('', 'Run ./start.sh --help for the command list.');
  process.stdout.write(out.join('\n') + '\n');
  process.exit(0);
}

/** `--help`/`-h` in argv: print this command's help and exit 0. */
export function maybeHelp(command: string, argv: readonly string[] = process.argv.slice(2)): void {
  if (argv.includes('--help') || argv.includes('-h')) printHelp(command);
}

// Runnable as `node src/cli/help.ts <command>` (start.sh prints help this way
// before dispatch, including for commands it starts itself).
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  printHelp(process.argv[2] ?? '');
}
