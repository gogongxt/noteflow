// ./start.sh lint: the content check for the author. Read-only, exit 1 on a finding.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

/** A profile with the tree, the output, the cache and the manifest under `dir`. */
function site(dir: string): { profile: string; content: string; out: string; cache: string; manifest: string } {
  const content = path.join(dir, 'notes');
  const s = { profile: path.join(dir, 'site.config.mjs'), content, out: path.join(dir, 'out'), cache: path.join(dir, 'cache'), manifest: path.join(dir, 'manifest.json') };
  fs.writeFileSync(
    s.profile,
    `export default { url: 'https://example.com/site', siteName: 't', lang: 'en', contentDir: ${JSON.stringify(content)},` +
      ` outDir: ${JSON.stringify(s.out)}, themeDir: 'themes/default', cacheDir: ${JSON.stringify(s.cache)},` +
      ` manifestFile: ${JSON.stringify(s.manifest)}, postPattern: '/posts/{abbrlink}' };\n`,
  );
  return s;
}

function run(script: string, args: string[]): Result {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' },
  });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

const lint = (profile: string): Result => run('src/cli/lint.ts', ['--config', profile]);
const build = (s: ReturnType<typeof site>): Result => run('src/cli/build.ts', ['--config', s.profile, '--skip-mermaid', '--no-link-fetch', '--link-cache', path.join(path.dirname(s.profile), 'links')]);

function note(title: string, abbr: string, body: string, front = ''): string {
  return `---\ntitle: ${JSON.stringify(title)}\nabbrlink: "${abbr}"\n${front}---\n\n${body}\n`;
}

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

/** Every file under `target` (or the file itself): path → bytes and mtime. */
function snapshot(target: string): Map<string, string> {
  const out = new Map<string, string>();
  const stat = (abs: string): string => `${fs.statSync(abs).mtimeMs}:${fs.readFileSync(abs).toString('base64')}`;
  if (!fs.existsSync(target)) return out;
  if (fs.statSync(target).isFile()) return out.set('', stat(target));
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else out.set(path.relative(target, abs), stat(abs));
    }
  };
  walk(target);
  return out;
}

/** One finding of every kind, each through a different link form. */
function findingTree(content: string): void {
  write(content, 'described.md', note('Described', 'd0000001', '[[Linked]]', 'description: d\n'));
  write(content, 'linked.md', note('Linked', 'd0000002', '[described](./described.md)'));
  write(content, 'wl.md', note('Wl', 'd0000003', '[[Wl target|the target]]', 'description: w\n'));
  write(content, 'wl-target.md', note('Wl target', 'd0000004', 'No description, but linked by title.'));
  write(content, 'orphan.md', note('Orphan', 'd0000005', 'Nothing links here.', 'description: o\n'));
  write(content, 'self.md', note('Self', 'd0000006', 'A link to itself is no link in: [me](./self.md).', 'description: s\n'));
  write(content, 'dup-a.md', note('Dup', 'd0000007', '[l](./linked.md)', 'description: a\n'));
  write(content, 'dup/index.md', note('Dup', 'd0000008', 'The other public twin.', 'description: b\n'));
  // A short shared title: the audit probes private titles of six characters or
  // more wherever one names a page, which a public twin of the same name trips.
  write(content, 'shared.md', note('Duo', 'd0000009', '[d](./dup-a.md)', 'description: s\n'));
  write(content, 'secret/index.md', '---\npublic: false\ntitle: "Sealed"\n---\n');
  write(content, 'secret/twin.md', note('Duo', 'd0000010', 'Private twin of a public title.'));
  write(content, 'secret/one.md', note('Pair', 'd0000011', 'Private one.'));
  write(content, 'secret/two.md', note('Pair', 'd0000012', 'Private two.'));
  write(content, 'section/index.md', note('Section', 'd0000013', 'Lists its child, which is navigation.', 'description: x\n'));
  write(content, 'section/child.md', note('Child', 'd0000014', 'Only reachable through the subpage list.', 'description: c\n'));
}

test('lint reports each kind of finding, grouped and sorted, with paths relative to the content root; exit 1', () => {
  const s = site(tmpDir('lint-find-'));
  findingTree(s.content);
  const r = lint(s.profile);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(
    r.stdout,
    [
      'missing description',
      '  linked.md',
      '  wl-target.md',
      '',
      'duplicate titles',
      '  "Duo" — becomes ambiguous once its private note is published',
      '    secret/twin.md  (private)',
      '    shared.md',
      '  "Dup" — ambiguous for [[Dup]]',
      '    dup-a.md',
      '    dup/index.md',
      '  "Pair" — becomes ambiguous once 2 private notes are published',
      '    secret/one.md  (private)',
      '    secret/two.md  (private)',
      '',
      // A directory's own page is reached through the tree: never an orphan,
      // even when nothing links to it (section/index.md).
      'orphan notes',
      '  orphan.md',
      '  section/child.md',
      '  self.md',
      '  shared.md',
      '  wl.md',
      '',
      '✗ 13 findings in 3 groups',
      '',
    ].join('\n'),
  );
  // The report is stdout; the builder's own chatter is not part of it.
  assert.ok(!/pandoc .* server ready|render cache|Skipped mermaid/.test(r.stdout), r.stdout);
});

test('a clean tree exits 0 and says so', () => {
  const s = site(tmpDir('lint-clean-'));
  write(s.content, 'a.md', note('A', 'c0000001', 'On to [B](./b.md).', 'description: a\n'));
  write(s.content, 'b.md', note('B', 'c0000002', 'On to [[C]].', 'description: b\n'));
  write(s.content, 'c/index.md', note('C', 'c0000003', 'Back to [A](../a.md).', 'description: c\n'));
  const r = lint(s.profile);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '✓ No findings\n');
});

test('lint writes nothing: no output, no manifest, no abbrlinks, not one cache byte', () => {
  const s = site(tmpDir('lint-readonly-'));
  findingTree(s.content);
  // A diagram: lint must not render it, which would write the mermaid cache.
  write(s.content, 'diagram.md', note('Diagram', 'd0000015', '```mermaid\nflowchart LR\n  A[Request] --> B[Fetch]\n```', 'description: g\n'));
  // Warm every cache a build owns, so "nothing written" covers them too.
  const warm = build(s);
  assert.equal(warm.status, 0, warm.stdout + warm.stderr);
  assert.ok(fs.existsSync(path.join(s.out, 'build-info.json')), 'the warm-up built its output');
  const before = { content: snapshot(s.content), out: snapshot(s.out), cache: snapshot(s.cache), manifest: snapshot(s.manifest) };

  const r = lint(s.profile);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(
    { content: snapshot(s.content), out: snapshot(s.out), cache: snapshot(s.cache), manifest: snapshot(s.manifest) },
    before,
    'lint changed something on disk',
  );

  // A tree that was never built: lint leaves no output directory behind and
  // writes no abbrlink (or date) into a note that has none.
  const fresh = site(tmpDir('lint-fresh-'));
  write(fresh.content, 'a.md', note('A', 'e0000001', '[n](./new.md)', 'description: a\n'));
  const unpinned = '---\ntitle: "New note"\ndescription: n\n---\nBody.\n';
  write(fresh.content, 'new.md', unpinned);
  const cold = lint(fresh.profile);
  assert.equal(cold.status, 1, cold.stdout + cold.stderr);
  assert.match(cold.stdout, /orphan notes\n {2}a\.md\n/);
  assert.equal(fs.readFileSync(path.join(fresh.content, 'new.md'), 'utf8'), unpinned, 'no abbrlink was written into the note');
  for (const p of [fresh.out, fresh.cache, fresh.manifest]) assert.ok(!fs.existsSync(p), `${p} was created`);
});

test('a tree that does not build does not lint: the failure is reported and the exit status is 1', () => {
  const s = site(tmpDir('lint-broken-'));
  write(s.content, 'a.md', note('A', 'b0000001', '[missing](./nowhere.md)', 'description: a\n'));
  const r = lint(s.profile);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /The tree does not build, so there is nothing to lint/);
  assert.match(r.stderr, /a\.md: link target does not exist: \.\/nowhere\.md/);

  write(s.content, 'a.md', note('A', 'b0000001', '[[B]]', 'description: a\n'));
  write(s.content, 'b1.md', note('B', 'b0000002', 'Body.', 'description: b\n'));
  write(s.content, 'b2.md', note('B', 'b0000003', 'Body.', 'description: b\n'));
  const dup = lint(s.profile);
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /wikilink \[\[B\]\] is ambiguous between 2 public notes: b1\.md, b2\.md/);
});

test('./start.sh lint runs the check with the personal config and passes the exit status through', () => {
  const content = tmpDir('lint-startsh-');
  write(content, 'a.md', note('A', 'a0000001', 'Body.', 'description: a\n'));
  const sh = (args: string[]): Result => {
    const r = spawnSync('bash', [path.join(REPO, 'start.sh'), 'lint', ...args], { cwd: REPO, encoding: 'utf8' });
    return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const orphan = sh(['--content', content]);
  assert.equal(orphan.status, 1, orphan.stdout + orphan.stderr);
  assert.match(orphan.stdout, /orphan notes\n {2}a\.md\n/, orphan.stdout);
  write(content, 'b.md', note('B', 'a0000002', '[a](./a.md)', 'description: b\n'));
  write(content, 'a.md', note('A', 'a0000001', '[b](./b.md)', 'description: a\n'));
  assert.equal(sh(['--content', content]).status, 0);
});
