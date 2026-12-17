// Admin login: the crypto primitives (scrypt hashes, RFC 6238 TOTP), the
// config shape, and the gate over a real socket — anonymous 401 + login
// prompt on private paths, login page CSP, cookie flags, rate limits, replay,
// logout and session expiry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  authShapeProblems,
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hashPassword,
  otpauthUri,
  parseScryptHash,
  resolveAuth,
  totpAt,
  verifyPassword,
  verifyTotp,
  ENV_PASSWORD_HASH,
  ENV_TOTP_SECRET,
  type ResolvedAuth,
} from '../src/core/auth.ts';
import { AuthGate, clientIp, ENV_TRUSTED_PROXIES, isHttps, loginPage, safeNext, SESSION_COOKIE } from '../src/serve/auth.ts';
import { launchBrowser, NO_CHROMIUM, openTab, violations } from './browser.ts';
import { createStaticServer, type StaticSite } from '../src/serve/static.ts';
import { loadConfig, type AppConfig } from '../src/core/config.ts';
import { tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const FAST = { N: 1024, r: 8, p: 1 }; // scrypt at test speed; parseScryptHash admits N >= 1024
const HASHES = { script: [], style: [] };
const PRIVATE_HASHES = {
  script: ['sha256-' + crypto.createHash('sha256').update('private-script').digest('base64')],
  style: ['sha256-' + crypto.createHash('sha256').update('private-style').digest('base64')],
};


test('scrypt hash: colon format round-trips without shell interpolation and bounds untrusted parameters', async () => {
  const encoded = hashPassword('correct horse battery', FAST);
  assert.match(encoded, /^scrypt:1024:8:1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  assert.equal(encoded.includes('$'), false, 'safe to paste into shell and Compose without delimiter escaping');
  assert.equal(await verifyPassword('correct horse battery', encoded), true);
  assert.equal(await verifyPassword('wrong horse battery', encoded), false);
  assert.equal(await verifyPassword('', encoded), false);

  for (const bad of ['', 'plain', 'scrypt:1024:8:1:short:short', 'bcrypt:1024:8:1:a:b', encoded.replace(':1024:', ':1000:')]) {
    assert.equal(parseScryptHash(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseScryptHash(encoded.replace(':1024:', ':999999999:')), null, 'a memory bomb N is refused before scrypt runs');
  assert.equal(await verifyPassword('x', 'scrypt:999999999:8:1:AAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA=='), false);
  assert.equal(parseScryptHash(encoded.replaceAll(':', '$')), null, 'the legacy dollar-delimited format is rejected');
});

test('base32 and TOTP: RFC 6238 SHA-1 vectors and the ±1 step window', () => {
  // RFC 6238 Appendix B: secret "12345678901234567890".
  const secret = Buffer.from('12345678901234567890');
  assert.equal(base32Encode(secret), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode('gezd gnbv-gy3t qojq=gezd gnbvgy3tqojq'), null, 'stray characters are refused');
  assert.deepEqual(base32Decode(base32Encode(secret)), secret);

  // 8-digit vectors (SHA-1), checked at the 6-digit end the site uses.
  const cases: [number, string, string][] = [
    [59, '94287082', '287082'],
    [1111111109, '07081804', '081804'],
    [1111111111, '14050471', '050471'],
    [1234567890, '89005924', '005924'],
    [2000000000, '69279037', '279037'],
  ];
  for (const [secs, eight, six] of cases) {
    const step = Math.floor(secs / 30);
    assert.equal(totpAt(secret, step, 8), eight, `T=${secs}`);
    assert.equal(totpAt(secret, step), six, `T=${secs} 6-digit`);
  }

  const secretB32 = base32Encode(secret);
  const nowMs = 1234567890 * 1000;
  const step = Math.floor(nowMs / 30000);
  assert.equal(verifyTotp(secretB32, totpAt(secret, step), { nowMs }), step);
  assert.equal(verifyTotp(secretB32, totpAt(secret, step - 1), { nowMs }), step - 1, 'the previous step is accepted');
  assert.equal(verifyTotp(secretB32, totpAt(secret, step + 1), { nowMs }), step + 1, 'and the next');
  assert.equal(verifyTotp(secretB32, totpAt(secret, step - 2), { nowMs }), null, 'outside ±1 is refused');
  for (const bad of ['', '12345', '1234567', 'abcdef', '123 45']) {
    assert.equal(verifyTotp(secretB32, bad, { nowMs }), null, JSON.stringify(bad));
  }
  const minted = generateTotpSecret();
  assert.ok(/^[A-Z2-7]{32}$/.test(minted), minted);
  assert.equal(base32Decode(minted)!.length, 20);
  assert.match(otpauthUri({ secret: minted, issuer: 'My Notes', account: 'admin' }), /^otpauth:\/\/totp\/My%20Notes:admin\?secret=[A-Z2-7]+&issuer=My\+Notes/);
});

test('auth config shape and resolution with environment overrides', () => {
  const hash = hashPassword('password123', FAST);
  assert.deepEqual(authShapeProblems(undefined), []);
  assert.deepEqual(authShapeProblems({ passwordHash: hash }), []);
  assert.deepEqual(authShapeProblems({ passwordHash: hash, totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', sessionHours: 2, maxAttempts: 3, windowMinutes: 5 }), []);
  assert.ok(authShapeProblems('nope').length === 1);
  assert.deepEqual(authShapeProblems({}), [], 'the hash may come from the environment; resolveAuth enforces presence');
  assert.deepEqual(authShapeProblems({ sessionHours: 8 }), [], 'settings-only block with the hash in the env');
  assert.ok(authShapeProblems({ passwordHash: 'not-a-hash' }).some((p) => /passwordHash/.test(p)));
  assert.ok(authShapeProblems({ passwordHash: hash, totpSecret: 'not-base32!' }).some((p) => /totpSecret/.test(p)));
  assert.ok(authShapeProblems({ passwordHash: hash, sessionHours: 0 }).some((p) => /sessionHours/.test(p)));
  assert.ok(authShapeProblems({ passwordHash: hash, maxAttempts: 0 }).some((p) => /maxAttempts/.test(p)));
  assert.ok(authShapeProblems({ passwordHash: hash, windowMinutes: -1 }).some((p) => /windowMinutes/.test(p)));
  assert.ok(authShapeProblems({ passwordHash: hash, rememberDays: 0 }).some((p) => /rememberDays/.test(p)));

  const saved = { h: process.env[ENV_PASSWORD_HASH], t: process.env[ENV_TOTP_SECRET] };
  try {
    delete process.env[ENV_PASSWORD_HASH];
    delete process.env[ENV_TOTP_SECRET];
    assert.equal(resolveAuth({ siteName: 'x' }), null);
    assert.throws(() => resolveAuth({ siteName: 'x', auth: { passwordHash: undefined } as never }), /passwordHash is missing/);
    const r = resolveAuth({ siteName: 'My Notes', auth: { passwordHash: hash, totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' } });
    assert.equal(r?.passwordHash, hash);
    assert.equal(r?.totpSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(r?.sessionHours, 12);
    assert.equal(r?.maxAttempts, 5);
    assert.equal(r?.windowMinutes, 15);

    const envHash = hashPassword('otherpassword', FAST);
    process.env[ENV_PASSWORD_HASH] = envHash;
    process.env[ENV_TOTP_SECRET] = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const env = resolveAuth({ siteName: 'x', auth: { passwordHash: hash } });
    assert.equal(env?.passwordHash, envHash, 'the env hash wins over the config block');
    assert.equal(env?.totpSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(resolveAuth({ siteName: 'x' })?.passwordHash, envHash, 'the env alone configures login');
    process.env[ENV_PASSWORD_HASH] = 'garbage';
    assert.throws(() => resolveAuth({}), /NOTEFLOW_AUTH_PASSWORD_HASH/);
  } finally {
    if (saved.h === undefined) delete process.env[ENV_PASSWORD_HASH];
    else process.env[ENV_PASSWORD_HASH] = saved.h;
    if (saved.t === undefined) delete process.env[ENV_TOTP_SECRET];
    else process.env[ENV_TOTP_SECRET] = saved.t;
  }
});

test('clientIp: a trusted edge supplies the first XFF hop; direct clients cannot choose their bucket', () => {
  const req = (peer: string, xff?: string): { headers: Record<string, string>; socket: { remoteAddress: string } } => ({
    headers: xff ? { 'x-forwarded-for': xff } : {},
    socket: { remoteAddress: peer },
  });
  assert.equal(clientIp(req('127.0.0.1', '203.0.113.9, 10.0.0.5') as never), '203.0.113.9');
  assert.equal(clientIp(req('::1', '203.0.113.9') as never), '203.0.113.9');
  assert.equal(clientIp(req('::ffff:127.0.0.1', '203.0.113.9') as never), '203.0.113.9');
  assert.equal(clientIp(req('10.0.0.7', '203.0.113.9, 10.0.0.5') as never), '10.0.0.7', 'a direct client cannot spoof the header');
  assert.equal(clientIp(req('127.0.0.1') as never), '127.0.0.1');
  const saved = process.env[ENV_TRUSTED_PROXIES];
  try {
    process.env[ENV_TRUSTED_PROXIES] = '172.17.0.1, 2001:db8::/32';
    assert.equal(clientIp(req('172.17.0.1', '203.0.113.9') as never), '203.0.113.9', 'an explicitly trusted Docker gateway is honored');
    assert.equal(clientIp(req('172.17.0.2', '203.0.113.9') as never), '172.17.0.2', 'a neighboring container is not trusted');
    assert.equal(clientIp(req('2001:db8:1::1', '203.0.113.9') as never), '203.0.113.9', 'IPv6 CIDR works');
    assert.equal(clientIp(req('2001:db9::1', '203.0.113.9') as never), '2001:db9::1');
    assert.equal(isHttps(req('172.17.0.1') as never), false);
    assert.equal(isHttps({ ...req('172.17.0.1'), headers: { 'x-forwarded-proto': 'https' } } as never), true);
    process.env[ENV_TRUSTED_PROXIES] = 'not-an-ip, 10.0.0.0/99';
    assert.equal(clientIp(req('10.0.0.1', '203.0.113.9') as never), '10.0.0.1', 'malformed trust entries fail closed');
  } finally {
    if (saved === undefined) delete process.env[ENV_TRUSTED_PROXIES];
    else process.env[ENV_TRUSTED_PROXIES] = saved;
  }
});

test('safeNext keeps redirects on this site and under the base path', () => {
  assert.equal(safeNext('/posts/abc', ''), '/posts/abc');
  assert.equal(safeNext('/posts/abc?x=1', '/noteflow'), '/noteflow/', 'outside the base path falls back');
  assert.equal(safeNext('/noteflow/posts/abc', '/noteflow'), '/noteflow/posts/abc');
  assert.equal(safeNext('/noteflow', '/noteflow'), '/noteflow/');
  for (const bad of ['//evil.example', 'https://evil.example/', '/\\evil', '/a\nb', '', null, undefined, 42]) {
    assert.equal(safeNext(bad, ''), '/', JSON.stringify(bad));
    assert.equal(safeNext(bad, '/site'), '/site/', JSON.stringify(bad));
  }
});

test('AuthGate: absolute session expiry, rate-limit windows and single-use TOTP steps', () => {
  const gate = new AuthGate();
  const auth: ResolvedAuth = { passwordHash: 'x', totpSecret: null, sessionHours: 1, rememberDays: 30, maxAttempts: 2, windowMinutes: 10 };
  const req = (sid: string | null): { headers: { cookie?: string } } => ({ headers: sid ? { cookie: `${SESSION_COOKIE}=${sid}` } : {} });
  const t0 = 1_000_000;
  const sid = gate.newSession(auth, false, t0);
  assert.equal(gate.authenticated(req(sid) as never, auth, t0 + 30 * 60_000), true);
  // Slid: half an hour later the session is still live at t0 + 90 min, past its original t0 + 60 min.
  assert.equal(gate.authenticated(req(sid) as never, auth, t0 + 89 * 60_000), false, 'ordinary sessions expire at sessionHours even with activity');
  assert.equal(gate.authenticated(req(sid) as never, auth, t0 + 200 * 60_000), false, 'lapsed');

  const remembered = gate.newSession(auth, true, t0);
  assert.deepEqual(gate.sessionOf(req(remembered) as never, auth, t0 + 2 * 3600_000), { sid: remembered, maxAgeSec: 30 * 86400 - 7200 }, 'remember-me renews its remaining lifetime, not sessionHours');
  assert.equal(gate.authenticated(req(remembered) as never, auth, t0 + 29 * 86400_000), true, 'activity slides the full remembered lifetime');
  assert.equal(gate.authenticated(req(remembered) as never, auth, t0 + 31 * 86400_000), false, 'remember-me has an absolute expiry, not an immortal active session');
  const oldest = gate.newSession(auth, false, t0);
  for (let i = 0; i < 1024; i++) gate.newSession(auth, true, t0 + i);
  assert.equal(gate.authenticated(req(oldest) as never, auth, t0 + 2000), false, 'the oldest session is evicted at the cap');
  assert.equal(gate.authenticated(req(oldest) as never, auth, t0 + 2000), false, 'an unknown session stays closed');

  assert.equal(gate.blocked('1.1.1.1', auth, t0), false);
  gate.recordFailure('1.1.1.1', auth, t0);
  assert.equal(gate.blocked('1.1.1.1', auth, t0), false);
  gate.recordFailure('1.1.1.1', auth, t0 + 1000);
  assert.equal(gate.blocked('1.1.1.1', auth, t0 + 2000), true);
  assert.equal(gate.blocked('2.2.2.2', auth, t0 + 2000), false, 'another IP is unaffected');
  assert.equal(gate.blocked('1.1.1.1', auth, t0 + 11 * 60_000), false, 'the window expires');
  gate.recordFailure('1.1.1.1', auth, t0 + 3000);
  gate.recordSuccess('1.1.1.1');
  assert.equal(gate.blocked('1.1.1.1', auth, t0 + 4000), false, 'a successful login clears the failures');

  assert.equal(gate.claimTotpStep(100), true);
  gate.finishTotpStep(100, true);
  assert.equal(gate.claimTotpStep(100), false, 'the same step replays');
  assert.equal(gate.claimTotpStep(99), false, 'an older step is not accepted after a newer one');
  assert.equal(gate.claimTotpStep(101), true);
});

function loginAssets(html: string): { stylesheet: string; script: string } {
  return {
    stylesheet: /<link rel="stylesheet" href="([^"]+)">/.exec(html)?.[1] ?? '',
    script: /<script src="([^"]+)" defer><\/script>/.exec(html)?.[1] ?? '',
  };
}

test('login page: its stylesheet and script are fixed same-origin assets', async () => {
  const cfg: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
  const page = loginPage({ ...cfg, lang: 'zh' }, { base: '', next: '/posts/x', hasTotp: true, rememberDays: 45 });
  assert.deepEqual(loginAssets(page), { stylesheet: '/__auth/login.css', script: '/__auth/login.js' });
  assert.doesNotMatch(page, /<style>|<script>/, 'auth pages have no inline style or script');
  assert.match(page, /<p class="err" id="auth-err" role="alert"><\/p>/, 'a fresh login form has no error message');
  assert.match(page, /id="auth-totp"/);
  assert.match(page, /name="robots" content="noindex, nofollow"/);
  assert.match(page, /value="\/posts\/x"/);
  assert.match(page, /<span class="brand-mark"><img src="\/__auth\/mark.png"/);
  assert.doesNotMatch(page, /data:image\/png;base64/);
  assert.match(page, /class="field"><label for="auth-password"/);
  assert.match(page, /<button class="password-visibility" id="password-visibility" type="button" aria-label="显示密码" aria-controls="auth-password" aria-pressed="false"/);
  assert.match(page, /<svg id="password-shown"[^>]* hidden>/);
  assert.match(page, /class="card-foot"/);
  assert.match(page, /记住我（45天）/);
  const noTotp = loginPage(cfg, { base: '', next: '/', hasTotp: false });
  assert.doesNotMatch(noTotp, /id="auth-totp"/);
  assert.ok(noTotp.includes('Sign in'));
});

test('login page: password visibility is keyboard accessible and sign-in still works', { skip: NO_CHROMIUM }, async () => {
  const f = await startSite();
  const browser = await launchBrowser();
  try {
    const { page, errors } = await openTab(browser);
    await page.goto(f.at + '/login');
    assert.deepEqual(errors, []);
    assert.deepEqual(await violations(page), []);
    const password = page.locator('#auth-password');
    const toggle = page.locator('#password-visibility');
    await password.fill('open-sesame');
    await toggle.click();
    assert.equal(await password.getAttribute('type'), 'text');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(await password.inputValue(), 'open-sesame');
    await toggle.press('Enter');
    assert.equal(await password.getAttribute('type'), 'password');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await page.locator('#auth-btn').click();
    await page.waitForURL(f.at + '/');
    assert.equal(await page.locator('body').textContent(), 'private home');
  } finally {
    await browser.close();
    await f.close();
  }
});

// ---- the server over a real socket -----------------------------------------

interface Fixture {
  site: StaticSite;
  at: string;
  server: Server;
  close: () => Promise<void>;
  auth: ResolvedAuth;
  gate: AuthGate;
}

async function startSite(opts: { auth?: Partial<ResolvedAuth> | false; base?: string; privateTree?: boolean; publicOnly?: boolean } = {}): Promise<Fixture> {
  const dir = tmpDir('nf-auth-');
  const pub = path.join(dir, 'dist');
  const priv = path.join(dir, 'dist-private');
  writeFile(pub, 'index.html', '<p>public home</p>');
  writeFile(pub, 'posts/pub/index.html', '<p>public post</p>');
  writeFile(pub, '404.html', '<p>not here</p>');
  writeFile(priv, 'index.html', '<p>private home</p>');
  writeFile(priv, 'posts/pub/index.html', '<p>public post (full tree)</p>');
  writeFile(priv, 'posts/secret/index.html', '<p>the secret page</p>');
  writeFile(priv, '404.html', '<p>not here either</p>');
  writeFile(priv, 'redirects.json', JSON.stringify({ '/old-secret': '/posts/secret' }));
  if (opts.privateTree !== false) writeFile(priv, 'build-info.json', '{"buildId":"x","csp":{"inlineScriptHashes":[],"inlineStyleHashes":[]}}');

  const passwordHash = hashPassword('open-sesame', FAST);
  const auth: ResolvedAuth = {
    passwordHash,
    totpSecret: null,
    sessionHours: 1,
    rememberDays: 30,
    maxAttempts: 3,
    windowMinutes: 10,
    ...(opts.auth === false ? {} : opts.auth),
  };
  const saved = { h: process.env[ENV_PASSWORD_HASH], t: process.env[ENV_TOTP_SECRET], sync: process.env.NOTEFLOW_SYNC_REMOTE };
  delete process.env[ENV_PASSWORD_HASH];
  delete process.env[ENV_TOTP_SECRET];
  delete process.env.NOTEFLOW_SYNC_REMOTE;
  const loaded: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
  const cfg: AppConfig = {
    ...loaded,
    url: opts.base ? `https://example.com${opts.base}` : 'https://example.com',
    publicOnly: opts.publicOnly,
    auth: opts.auth === false
      ? undefined
      : { passwordHash, totpSecret: auth.totpSecret ?? undefined, sessionHours: auth.sessionHours, maxAttempts: auth.maxAttempts, windowMinutes: auth.windowMinutes },
  };
  const gate = new AuthGate();
  const site: StaticSite = {
    root: pub,
    realRoot: pub,
    config: async () => cfg,
    cspHashes: () => HASHES,
    privateRoot: priv,
    privateRealRoot: priv,
    privateCspHashes: () => PRIVATE_HASHES,
    privateRedirects: () => new Map([['/old-secret', '/posts/secret']]),
    gate,
  };
  const server = createStaticServer(site);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (saved.h === undefined) delete process.env[ENV_PASSWORD_HASH];
    else process.env[ENV_PASSWORD_HASH] = saved.h;
    if (saved.t === undefined) delete process.env[ENV_TOTP_SECRET];
    else process.env[ENV_TOTP_SECRET] = saved.t;
    if (saved.sync === undefined) delete process.env.NOTEFLOW_SYNC_REMOTE;
    else process.env.NOTEFLOW_SYNC_REMOTE = saved.sync;
  };
  return { site, at, server, close, auth, gate };
}

const cookieOf = (res: Response): string => {
  const raw = res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0];
};

test('the gate: anonymous 401 on private paths, login sets a session, logout ends it', async () => {
  const f = await startSite();
  try {
    const get = (rel: string, init: RequestInit = {}): Promise<Response> => fetch(f.at + rel, { redirect: 'manual', ...init });
    const login = (body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(f.at + '/login', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': '10.0.0.1', ...headers }, body: JSON.stringify(body), redirect: 'manual' });

    const anonHome = await get('/');
    assert.equal(anonHome.status, 200);
    assert.equal(await anonHome.text(), '<p>public home</p>');
    assert.equal(anonHome.headers.get('vary'), 'Cookie');
    const anonSecret = await get('/posts/secret');
    assert.equal(anonSecret.status, 401, 'anonymous requests get the sign-in prompt, not a 404');
    const anonBody = await anonSecret.text();
    assert.ok(!anonBody.includes('the secret page'), 'the private tree is never read without a session');
    assert.ok(anonBody.includes('Sign in required') || anonBody.includes('需要登录'), 'the 401 page asks the reader to sign in');
    assert.ok(anonBody.includes('/login'), 'and links to the login page');
    assert.equal(anonSecret.headers.get('vary'), 'Cookie', 'the 401 is session-shaped too');
    assert.equal(anonSecret.headers.get('cache-control'), 'no-store');
    const anonCsp = anonSecret.headers.get('content-security-policy')!;
    assert.ok(anonCsp.includes("style-src 'self'"), 'the sign-in prompt uses the same-origin stylesheet');
    assert.ok(anonCsp.includes("script-src 'self'"), 'no inline script exception is added');
    const authed404 = await get('/no/such/page', { headers: { cookie: cookieOf(await login({ password: 'open-sesame' }, { 'x-forwarded-for': '10.0.0.5' })) } });
    assert.equal(authed404.status, 404);
    assert.equal(authed404.headers.get('vary'), 'Cookie');
    assert.equal(authed404.headers.get('cache-control'), 'private, no-store', 'the private tree 404 must never be cached');

    const page = await get('/login?next=/posts/secret');
    assert.equal(page.status, 200);
    const html = await page.text();
    const assets = loginAssets(html);
    const csp = page.headers.get('content-security-policy')!;
    assert.ok(csp.includes("style-src 'self'"));
    assert.ok(csp.includes("script-src 'self'"));
    for (const [path, type] of [[assets.stylesheet, 'text/css'], [assets.script, 'text/javascript'], ['/__auth/mark.png', 'image/png']] as const) {
      const asset = await get(path);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type')!, new RegExp(type));
      assert.equal(asset.headers.get('content-security-policy'), csp);
      assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
      assert.ok((await asset.arrayBuffer()).byteLength > 0);
    }
    const rejected = await get(assets.script, { method: 'POST' });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get('content-security-policy'), csp);
    assert.equal(rejected.headers.get('allow'), 'GET, HEAD');
    assert.equal((await get('/__auth/%2e%2e%2fsite.config.mjs')).status, 404, 'auth assets expose only the fixed theme files');
    assert.ok(csp.includes("form-action 'self'"), 'native login and logout forms stay same-origin');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('vary'), null, 'the login page is not session-shaped');

    const bad = await login({ password: 'wrong', next: '/posts/secret' });
    assert.equal(bad.status, 401);
    const badBody = (await bad.json()) as { ok: boolean; error: string };
    assert.equal(badBody.ok, false);

    const ok = await login({ password: 'open-sesame', next: '/posts/secret' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, next: '/posts/secret' });
    const setCookie = ok.headers.getSetCookie()[0];
    assert.match(setCookie, /^nf_session=[A-Za-z0-9_-]{20,};/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    assert.doesNotMatch(setCookie, /Secure/, 'plain http preview: no Secure flag');
    const cookie = cookieOf(ok);
    const badForm = await fetch(f.at + '/login', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'wrong', next: '/posts/secret' }),
    });
    assert.equal(badForm.status, 401);
    assert.match(badForm.headers.get('content-type')!, /^text\/html/);
    assert.match(await badForm.text(), /Wrong credentials|密码或验证码不正确/);

    const authedSecret = await get('/posts/secret', { headers: { cookie } });
    assert.equal(authedSecret.status, 200);
    assert.match(authedSecret.headers.getSetCookie()[0] ?? '', /^nf_session=.*; Max-Age=359\d$/, 'the cookie carries the remaining session lifetime');
    assert.equal(await authedSecret.text(), '<p>the secret page</p>');
    const rememberedLogin = await login({ password: 'open-sesame', remember: true }, { 'x-forwarded-for': '10.0.0.6' });
    assert.match(rememberedLogin.headers.getSetCookie()[0], /Max-Age=2592000/, 'remember-me starts at 30 days');
    const rememberedPage = await get('/posts/secret', { headers: { cookie: cookieOf(rememberedLogin) } });
    assert.match(rememberedPage.headers.getSetCookie()[0] ?? '', /Max-Age=25919\d\d/, 'remember-me renews its remaining lifetime, not sessionHours');
    assert.equal(authedSecret.headers.get('cache-control'), 'private, no-store');
    assert.ok(authedSecret.headers.get('content-security-policy')!.includes(PRIVATE_HASHES.script[0]), 'the private tree never falls back to public CSP hashes');
    assert.equal((await get('/old-secret')).status, 401, 'a private alias asks for login too');
    const moved = await get('/old-secret', { headers: { cookie } });
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get('location'), '/posts/secret');
    assert.equal(authedSecret.headers.get('vary'), 'Cookie');
    const authedHome = await get('/', { headers: { cookie } });
    assert.equal(await authedHome.text(), '<p>private home</p>', 'every page answers from the full tree');
    const pubAuthed = await get('/posts/pub', { headers: { cookie } });
    assert.equal(await pubAuthed.text(), '<p>public post (full tree)</p>');
    const revalidated = await get('/posts/pub', { headers: { cookie, 'if-none-match': pubAuthed.headers.get('etag')! } });
    assert.equal(revalidated.status, 304, 'private pages can revalidate without storing their content');
    assert.equal(await revalidated.text(), '');
    // Same path, different tree: the etags differ, so a 304 cannot cross modes.
    const anonPub = await get('/posts/pub');
    assert.notEqual(anonPub.headers.get('etag'), pubAuthed.headers.get('etag'));

    // A cross-origin login POST is refused before the password is checked.
    const cross = await login({ password: 'open-sesame' }, { origin: 'https://evil.example', 'x-forwarded-for': '10.0.0.2' });
    assert.equal(cross.status, 403);
    const same = await login({ password: 'wrong' }, { origin: 'http://127.0.0.1:' + new URL(f.at).port, 'x-forwarded-for': '10.0.0.2' });
    assert.equal(same.status, 401, 'a same-origin POST passes the origin check');

    // Form-urlencoded body (a browser with scripting off) works too.
    const form = await fetch(f.at + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '10.0.0.3' },
      body: new URLSearchParams({ password: 'open-sesame', next: '//evil.example' }),
      redirect: 'manual',
    });
    assert.equal(form.status, 303, 'a native form returns to the site');
    assert.equal(form.headers.get('location'), '/', 'an off-site next falls back to the root');

    await assert.rejects(fetch(f.at + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.4' },
      body: JSON.stringify({ password: 'x'.repeat(9000) }),
    }), /fetch failed/, 'an oversized login body is disconnected immediately');

    const outGet = await get('/logout', { headers: { cookie } });
    assert.equal(outGet.status, 405, 'logout is not a state-changing GET');
    assert.equal(outGet.headers.get('allow'), 'POST');
    const crossOut = await fetch(f.at + '/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.example' } });
    assert.equal(crossOut.status, 403);
    const out = await fetch(f.at + '/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' });
    assert.equal(out.status, 303);
    assert.equal(out.headers.get('location'), '/');
    assert.match(out.headers.getSetCookie()[0], /nf_session=;.*Max-Age=0/);
    assert.match(out.headers.getSetCookie()[1], /nf_auth=;.*Max-Age=0/);
    assert.equal((await get('/posts/secret', { headers: { cookie } })).status, 401, 'the signed-out cookie opens nothing');
  } finally {
    await f.close();
  }
});

test('public-only disables login and the private tree even when a previous tree and session exist', async () => {
  const f = await startSite({ publicOnly: true });
  try {
    const sid = f.gate.newSession(f.auth);
    const get = (rel: string, cookie = false): Promise<Response> => fetch(f.at + rel, { headers: cookie ? { cookie: `nf_session=${sid}` } : {} });
    assert.equal((await get('/login')).status, 404, 'public-only has no login route');
    assert.equal((await get('/__auth/login.css')).status, 404);
    assert.equal((await get('/__auth/login.js')).status, 404);
    assert.equal((await get('/__auth/mark.png')).status, 404);
    assert.equal((await get('/posts/secret')).status, 404, 'a stale private tree is not served');
    assert.equal(await (await get('/')).text(), '<p>public home</p>');
    assert.equal(await (await get('/', true)).text(), '<p>public home</p>', 'an existing session cannot select the private tree');
    assert.equal((await get('/posts/secret', true)).status, 404);
  } finally {
    await f.close();
  }
});
test('login over https (via a TLS proxy) marks the cookie Secure', async () => {
  const f = await startSite();
  try {
    const res = await fetch(f.at + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.1.0.1' },
      body: JSON.stringify({ password: 'open-sesame' }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.getSetCookie()[0], /; Secure/);
  } finally {
    await f.close();
  }
});

test('rate limiting: maxAttempts failures block the IP with 429; a spoofed XFF prefix does not reset it', async () => {
  const f = await startSite({ auth: { maxAttempts: 2 } });
  try {
    const attempt = (xff: string, password = 'wrong'): Promise<Response> =>
      fetch(f.at + '/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': xff },
        body: JSON.stringify({ password }),
      });
    assert.equal((await attempt('198.51.100.7, 203.0.113.9')).status, 401);
    assert.equal((await attempt('198.51.100.7, 203.0.113.10')).status, 401, 'a direct client cannot change the last hop to evade the limit');
    const blocked = await attempt('198.51.100.7');
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await attempt('198.51.100.7', 'open-sesame')).status, 429, 'even the right password waits out the window');
    assert.equal((await attempt('198.51.100.8')).status, 401, 'another IP still reaches the form');
  } finally {
    await f.close();
  }
});

test('TOTP: required when configured, and a used code cannot be replayed', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const f = await startSite({ auth: { totpSecret: secret, maxAttempts: 10 } });
  try {
    const page = await (await fetch(f.at + '/login')).text();
    assert.match(page, /id="auth-totp"/);
    const post = (totp?: string, password = 'open-sesame'): Promise<Response> =>
      fetch(f.at + '/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': '10.2.0.1' },
        body: JSON.stringify({ password, totp }),
      });
    assert.equal((await post()).status, 401, 'password alone is not enough');
    const code = totpAt(base32Decode(secret)!, Math.floor(Date.now() / 30000));
    assert.equal((await post(code, 'wrong-password')).status, 401, 'the right code with a wrong password fails');
    const ok = await post(code);
    assert.equal(ok.status, 200, 'a failed attempt does not burn the code');
    const replay = await post(code);
    assert.equal(replay.status, 401, 'the same code is single-use');
    const concurrentCode = totpAt(base32Decode(secret)!, Math.floor(Date.now() / 30000) + 1);
    const concurrent = await Promise.all(Array.from({ length: 6 }, () => post(concurrentCode)));
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 401, 401, 401, 401, 401], 'concurrent requests cannot replay one code');
  } finally {
    await f.close();
  }
});

test('private paths always show the sign-in prompt with a way back; public pages are unaffected', async () => {
  const f = await startSite();
  try {
    const sid = f.gate.newSession(f.auth, false, Date.now());
    const auth = f.auth;
    assert.equal(f.gate.authenticated({ headers: { cookie: `${SESSION_COOKIE}=${sid}` } } as never, auth, Date.now() + 10 * 3600_000), false);
    const get = (rel: string, cookie?: string): Promise<Response> => fetch(f.at + rel, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    const privatePath = await get('/posts/secret?x=1', `${SESSION_COOKIE}=${sid}`);
    assert.equal(privatePath.status, 401, 'a lapsed session gets the sign-in page too');
    const body = await privatePath.text();
    assert.ok(body.includes('/login?next='), 'the sign-in button carries a way back');
    assert.equal(privatePath.headers.get('cache-control'), 'no-store');
    const publicPath = await get('/posts/pub', `${SESSION_COOKIE}=${sid}`);
    assert.equal(publicPath.status, 200, 'a public page still answers while logged out');
    assert.match(publicPath.headers.getSetCookie()[0] ?? '', /^nf_auth=;.*Max-Age=0/, 'a lapsed session clears its UI cookie');
    const anon = await get('/posts/secret');
    assert.equal(anon.status, 401, 'anonymous: the same sign-in prompt');
  } finally {
    await f.close();
  }
});

test('without auth configured the endpoints say so and the private tree is never served', async () => {
  const f = await startSite({ auth: false });
  try {
    const get = (rel: string, init: RequestInit = {}): Promise<Response> => fetch(f.at + rel, { redirect: 'manual', ...init });
    const login = await get('/login');
    assert.equal(login.status, 503);
    const post = await get('/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"x"}' });
    assert.equal(post.status, 503);
    assert.equal((await get('/posts/secret')).status, 404);
    assert.equal(await (await get('/')).text(), '<p>public home</p>');
  } finally {
    await f.close();
  }
});

test('without a private tree built, a session still gets the public tree', async () => {
  const f = await startSite({ privateTree: false });
  try {
    const res = await fetch(f.at + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'open-sesame' }),
    });
    assert.equal(res.status, 200);
    const cookie = cookieOf(res);
    assert.equal(await (await fetch(f.at + '/', { headers: { cookie } })).text(), '<p>public home</p>');
    f.site.privateRoot = undefined;
    const stale = await fetch(f.at + '/', { headers: { cookie: `${SESSION_COOKIE}=expired; nf_auth=1` } });
    assert.match(stale.headers.getSetCookie()[0] ?? '', /^nf_auth=;.*Max-Age=0/, 'a stale UI cookie clears without a private root');
    assert.equal((await fetch(f.at + '/posts/secret', { headers: { cookie } })).status, 404);
  } finally {
    await f.close();
  }
});

test('a base path: login, cookie path and next all carry the prefix', async () => {
  const f = await startSite({ base: '/notes' });
  try {
    const get = (rel: string, init: RequestInit = {}): Promise<Response> => fetch(f.at + rel, { redirect: 'manual', ...init });
    const page = await get('/notes/login?next=/notes/posts/secret');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /href="\/notes\/__auth\/login.css"/);
    assert.match(html, /src="\/notes\/__auth\/login.js"/);
    assert.match(html, /src="\/notes\/__auth\/mark.png"/);
    assert.equal((await get('/notes/__auth/mark.png')).status, 200);
    assert.equal((await get('/notes/__auth/login.css')).status, 200);
    assert.equal((await get('/notes/__auth/login.js')).status, 200);
    const res = await get('/notes/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': '10.3.0.1' },
      body: JSON.stringify({ password: 'open-sesame', next: '/notes/posts/secret' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, next: '/notes/posts/secret' });
    assert.match(res.headers.getSetCookie()[0], /Path=\/notes;/);
    const cookie = cookieOf(res);
    assert.equal((await get('/notes/posts/secret', { headers: { cookie } })).status, 200);
    assert.equal((await fetch(f.at + '/notes/logout', { method: 'POST', headers: { cookie } })).status, 200);
    const offBase = await get('/notes/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-forwarded-for': '10.3.0.2' },
      body: JSON.stringify({ password: 'open-sesame', next: '/other/path' }),
    });
    assert.deepEqual(await offBase.json(), { ok: true, next: '/notes/' });
  } finally {
    await f.close();
  }
});
