// The derived cache (src/build/derived-cache.ts): what the build computes from
// finished output — the audit of one file, a page's search documents — is kept
// from one build to the next under a hash of everything it depends on, and is
// never trusted beyond that.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, readOut, tmpDir, writeFile } from './helpers.ts';
import { runAuditDetailed, type AuditInput } from '../src/build/audit.ts';
import { DerivedCache } from '../src/build/derived-cache.ts';
import { buildSearchIndex } from '../src/render/search-index.ts';
import { PandocServer, pandocVersion } from '../src/render/pandoc.ts';
import { loadConfig, type AppConfig } from '../src/core/config.ts';
import type { Page, PrivateItem } from '../src/core/types.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');

// ---- the audit ---------------------------------------------------------------

const SECRET = 'Secret plan for the merger';
const PAGE = 'posts/aaaa1111/index.html';

/** An output tree with one finding of every kind the audit knows. */
function tree(): string {
  const dist = tmpDir('derived-dist-');
  const files: Record<string, string> = {
    '.env': 'TOKEN=x',
    '.git/config': '[core]',
    'notes.md': 'source',
    'sort.txt': 'a\nb\n',
    'posts/.hidden.html': '<p>draft</p>',
    'assets/zzzz9999/pic.png': 'png',
    'assets/aaaa1111/pic.png': 'png',
    'robots.txt': 'User-agent: *',
    'build-info.json': '{"buildId":"x"}',
    'static/search-index.json': JSON.stringify({ v: 1, docs: [{ t: SECRET, x: 'prose quoting /posts/deadbeef' }] }),
    'feed.xml': `<feed><channel><title>Site</title><item><title>${SECRET}</title><link>/vault/secret-plan/</link></item></channel></feed>`,
    'index.html':
      '<html><head><style>.a{color:red}</style></head><body><p style="color:blue">x</p><p style="color:red">y</p>' +
      '<script>console.log(1)</script><button onclick="go()">go</button>' +
      '<a href="https://example.org" target="_blank" rel="noopener noreferrer">off-site</a><a href="/noteflow/posts/aaaa1111/">on-site</a>' +
      '<a href="/noteflow/posts/aaaa1111/?p=1#top">resolved, with a query and a fragment</a><a href="/noteflow/">the home directory</a></body></html>',
    [PAGE]:
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="__NOTEFLOW_CSP__"><style>@import url(x);</style></head><body>' +
      '<a href="javascript:alert(1)">x</a><a href="javascript:alert(1)">y</a>' +
      '<img src="//cdn.example.com/a.png"><a href="/missing-page/">m</a><a href="/noteflow/nope/">n</a>' +
      '<a href="https://example.org">off-site without target</a><a href="/noteflow/posts/aaaa1111/" target="_blank">internal with target</a>' +
      '<iframe src="https://evil.example/player"></iframe>' +
      '<button onclick="javascript:alert(1)">bad</button><button onclick="ok()">ok</button>' +
      '<p style="background:url(x.png)">s</p><p style="color:red">fine</p>' +
      '<script src="/noteflow/static/a.js">run()</script><script>  </script><script>/*BLOG_THEME_INIT*/</script><script>let ok = () => 1</script>' +
      '<p>see /home/alice/notes for the details</p><p>{% raw %} is a tag</p>' +
      '<pre><code>/home/alice/notes {% raw %} onclick="x()" style="background:url(1)"</code></pre>' +
      '<a href="/vault/secret-plan.html">old link</a><h2 class="card-title">Secret plan for the merger</h2>' +
      '</body></html>',
  };
  for (const [rel, content] of Object.entries(files)) writeFile(dist, rel, content);
  return dist;
}

const URL = 'https://example.com/noteflow';
const page = (abbrlink: string): Page => ({ abbrlink } as Page);
const privatePage = (relPath: string, title: string): PrivateItem => ({ kind: 'page', absPath: '', relPath, title, abbrlink: 'deadbeef' });

/** What must not differ between an audit that kept results and one that computed all of them. */
const outcome = (r: ReturnType<typeof runAuditDetailed>) => ({
  findings: r.findings,
  inlineStyles: r.inlineStyles,
  inlineScripts: r.inlineScripts,
  inlineHandlers: r.inlineHandlers,
});

/** The key an output file's audit result is kept under. */
const keyOf = (dist: string, rel: string): string =>
  crypto.createHash('sha256').update(rel).update('\0').update(fs.readFileSync(path.join(dist, rel))).digest('hex');

const isString = (x: unknown): x is string => typeof x === 'string';
const isNumber = (x: unknown): x is number => typeof x === 'number';

const forbidden = /file that must not be published/;
/** Every kind of finding, in the order the audit reports them. */
const EXPECTED: [string, RegExp][] = [
  ['.env', forbidden], ['.git/config', forbidden], ['notes.md', forbidden], ['posts/.hidden.html', forbidden], ['sort.txt', forbidden],
  // Then each document in turn: its probes, its markup, its dead links.
  ['feed.xml', /probe \(path\)/], ['feed.xml', /probe \(title\)/],
  [PAGE, /probe \(path\)/], [PAGE, /probe \(title\)/],
  [PAGE, /meta CSP placeholder/],
  [PAGE, /<style> block fetches/],
  [PAGE, /<a> uses a dangerous scheme: javascript:alert\(1\)$/],
  [PAGE, /protocol-relative URL/],
  [PAGE, /lacks the site's base path: \/missing-page\//],
  [PAGE, /off-site link must open a new tab/],
  [PAGE, /internal link must stay in the current tab/],
  [PAGE, /iframe points to an unauthorized origin/],
  [PAGE, /event handler with a script URL/],
  [PAGE, /style attribute fetches/],
  [PAGE, /script with src must have an empty body/],
  [PAGE, /empty inline script/],
  [PAGE, /theme init script was not replaced/],
  [PAGE, /absolute local path/],
  [PAGE, /unconverted template tag/],
  [PAGE, /lacks the site's base path: \/vault\/secret-plan\.html/],
  [PAGE, /nonexistent file: \/noteflow\/nope\//],
  ['static/search-index.json', /probe \(path\)/], ['static/search-index.json', /probe \(title\)/],
  ['assets/zzzz9999/pic.png', /attachment cannot be traced back/],
];

let cfg: AppConfig;
test.before(async () => {
  cfg = await loadConfig(path.join(REPO, 'site.config.mjs'));
});

const fullTree = (): AuditInput => ({ dist: tree(), pages: [page('aaaa1111')], privateItems: [privatePage('vault/secret-plan', SECRET)], cfg: { ...cfg, url: URL, cspMeta: true } });

function store(dir: string, version = 'v1', opts: { read?: boolean; write?: boolean } = {}): DerivedCache {
  return new DerivedCache({ dir, profile: [URL, '/notes'], version, read: true, write: true, ...opts });
}
const storeFile = (dir: string): string => {
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1, 'one store per site');
  return path.join(dir, names[0]);
};
const auditEntries = (file: string): Record<string, string> => (JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: { audit: Record<string, string> } }).entries.audit;

/** A store written by one passing audit of `input`. */
function filled(input: AuditInput): { dir: string; file: string } {
  const dir = tmpDir('derived-store-');
  const memo = store(dir);
  runAuditDetailed({ ...input, memo });
  memo.flush();
  return { dir, file: storeFile(dir) };
}

test('the audit reports every kind of finding in its order, and with kept results it reports exactly the same', () => {
  const input = fullTree();
  const full = runAuditDetailed(input);
  assert.equal(full.findings.length, EXPECTED.length, full.findings.map((f) => `${f.file}: ${f.msg}`).join('\n'));
  for (const [i, [file, msg]] of EXPECTED.entries()) {
    assert.equal(full.findings[i].file, file, `finding ${i}`);
    assert.match(full.findings[i].msg, msg, `finding ${i}`);
  }
  assert.deepEqual(full.inlineStyles, ['.a{color:red}', 'color:blue', 'color:red']);
  assert.deepEqual(full.inlineScripts, ['console.log(1)', '/*BLOG_THEME_INIT*/', 'let ok = () => 1']);
  assert.deepEqual(full.inlineHandlers, ['go()', 'ok()']);
  assert.equal(full.reused, 0);
  assert.ok(full.parsed >= 5);

  const { dir } = filled(input);
  const warm = runAuditDetailed({ ...input, memo: store(dir) });
  assert.deepEqual(outcome(warm), outcome(full));
  assert.equal(warm.reused, warm.parsed, 'the next build takes every parsed file from the one before');
});

test('a file whose bytes changed is audited again, and what it gained is reported', () => {
  const input = fullTree();
  const full = runAuditDetailed(input);
  const { dir } = filled(input);
  fs.appendFileSync(path.join(input.dist, PAGE), '<a href="/noteflow/nowhere/">new</a>');
  const again = runAuditDetailed({ ...input, memo: store(dir) });
  const gained = again.findings.filter((f) => !full.findings.some((g) => g.file === f.file && g.msg === f.msg));
  assert.deepEqual(gained, [{ file: PAGE, msg: 'internal link points to a nonexistent file: /noteflow/nowhere/' }]);
  assert.equal(again.reused, again.parsed - 1);
});

test('whether a link still resolves is decided on every build, against the tree as it is: the document is not parsed again for it', () => {
  const dist = tmpDir('derived-dist-');
  writeFile(dist, PAGE, '<html><body><a href="/noteflow/gone/">g</a></body></html>');
  // The link carries the site's base path; the file sits without it.
  const input: AuditInput = { dist, pages: [page('aaaa1111')], privateItems: [], cfg: { ...cfg, url: URL } };
  assert.deepEqual(runAuditDetailed(input).findings, [{ file: PAGE, msg: 'internal link points to a nonexistent file: /noteflow/gone/' }]);
  const { dir } = filled(input);

  writeFile(dist, 'gone/index.html', '<html><body><h1>Palmtree hammer initiative</h1></body></html>');
  const resolved = runAuditDetailed({ ...input, memo: store(dir) });
  assert.deepEqual(resolved.findings, []);
  assert.equal(resolved.reused, resolved.parsed - 1, 'the new document alone is parsed');

  // What a kept result does depend on is a new context: a private note added since…
  const sealed = runAuditDetailed({ ...input, privateItems: [privatePage('vault/palmtree', 'Palmtree hammer initiative')], memo: store(dir) });
  assert.equal(sealed.reused, 0);
  assert.deepEqual(sealed.findings.map((f) => f.msg), ['private content probe (title) found in output']);
  // … and the site's address, which every URL is checked against.
  const moved = runAuditDetailed({ ...input, cfg: { ...cfg, url: 'https://example.com' }, memo: store(dir) });
  assert.equal(moved.reused, 0);
  assert.deepEqual(moved.findings.map((f) => f.msg), ['internal link points to a nonexistent file: /noteflow/gone/']);
});

test('a change under src/, or a store that cannot be trusted, starts over', () => {
  const input = fullTree();
  const full = runAuditDetailed(input);
  const { dir, file } = filled(input);
  const intact = fs.readFileSync(file, 'utf8');
  assert.equal(Object.keys(auditEntries(file)).length, full.parsed, 'one entry per parsed file');
  assert.equal(runAuditDetailed({ ...input, memo: store(dir, 'v2') }).reused, 0, 'the store carries a hash of src/: other code, other results');

  // Not JSON.
  fs.writeFileSync(file, '{not json');
  const lost = runAuditDetailed({ ...input, memo: store(dir) });
  assert.equal(lost.reused, 0);
  assert.deepEqual(outcome(lost), outcome(full));

  // The right shape, but another file's result.
  const parsed = JSON.parse(intact) as { entries: { audit: Record<string, string>; page: Record<string, string> } };
  const swapped = { ...parsed, entries: { ...parsed.entries, audit: { ...parsed.entries.audit, [keyOf(input.dist, PAGE)]: parsed.entries.audit[keyOf(input.dist, 'feed.xml')] } } };
  fs.writeFileSync(file, JSON.stringify(swapped));
  const distrusted = runAuditDetailed({ ...input, memo: store(dir) });
  assert.equal(distrusted.reused, distrusted.parsed - 1, 'that file is audited again');
  assert.deepEqual(outcome(distrusted), outcome(full));
});

test('read-only use leaves the store as it is: --check takes what is there and adds nothing', () => {
  const input = fullTree();
  const { dir, file } = filled(input);
  const before = fs.readFileSync(file);
  fs.appendFileSync(path.join(input.dist, PAGE), ' ');

  const check = store(dir, 'v1', { write: false });
  assert.equal(runAuditDetailed({ ...input, memo: check }).reused, runAuditDetailed(input).parsed - 1, 'the touched file is audited, the rest is taken');
  check.flush();
  assert.deepEqual(fs.readFileSync(file), before, 'nothing is written');
  assert.equal(runAuditDetailed({ ...input, memo: store(dir) }).reused, runAuditDetailed(input).parsed - 1, 'so the next build audits that file again');
  assert.equal(runAuditDetailed({ ...input, memo: store(dir, 'v1', { read: false }) }).reused, 0, '--no-render-cache reads nothing');
});

test('flush forgets what the build did not use, and a value outside its shape is computed again', () => {
  const dir = tmpDir('derived-store-');
  const first = store(dir);
  assert.equal(first.remember('page', 'a', isString, () => 'A'), 'A');
  assert.equal(first.remember('page', 'b', isString, () => 'B'), 'B');
  first.flush();

  const second = store(dir);
  assert.equal(second.remember('page', 'a', isString, () => 'again'), 'A');
  assert.equal(second.remember('page', 'a', isNumber, () => 1), 1, 'not the shape asked for');
  second.flush();

  const third = store(dir);
  assert.equal(third.remember('page', 'a', isNumber, () => 0), 1, 'what was computed is what is kept');
  assert.equal(third.remember('page', 'b', isString, () => 'again'), 'again', 'b was not used by the build before');
});

// ---- search ------------------------------------------------------------------

function noteOf(fields: Partial<Page> = {}): Page {
  return {
    title: 'Note',
    relPath: 'dir/note.md',
    href: '/posts/a0000001',
    tags: ['docker'],
    date: '2026-01-02',
    description: 'What it says.',
    summary: null,
    html: '<p>梯度 gradient descent, 一步一步.</p><h2 id="s">Setup</h2><p>Install docker first.</p>',
    ...fields,
  } as Page;
}

test("a page's search documents are kept under a hash of everything they are computed from", () => {
  const pages = [noteOf(), noteOf({ title: 'Other', relPath: 'other.md', href: '/posts/a0000002', tags: [] })];
  const dirsOf = (): string[] => ['技术笔记'];
  const plain = (ps: Page[]): string => JSON.stringify(buildSearchIndex(ps, { dirsOf }));
  const expected = plain(pages);
  assert.ok(expected.includes('梯度') && expected.includes('docker') && expected.includes('Setup'), 'the fixture has sections, tags and CJK text');

  const dir = tmpDir('derived-store-');
  const first = store(dir);
  assert.equal(JSON.stringify(buildSearchIndex(pages, { dirsOf, memo: first.of('page') })), expected);
  first.flush();
  assert.equal(JSON.stringify(buildSearchIndex(pages, { dirsOf, memo: store(dir).of('page') })), expected, 'the next build finds them');

  // Each input on its own: changed, the documents change — and are what a build without the memo produces.
  const changes: Partial<Page>[] = [
    { title: 'Renamed' },
    { relPath: 'dir/renamed.md' },
    { href: '/posts/b0000001' },
    { tags: ['k8s'] },
    { date: '2025-12-31' },
    { description: 'Another lead.' },
    { summary: '> quoted lead' },
    { html: '<p>changed</p>' },
  ];
  for (const change of changes) {
    const moved = [{ ...pages[0], ...change } as Page, pages[1]];
    const kept = JSON.stringify(buildSearchIndex(moved, { dirsOf, memo: store(dir).of('page') }));
    assert.equal(kept, plain(moved), `with ${Object.keys(change).join()}`);
    assert.notEqual(kept, expected, `with ${Object.keys(change).join()}: the input is part of the key`);
  }

  // The directory titles are the one input that is not the page's own.
  const elsewhere = JSON.stringify(buildSearchIndex(pages, { dirsOf: () => ['Elsewhere'], memo: store(dir).of('page') }));
  assert.equal(elsewhere, JSON.stringify(buildSearchIndex(pages, { dirsOf: () => ['Elsewhere'] })));
  assert.notEqual(elsewhere, expected);
});

// ---- the build ---------------------------------------------------------------

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

function run(script: string, args: string[]): Result {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' },
  });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function site(dir: string): { profile: string; content: string; out: string; cache: string; manifest: string; links: string } {
  const s = { profile: path.join(dir, 'site.config.mjs'), content: path.join(dir, 'notes'), out: path.join(dir, 'out'), cache: path.join(dir, 'cache'), manifest: path.join(dir, 'manifest.json'), links: path.join(dir, 'links') };
  fs.writeFileSync(
    s.profile,
    `export default { url: 'https://example.com/site', siteName: 't', lang: 'en', contentDir: ${JSON.stringify(s.content)},` +
      ` outDir: ${JSON.stringify(s.out)}, themeDir: 'themes/default', cacheDir: ${JSON.stringify(s.cache)},` +
      ` manifestFile: ${JSON.stringify(s.manifest)}, postPattern: '/posts/{abbrlink}' };\n`,
  );
  return s;
}

/** With its date: a note without one has a date written in by the first build, which is not what these builds are about. */
const note = (title: string, abbr: string, body: string, date: string): string =>
  `---\ntitle: ${JSON.stringify(title)}\nabbrlink: "${abbr}"\ndate: ${date}\n---\n\n${body}\n`;

/** The same site with its own output and caches: a build to compare against, sharing no store. */
function twin(s: ReturnType<typeof site>, dir: string): ReturnType<typeof site> {
  const t = { ...s, profile: path.join(dir, 'site.config.mjs'), out: path.join(dir, 'out'), cache: path.join(dir, 'cache'), manifest: path.join(dir, 'manifest.json'), links: path.join(dir, 'links') };
  const text = fs.readFileSync(s.profile, 'utf8');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(t.profile, [s.out, s.cache, s.manifest].map((p, i) => [p, [t.out, t.cache, t.manifest][i]]).reduce((acc, [from, to]) => acc.replace(JSON.stringify(from), JSON.stringify(to)), text));
  return t;
}

/** A reproducible build: two of them write the same bytes, as two builds seconds apart would not. */
const build = (s: ReturnType<typeof site>, out = s.out, extra: string[] = []): Result =>
  run('src/cli/build.ts', ['--config', s.profile, '--out', out, '--manifest', s.manifest, '--reproducible', '--skip-mermaid', '--no-link-fetch', '--link-cache', s.links, ...extra]);

/** [documents parsed, kept from the build before], from the build's own log. */
function kept(r: Result): [number, number] {
  const m = /audit: (\d+) documents parsed, (\d+) of them kept/.exec(r.stdout);
  assert.ok(m, r.stdout);
  return [Number(m[1]), Number(m[2])];
}

function bytesOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name);
      if (e.isDirectory()) walk(abs);
      else out[path.relative(dir, abs)] = fs.readFileSync(abs).toString('base64');
    }
  };
  walk(dir);
  return out;
}

test('a rebuild keeps what did not change, writes the output a build that keeps nothing writes, and only a passing build writes the store', () => {
  const s = site(tmpDir('derived-site-'));
  writeFile(s.content, 'a.md', note('A', 'a0000001', 'First note. [The second](./b.md).', '2026-01-02'));
  writeFile(s.content, 'b.md', note('B', 'a0000002', 'Second note.', '2026-01-03'));
  const first = build(s);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const second = build(s);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  const [parsed] = kept(second);
  assert.ok(parsed > 5, `${parsed} documents parsed`);
  // The audit of a fresh output directory runs before its build-info.json is
  // written: the first rebuild parses that one document and keeps the rest.
  assert.deepEqual(kept(first), [parsed - 1, 0]);
  assert.deepEqual(kept(second), [parsed, parsed - 1]);
  const warm = build(s);
  assert.equal(warm.status, 0, warm.stdout + warm.stderr);
  assert.deepEqual(kept(warm), [parsed, parsed], 'a rebuild changes no document');

  const cold = twin(s, path.join(path.dirname(s.profile), 'cold'));
  const coldRun = build(cold, cold.out, ['--no-render-cache']);
  assert.equal(coldRun.status, 0, coldRun.stdout + coldRun.stderr);
  assert.equal(kept(coldRun)[1], 0);
  assert.deepEqual(bytesOf(s.out), bytesOf(cold.out), 'the same output as a build that keeps nothing');

  const store = path.join(s.cache, 'derived');
  const passed = bytesOf(store);
  const check = build(s, s.out, ['--check']);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.deepEqual(kept(check), [parsed, parsed], '--check reads the store');
  assert.deepEqual(bytesOf(store), passed, 'and leaves it alone');
  const before = bytesOf(s.out);

  // The ordinary rebuild, one note edited.
  writeFile(s.content, 'b.md', note('B', 'a0000002', 'Second note, revised to say more.', '2026-01-03'));
  const edited = build(s);
  assert.equal(edited.status, 0, edited.stdout + edited.stderr);
  assert.deepEqual(kept(edited), [parsed, parsed - 4]);
  assert.ok(readOut(s.out, 'posts/a0000002/index.html').includes('revised to say more'));
  // Its page, the home page's lead, the feed and the index — no other page: the index
  // keeps one address, where a content-hashed one would change every page with it.
  const after = bytesOf(s.out);
  assert.deepEqual(Object.keys(before).filter((rel) => before[rel] !== after[rel]).sort(), ['feed.xml', 'index.html', 'posts/a0000002/index.html', 'search-index.json']);
  assert.equal(Object.keys(after).length, Object.keys(before).length, 'and nothing is added or removed');

  const afterEdit = bytesOf(store);
  writeFile(s.content, 'c.md', note('C', 'a0000003', '[Nowhere](./nowhere.md)', '2026-01-04'));
  const failed = build(s);
  assert.notEqual(failed.status, 0, 'a broken link fails the build');
  assert.deepEqual(bytesOf(store), afterEdit, 'a build that fails writes nothing');
});

// ---- pandoc ------------------------------------------------------------------

test('a pandoc that is missing, too old, without the server, or gone at once is named as such', async () => {
  const fake = (script: string): string => {
    const file = path.join(tmpDir('derived-pandoc-'), 'pandoc');
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`);
    fs.chmodSync(file, 0o755);
    return file;
  };
  await assert.rejects(new PandocServer({ bin: path.join(tmpDir('derived-pandoc-'), 'no-such-pandoc') }).start(), /pandoc not found: .* \(set PANDOC or the PANDOC_BIN env var\)/);
  await assert.rejects(new PandocServer({ bin: fake('echo "pandoc 2.9.2.1"; exit 0') }).start(), /pandoc too old: 2\.9\.2\.1, need >= 3\.0/);
  await assert.rejects(new PandocServer({ bin: fake('echo "pandoc 3.1.0"; exit 0') }).start(), /pandoc 3\.1\.0 lacks the \+server feature/);
  await assert.rejects(
    new PandocServer({ bin: fake('case "$1" in --version) echo "pandoc 3.1.12.1 +server"; exit 0;; esac\nexit 3') }).start(),
    /pandoc server exited early/,
  );

  const server = await new PandocServer().start();
  assert.equal(server.info?.version, pandocVersion(process.env.PANDOC_BIN || 'pandoc').version);
  await server.waitExit();
});
