// Server-side login and sessions for the private tree.
import crypto from 'node:crypto';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildCsp } from '../core/csp.ts';
import { securityHeaders } from '../core/headers.ts';
import { resolveAuth, verifyPassword, verifyTotp, type ResolvedAuth } from '../core/auth.ts';
import { strings } from '../site/strings.ts';
import { repoPath, type AppConfig } from '../core/config.ts';
import { esc } from '../core/util.ts';
import { mimeType } from '../core/mime.ts';

export const LOGIN_PATH = '/login';
export const LOGOUT_PATH = '/logout';
export const SESSION_COOKIE = 'nf_session';
const MAX_AUTH_BODY = 8 * 1024;

const sessionMaxAge = (auth: ResolvedAuth, remember: boolean): number =>
  remember ? auth.rememberDays * 86400 : Math.round(auth.sessionHours * 3600);

export function cookieHeader(opts: { sid: string; base: string; maxAgeSec: number; https: boolean }): string {
  return `${SESSION_COOKIE}=${opts.sid}; Path=${opts.base || '/'}; HttpOnly; SameSite=Lax; Max-Age=${opts.maxAgeSec}${opts.https ? '; Secure' : ''}`;
}

/** UI state only; unlike nf_session this is not an authorization credential. */
export function uiCookieHeader(base: string, https: boolean, maxAgeSec: number): string {
  return `nf_auth=${maxAgeSec > 0 ? '1' : ''}; Path=${base || '/'}; SameSite=Lax; Max-Age=${maxAgeSec}${https ? '; Secure' : ''}`;
}

function clearCookieHeader(base: string, https: boolean): string {
  return `${SESSION_COOKIE}=; Path=${base || '/'}; HttpOnly; SameSite=Lax; Max-Age=0${https ? '; Secure' : ''}`;
}

function cookieOf(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const ENV_TRUSTED_PROXIES = 'NOTEFLOW_TRUSTED_PROXIES';

function trustedProxies(): Set<string> {
  return new Set((process.env[ENV_TRUSTED_PROXIES] || '').split(',').map((s) => s.trim()).filter(Boolean));
}

function ipv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((s) => !/^\d{1,3}$/.test(s) || Number(s) > 255)) return null;
  return parts.map(Number);
}

function ipv6(ip: string): number[] | null {
  const [head, tail = ''] = ip.toLowerCase().split('::');
  if (ip.split('::').length > 2 || !/^[0-9a-f:.]*$/.test(ip)) return null;
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const embedded = right.at(-1)?.includes('.') ? right.pop() : left.at(-1)?.includes('.') ? left.pop() : undefined;
  const bytes: number[] = [];
  if (embedded) {
    const v4 = ipv4(embedded);
    if (!v4) return null;
    bytes.push(...v4);
  }
  const words = [...left, ...right];
  if (words.some((s) => !/^[0-9a-f]{1,4}$/.test(s))) return null;
  const missing = 8 - words.length - bytes.length / 2;
  if (missing < 0 || (!ip.includes('::') && missing !== 0)) return null;
  const full = [...left.map((s) => parseInt(s, 16)), ...Array(missing).fill(0), ...right.map((s) => parseInt(s, 16))];
  return [...full.flatMap((n) => [n >> 8, n & 255]), ...bytes];
}

function inCidr(peer: string, cidr: string): boolean {
  const [network, prefixText, ...rest] = cidr.split('/');
  if (rest.length || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) return false;
  const mapped = peer.startsWith('::ffff:') ? peer.slice(7) : peer;
  const from = ipv4(mapped) || ipv6(mapped);
  const to = ipv4(network) || ipv6(network);
  if (!from || !to || from.length !== to.length) return false;
  const prefix = prefixText === undefined ? from.length * 8 : Number(prefixText);
  if (prefix > from.length * 8) return false;
  return from.every((byte, i) => {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    const mask = bits === 0 ? 0 : 0xff << (8 - bits);
    return (byte & mask) === (to[i] & mask);
  });
}

function fromTrustedProxy(req: IncomingMessage): boolean {
  const peer = req.socket.remoteAddress || '';
  return LOOPBACK.has(peer) || [...trustedProxies()].some((proxy) => inCidr(peer, proxy));
}

export function isHttps(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (!fromTrustedProxy(req)) return false;
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

/** One trusted edge supplies the client as the first XFF hop. Direct clients
 *  cannot choose a rate-limit bucket by appending arbitrary hops. */
export function clientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress || 'unknown';
  if (!fromTrustedProxy(req)) return peer;
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd !== 'string') return peer;
  const hops = fwd.split(',').map((h) => h.trim()).filter(Boolean);
  return hops.every((h) => inCidr(h, h)) ? hops[0] || peer : peer;
}

/** Keep post-login redirects on this site, under its base path. */
export function safeNext(next: unknown, base: string): string {
  if (typeof next !== 'string' || !next) return base + '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\') || next.includes('\n') || next.includes('\r')) return base + '/';
  if (base && next !== base && !next.startsWith(base + '/')) return base + '/';
  if (next === base) return base + '/';
  return next;
}

/** Invalid auth config disables login and the private tree (fail closed). */
export function authOf(cfg: AppConfig): { auth: ResolvedAuth | null; error: string | null } {
  try {
    return { auth: resolveAuth(cfg), error: null };
  } catch (err) {
    return { auth: null, error: (err as Error).message };
  }
}

export class AuthGate {
  private sessions = new Map<string, { expires: number; remember: boolean; absoluteExpires: number }>();
  private failures = new Map<string, number[]>();
  private lastTotpStep = -1;
  private totpClaims = new Set<number>();
  private static readonly MAX_SESSIONS = 1024;
  private sweeper: ReturnType<typeof setInterval> | null = setInterval(() => this.prune(Date.now()), 5 * 60_000);

  constructor() {
    this.sweeper?.unref();
  }

  dispose(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** Matches stale cookies too, so their UI companion can be cleared. */
  hasSessionCookie(req: IncomingMessage): boolean {
    return cookieOf(req, SESSION_COOKIE) !== null;
  }

  authenticated(req: IncomingMessage, auth: ResolvedAuth, now = Date.now()): boolean {
    return this.sessionOf(req, auth, now) !== null;
  }

  /** Renew the cookie only until the session's absolute expiry. */
  sessionOf(req: IncomingMessage, auth: ResolvedAuth, now = Date.now()): { sid: string; maxAgeSec: number } | null {
    const sid = cookieOf(req, SESSION_COOKIE);
    if (!sid) return null;
    const session = this.sessions.get(sid);
    if (session === undefined) return null;
    if (session.expires <= now) {
      this.sessions.delete(sid);
      return null;
    }
    const maxAgeSec = Math.max(1, Math.floor(((session.absoluteExpires ?? now + sessionMaxAge(auth, session.remember) * 1000) - now) / 1000));
    this.sessions.delete(sid);
    this.sessions.set(sid, { ...session, expires: now + maxAgeSec * 1000 });
    return { sid, maxAgeSec };
  }

  private prune(now: number): void {
    for (const [sid, session] of this.sessions) {
      if (session.expires <= now) this.sessions.delete(sid);
    }
  }

  private attempts(ip: string, auth: ResolvedAuth, now: number): number[] {
    const win = auth.windowMinutes * 60_000;
    if (this.failures.size >= 1024 && !this.failures.has(ip)) {
      for (const [k, w] of this.failures) {
        if (!w.some((t) => now - t < win)) this.failures.delete(k);
      }
      while (this.failures.size >= 1024) this.failures.delete(this.failures.keys().next().value!);
    }
    const cur = (this.failures.get(ip) ?? []).filter((t) => now - t < win);
    this.failures.set(ip, cur);
    return cur;
  }

  blocked(ip: string, auth: ResolvedAuth, now = Date.now()): boolean {
    return this.attempts(ip, auth, now).length >= auth.maxAttempts;
  }

  recordFailure(ip: string, auth: ResolvedAuth, now = Date.now()): void {
    this.attempts(ip, auth, now).push(now);
  }

  recordSuccess(ip: string): void {
    this.failures.delete(ip);
  }

  newSession(auth: ResolvedAuth, remember = false, now = Date.now()): string {
    const sid = crypto.randomBytes(32).toString('base64url');
    const maxAgeSec = sessionMaxAge(auth, remember);
    this.prune(now);
    while (this.sessions.size >= AuthGate.MAX_SESSIONS) {
      this.sessions.delete(this.sessions.keys().next().value!);
    }
    this.sessions.set(sid, { expires: now + maxAgeSec * 1000, remember, absoluteExpires: now + maxAgeSec * 1000 });
    return sid;
  }

  endSession(req: IncomingMessage): string | null {
    const sid = cookieOf(req, SESSION_COOKIE);
    if (sid) this.sessions.delete(sid);
    return sid;
  }

  /** Accept a TOTP step unless it was already used (single-use codes). */
  claimTotpStep(step: number): boolean {
    if (step <= this.lastTotpStep || this.totpClaims.has(step)) return false;
    this.totpClaims.add(step);
    return true;
  }

  finishTotpStep(step: number, success: boolean): void {
    this.totpClaims.delete(step);
    if (success) this.lastTotpStep = Math.max(this.lastTotpStep, step);
  }
}

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6"/></svg>';
const LOGIN_ASSETS = new Set(['login.css', 'login.js', 'mark.png']);

export function loginAsset(cfg: AppConfig, name: string): { path: string; type: string } | null {
  if (!LOGIN_ASSETS.has(name)) return null;
  return {
    path: repoPath(path.join(cfg.themeDir, name === 'mark.png' ? 'img/mark.png' : name)),
    type: mimeType(name),
  };
}

function authShell(cfg: AppConfig, opts: { title: string; base: string; body: string; script?: boolean }): string {
  const base = esc(opts.base);
  return `<!doctype html>
<html lang="${esc(cfg.lang || 'en')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="${base}/__auth/mark.png">
<link rel="stylesheet" href="${base}/__auth/login.css">
<title>${esc(opts.title)} · ${esc(cfg.siteName)}</title>
</head>
<body>
<main class="card" aria-label="${esc(opts.title)}">
<div class="brand">
<span class="brand-mark"><img src="${base}/__auth/mark.png" alt="" decoding="async"></span>
<h1 class="brand-name">${esc(cfg.siteName)}</h1>
</div>
${opts.body}
</main>${opts.script ? `\n<script src="${base}/__auth/login.js" defer></script>` : ''}
</body>
</html>
`;
}

function backHome(base: string, label: string): string {
  return `<div class="card-foot"><a class="footer-link" href="${esc(base)}/">${BACK}${esc(label)}</a></div>`;
}
export function loginPage(cfg: AppConfig, opts: { base: string; next: string; hasTotp: boolean; rememberDays?: number; message?: string | null }): string {
  const t = strings(cfg.lang || 'en');
  const totp = opts.hasTotp
    ? `<div class="field"><label for="auth-totp">${esc(t.loginTotp)}</label>\n<input id="auth-totp" name="totp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="8" placeholder="000000" required></div>`
    : '';
  const body = `<form id="auth-form" method="post" action="${esc(opts.base)}/login" data-home="${esc(opts.base)}/" data-error="${esc(t.loginError)}">
<input type="hidden" id="auth-next" name="next" value="${esc(opts.next)}">
<div class="field"><label for="auth-password">${esc(t.loginPassword)}</label>
<div class="password-wrap"><input id="auth-password" name="password" type="password" autocomplete="current-password" placeholder="••••••••" autofocus required><button class="password-visibility" id="password-visibility" type="button" aria-label="${esc(t.showPassword)}" aria-controls="auth-password" aria-pressed="false" title="${esc(t.showPassword)}" data-show="${esc(t.showPassword)}" data-hide="${esc(t.hidePassword)}"><svg id="password-hidden" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg><svg id="password-shown" viewBox="0 0 24 24" aria-hidden="true" hidden><path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10.8 10.8 0 0 1 12 5c6.5 0 10 7 10 7a17.5 17.5 0 0 1-3.1 4.2M6.6 6.6C3.5 8.5 2 12 2 12s3.5 7 10 7a10.8 10.8 0 0 0 5.4-1.6"/></svg></button></div></div>
${totp}
<label class="remember-label"><input type="checkbox" id="auth-remember" name="remember"><span>${esc(t.rememberMe.replace('{days}', String(opts.rememberDays ?? 30)))}</span></label>
<button id="auth-btn" type="submit">${esc(t.loginSubmit)}</button>
</form>
<p class="err" id="auth-err" role="alert">${esc(opts.message || '')}</p>
${backHome(opts.base, t.backHome)}`;
  return authShell(cfg, { title: t.loginTitle, base: opts.base, body, script: true });
}

export function loginRequiredPage(cfg: AppConfig, opts: { base: string; next: string }): string {
  const t = strings(cfg.lang || 'en');
  const loginHref = `${esc(opts.base)}${LOGIN_PATH}?next=${encodeURIComponent(opts.next)}`;
  const body = `<h2 class="required-title">${esc(t.loginRequiredTitle)}</h2>
<a class="btn-primary required-action" href="${loginHref}">${esc(t.loginRequiredAction)}</a>
${backHome(opts.base, t.backHome)}`;
  return authShell(cfg, { title: t.loginRequiredTitle, base: opts.base, body });
}

/** Parse a login body: JSON (the login page's fetch) or urlencoded (a
 *  script-free client posting directly). Anything else is an empty body. */
function parseBody(raw: string, contentType: string): { password?: unknown; totp?: unknown; next?: unknown; remember?: unknown } {
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(raw || '{}') as { password?: unknown; totp?: unknown; next?: unknown };
    } catch {
      return {};
    }
  }
  const out: { password?: unknown; totp?: unknown; next?: unknown; remember?: unknown } = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    if (k === 'password' || k === 'totp' || k === 'next' || k === 'remember') out[k] = v;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (v: string | null): void => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_AUTH_BODY) {
        finish(null);
        req.socket.destroy();
      } else chunks.push(c);
    });
    req.on('error', () => finish(null));
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
  });
}

function authSuccess(req: IncomingMessage, res: ServerResponse, next: string, cookies: string[]): void {
  if (req.headers.accept?.includes('application/json')) {
    sendJson(res, 200, { ok: true, next }, { 'Set-Cookie': cookies });
    return;
  }
  res.writeHead(303, { Location: next, 'Cache-Control': 'no-store', 'Set-Cookie': cookies });
  res.end();
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]>): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = fromTrustedProxy(req) ? req.headers['x-forwarded-host'] || req.headers.host : req.headers.host;
  try {
    return new URL(origin).host === String(host);
  } catch {
    return false;
  }
}

export async function handleAuth(
  req: IncomingMessage,
  res: ServerResponse,
  o: {
    cfg: AppConfig;
    base: string;
    rawPath: string;
    auth: ResolvedAuth | null;
    authError: string | null;
    gate: AuthGate;
    method: string;
  },
): Promise<boolean> {
  const { cfg, base, rawPath, auth, authError, gate, method } = o;
  if (rawPath !== LOGIN_PATH && rawPath !== LOGOUT_PATH) return false;
  const https = isHttps(req);
  const t = strings(cfg.lang || 'en');
  const url = new URL(req.url || '/', 'http://localhost');
  const security = (): Record<string, string> => securityHeaders(buildCsp({ script: [], style: [] }, cfg, false));
  const loginForm = (status: number, next: string, message: string): void => {
    const page = loginPage(cfg, { base, next, hasTotp: !!auth?.totpSecret, rememberDays: auth?.rememberDays, message });
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...security() });
    res.end(page);
  };
  const failure = (status: number, next: string, message: string, headers: Record<string, string> = {}): void => {
    if (req.headers.accept?.includes('application/json')) sendJson(res, status, { ok: false, error: message }, { ...security(), ...headers });
    else loginForm(status, next, message);
  };

  if (!auth) {
    // The gate is not configured (or its config is malformed): never serve the
    // private tree, and explain on the endpoint rather than pretending it exists.
    const msg = authError ? authError : t.loginNotConfigured;
    if (method === 'GET' || method === 'HEAD') {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...security() });
      res.end(req.method === 'HEAD' ? undefined : `503 ${msg}\n`);
    } else {
      failure(503, base + '/', msg);
    }
    return true;
  }

  if (rawPath === LOGOUT_PATH) {
    if (method !== 'POST') {
      req.resume();
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { ...security(), Allow: 'POST' });
      return true;
    }
    if (!sameOrigin(req)) {
      req.resume();
      sendJson(res, 403, { ok: false, error: 'cross-origin request refused' }, security());
      return true;
    }
    const sid = gate.endSession(req);
    req.resume();
    if (sid && process.env.NOTEFLOW_AUTH_LOG !== 'off') console.log(`[auth] logout: sid=${sid.slice(0, 8)}…`);
    authSuccess(req, res, base + '/', [clearCookieHeader(base, https), uiCookieHeader(base, https, 0)]);
    return true;
  }

  if (method === 'GET' || method === 'HEAD') {
    const next = safeNext(url.searchParams.get('next'), base);
    const page = loginPage(cfg, { base, next, hasTotp: !!auth.totpSecret, rememberDays: auth.rememberDays });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      ...security(),
    });
    res.end(req.method === 'HEAD' ? undefined : page);
    return true;
  }

  if (method !== 'POST') {
    req.resume();
    sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, { ...security(), Allow: 'GET, HEAD, POST' });
    return true;
  }

  if (!sameOrigin(req)) {
    req.resume();
    sendJson(res, 403, { ok: false, error: 'cross-origin request refused' }, security());
    return true;
  }

  const ip = clientIp(req);
  if (gate.blocked(ip, auth)) {
    req.resume();
    failure(429, safeNext(url.searchParams.get('next'), base), t.loginRateLimited, { 'Retry-After': String(Math.ceil(auth.windowMinutes * 60)) });
    return true;
  }

  const raw = await readBody(req);
  if (raw === null) {
    sendJson(res, 413, { ok: false, error: 'Payload Too Large' }, { ...security(), Connection: 'close' });
    req.socket.destroy();
    return true;
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const body = parseBody(raw, contentType);
  const password = typeof body.password === 'string' ? body.password : '';
  const totp = typeof body.totp === 'string' || typeof body.totp === 'number' ? String(body.totp) : '';
  const next = safeNext(body.next, base);
  const remember = body.remember === true || body.remember === 'true' || body.remember === 'on';

  const totpStep = auth.totpSecret ? verifyTotp(auth.totpSecret, totp) : null;
  if (auth.totpSecret && (totpStep === null || !gate.claimTotpStep(totpStep))) {
    gate.recordFailure(ip, auth);
    if (process.env.NOTEFLOW_AUTH_LOG !== 'off') console.log(`[auth] login failed: ip=${ip}`);
    failure(401, safeNext(body.next, base), t.loginError);
    return true;
  }
  const passwordOk = password.length > 0 && (await verifyPassword(password, auth.passwordHash));
  if (totpStep !== null) gate.finishTotpStep(totpStep, passwordOk);
  if (!passwordOk) {
    gate.recordFailure(ip, auth);
    if (process.env.NOTEFLOW_AUTH_LOG !== 'off') {
      console.log(`[auth] login failed: ip=${ip}`);
    }
    // One message for both factors: which one was wrong is not disclosed.
    failure(401, next, t.loginError);
    return true;
  }
  gate.recordSuccess(ip);
  const sid = gate.newSession(auth, remember);
  if (process.env.NOTEFLOW_AUTH_LOG !== 'off') {
    console.log(`[auth] login success: ip=${ip}, sid=${sid.slice(0, 8)}…, remember=${remember}`);
  }
  const maxAge = sessionMaxAge(auth, remember);
  authSuccess(req, res, next, [cookieHeader({ sid, base, maxAgeSec: maxAge, https }), uiCookieHeader(base, https, maxAge)]);
  return true;
}
