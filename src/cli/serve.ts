// The preview server: dist/ with production's security headers and cache
// policy (minus upgrade-insecure-requests — this is plain http). It listens
// on loopback unless --host says otherwise. With --sync and a configured sync
// block it is the serving daemon (src/serve/daemon.ts).
import path from 'node:path';
import { argPath, boolArg, BuildError, fatal, parseArgs, realPath } from '../core/util.ts';
import { basePathOf, loadConfig, repoPath, SITE_CONFIG_FILE, LOCAL_CONFIG_FILE, ROOT as REPO_ROOT, type AppConfig } from '../core/config.ts';
import fs from 'node:fs';
import { createStaticServer } from '../serve/static.ts';
import { configFeed, hashFeed, redirectsFeed } from '../serve/live.ts';
import { startSyncDaemon, type SyncDaemon } from '../serve/daemon.ts';
import { Reload } from '../serve/reload.ts';
import { AuthGate } from '../serve/auth.ts';
import { maybeHelp } from './help.ts';

maybeHelp('serve');
const args = parseArgs(process.argv.slice(2));
const CONFIG_ARG = args.config ? argPath('--config', String(args.config), REPO_ROOT) : undefined;
const CONTENT_ARG = typeof args.content === 'string' ? argPath('--content', args.content, REPO_ROOT) : undefined;
const loadPreviewConfig = async (): Promise<AppConfig> => {
  const loaded = await loadConfig(CONFIG_ARG, CONTENT_ARG);
  const flag = args['public-only'];
  return flag === undefined ? loaded : { ...loaded, publicOnly: boolArg(flag, false) };
};
const cfg = await loadPreviewConfig().catch(fatal);
const ROOT = args.root !== undefined ? argPath('--root', String(args.root), REPO_ROOT) : path.resolve(REPO_ROOT, cfg.outDir);
// realPath, not realpathSync: in sync mode the dir may not exist until the first build.
const REAL_ROOT = realPath(ROOT);
// The private-enabled tree (public + private pages), served only behind the
// admin login. An explicit --private-root wins; else privateOutDir from the
// config, else `<root>-private`. The server checks per request that the tree
// exists (a mirroring host builds it after boot).
const PRIVATE_ROOT = args['private-root'] !== undefined
  ? argPath('--private-root', String(args['private-root']), REPO_ROOT)
  : undefined;

const portArg = args.port ?? process.env.PORT;
const PORT = Number(portArg || 7060);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`✗ invalid port: ${String(portArg)}`);
  process.exit(1);
}
if (args.host !== undefined && typeof args.host !== 'string') {
  fatal(new BuildError('--host needs an address, e.g. --host 0.0.0.0'));
}
const HOST = typeof args.host === 'string' ? args.host : '127.0.0.1';
const EVERYWHERE = HOST === '0.0.0.0' || HOST === '::' || HOST === '[::]';

const config = configFeed(
  cfg,
  // A sync clone can introduce a notes-root site.config.local.mjs that was
  // not there at boot, so that file is probed too.
  (now) =>
    CONFIG_ARG
      ? [CONFIG_ARG]
      : [repoPath(SITE_CONFIG_FILE), path.join(CONTENT_ARG ?? path.resolve(REPO_ROOT, now.contentDir), LOCAL_CONFIG_FILE)],
  loadPreviewConfig,
);
const hashes = hashFeed(() => [path.join(ROOT, 'build-info.json'), repoPath(config.current.manifestFile)]);
const privateRoot = (now: AppConfig): string => PRIVATE_ROOT ?? path.resolve(REPO_ROOT, now.privateOutDir ?? ROOT + '-private');
const privateHashes = hashFeed(() => [path.join(privateRoot(config.current), 'build-info.json')]);
const redirects = redirectsFeed(() => path.join(ROOT, 'redirects.json'));
const privateRedirects = redirectsFeed(() => path.join(privateRoot(config.current), 'redirects.json'));
const gate = new AuthGate();

// The config block travels with the notes repository, so it alone must not
// turn every machine's preview into a resetting mirror: the daemon arms only
// with an explicit --sync (docker's entrypoint passes it).
let daemon: SyncDaemon | null = null;
if (args.sync === true) {
  if (!cfg.sync) {
    console.error('✗ --sync: no sync configured (set NOTEFLOW_SYNC_REMOTE or sync in site.config.local.mjs)');
    process.exit(1);
  }
  // Paths stay pinned to the boot config regardless of later edits.
  daemon = await startSyncDaemon({
    sync: cfg.sync,
    repoRoot: REPO_ROOT,
    buildArgs: process.argv.slice(2),
    outDir: ROOT,
    manifestFile: path.resolve(REPO_ROOT, cfg.manifestFile),
    contentDir: CONTENT_ARG ?? path.resolve(REPO_ROOT, cfg.contentDir),
  });
  if (!daemon.armed) process.exit(1);
}

const server = createStaticServer({
  root: ROOT,
  realRoot: REAL_ROOT,
  config,
  cspHashes: hashes,
  redirects,
  privateRoot: () => privateRoot(config.current),
  privateRealRoot: () => realPath(privateRoot(config.current)),
  privateCspHashes: privateHashes,
  privateRedirects,
  gate,
  reload: args.dev === true ? new Reload(REAL_ROOT) : undefined,
  // Only a running mirror with a secret set answers the webhook; otherwise the
  // path is an ordinary 404/405 like any other.
  webhook: daemon?.armed && cfg.sync?.webhookSecret ? { secret: cfg.sync.webhookSecret, trigger: daemon.trigger } : undefined,
});

server.listen(PORT, HOST, () => {
  const base = basePathOf(config.current.url);
  const host = EVERYWHERE ? 'localhost' : HOST.includes(':') ? `[${HOST}]` : HOST;
  console.log(`Previewing ${path.relative(process.cwd(), ROOT) || 'dist'}/ at http://${host}:${PORT}${base ? base + '/' : '/'}  (CSP as production, minus upgrade-insecure-requests — this is http)`);
  const authOn = !!(cfg.auth || process.env.NOTEFLOW_AUTH_PASSWORD_HASH);
  const initialPrivateRoot = privateRoot(cfg);
  if (cfg.publicOnly) {
    console.log('  Public-only mode: private tree and admin login disabled');
  } else if (fs.existsSync(path.join(initialPrivateRoot, 'build-info.json'))) {
    console.log(
      `  Private tree: ${path.relative(process.cwd(), initialPrivateRoot) || initialPrivateRoot}/ — ` +
        (authOn ? `served behind the login at ${base}/login` : 'NOT reachable (no auth configured: set auth.passwordHash in site.config.local.mjs or NOTEFLOW_AUTH_PASSWORD_HASH)'),
    );
  } else {
    console.log(`  No private tree at ${path.relative(process.cwd(), initialPrivateRoot) || initialPrivateRoot}/: public pages only`);
  }
  if (EVERYWHERE) console.log('  Reachable from every interface: on a public host, keep a TLS proxy in front.');
  else if (args.sync === true) console.log('  Loopback only — other machines need --host 0.0.0.0.');
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `Port ${PORT} is already in use. A previous preview process may still be running:\n` +
        `  · Use it directly: http://localhost:${PORT}/\n` +
        `  · ./start.sh serve stops a stale preview of this project and retries\n` +
        `  · Or pick another port: ./start.sh serve 7061\n` +
        `  · Or kill the process: fuser -k ${PORT}/tcp`,
    );
    process.exit(1);
  }
  throw err;
});
