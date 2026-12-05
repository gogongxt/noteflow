// Scaffold one page: a loose <name>.md leaf carrying a fresh date and abbrlink.
// The file it writes parses through the same frontmatter reader the build uses,
// and its visibility is reported by the build's own resolver.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, BuildError, argPath, runCli, toPosix } from '../core/util.ts';
import { computeAbbrlink } from '../content/abbrlink.ts';
import { parseNote } from '../content/frontmatter.ts';
import { PAGE_FILE, RESERVED_ROOT, SORT_FILE } from '../content/scan.ts';
import { pageAt } from '../content/visibility.ts';
import { loadConfig, repoPath, ROOT } from '../core/config.ts';
import { maybeHelp } from './help.ts';

maybeHelp('new');

runCli(async () => {
  const args = parseArgs(process.argv.slice(2));
  const title = args._[0];
  if (!title) {
    console.error('Usage: ./start.sh new "Title" [--dir <subdir>] [--public] [--date YYYY-MM-DD] [--config <file>] [--content <dir>]');
    console.error('       Run ./start.sh new --help for the flags.');
    process.exit(1);
  }
  const configArg = typeof args.config === 'string' ? argPath('--config', args.config, ROOT) : undefined;
  const contentRoot =
    typeof args.content === 'string' ? argPath('--content', args.content, ROOT) : repoPath((await loadConfig(configArg)).contentDir);
  const subDir = typeof args.dir === 'string' ? args.dir : '';
  const isPublic = args.public === true;
  // Local date; toISOString would slip a day past midnight in UTC+8.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const date = typeof args.date === 'string' ? args.date : today;

  const parent = path.resolve(contentRoot, subDir);
  if (!parent.startsWith(path.resolve(contentRoot) + path.sep) && parent !== path.resolve(contentRoot)) {
    throw new BuildError(`Directory escapes the content root: ${subDir}`);
  }
  for (const seg of toPosix(path.relative(contentRoot, parent)).split('/').filter(Boolean)) {
    if (seg.startsWith('.') || seg.startsWith('_')) {
      throw new BuildError(`--dir names a hidden directory the build skips: ${seg}`);
    }
  }
  // A directory there would collide with an existing leaf `<name>.md`.
  if (subDir && fs.existsSync(`${parent}.md`)) {
    throw new BuildError(`${subDir}.md already exists; a page and a directory cannot share a name`);
  }
  const safeName = String(title).replace(/[\\/:*?"<>|#]/g, '_').trim();
  if (!safeName) throw new BuildError(`Title has no usable characters for a filename: ${JSON.stringify(String(title))}`);
  // A name the build would skip (hidden) or refuse (a reserved route at the root).
  if (safeName.startsWith('.') || safeName.startsWith('_')) {
    throw new BuildError(`A name starting with '.' or '_' is hidden from the build: ${JSON.stringify(safeName)}`);
  }
  if (safeName === SORT_FILE) throw new BuildError(`"${SORT_FILE}" is the ordering file, not a page name`);
  // `index.md` is the directory's own page, and on a case-insensitive volume
  // `Index.md` is the same file: refuse to overwrite it.
  if (`${safeName}.md`.toLowerCase() === PAGE_FILE) {
    throw new BuildError(`"${safeName}.md" would be the directory's own page; pick another title`);
  }
  if (!subDir && RESERVED_ROOT.has(safeName.toLowerCase())) {
    throw new BuildError(`"${safeName}" collides with a builder route; pick another title`);
  }
  // A leaf file and a same-named directory share the name, and a case-insensitive
  // volume merges `Note.md` with `note.md`; compare folded names against both.
  const taken = new Set(fs.existsSync(parent) ? fs.readdirSync(parent).map((e) => e.normalize('NFC').toLowerCase()) : []);
  let name = safeName;
  let n = 2;
  while (taken.has(name.toLowerCase()) || taken.has(`${name}.md`.toLowerCase())) name = `${safeName}-${n++}`;
  const file = path.join(parent, `${name}.md`);
  const rel = toPosix(path.relative(contentRoot, file));

  // What the build will do with the page, before it exists.
  const page = pageAt(contentRoot, parent, isPublic ? true : undefined);
  if (isPublic && page.sealed) {
    throw new BuildError(`Cannot create a public page at ${rel}: a public: false above it seals this directory.`);
  }
  fs.mkdirSync(parent, { recursive: true });

  // Published by default: nothing to write. A sealed directory gets an explicit
  // `public: false` so the page is honestly marked private.
  const publicLine = page.sealed ? 'public: false' : null;
  const abbrlink = computeAbbrlink(String(title), date);
  const fm = ['---', `title: ${JSON.stringify(String(title))}`, `date: ${date}`, ...(publicLine ? [publicLine] : []), `abbrlink: "${abbrlink}"`, '---', '', ''].join('\n');
  fs.writeFileSync(file, fm);

  console.log(`✓ Created ${rel}`);
  console.log(`  URL: /posts/${abbrlink}`);
  if (page.sealed) console.log('  Private: a public: false above it seals this directory');
  else console.log('  Published by default (add public: false to keep it private)');
  const sort = toPosix(path.relative(contentRoot, path.join(parent, SORT_FILE))) || SORT_FILE;
  console.log(`  To pin its sort order, add "${name}" to ${sort}`);

  const parsed = parseNote(fs.readFileSync(file, 'utf8'));
  if (parsed.error || String(parsed.data?.abbrlink) !== abbrlink) throw new BuildError('Generated file failed to parse');
});
