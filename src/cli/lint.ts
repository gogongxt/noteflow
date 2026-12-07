// Content lint for the author: what a build cannot say one page at a time —
// missing descriptions, duplicate titles, orphan notes. Read-only like --check:
// no output, no manifest, no abbrlinks written back. Exit 1 on any finding.
import path from 'node:path';
import { ROOT } from '../core/config.ts';
import { BuildError, log, nfc, parseArgs, runCli, toPosix, type CliArgs } from '../core/util.ts';
import { sourceRelOf, type Page, type PrivateItem } from '../core/types.ts';
import { convertBuild, prepareBuild } from '../build/pipeline.ts';
import { maybeHelp } from './help.ts';

maybeHelp('lint');
runCli(async () => {
  log.info = () => {}; // the report is the output
  const report = await lintSite({ args: parseArgs(process.argv.slice(2)), root: ROOT });
  process.stdout.write(report.text);
  process.exitCode = report.findings ? 1 : 0;
});

type Entry = { path: string; private: boolean };
const byPath = (a: Entry, b: Entry): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
/** Sorted, a private note marked as the one it is. */
const listed = (entries: Entry[]): string[] => entries.sort(byPath).map((e) => e.path + (e.private ? '  (private)' : ''));

async function lintSite({ args, root }: { args: CliArgs; root: string }): Promise<{ text: string; findings: number }> {
  const plan = await prepareBuild({ args, root, lint: true });
  // Like --check: the render cache is read and never written; diagrams are not
  // rendered, since no link depends on them.
  await convertBuild(plan, { noMermaid: true, report: false }).catch((err: unknown) => {
    if (err instanceof BuildError) throw new BuildError(`The tree does not build, so there is nothing to lint:\n${err.message}`);
    throw err;
  });
  return lintReport(plan.pages, plan.privateItems, plan.realRoot);
}

/** The findings, grouped and sorted; every path is relative to the content
 *  root. An orphan has no inbound link from another public note's body:
 *  navigation (sidebar, subpage lists, breadcrumbs, the home list) never
 *  counts, and a directory's own page is reached through the tree. */
function lintReport(pages: Page[], privateItems: PrivateItem[], realRoot: string): { text: string; findings: number } {
  const groups: string[][] = [];
  let findings = 0;

  const undescribed = pages.filter((p) => !(p.description ?? '').trim()).map((p) => ({ path: sourceRelOf(p), private: false }));
  if (undescribed.length) groups.push(['missing description', ...listed(undescribed).map((l) => '  ' + l)]);
  findings += undescribed.length;

  // `[[Title]]` matches public pages only; a private note of the same title
  // turns a resolved link into an ambiguous one the day it is published.
  const titled = new Map<string, Entry[]>();
  const add = (title: string, entry: Entry): void => {
    const key = nfc(title).trim();
    const list = titled.get(key);
    if (list) list.push(entry);
    else titled.set(key, [entry]);
  };
  for (const p of pages) add(p.title, { path: sourceRelOf(p), private: false });
  for (const it of privateItems) {
    if (it.kind === 'page') add(it.title, { path: toPosix(path.relative(realRoot, it.absPath)), private: true });
  }
  const duplicates: string[] = [];
  for (const title of [...titled.keys()].sort()) {
    const entries = titled.get(title)!;
    if (entries.length < 2) continue;
    const publicCount = entries.filter((e) => !e.private).length;
    const privateCount = entries.length - publicCount;
    const why =
      publicCount >= 2
        ? `ambiguous for [[${title}]]`
        : `becomes ambiguous once ${privateCount === 1 ? 'its private note is' : `${privateCount} private notes are`} published`;
    duplicates.push(`  "${title}" — ${why}`, ...listed(entries).map((l) => '    ' + l));
    findings += entries.length;
  }
  if (duplicates.length) groups.push(['duplicate titles', ...duplicates]);

  const orphans = pages
    .filter((p) => !p.backlinks.length && !/(^|\/)index\.md$/i.test(sourceRelOf(p)))
    .map((p) => ({ path: sourceRelOf(p), private: false }));
  if (orphans.length) groups.push(['orphan notes', ...listed(orphans).map((l) => '  ' + l)]);
  findings += orphans.length;

  if (!findings) return { text: '✓ No findings\n', findings: 0 };
  const count = groups.length;
  const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
  return {
    text: groups.map((g) => g.join('\n')).join('\n\n') + `\n\n✗ ${plural(findings, 'finding')} in ${plural(count, 'group')}\n`,
    findings,
  };
}
