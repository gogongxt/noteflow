// The start.sh entry point: every command documents itself, `--help` exits 0
// before any config is read, and `new` is wired through with its flags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const sh = (args: string[], cwd = REPO) => spawnSync('bash', [path.join(REPO, 'start.sh'), ...args], { cwd, encoding: 'utf8' });

test.after(cleanupTmpDirs);

// Each command prints its own flags; check a few it must name.
const COMMANDS: Record<string, string[]> = {
  build: ['--check', '--no-render-cache', '--no-mermaid', '--skip-audit', '--allow-private-assets', '--no-link-fetch', '--link-cache'],
  check: ['--check'],
  serve: ['--root', '--port', '--sync'],
  watch: ['--content'],
  sync: ['--build'],
  clean: ['--out'],
  new: ['--dir', '--public', '--date', '--content', '--config'],
  doctor: [],
  deploy: [],
};

test('every start.sh command answers --help with its flags and exit 0', () => {
  for (const [command, flags] of Object.entries(COMMANDS)) {
    for (const flag of ['--help', '-h']) {
      const r = sh([command, flag]);
      assert.equal(r.status, 0, `${command} ${flag}:\n${r.stderr}`);
      assert.match(r.stdout, /^Usage: /, `${command} ${flag} prints usage`);
      for (const f of flags) assert.ok(r.stdout.includes(f), `${command} ${flag} documents ${f}`);
    }
  }
});

test('--help never reads config: a missing profile still explains the command', () => {
  const r = sh(['build', '--help', '--config', '/nonexistent/site.config.x.mjs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--no-render-cache/);
});

test('./start.sh new scaffolds into a temp content tree', () => {
  const content = tmpDir('start-new-content-');
  const r = spawnSync('bash', [path.join(REPO, 'start.sh'), 'new', 'A fresh note', '--dir', 'topic', '--date', '2026-01-02', '--content', content], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(content, 'topic/A fresh note.md');
  assert.ok(fs.existsSync(file), 'the note lands in --content/topic');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /title: "A fresh note"/);
  assert.match(text, /date: 2026-01-02/);
  assert.match(text, /abbrlink: "[0-9a-f]{8}"/);
  assert.ok(!text.includes('public:'), 'published by default');
});

test('an unknown command still fails, pointing at --help', () => {
  const r = sh(['no-such-command']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command: no-such-command .*--help/);
});
