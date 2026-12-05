// Watch mode against real filesystem events: a note replaced by atomic rename,
// then edited in place, and a config file replaced then edited in place must
// each trigger a rebuild. Linux's per-inode watch (fs.watch on a file, or a
// recursive tree) silently follows the dead inode after the first replacement,
// so those later saves produce no event — the regression this watcher prevents.
//
// A step counts only if the watcher logs a *new* build after it, and the steps
// drain until the watcher is quiet between them: a coalesced follow-up build
// from the previous step would otherwise pick up the next step's content.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
/** Generous enough for a debounce plus a CI-loaded build of two notes. */
const REBUILD_MS = 10_000;
/** A config file edited in place is also caught by the 5s mtime sweep, which is
 *  the only signal macOS gives for a child's content change. */
const CONFIG_INPLACE_MS = 15_000;
const INITIAL_MS = 60_000;
/** No new build for this long means any coalesced follow-up has run. */
const QUIET_MS = 1200;

after(() => cleanupTmpDirs());

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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
  throw new Error(`no rebuild (with ${JSON.stringify(marker)} in ${file ? path.basename(file) : 'output'}) within ${deadlineMs}ms`);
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

const note = (title: string): string => `---\ntitle: ${title}\nabbrlink: "a1b2c3d4"\n---\n\nbody ${title}\n`;

test('atomic save, in-place edit and config replacement each rebuild', async () => {
  const site = tmpDir('watch-site-');
  const content = path.join(site, 'content');
  fs.mkdirSync(content);
  fs.writeFileSync(path.join(content, 'index.md'), '---\ntitle: Root\nabbrlink: "11112222"\n---\n\nroot\n');
  fs.writeFileSync(path.join(content, 'note.md'), note('NoteBase'));
  const out = path.join(site, 'out');
  const profile = path.join(site, 'profile.mjs');
  const writeProfile = (siteName: string): string =>
    `export default { url: 'https://e.com', siteName: '${siteName}', outDir: ${JSON.stringify(out)}, cacheDir: ${JSON.stringify(path.join(site, 'cache'))}, manifestFile: ${JSON.stringify(path.join(site, 'manifest.json'))} };\n`;
  fs.writeFileSync(profile, writeProfile('WatchAlpha'));

  const child: ChildProcess = spawn(
    process.execPath,
    ['src/cli/watch.ts', '--config', profile, '--content', content, '--skip-mermaid', '--no-link-fetch', '--link-cache', path.join(site, 'link-cache')],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d));
  child.stderr?.on('data', (d: Buffer) => (output += d));
  const log = (): string => output;
  const post = path.join(out, 'posts', 'a1b2c3d4', 'index.html');
  const index = path.join(out, 'index.html');
  try {
    await nextBuild(log, 0, index, 'WatchAlpha', INITIAL_MS);
    await quiet(log);

    const notePath = path.join(content, 'note.md');
    const steps: [() => void, string | undefined, string | undefined, number][] = [
      [() => atomicSave(notePath, note('NoteA'), 'note.md.tmp'), post, 'NoteA', REBUILD_MS],
      [() => fs.writeFileSync(notePath, note('NoteB')), post, 'NoteB', REBUILD_MS],
      [() => atomicSave(profile, writeProfile('WatchBeta'), 'profile.mjs.tmp'), index, 'WatchBeta', REBUILD_MS],
      [() => fs.writeFileSync(profile, writeProfile('WatchGamma')), index, 'WatchGamma', CONFIG_INPLACE_MS],
    ];
    for (const [act, file, marker, ms] of steps) {
      const baseline = rebuilds(log());
      act();
      await nextBuild(log, baseline, file, marker, ms);
      await quiet(log);
    }
    assert.equal(child.exitCode, null, `watcher exited:\n${output}`);
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
  }
});
