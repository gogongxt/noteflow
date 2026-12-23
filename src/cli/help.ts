import { fatal, parseArgs, type CliArgs } from '../core/util.ts';

interface HelpSpec {
  usage: string;
  summary: string;
  sections: { title: string; rows: [flag: string, text: string][] }[];
}

const HELP = {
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
          ['--public-only', 'disable the private tree and admin login (--no-public-only overrides publicOnly: true)'],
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
          ['--port <n>', 'listen port (default: PORT, else 7060)'],
          ['--host <addr>', 'interface to listen on (default: 127.0.0.1)'],
          ['<build flags>', 'build and preview the same --out and --private-out directories'],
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
      'Local admin-login setup for the private-enabled tree: setup asks for authenticator display labels (not login credentials) and a password twice, prints a QR code, verifies its 6-digit code, then prints the NOTEFLOW_AUTH_* environment variables. They override auth in notes/site.config.local.mjs when set. No files are changed. Requires an interactive terminal.',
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
} satisfies Record<string, HelpSpec>;

const COL = 26;

function printHelp(command: keyof typeof HELP): never {
  const spec = HELP[command];
  const out = [`Usage: ${spec.usage}`, '', spec.summary];
  for (const { title, rows } of spec.sections) {
    out.push('', `${title}:`);
    for (const [flag, text] of rows) out.push(`  ${flag.padEnd(COL)}${text}`);
  }
  out.push('', 'Run ./start.sh --help for the command list.');
  process.stdout.write(out.join('\n') + '\n');
  process.exit(0);
}

export function cliArgs(command: keyof typeof HELP, argv = process.argv.slice(2)): CliArgs {
  if (argv.includes('--help') || argv.includes('-h')) printHelp(command);
  try {
    return parseArgs(argv);
  } catch (err) {
    fatal(err);
  }
}
