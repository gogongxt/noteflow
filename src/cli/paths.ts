import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, privateManifestOf, ROOT, type SitePaths } from '../core/config.ts';
import { argPath, boolArg, type CliArgs } from '../core/util.ts';

export async function sitePaths(args: CliArgs, root = ROOT): Promise<SitePaths> {
  const override = (key: string): string | undefined => {
    const value = args[key];
    return typeof value === 'string' ? argPath(`--${key}`, value, root) : undefined;
  };
  const profile = override('config');
  const contentArg = override('content');
  const cfg = await loadConfig(profile, contentArg, root);
  if (contentArg) cfg.contentDir = contentArg;
  const demo = args['demo-fallback'] === true && !profile && !contentArg && !args.sync && cfg.contentDir === 'notes';
  if (demo && !fs.existsSync(path.join(root, 'notes')) && fs.existsSync(path.join(root, 'docs'))) {
    console.warn('notes/ not found; building the docs content in docs/ as a demo');
    cfg.contentDir = 'docs';
  }
  cfg.publicOnly = boolArg(args['public-only'], cfg.publicOnly === true);
  const dist = override('out') ?? path.resolve(root, cfg.outDir);
  const manifestFile = override('manifest') ?? path.resolve(root, cfg.manifestFile);
  return {
    cfg,
    profile,
    content: path.resolve(root, cfg.contentDir),
    dist,
    cache: path.resolve(root, cfg.cacheDir),
    themeDir: path.resolve(root, cfg.themeDir),
    manifestFile,
    privateDist: override('private-out') ?? path.resolve(root, cfg.privateOutDir ?? dist + '-private'),
    privateManifestFile: override('private-manifest') ?? path.resolve(root, cfg.privateManifestFile ?? privateManifestOf(manifestFile)),
  };
}
