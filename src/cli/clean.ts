// Remove the build output and the caches. Both pass the guard the build uses
// for outDir first, so a mistyped path deletes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { displayPath, parseArgs, runCli } from '../core/util.ts';
import { assertSeparateOutputs, sitePaths } from '../core/config.ts';
import { CACHE_DIRS } from '../core/caches.ts';
import { assertOwnedDir, assertPreviousOutput } from '../build/owned-dir.ts';
import { maybeHelp } from './help.ts';

maybeHelp('clean');
runCli(async () => {
  const { content, dist, privateDist, cache, themeDir, manifestFile, privateManifestFile } = await sitePaths(parseArgs(process.argv.slice(2)));
  const guard = { content, themeDir };
  assertSeparateOutputs({ dist, privateDist, manifestFile, privateManifestFile });
  assertOwnedDir('outDir', dist, guard);
  assertPreviousOutput(dist);
  assertOwnedDir('outDir', privateDist, guard);
  assertPreviousOutput(privateDist);
  assertOwnedDir('cacheDir', cache, guard);

  const exists = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  const removed: string[] = [];
  for (const dir of [dist, privateDist]) {
    if (exists(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(`${displayPath(dir)}/`);
    }
  }
  // The manifests are ours too (the private tree's records the gated output);
  // only remove the ones a previous build wrote (never a hand-made file).
  for (const m of [manifestFile, privateManifestFile]) {
    if (!exists(m)) continue;
    try {
      if (typeof (JSON.parse(fs.readFileSync(m, 'utf8')) as { buildId?: unknown }).buildId === 'string') {
        fs.rmSync(m, { force: true });
        removed.push(displayPath(m));
      }
    } catch {
      /* not ours to remove */
    }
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
