// Directories the builder deletes from have to be its own: outDir is diffed
// on every build and removed by clean, the caches under cacheDir by clean.
// One guard for both commands, so they cannot drift apart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildError, displayPath, realPath, underPath } from '../core/util.ts';
import { ROOT } from '../core/config.ts';

const HASHED = /\.[0-9a-f]{8}\.[a-z0-9]+$/i;

/** Refuse a directory that would take the repository, its inputs or the home
 *  directory with it. realPath resolves a not-yet-existing directory through
 *  its deepest existing ancestor, so a symlinked content dir cannot hide an
 *  overlap. cacheDir also may not sit inside anything watch mode watches: every
 *  build would write into its own watcher and rebuild forever. */
export function assertOwnedDir(kind: 'outDir' | 'cacheDir', dir: string, guard: { content: string; themeDir: string }): void {
  const real = realPath(dir);
  const label = displayPath(dir);
  if (underPath(real, realPath(ROOT))) throw new BuildError(`${kind} contains the project root: ${label} (it is deleted from)`);
  if (underPath(real, realPath(os.homedir()))) throw new BuildError(`${kind} contains the home directory: ${label} (it is deleted from)`);
  // dist/ is normally inside the project, so only "outDir is the root or
  // contains it" is fatal there; for the inputs either direction is unsafe.
  const overlaps = (a: string, b: string): boolean => underPath(a, b) || underPath(b, a);
  for (const [what, x] of [
    ['the builder source', path.join(ROOT, 'src')],
    ['the content directory', guard.content],
    ['the theme', guard.themeDir],
  ] as const) {
    if (overlaps(real, realPath(x))) throw new BuildError(`${kind} overlaps ${what}: ${label} (it is deleted from, which would erase its input files)`);
  }
}

/** Everything in outDir is deleted on build and clean, so an existing one must
 *  be a previous output: a finished build leaves build-info.json, one that was
 *  interrupted leaves at least a file of the hashed static bundle, which is
 *  written first. Dotfiles are ignored: an editor or Finder drops them
 *  anywhere, and they are deleted like everything else. */
export function assertPreviousOutput(dir: string): void {
  let top: string[];
  try {
    top = fs.readdirSync(dir).filter((e) => !e.startsWith('.'));
  } catch {
    return; // absent (or unreadable: the write fails on its own)
  }
  if (!top.length || top.includes('build-info.json')) return;
  let ours = false;
  try {
    ours = fs.readdirSync(path.join(dir, 'static'), { recursive: true, encoding: 'utf8' }).some((f) => HASHED.test(f));
  } catch {
    ours = false;
  }
  if (ours) return;
  const held = top.slice(0, 5).join(', ') + (top.length > 5 ? ', …' : '');
  throw new BuildError(
    `outDir holds no noteflow output, so it is not ours to delete: ${displayPath(dir)} (${held})\n` +
      '  A build and clean remove everything in outDir. Point it elsewhere, or empty the directory by hand first.',
  );
}
