// One-shot mirror sync: clone if needed, fetch + reset onto the remote tip,
// rebuild when anything moved, and push back any abbrlinks the build pinned.
// The always-on daemon lives in serve.ts.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ROOT } from '../core/config.ts';
import { BuildError, argPath, fatal, parseArgs } from '../core/util.ts';
import { GitSync } from '../sync/git.ts';
import { pushAbbrlinkPins } from '../sync/pins.ts';
import { runBuildChild } from '../build/runner.ts';
import { maybeHelp } from './help.ts';

maybeHelp('sync');
const args = parseArgs(process.argv.slice(2));
const CONFIG_ARG = args.config ? argPath('--config', String(args.config), ROOT) : undefined;
const CONTENT_ARG = typeof args.content === 'string' ? argPath('--content', args.content, ROOT) : undefined;
const cfg = await loadConfig(CONFIG_ARG, CONTENT_ARG).catch(fatal);

if (!cfg.sync) fatal(new BuildError('sync is not configured: set sync: { remote, branch } in site.config.local.mjs'));

const contentDir = CONTENT_ARG ?? path.resolve(ROOT, cfg.contentDir);
const git = new GitSync({ dir: contentDir, remote: cfg.sync.remote, branch: cfg.sync.branch ?? 'master', proxy: cfg.sync.proxy });

try {
  const cloned = await git.ensureCloned();
  const res = await git.sync();
  const at = `${cfg.sync.branch}@${res.sha.slice(0, 8)}`;
  console.log(cloned ? `✓ Cloned ${at}` : res.changed ? `✓ Updated to ${at}` : `✓ Up to date (${at})`);
  // Up to date is not built: a cron consumer must be able to rely on
  // "exit 0 ⇒ dist is fresh", so a missing dist builds too.
  const dist = args.out !== undefined ? argPath('--out', String(args.out), ROOT) : path.resolve(ROOT, cfg.outDir);
  if (cloned || res.changed || args.build === true || !fs.existsSync(path.join(dist, 'build-info.json'))) {
    // Pin the manifest path so the pin push below reads what the build wrote.
    const buildArgs = [...process.argv.slice(2).filter((a) => a !== '--build'), '--manifest', path.resolve(ROOT, cfg.manifestFile)];
    const code = await runBuildChild({ args: buildArgs, cwd: ROOT });
    if (code === 0 && (await pushAbbrlinkPins({ sync: git, manifestFile: path.resolve(ROOT, cfg.manifestFile), contentDir, log: (m) => console.log(m) }))) {
      console.log('✓ A pin push lost a race; the next run finishes it');
    }
    process.exit(code);
  }
} catch (err) {
  fatal(err);
}
