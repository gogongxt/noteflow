// Backlinks: every note page lists the public notes whose body links to it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');
const TARGET = 'aa000001'; // the abbrlink every tree below links to

interface Result {
  status: number;
  stdout: string;
  stderr: string;
}

function build(content: string, out: string, profile?: string): Result {
  const r = spawnSync(
    process.execPath,
    ['src/cli/build.ts', '--config', profile ?? 'site.config.mjs', '--content', content, '--out', out, '--skip-mermaid', '--no-link-fetch', '--link-cache', tmpDir('bl-links-')],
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

/** The page's backlinks block, or ''. */
function navOf(html: string): string {
  const at = html.indexOf('<nav class="backlinks"');
  return at < 0 ? '' : html.slice(at, html.indexOf('</nav>', at) + '</nav>'.length);
}

function linkTexts(html: string): string[] {
  return [...html.matchAll(/<li><a href="[^"]+">([^<]*)<\/a><\/li>/g)].map((m) => m[1]);
}

/** Nine notes linking to the target, each in another spelling. */
function linkedTree(): string {
  const root = tmpDir('bl-content-');
  write(root, 'target/index.md', note('Target', TARGET, 'The page everything links to.'));
  const to = '[t](./target/index.md)';
  write(root, 'new/index.md', note('New linker', 'bb000002', 'A directory link: [t](../target/).', 'date: 2026-03-05\n'));
  write(root, 'tie-b.md', note('Same date B', 'bb000003', to, 'date: 2026-02-01\n'));
  write(root, 'tie-a.md', note('Same date A', 'bb000004', to, 'date: 2026-02-01\n'));
  write(root, 'mid.md', note('Mid linker', 'bb000005', `Root-absolute: [t](/posts/${TARGET}).`, 'date: 2026-01-15\n'));
  write(root, 'old.md', note('Old linker', 'bb000006', `Twice, so it must appear once: ${to} and [again](./target/index.md#top).`, 'date: 2026-01-02\n'));
  write(root, 'abs.md', note('Absolute linker', 'bb000007', `The site's own absolute URL: [t](https://example.com/posts/${TARGET}#top).`, 'date: 2026-01-02\n'));
  write(root, 'older-one.md', note('Older one', 'bb000008', to, 'date: 2025-12-01\n'));
  write(root, 'older-two.md', note('Older two', 'bb000009', to, 'date: 2025-11-01\n'));
  write(root, 'undated.md', note('Undated linker', 'bb00000a', to));
  return root;
}

test('a linked note lists its linkers: newest first, ties by title, undated last, each once, every link spelling counted', () => {
  const root = linkedTree();
  const out = tmpDir('bl-out-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const nav = navOf(page(out, TARGET));
  assert.match(nav, /^<nav class="backlinks" aria-labelledby="backlinks-heading">\n<h2 id="backlinks-heading" class="backlinks-title">Linked from<\/h2>/);
  const open = nav.slice(0, nav.indexOf('</ul>'));
  assert.deepEqual(linkTexts(open), ['New linker', 'Same date A', 'Same date B', 'Mid linker', 'Absolute linker', 'Old linker', 'Older one', 'Older two']);
  // The ninth sits behind a native <details> whose summary carries the count.
  const details = nav.slice(nav.indexOf('<details'));
  assert.match(details, /^<details class="backlinks-more">\n<summary>1 more<\/summary>\n<ul class="backlink-list">\n<li><a href="\/posts\/bb00000a">Undated linker<\/a><\/li>\n<\/ul>\n<\/details>\n<\/nav>$/);
  assert.ok(!/<summary[^>]*open/.test(nav), 'the rest ships collapsed, with no script');
  // Each entry is a link to the linking note.
  assert.ok(nav.includes('<li><a href="/posts/bb000002">New linker</a></li>'));

  // A rebuild takes every page from the render cache: the graph must come with it.
  const out2 = tmpDir('bl-out2-');
  const again = build(root, out2);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /render cache: 10 of 10 pages reused/);
  assert.equal(navOf(page(out2, TARGET)), nav);
});

test('eight linkers fit without a <details>; the block sits after Subpages and before the pager', () => {
  const root = tmpDir('bl-content-place-');
  write(root, 'section/index.md', note('Section', 'cc000001', 'Has a child and one linker.'));
  write(root, 'section/kid.md', note('Kid', 'cc000002', 'A subpage, not a backlink.'));
  write(root, 'linker.md', note('Linker & <co>', 'cc000003', '[s](./section/index.md)'));
  const out = tmpDir('bl-out-place-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = page(out, 'cc000001');
  assert.ok(html.indexOf('<div class="post-body">') < html.indexOf('class="children"'), 'body before subpages');
  assert.ok(html.indexOf('class="children"') < html.indexOf('<nav class="backlinks"'), 'subpages before backlinks');
  assert.ok(html.indexOf('<nav class="backlinks"') < html.indexOf('<nav class="pager"'), 'backlinks before the pager');
  // The title is link text, escaped.
  assert.deepEqual(linkTexts(navOf(html)), ['Linker &amp; &lt;co&gt;']);
  assert.ok(!navOf(html).includes('<details'), 'one linker needs no details');
  // The subpage list is navigation, not a body link: the child has no backlink.
  assert.equal(navOf(page(out, 'cc000002')), '');
});

test('no inbound body link, no block: navigation, tag and archive links, other sites and a link to itself do not count', () => {
  const root = tmpDir('bl-content-none-');
  write(root, 'a.md', note('Self linker', 'dd000001', '[me](./a.md) and [me too](/posts/dd000001).'));
  write(root, 'b.md', note('Tag linker', 'dd000002', '[tag](/tags/) [archive](/archives/) [home](/) [off](https://other.example.org/)'));
  write(root, 'c.md', note('Lonely', 'dd000003', 'Nobody links here.'));
  const out = tmpDir('bl-out-none-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const abbr of ['dd000001', 'dd000002', 'dd000003']) assert.equal(navOf(page(out, abbr)), '', abbr);
  // Only note pages carry the block.
  for (const f of ['index.html', 'archives/index.html', 'tags/index.html']) {
    assert.ok(!fs.readFileSync(path.join(out, f), 'utf8').includes('backlinks'), f);
  }
});

test('a private note linking to a public one leaves no trace: no backlink, its title nowhere, the audit green', () => {
  const root = tmpDir('bl-content-private-');
  write(root, 'sealed/index.md', '---\npublic: false\ntitle: "Sealed directory"\n---\n');
  write(root, 'sealed/hidden-writer.md', note('Hidden writer', 'ee000002', `[t](../target/index.md)`, 'date: 2026-05-05\n'));
  write(root, 'target/index.md', note('Public target', 'ee000001', 'Linked only from private notes.'));
  write(root, 'draft.md', note('Draft writer', 'ee000003', `[t](./target/index.md)`, 'public: false\ndate: 2026-05-06\n'));
  const out = tmpDir('bl-out-private-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = page(out, 'ee000001');
  assert.equal(navOf(html), '', 'a private note is never a backlink');
  for (const f of fs.readdirSync(path.join(out, 'posts'))) {
    const text = fs.readFileSync(path.join(out, 'posts', f, 'index.html'), 'utf8');
    assert.ok(!/Hidden writer|Draft writer|Sealed directory|sealed\//.test(text), `${f} leaks a private note`);
  }
  assert.ok(!fs.existsSync(path.join(out, 'posts/ee000002')), 'a private page is not built');
});

test('the text follows site.lang: zh-CN reads 反向链接 and counts with 篇', () => {
  const dir = tmpDir('bl-zh-');
  const content = path.join(dir, 'notes');
  write(content, 'target/index.md', note('目标', TARGET, '正文。'));
  write(content, 'one.md', note('一', 'ff000001', '[t](./target/index.md)'));
  write(content, 'two.md', note('二', 'ff000002', '[t](./target/index.md)'));
  const profile = path.join(dir, 'zh.mjs');
  fs.writeFileSync(
    profile,
    `export default { url: 'https://example.com', siteName: '笔记', lang: 'zh-CN', contentDir: ${JSON.stringify(content)},` +
      ` outDir: 'unused', themeDir: 'themes/default', cacheDir: ${JSON.stringify(path.join(dir, 'cache'))},` +
      ` manifestFile: ${JSON.stringify(path.join(dir, 'manifest.json'))}, postPattern: '/posts/{abbrlink}' };\n`,
  );
  const out = tmpDir('bl-out-zh-');
  const r = build(content, out, profile);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const nav = navOf(page(out, TARGET));
  assert.match(nav, /<h2 id="backlinks-heading" class="backlinks-title">反向链接<\/h2>/);
  // Two undated linkers: ties break by the site collator's title order (pinyin).
  assert.deepEqual(linkTexts(nav), ['二', '一']);
  assert.ok(!nav.includes('Linked from'), 'the English heading must not survive a zh-CN build');

  // The "N more" summary is its own string, with the count filled in.
  const many = path.join(dir, 'many');
  write(many, 'target/index.md', note('目标', TARGET, '正文。'));
  for (let i = 0; i < 9; i++) write(many, `n${i}.md`, note(`链接 ${i}`, `0f0000${i}`, '[t](./target/index.md)'));
  const manyProfile = path.join(dir, 'zh-many.mjs');
  fs.writeFileSync(
    manyProfile,
    `export default { url: 'https://example.com', siteName: '笔记', lang: 'zh-CN', contentDir: ${JSON.stringify(many)},` +
      ` outDir: 'unused', themeDir: 'themes/default', cacheDir: ${JSON.stringify(path.join(dir, 'cache'))},` +
      ` manifestFile: ${JSON.stringify(path.join(dir, 'manifest.json'))}, postPattern: '/posts/{abbrlink}' };\n`,
  );
  const manyOut = tmpDir('bl-out-zh-many-');
  const manyBuild = build(many, manyOut, manyProfile);
  assert.equal(manyBuild.status, 0, manyBuild.stdout + manyBuild.stderr);
  const manyNav = navOf(page(manyOut, TARGET));
  assert.match(manyNav, /<summary>还有 1 篇<\/summary>/);
  assert.equal(linkTexts(manyNav.slice(0, manyNav.indexOf('</ul>'))).length, 8);
});
