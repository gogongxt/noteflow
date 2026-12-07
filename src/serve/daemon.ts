// The mirror daemon of `serve.ts --sync`: poll the notes remote, build into
// the served root when its tip moves, pin new notes' abbrlinks back.
import fs from 'node:fs';
import path from 'node:path';
import type { SyncConfig } from '../core/config.ts';
import { GitSync } from '../sync/git.ts';
import { pushAbbrlinkPins } from '../sync/pins.ts';
import { BuildRunner, runBuildChild } from '../build/runner.ts';

export interface SyncDaemonOptions {
  sync: SyncConfig;
  repoRoot: string;
  /** The build child's argv; --out and --manifest are added here. */
  buildArgs: string[];
  outDir: string;
  manifestFile: string;
  contentDir: string;
}

/** A running daemon: the webhook calls `trigger()` to poll now. `armed` is
 *  false when startup left nothing to serve (the caller exits then). */
export interface SyncDaemon {
  armed: boolean;
  /** Run the poll once now (a webhook arrived); a no-op while a build is busy. */
  trigger: () => void;
}

export async function startSyncDaemon(o: SyncDaemonOptions): Promise<SyncDaemon> {
  const { sync } = o;
  const branch = sync.branch ?? 'master';
  const log = (msg: string): void => console.log(`\x1b[2m[${new Date().toLocaleTimeString()}]\x1b[0m ${msg}`);
  const sha = (s: string): string => s.slice(0, 8);

  const buildArgs = [...o.buildArgs, '--out', o.outDir, '--manifest', o.manifestFile];
  const git = new GitSync({ dir: o.contentDir, remote: sync.remote, branch, proxy: sync.proxy });
  const pins = { sync: git, manifestFile: o.manifestFile, contentDir: o.contentDir, log };
  const hasDist = (): boolean => fs.existsSync(path.join(o.outDir, 'build-info.json'));

  let pinning = false;
  let pinsPaused = false;
  const pinAfterBuild = (): void => {
    if (pinning || pinsPaused) return;
    pinning = true;
    pushAbbrlinkPins(pins)
      .then((retry) => {
        if (retry) runner.request();
      })
      .catch((err) => {
        // A hard push failure (permissions, protected branch) leaves the pins
        // unpushed; retrying every build would only churn — wait for the
        // remote content to move again.
        pinsPaused = true;
        console.error(`[sync] pin push failed; pinning paused until the next content change: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => {
        pinning = false;
      });
  };
  const runner = new BuildRunner({
    args: buildArgs,
    cwd: o.repoRoot,
    events: {
      start: () => log('Rebuilding…'),
      exit: (code, ms) => {
        if (code === 0) {
          log(`Build OK (${ms}ms)`);
          pinAfterBuild();
        } else {
          console.error(`[sync] build FAILED (exit ${code}); still serving the previous dist — the next push retries`);
        }
      },
    },
  });

  let fails = 0;
  let lastError = '';
  /** One poll chain: each poll schedules exactly one next timer, and a webhook
   *  either brings that timer forward or (mid-poll) asks for one more run. */
  let timer: NodeJS.Timeout | null = null;
  let polling = false;
  let pending = false;
  const intervalMs = (sync.intervalSec ?? 15) * 1000;
  const interval = (): number => (fails ? intervalMs * Math.min(fails, 5) : intervalMs);
  const wait = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void poll(), ms).unref();
  };
  const poll = async (): Promise<void> => {
    if (polling) {
      pending = true;
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    polling = true;
    try {
      if (!runner.busy && !pinning) {
        try {
          // A no-op once cloned; it lets the poll recover from a first clone
          // that failed while an old dist served.
          await git.ensureCloned();
          const res = await git.sync();
          fails = 0;
          lastError = '';
          if (res.changed) {
            pinsPaused = false;
            log(`sync: ${branch} → ${sha(res.sha)}, rebuilding`);
            runner.request();
          }
        } catch (err) {
          fails++;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg !== lastError) {
            lastError = msg;
            console.error(`[sync] ${msg}`);
          }
        }
      }
    } finally {
      polling = false;
    }
    if (pending) {
      pending = false;
      wait(0);
    } else {
      wait(interval());
    }
  };

  try {
    const cloned = await git.ensureCloned();
    const res = await git.sync();
    if (!cloned && !res.changed && hasDist()) {
      log(`sync: up to date, ${branch}@${sha(res.sha)}`);
    } else {
      log(cloned ? 'sync: cloned; building…' : `sync: ${branch} → ${sha(res.sha)}; building…`);
      if ((await runBuildChild({ args: buildArgs, cwd: o.repoRoot })) !== 0) {
        throw new Error('the initial build failed (see its output above)');
      }
      if (await pushAbbrlinkPins(pins)) runner.request();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!hasDist()) {
      console.error(`✗ sync startup failed and there is no dist to serve: ${msg}`);
      return { armed: false, trigger: () => {} };
    }
    console.error(`[sync] startup failed, serving the existing dist: ${msg}`);
  }
  wait(intervalMs);
  // A webhook asks for the next poll now; the periodic poll keeps firing too.
  return {
    armed: true,
    trigger: () => {
      if (polling) pending = true;
      else wait(0);
    },
  };
}
