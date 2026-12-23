import { runCli } from '../core/util.ts';
import { ROOT } from '../core/config.ts';
import { cliArgs } from './help.ts';
import { sitePaths } from './paths.ts';

runCli(async () => {
  const args = cliArgs('build');
  const { buildSite } = await import('../build/pipeline.ts');
  await buildSite({ args, root: ROOT, paths: await sitePaths(args), t0: Date.now() });
});
