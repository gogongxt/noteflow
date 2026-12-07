// [[Title]] links: resolved against public titles at build time, fail-closed.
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

function build(content: string, out: string, profile?: string, cache?: string): Result {
  const r = spawnSync(
    process.execPath,
    ['src/cli/build.ts', '--config', profile ?? 'site.config.mjs', '--content', content, '--out', out, '--skip-mermaid', '--no-link-fetch', ...(cache ? ['--link-cache', cache] : [])],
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

test('[[Title]] links to the public note with that title; [[Title|text]] links with other text', () => {
  const root = tmpDir('wl-content-');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'special.md', note('A & B (2026)', 'a0000003', 'Punctuation in a title.'));
  write(root, 'cafe.md', note('Café', 'a0000004', 'NFC in the frontmatter.'));
  write(root, 'dir/index.md', note('Dir page', 'a0000005', 'A directory page.'));
  write(
    root,
    'dir/linker.md',
    note(
      'Linker',
      'a0000002',
      '[[Target note]] and [[Target note|the target]] and [[  Target note  ]].\n\n[[A & B (2026)]] and [[Cafe\u0301]] and [[Dir page]].',
    ),
  );
  const out = tmpDir('wl-out-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = page(out, 'a0000002');
  const body = html.slice(html.indexOf('<div class="post-body">'), html.indexOf('<nav class="backlinks"'));
  assert.ok(body.includes('<a href="/posts/a0000001">Target note</a>'), body);
  assert.ok(body.includes('<a href="/posts/a0000001">the target</a>'), 'the alias is the link text');
  assert.equal((body.match(/href="\/posts\/a0000001"/g) ?? []).length, 3, 'surrounding spaces are trimmed');
  assert.ok(body.includes('<a href="/posts/a0000003">A &amp; B (2026)</a>'), 'a title is not a URL: nothing is encoded or split');
  assert.ok(body.includes('href="/posts/a0000004"'), 'an NFD link text resolves to the NFC title');
  assert.ok(body.includes('<a href="/posts/a0000005">Dir page</a>'), 'a directory page is a target too');
  assert.ok(!/wikilink/.test(html), 'the marker class is gone: the output is an ordinary page link');
  assert.ok(!body.includes('[['), 'no wikilink syntax ships');
  // A wikilink is a body link: the target's backlinks list the note once.
  const nav = page(out, 'a0000001').match(/<nav class="backlinks"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.match(nav, /<li><a href="\/posts\/a0000002">Linker<\/a><\/li>/);
  assert.equal((nav.match(/<li>/g) ?? []).length, 1, 'three links from one note are one backlink');
});

test('the resolved href carries the site base path', () => {
  const dir = tmpDir('wl-base-');
  const root = path.join(dir, 'notes');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000002', '[[Target note]]'));
  const out = tmpDir('wl-out-base-');
  const r = build(root, out, profile(dir, root, 'https://example.com/site'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(page(out, 'a0000002').includes('<a href="/site/posts/a0000001">Target note</a>'));
});

test('a title several public notes share aborts the build, naming the file, the line, the heading and every public candidate', () => {
  const root = tmpDir('wl-content-dup-');
  write(root, 'dup-a.md', note('Dup', 'a0000010', 'One.'));
  write(root, 'more/dup-b.md', note('Dup', 'a0000011', 'Two.'));
  write(root, 'linker.md', note('Linker', 'a0000012', 'Intro.\n\n# Heading\n\nSee [[Dup|the duplicate]] here.'));
  const r = build(root, tmpDir('wl-out-dup-'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /linker\.md:10 › 「Heading」: wikilink \[\[Dup\|the duplicate\]\] is ambiguous between 2 public notes: dup-a\.md, more\/dup-b\.md/);
});

test('a title no public note carries aborts the build: the file, the line, and the title as written', () => {
  const root = tmpDir('wl-content-missing-');
  write(root, 'linker.md', note('Linker', 'a0000020', 'First.\n\n[[No such note]] and [[Absent|the absent one]].'));
  const r = build(root, tmpDir('wl-out-missing-'));
  assert.notEqual(r.status, 0);
  const out = r.stderr + r.stdout;
  assert.match(out, /linker\.md:8: wikilink \[\[No such note\]\] matches no public note/);
  assert.match(out, /linker\.md:8: wikilink \[\[Absent\|the absent one\]\] matches no public note/);
  // `Title#Heading` is not a title either: no silent anchor support.
  const anchorRoot = tmpDir('wl-content-anchor-');
  write(anchorRoot, 'target.md', note('Target note', 'a0000001', '# Heading\n\nBody.'));
  write(anchorRoot, 'linker.md', note('Linker', 'a0000002', '[[Target note#Heading]]'));
  const anchor = build(anchorRoot, tmpDir('wl-out-anchor-'));
  assert.notEqual(anchor.status, 0, 'a #heading suffix must not resolve silently');
  assert.match(anchor.stderr + anchor.stdout, /wikilink \[\[Target note#Heading\]\] matches no public note/);
});

test('a private note is never a target: its title does not resolve, and the failure neither names it nor says it exists', () => {
  const root = tmpDir('wl-content-private-');
  write(root, 'secret/index.md', '---\npublic: false\ntitle: "Sealed"\n---\n');
  write(root, 'secret/plan.md', note('Secret plan', 'a0000030', 'Body.', 'date: 2026-01-01\n'));
  // A short title: the audit probes private titles of six characters or more
  // wherever one names a page, which a public twin of the same name trips.
  write(root, 'public.md', note('Twin', 'a0000031', 'Public twin.'));
  write(root, 'secret/twin.md', note('Twin', 'a0000032', 'Private twin.'));
  write(root, 'linker.md', note('Linker', 'a0000033', '[[Secret plan]]'));
  const r = build(root, tmpDir('wl-out-private-'));
  assert.notEqual(r.status, 0, 'a private title does not resolve');
  const out = r.stderr + r.stdout;
  assert.match(out, /linker\.md:6: wikilink \[\[Secret plan\]\] matches no public note/, 'the same failure as a title nobody carries');
  for (const leak of ['secret/', 'private', 'Sealed', 'a0000030']) assert.ok(!out.includes(leak), `the failure names the private note: ${leak}`);

  // A public and a private note sharing a title: the public one resolves, and
  // the private twin makes it neither ambiguous nor visible.
  write(root, 'linker.md', note('Linker', 'a0000033', '[[Twin]]'));
  const out2 = tmpDir('wl-out-private2-');
  const ok = build(root, out2);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(page(out2, 'a0000033').includes('<a href="/posts/a0000031">Twin</a>'), 'the public twin is the target');
  for (const f of fs.readdirSync(path.join(out2, 'posts'))) {
    const text = fs.readFileSync(path.join(out2, 'posts', f, 'index.html'), 'utf8');
    assert.ok(!/Private twin|Secret plan|Sealed|a0000032|a0000030/.test(text), `${f} leaks a private note`);
  }
});

test('[[x]] inside code spans and code blocks stays literal text', () => {
  const root = tmpDir('wl-content-code-');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000002', 'A `[[Target note]]` in a code span.\n\n```md\n[[Target note]]\n```\n\n    [[Target note]] indented\n'));
  const out = tmpDir('wl-out-code-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = page(out, 'a0000002');
  const body = html.slice(html.indexOf('<div class="post-body">'), html.indexOf('</div>', html.indexOf('<div class="post-body">')));
  assert.ok(body.includes('<code>[[Target note]]</code>'), html);
  assert.ok(html.includes('<pre><code>[[Target note]] indented</code></pre>'), 'an indented block keeps the syntax');
  // The fenced block is highlighted, so its text sits between spans.
  const fenced = html.slice(html.indexOf('id="cb1-1"'), html.indexOf('</pre>', html.indexOf('id="cb1-1"')));
  assert.ok(fenced.includes('Target') && fenced.includes('note') && !fenced.includes('href="/'), 'a fenced block keeps the syntax, unlinked (line anchors aside)');
  assert.ok(!body.includes('href="/posts/a0000001"'), 'nothing in code became a link (the pager is navigation)');
  assert.equal((page(out, 'a0000001').match(/class="backlinks"/g) ?? []).length, 0, 'code is not a backlink');
});

test('[[x]](url), a link whose text is in brackets, stays the link it always was; samples of it in code leave the title-link reader on', () => {
  const root = tmpDir('wl-content-bracket-');
  write(root, 'target.md', note('Target note', 'a0000050', 'Body.'));
  // Pasted from a reference list: the number sits in escaped brackets.
  write(
    root,
    'citer.md',
    note(
      'Citer',
      'a0000051',
      'Intro [[1\\]](https://example.com/a) more.\n\n- in a list: [[2]](https://example.com/b)\n\n```md\n[[3]](https://example.com/c)\n```\n\n`[[4]](https://example.com/d)`\n',
    ),
  );
  // The same shape, in code only: nothing here turns the reader off.
  write(root, 'documenter.md', note('Documenter', 'a0000052', 'See [[Target note]]. The shape `[[1\\]](url)` and:\n\n```md\n[[2\\]](url)\n```\n'));
  const out = tmpDir('wl-out-bracket-');
  const r = build(root, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const citer = page(out, 'a0000051');
  const body = citer.slice(citer.indexOf('<div class="post-body">'), citer.indexOf('<nav class="pager"'));
  // As plain Markdown reads it, and as it rendered before title links existed.
  assert.ok(body.includes('<p>Intro [<a href="https://example.com/a">1]</a> more.</p>'), body);
  assert.ok(body.includes('<li>in a list: <a href="https://example.com/b">[2]</a></li>'), body);
  assert.ok(body.includes('<code>[[4]](https://example.com/d)</code>'), 'an inline code sample is untouched');
  assert.ok(!citer.includes('wikilink') && !citer.includes('[\\['), 'no marker class and no escape ships');
  const fenced = citer.slice(citer.indexOf('<pre'), citer.indexOf('</pre>'));
  assert.ok(fenced.replace(/<[^>]+>/g, '').includes('[[3]](https://example.com/c)'), 'a fenced sample is untouched');

  const documenter = page(out, 'a0000052');
  assert.ok(documenter.includes('<a href="/posts/a0000050">Target note</a>'), 'a code sample of the shape does not turn the reader off');
  assert.ok(documenter.includes('<code>[[1\\]](url)</code>'), documenter);
  assert.equal((page(out, 'a0000050').match(/class="backlinks"/g) ?? []).length, 1, 'the one title link is a backlink');
});

test('a note with a bracketed link cannot also hold a title link: the build aborts on the title link and names the escape that lets both work', () => {
  const root = tmpDir('wl-content-both-');
  write(root, 'target.md', note('Target note', 'a0000060', 'Body.'));
  const linker = (first: string, second: string): string =>
    note('Linker', 'a0000061', `See [[Target note]] and [[Target note|the target]].\n\nSources: ${first} and ${second}.`);
  write(root, 'linker.md', linker('[[1\\]](https://example.com/a)', '[[2\\]](https://example.com/b)'));
  const mixed = build(root, tmpDir('wl-out-both-'));
  assert.notEqual(mixed.status, 0, 'a title link must not ship as plain text');
  const out = mixed.stderr + mixed.stdout;
  assert.match(out, /linker\.md:6: wikilink \[\[Target note\]\] is not resolved: this note also has \[\[x\]\]\(url\)/);
  assert.match(out, /linker\.md:6: wikilink \[\[Target note\|the target\]\] is not resolved/, 'each one is named');

  // One left as it was: still both kinds on the note, still refused.
  write(root, 'linker.md', linker('[\\[1\\]](https://example.com/a)', '[[2\\]](https://example.com/b)'));
  assert.notEqual(build(root, tmpDir('wl-out-both1-')).status, 0, 'one bracketed link is enough to refuse the title links');

  // The inner brackets escaped, the reader meets title links only.
  write(root, 'linker.md', linker('[\\[1\\]](https://example.com/a)', '[\\[2\\]](https://example.com/b)'));
  const escapedOut = tmpDir('wl-out-both2-');
  const escaped = build(root, escapedOut);
  assert.equal(escaped.status, 0, escaped.stdout + escaped.stderr);
  const html = page(escapedOut, 'a0000061');
  assert.ok(html.includes('<a href="/posts/a0000060">Target note</a>'));
  assert.ok(html.includes('<a href="/posts/a0000060">the target</a>'));
  assert.ok(html.includes('<a href="https://example.com/a">[1]</a>') && html.includes('<a href="https://example.com/b">[2]</a>'), html);
});

test('a title link written straight before a parenthesis is a dead link, and a dead link aborts the build', () => {
  const root = tmpDir('wl-content-glued-');
  write(root, 'target.md', note('Target note', 'a0000070', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000071', 'Read [[Target note]](the longer one) first.'));
  const r = build(root, tmpDir('wl-out-glued-'));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /linker\.md: link target does not exist: the longer one/);

  // A space is all it takes.
  write(root, 'linker.md', note('Linker', 'a0000071', 'Read [[Target note]] (the longer one) first.'));
  const spacedOut = tmpDir('wl-out-glued2-');
  const spaced = build(root, spacedOut);
  assert.equal(spaced.status, 0, spaced.stdout + spaced.stderr);
  assert.ok(page(spacedOut, 'a0000071').includes('<a href="/posts/a0000070">Target note</a> (the longer one)'));
});

test('the render cache keeps a page that had to be read twice', () => {
  const dir = tmpDir('wl-cache-bracket-');
  const root = path.join(dir, 'notes');
  const cache = path.join(dir, 'links');
  write(root, 'citer.md', note('Citer', 'a0000080', '[[1\\]](https://example.com/a)'));
  const prof = profile(dir, root);
  const out1 = tmpDir('wl-out-cache-bracket-');
  const first = build(root, out1, prof, cache);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const out2 = tmpDir('wl-out-cache-bracket-');
  const second = build(root, out2, prof, cache);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /render cache: 1 of 1 pages reused/);
  assert.equal(page(out2, 'a0000080'), page(out1, 'a0000080'));
});

test('a wikilink without a readable title or without link text aborts instead of shipping a dead or empty link', () => {
  const root = tmpDir('wl-content-shapes-');
  write(root, 'target.md', note('Target note', 'a0000001', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000002', '[[Target note|]]\n\n[[Note:intro]]\n\n[[//host/x]]'));
  const r = build(root, tmpDir('wl-out-shapes-'));
  assert.notEqual(r.status, 0);
  const out = r.stderr + r.stdout;
  assert.match(out, /linker\.md:6: wikilink \[\[Target note\|\]\] has no link text/);
  assert.match(out, /linker\.md:8: wikilink \[\[Note:intro\]\] lost its title/);
  assert.match(out, /linker\.md:10: wikilink \[\[\/\/host\/x\]\] lost its title/);
});

test('the render cache does not hide a wikilink that stopped resolving: a rename or a new same-titled note re-converts the page', () => {
  const dir = tmpDir('wl-cache-');
  const root = path.join(dir, 'notes');
  const cache = path.join(dir, 'links');
  write(root, 'target.md', note('Old name', 'a0000040', 'Body.'));
  write(root, 'linker.md', note('Linker', 'a0000041', '[[Old name]]'));
  const prof = profile(dir, root);
  const first = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const second = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /render cache: 2 of 2 pages reused/);

  // The target is renamed; its abbrlink (and so its href) stays.
  write(root, 'target.md', note('New name', 'a0000040', 'Body.'));
  const renamed = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.notEqual(renamed.status, 0, 'a cached page must not keep a link whose title no longer exists');
  assert.match(renamed.stderr + renamed.stdout, /linker\.md:6: wikilink \[\[Old name\]\] matches no public note/);

  // Restored, the build passes again from the same cache; a new note that
  // takes the same title then makes the cached link ambiguous.
  write(root, 'target.md', note('Old name', 'a0000040', 'Body.'));
  const restored = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.match(restored.stdout, /render cache: 2 of 2 pages reused/);
  write(root, 'other.md', note('Old name', 'a0000042', 'A second note with the same title.'));
  const ambiguous = build(root, tmpDir('wl-out-cache-'), prof, cache);
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr + ambiguous.stdout, /is ambiguous between 2 public notes: other\.md, target\.md/, 'candidates in tree order');
});
