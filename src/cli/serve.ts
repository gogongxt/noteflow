import fs from 'node:fs';
import path from 'node:path';
import { BuildError, fatal, realPath, runCli } from '../core/util.ts';
import { basePathOf, repoPath, SITE_CONFIG_FILE, LOCAL_CONFIG_FILE, ROOT, type AppConfig } from '../core/config.ts';
import { createStaticServer } from '../serve/static.ts';
import { configFeed, hashFeed, redirectsFeed } from '../serve/live.ts';
import { startSyncDaemon, type SyncDaemon } from '../serve/daemon.ts';
import { Reload } from '../serve/reload.ts';
import { authOf, AuthGate } from '../serve/auth.ts';
import { cliArgs } from './help.ts';
import { sitePaths } from './paths.ts';
import { startWatch } from './watch.ts';

runCli(async () => {
  const watching = process.argv[2] === '--watch';
  const argv = process.argv.slice(watching ? 3 : 2);
  const args = cliArgs(watching ? 'watch' : 'serve', argv);
  if (watching && args.sync) throw new BuildError('--sync is only available with serve');
  if (watching && (args.root || args['private-root'])) throw new BuildError('watch uses --out and --private-out, not --root or --private-root');
  if (args._.length > 1 || (args._.length && args.port !== undefined)) throw new BuildError('specify only one preview port');
  const portArg = args.port ?? args._[0] ?? process.env.PORT ?? '7060';
  const port = Number(portArg);
  if (!/^\d+$/.test(String(portArg)) || port < 1 || port > 65535) throw new BuildError(`invalid port: ${portArg}`);
  const host = typeof args.host === 'string' ? args.host : '127.0.0.1';
  const everywhere = host === '0.0.0.0' || host === '::';

  if (args.root) args.out = args.root;
  if (args['private-root']) args['private-out'] = args['private-root'];
  let paths = await sitePaths(args);
  const { cfg, profile, content, dist, manifestFile } = paths;
  if (watching && !fs.statSync(content, { throwIfNoEntry: false })?.isDirectory()) {
    throw new BuildError(`Content directory not found: ${content}`);
  }
  if (!watching && args.sync !== true && !fs.statSync(dist, { throwIfNoEntry: false })?.isDirectory()) {
    throw new BuildError(`${dist}/ does not exist; run ./start.sh build first`);
  }

  // A sync clone can introduce a local config after boot.
  const config = configFeed(
    cfg,
    (now) => profile ? [profile] : [repoPath(SITE_CONFIG_FILE), repoPath(now.contentDir, LOCAL_CONFIG_FILE)],
    async () => {
      paths = await sitePaths({ ...args, out: dist });
      return paths.cfg;
    },
  );
  const privateRoot = (): string => paths.privateDist;

  // The sync block travels with the notes; only an explicit --sync may arm the mirror.
  let daemon: SyncDaemon | undefined;
  if (args.sync === true) {
    if (!cfg.sync) throw new BuildError('--sync: no sync configured (set NOTEFLOW_SYNC_REMOTE or sync in site.config.local.mjs)');
    daemon = await startSyncDaemon({
      sync: cfg.sync, repoRoot: ROOT, buildArgs: argv, outDir: dist, manifestFile, contentDir: content,
    });
    if (!daemon.armed) process.exit(1);
  }

  const realRoot = realPath(dist);
  const server = createStaticServer({
    root: dist,
    realRoot,
    config,
    cspHashes: hashFeed(() => [path.join(dist, 'build-info.json'), paths.manifestFile]),
    redirects: redirectsFeed(() => path.join(dist, 'redirects.json')),
    privateRoot,
    privateRealRoot: () => realPath(privateRoot()),
    privateCspHashes: hashFeed(() => [path.join(privateRoot(), 'build-info.json')]),
    privateRedirects: redirectsFeed(() => path.join(privateRoot(), 'redirects.json')),
    gate: new AuthGate(),
    reload: watching || args.dev === true ? new Reload(realRoot) : undefined,
    webhook: daemon && cfg.sync?.webhookSecret ? { secret: cfg.sync.webhookSecret, trigger: daemon.trigger } : undefined,
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') fatal(new BuildError(`Port ${port} is already in use. Stop the listener or choose another port with --port.`));
    fatal(err);
  });
  server.listen(port, host, () => {
    const address = everywhere ? 'localhost' : host.includes(':') ? `[${host}]` : host;
    const base = basePathOf(cfg.url);
    console.log(`Previewing ${path.relative(ROOT, dist)}/ at http://${address}:${port}${base}/`);
    describeAccess(cfg, privateRoot(), base);
    if (everywhere) console.log('  Reachable from every interface: on a public host, keep a TLS proxy in front.');
    else if (daemon) console.log('  Loopback only — other machines need --host 0.0.0.0.');
    if (watching) startWatch(config, [...argv, '--out', dist], profile);
  });
});

function describeAccess(cfg: AppConfig, dir: string, base: string): void {
  if (cfg.publicOnly) {
    console.log('  Public-only mode: private tree and admin login disabled');
  } else if (!fs.existsSync(path.join(dir, 'build-info.json'))) {
    console.log(`  No private tree at ${path.relative(ROOT, dir)}/: public pages only`);
  } else {
    const access = authOf(cfg).auth
      ? `served behind the login at ${base}/login`
      : 'NOT reachable (no valid auth configured: set auth.passwordHash in site.config.local.mjs or NOTEFLOW_AUTH_PASSWORD_HASH)';
    console.log(`  Private tree: ${path.relative(ROOT, dir)}/ — ${access}`);
  }
}
