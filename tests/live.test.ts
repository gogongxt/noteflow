// The development preview's page reload (`serve.ts --dev`): what it adds to
// served pages, never to the output, and the stream that announces a rebuild.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { Browser } from 'playwright-core';
import { createStaticServer, type StaticSite } from '../src/serve/static.ts';
import { Reload } from '../src/serve/reload.ts';
import { hashFeed } from '../src/serve/live.ts';
import { loadConfig, type AppConfig } from '../src/core/config.ts';
import { findChromiumExecutable } from '../src/render/mermaid.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
test.after(cleanupTmpDirs);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One open event stream; `until(n)` resolves once n events have arrived. */
async function listen(at: string): Promise<{ log: string[]; until(n: number): Promise<void>; req: http.ClientRequest }> {
  const log: string[] = [];
  const req = http.get(`${at}/__reload`);
  req.on('response', (res) => {
    res.setEncoding('utf8');
    let pending = '';
    res.on('data', (chunk: string) => {
      pending += chunk;
      // An event ends with an empty line; a comment (the heartbeat) is not one.
      for (let at = pending.indexOf('\n\n'); at >= 0; at = pending.indexOf('\n\n')) {
        const block = pending.slice(0, at);
        pending = pending.slice(at + 2);
        if (!block.startsWith(':')) log.push(block.trim());
      }
    });
  });
  const until = async (n: number): Promise<void> => {
    for (let i = 0; i < 100 && log.length < n; i++) await sleep(50);
    assert.ok(log.length >= n, `only ${log.length} event(s) arrived: ${JSON.stringify(log)}`);
  };
  await until(1);
  return { log, until, req };
}

function land(root: string, buildId: string): void {
  const file = path.join(root, 'build-info.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ buildId, builtAt: new Date().toISOString(), csp: { inlineScriptHashes: [], inlineStyleHashes: [] } }));
  fs.renameSync(`${file}.tmp`, file);
}

async function start(root: string, url: string, reload: boolean): Promise<{ server: Server; at: string }> {
  const cfg: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
  const site: StaticSite = { root, realRoot: root, config: async () => ({ ...cfg, url }), cspHashes: hashFeed(() => [path.join(root, 'build-info.json')]), reload: reload ? new Reload(root) : undefined };
  const server = createStaticServer(site);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, at: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}

test('without --dev the output is served exactly as built', async () => {
  const root = tmpDir('nf-reload-off-');
  writeFile(root, 'index.html', '<html><body><p>note</p></body></html>');
  const { server, at } = await start(root, 'https://example.com', false);
  try {
    const page = await fetch(`${at}/`);
    assert.equal(await page.text(), '<html><body><p>note</p></body></html>');
    assert.equal(page.headers.get('content-length'), String(Buffer.byteLength('<html><body><p>note</p></body></html>')));
    assert.equal((await fetch(`${at}/__reload.js`)).status, 404);
    assert.equal((await fetch(`${at}/__reload`)).status, 404);
  } finally {
    server.close();
  }
});

test('--dev injects the reload script into pages, under the base path too, and serves it', async () => {
  const root = tmpDir('nf-reload-on-');
  writeFile(root, 'index.html', '<html><body><p>note</p></body></html>');
  land(root, 'a');
  const { server, at } = await start(root, 'https://example.com/noteflow', true);
  try {
    const get = (rel: string, init: RequestInit = {}): Promise<Response> => fetch(at + rel, { redirect: 'manual', ...init });
    const page = await get('/noteflow/');
    const html = await page.text();
    assert.equal(html, '<html><body><p>note</p><script src="/noteflow/__reload.js" defer></script></body></html>');
    assert.equal(page.headers.get('content-length'), String(Buffer.byteLength(html)));
    const head = await get('/noteflow/', { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(html)));
    assert.equal(await head.text(), '');
    const ranged = await get('/noteflow/', { headers: { range: 'bytes=0-9' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), '<html><bod');

    const script = await get('/noteflow/__reload.js');
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.equal(script.headers.get('cache-control'), 'no-store');
    const client = await script.text();
    assert.match(client, /new EventSource\(/);
    assert.match(client, /location\.reload\(\)/);
    const stream = await get('/noteflow/__reload');
    assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
    await stream.body?.cancel();

    assert.equal(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), '<html><body><p>note</p></body></html>', 'the output on disk stays what the build wrote');
  } finally {
    server.close();
  }
});

test('a missing build-info has no stale CSP hashes to lend a new tree', () => {
  const root = tmpDir('nf-hash-feed-');
  const feed = hashFeed(() => [path.join(root, 'build-info.json')]);
  assert.deepEqual(feed(), { script: [], style: [] });
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ csp: { inlineScriptHashes: [], inlineStyleHashes: ['sha256-b2xkLXN0eWw='] } }));
  feed();
  assert.deepEqual(feed(), { script: [], style: ['sha256-b2xkLXN0eWw='] });
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ csp: { inlineScriptHashes: [], inlineStyleHashes: ['sha256-bmV3LXN0eWxl'] } }));
  assert.deepEqual(feed(), { script: [], style: ['sha256-bmV3LXN0eWxl'] });
  fs.rmSync(path.join(root, 'build-info.json'));
  assert.deepEqual(feed(), { script: [], style: [] });
});

test('every open page hears each landed build exactly once', async () => {
  const root = tmpDir('nf-reload-events-');
  writeFile(root, 'index.html', '<html><body></body></html>');
  land(root, 'a');
  const { server, at } = await start(root, 'https://example.com', true);
  const first = await listen(at);
  const second = await listen(at);
  try {
    assert.deepEqual(first.log, ['retry: 1000\nevent: hello\ndata: {"id":"a"}']);
    assert.deepEqual(second.log, ['retry: 1000\nevent: hello\ndata: {"id":"a"}']);

    land(root, 'b');
    await Promise.all([first.until(2), second.until(2)]);
    assert.deepEqual(first.log[1], 'event: build\ndata: {"id":"b"}');
    assert.deepEqual(second.log[1], 'event: build\ndata: {"id":"b"}');

    land(root, 'b');
    fs.writeFileSync(`${path.join(root, 'build-info.json')}.tmp`, '{ "buildId": ');
    fs.renameSync(`${path.join(root, 'build-info.json')}.tmp`, path.join(root, 'build-info.json'));
    await sleep(1000);
    assert.equal(first.log.length, 2, 'a rewritten file with the same build, or an unreadable one, announces nothing');

    land(root, 'c');
    await first.until(3);
    assert.deepEqual(first.log[2], 'event: build\ndata: {"id":"c"}');
  } finally {
    first.req.destroy();
    second.req.destroy();
    server.close();
  }
});

test('a page reloads by itself and comes back where the reader was', async (t) => {
  const chromium = process.env.MERMAID_CHROMIUM || findChromiumExecutable();
  if (!chromium) return t.skip('no Chromium');
  const scratch = tmpDir('nf-reload-page-');
  const dist = path.join(scratch, 'dist');
  const built = await new Promise<number | null>((resolve) => {
    const p = spawn(process.execPath, ['src/cli/build.ts', '--config', 'site.config.mjs', '--content', path.join(REPO, 'tests/fixtures/content'), '--out', dist, '--manifest', path.join(scratch, 'm.json'), '--skip-mermaid', '--no-link-fetch', '--link-cache', path.join(scratch, 'lc')], { cwd: REPO, stdio: 'ignore', env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' } });
    p.on('exit', resolve);
  });
  assert.equal(built, 0, 'the fixture build');
  const { server, at } = await start(dist, 'https://example.com', true);
  const browser: Browser = await (await import('playwright-core')).chromium.launch({ executablePath: chromium });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const problems: string[] = [];
    page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
    page.on('pageerror', (e) => problems.push(e.message));
    // The longest fixture note, padded below its content so the reader can sit deep inside it.
    const posts = fs.readdirSync(path.join(dist, 'posts')).filter((dir) => fs.existsSync(path.join(dist, 'posts', dir, 'index.html')));
    const post = posts.sort((a, b) => fs.statSync(path.join(dist, 'posts', b, 'index.html')).size - fs.statSync(path.join(dist, 'posts', a, 'index.html')).size)[0];
    const file = path.join(dist, 'posts', post, 'index.html');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('</body>', `${'<p>filler</p>'.repeat(220)}</body>`));
    await page.goto(`${at}/posts/${post}/`, { waitUntil: 'load' });
    await page.evaluate(() => window.scrollTo(0, 1500));
    await sleep(500);
    const before = await page.evaluate(() => window.scrollY);
    assert.ok(before > 800, `the page scrolled (${before})`);

    let loads = 0;
    page.on('load', () => loads++);
    await sleep(1200);
    assert.equal(loads, 0, 'nothing to reload yet');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('</body>', '<p id="after-reload">rebuilt</p></body>'));
    land(dist, 'next');
    await page.locator('#after-reload').waitFor({ timeout: 10_000 });
    assert.equal(loads, 1, 'exactly one reload for one build');
    await page.waitForFunction(() => Math.abs(window.scrollY - 1500) < 120, null, { timeout: 5000 });
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    server.close();
  }
});
