// Remove the build output and the caches. Both pass the guard the build uses
// for outDir first, so a mistyped path deletes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { displayPath, parseArgs, runCli } from '../core/util.ts';
import { sitePaths } from '../core/config.ts';
import { CACHE_DIRS } from '../core/caches.ts';
import { assertOwnedDir, assertPreviousOutput } from '../build/owned-dir.ts';
import { maybeHelp } from './help.ts';

maybeHelp('clean');
runCli(async () => {
  const { content, dist, cache, themeDir } = await sitePaths(parseArgs(process.argv.slice(2)));
  const guard = { content, themeDir };
  assertOwnedDir('outDir', dist, guard);
  assertPreviousOutput(dist);
  assertOwnedDir('cacheDir', cache, guard);

  const exists = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  const removed: string[] = [];
  if (exists(dist)) {
    fs.rmSync(dist, { recursive: true, force: true });
    removed.push(`${displayPath(dist)}/`);
  }
  const caches = Object.values(CACHE_DIRS).filter((name) => exists(path.join(cache, name)));
  if (caches.length) {
    for (const name of caches) fs.rmSync(path.join(cache, name), { recursive: true, force: true });
    // The directory itself only goes when nothing that is not ours is left in it.
    try {
      fs.rmdirSync(cache);
    } catch {
      /* not empty */
    }
    removed.push(exists(cache) ? `the noteflow caches from ${displayPath(cache)}/ (its other contents were left alone)` : `${displayPath(cache)}/`);
  }
  console.log(removed.length ? `✓ Removed ${removed.slice(0, -1).join(', ')}${removed.length > 1 ? ' and ' : ''}${removed[removed.length - 1]}` : '✓ Nothing to remove');
});
