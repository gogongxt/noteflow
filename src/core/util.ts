import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { crc32 } from 'node:zlib';

export class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildError';
  }
}

/** A CLI death: a BuildError prints as one line, anything else is a bug and
 *  keeps its stack. */
export function fatal(err: unknown): never {
  if (err instanceof BuildError) console.error(`✗ ${err.message}`);
  else console.error(err);
  process.exit(1);
}

export function runCli(main: () => Promise<void>): void {
  main().catch(fatal);
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

interface Log {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

/** Never print private titles or paths. */
export const log: Log = {
  info: (...a) => console.log(...a),
  warn: (...a) => console.warn('[warn]', ...a),
  error: (...a) => console.error('[error]', ...a),
};

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** A path as a reader expects it: relative to the working directory, absolute
 *  when that would climb out of it. */
export function displayPath(p: string): string {
  const rel = path.relative(process.cwd(), p);
  return rel.startsWith('..') ? p : rel;
}

export function nfc(s: string | null | undefined): string {
  return String(s ?? '').normalize('NFC');
}

/** Escape text and quoted attribute values for HTML. */
export function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Decode the HTML entities pandoc emits so text can be compared to frontmatter. */
export function decodeEntities(s: string): string {
  return String(s)
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    // Last: decoding `&amp;` first would turn `&amp;lt;` into `<` in one pass.
    .replace(/&amp;/g, '&');
}

export function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Encode each path segment; a literal % stays %25 (never un-escaped back). */
export function encodePath(p: string): string {
  return p
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

export function isInside(root: string, p: string): boolean {
  return underPath(path.resolve(root), path.resolve(p));
}

/** A path-segment-aware descendant check; `/` needs no trailing separator.
 *  Exported so build-time path guards do not re-implement (and mis-implement) it. */
export function underPath(root: string, p: string): boolean {
  if (p === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(prefix);
}

/** Symlinks resolved, with a path that does not exist yet resolved through its
 *  deepest existing ancestor. */
export function realPath(p: string): string {
  const resolved = path.resolve(p);
  const rest: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Symlinks resolved on both sides; for paths that `isInside` must not mistake
 *  for an escape (/srv/current → /srv/releases/x). */
export function realInside(root: string, p: string): boolean {
  return underPath(realPath(root), realPath(p));
}

/** 'YYYY-MM-DD' prefix of a date value; null for a non-date (`2026-02-30`).
 *  `2022-8-12` is allowed and padded, as the notes have always written it. */
export function datePart(value: unknown): string | null {
  if (value == null) return null;
  const m = String(value).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);
  if (!m) return null;
  const [y, mo, d] = [m[1], Number(m[2]), Number(m[3])];
  // Date.UTC maps years 0–99 to 1900–1999; setUTCFullYear takes them literally.
  const at = new Date(0);
  at.setUTCFullYear(Number(y), mo - 1, d);
  if (at.getUTCFullYear() !== Number(y) || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

type CliValue = string | boolean | string[];

export interface CliArgs {
  _: string[];
  [key: string]: CliValue;
}

/** Flags that consume the next argv element as their value. */
const VALUE_FLAGS = new Set([
  'content', 'out', 'private-out', 'redirects-out', 'manifest', 'private-manifest',
  'port', 'root', 'private-root', 'link-cache', 'config', 'host', 'password',
]);

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const negated = a.startsWith('--no-');
    const key = a.slice(negated ? 5 : 2, eq < 0 ? undefined : eq);
    if (!key || key === '_' || (negated && eq >= 0)) throw new BuildError(`invalid flag: ${a}`);
    const inline = eq < 0 ? undefined : a.slice(eq + 1);
    if (VALUE_FLAGS.has(key)) {
      const value = inline ?? argv[++i];
      if (negated || !value?.trim() || (inline === undefined && value.startsWith('--'))) {
        throw new BuildError(`--${key} needs a value`);
      }
      args[key] = value;
    } else {
      if (inline !== undefined && (key === 'sync' || !['true', 'false'].includes(inline))) {
        throw new BuildError(`invalid value for --${key}`);
      }
      args[key] = !negated && inline !== 'false';
    }
  }
  return args;
}

/** A boolean flag: absent → dflt; `--flag`/`=true` → true; `--no-flag`/`=false` → false. */
export function boolArg(v: CliValue | undefined, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  return !(v === false || v === 'false');
}

/** A path-valued CLI flag, resolved against `root`; the ~ and backslash
 *  values the config file rejects fail here too, naming the flag. */
export function argPath(flag: string, v: string, root: string): string {
  if (v.startsWith('~')) throw new BuildError(`${flag} must not start with ~ (node never expands it), got ${JSON.stringify(v)}`);
  if (v.includes('\\')) throw new BuildError(`${flag} must use / separators, got ${JSON.stringify(v)}`);
  return path.resolve(root, v);
}

/** Data-URI image mimes user content may carry; sanitize, the audit and the
 *  card generator all build their regexes from this list. */
export const BITMAP_DATA_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'] as const;

export function collator(): Intl.Collator {
  return new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
}

export function crc32Hex(str: string): string {
  return crc32(str).toString(16).padStart(8, '0');
}

/** First 8 hex chars of sha256 — enough to rule out collisions for a site's asset set. */
export function hash8(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
}

/** Same digest as hash8, streamed: attachments can be videos far larger than
 *  a buffer we want to hold. */
export function hashFile8(absPath: string): string {
  const h = crypto.createHash('sha256');
  hashFileInto(h, absPath);
  return h.digest('hex').slice(0, 8);
}

/** Feed a file's bytes into an open hash without loading it whole. */
export function hashFileInto(h: crypto.Hash, absPath: string): void {
  const buf = Buffer.allocUnsafe(1 << 20);
  const fd = fs.openSync(absPath, 'r');
  try {
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
}

/** Insert the hash before the final extension: `fonts/a.woff2` → `fonts/a.<hash>.woff2`. */
export function hashedName(name: string, hash: string): string {
  const ext = path.posix.extname(name);
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  return `${stem}.${hash}${ext}`;
}

export function staticUrl(rel: string, base = ''): string {
  return (base ? base.replace(/\/+$/, '') : '') + '/static/' + rel.split(path.sep).join('/');
}

/** Every regular file under `dir`, as absolute paths, sorted by posix rel path. */
export function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk(dir);
  // Code-unit sort, not localeCompare: hash order must not depend on ICU.
  return out.sort((a, b) => {
    const ra = toPosix(path.relative(dir, a));
    const rb = toPosix(path.relative(dir, b));
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
}