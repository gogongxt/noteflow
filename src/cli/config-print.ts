// Print config values for shell scripts:
//   config-print.ts [--config <file>] <key>…        one value per line
//   config-print.ts [--config <file>] --exists <key>  exit 0 when set, 1 when not
//   --project-root-config  ignore a site.config.local.mjs at the content root
// One node boot per invocation, the builder's own resolution path.
import { BuildError, argPath, boolArg, parseArgs, runCli } from '../core/util.ts';
import { loadConfig, ROOT } from '../core/config.ts';
import { maybeHelp } from './help.ts';

maybeHelp('config-print');
const args = parseArgs(process.argv.slice(2));

runCli(async () => {
  const cfg = await loadConfig(
    typeof args.config === 'string' ? argPath('--config', args.config, ROOT) : undefined,
    undefined,
    ROOT,
    { projectRootOnly: boolArg(args['project-root-config'], false) },
  );
  if (typeof args.exists === 'string') {
    const v = (cfg as unknown as Record<string, unknown>)[args.exists];
    process.exit(v == null ? 1 : 0);
  }
  const keys = args._;
  if (!keys.length) {
    console.error('Usage: node src/cli/config-print.ts [--config <file>] <key> [key...]   (e.g. contentDir outDir)');
    process.exit(1);
  }
  for (const k of keys) {
    const v = (cfg as unknown as Record<string, unknown>)[k];
    if (v == null) throw new BuildError(`unknown config key: ${k}`);
    console.log(String(v));
  }
});
