// Watch mode against real filesystem events: an atomic rename, then an in-place
// edit, of a note and of a config file must each trigger a rebuild. Linux's
// per-inode watch silently follows the dead inode after a replacement, so the
// later saves produce no event — the regression this watcher prevents.
//
// A step counts only if the watcher logs a new build after it, and the steps
// wait for quiet between them: a coalesced follow-up from the previous step
// would otherwise pick up the next step's content.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { cleanupTmpDirs, freePort, pandocServersOn, tmpDir } from './helpers.ts';
import { PandocServer } from '../src/render/pandoc.ts';
import { hash8 } from '../src/core/util.ts';

const REPO = path.resolve(import.meta.dirname, '..');
/** A debounce plus a CI-loaded build of two notes. */
const REBUILD_MS = 10_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** A config file edited in place is caught only by the 5s mtime sweep — the
 *  only signal macOS gives for a child's content change. */
const CONFIG_INPLACE_MS = 15_000;
const INITIAL_MS = 60_000;
/** No new build for this long: any coalesced follow-up has run. */
const QUIET_MS = 1200;

after(() => cleanupTmpDirs());

const rebuilds = (log: string): number => (log.match(/Build (?:OK|FAILED)/g) ?? []).length;

/** Wait for a build beyond `baseline` (and, when given, `marker` in `file`). */
async function nextBuild(log: () => string, baseline: number, file: string | undefined, marker: string | undefined, deadlineMs: number): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    if (rebuilds(log()) > baseline) {
      if (!file || !marker) return;
      try {
        if (fs.readFileSync(file, 'utf8').includes(marker)) return;
      } catch {
        /* not written yet */
      }
    }
    await sleep(25);
  }
  throw new Error(`no rebuild (with ${JSON.stringify(marker)} in ${file ? path.basename(file) : 'output'}) within ${deadlineMs}ms; the watcher said:\n${log().slice(-3000)}`);
}

/** Block until no build has finished for QUIET_MS. */
async function quiet(log: () => string): Promise<void> {
  let seen = rebuilds(log());
  let since = Date.now();
  while (Date.now() - since < QUIET_MS) {
    await sleep(50);
    const n = rebuilds(log());
    if (n !== seen) {
      seen = n;
      since = Date.now();
    }
  }
}

/** An editor-style save: write a temp beside the target, then rename over it. */
function atomicSave(file: string, text: string, tempName: string): void {
  const tmp = path.join(path.dirname(file), tempName);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const note = (title: string): string => `---\ntitle: ${title}\nabbrlink: "a1b2c3d4"\n---\n\nbody ${title}\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n`;

interface Site {
  dir: string;
  profile: string;
  content: string;
  out: string;
  notePath: string;
  post: string;
  index: string;
  /** The site config naming `siteName`, as the watcher's builds read it. */
  profileText(siteName: string, siteIcon?: string): string;
}

/** Two notes (one with a highlighted code block, what a fresh pandoc server is
 *  slow to convert) and the files a watcher's builds write. */
function site(): Site {
  const dir = tmpDir('watch-site-');
  const content = path.join(dir, 'content');
  fs.mkdirSync(content);
  fs.writeFileSync(path.join(content, 'index.md'), '---\ntitle: Root\nabbrlink: "11112222"\n---\n\nroot\n');
  const out = path.join(dir, 'out');
  const s: Site = {
    dir,
    profile: path.join(dir, 'profile.mjs'),
    content,
    out,
    notePath: path.join(content, 'note.md'),
    post: path.join(out, 'posts', 'a1b2c3d4', 'index.html'),
    index: path.join(out, 'index.html'),
    profileText: (siteName, siteIcon) => `export default ${JSON.stringify({
      url: 'https://e.com', siteName, siteIcon, outDir: path.join(dir, 'unused'),
      cacheDir: path.join(dir, 'cache'), manifestFile: path.join(dir, 'manifest.json'),
    })};\n`,
  };
  fs.writeFileSync(s.profile, s.profileText('WatchAlpha'));
  fs.writeFileSync(s.notePath, note('NoteBase'));
  return s;
}

const buildArgs = (s: Site): string[] => ['--config', s.profile, '--content', s.content, '--out', s.out, '--skip-mermaid', '--no-link-fetch', '--link-cache', path.join(s.dir, 'link-cache')];

/** One build, to completion, with `env` added to its environment. */
function build(s: Site, env: Record<string, string> = {}): { status: number; output: string } {
  const r = spawnSync(process.execPath, ['src/cli/build.ts', ...buildArgs(s)], { cwd: REPO, encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: r.status ?? 1, output: r.stdout + r.stderr };
}

interface Watcher {
  port: number;
  pid: number;
  log(): string;
  running(): boolean;
  /** Ends the watcher with `signal` and waits for it. */
  end(signal: NodeJS.Signals): Promise<void>;
}

async function watch(s: Site): Promise<Watcher> {
  const port = await freePort();
  const child: ChildProcess = spawn('bash', ['start.sh', 'watch', '--port', String(port), ...buildArgs(s)], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d));
  child.stderr?.on('data', (d: Buffer) => (output += d));
  return {
    port,
    pid: child.pid!,
    log: () => output,
    running: () => child.exitCode === null && child.signalCode === null,
    end: async (signal) => {
      child.kill(signal);
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    },
  };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves once none of `pids` is alive; false if one still is after `ms`. */
async function gone(pids: number[], ms = 3000): Promise<boolean> {
  const t0 = Date.now();
  while (pids.some(alive)) {
    if (Date.now() - t0 > ms) return false;
    await sleep(50);
  }
  return true;
}

// The watcher's processes come from the process table: Linux only.
const LINUX = process.platform === 'linux';

/** Child processes of `pid`: their pids and command lines. */
function childrenOf(pid: number): { pid: number; args: string }[] {
  const table = spawnSync('ps', ['-o', 'pid=,args=', '--ppid', String(pid)], { encoding: 'utf8' }).stdout;
  return table.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), args: m[2] }] : [];
  });
}

/** The server the watcher keeps for its rebuilds, and the holder that owns it. */
function sharedPandoc(w: Watcher): { holder: number; server: number; port: number } | undefined {
  const holder = childrenOf(w.pid).find((p) => p.args.includes('pandoc-host.ts'));
  const server = holder && childrenOf(holder.pid).find((p) => /^pandoc server/.test(p.args));
  if (!holder || !server) return undefined;
  return { holder: holder.pid, server: server.pid, port: Number(/--port (\d+)/.exec(server.args)?.[1]) };
}

/** What each build said about the pandoc server it used. */
const readyLines = (log: string): string[] => [...log.matchAll(/server ready \(:\d+(?:, the watcher's)?\)/g)].map((m) => m[0]);

test('atomic save, in-place edit, external icon and config replacement each rebuild; one pandoc server serves every rebuild and goes with the watcher', async () => {
  const s = site();
  const icon = path.join(s.dir, 'logo.svg');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>';
  fs.writeFileSync(icon, svg);
  const updated = svg.replace('24 24', '48 48');
  fs.writeFileSync(s.profile, s.profileText('WatchAlpha', icon));
  const w = await watch(s);
  try {
    await nextBuild(w.log, 0, s.index, 'WatchAlpha', INITIAL_MS);
    const response = await fetch(`http://127.0.0.1:${w.port}/`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /WatchAlpha/);
    assert.match(html, /__reload\.js/);
    await quiet(w.log);
    const first = LINUX ? sharedPandoc(w) : undefined;
    if (LINUX) assert.ok(first, `no shared pandoc server under the watcher:\n${w.log()}`);

    const steps: [() => void, string, string, number][] = [
      [() => atomicSave(icon, updated, 'logo.svg.tmp'), s.index, `site-icon.${hash8(updated)}.svg`, REBUILD_MS],
      [() => atomicSave(s.notePath, note('NoteA'), 'note.md.tmp'), s.post, 'NoteA', REBUILD_MS],
      [() => fs.writeFileSync(s.notePath, note('NoteB')), s.post, 'NoteB', REBUILD_MS],
      [() => atomicSave(s.profile, s.profileText('WatchBeta'), 'profile.mjs.tmp'), s.index, 'WatchBeta', REBUILD_MS],
      [() => fs.writeFileSync(s.profile, s.profileText('WatchGamma')), s.index, 'WatchGamma', CONFIG_INPLACE_MS],
    ];
    for (const [act, file, marker, ms] of steps) {
      const baseline = rebuilds(w.log());
      act();
      await nextBuild(w.log, baseline, file, marker, ms);
      await quiet(w.log);
    }
    assert.ok(w.running(), `the watcher exited:\n${w.log()}`);
    await w.end('SIGTERM');
    if (!LINUX || !first) return;

    // Every build borrowed the one server — none started another — and it went with the watcher.
    const ready = readyLines(w.log());
    assert.ok(ready.length >= steps.length + 1, `each build names its server:\n${w.log()}`);
    assert.ok(ready.every((line) => line === `server ready (:${first.port}, the watcher's)`), `a build did not use the watcher's server:\n${ready.join('\n')}`);
    assert.deepEqual(await gone([first.holder, first.server]), true, 'the server outlived its watcher');
  } finally {
    await w.end('SIGKILL');
  }
});

test('a watcher killed with SIGKILL takes its pandoc server along', { skip: !LINUX }, async () => {
  const s = site();
  const w = await watch(s);
  try {
    await nextBuild(w.log, 0, s.index, 'WatchAlpha', INITIAL_MS);
    const shared = sharedPandoc(w);
    assert.ok(shared, `no shared pandoc server under the watcher:\n${w.log()}`);
    await w.end('SIGKILL');
    assert.deepEqual(await gone([shared.holder, shared.server]), true, 'the holder and its server outlived the watcher');
  } finally {
    await w.end('SIGKILL');
  }
});

/** Longer than the watcher waits before it restarts a dead server by itself. */
const STABLE_MS = 5600;

test('a shared server that dies is replaced: one that had been up a while by a rebuild at once, a new one by the next save', { skip: !LINUX }, async () => {
  const s = site();
  const w = await watch(s);
  const noteIs = async (title: string): Promise<void> => {
    const baseline = rebuilds(w.log());
    fs.writeFileSync(s.notePath, note(title));
    await nextBuild(w.log, baseline, s.post, title, REBUILD_MS);
    await quiet(w.log);
  };
  try {
    // Dead while the first build runs, right after starting: nothing restarts it.
    const t0 = Date.now();
    while (!readyLines(w.log()).length) {
      if (Date.now() - t0 > INITIAL_MS) throw new Error(`no first build:\n${w.log()}`);
      await sleep(10);
    }
    const first = sharedPandoc(w);
    assert.ok(first, `no shared pandoc server under the watcher:\n${w.log()}`);
    process.kill(first.server, 'SIGKILL');
    await nextBuild(w.log, 0, undefined, undefined, INITIAL_MS);
    await quiet(w.log);
    assert.ok(/exited right after starting; the next save starts another/.test(w.log()), `a server was restarted by itself:\n${w.log()}`);
    assert.equal(sharedPandoc(w), undefined, 'a server was started with nothing to build');

    // The next save starts one; the builds after it use that.
    await noteIs('NoteA');
    const second = sharedPandoc(w);
    assert.ok(second && second.server !== first.server, `no new server for the save:\n${w.log()}`);

    // Dead after a while up: restarted, and the build is not left to the next save.
    await sleep(STABLE_MS);
    process.kill(second.server, 'SIGKILL');
    await nextBuild(w.log, rebuilds(w.log()), undefined, undefined, REBUILD_MS);
    await quiet(w.log);
    assert.ok(/exited; restarting and rebuilding/.test(w.log()), `a stable server was not restarted:\n${w.log()}`);
    const third = sharedPandoc(w);
    assert.ok(third && third.server !== second.server, `the server was not restarted:\n${w.log()}`);
    await noteIs('NoteB');
    assert.equal(sharedPandoc(w)?.server, third.server, 'the save after the restart started another server');
  } finally {
    await w.end('SIGKILL');
  }
});

test('a lent server: a one-off 5xx is retried instead of failing the build', async () => {
  let conversions = 0;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      const { text } = JSON.parse(body) as { text?: string };
      if (text === 'ping') return res.writeHead(200).end('ok');
      if (++conversions === 1) return res.writeHead(503).end('');
      res.writeHead(200).end('<p>converted</p>');
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const saved = { port: process.env.NOTEFLOW_PANDOC_PORT, version: process.env.NOTEFLOW_PANDOC_VERSION };
  process.env.NOTEFLOW_PANDOC_PORT = String((fake.address() as net.AddressInfo).port);
  process.env.NOTEFLOW_PANDOC_VERSION = '3.13';
  try {
    const server = await new PandocServer().start();
    assert.equal(server.shared, true, 'the fake lent server answers the ping');
    const result = await server.convert('note body');
    assert.equal(result.html, '<p>converted</p>');
    assert.equal(conversions, 2, 'the 503 was retried');
    await server.waitExit();
  } finally {
    if (saved.port === undefined) delete process.env.NOTEFLOW_PANDOC_PORT;
    else process.env.NOTEFLOW_PANDOC_PORT = saved.port;
    if (saved.version === undefined) delete process.env.NOTEFLOW_PANDOC_VERSION;
    else process.env.NOTEFLOW_PANDOC_VERSION = saved.version;
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('a build uses the server the environment lends when it answers, and starts its own otherwise', async () => {
  const s = site();
  const own = new PandocServer();
  await own.start();
  try {
    const lent = build(s, { NOTEFLOW_PANDOC_PORT: String(own.port), NOTEFLOW_PANDOC_VERSION: '9.9.9' });
    assert.equal(lent.status, 0, lent.output);
    assert.deepEqual(readyLines(lent.output), [`server ready (:${own.port}, the watcher's)`], lent.output);
    assert.match((await own.convert('still up')).html ?? '', /still up/, 'the build stopped a server it did not start');
  } finally {
    await own.waitExit();
  }

  const closed = await freePort();
  const fallback = build(s, { NOTEFLOW_PANDOC_PORT: String(closed) });
  assert.equal(fallback.status, 0, fallback.output);
  const [line] = readyLines(fallback.output);
  assert.ok(line && !line.includes("watcher's"), `a port nothing answers was lent:\n${fallback.output}`);
  const started = Number(/:(\d+)\)/.exec(line)?.[1]);
  assert.notEqual(started, closed);
  assert.equal(await pandocServersOn(started), '', 'the build left the server it started');
});
