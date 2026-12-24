// Linux watches files by inode: an fs.watch tree (recursive) or on a single file
// silently follows the dead inode after an atomic save, so later in-place writes
// are lost. Linux therefore gets one non-recursive fs.watch per DIRECTORY — the
// kernel reports the child's name for both sides of a rename, and the cost is one
// watch per directory instead of one per file. On macOS and Windows non-recursive
// directory watches do not report child content changes (kqueue only sees entry
// changes), so the trees keep one recursive watch there, which is path-based.
import fs from 'node:fs';
import path from 'node:path';
import { SITE_CONFIG_FILE, repoPath, ROOT, type AppConfig } from '../core/config.ts';
import { fatal, underPath } from '../core/util.ts';
import { BuildRunner } from '../build/runner.ts';
import { startPandocHost, type PandocHost } from '../render/pandoc.ts';
import type { ConfigFeed } from '../serve/live.ts';

const DEBOUNCE_MS = 300;
/** A server that dies sooner than this is not restarted: that would loop. */
const STABLE_MS = 5_000;
const RECURSIVE_OK = process.platform === 'darwin' || process.platform === 'win32';

function log(msg: string): void {
  console.log(`\x1b[2m[${new Date().toLocaleTimeString()}]\x1b[0m ${msg}`);
}

let runner: BuildRunner;
let timer: NodeJS.Timeout | null = null;
let host: PandocHost | null = null;
let starting: Promise<void> | null = null;
let scheduled = 0;

async function rebuild(): Promise<void> {
  const ticket = ++scheduled;
  if (!host) await (starting ??= startPandocHost(ROOT).then(
    (h) => {
      host = h;
      runner.env = h.env;
      h.exited.then(({ uptimeMs }) => hostGone(h, uptimeMs));
    },
    (err: Error) => log(`no shared pandoc server (${err.message}); each build starts its own`),
  ).finally(() => {
    starting = null;
  }));
  // Saves that arrived while the server started collapse into one build.
  if (ticket === scheduled) runner.request();
}

function scheduleRebuild(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void rebuild(), DEBOUNCE_MS);
}

function hostGone(h: PandocHost, uptimeMs: number): void {
  if (host !== h) return;
  host = null;
  runner.env = undefined;
  if (uptimeMs < STABLE_MS) {
    log('the shared pandoc server exited right after starting; the next save starts another');
    return;
  }
  log('the shared pandoc server exited; restarting and rebuilding');
  scheduleRebuild();
}

/** Editor temp files: .#foo (emacs), foo.swp/.swx (vim), 4913 (vim dir marker),
 *  and anything under a dot directory (recursive watches on macOS report a
 *  relative path). An atomic save reports its temp name and the real name as
 *  separate events, so ignoring the temp-named one never hides the save. */
const isTemp = (name: string): boolean =>
  name.split(/[\\/]/).some((p) => p.startsWith('.') || p === '4913') || /\.(swp|swx|tmp|crdownload)$/.test(name);

interface DirWatch {
  watcher: fs.FSWatcher;
  /** Absent for a tree watch, which follows every non-temporary file. */
  profile?: { name: string; mtime: number };
  /** The watched directory's identity: Linux keeps reporting events only while
   *  this inode is alive, so a recreated directory needs a fresh watch. */
  dev: number;
  ino: number;
}

const dirs = new Map<string, DirWatch>();
const warned = new Set<string>();

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -1; // deleted or not yet created
  }
}

function attach(dir: string, profileName?: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;
  const cur = dirs.get(dir);
  if (cur) {
    const stale = cur.dev !== st.dev || cur.ino !== st.ino;
    // A tree watch covers its profile too, but not the other way around.
    if (!stale && (!cur.profile || profileName)) return false;
    cur.watcher.close();
    dirs.delete(dir);
  }
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, { recursive: !profileName && RECURSIVE_OK }, (event, file) => onChange(dir, event, file));
  } catch (err) {
    if (!warned.has(dir)) {
      warned.add(dir);
      log(`cannot watch ${dir}: ${(err as Error).message} (saves there will not rebuild)`);
    }
    return false;
  }
  const entry: DirWatch = { watcher, dev: st.dev, ino: st.ino };
  if (profileName) entry.profile = { name: profileName, mtime: mtimeOf(path.join(dir, profileName)) };
  dirs.set(dir, entry);
  const forget = (): void => {
    if (dirs.get(dir) === entry) dirs.delete(dir);
  };
  watcher.on('error', forget);
  watcher.on('close', forget);
  return !!cur;
}

/** Forget `dir` and every watched directory below it (deleted or moved away). */
function forgetTree(dir: string): void {
  for (const [p, w] of dirs) {
    if (underPath(dir, p)) {
      dirs.delete(p);
      w.watcher.close();
    }
  }
}

function configTouched(dir: string, profile: NonNullable<DirWatch['profile']>): boolean {
  const mtime = mtimeOf(path.join(dir, profile.name));
  if (profile.mtime === mtime) return false;
  profile.mtime = mtime;
  return true;
}

function onChange(dir: string, event: string, file: string | null): void {
  const entry = dirs.get(dir);
  if (!entry) return;
  if (entry.profile) {
    if (file && file !== entry.profile.name) return;
    if (!configTouched(dir, entry.profile) && !file) return;
  } else if (file) {
    if (isTemp(file)) return;
    if (event === 'rename' && !RECURSIVE_OK) {
      const p = path.join(dir, file);
      try {
        if (fs.lstatSync(p).isDirectory() && !file.startsWith('_')) void watchTree(p);
      } catch {
        forgetTree(p);
      }
    }
  }
  scheduleRebuild();
}

/** Watch `root` and every directory below it. On Linux hidden and `_`
 *  directories are skipped — the build reads neither, and a notes repo's .git
 *  holds thousands of entries. */
async function watchTree(root: string): Promise<boolean> {
  if (RECURSIVE_OK) return attach(root);
  let repaired = false;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    if (attach(dir)) repaired = true;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) stack.push(path.join(dir, e.name));
  }
  return repaired;
}

async function watchAll(cfg: AppConfig, profile: string): Promise<boolean> {
  let repaired = false;
  const roots = [repoPath(cfg.contentDir), repoPath(cfg.themeDir), repoPath('src')];
  for (const [dir, entry] of dirs) {
    if (!entry.profile && !roots.some((r) => underPath(r, dir))) forgetTree(dir);
  }
  for (const root of roots) if (await watchTree(root)) repaired = true;
  // Atomic saves replace the file inode; watch its directory instead.
  attach(path.dirname(profile), path.basename(profile));
  return repaired;
}

export function startWatch(config: ConfigFeed, args: string[], profile = repoPath(SITE_CONFIG_FILE)): void {
  runner = new BuildRunner({
    args,
    cwd: ROOT,
    events: {
      start: () => log('Rebuilding…'),
      exit: (code, ms) =>
        log(code === 0 ? `Build OK (${ms}ms)` : `Build FAILED (exit ${code}); fix the error, saving the file retries`),
    },
  });
  const profileDir = path.dirname(profile);
  let watchedIcon: string | undefined;
  const sweep = async (initial = false): Promise<void> => {
    const cfg = await config();
    const repaired = await watchAll(cfg, profile);
    // The icon can live outside all watched trees, even beside the profile.
    const icon = cfg.siteIcon && repoPath(cfg.siteIcon);
    if (icon !== watchedIcon) {
      if (watchedIcon) fs.unwatchFile(watchedIcon, scheduleRebuild);
      if (icon) fs.watchFile(icon, { interval: DEBOUNCE_MS, persistent: false }, scheduleRebuild);
      watchedIcon = icon;
    }
    const watched = dirs.get(profileDir)?.profile;
    if (initial) void rebuild();
    else if (repaired || (watched && configTouched(profileDir, watched))) scheduleRebuild();
    setTimeout(() => sweep().catch(fatal), 5000).unref();
  };
  console.log(`Watching ${config.current.contentDir}/, ${config.current.themeDir}/, src/ and configuration files`);
  void sweep(true).catch(fatal);

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => {
      runner.kill();
      process.exit(0);
    });
  }
}
