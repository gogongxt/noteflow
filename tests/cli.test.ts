import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const sh = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync('bash', ['start.sh', ...args], {
  cwd: REPO, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15_000,
});

test.after(cleanupTmpDirs);

const COMMANDS: Record<string, string[]> = {
  build: ['--check', '--public-only', '--no-render-cache', '--no-mermaid', '--skip-audit', '--allow-private-assets', '--no-link-fetch', '--link-cache', '--no-image-probe'],
  check: ['--check'],
  serve: ['--root', '--port', '--host', '--dev', '--public-only', '--sync'],
  watch: ['--content', '--port', '--host', '--out'],
  lint: ['--content', '--config'],
  auth: ['password', 'totp'],
};

test('every start.sh command answers --help before loading configuration', () => {
  for (const [command, flags] of Object.entries(COMMANDS)) {
    for (const flag of ['--help', '-h']) {
      const r = sh([command, flag, '--config', '/nonexistent/site.config.x.mjs']);
      assert.equal(r.status, 0, `${command} ${flag}:\n${r.stderr}`);
      assert.match(r.stdout, /^Usage: /);
      for (const f of flags) assert.ok(r.stdout.includes(f), `${command} ${flag} documents ${f}`);
    }
  }
});

test('the default watch, explicit watch and serve validate the actual port before starting work', () => {
  for (const args of [[], ['watch', '--port', '65536'], ['serve', '0'], ['serve', '--port=1e3'], ['serve', 'abc']]) {
    const r = sh(args, { PORT: 'invalid' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /invalid port:/);
  }
});

test('a missing flag value never swallows the next flag or falls back to personal settings', () => {
  for (const args of [['build', '--config', '--public-only'], ['serve', '--port'], ['lint', '--content='], ['check', '--out']]) {
    const r = sh(args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /needs a value/);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  }
});

test('serve and watch leave an occupied port alone; a failed watch does not start a build', async (t) => {
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const { port } = listener.address() as net.AddressInfo;
  const root = tmpDir('nf-occupied-');
  const profile = writeFile(root, 'site.mjs', `export default { url: 'https://example.org', siteName: 'Test', contentDir: ${JSON.stringify(root)} };`);
  for (const args of [['serve', String(port), '--root', root], ['serve', '--port', String(port), '--root', root], ['watch', `--port=${port}`]]) {
    const r = sh([...args, '--config', profile], { PORT: 'invalid' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`Port ${port} is already in use`));
    assert.doesNotMatch(r.stdout, /Rebuilding|Watching|Previewing/);
  }
});

test('check stays read-only even with conflicting flags and a custom profile', () => {
  const root = tmpDir('nf-check-');
  const initial = '---\ntitle: Example\n---\n\nBody\n';
  const note = writeFile(root, 'content/note.md', initial);
  const cfg = {
    url: 'https://example.org', siteName: 'Test', contentDir: path.join(root, 'content'),
    outDir: path.join(root, 'out'), cacheDir: path.join(root, 'cache'), manifestFile: path.join(root, 'manifest.json'),
  };
  const profile = writeFile(root, 'custom profile.mjs', `export default ${JSON.stringify(cfg)};`);
  for (const args of [['check', '--no-check'], ['build', '--check=true']]) {
    const r = sh([...args, `--config=${profile}`]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(cfg.outDir, 'index.html')));
    assert.equal(fs.readFileSync(note, 'utf8'), initial);
    assert.ok(!fs.existsSync(cfg.cacheDir));
  }
});

test('watch cannot arm the sync daemon', () => {
  const r = sh(['watch', '--sync']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--sync is only available with serve/);
});

test('an unknown command fails, pointing at --help', () => {
  const r = sh(['no-such-command']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command: no-such-command .*--help/);
});

test('./start.sh auth password prints a shell-safe hash; auth totp prints a secret and otpauth URL', () => {
  const pw = sh(['auth', 'password', '--password', 'a-test-password']);
  assert.equal(pw.status, 0, pw.stderr);
  const hash = /NOTEFLOW_AUTH_PASSWORD_HASH='([^']+)'/.exec(pw.stdout)?.[1];
  assert.match(hash ?? '', /^scrypt:\d+:\d+:\d+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  const shell = spawnSync('bash', ['-c', `${pw.stdout}\nprintf '%s' "$NOTEFLOW_AUTH_PASSWORD_HASH"`], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(shell.stdout, hash);
  const short = sh(['auth', 'password', '--password', 'short']);
  assert.notEqual(short.status, 0);
  assert.match(short.stderr, /at least 8 characters/);

  const totp = sh(['auth', 'totp']);
  assert.equal(totp.status, 0, totp.stderr);
  const secret = /NOTEFLOW_AUTH_TOTP_SECRET="([A-Z2-7]+)"/.exec(totp.stdout)?.[1];
  assert.match(secret ?? '', /^[A-Z2-7]{20,}$/);
  assert.match(totp.stdout, /otpauth:\/\/totp\//);
});
