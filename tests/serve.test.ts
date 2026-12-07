// The server behind serve.ts: its request rules over a real socket, the pure
// helpers, the header table, and the feeds that keep it on the current config
// and build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import { cacheControl, createStaticServer, IMMUTABLE, legacyPostRedirect, rangeOf, type StaticSite } from '../src/serve/static.ts';
import { configFeed, hashFeed } from '../src/serve/live.ts';
import { securityHeaders } from '../src/core/headers.ts';
import { EMBED_ALLOW } from '../src/render/embeds.ts';
import { loadConfig, type AppConfig } from '../src/core/config.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const SCRIPT = 'sha256-Xe2bWRTrapNn7TEBWMFF7YYIGoZhrxmfjX8SRQgn4LU=';
const HASHES = { script: [SCRIPT], style: [] };
test.after(cleanupTmpDirs);

async function freePort(): Promise<number> {
  const probe = net.createServer();
  return new Promise((resolve, reject) => {
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

let clock = Date.now();
/** Rewrite a file with an mtime no earlier rewrite used: two writes can land
 *  in the same clock tick, and the feeds key on mtime alone. `utimesSync` takes
 *  a number in seconds, so pass Date objects (ms) rather than a raw clock: an
 *  out-of-range value is clamped by the filesystem (ext4 on CI) and every
 *  rewrite would share one mtime. */
function rewrite(file: string, content: string): void {
  clock += 60_000;
  fs.writeFileSync(file, content);
  const when = new Date(clock);
  fs.utimesSync(file, when, when);
}

test('rangeOf: the forms a <video> seeks with, and what is refused', () => {
  assert.equal(rangeOf(undefined, 100), null, 'no header: the whole file');
  assert.equal(rangeOf('bytes=0-49,50-99', 100), null, 'a multi-range: the whole file, which is legal');
  assert.deepEqual(rangeOf('bytes=0-', 100), { start: 0, end: 99 });
  assert.deepEqual(rangeOf('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(rangeOf('bytes=90-500', 100), { start: 90, end: 99 }, 'an end past the file is clamped');
  assert.deepEqual(rangeOf('bytes=-20', 100), { start: 80, end: 99 }, 'a suffix: the last n bytes');
  assert.deepEqual(rangeOf('bytes=-500', 100), { start: 0, end: 99 });
  assert.equal(rangeOf('bytes=100-', 100), 'invalid', 'a start at or past the end');
  assert.equal(rangeOf('bytes=9-3', 100), 'invalid');
  assert.equal(rangeOf('bytes=-0', 100), 'invalid');
  assert.equal(rangeOf('bytes=0-', 0), 'invalid', 'an empty file has no byte to range over');
});

test('legacyPostRedirect: /posts/<id>.html moves, keeping the query and the base path', () => {
  assert.equal(legacyPostRedirect('/posts/5ec70f90.html', ''), '/posts/5ec70f90');
  assert.equal(legacyPostRedirect('/posts/5ec70f90.html?utm=a&b=1', ''), '/posts/5ec70f90?utm=a&b=1');
  assert.equal(legacyPostRedirect('/noteflow/posts/5ec70f90.html', '/noteflow'), '/noteflow/posts/5ec70f90');
  assert.equal(legacyPostRedirect('/posts/5ec70f90.html', '/noteflow'), null, 'outside the base path');
  assert.equal(legacyPostRedirect('/posts/5ec70f90', ''), null);
  assert.equal(legacyPostRedirect('/notes/a.html', ''), null);
  // An id is \w, dots and dashes; anything else is not redirected anywhere.
  for (const bad of ['a%2Fb', '..%2Fx', 'a%5Cb', '%E4%B8%AD']) {
    assert.equal(legacyPostRedirect(`/posts/${bad}.html`, ''), null, `${bad} is not an id`);
  }
});

test('cacheControl: only content-addressed URLs are immutable', () => {
  assert.equal(cacheControl('static/style.1a2b3c4d.css'), IMMUTABLE);
  assert.equal(cacheControl('assets/5ec70f90/clip.mp4'), IMMUTABLE);
  for (const rel of ['index.html', 'posts/5ec70f90/index.html', 'feed.xml', 'search-index.json']) {
    assert.equal(cacheControl(rel), 'no-cache', rel);
  }
});

test('the header table is nginx-safe and denies nothing the site uses', () => {
  const headers = securityHeaders("default-src 'self'");
  assert.deepEqual(Object.keys(headers), [
    'Content-Security-Policy', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy',
    'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy', 'Origin-Agent-Cluster',
  ]);
  for (const [name, value] of Object.entries(headers)) {
    // The values land between the quotes of an nginx add_header line.
    assert.ok(value.length > 0 && !/["\r\n]/.test(value), `${name}: ${JSON.stringify(value)}`);
  }
  assert.equal(headers['X-Frame-Options'], 'DENY', 'as strict as the frame-ancestors it backs up');
  const denied = headers['Permissions-Policy'].split(', ').filter((d) => d.endsWith('=()')).map((d) => d.slice(0, -3));
  assert.ok(denied.includes('camera') && denied.includes('geolocation'), 'the earlier list is kept');
  // A frame cannot use what its parent denies, whatever its allow attribute says.
  for (const feature of [...EMBED_ALLOW, 'clipboard-write']) {
    assert.ok(!denied.includes(feature), `${feature} must stay enabled`);
  }
});

test('configFeed reloads on a change and keeps the last good config through a broken edit', async () => {
  const file = path.join(tmpDir('nf-configfeed-'), 'site.config.local.mjs');
  writeFile(path.dirname(file), 'site.config.local.mjs', 'export default { siteName: "one" }');
  const initial = { ...(await loadConfig(path.join(REPO, 'site.config.mjs'))), siteName: 'boot' };
  let loads = 0;
  let broken = false;
  const feed = configFeed(
    initial,
    () => [file],
    async () => {
      loads++;
      if (broken) throw new Error('Unexpected token');
      return { ...initial, siteName: /siteName: "(\w+)"/.exec(fs.readFileSync(file, 'utf8'))![1] };
    },
  );
  assert.equal(feed.current, initial);
  assert.equal(await feed(), initial, 'an unchanged file is not reloaded');
  assert.equal(loads, 0);

  rewrite(file, 'export default { siteName: "two" }');
  assert.equal((await feed()).siteName, 'two');
  assert.equal(feed.current.siteName, 'two');

  broken = true;
  rewrite(file, 'export default { siteName: ');
  assert.equal((await feed()).siteName, 'two', 'an edit that no longer parses keeps the last good config');

  broken = false;
  rewrite(file, 'export default { siteName: "three" }');
  assert.equal((await feed()).siteName, 'three', 'and the next good edit is picked up');
  assert.equal(loads, 3);
});

test('hashFeed prefers dist/build-info.json and a bad manifest never blanks the hashes', () => {
  const dir = tmpDir('nf-hashfeed-');
  const inDist = path.join(dir, 'build-info.json');
  const manifest = path.join(dir, '.build-manifest.json');
  const feed = hashFeed(() => [inDist, manifest]);
  const withScript = (hash: string): string => JSON.stringify({ csp: { inlineScriptHashes: [hash], inlineStyleHashes: [] } });
  assert.deepEqual(feed(), { script: [], style: [] }, 'nothing has been built yet');

  writeFile(dir, '.build-manifest.json', withScript(SCRIPT));
  assert.deepEqual(feed(), HASHES);

  rewrite(manifest, '{ half-written');
  assert.deepEqual(feed(), HASHES, 'a half-written manifest keeps the last good hashes');
  rewrite(manifest, JSON.stringify({ csp: { inlineScriptHashes: [], inlineStyleHashes: [] } }));
  assert.deepEqual(feed(), HASHES, 'nor does one without hashes: it would lock every inline script out');
  rewrite(manifest, withScript("'sha256-x='"));
  assert.deepEqual(feed(), HASHES, 'a malformed entry is not served either');
  assert.deepEqual(hashFeed(() => [inDist, manifest])(), { script: [], style: [] }, 'least of all by a server that started on it');

  rewrite(manifest, withScript(SCRIPT));
  const other = 'sha256-yDWIogYFynkkfAkUk8kZyhtWPIxyqEvUPbDpc7Murs=';
  writeFile(dir, 'build-info.json', withScript(other));
  assert.deepEqual(feed(), { script: [other], style: [] }, 'the served root says what is being served');
  fs.unlinkSync(inDist);
  assert.deepEqual(feed(), HASHES, 'without it the manifest answers again');
});

test('the static server over a real socket', async (t) => {
  const dir = tmpDir('nf-serve-');
  const root = path.join(dir, 'dist');
  const files: Record<string, string> = {
    'index.html': '<p>home</p>',
    'posts/abc/index.html': '<p>note</p>',
    'static/style.1a2b3c4d.css': 'body{}',
    'assets/abc/clip.mp4': '0123456789',
    'assets/abc/sub.en.vtt': 'WEBVTT',
    '404.html': '<p>not here</p>',
  };
  for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);
  const outside = writeFile(dir, 'outside.txt', 'secret');
  fs.symlinkSync(outside, path.join(root, 'escape.txt'));

  const cfg: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
  const serve = async (url: string): Promise<{ server: Server; at: string }> => {
    const site: StaticSite = { root, realRoot: root, config: async () => ({ ...cfg, url }), cspHashes: () => HASHES };
    const server = createStaticServer(site);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, at: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
  };
  const { server, at } = await serve(cfg.url);
  try {
    const get = (rel: string, init: RequestInit = {}): Promise<Response> => fetch(at + rel, { redirect: 'manual', ...init });

    await t.test('a page carries the build type, the production headers and a revalidating cache policy', async () => {
      const res = await get('/posts/abc');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '<p>note</p>');
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.ok(res.headers.get('content-security-policy')?.includes(`'${SCRIPT}'`), 'the CSP carries the build hashes');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.match(res.headers.get('etag') ?? '', /^"[A-Za-z0-9_-]{27}"$/);
    });

    await t.test('a revalidating URL answers 304 to its etag, an immutable one never revalidates', async () => {
      const page = await get('/posts/abc');
      const etag = page.headers.get('etag')!;
      const css = await get('/static/style.1a2b3c4d.css');
      assert.equal(css.headers.get('cache-control'), IMMUTABLE);
      assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
      const cached = await get('/static/style.1a2b3c4d.css', { headers: { 'if-none-match': css.headers.get('etag')! } });
      assert.equal(cached.status, 200, 'an immutable URL is not revalidated');
      const revalidated = await get('/posts/abc', { headers: { 'if-none-match': etag } });
      assert.equal(revalidated.status, 304);
      assert.equal(await revalidated.text(), '');
    });

    await t.test('HEAD answers with the headers only', async () => {
      const res = await get('/assets/abc/clip.mp4', { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), '10');
      assert.equal(res.headers.get('content-type'), 'video/mp4');
      assert.equal(await res.text(), '');
    });

    await t.test('ranges seek inside a video; attachments keep their own types', async () => {
      const seek = async (range: string): Promise<Response> => get('/assets/abc/clip.mp4', { headers: { range } });
      const mid = await seek('bytes=2-5');
      assert.equal(mid.status, 206);
      assert.equal(mid.headers.get('content-range'), 'bytes 2-5/10');
      assert.equal(await mid.text(), '2345');
      assert.equal(await (await seek('bytes=-3')).text(), '789');
      const past = await seek('bytes=40-');
      assert.equal(past.status, 416);
      assert.equal(past.headers.get('content-range'), 'bytes */10');
      assert.equal((await get('/assets/abc/sub.en.vtt')).headers.get('content-type'), 'text/vtt; charset=utf-8');
    });

    await t.test('anything but GET and HEAD is refused', async () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
        const res = await get('/posts/abc', { method, body: 'x' });
        assert.equal(res.status, 405, method);
        assert.equal(res.headers.get('allow'), 'GET, HEAD');
        assert.equal(await res.text(), '405 Method Not Allowed');
      }
    });

    await t.test('a missing path answers with the 404 page under the same headers', async () => {
      const res = await get('/nope');
      assert.equal(res.status, 404);
      assert.equal(await res.text(), '<p>not here</p>');
      assert.ok(res.headers.get('content-security-policy'));
      assert.equal(res.headers.get('cache-control'), 'no-cache');
    });

    await t.test('nothing outside dist/ is reachable', async () => {
      for (const rel of ['/%2e%2e/outside.txt', '/escape.txt', '/%00', '/..%2foutside.txt']) {
        const res = await get(rel);
        assert.equal(res.status, 404, rel);
        assert.ok(!(await res.text()).includes('secret'), rel);
      }
    });

    await t.test('a legacy .html URL redirects, its query kept', async () => {
      const res = await get('/posts/abc.html?x=1&y=2');
      assert.equal(res.status, 301);
      assert.equal(res.headers.get('location'), '/posts/abc?x=1&y=2');
    });

    await t.test('a base-path build is served under its base, as the real host does', async () => {
      const base = await serve('https://example.com/noteflow/');
      try {
        const there = (rel: string): Promise<Response> => fetch(base.at + rel, { redirect: 'manual' });
        for (const rel of ['/', '/noteflow', '/noteflow?x=1']) {
          const res = await there(rel);
          assert.equal(res.status, 301, rel);
          assert.equal(res.headers.get('location'), rel.endsWith('?x=1') ? '/noteflow/?x=1' : '/noteflow/');
        }
        assert.equal(await (await there('/noteflow/posts/abc')).text(), '<p>note</p>');
        const moved = await there('/noteflow/posts/abc.html');
        assert.equal(moved.headers.get('location'), '/noteflow/posts/abc');
        const stray = await there('/posts/abc');
        assert.equal(stray.status, 404);
        assert.match(await stray.text(), /served under \/noteflow\//);
      } finally {
        base.server.close();
      }
    });
  } finally {
    server.close();
  }
});

test('the sync webhook: a POST with the right secret arms a poll; nothing else does', async (t) => {
  const root = tmpDir('nf-webhook-');
  writeFile(root, 'index.html', '<p>hi</p>');
  const cfg: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
  const SECRET = 's3cret-token-value';
  let polls = 0;
  const site: StaticSite = {
    root, realRoot: root, config: async () => cfg, cspHashes: () => HASHES,
    webhook: { secret: SECRET, trigger: () => polls++ },
  };
  const server = createStaticServer(site);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const post = (init: RequestInit): Promise<Response> => fetch(at + '/__sync', { method: 'POST', body: '{}', ...init });

  const ok = await post({ headers: { 'x-webhook-token': SECRET } });
  assert.equal(ok.status, 202);
  assert.equal(polls, 1, 'the right token arms exactly one poll');

  // A bearer token is the same secret.
  const viaBearer = await post({ headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(viaBearer.status, 202);
  assert.equal(polls, 2);

  // A missing, wrong, or wrong-length token is refused and arms nothing.
  const badTokens: Record<string, string>[] = [{}, { 'x-webhook-token': 'wrong' }, { 'x-webhook-token': SECRET + 'x' }];
  for (const headers of badTokens) {
    const res = await post({ headers });
    assert.equal(res.status, 401, JSON.stringify(headers));
  }
  assert.equal(polls, 2, 'a refused request never triggers a poll');

  // The path is POST-only; a GET is 405, not the static 404.
  assert.equal((await fetch(at + '/__sync')).status, 405);
  // It also never collides with a page a build might write.
  assert.equal((await fetch(at + '/')).status, 200);

  // With no secret configured (no daemon), the endpoint does not exist.
  const bare = createStaticServer({ root, realRoot: root, config: async () => cfg, cspHashes: () => HASHES });
  await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve));
  t.after(() => bare.close());
  const bareAt = `http://127.0.0.1:${(bare.address() as net.AddressInfo).port}`;
  assert.equal((await fetch(bareAt + '/__sync', { method: 'POST', body: '{}' })).status, 405, 'no webhook armed: POST is the ordinary 405');

  // A body past the cap is refused, not silently dropped; the secret is right.
  const huge = await post({ headers: { 'x-webhook-token': SECRET }, body: 'x'.repeat(70 * 1024) }).catch(() => null);
  assert.ok(huge === null || huge.status === 413, `an oversized body is 413, got ${huge?.status ?? 'a dropped socket'}`);
  const pollsBefore = polls;
  await post({ headers: { 'x-webhook-token': SECRET } });
  assert.equal(polls, pollsBefore + 1, 'a normal POST still arms a poll afterwards');
});

test('serve.ts listens on loopback by default, and where --host says', async (t) => {
  const lan = Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .find((iface) => iface.family === 'IPv4' && !iface.internal)?.address;
  const root = tmpDir('nf-serve-cli-');
  writeFile(root, 'index.html', '<p>hi</p>');
  const children: ChildProcess[] = [];
  t.after(() => {
    for (const child of children) child.kill();
  });
  const start = async (flags: string[]): Promise<{ child: ChildProcess; at: string; port: number }> => {
    const port = await freePort();
    const child = spawn(process.execPath, ['src/cli/serve.ts', '--root', root, '--port', String(port), ...flags], {
      cwd: REPO,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const at = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        out += chunk;
        const m = /at (http:\/\/\S+)/.exec(out);
        if (m) resolve(m[1]);
      });
      child.on('exit', (code) => reject(new Error(`serve.ts exited (${code}) before it listened:\n${out}`)));
    });
    return { child, at, port };
  };
  const reachable = (url: string): Promise<boolean> =>
    fetch(url, { signal: AbortSignal.timeout(5000) }).then(
      (res) => res.ok,
      () => false,
    );

  const local = await start([]);
  assert.equal(local.at, `http://127.0.0.1:${local.port}/`);
  assert.equal(await (await fetch(local.at)).text(), '<p>hi</p>');
  if (!lan) return t.skip('no non-loopback interface to try the other way');

  const exposed = await start(['--host', '0.0.0.0']);
  assert.equal(exposed.at, `http://localhost:${exposed.port}/`);
  assert.ok(await reachable(`http://${lan}:${exposed.port}/`), '--host 0.0.0.0 is reachable from other machines');
  assert.ok(!(await reachable(`http://${lan}:${local.port}/`)), 'the default preview is not');
});
