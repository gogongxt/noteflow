// Server-side login and sessions for the private tree.
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildCsp } from '../core/csp.ts';
import { securityHeaders } from '../core/headers.ts';
import { resolveAuth, verifyPassword, verifyTotp, type ResolvedAuth } from '../core/auth.ts';
import { strings } from '../site/strings.ts';
import type { AppConfig } from '../core/config.ts';
import { esc } from '../core/util.ts';

export const AUTH_PREFIX = '/__auth';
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

const hashOf = (value: string): string => 'sha256-' + crypto.createHash('sha256').update(value, 'utf8').digest('base64');
const ARROW = '<svg class="btn-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6"/></svg>';

function authShell(cfg: AppConfig, opts: { title: string; style: string; body: string; script?: string }): string {
  return `<!doctype html>
<html lang="${esc(cfg.lang || 'en')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(opts.title)} · ${esc(cfg.siteName)}</title>
<style>${opts.style}</style>
</head>
<body>
<main class="card">
<div class="brand">
<span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg></span>
<span class="brand-name">${esc(cfg.siteName)}</span>
</div>
${opts.body}
</main>${opts.script ? `\n<script>${opts.script}</script>` : ''}
</body>
</html>
`;
}

function authButton(label: string): string {
  return `<span>${esc(label)}</span>${ARROW}`;
}

function backHome(base: string, label: string): string {
  return `<div class="card-foot"><a class="footer-link" href="${esc(base)}/">${BACK}${esc(label)}</a></div>`;
}


/** The login page's own script and style: static apart from the base path,
 *  hashed for the page's CSP like any other inline code. */
function loginAssets(base: string): { style: string; script: string } {
  const style = [
    ':root{color-scheme:light;--accent:#2563eb;--accent-hover:#1d4ed8;--accent-soft:#eff6ff;--bg:#f4f6fb;--card:#fff;--fg:#172033;--muted:#667085;--border:#e3e8f0;--input:#fbfcfe;--input-border:#d5dce8;--shadow:0 1px 2px rgb(16 24 40 / .04),0 18px 50px -24px rgb(16 24 40 / .24);--error:#b42318}',
    '@media (prefers-color-scheme:dark){:root{color-scheme:dark;--accent:#60a5fa;--accent-hover:#93c5fd;--accent-soft:#172554;--bg:#0c111c;--card:#151c29;--fg:#edf2fa;--muted:#98a4b6;--border:#283447;--input:#111827;--input-border:#36445a;--shadow:0 1px 2px rgb(0 0 0 / .2),0 22px 55px -24px rgb(0 0 0 / .7);--error:#fda29b}}',
    '*{box-sizing:border-box;margin:0;padding:0}',
    'html{min-height:100%;background:var(--bg)}',
    'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:2rem 1rem;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:radial-gradient(ellipse 70% 55% at 50% 0%,var(--accent-soft),transparent 80%),var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}',
    '.card{position:relative;width:min(26rem,100%);padding:2.5rem 2.5rem 1.25rem;background:var(--card);border:1px solid var(--border);border-radius:20px;box-shadow:var(--shadow)}',
    '.brand{display:flex;align-items:center;gap:.7rem;margin-bottom:2.25rem;font-size:.9375rem;font-weight:650;letter-spacing:-.01em}',
    '.brand-mark{display:grid;place-items:center;width:2.25rem;height:2.25rem;flex:none;border-radius:10px;color:var(--accent);background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 14%,transparent)}',
    '.brand-mark svg{width:1.15rem;height:1.15rem;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
    '.brand-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    'h1{font-size:1.625rem;line-height:1.25;font-weight:700;letter-spacing:-.035em}',
    '.subtitle{margin-top:.6rem;font-size:.9rem;line-height:1.65;color:var(--muted)}',
    'form{margin-top:1.75rem}',
    '.field{margin-bottom:1.1rem}',
    '.field label{display:block;margin-bottom:.45rem;font-size:.8125rem;font-weight:600;color:var(--fg)}',
    '.field input{display:block;width:100%;height:2.875rem;padding:0 .875rem;font:inherit;font-size:.9375rem;color:var(--fg);background:var(--input);border:1px solid var(--input-border);border-radius:9px;outline:none;transition:border-color .15s,box-shadow .15s,background-color .15s}',
    '.field input:hover{border-color:color-mix(in srgb,var(--accent) 35%,var(--input-border))}',
    '.field input:focus{background:var(--card);border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 13%,transparent)}',
    '.field input::placeholder{color:var(--muted);opacity:.65}',
    '.remember-label{display:inline-flex;align-items:center;gap:.55rem;margin:.15rem 0 1.35rem;font-size:.8125rem;color:var(--muted);cursor:pointer;user-select:none}',
    '.remember-label input{width:1rem;height:1rem;margin:0;accent-color:var(--accent);cursor:pointer}',
    'button[type="submit"],.btn-primary{display:flex;align-items:center;justify-content:center;gap:.5rem;width:100%;min-height:2.875rem;padding:.7rem 1rem;font:inherit;font-size:.9rem;font-weight:650;color:#fff;background:var(--accent);border:1px solid var(--accent);border-radius:9px;box-shadow:0 1px 2px rgb(16 24 40 / .08);cursor:pointer;text-align:center;text-decoration:none;transition:background-color .15s,border-color .15s,box-shadow .15s,transform .15s}',
    'button[type="submit"]:hover,.btn-primary:hover{background:var(--accent-hover);border-color:var(--accent-hover);box-shadow:0 4px 12px -4px color-mix(in srgb,var(--accent) 55%,transparent)}',
    'button[type="submit"]:active,.btn-primary:active{transform:translateY(1px)}',
    'button[type="submit"]:disabled{opacity:.65;cursor:wait;transform:none}',
    'button[type="submit"]:focus-visible,.btn-primary:focus-visible,.footer-link:focus-visible{outline:3px solid color-mix(in srgb,var(--accent) 25%,transparent);outline-offset:2px}',
    'button .btn-arrow,.btn-primary .btn-arrow{width:1rem;height:1rem;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;transition:transform .15s}',
    'button:hover .btn-arrow,.btn-primary:hover .btn-arrow{transform:translateX(2px)}',
    '.err{min-height:1.25rem;margin-top:.8rem;font-size:.8125rem;line-height:1.5;color:var(--error)}',
    '.card-foot{display:flex;align-items:center;justify-content:center;gap:.4rem;margin-top:1rem;padding-top:1rem;border-top:1px solid var(--border)}',
    '.footer-link{display:inline-flex;align-items:center;gap:.4rem;padding:.25rem .4rem;font-size:.8125rem;color:var(--muted);text-decoration:none;border-radius:5px;transition:color .15s}',
    '.footer-link:hover{color:var(--fg)}',
    '.footer-link svg{width:.9rem;height:.9rem;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
    '.required-head{text-align:center}',
    '.required-icon{display:grid;place-items:center;width:3.25rem;height:3.25rem;margin:0 auto 1.25rem;border-radius:14px;color:var(--accent);background:var(--accent-soft);border:1px solid color-mix(in srgb,var(--accent) 16%,transparent)}',
    '.required-icon svg{width:1.65rem;height:1.65rem;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}',
    '.required-head .subtitle{margin-bottom:1.75rem}',
    '@media(max-width:480px){body{padding:1rem}.card{padding:1.75rem 1.4rem 1.15rem;border-radius:16px}.brand{margin-bottom:1.75rem}h1{font-size:1.45rem}}',
    '@keyframes card-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}',
    '.card{animation:card-in .22s ease-out}',
    '@media(prefers-reduced-motion:reduce){.card{animation:none}*{transition:none!important}}',
  ].join('');
  const script = [
    '(function(){',
    'var base=' + JSON.stringify(base) + ';',
    'var f=document.getElementById("auth-form");',
    'var err=document.getElementById("auth-err");',
    'var btn=document.getElementById("auth-btn");',
    'f.addEventListener("submit",function(e){',
    'e.preventDefault();btn.disabled=true;err.textContent="";',
    'var totpEl=document.getElementById("auth-totp");',
    'var rememberEl=document.getElementById("auth-remember");',
    'var body={password:document.getElementById("auth-password").value,totp:totpEl?totpEl.value:"",next:document.getElementById("auth-next").value,remember:rememberEl?rememberEl.checked:false};',
    'fetch(base+"/__auth/login",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json",accept:"application/json"},body:JSON.stringify(body)})',
    '.then(function(r){return r.json().then(function(j){return {status:r.status,body:j};});})',
    '.then(function(res){if(res.body&&res.body.ok){location.assign(res.body.next||base+"/");return;}btn.disabled=false;err.textContent=(res.body&&res.body.error)||f.dataset.error||"Sign-in failed";})',
    '.catch(function(){btn.disabled=false;err.textContent=f.dataset.error||"Sign-in failed";});',
    '});',
    '})();',
  ].join('');
  return { style, script };
}

/** Inline code is hashed into each page's ordinary CSP. */
export function loginPage(cfg: AppConfig, opts: { base: string; next: string; hasTotp: boolean; rememberDays?: number; message?: string | null }): { html: string; scriptHashes: string[]; styleHashes: string[] } {
  const t = strings(cfg.lang || 'en');
  const assets = loginAssets(opts.base);
  const totp = opts.hasTotp
    ? `<div class="field"><label for="auth-totp">${esc(t.loginTotp)}</label>\n<input id="auth-totp" name="totp" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="8" placeholder="000000" required></div>`
    : '';
  const body = `<h1>${esc(t.loginTitle)}</h1>
<p class="subtitle">${esc(t.loginRequiredBody)}</p>
<form id="auth-form" method="post" action="${esc(opts.base)}/__auth/login" data-error="${esc(t.loginError)}">
<input type="hidden" id="auth-next" name="next" value="${esc(opts.next)}">
<div class="field"><label for="auth-password">${esc(t.loginPassword)}</label>
<input id="auth-password" name="password" type="password" autocomplete="current-password" placeholder="••••••••" autofocus required></div>
${totp}
<label class="remember-label"><input type="checkbox" id="auth-remember" name="remember"><span>${esc(t.rememberMe.replace('{days}', String(opts.rememberDays ?? 30)))}</span></label>
<button id="auth-btn" type="submit">${authButton(t.loginSubmit)}</button>
</form>
<p class="err" id="auth-err" role="alert">${esc(opts.message || '')}</p>
${backHome(opts.base, t.backHome)}`;
  return {
    html: authShell(cfg, { title: t.loginTitle, style: assets.style, body, script: assets.script }),
    scriptHashes: [hashOf(assets.script)],
    styleHashes: [hashOf(assets.style)],
  };
}

export function loginRequiredPage(cfg: AppConfig, opts: { base: string; next: string }): { html: string; styleHashes: string[] } {
  const t = strings(cfg.lang || 'en');
  const { style } = loginAssets(opts.base);
  const loginHref = `${esc(opts.base)}${AUTH_PREFIX}/login?next=${encodeURIComponent(opts.next)}`;
  const body = `<div class="required-head">
<div class="required-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5M12 14v2"/></svg></div>
<h1>${esc(t.loginRequiredTitle)}</h1>
<p class="subtitle">${esc(t.loginRequiredBody)}</p>
</div>
<a class="btn-primary" href="${loginHref}">${authButton(t.loginRequiredAction)}</a>
${backHome(opts.base, t.backHome)}`;
  return { html: authShell(cfg, { title: t.loginRequiredTitle, style, body }), styleHashes: [hashOf(style)] };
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

/** Answer `/__auth/*` when the path matches. Returns handled=false for any
 *  other path so the caller proceeds to static serving. */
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
  if (rawPath !== AUTH_PREFIX + '/login' && rawPath !== AUTH_PREFIX + '/logout') return false;
  const https = isHttps(req);
  const t = strings(cfg.lang || 'en');
  const url = new URL(req.url || '/', 'http://localhost');
  // Native forms and fetch both submit to these same-origin endpoints.
  const security = (hashes: { script: string[]; style: string[] } = { script: [], style: [] }): Record<string, string> => {
    return securityHeaders(buildCsp(hashes, cfg, false));
  };
  const loginForm = (status: number, next: string, message: string): void => {
    const page = loginPage(cfg, { base, next, hasTotp: !!auth?.totpSecret, rememberDays: auth?.rememberDays, message });
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...security({ script: page.scriptHashes, style: page.styleHashes }) });
    res.end(page.html);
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

  if (rawPath === AUTH_PREFIX + '/logout') {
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
      ...security({ script: page.scriptHashes, style: page.styleHashes }),
    });
    res.end(req.method === 'HEAD' ? undefined : page.html);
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
