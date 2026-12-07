// The redirects table: an old address answers with a 301 wherever headers can
// be sent (preview server, nginx) and with a forwarding page everywhere else.
// Validation is fail-closed: the table's shape is checked as the config is
// read (so the error names the file), and every target is checked against what
// the build is about to write — before a byte of the output exists.
import { BuildError, esc, nfc } from '../core/util.ts';
import { basePathOf, type AppConfig } from '../core/config.ts';
import { CSP_META_TAG } from '../core/csp.ts';
import type { PrivateItem } from '../core/types.ts';
import type { UiStrings } from './strings.ts';
import { absUrl } from './helpers.ts';

/** The one .html shape a key may take: the legacy post URL the server already
 *  redirects (before the notes became directories). */
const LEGACY_KEY = /^\/posts\/[\w.-]+\.html$/;

/** Characters a key or a site-path target cannot carry verbatim into a
 *  Location header, a meta refresh and an nginx location literal. */
const UNSAFE_CHARS = /[\s"'`{};\\<>#]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A site path (key or target) spelled the one way every consumer understands. */
function sitePathProblem(p: string, role: 'key' | 'target'): string | null {
  if (!p.startsWith('/')) return `${role} ${JSON.stringify(p)} must start with / (a site path without the base path)`;
  if (UNSAFE_CHARS.test(p) || CONTROL_CHARS.test(p)) {
    return `${role} ${JSON.stringify(p)} carries a character a URL or an nginx location cannot carry verbatim`;
  }
  if (p.includes('%')) return `${role} ${JSON.stringify(p)} must be written decoded; request URLs are decoded before they are matched`;
  if (p.includes('?')) return `${role} ${JSON.stringify(p)} must be a path; a query string does not survive a redirect`;
  const segs = p.replace(/\/+$/, '').split('/').slice(1);
  if (segs.includes('')) return `${role} ${JSON.stringify(p)} has an empty segment`;
  if (segs.includes('.') || segs.includes('..')) return `${role} ${JSON.stringify(p)} may not contain . or .. segments`;
  if (role === 'key') {
    if (!segs.length) return `${role} ${JSON.stringify(p)} is the site root itself; it cannot redirect`;
    if (/\.html$/.test(p) && !LEGACY_KEY.test(p)) {
      return `${role} ${JSON.stringify(p)} may not end in .html (only legacy /posts/<abbrlink>.html keys may)`;
    }
    if (segs[0] === 'static' || segs[0] === 'assets') {
      return `${role} ${JSON.stringify(p)} sits in the build's content-addressed file space (/static/, /assets/)`;
    }
  }
  return null;
}

/** A table value: a site path or an absolute https URL, nothing else. */
function targetProblem(v: string): string | null {
  if (v.startsWith('//')) return `${JSON.stringify(v)} is protocol-relative; write the full https:// URL or a site path`;
  if (v.startsWith('/')) return sitePathProblem(v, 'target');
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    return `${JSON.stringify(v)} is neither a site path (starting with / ) nor an absolute URL`;
  }
  if (parsed.protocol !== 'https:') return `${JSON.stringify(v)} must be https://, or a site path starting with /`;
  if (UNSAFE_CHARS.test(v) || CONTROL_CHARS.test(v)) {
    return `${JSON.stringify(v)} carries a character a URL or an nginx location cannot carry verbatim`;
  }
  return null;
}

/** Everything decidable from one file's table alone (an absent table is fine);
 *  each message continues `redirects…` and is prefixed with the file's label
 *  by the config reader. */
export function redirectShapeProblems(table: unknown): string[] {
  if (table === undefined) return [];
  if (!isObject(table)) return ["redirects must be an object: { '/old/path': '/new/path' }"];
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const [k, v] of Object.entries(table)) {
    const keyMsg = sitePathProblem(k, 'key');
    if (keyMsg) problems.push(`redirects ${keyMsg}`);
    let valMsg: string | null = null;
    if (typeof v !== 'string') valMsg = `must be a string (a site path or an absolute https:// URL), got ${JSON.stringify(v)}`;
    else if (v.trim() === '') valMsg = 'must be a non-empty string';
    else valMsg = targetProblem(v);
    if (valMsg) problems.push(`redirects['${k}'] ${valMsg}`);
    if (!keyMsg) {
      const norm = k.replace(/\/+$/, '');
      if (seen.has(norm)) problems.push(`redirects '${k}' and '${seen.get(norm)}' are the same address (a trailing slash does not distinguish them)`);
      else seen.set(norm, k);
    }
  }
  return problems;
}

export interface RedirectEntry {
  /** Normalized site path: no base path, no trailing slash. */
  key: string;
  /** The forwarding page's dist-relative path. */
  outRel: string;
  /** What every consumer answers with: a base-prefixed site path or an
   *  absolute https URL. */
  target: string;
  absolute: boolean;
}

/** The merged table against the outputs the build is about to write: every
 *  key free, every target real and public. Throws before anything is written. */
export function resolveRedirects(
  cfg: AppConfig,
  outputs: ReadonlyMap<string, unknown>,
  assetRels: Iterable<string>,
  privateItems: readonly PrivateItem[],
): Map<string, RedirectEntry> {
  const table = cfg.redirects ?? {};
  const exists = new Set<string>([...outputs.keys(), ...assetRels]);
  // A non-empty table ships with redirects.json beside the pages; a key may not
  // claim that address any more than a page's.
  if (Object.keys(table).length) exists.add('redirects.json');
  const base = basePathOf(cfg.url);

  // Addresses a private page answers under: its path and its postPattern URL.
  const privateAt = new Set<string>();
  for (const it of privateItems) {
    privateAt.add(nfc('/' + it.relPath.replace(/^\/+|\/+$/g, '')));
    if (it.abbrlink) privateAt.add(nfc(String(cfg.postPattern).replace(/\{abbrlink\}/g, it.abbrlink)));
  }

  const rawByKey = new Map<string, string>();
  for (const k of Object.keys(table)) {
    const norm = nfc(k.replace(/\/+$/, ''));
    if (rawByKey.has(norm)) throw new BuildError(`redirects '${k}' and '${rawByKey.get(norm)}' are the same address (a trailing slash does not distinguish them)`);
    rawByKey.set(norm, k);
  }

  const out = new Map<string, RedirectEntry>();
  for (const [rawKey, rawValue] of Object.entries(table)) {
    const key = nfc(rawKey.replace(/\/+$/, ''));
    const keyRel = key.slice(1);
    if (exists.has(keyRel) || exists.has(keyRel + '/index.html')) {
      throw new BuildError(`redirects['${rawKey}']: this build already answers that address (a page or file lives there)`);
    }
    if (privateAt.has(key)) {
      throw new BuildError(`redirects['${rawKey}'] names a private page; a redirect would publish its address`);
    }
    if (!rawValue.startsWith('/')) {
      out.set(key, { key, outRel: keyRel + '/index.html', target: nfc(rawValue), absolute: true });
      continue;
    }
    const val = nfc(rawValue);
    if (base && (val === base || val.startsWith(base + '/'))) {
      throw new BuildError(`redirects['${rawKey}'] → '${rawValue}' repeats the base path ${base}; write site paths without it — the build adds ${base} everywhere`);
    }
    const target = val.replace(/\/+$/, '') || '/';
    if (rawByKey.has(target)) {
      throw new BuildError(`redirects['${rawKey}'] → '${rawValue}': the target is itself a redirect key ('${rawByKey.get(target)}'); resolve chains by hand`);
    }
    if (privateAt.has(target) || privateAt.has(val)) {
      throw new BuildError(`redirects['${rawKey}'] → '${rawValue}' points at a private page`);
    }
    const valRel = target.slice(1);
    if (!(exists.has(valRel) || exists.has(valRel ? valRel + '/index.html' : 'index.html'))) {
      throw new BuildError(`redirects['${rawKey}'] → '${rawValue}': neither an absolute https URL nor a page or file this build writes (a redirect must never answer with a 404)`);
    }
    out.set(key, { key, outRel: keyRel + '/index.html', target: base + target, absolute: false });
  }
  return out;
}

/** The header-less host's answer: a stub with no script, no style and no
 *  handler — a meta refresh, a canonical link, and a plain link for a reader
 *  whose browser ignores the refresh. */
export function renderRedirectPage(e: RedirectEntry, cfg: AppConfig, t: UiStrings): string {
  const canonical = e.absolute ? e.target : absUrl(cfg, e.target);
  const anchor = e.absolute
    ? `<a href="${esc(e.target)}" target="_blank" rel="noopener noreferrer">${esc(e.target)}</a>`
    : `<a href="${esc(e.target)}">${esc(e.target)}</a>`;
  return [
    '<!doctype html>',
    `<html lang="${esc(cfg.lang || 'en')}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="refresh" content="0; url=${esc(e.target)}">`,
    '<meta name="robots" content="noindex">',
    `<link rel="canonical" href="${esc(canonical)}">`,
    `<title>${esc(t.pageMoved)} · ${esc(cfg.siteName)}</title>`,
    ...(cfg.cspMeta ? [CSP_META_TAG] : []),
    '</head>',
    '<body>',
    `<p>${esc(t.pageMoved)}: ${anchor}</p>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** The table the preview server reads (dist/redirects.json): normalized keys,
 *  base-prefixed targets, sorted so the bytes follow the table, not key order. */
export function redirectsJson(entries: Map<string, RedirectEntry>): string {
  const table: Record<string, string> = {};
  for (const k of [...entries.keys()].sort()) table[k] = entries.get(k)!.target;
  return JSON.stringify(table, null, 2) + '\n';
}

/** The nginx form: one exact-match location per key, both under the site's
 *  base path. Site-path targets keep the query string ($is_args$args);
 *  absolute targets ship unchanged. */
export function nginxRedirects(table: Record<string, string> | undefined, base = ''): string {
  const lines = Object.entries(table ?? {})
    .map(([k, v]) => ({ k: nfc(k.replace(/\/+$/, '')), v: nfc(v) }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
    .map(({ k, v }) => {
      const target = v.startsWith('/') ? `${base}${v.replace(/\/+$/, '') || '/'}$is_args$args` : v;
      return `location = ${base}${k} {\n    return 301 ${target};\n    include snippets/security-headers.conf;\n}`;
    });
  return (
    '# Redirect table from the site config\'s redirects{} — generated by src/cli/gen-nginx.ts.\n' +
    '# Include inside the server{} block, next to snippets/security-headers.conf.\n' +
    '# The build also writes a forwarding page per key (<key>/index.html), so a\n' +
    '# host without this file still redirects.\n' +
    (lines.length ? lines.join('\n') + '\n' : '')
  );
}
