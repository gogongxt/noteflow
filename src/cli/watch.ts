// Watch mode: rebuild on content/theme/config changes. Each rebuild is a child
// process (a crash cannot poison the watcher; config edits take effect), debounced
// so an editor save-storm is one rebuild. One pandoc server serves them all: a
// build that starts its own waits more than a second for the highlighter to load.
//
// Linux watches files by inode: an fs.watch tree (recursive) or on a single file
// silently follows the dead inode after an atomic save, so later in-place writes
// are lost. Linux therefore gets one non-recursive fs.watch per DIRECTORY — the
// kernel reports the child's name for both sides of a rename, and the cost is one
// watch per directory instead of one per file. On macOS and Windows non-recursive
// directory watches do not report child content changes (kqueue only sees entry
// changes), so the trees keep one recursive watch there, which is path-based.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, CONFIG_FILES, repoPath, ROOT, type AppConfig } from '../core/config.ts';
import { argPath, fatal, parseArgs, underPath } from '../core/util.ts';
import { BuildRunner } from '../build/runner.ts';
import { startPandocHost, type PandocHost } from '../render/pandoc.ts';
import { maybeHelp } from './help.ts';

maybeHelp('watch');
const args = parseArgs(process.argv.slice(2));
const DEBOUNCE_MS = 300;
/** A server that dies sooner than this after starting is not restarted by
 *  itself: that would be a loop. The next save starts another. */
const STABLE_MS = 5_000;
const RECURSIVE_OK = process.platform === 'darwin' || process.platform === 'win32';

function log(msg: string): void {
  console.log(`\x1b[2m[${new Date().toLocaleTimeString()}]\x1b[0m ${msg}`);
}

const runner = new BuildRunner({
  args: process.argv.slice(2),
  cwd: ROOT,
  events: {
    start: () => log('Rebuilding…'),
    exit: (code, ms) =>
      log(code === 0 ? `Build OK (${ms}ms) — refresh the browser` : `Build FAILED (exit ${code}); fix the error, saving the file retries`),
  },
});

let timer: NodeJS.Timeout | null = null;
let host: PandocHost | null = null;
let starting: Promise<void> | null = null;
let scheduled = 0;

/** Starts the shared server when there is none, then requests the build. */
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
  // Saves that arrived while the server started are one build, requested once.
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
  /** Rebuild on any event here, and attach subdirectories as they appear. */
  tree: boolean;
  recursive: boolean;
  /** Config file names of interest in a non-tree directory. */
  names: Set<string>;
  /** Their mtimes at the last event; -1 when absent. See configTouched. */
  mtimes: Map<string, number>;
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

/** Watch `dir` (recursively only on macOS/Windows): every entry if `tree`,
 *  otherwise just the named entries. Idempotent — extends an existing watcher
 *  or repairs one whose directory was replaced. Repairs are reported so the
 *  periodic sweep can rebuild: a replace produces no event of its own. */
function attach(dir: string, opts: { tree?: boolean; name?: string }): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;
  let cur = dirs.get(dir);
  const stale = cur && (cur.dev !== st.dev || cur.ino !== st.ino);
  // A directory first attached for a config file can later become a tree root
  // (contentDir moved by a config edit). macOS needs a recursive re-watch then.
  const upgrade = cur && opts.tree && !cur.tree && RECURSIVE_OK;
  let repaired = false;
  if (cur && (stale || upgrade)) {
    cur.watcher.close();
    dirs.delete(dir);
    cur = undefined;
    repaired = true;
  }
  if (cur) {
    cur.tree ||= !!opts.tree;
    if (opts.name && !cur.names.has(opts.name)) {
      cur.names.add(opts.name);
      cur.mtimes.set(opts.name, mtimeOf(path.join(dir, opts.name)));
    }
    return repaired;
  }
  const recursive = !!opts.tree && RECURSIVE_OK;
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, recursive ? { recursive: true } : {}, (event, file) => onChange(dir, event, file));
  } catch (err) {
    if (!warned.has(dir)) {
      warned.add(dir);
      log(`cannot watch ${dir}: ${(err as Error).message} (saves there will not rebuild)`);
    }
    return repaired;
  }
  const names = new Set(opts.name ? [opts.name] : []);
  const entry: DirWatch = { watcher, tree: !!opts.tree, recursive, names, mtimes: new Map(), dev: st.dev, ino: st.ino };
  for (const name of names) entry.mtimes.set(name, mtimeOf(path.join(dir, name)));
  dirs.set(dir, entry);
  const forget = (): void => {
    if (dirs.get(dir) === entry) dirs.delete(dir);
  };
  watcher.on('error', forget);
  watcher.on('close', forget);
  return repaired;
}

/** Forget `dir` and every watched directory below it (deleted or moved away). */
function forgetTree(dir: string): void {
  for (const [p, w] of dirs) {
    if (p === dir || p.startsWith(dir + path.sep)) {
      dirs.delete(p);
      w.watcher.close();
    }
  }
}

/** macOS reports no file name for a directory event, so a config directory
 *  cannot filter by name; its few candidate files are stat'ed. */
function configTouched(dir: string, entry: DirWatch): boolean {
  let touched = false;
  for (const name of entry.names) {
    const mtime = mtimeOf(path.join(dir, name));
    if (entry.mtimes.get(name) !== mtime) touched = true;
    entry.mtimes.set(name, mtime);
  }
  return touched;
}

function onChange(dir: string, event: string, file: string | null): void {
  const entry = dirs.get(dir);
  if (!entry) return;
  const name = file == null ? '' : String(file);
  if (name) {
    if (isTemp(name)) return;
    if (!entry.tree && !entry.names.has(name)) return;
  } else if (!entry.tree && !configTouched(dir, entry)) {
    return;
  }
  if (name && !entry.tree) entry.mtimes.set(name, mtimeOf(path.join(dir, name)));
  // A directory created, moved in or deleted under a per-directory tree:
  // follow it, or stop watching the dead inode. The periodic sweep backs this up.
  if (name && event === 'rename' && entry.tree && !entry.recursive) {
    const p = path.join(dir, name);
    let isDir = false;
    try {
      isDir = fs.statSync(p).isDirectory();
    } catch {
      forgetTree(p);
    }
    if (isDir) watchTree(p); // attach dedupes and repairs a stale inode
  }
  scheduleRebuild();
}

/** Watch `root` and every directory below it. On Linux hidden and `_`
 *  directories are skipped — the build reads neither, and a notes repo's .git
 *  holds thousands of entries. */
function watchTree(root: string): boolean {
  if (RECURSIVE_OK) return attach(root, { tree: true });
  let repaired = false;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    if (attach(dir, { tree: true })) repaired = true;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) stack.push(path.join(dir, e.name));
  }
  return repaired;
}

/** Config files are watched through their directory, filtered by name: a watch
 *  on the file itself follows the old inode after an atomic save and never
 *  fires again. The content-root copy (site.config.local.mjs) rides along with
 *  the content tree watch. */
function watchConfigs(): void {
  if (configArg) attach(path.dirname(configArg), { name: path.basename(configArg) });
  for (const name of CONFIG_FILES) attach(ROOT, { name });
}

/** Mtime backstop for config files: catches an edit no directory event
 *  reported (macOS in-place writes) and a config file that just appeared. */
function pollConfigs(): void {
  for (const [dir, entry] of dirs) if (!entry.tree && configTouched(dir, entry)) scheduleRebuild();
}

/** The directories whose every save is a rebuild; a root replaced by a rename
 *  is re-watched here, and surfaces as a repair so the sweep rebuilds once. */
function treeRoots(cfg: AppConfig): string[] {
  return [contentArg ?? repoPath(cfg.contentDir), repoPath(cfg.themeDir), path.join(ROOT, 'src')];
}

function watchAll(cfg: AppConfig): boolean {
  let repaired = false;
  const roots = new Set(treeRoots(cfg));
  // A config edit can move contentDir or themeDir: an old tree's watchers
  // would keep rebuilding on saves the build no longer reads.
  for (const [dir, entry] of dirs) {
    if (entry.tree && ![...roots].some((r) => underPath(r, dir))) forgetTree(dir);
  }
  for (const root of roots) repaired = watchTree(root) || repaired;
  watchConfigs();
  return repaired;
}

const configArg = typeof args.config === 'string' ? argPath('--config', args.config, ROOT) : undefined;
const contentArg = typeof args.content === 'string' ? argPath('--content', args.content, ROOT) : undefined;
const cfg = await loadConfig(configArg, contentArg).catch(fatal);
if (!fs.existsSync(contentArg ?? repoPath(cfg.contentDir))) {
  console.error(`Content directory not found: ${contentArg ?? repoPath(cfg.contentDir)}`);
  process.exit(1);
}

console.log(`noteflow watch: rebuilding on changes under ${cfg.contentDir}/, ${cfg.themeDir}/, src/ and the config files`);
console.log('  Initial build…');
watchAll(cfg);
void rebuild();

// Re-run watchAll every 5s: a tree root replaced by a rename is re-watched
// (its parent is not watched), and new content directories get attached. A
// repair alone produces no event, so it rebuilds once here.
setInterval(() => {
  loadConfig(configArg, contentArg).then((c) => {
    if (watchAll(c)) scheduleRebuild();
  }, () => {});
  pollConfigs();
}, 5000).unref();

// The shared pandoc server needs no handler here: its holder sees the watcher
// go and stops it.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    runner.kill();
    process.exit(0);
  });
}
