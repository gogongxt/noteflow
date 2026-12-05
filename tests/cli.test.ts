// The start.sh entry point: every command documents itself, and `--help`
// exits 0 before any config is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs } from './helpers.ts';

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

test('an unknown command still fails, pointing at --help', () => {
  const r = sh(['no-such-command']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command: no-such-command .*--help/);
});
