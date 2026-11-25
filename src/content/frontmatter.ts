// The abbrlink (and a first-build date) is the only thing that touches source
// bytes: insert the line(s) before the closing delimiter, keep BOM/CRLF, change
// nothing else.
import matter from 'gray-matter';
import { BuildError, datePart } from '../core/util.ts';
import type { Frontmatter } from '../core/types.ts';

const BOM = '﻿';
const BOM_RE = /^﻿/;
const FIELD_RE = /(^|\n)abbrlink[ \t]*:/;
const CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/m;

interface FrontmatterSpan {
  start: number;
  end: number;
  closeLen: number;
  newline: string;
}

interface SplitSource {
  bom: string;
  body: string;
  yaml: string;
  content: string;
  fm: FrontmatterSpan | null;
}

function splitBom(text: string): { bom: string; body: string } {
  return BOM_RE.test(text) ? { bom: BOM, body: text.replace(BOM_RE, '') } : { bom: '', body: text };
}

function locateFrontmatter(body: string): FrontmatterSpan | null {
  const open = body.match(/^---[ \t]*(\r?\n|$)/);
  if (!open) return null;
  const start = open[0].length;
  const re = new RegExp(CLOSE_RE.source, 'gm');
  re.lastIndex = start;
  const m = re.exec(body);
  if (!m) return null;
  // A blank line right after the opener means the `---` lines are thematic
  // breaks, not frontmatter: only the leading blank line disqualifies.
  const yamlText = body.slice(start, m.index);
  if (/^[ \t]*\r?\n/.test(yamlText)) return null;
  return { start, end: m.index, closeLen: m[0].length, newline: body.includes('\r\n') ? '\r\n' : '\n' };
}

export function splitSource(raw: string): SplitSource {
  const { bom, body } = splitBom(raw);
  const fm = locateFrontmatter(body);
  if (!fm) return { bom, body, yaml: '', content: body, fm: null };
  const yaml = body.slice(fm.start, fm.end);
  const afterClose = fm.end + fm.closeLen;
  const content = body.slice(afterClose).replace(/^\r?\n/, '');
  return { bom, body, yaml, content, fm };
}

function parseYaml(yaml: string): Frontmatter {
  if (!yaml.trim()) return {};
  try {
    const d = matter(`---\n${yaml}\n---\n`).data as unknown;
    return (d && typeof d === 'object' ? d : {}) as Frontmatter;
  } catch (err) {
    throw new BuildError(`frontmatter parse failed: ${(err as Error).message}`);
  }
}

interface ParseNoteResult {
  data: Frontmatter | null;
  content: string;
  error: string | null;
}

export function parseNote(raw: string): ParseNoteResult {
  try {
    const { yaml, content } = splitSource(raw);
    return { data: parseYaml(yaml), content, error: null };
  } catch (err) {
    return { data: null, content: '', error: (err as Error).message };
  }
}

/** The abbrlink is a URL path segment and a cache-file name, so anything that
 *  could escape either (`../../x`, `a/b`, a dot-only name) is refused up front
 *  rather than surfacing later as a path or a corrupted file. */
const ABBRLINK_OK = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function readAbbrlink(data: Frontmatter | null | undefined): string | null {
  const v = data?.abbrlink;
  if (v == null) return null;
  const s = String(v);
  if (s === '') return null;
  if (!ABBRLINK_OK.test(s)) {
    throw new BuildError(`abbrlink must be letters, digits, '-' or '_' (it becomes a URL segment): ${JSON.stringify(s)}`);
  }
  return s;
}

const DATE_FIELD_RE = /(^|\n)date[ \t]*:/;

/** Write the abbrlink into the note's frontmatter, and — when `date` is given
 *  and the note has none — a `date` line for the day it was first built.
 *  label is for errors only — never pass a private title. */
export function injectAbbrlink(raw: string, abbrlink: string, label = '', date?: string): string {
  const { bom, body } = splitBom(raw);
  const fm = locateFrontmatter(body);
  const nl = body.includes('\r\n') ? '\r\n' : '\n';
  const abbrLine = `abbrlink: "${abbrlink}"${nl}`;

  let wroteDate = false;
  const inserted = ((): string => {
    if (!fm) {
      if (FIELD_RE.test(body)) {
        throw new BuildError('top-level abbrlink key found in body, but there is no frontmatter block wrapped in ---');
      }
      const dateLine = date ? `date: ${date}${nl}` : '';
      wroteDate = !!dateLine;
      return `---${nl}${abbrLine}${dateLine}---${nl}${body}`;
    }
    const yamlText = body.slice(fm.start, fm.end);
    const dateLine = date && !DATE_FIELD_RE.test(yamlText) ? `date: ${date}${nl}` : '';
    wroteDate = !!dateLine;
    // An existing EMPTY abbrlink (`abbrlink:` / `abbrlink: ""`) is not a
    // refusal case: replace the empty line instead of bricking the note.
    const emptyField = /(^|\n)(abbrlink[ \t]*:[ \t]*(""\r?\n|''\r?\n|\r?\n))/.exec(yamlText);
    if (emptyField) {
      const replaced = yamlText.replace(emptyField[0], emptyField[1] + abbrLine.trimEnd() + (emptyField[2].endsWith('\r\n') ? '\r\n' : '\n'));
      return body.slice(0, fm.start) + replaced + dateLine + body.slice(fm.end);
    }
    if (FIELD_RE.test(yamlText)) {
      throw new BuildError('frontmatter already has an abbrlink field; not overwriting (fill in the value manually)');
    }
    return body.slice(0, fm.end) + abbrLine + dateLine + body.slice(fm.end);
  })();

  try {
    const reparsed = parseNote(inserted);
    if (reparsed.error) throw new BuildError(`cannot re-parse after write-back: ${reparsed.error}`);
    const got = readAbbrlink(reparsed.data);
    if (got !== abbrlink) throw new BuildError(`write-back verification failed (expected ${abbrlink}, read ${got})`);
    if (wroteDate) {
      const v = reparsed.data?.date;
      if (datePart(v instanceof Date ? v.toISOString() : v) !== date) {
        throw new BuildError(`write-back verification failed: date is ${JSON.stringify(v)}, expected ${date}`);
      }
    }
    if (reparsed.content !== parseNote(raw).content) {
      throw new BuildError('body changed after write-back; aborted (nothing written)');
    }
    return bom + inserted;
  } catch (err) {
    throw err instanceof BuildError && label ? new BuildError(`${label}: ${err.message}`) : err;
  }
}
