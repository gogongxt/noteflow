// Serves a built dist/ over plain http with production's headers and cache policy.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { decodeURIComponentSafe, nfc, realInside } from '../core/util.ts';
import { basePathOf, type AppConfig } from '../core/config.ts';
import { buildCsp, type CspHashes } from '../core/csp.ts';
import { securityHeaders } from '../core/headers.ts';
import type { Reload } from './reload.ts';
import { handleWebhook, WEBHOOK_PATH } from './webhook.ts';
import { ATTACHMENT_TYPES } from '../render/attachments.ts';
import { LOGIN_PATH, LOGOUT_PATH, AuthGate, authOf, cookieHeader, handleAuth, isHttps, loginRequiredPage, safeNext, uiCookieHeader } from './auth.ts';

export interface StaticSite {
  /** As given: the lexical escape check runs against it. */
  root: string;
  /** Where root really lives (it may be a symlink), so a link inside dist/
   *  cannot reach outside it. */
  realRoot: string;
  config: () => Promise<AppConfig>;
  cspHashes: () => CspHashes;
  /** The build's redirect table (dist/redirects.json), re-read on change. */
  redirects?: () => Map<string, string>;
  /** Only `serve.ts --dev` sets it: open pages reload when a rebuild lands. */
  reload?: Reload;
  /** The sync daemon's webhook, when armed: a POST to `/__sync` with the right
   *  secret calls `trigger` to poll now instead of waiting for the interval. */
  webhook?: { secret: string; trigger: () => void };
  /** The private-enabled tree (public + private pages) and the gate that
   *  guards it. Served only for a request carrying a valid admin session,
   *  and only while the tree exists (its build-info.json is present: a
   *  mirroring host may not have finished its first build yet). */
  privateRoot?: string | (() => string);
  privateRealRoot?: string | (() => string);
  privateCspHashes?: () => CspHashes;
  privateRedirects?: () => Map<string, string>;
  /** Admin session store + rate limits; enables `/login` and `/logout`. */
  gate?: AuthGate;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.pdf': 'application/pdf',
};
// Media types come from the build's own table: a new type must not be served
// as octet-stream (Safari then refuses to play it). nginx mirrors the set.
for (const [ext, mime] of Object.entries(ATTACHMENT_TYPES)) {
  TYPES['.' + ext] = mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime;
}

export const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Mirrors deploy/nginx/noteflow.conf: content-addressed URLs (/static/,
 *  assets/<abbrlink>/…) are immutable; everything else revalidates. */
export function cacheControl(rel: string): string {
  return rel.startsWith('static/') || rel.startsWith('assets/') ? IMMUTABLE : 'no-cache';
}

/** `bytes=a-b` / `bytes=a-` / `bytes=-n`; null for no (usable) range. A
 *  multi-range request is answered with the whole file, which is legal. */
export function rangeOf(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  const raw = String(header ?? '').trim();
  if (raw.includes(',')) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(raw);
  if (!m || (!m[1] && !m[2])) return null;
  if (size === 0) return 'invalid';
  if (!m[1]) {
    const n = Number(m[2]);
    return n === 0 ? 'invalid' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

const inBase = (pathname: string, base: string): boolean => !base || pathname === base || pathname.startsWith(base + '/');

/** Legacy `/posts/<abbrlink>.html` → `/posts/<abbrlink>` (mirrors nginx). */
export function legacyPostRedirect(url: string, base: string): string | null {
  const { pathname, search } = new URL(url, 'http://localhost');
  if (!inBase(pathname, base)) return null;
  const m = pathname.slice(base.length).match(/^\/posts\/([^/]+)\.html$/);
  if (!m) return null;
  const seg = decodeURIComponentSafe(m[1]);
  if (!/^[\w.-]+$/.test(seg) || seg.includes('..')) return null;
  return `${base}/posts/${encodeURIComponent(seg)}${search}`;
}

const NO_REDIRECTS = new Map<string, string>();

/** The redirect table's answer for a base-stripped path, the query kept.
 *  Keys are normalized site paths, as the build writes them. */
export function redirectLocation(table: ReadonlyMap<string, string>, rawPath: string, search: string): string | null {
  const key = nfc(decodeURIComponentSafe(rawPath).replace(/\/+$/, ''));
  const target = table.get(key);
  if (!target) return null;
  if (!search) return target;
  return `${target}${target.includes('?') ? '&' : '?'}${search.slice(1)}`;
}

export async function resolveFile(site: Pick<StaticSite, 'root' | 'realRoot'>, urlPath: string): Promise<string | null> {
  const { root, realRoot } = site;
  const decoded = decodeURIComponentSafe(urlPath);
  if (decoded.includes('\0')) return null;
  const abs = path.normalize(path.join(root, decoded));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  // The lexical check above cannot see where a symlink lands.
  const real = await fsp.realpath(abs).catch(() => null);
  if (!real || !realInside(realRoot, real)) return null;
  const st = await fsp.stat(real).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) {
    const idx = path.join(real, 'index.html');
    const ist = await fsp.stat(idx).catch(() => null);
    return ist?.isFile() ? idx : null;
  }
  return st.isFile() ? real : null;
}

function plain(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

export async function respond(req: IncomingMessage, res: ServerResponse, site: StaticSite): Promise<void> {
  const cfg = await site.config();
  const privateRoot = typeof site.privateRoot === 'function' ? site.privateRoot() : site.privateRoot;
  const privateRealRoot = typeof site.privateRealRoot === 'function' ? site.privateRealRoot() : site.privateRealRoot;
  const base = basePathOf(cfg.url);
  const hasPrivateTree = cfg.publicOnly !== true && !!privateRoot && !!privateRealRoot && fs.existsSync(path.join(privateRoot, 'build-info.json'));
  const { auth, error: authError } = authOf(cfg);
  const gateOn = cfg.publicOnly !== true && !!site.gate && (!!auth || !!privateRoot);
  // URL space carries the base path, dist/ does not — like on the real host.
  const url = new URL(req.url || '/', 'http://localhost');

  // ---- the admin gate: login and logout ------------------------------------
  if (site.gate && gateOn && inBase(url.pathname, base)) {
    const rawAuthPath = url.pathname.slice(base.length) || '/';
    if (rawAuthPath === LOGIN_PATH || rawAuthPath === LOGOUT_PATH) {
      await handleAuth(req, res, { cfg, base, rawPath: rawAuthPath, auth, authError, gate: site.gate, method: req.method || 'GET' });
      return;
    }
  }

  // Renew the cookie only until the session's absolute expiry.
  const session = site.gate && auth ? site.gate.sessionOf(req, auth) : null;
  const authenticated = session !== null;
  const slidCookie: Record<string, string | string[]> = session
    ? { 'Set-Cookie': [cookieHeader({ sid: session.sid, base, maxAgeSec: session.maxAgeSec, https: isHttps(req) }), uiCookieHeader(base, isHttps(req), session.maxAgeSec)] }
    : gateOn && auth && site.gate!.hasSessionCookie(req) ? { 'Set-Cookie': uiCookieHeader(base, isHttps(req), 0) } : {};
  const usePrivate = hasPrivateTree && authenticated;
  const root = usePrivate ? privateRoot! : site.root;
  const realRoot = usePrivate ? privateRealRoot! : site.realRoot;
  const cspHashes = usePrivate ? site.privateCspHashes! : site.cspHashes;
  const security = (): Record<string, string> => securityHeaders(buildCsp(cspHashes(), cfg));
  // A response shaped by the session cookie must never be shared or cached
  // across modes; the private tree is never stored at all.
  const vary = (): Record<string, string | string[]> => (gateOn ? { Vary: 'Cookie', ...slidCookie } : {});
  const privateCache = (cache: string): string => (usePrivate ? 'private, no-store' : cache);

  // The webhook is the one write the server answers (and only with --sync armed
  // and a secret configured). Every other method on every other path is 405.
  if (site.webhook && inBase(url.pathname, base) && url.pathname.slice(base.length) === WEBHOOK_PATH) {
    if (req.method !== 'POST') {
      req.resume();
      plain(res, 405, '405 Method Not Allowed', { ...security(), Allow: 'POST' });
      return;
    }
    handleWebhook(req, res, site.webhook.secret, site.webhook.trigger);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();
    plain(res, 405, '405 Method Not Allowed', { ...security(), Allow: 'GET, HEAD' });
    return;
  }

  if (base && (url.pathname === '/' || url.pathname === base)) {
    res.writeHead(301, { Location: base + '/' + url.search });
    res.end();
    return;
  }
  if (!inBase(url.pathname, base)) {
    plain(res, 404, '404 (this site is served under ' + base + '/)');
    return;
  }
  const rawPath = url.pathname.slice(base.length) || '/';
  // The config's table answers before anything else: a legacy .html key would
  // otherwise be swallowed by the built-in post redirect just below.
  const redirectTable = usePrivate && site.privateRedirects ? site.privateRedirects() : (site.redirects?.() ?? NO_REDIRECTS);
  const moved = redirectLocation(redirectTable, rawPath, url.search);
  if (moved) {
    res.writeHead(301, { Location: moved });
    res.end();
    return;
  }
  const redirect = legacyPostRedirect(url.href, base);
  if (redirect) {
    res.writeHead(301, { Location: redirect });
    res.end();
    return;
  }
  if (site.reload?.handle(req, res, rawPath)) return;

  // Like nginx's try_files; never 301 to a trailing slash (see csp.ts).
  let file = await resolveFile({ root, realRoot }, rawPath);
  if (!file && !usePrivate && hasPrivateTree && auth) {
    // A private page or alias is an invitation to sign in, not a public 404.
    const hidden = await resolveFile({ root: privateRoot!, realRoot: privateRealRoot! }, rawPath)
      ?? (site.privateRedirects && redirectLocation(site.privateRedirects(), rawPath, url.search) ? rawPath : null);
    if (hidden) {
      const next = safeNext(url.pathname + url.search, base);
      const page = loginRequiredPage(cfg, { base, next });
      res.writeHead(401, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        ...vary(),
        ...securityHeaders(buildCsp({ script: [], style: page.styleHashes }, cfg)),
      });
      res.end(req.method === 'HEAD' ? undefined : page.html);
      return;
    }
  }
  if (!file) {
    const notFound = path.join(root, '404.html');
    if (!fs.existsSync(notFound)) {
      plain(res, 404, '404');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': privateCache('no-cache'), ...vary(), ...security() });
    res.end(await fsp.readFile(notFound));
    return;
  }

  const rel = path.relative(realRoot, file).split(path.sep).join('/');
  const stat = await fsp.stat(file);
  const cache = privateCache(cacheControl(rel));
  // Hashed from metadata: a video is never read to answer a HEAD or a 304.
  // The tree is part of the hash: the same path means different bytes per mode.
  const etag = `"${crypto.createHash('sha256').update(`${usePrivate ? 'p:' : 'u:'}${rel}:${stat.size}:${stat.mtimeMs}`).digest('base64url').slice(0, 27)}"`;
  const headers: Record<string, string | number> = {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    ETag: etag,
    'Cache-Control': cache,
    'Accept-Ranges': 'bytes',
    ...vary(),
    ...security(),
  };
  if (!cache.includes('immutable') && req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  const injected = site.reload && path.extname(file).toLowerCase() === '.html'
    ? Buffer.from(site.reload.inject(await fsp.readFile(file, 'utf8'), base))
    : null;
  const size = injected?.length ?? stat.size;
  const range = rangeOf(req.headers.range, size);
  if (range === 'invalid') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }
  const body = range
    ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) }
    : { 'Content-Length': String(size) };
  res.writeHead(range ? 206 : 200, { ...headers, ...body });
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  if (injected) {
    res.end(range ? injected.subarray(range.start, range.end + 1) : injected);
    return;
  }
  const stream = range ? fs.createReadStream(file, { start: range.start, end: range.end }) : fs.createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** A failed request costs that request only: a client that disconnects or a
 *  build that swaps files mid-request never takes the server down. */
export function createStaticServer(site: StaticSite): Server {
  const server = createServer(async (req, res) => {
    try {
      await respond(req, res, site);
    } catch {
      try {
        if (!res.headersSent) plain(res, 500, '500');
      } catch {
        /* the socket is already gone */
      }
    }
  });
  server.on('clientError', (_err, socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
  return server;
}
