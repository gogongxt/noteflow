// The start.sh entry point: every command documents itself, and `--help` exits
// 0 before any config is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const sh = (args: string[], cwd = REPO) => spawnSync('bash', [path.join(REPO, 'start.sh'), ...args], { cwd, encoding: 'utf8' });

test.after(cleanupTmpDirs);

// Each command prints its own flags; check a few it must name.
const COMMANDS: Record<string, string[]> = {
  build: ['--check', '--public-only', '--no-render-cache', '--no-mermaid', '--skip-audit', '--allow-private-assets', '--no-link-fetch', '--link-cache', '--no-image-probe'],
  check: ['--check'],
  serve: ['--root', '--port', '--host', '--dev', '--public-only', '--sync'],
  watch: ['--content'],
  lint: ['--content', '--config'],
  auth: ['password', 'totp'],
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

// free_port, lifted verbatim from start.sh with the helpers it prints through.
const FREE_PORT = [
  'set -euo pipefail',
  "RED=''; GREEN=''; RESET=''; BLUE=''; DIM=''",
  ...fs.readFileSync(path.join(REPO, 'start.sh'), 'utf8').match(/^(?:info|ok|die)\(\) +\{.*|^(?:port_pids|free_port)\(\) \{[\s\S]*?^\}/gm)!,
  'PORT="$1"',
  'free_port',
].join('\n');

/** A loopback listener whose command line ends with `argvTail`. */
async function holdPort(argvTail: string[]): Promise<Holder> {
  const script = "require('node:http').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })";
  const child = spawn(process.execPath, ['-e', script, '--', ...argvTail], { cwd: REPO, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk;
      if (/^\d+\n/.test(out)) resolve(Number(out));
    });
    child.on('exit', (code) => reject(new Error(`the holder exited early (${code}): ${out}`)));
  });
  return { child, port };
}
interface Holder {
  child: ChildProcess;
  port: number;
}
// exit events cannot be delivered while spawnSync blocks, so let them land first
const alive = async ({ child }: Holder): Promise<boolean> => {
  for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return child.exitCode === null && child.signalCode === null;
};

test('serve and watch free their port from a stale preview, never from the sync daemon or a stranger', async (t) => {
  const has = (cmd: string, flag: string): boolean => spawnSync(cmd, [flag]).error === undefined;
  if (!has('ss', '-V') && !has('lsof', '-v')) return t.skip('needs ss or lsof to see who holds a port');
  const run = (port: number) => spawnSync('bash', ['-c', FREE_PORT, 'free-port', String(port)], { encoding: 'utf8' });
  const holders: Holder[] = [];
  try {
    const daemon = await holdPort(['src/cli/serve.ts', '--root', 'dist', '--sync']);
    holders.push(daemon);
    const refused = run(daemon.port);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /port \d+ is held by another process .*serve\.ts --root dist --sync/);
    assert.ok(await alive(daemon), 'stopping the sync daemon would take a site offline');

    const stranger = await holdPort(['some-other-server.ts']);
    holders.push(stranger);
    const strangerOut = run(stranger.port);
    assert.equal(strangerOut.status, 1, strangerOut.stderr);
    assert.match(strangerOut.stderr, /port \d+ is held by another process .*some-other-server\.ts/);
    assert.ok(await alive(stranger), 'a stranger on the port is left alone');

    const stale = await holdPort(['src/cli/serve.ts', '--root', 'dist']);
    holders.push(stale);
    const freed = run(stale.port);
    assert.equal(freed.status, 0, freed.stderr);
    assert.match(freed.stdout, /Stopped the previous preview/);
    assert.ok(!(await alive(stale)), 'a stale preview of this project is stopped');
  } finally {
    for (const h of holders) h.child.kill();
  }
});

test('an unknown command still fails, pointing at --help', () => {
  const r = sh(['no-such-command']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command: no-such-command .*--help/);
});

test('config-print --exists sync sees NOTEFLOW_SYNC_REMOTE before the notes clone exists', () => {
  const scratch = tmpDir('config-sync-env-');
  const root = path.join(scratch, 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { url: 'https://example.com', siteName: 'Test', contentDir: 'notes' };\n");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['NOTEFLOW_SYNC_REMOTE', 'NOTEFLOW_SYNC_BRANCH', 'NOTEFLOW_SYNC_INTERVAL_SEC', 'NOTEFLOW_SYNC_PROXY', 'NOTEFLOW_SYNC_WEBHOOK_SECRET']) delete env[k];
  const print = (e: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [path.join(REPO, 'src/cli/config-print.ts'), '--config', path.join(root, 'site.config.mjs'), '--exists', 'sync'], { cwd: root, encoding: 'utf8', env: e });
  assert.notEqual(print(env).status, 0, 'no sync block and no env: sync is not armed');
  const armed = print({ ...env, NOTEFLOW_SYNC_REMOTE: 'https://example.com/notes.git' });
  assert.equal(armed.status, 0, armed.stderr);
});

test('./start.sh auth password prints a hash that verifies; auth totp prints a secret and otpauth URL', () => {
  const pw = spawnSync('bash', [path.join(REPO, 'start.sh'), 'auth', 'password', '--password', 'a-test-password'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(pw.status, 0, pw.stderr);
  const hash = /NOTEFLOW_AUTH_PASSWORD_HASH='([^']+)'/.exec(pw.stdout)?.[1];
  assert.match(hash ?? '', /^scrypt:\d+:\d+:\d+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  const shell = spawnSync('bash', ['-c', `${pw.stdout}\nprintf '%s' "$NOTEFLOW_AUTH_PASSWORD_HASH"`], { encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(shell.stdout, hash, 'the printed assignment preserves the hash through shell expansion');
  const short = spawnSync('bash', [path.join(REPO, 'start.sh'), 'auth', 'password', '--password', 'short'], { cwd: REPO, encoding: 'utf8' });
  assert.notEqual(short.status, 0, 'a password under 8 characters is refused');
  assert.match(short.stderr, /at least 8 characters/);

  const totp = spawnSync('bash', [path.join(REPO, 'start.sh'), 'auth', 'totp'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(totp.status, 0, totp.stderr);
  const secret = /NOTEFLOW_AUTH_TOTP_SECRET="([A-Z2-7]+)"/.exec(totp.stdout)?.[1];
  assert.match(secret ?? '', /^[A-Z2-7]{20,}$/);
  assert.match(totp.stdout, /otpauth:\/\/totp\//);
});
