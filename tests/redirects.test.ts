// The redirects table end to end: the rules the config reader and the build
// enforce, the pages written for header-less hosts, the preview server's 301s,
// gen-nginx's blocks, and both ways an old URL reaches its target in a browser.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Server } from 'node:http';
import type { Browser } from 'playwright-core';
import { createStaticServer, redirectLocation, type StaticSite } from '../src/serve/static.ts';
import { redirectsFeed } from '../src/serve/live.ts';
import { loadConfig, type AppConfig } from '../src/core/config.ts';
import { nginxRedirects, resolveRedirects } from '../src/site/redirect.ts';
import type { PrivateItem } from '../src/core/types.ts';
import { NO_CHROMIUM, launchBrowser, openTab, serveSite, violations, type ServedSite } from './browser.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const NOTES = path.join(REPO, 'tests/fixtures/content');
/** articles/post-1.md of the fixture: a public page to point at. */
const POST1 = '/posts/d1b06489';


/** A throwaway project root whose config sets exactly this table. */
function shapeRoot(table: string | null): string {
  const root = tmpDir('nf-redir-shape-');
  const redirects = table === null ? '' : `  redirects: ${table},\n`;
  writeFile(root, 'site.config.mjs', `export default {\n  url: 'https://example.com',\n  siteName: 's',\n${redirects}};\n`);
  fs.mkdirSync(path.join(root, 'notes'));
  return root;
}

/** null when the table loads, else the message that stops the build. */
async function loadsWith(table: string | null): Promise<string | null> {
  try {
    await loadConfig(undefined, undefined, shapeRoot(table));
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

test('a redirects table loads when it is well formed, and so does a config without one', async () => {
  const good = `{ '/old': '/archives', '/notes/intro': '${POST1}', '/away': 'https://elsewhere.example/', '/posts/deadbee0.html': '/tags', '/dir/': '/archives' }`;
  assert.equal(await loadsWith(good), null);
  assert.equal(await loadsWith(null), null, 'no redirects key is fine');
});

test('a malformed table fails the build, naming the config file and the key', async () => {
  const bad: [string, RegExp][] = [
    ["['/a/']", /redirects must be an object/],
    ["{ '/a': 5 }", /redirects\['\/a'\] must be a string/],
    ["{ '/a': '' }", /redirects\['\/a'\] must be a non-empty string/],
    ["{ '/a': 'posts/x' }", /redirects\['\/a'\] "posts\/x" is neither a site path/],
    ["{ '/a': 'http://x.example/' }", /redirects\['\/a'\] "http:\/\/x\.example\/" must be https/],
    ["{ '/a': 'mailto:x@y' }", /must be https:\/\/, or a site path/],
    ["{ '/a': '//x.example/' }", /redirects\['\/a'\] "\/\/x\.example\/" is protocol-relative/],
    ['{ old: "/archives" }', /redirects key "old" must start with \//],
    ["{ '/': '/archives' }", /redirects key "\/" is the site root itself/],
    ["{ '/a//b': '/archives' }", /redirects key "\/a\/\/b" has an empty segment/],
    ["{ '/a/../b': '/archives' }", /redirects key "\/a\/\.\.\/b" may not contain \. or \.\./],
    ["{ '/old.html': '/archives' }", /redirects key "\/old\.html" may not end in \.html/],
    ["{ '/static/x': '/archives' }", /redirects key "\/static\/x" sits in the build's content-addressed file space/],
    ["{ '/assets/x': '/archives' }", /redirects key "\/assets\/x" sits in the build's content-addressed file space/],
    ["{ '/login': '/archives' }", /redirects key "\/login" is a server authentication path/],
    ["{ '/logout': '/archives' }", /redirects key "\/logout" is a server authentication path/],
    ["{ '/a b': '/archives' }", /redirects key "\/a b" carries a character/],
    ["{ '/a?b': '/archives' }", /redirects key "\/a\?b" must be a path/],
    ["{ '/a': '/x?b' }", /redirects\['\/a'\] target "\/x\?b" must be a path/],
    ["{ '/a': '/archives', '/a/': '/tags' }", /redirects '\/a\/' and '\/a' are the same address/],
  ];
  for (const [table, expect] of bad) {
    const msg = await loadsWith(table);
    assert.ok(msg, `${table}: loads`);
    assert.match(msg, /^site\.config\.mjs: /, `${table}: the message names the config file`);
    assert.match(msg, expect, `${table}: the message names the rule`);
  }
});


const unitCfg = (over: Record<string, unknown> = {}): AppConfig =>
  ({ url: 'https://example.com', siteName: 's', postPattern: '/posts/{abbrlink}', ...over }) as unknown as AppConfig;
const unitOutputs = new Map([
  ['index.html', ''],
  ['posts/live1/index.html', ''],
  ['archives/index.html', ''],
  ['tags/index.html', ''],
  ['feed.xml', ''],
]);
const unitPrivate: PrivateItem[] = [
  { kind: 'page', absPath: '/x/private/accounts.md', relPath: 'private/accounts', title: 'Private accounts', abbrlink: '33ee67f2' },
];

suite('resolveRedirects: every target is checked against what the build writes', () => {
  const TABLE = {
    '/old': '/posts/live1',
    '/away': 'https://elsewhere.example/',
    '/home': '/',
    '/posts/dead1234.html': '/tags',
  };

  test('site paths, https URLs, the home page and legacy keys resolve; the base path is applied', () => {
    const entries = resolveRedirects(unitCfg({ url: 'https://example.com/noteflow', redirects: TABLE }), unitOutputs, [], unitPrivate);
    assert.deepEqual(entries.get('/old'), { key: '/old', outRel: 'old/index.html', target: '/noteflow/posts/live1', absolute: false });
    assert.deepEqual(entries.get('/away'), { key: '/away', outRel: 'away/index.html', target: 'https://elsewhere.example/', absolute: true });
    assert.deepEqual(entries.get('/home'), { key: '/home', outRel: 'home/index.html', target: '/noteflow/', absolute: false }, 'the site root is a target like any other');
    assert.deepEqual(entries.get('/posts/dead1234.html'), { key: '/posts/dead1234.html', outRel: 'posts/dead1234.html/index.html', target: '/noteflow/tags', absolute: false });
    assert.deepEqual(
      resolveRedirects(unitCfg({ redirects: TABLE }), unitOutputs, [], unitPrivate).get('/old'),
      { key: '/old', outRel: 'old/index.html', target: '/posts/live1', absolute: false },
      'no base path: the target is the site path as written',
    );
  });

  test('an attachment of the build is a target too — through the asset list, not the outputs', () => {
    assert.throws(() => resolveRedirects(unitCfg({ redirects: { '/pic': '/assets/abc12345/pic.png' } }), unitOutputs, [], unitPrivate), /neither an absolute https URL nor/);
    const ok = resolveRedirects(unitCfg({ redirects: { '/pic': '/assets/abc12345/pic.png' } }), unitOutputs, ['assets/abc12345/pic.png'], unitPrivate);
    assert.equal(ok.get('/pic')?.target, '/assets/abc12345/pic.png');
  });

  test('a target nobody writes, a private target, a chain and a taken key each stop the build', () => {
    const throws = (table: Record<string, string>, expect: RegExp, what: string): void => {
      assert.throws(() => resolveRedirects(unitCfg({ redirects: table }), unitOutputs, [], unitPrivate), expect, what);
    };
    throws({ '/old': '/gone' }, /neither an absolute https URL nor a page or file this build writes/, 'a 404 target');
    throws({ '/old': '/private/accounts' }, /points at a private page/, 'a private path target');
    throws({ '/old': '/posts/33ee67f2' }, /points at a private page/, 'a private abbrlink target');
    throws({ '/private/accounts': '/archives' }, /names a private page/, 'a private key');
    throws({ '/a': '/b/', '/b': '/archives' }, /itself a redirect key/, 'a chain, also through a trailing slash');
    throws({ '/archives': POST1 }, /already answers that address/, 'a key that is an existing page');
    throws({ '/feed.xml': POST1 }, /already answers that address/, 'a key that is an existing file');
  });

  test('a site-path value that repeats the base path is refused with the reason', () => {
    assert.throws(
      () => resolveRedirects(unitCfg({ url: 'https://example.com/noteflow', redirects: { '/old': '/noteflow' + POST1 } }), unitOutputs, [], unitPrivate),
      /repeats the base path \/noteflow/,
    );
  });
});


let content: string;
let manifestSeq = 0;

function writeConfig(name: string, redirects: string, over: Record<string, string> = {}): string {
  const dir = tmpDir('nf-redir-cfg-');
  const fields = Object.entries({ url: "'https://example.com'", siteName: "'redirects test'", ...over })
    .map(([k, v]) => `  ${k}: ${v},\n`)
    .join('');
  return writeFile(dir, name, `export default {\n${fields}  redirects: ${redirects},\n};\n`);
}

/** A real build of the fixture tree under this table, offline. */
function build(config: string, out: string): Promise<{ status: number | null; stderr: string }> {
  const manifest = path.join(tmpDir('nf-redir-manifest-'), `${manifestSeq++}.json`);
  return new Promise((resolve) => {
    const p = spawn(
      process.execPath,
      ['src/cli/build.ts', '--config', config, '--content', content, '--out', out, '--manifest', manifest, '--skip-mermaid', '--no-link-fetch', '--link-cache', tmpDir('nf-redir-links-')],
      { cwd: REPO, env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' } },
    );
    let stderr = '';
    p.stderr.on('data', (d: Buffer) => (stderr += d));
    p.on('error', () => resolve({ status: null, stderr }));
    p.on('close', (code) => resolve({ status: code ?? 1, stderr }));
  });
}

const GOOD = `{
    '/posts/0a1b2c3d': '${POST1}',
    '/old-notes': '/archives',
    '/away': 'https://elsewhere.example/',
    '/posts/deadbee0.html': '/tags',
  }`;

suite('the build', () => {
  before(() => {
    content = tmpDir('nf-redir-content-');
    fs.cpSync(NOTES, content, { recursive: true });
  });

  test('writes a forwarding page per key plus redirects.json, and the audit passes', async () => {
    const out = tmpDir('nf-redir-dist-');
    const r = await build(writeConfig('good.config.mjs', GOOD), out);
    assert.equal(r.status, 0, `the build failed:\n${r.stderr}`);

    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'redirects.json'), 'utf8')), {
      '/away': 'https://elsewhere.example/',
      '/old-notes': '/archives',
      '/posts/0a1b2c3d': POST1,
      '/posts/deadbee0.html': '/tags',
    }, 'keys sorted, targets as emitted');

    const page = fs.readFileSync(path.join(out, 'posts/0a1b2c3d/index.html'), 'utf8');
    assert.match(page, /<meta http-equiv="refresh" content="0; url=\/posts\/d1b06489">/);
    assert.match(page, /<meta name="robots" content="noindex">/);
    assert.match(page, new RegExp(`<link rel="canonical" href="https://example\\.com${POST1}">`));
    assert.match(page, new RegExp(`<a href="${POST1}">${POST1}</a>`), 'a plain link for browsers that ignore the refresh');
    assert.ok(!page.includes('<script') && !page.includes('style=') && !/\son\w+=/.test(page), 'no script, style or handler: nothing for the CSP to cover');

    const away = fs.readFileSync(path.join(out, 'away/index.html'), 'utf8');
    assert.match(away, /content="0; url=https:\/\/elsewhere\.example\/"/);
    assert.match(away, /rel="canonical" href="https:\/\/elsewhere\.example\/"/);
    assert.match(away, /<a href="https:\/\/elsewhere\.example\/" target="_blank" rel="noopener noreferrer">/, 'the off-site link follows the link policy');

    assert.ok(fs.existsSync(path.join(out, 'old-notes/index.html')), 'a directory-shaped key gets a directory-shaped page');
    assert.ok(fs.existsSync(path.join(out, 'posts/deadbee0.html/index.html')), 'a legacy .html key keeps its page next to the posts');
  });

  test('a base-path build carries the base in every URL, meta CSP included', async () => {
    const out = tmpDir('nf-redir-basedist-');
    const config = writeConfig('base.config.mjs', `{ '/old': '${POST1}' }`, { url: "'https://example.com/noteflow'", cspMeta: 'true' });
    const r = await build(config, out);
    assert.equal(r.status, 0, `the build failed:\n${r.stderr}`);
    const page = fs.readFileSync(path.join(out, 'old/index.html'), 'utf8');
    assert.match(page, /content="0; url=\/noteflow\/posts\/d1b06489">/);
    assert.match(page, /href="\/noteflow\/posts\/d1b06489">\/noteflow\/posts\/d1b06489<\/a>/);
    assert.match(page, /rel="canonical" href="https:\/\/example\.com\/noteflow\/posts\/d1b06489">/);
    assert.match(page, /<meta http-equiv="Content-Security-Policy" content="/, 'the meta CSP is filled in');
    assert.ok(!page.includes('__NOTEFLOW_CSP__'), 'no placeholder survives');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'redirects.json'), 'utf8')), { '/old': '/noteflow' + POST1 });
  });

  test('a table the outputs cannot answer fails the build before anything is written', async () => {
    const cases: [string, string, RegExp][] = [
      ["{ '/old': '/gone' }", 'missing-target', /neither an absolute https URL nor a page or file this build writes/],
      ["{ '/archives': '/tags' }", 'taken-key', /already answers that address/],
      ["{ '/a': '/b', '/b': '/archives' }", 'chain', /itself a redirect key/],
      ["{ '/old': '/private/accounts' }", 'private-target', /points at a private page/],
    ];
    for (const [table, name, expect] of cases) {
      const out = tmpDir(`nf-redir-bad-${name}-`);
      const r = await build(writeConfig(`${name}.config.mjs`, table), out);
      assert.notEqual(r.status, 0, `${name}: the build must fail`);
      assert.match(r.stderr, expect, `${name}: the message names the rule`);
      assert.ok(!fs.existsSync(path.join(out, 'redirects.json')), `${name}: nothing was written`);
    }
  });
});


let clock = Date.now();
/** Rewrite with an mtime no earlier rewrite used: the feed keys on mtime alone.
 *  Pass Date objects (ms), not a raw number: `utimesSync` reads a number as
 *  seconds, and an out-of-range value (year ~58,000) is clamped by ext4 on CI,
 *  giving every rewrite the same mtime. */
function rewrite(file: string, body: string): void {
  clock += 60_000;
  fs.writeFileSync(file, body);
  const when = new Date(clock);
  fs.utimesSync(file, when, when);
}

suite('the preview server', () => {
  let root: string;
  let tableFile: string;
  let server: Server;
  let at: string;
  const TABLE = {
    '/old': POST1,
    '/away': 'https://elsewhere.example/',
    '/posts/deadbee0.html': '/tags',
  };

  const serveOn = async (url: string): Promise<{ server: Server; at: string }> => {
    const cfg: AppConfig = await loadConfig(path.join(REPO, 'site.config.mjs'));
    const site: StaticSite = {
      root,
      realRoot: root,
      config: async () => ({ ...cfg, url }),
      cspHashes: () => ({ script: [], style: [] }),
      redirects: redirectsFeed(() => tableFile),
    };
    const server = createStaticServer(site);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, at: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
  };
  const get = (rel: string): Promise<Response> => fetch(at + rel, { redirect: 'manual' });

  before(async () => {
    root = tmpDir('nf-redir-serve-');
    writeFile(root, 'redirects.json', JSON.stringify(TABLE, null, 2) + '\n');
    writeFile(root, 'old/index.html', '<p>moved</p>');
    tableFile = path.join(root, 'redirects.json');
    const first = await serveOn('https://example.com');
    server = first.server;
    at = first.at;
  });

  after(() => server.close());

  test('a key answers 301 with the query kept, for a site path and for an absolute target', async () => {
    assert.equal((await get('/old?utm=1')).headers.get('location'), POST1 + '?utm=1');
    assert.equal((await get('/old/')).headers.get('location'), POST1, 'a trailing slash is the same address');
    assert.equal((await get('/away')).headers.get('location'), 'https://elsewhere.example/');
    assert.equal((await get('/away?x=2')).headers.get('location'), 'https://elsewhere.example/?x=2');
  });

  test('a legacy .html key is answered from the table, ahead of the built-in post redirect', async () => {
    const res = await get('/posts/deadbee0.html?a=b');
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/tags?a=b', 'the table wins over /posts/<id> rewriting');
    const builtin = await get('/posts/d1b06489.html');
    assert.equal(builtin.headers.get('location'), POST1, 'a URL the table does not name still gets only the built-in post redirect');
  });

  test('a base-path site redirects under its base, as the real host does', async () => {
    rewrite(tableFile, JSON.stringify({ '/old': '/noteflow' + POST1 }) + '\n');
    const base = await serveOn('https://example.com/noteflow');
    try {
      const there = (rel: string): Promise<Response> => fetch(base.at + rel, { redirect: 'manual' });
      assert.equal((await there('/noteflow/old?x=1')).headers.get('location'), '/noteflow' + POST1 + '?x=1');
      assert.equal((await there('/old')).status, 404, 'outside the base path');
    } finally {
      base.server.close();
    }
  });

  test('a rewritten redirects.json is picked up without a restart; a broken one keeps the last good', async () => {
    rewrite(tableFile, JSON.stringify({ '/old': '/archives' }) + '\n');
    assert.equal((await get('/old')).headers.get('location'), '/archives');
    rewrite(tableFile, '{ half-written');
    assert.equal((await get('/old')).headers.get('location'), '/archives', 'a half-written table keeps the last good redirects');
    rewrite(tableFile, JSON.stringify({ '/old': 5 }) + '\n');
    assert.equal((await get('/old')).headers.get('location'), '/archives', 'a non-string target is not served either');
    rewrite(tableFile, JSON.stringify({}) + '\n');
    const page = await get('/old');
    assert.equal(page.status, 200, 'an emptied table serves the page the build wrote');
    assert.equal(await page.text(), '<p>moved</p>', '… which is the forwarding page');
  });

  test('redirectLocation is pure: decode, trailing slash, query joining, empty table', () => {
    const table = new Map(Object.entries({ '/中文/旧': '/archives' }));
    assert.equal(redirectLocation(table, '/%E4%B8%AD%E6%96%87/%E6%97%A7', ''), '/archives', 'a request is decoded before it is matched');
    assert.equal(redirectLocation(new Map([['/old', 'https://x.example/?a=1']]), '/old', '?b=2'), 'https://x.example/?a=1&b=2', 'a target query is joined, not doubled');
    assert.equal(redirectLocation(table, '/archives', '?q=1'), null);
    assert.equal(redirectLocation(new Map(), '/old', ''), null);
  });
});


suite('gen-nginx', () => {
  const manifest = (): string =>
    writeFile(tmpDir('nf-redir-ng-'), 'manifest.json', JSON.stringify({ buildId: 't', csp: { inlineScriptHashes: ['sha256-Xe2bWRTrapNn7TEBWMFF7YYIGoZhrxmfjX8SRQgn4LU='], inlineStyleHashes: [] } }));
  const run = (args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> => {
    const p = spawn(process.execPath, ['src/cli/gen-nginx.ts', ...args], { cwd: REPO });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d: Buffer) => (stdout += d));
    p.stderr.on('data', (d: Buffer) => (stderr += d));
    return new Promise((resolve) => p.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr })));
  };
  const config = (): string =>
    writeConfig('nginx.config.mjs', `{ '/old': '${POST1}', '/away': 'https://elsewhere.example/' }`);

  test('nginxRedirects: exact-match locations, the query kept, absolute targets unchanged', () => {
    const conf = nginxRedirects({ '/away': 'https://elsewhere.example/', '/old': POST1 });
    assert.match(conf, /location = \/old \{\n    return 301 \/posts\/d1b06489\$is_args\$args;\n    include snippets\/security-headers\.conf;\n\}/);
    assert.match(conf, /location = \/away \{\n    return 301 https:\/\/elsewhere\.example\/;\n/);
    assert.equal(nginxRedirects(undefined).includes('location'), false, 'no table, no locations');
  });

  test('nginxRedirects: a site under a base path redirects inside it', () => {
    const conf = nginxRedirects({ '/away': 'https://elsewhere.example/', '/old': POST1 }, '/noteflow');
    assert.match(conf, /location = \/noteflow\/old \{\n    return 301 \/noteflow\/posts\/d1b06489\$is_args\$args;\n/);
    assert.match(conf, /location = \/noteflow\/away \{\n    return 301 https:\/\/elsewhere\.example\/;\n/);
  });

  test('--redirects-out writes the block to a file; without it both blocks reach stdout with a marker', async () => {
    const out = path.join(tmpDir('nf-redir-ng-'), 'redirects.conf');
    const r = await run(['--config', config(), '--out', path.join(path.dirname(out), 'headers.conf'), '--redirects-out', out, manifest()]);
    assert.equal(r.status, 0, r.stderr);
    const file = fs.readFileSync(out, 'utf8');
    assert.match(file, /location = \/old \{/);
    assert.match(file, /return 301 https:\/\/elsewhere\.example\/;/);

    const both = await run(['--config', config(), manifest()]);
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /add_header Strict-Transport-Security/, 'the security block is still there');
    assert.match(both.stdout, /^# redirect table \(redirects\{\} from the config\)/m, 'a marker separates the blocks');
    assert.match(both.stdout, /location = \/old \{/);
  });

  test('the header comment names a repo-relative manifest, never a machine-local absolute path', async () => {
    const local = await run(['--config', config(), manifest()]);
    assert.equal(local.status, 0, local.stderr);
    assert.match(local.stdout, /^# Generated by src\/cli\/gen-nginx\.ts from \.build-manifest\.json \(buildId t\)/m);

    const inside = path.join(REPO, '.build-manifest.test.json');
    fs.writeFileSync(inside, fs.readFileSync(manifest()));
    try {
      const rel = await run(['--config', config(), inside]);
      assert.equal(rel.status, 0, rel.stderr);
      assert.match(rel.stdout, /^# Generated by src\/cli\/gen-nginx\.ts from \.build-manifest\.test\.json \(buildId t\)/m);
      assert.ok(!rel.stdout.split('\n')[0].includes(REPO), 'the comment must not carry the checkout path');
    } finally {
      fs.rmSync(inside, { force: true });
    }
  });
});


suite('redirects in a real browser', { skip: NO_CHROMIUM }, () => {
  let site: ServedSite;
  let browser: Browser;
  /** A host with no redirect engine: the meta refresh path. */
  let plainAt: string;
  let plainServer: Server;

  before(async () => {
    const copy = tmpDir('nf-redir-browser-content-');
    fs.cpSync(NOTES, copy, { recursive: true });
    const config = writeConfig('browser.config.mjs', `{ '/posts/0a1b2c3d': '${POST1}', '/old-notes': '/archives' }`);
    site = await serveSite(copy, config);
    browser = await launchBrowser();

    const dist = site.dist;
    const MIME: Record<string, string> = {
      '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
      '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
    };
    plainServer = http.createServer((req, res) => {
      let p: string;
      try {
        p = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
      } catch {
        p = '/';
      }
      // A static host with no redirect engine: files and directory indexes only.
      const candidates = p.endsWith('/') ? [p + 'index.html'] : [p, p + '/index.html'];
      let abs = candidates.map((c) => path.join(dist, c)).find((a) => fs.existsSync(a) && fs.statSync(a).isFile());
      if (!abs && p === '/favicon.ico') {
        abs = fs.readdirSync(path.join(dist, 'static/img')).map((f) => path.join(dist, 'static/img', f))
          .find((a) => path.basename(a).startsWith('favicon.'));
      }
      if (abs) {
        res.setHeader('Content-Type', MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream');
        res.end(fs.readFileSync(abs));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>((resolve) => plainServer.listen(0, '127.0.0.1', resolve));
    plainAt = `http://127.0.0.1:${(plainServer.address() as net.AddressInfo).port}`;
  });

  after(async () => {
    await browser?.close();
    site?.stop();
    plainServer?.close();
    cleanupTmpDirs();
  });

  test('an old URL lands on the new page through the preview server\'s 301', async () => {
    const tab = await openTab(browser);
    await tab.page.goto(site.base + '/posts/0a1b2c3d');
    assert.match(tab.page.url(), new RegExp(POST1 + '$'), 'the address bar shows the new URL');
    assert.match(await tab.page.title(), /Post 1/);
    assert.deepEqual(await violations(tab.page), [], 'the CSP is never relaxed');
    assert.deepEqual(tab.errors, []);
  });

  test('a plain static host forwards the reader through the meta refresh page', async () => {
    const tab = await openTab(browser);
    await tab.page.goto(plainAt + '/old-notes/').catch(() => undefined);
    await tab.page.waitForFunction(() => document.title.includes('Archives'), { timeout: 5000 });
    assert.match(tab.page.url(), /\/archives$/);
    assert.deepEqual(await violations(tab.page), []);
    assert.deepEqual(tab.errors, []);
  });
});
