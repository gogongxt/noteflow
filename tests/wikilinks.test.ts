// [[abbrlink]] links: resolved at build time. A reference that does not resolve
// is marked on the page and named in the log; --check and lint fail on it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

function build(content: string, out: string, profile?: string, cache?: string, extra: string[] = []): Result {
  const r = spawnSync(
    process.execPath,
    ['src/cli/build.ts', '--config', profile ?? 'site.config.mjs', '--content', content, '--out', out, '--skip-mermaid', '--no-link-fetch', ...(cache ? ['--link-cache', cache] : []), ...extra],
    { cwd: REPO, encoding: 'utf8', env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' } },
  );
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function note(title: string, abbr: string, body: string, front = ''): string {
  return `---\ntitle: ${JSON.stringify(title)}\nabbrlink: "${abbr}"\n${front}---\n\n${body}\n`;
}

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function page(out: string, abbr: string): string {
  return fs.readFileSync(path.join(out, 'posts', abbr, 'index.html'), 'utf8');
}

function bodyOf(html: string): string {
  const at = html.indexOf('<div class="post-body">');
  const end = html.indexOf('<nav class="backlinks"', at);
  return html.slice(at, end < 0 ? undefined : end);
}

/** A profile with everything under `dir`; `url` may carry a base path. */
function profile(dir: string, content: string, url = 'https://example.com'): string {
  const file = path.join(dir, 'site.config.mjs');
  fs.writeFileSync(
    file,
    `export default { url: ${JSON.stringify(url)}, siteName: 't', lang: 'en', contentDir: ${JSON.stringify(content)},` +
      ` outDir: 'unused', themeDir: 'themes/default', cacheDir: ${JSON.stringify(path.join(dir, 'cache'))},` +
      ` manifestFile: ${JSON.stringify(path.join(dir, 'manifest.json'))}, postPattern: '/posts/{abbrlink}' };\n`,
  );
  return file;
}

test('[[abbrlink]] links to the public note with that slug; [[abbrlink|text]] links with other text', () => {
  const root = tmpDir('wl-content-');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'dir/index.md', note('Dir page', 'a0000005', 'A directory page.'));
  write(
    root,
    'dir/linker.md',
    note(
      'Linker',
      'a0000002',
      '[[a0000001]] and [[a0000001|the target]] and [[  a0000001  ]].\n\n[[a0000005]] and [[a0000001#body|a section]].',
    ),
  );
  const out = tmpDir('wl-out-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = bodyOf(page(out, 'a0000002'));
  assert.ok(body.includes('<a href="/posts/a0000001">a0000001</a>'), body);
  assert.ok(body.includes('<a href="/posts/a0000001">the target</a>'), 'the alias is the link text');
  assert.equal((body.match(/href="\/posts\/a0000001"/g) ?? []).length, 4, 'surrounding spaces are trimmed; the anchor form counts');
  assert.ok(body.includes('<a href="/posts/a0000001#body">a section</a>'), 'a #anchor suffix is carried onto the resolved URL');
  assert.ok(body.includes('<a href="/posts/a0000005">a0000005</a>'), 'a directory page is a target too');
  assert.ok(!body.includes('[['), 'no wikilink syntax ships');
  // A wikilink is a body link: the target's backlinks list the note once.
  const nav = page(out, 'a0000001').match(/<nav class="backlinks"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.match(nav, /<li><a href="\/posts\/a0000002">Linker<\/a><\/li>/);
  assert.equal((nav.match(/<li>/g) ?? []).length, 1, 'several links from one note are one backlink');
});

test('the resolved href carries the site base path', () => {
  const dir = tmpDir('wl-base-');
  const root = path.join(dir, 'notes');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000002', '[[a0000001]]'));
  const out = tmpDir('wl-out-base-');
  const r = build(root, out, profile(dir, root, 'https://example.com/site'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(page(out, 'a0000002').includes('<a href="/site/posts/a0000001">a0000001</a>'));
});

test('a reference to a slug no public note carries is marked on the page and named in the log, but the build continues', () => {
  const root = tmpDir('wl-content-missing-');
  write(root, 'target.md', note('Target', 'a0000021', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000020', 'First.\n\n[[nope0001]] and [[nope0002|the absent one]].'));
  const out = tmpDir('wl-out-missing-');
  const r = build(root, out);
  assert.equal(r.status, 0, 'an unresolved reference does not abort a build');
  const outText = r.stderr + r.stdout;
  assert.match(outText, /linker\.md:8: wikilink \[\[nope0001\]\] matches no public note/);
  assert.match(outText, /linker\.md:8: wikilink \[\[nope0002\|the absent one\]\] matches no public note/);
  const html = page(out, 'a0000020');
  assert.match(html, /<span class="nf-broken"[^>]*>⚠ wikilink \[\[nope0001\]\] matches no public note/, 'the page marks the reference in place');
  assert.match(html, /class="nf-broken-notice"/, 'and lists the unresolved references above the body');
});

test('an unclosed [[ is reported; a bracketed pair spanning prose is left alone', () => {
  const root = tmpDir('wl-content-unclosed-');
  write(root, 'linker.md', note('Linker', 'a0000091', 'See [[a0000091 here.'));
  const out = tmpDir('wl-out-unclosed-');
  const r = build(root, out);
  assert.equal(r.status, 0);
  assert.match(r.stderr + r.stdout, /unclosed \[\[ in "See \[\[a0000091 here\."/);
  assert.match(page(out, 'a0000091'), /class="nf-broken-notice"/);

  write(root, 'linker.md', note('Linker', 'a0000091', 'See [[Image #1]] and [[a very long label]] here.'));
  const plain = build(root, tmpDir('wl-out-unclosed-'));
  assert.equal(plain.status, 0, plain.stderr);
});

test('a target that is not an abbrlink shape is marked rather than treated as a URL', () => {
  const root = tmpDir('wl-content-shape-');
  write(root, 'linker.md', note('Linker', 'a0000022', 'See [[Not A Slug]] here.'));
  const out = tmpDir('wl-out-shape-');
  const r = build(root, out);
  assert.equal(r.status, 0);
  assert.match(r.stderr + r.stdout, /wikilink \[\[Not A Slug\]\] does not name an abbrlink/);
  assert.match(page(out, 'a0000022'), /class="nf-broken"/);
});

test('a private note is never a target: its slug does not resolve and the failure does not name it', () => {
  const root = tmpDir('wl-content-private-');
  write(root, 'secret/index.md', '---\npublic: false\ntitle: "Sealed"\n---\n');
  write(root, 'secret/plan.md', note('Secret plan', 'a0000030', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000033', '[[a0000030]]'));
  const out = tmpDir('wl-out-private-');
  const r = build(root, out);
  assert.equal(r.status, 0);
  const outText = r.stderr + r.stdout;
  assert.match(outText, /wikilink \[\[a0000030\]\] matches no public note/);
  for (const leak of ['secret/', 'Secret plan', 'Sealed']) assert.ok(!outText.includes(leak), `the failure names the private note: ${leak}`);
  const html = page(out, 'a0000033');
  assert.ok(html.includes('class="nf-broken"'), 'the reference is marked');
  // The slug is the author's own text; the private note's title and path must
  // not appear.
  for (const leak of ['Secret plan', 'Sealed', 'secret/']) assert.ok(!html.includes(leak), `${leak} leaked`);
});

test('[[x]] inside code spans and code blocks, and inside an existing link, stays literal', () => {
  const root = tmpDir('wl-content-code-');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000002', 'A `[[a0000001]]` in a code span.\n\n```md\n[[a0000001]]\n```\n\n    [[a0000001]] indented\n\n[text [[a0000001]]](https://example.org)\n'));
  const out = tmpDir('wl-out-code-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = page(out, 'a0000002');
  const body = bodyOf(html);
  assert.ok(body.includes('<code>[[a0000001]]</code>'), html);
  assert.ok(html.includes('<pre><code>[[a0000001]] indented</code></pre>'), 'an indented block keeps the syntax');
  assert.equal((page(out, 'a0000001').match(/class="backlinks"/g) ?? []).length, 0, 'code is not a backlink');
});

test('a bracketed link [[x]](url) and an abbrlink link live on one note without special casing', () => {
  const root = tmpDir('wl-content-bracket-');
  write(root, 'target.md', note('Target note', 'a0000050', 'Body.'));
  // Pasted from a reference list: the number sits in escaped brackets.
  write(root, 'citer.md', note('Citer', 'a0000051', 'Intro [[1\\]](https://example.com/a) then [[a0000050]].\n\n- in a list: [[2]](https://example.com/b)\n'));
  const out = tmpDir('wl-out-bracket-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = bodyOf(page(out, 'a0000051'));
  assert.ok(body.includes('<a href="/posts/a0000050">a0000050</a>'), 'the abbrlink link resolves');
  // The bracketed links stay what plain Markdown makes of them.
  assert.ok(body.includes('https://example.com/a') && body.includes('https://example.com/b'), body);
});

test('good and broken references in one paragraph keep their order and the prose around them', () => {
  const root = tmpDir('wl-content-order-');
  write(root, 'target.md', note('Target', 'a0000101', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000102', 'A [[a0000101]] B [[nope0101]] C [[a0000101|alias]] D.'));
  const out = tmpDir('wl-out-order-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stderr);
  const body = bodyOf(page(out, 'a0000102'));
  const text = body.slice(body.indexOf('<p>'), body.indexOf('</p>') + 4);
  assert.match(text, /A <a href="\/posts\/a0000101">a0000101<\/a> B <span class="nf-broken"[^>]*>[^<]*<\/span> C <a href="\/posts\/a0000101">alias<\/a> D\./);
});

test('--check fails on an unresolved reference: the gate never marks and ships', () => {
  const root = tmpDir('wl-content-check-');
  write(root, 'linker.md', note('Linker', 'a0000060', 'See [[nope9999]].'));
  const r = build(root, tmpDir('wl-out-check-'), undefined, undefined, ['--check']);
  assert.notEqual(r.status, 0, 'a dry run is strict');
  assert.match(r.stderr + r.stdout, /wikilink \[\[nope9999\]\] matches no public note/);

});

test('a page with an unresolved reference is cached, and the log re-reports it from the cache', () => {
  const dir = tmpDir('wl-cache-broken-');
  const root = path.join(dir, 'notes');
  const cache = path.join(dir, 'links');
  write(root, 'linker.md', note('Linker', 'a0000111', 'See [[gone0111]].'));
  const prof = profile(dir, root);
  const first = build(root, tmpDir('wl-out-cacheb-'), prof, cache);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout + first.stderr, /matches no public note/);
  const second = build(root, tmpDir('wl-out-cacheb-'), prof, cache);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /render cache: 1 of 1 pages reused/, 'a non-fatal mark is a normal, cacheable render');
  assert.match(second.stderr + second.stdout, /matches no public note/, 'the log still names it on a warm build');
});

test('the render cache re-converts a page when its target appears, so a marked link cannot stay stale', () => {
  const dir = tmpDir('wl-cache-');
  const root = path.join(dir, 'notes');
  const cache = path.join(dir, 'links');
  write(root, 'linker.md', note('Linker', 'a0000041', '[[a0000040]]'));
  const prof = profile(dir, root);
  const first = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout + first.stderr, /matches no public note/);

  // The target appears; the page holding the reference must re-resolve.
  write(root, 'target.md', note('Target', 'a0000040', 'Body.'));
  const out2 = tmpDir('wl-out-cache-');
  const second = build(root, out2, prof, cache);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.ok(page(out2, 'a0000041').includes('<a href="/posts/a0000040">a0000040</a>'), 'a cached page must not keep a link that now resolves');
});
