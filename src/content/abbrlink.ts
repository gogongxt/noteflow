// abbrlink: the CRC32 URL slug in frontmatter, `crc32Hex(title + "|" + date)`
// with the date cut to YYYY-MM-DD. A page without one gets its slug written
// into its frontmatter by the first build that meets it — commit the change
// like any other edit. `--check` stays read-only and computes on the fly.
import fs from 'node:fs';
import { BuildError, crc32Hex, datePart, log } from '../core/util.ts';
import type { Page, TreeNode } from '../core/types.ts';
import { injectAbbrlink, parseNote } from './frontmatter.ts';

export { crc32Hex };

/** URL slug for a page; `title` and `date` are exactly what the source says. */
export function computeAbbrlink(title: string, dateRaw: string | null): string {
  return crc32Hex(`${title}|${datePart(dateRaw) ?? ''}`);
}

/** The date as written in frontmatter — a timezone-dependent toISOString would
 *  change the slug, and for `updated` it would show the previous day. */
export function rawDateString(
  yamlText: string,
  data: { date?: unknown; updated?: unknown } | null,
  field: 'date' | 'updated' = 'date',
): string | null {
  if (data?.[field] == null) return null;
  const m = new RegExp(`^${field}[ \\t]*:[ \\t]*(.+)$`, 'm').exec(yamlText);
  if (m) {
    let v = m[1].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return datePart(data[field]);
}

/** Refuse a duplicate slug: silently changing a published URL is worse than failing. */
export function assertUnique(seen: Map<string, string>, entry: { abbrlink: string; label: string }): void {
  const prev = seen.get(entry.abbrlink);
  if (prev !== undefined && prev !== entry.label) {
    throw new BuildError(`abbrlink collision: ${entry.abbrlink} is used by both ${prev} and ${entry.label}`);
  }
  seen.set(entry.abbrlink, entry.label);
}

/** Atomically write the entries' pre-injected texts, temp + rename. */
export function writeAbbrlinks(writes: { path: string; text: string }[]): number {
  for (const w of writes) {
    const tmp = w.path + '.tmp';
    try {
      fs.writeFileSync(tmp, w.text);
      fs.renameSync(tmp, w.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
        throw new BuildError(
          `Cannot write abbrlink to ${w.path} (${code}). The content directory must be writable: ` +
            'a note gets its abbrlink once, on its first build. Mount it read-write.',
        );
      }
      throw err;
    }
  }
  return writes.length;
}

/** Compute missing slugs, refuse collisions, and (in fix mode) write them back.
 *  A page first met here also gets a `date` for `today` when it has none, so a
 *  note dropped into the tree without one is dated by the build that first
 *  publishes it. Returns what it assigned in both modes — `labels` for display
 *  (rel paths), `files` as absolute paths (fix mode wrote them, check mode did
 *  not). */
export function assignAbbrlinks(
  root: TreeNode,
  pageByNode: Map<TreeNode, Page>,
  fix: boolean,
  today: string,
): { labels: string[]; files: string[] } {
  const seen = new Map<string, string>();
  const writes: { path: string; raw: string; abbrlink: string; label: string; date?: string }[] = [];
  const nodes: TreeNode[] = [];
  (function walk(n: TreeNode): void {
    for (const c of n.children) {
      nodes.push(c);
      walk(c);
    }
  })(root);

  for (const node of nodes) {
    if (!node.pagePath) continue;
    const page = pageByNode.get(node);
    const st = node.state;
    // A page first met here is dated by this build; the slug is derived from
    // title+date, so the date is settled before either.
    const assignDate = !page?.abbrlink && !st.date;
    if (assignDate) (page ?? st).date = today;
    const date = (page ?? st).date;
    const entry = { path: node.pagePath, raw: st.raw, label: node.relPath, date: assignDate ? today : undefined };
    if (page && !page.abbrlink) {
      page.abbrlink = computeAbbrlink(page.title, date);
      st.abbrlink = page.abbrlink;
      writes.push({ ...entry, abbrlink: page.abbrlink });
    } else if (!page && !st.abbrlink) {
      st.abbrlink = computeAbbrlink(st.title, date);
      writes.push({ ...entry, abbrlink: st.abbrlink });
    }
    assertUnique(seen, { abbrlink: page?.abbrlink ?? st.abbrlink!, label: node.relPath });
  }

  const assigned = { labels: writes.map((w) => w.label), files: writes.map((w) => w.path) };
  if (!writes.length || !fix) return assigned;
  // Verified write-back: re-read each file so an edit saved mid-build is not
  // overwritten with the stale snapshot.
  const prepared = writes.map((entry) => {
    const current = fs.readFileSync(entry.path, 'utf8');
    if (current !== entry.raw) {
      const reparsed = parseNote(current);
      if (reparsed.error) {
        throw new BuildError(`${entry.label}: source changed mid-build and the new bytes have no readable frontmatter: ${reparsed.error}`);
      }
    }
    return { path: entry.path, text: injectAbbrlink(current, entry.abbrlink, entry.label, entry.date) };
  });
  writeAbbrlinks(prepared);
  log.info(`✓ Wrote back frontmatter (abbrlink / date): ${prepared.length} files`);
  return assigned;
}
