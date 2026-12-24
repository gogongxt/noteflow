import { test, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { injectAbbrlink, parseNote, readAbbrlink, splitSource } from '../src/content/frontmatter.ts';
import { computeAbbrlink, rawDateString } from '../src/content/abbrlink.ts';
import { boolArg, crc32Hex, datePart } from '../src/core/util.ts';
import { sanitize } from '../src/render/sanitize.ts';
import { strings } from '../src/site/strings.ts';
import { tocNav, tocRail } from '../src/site/toc.ts';
import { postprocess } from '../src/render/postprocess.ts';
import { scanTree, assertReserved, collectNodes, assertNoCaseCollision } from '../src/content/scan.ts';
import { collectChildPages, pageAt, resolveTree, rootHasIndex } from '../src/content/visibility.ts';
import { assignAbbrlinks } from '../src/content/abbrlink.ts';
import { sourceRelOf, type TreeNode } from '../src/core/types.ts';
import { makeAssetNamer, resolveAsset } from '../src/render/attachments.ts';
import { extractMermaid, figureHtml, mergeDiagramCss, sourceFigure } from '../src/render/mermaid.ts';
import type { RenderedDiagram } from '../src/render/mermaid.ts';
import { cleanupTmpDirs, tmpDir, writeFile, PNG } from './helpers.ts';

after(() => cleanupTmpDirs());

test('crc32 matches Python zlib.crc32', () => {
  assert.equal(crc32Hex('测试标题|2026-11-12'), '3b41732c');
  assert.equal(crc32Hex(''), '00000000');
});

test('boolArg: a positive flag is on when present, regardless of the default', () => {
  assert.equal(boolArg(undefined, false), false);
  assert.equal(boolArg(true, false), true);
  assert.equal(boolArg('true', false), true);
  assert.equal(boolArg(undefined, true), true);
  assert.equal(boolArg(false, true), false);
  assert.equal(boolArg('false', true), false);
});

test('abbrlink uses the date part only; empty when absent', () => {
  assert.equal(computeAbbrlink('t', '2026-11-12T10:30:00+08:00'), crc32Hex('t|2026-11-12'));
  assert.equal(computeAbbrlink('t', null), crc32Hex('t|'));
  assert.equal(datePart('2026-11-12T10:00:00+08:00'), '2026-11-12');
});

test('raw date string comes from frontmatter, not body', () => {
  const raw = '---\ndate: 2026-11-12T10:30:00+08:00\n---\n正文里有 date: 1999-01-01\n';
  const { yaml } = splitSource(raw);
  const { data } = parseNote(raw);
  assert.equal(rawDateString(yaml, data!), '2026-11-12T10:30:00+08:00');
});

const writeCases: Record<string, { raw: string; expect: RegExp }> = {
  normal: { raw: '---\ntitle: x\ndate: 2026-11-12\n---\n\n正文\n', expect: /title: x\ndate: 2026-11-12\nabbrlink: "abcd1234"\n---\n/ },
  crlf: { raw: '---\r\ntitle: x\r\n---\r\n\r\n正文\r\n', expect: /title: x\r\nabbrlink: "abcd1234"\r\n---\r\n/ },
  empty: { raw: '---\n---\n正文\n', expect: /^---\nabbrlink: "abcd1234"\n---\n正文\n$/ },
  dots: { raw: '---\ntitle: x\n...\n正文\n', expect: /title: x\nabbrlink: "abcd1234"\n\.\.\.\n正文/ },
  bom: { raw: '﻿---\ntitle: x\n---\n正文\n', expect: /^﻿---\ntitle: x\nabbrlink: "abcd1234"\n---\n/ },
};

for (const [name, { raw, expect }] of Object.entries(writeCases)) {
  test(`abbrlink write-back: ${name}`, () => {
    const out = injectAbbrlink(raw, 'abcd1234');
    assert.match(out, expect);
    const before = parseNote(raw).content;
    const after = parseNote(out);
    assert.equal(after.error, null);
    assert.equal(after.data?.abbrlink, 'abcd1234');
    assert.equal(after.content, before, 'body must stay byte-identical with no frontmatter mixed in');
  });
}

test('write-back: purely numeric abbrlink is quoted so YAML keeps the value', () => {
  const out = injectAbbrlink('---\ntitle: x\n---\n', '12345678');
  assert.match(out, /abbrlink: "12345678"/);
  assert.equal(parseNote(out).data?.abbrlink, '12345678');
  assert.equal(parseNote('---\nabbrlink: 12345678\n---\n').data?.abbrlink, 12345678);
});

test('write-back: a note met for the first time and lacking a date is dated by the build', () => {
  const raw = '---\ntitle: x\n---\nbody';
  const out = injectAbbrlink(raw, 'abcd1234', '', '2026-11-26');
  assert.match(out, /^---\ntitle: x\nabbrlink: "abcd1234"\ndate: 2026-11-26\n---\nbody$/);
  assert.equal(datePart((parseNote(out).data!.date as Date).toISOString()), '2026-11-26');
});

test('write-back: a note that already has a date keeps it; only the abbrlink is added', () => {
  const raw = '---\ntitle: x\ndate: 2020-01-01\n---\nbody';
  const out = injectAbbrlink(raw, 'abcd1234', '', '2026-11-26');
  assert.match(out, /^---\ntitle: x\ndate: 2020-01-01\nabbrlink: "abcd1234"\n---\nbody$/);
  assert.ok(!/2026-11-26/.test(out), 'an existing date is never overwritten');
});

test('a dated note first met here has a slug computed from its own date, not the build day', () => {
  const root = tmpDir();
  writeFile(root, 'a.md', '---\ntitle: a\ndate: 2020-01-01\n---\nbody');
  const { root: tree, pages } = resolveTree(scanTree(root).root);
  const byNode = new Map(pages.map((p) => [p.node, p]));
  const { labels } = assignAbbrlinks(tree as TreeNode, byNode, false, '2026-11-26');
  assert.deepEqual(labels, ['a']);
  assert.equal(pages[0].abbrlink, computeAbbrlink('a', '2020-01-01'), 'slug uses the written date');
});

test('write-back: unknown fields and key order are preserved', () => {
  const raw = '---\nz: 1\ntitle: x\ncustom: {a: 1}\n---\nbody';
  const out = injectAbbrlink(raw, 'deadbeef');
  assert.ok(out.startsWith('---\nz: 1\ntitle: x\ncustom: {a: 1}\nabbrlink: "deadbeef"\n---\nbody'));
});

// These stay blocked through sanitize even with channel 2 open: they are
// attack shapes no CSP hash makes safe, or markup the channel does not admit.
// Style values that fetch/execute are stopped later, in postprocess.
const BLOCKED = [
  '<iframe src="file:///etc/passwd"></iframe>',
  '<object data="x"></object>',
  '<embed src="x">',
  '<img src="//evil.example/pixel.png">',
  '<a href="javascript:alert(1)">j</a>',
  '<a href="JaVaScRiPt:alert(1)">j2</a>',
  '<a href="java\nscript:alert(1)">j3</a>',
  '<a href="//evil.com">e</a>',
  '<a href="data:text/html,<script>alert(1)</script>">d</a>',
  '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
  '<math><maction actiontype="statusline" xlink:href="javascript:alert(1)">x</maction></math>',
  // module scripts are dropped (no import resolution); only inert JSON survives.
  '<script type="module">import x from "https://evil.example/x.js"</script>',
];

for (const html of BLOCKED) {
  test(`sanitize blocks: ${html.slice(0, 50)}`, () => {
    const out = sanitize(html);
    assert.ok(!/<iframe|<object|<embed/i.test(out), `dangerous tag left behind: ${out}`);
    assert.ok(!/javascript:/i.test(out), `javascript: scheme left behind: ${out}`);
    assert.ok(!/data:text\/html|data:image\/svg/i.test(out), `dangerous data URI left behind: ${out}`);
    assert.ok(!/protocol-relative|\/\/evil\.com/i.test(out), `protocol-relative link left behind: ${out}`);
    assert.ok(!/type="module"/i.test(out), `module script left behind: ${out}`);
  });
}

// Channel 2 admits these; the build hashes their bytes into the CSP, so only
// written code runs. Verifying the admission is
// what keeps the whitelist honest — but it is a *guard rail*, not the guard:
// the CSP + audit (e2e) are what actually bound execution.
test('sanitize admits channel-2 inline code (it is hashed into the CSP, not dropped)', () => {
  const out = sanitize(
    '<script>window.viz = { start() { draw(); } }</script>' +
      '<style>.viz { transform: rotate(3deg) }</style>' +
      '<div class="viz" style="--d:120ms;animation-delay:var(--d)" onclick="viz.start()" onpointerdown="go()">start</div>',
  );
  assert.ok(out.includes('<script>window.viz'), out);
  assert.ok(out.includes('<style>.viz'), out);
  assert.ok(out.includes('class="viz"'), out);
  assert.ok(out.includes('style="--d:120ms;animation-delay:var(--d)"'), out);
  assert.ok(out.includes('onclick="viz.start()"'), out);
  assert.ok(out.includes('onpointerdown="go()"'), out);
});

test('sanitize admits channel-2 interactive elements: controls, SVG, canvas, handlers', () => {
  const out = sanitize(
    '<button type="button" onclick="play()" data-step="1">Play</button>' +
      '<input type="range" min="0" max="9" value="0" class="slider">' +
      '<canvas id="chart" width="320" height="180"></canvas>' +
      '<svg viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="4"></circle></svg>',
  );
  for (const frag of ['<button type="button" onclick="play()" data-step="1">', '<input type="range"', 'min="0"', 'class="slider"', '<canvas id="chart" width="320" height="180"></canvas>']) {
    assert.ok(out.includes(frag), `lost ${frag}: ${out}`);
  }
  // SVG presentation attrs survive lowercase; parse5 later restores their case.
  assert.ok(/<svg[^>]*viewbox="0 0 10 10"[^>]*>/.test(out) && out.includes('<circle cx="5" cy="5" r="4">'), out);
});

test('sanitize: authored inputs keep their attributes and stay interactive', () => {
  const out = sanitize(
    '<input type="checkbox" checked aria-label="pick">' +
      '<input type="text" name="q" placeholder="find" minlength="2" required>' +
      '<input type="range" min="0" max="9" value="0" oninput="go(this)">',
  );
  assert.ok(out.includes('type="checkbox"') && /\bchecked\b/.test(out) && out.includes('aria-label="pick"'), out);
  assert.ok(!out.includes('disabled'), `an authored control must not be disabled: ${out}`);
  assert.ok(out.includes('name="q"') && out.includes('placeholder="find"') && out.includes('minlength="2"'), out);
  assert.ok(out.includes('oninput="go(this)"'), out);
});

test('preservation regression: rich text, MathML, task lists, code highlighting, callouts', () => {
  const input =
    '<p><b>粗</b><br><span style="color:red">红</span></p>' +
    '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation></semantics></math>' +
    '<section id="中文" class="level2"><h2>中文</h2></section>' +
    '<ul class="task-list"><li><label><input type="checkbox" checked="" />done</label></li></ul>' +
    '<div class="sourceCode" id="cb1"><pre class="sourceCode js"><code class="sourceCode javascript"><span class="kw">const</span> <span class="op">=</span></code></pre></div>' +
    '<div class="callout" data-note="提示"><p>hi</p></div>' +
    '<figure><img src="/a.png"><figcaption>c</figcaption></figure>' +
    '<table><thead><tr><th style="text-align: left">a</th></tr></thead></table>' +
    '<del>d</del><sup>2</sup><sub>x</sub><kbd>K</kbd><mark>m</mark><details><summary>s</summary>b</details>';
  const out = sanitize(input);
  for (const frag of [
    '<b>粗</b>',
    '<br />',
    'style="color:red"',
    '<math display="inline" xmlns="http://www.w3.org/1998/Math/MathML">',
    'encoding="application/x-tex"',
    '<section id="中文" class="level2">',
    'type="checkbox"',
    'class="kw"',
    'class="op"',
    'class="callout" data-note="提示"',
    '<figure>',
    '<figcaption>',
    'style="text-align: left"',
    '<del>d</del>',
    '<kbd>K</kbd>',
    '<mark>m</mark>',
    '<details>',
    '<summary>s</summary>',
  ]) {
    assert.ok(out.includes(frag), `lost ${frag}; output: ${out}`);
  }
});

test('preservation regression: all skylighting classes are whitelisted', () => {
  const kate = ['alert', 'annotation', 'at', 'bn', 'bu', 'cf', 'ch', 'cn', 'co', 'cv', 'do', 'dt', 'dv', 'er', 'ex', 'fl', 'fu', 'im', 'in', 'kw', 'op', 'ot', 'pp', 'sc', 'ss', 'st', 'va', 'vs', 'wa'];
  const html = '<pre class="sourceCode"><code>' + kate.map((c) => `<span class="${c}">x</span>`).join('') + '</code></pre>';
  const out = sanitize(html);
  for (const c of kate) assert.ok(out.includes(`class="${c}"`), `highlight class lost: ${c}`);
});

test('custom classes on headings are preserved (the syntax guide promises {.accent} works)', () => {
  const out = sanitize('<section id="my-anchor" class="level2 accent"><h2 class="accent">带自定义锚点的标题</h2></section>');
  assert.ok(out.includes('class="level2 accent"'), `accent on section lost: ${out}`);
  assert.ok(out.includes('<h2 class="accent">'), `accent on h2 lost: ${out}`);
});

test('heading custom classes are all preserved now (channel 2 admits any class hook)', () => {
  const out = sanitize('<h2 class="accent evil" style="color:red">x</h2>');
  assert.ok(out.includes('class="accent evil"'), out);
  assert.ok(out.includes('style="color:red"'), out);
});

test('sanitize: style values pass through verbatim (the CSP hash covers the written bytes)', () => {
  const style = '--d:120ms;transform:rotate(3deg);width:1%';
  const out = sanitize(`<div style="${style}">x</div>`);
  assert.ok(out.includes(`style="${style}"`), `style value was rewritten: ${out}`);
});

test('parseArgs: boolean flags never consume a positional as their value', async () => {
  const { parseArgs } = await import('../src/core/util.ts');
  const a = parseArgs(['--check', 'notes', 'positional', '--content', 'x', '--no-mermaid', '--check']);
  assert.equal(a.check, true, '--check must stay boolean even followed by a positional');
  assert.deepEqual(a._, ['notes', 'positional']);
  assert.equal(a.content, 'x');
  assert.equal(a.mermaid, false, '--no-X must rewrite to X=false');
});

test('parseArgs: --flag=value inline form', async () => {
  const { parseArgs } = await import('../src/core/util.ts');
  const a = parseArgs(['--out=dist2', '--check']);
  assert.equal(a.out, 'dist2');
  assert.equal(a.check, true);
});

test('argPath: ~ and backslash fail like config values; absolute wins over the root', async () => {
  const { argPath } = await import('../src/core/util.ts');
  assert.equal(argPath('--content', 'notes', '/repo'), path.join('/repo', 'notes'));
  assert.equal(argPath('--out', '/srv/dist', '/repo'), '/srv/dist');
  assert.throws(() => argPath('--content', '~/notes', '/repo'), /--content must not start with ~/);
  assert.throws(() => argPath('--out', 'a\\b', '/repo'), /--out must use \/ separators/);
});

test('frontmatter: a leading --- thematic break is not a frontmatter block', async () => {
  const { parseNote } = await import('../src/content/frontmatter.ts');
  const raw = '---\n\nHello\n\nworld\n\n---\n\nMore prose';
  const r = parseNote(raw);
  assert.equal(r.error, null);
  assert.equal(r.content, raw, 'body must stay byte-identical, not swallowed as YAML');
  assert.equal(r.data?.title, undefined);
});

test('frontmatter: YAML with internal blank lines still parses', async () => {
  const { parseNote } = await import('../src/content/frontmatter.ts');
  const r = parseNote('---\ntitle: x\n\nabbrlink: "aabbccdd"\n---\nbody');
  assert.equal(r.error, null);
  assert.equal(r.data?.abbrlink, 'aabbccdd');
});

test('abbrlink write-back: an existing EMPTY abbrlink field is replaced, not refused', () => {
  const out = injectAbbrlink('---\ntitle: x\nabbrlink:\n---\nbody', 'abcd1234');
  assert.match(out, /abbrlink: "abcd1234"/);
  assert.equal(parseNote(out).data?.abbrlink, 'abcd1234');
  const out2 = injectAbbrlink('---\ntitle: x\nabbrlink: ""\n---\nbody', 'abcd1234');
  assert.match(out2, /abbrlink: "abcd1234"/);
  assert.equal(parseNote(out2).data?.abbrlink, 'abcd1234');
});

test('abbrlink write-back: a read-only content dir fails with an actionable error, not a raw EROFS', async () => {
  const { writeAbbrlinks } = await import('../src/content/abbrlink.ts');
  const dir = tmpDir('abbr-ro-');
  const file = path.join(dir, 'ro', 'note.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '---\ntitle: x\n---\n');
  // Stubbing fs is more portable than chmod (root and overlayfs ignore modes).
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = ((p: string, ...rest: unknown[]) => {
    if (String(p).endsWith('note.md.tmp')) throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
    return (realWrite as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.writeFileSync;
  try {
    assert.throws(() => writeAbbrlinks([{ path: file, text: 'x' }]), /content directory must be writable/);
  } finally {
    fs.writeFileSync = realWrite;
  }
});

test('sanitize: whitelisted data:image URIs survive (the img transform must not be dead code)', () => {
  const out = sanitize('<img src="data:image/png;base64,iVBORw0KGgo=" alt="i">');
  assert.ok(out.includes('src="data:image/png;base64,'), `data: image src was dropped: ${out}`);
  const bad = sanitize('<img src="data:image/svg+xml,<svg onload=alert(1)>">');
  assert.ok(!bad.includes('src="data:image/svg'), `svg data: URI must stay blocked: ${bad}`);
});

test('sanitize: pandoc width style on img survives (not style-whitelisted away)', () => {
  const out = sanitize('<img src="a.png" style="width:50.0%">');
  assert.ok(/width:\s*50(\.0+)?%/.test(out), `img width style was dropped: ${out}`);
});

test('encodePath: a literal % in a filename stays encoded (no %25→% un-escape)', async () => {
  const { encodePath } = await import('../src/core/util.ts');
  assert.equal(encodePath('a/50%.png'), 'a/50%25.png');
});

// One shared fixture root with the few attachments pp() cases reference.
const PP_ROOT = tmpDir();
writeFile(PP_ROOT, '技术笔记/img/demo.png', PNG);
writeFile(PP_ROOT, '技术笔记/img/a.png', PNG);
for (const n of ['b', 'c']) writeFile(PP_ROOT, `技术笔记/img/${n}.png`, PNG);
writeFile(PP_ROOT, '私人/img/secret.png', PNG);
writeFile(PP_ROOT, '技术笔记/媒体/clip.mp4', Buffer.from('fake mp4'));
writeFile(PP_ROOT, '技术笔记/媒体/cover.png', PNG);
writeFile(PP_ROOT, '技术笔记/媒体/song.mp3', Buffer.from('fake mp3'));
writeFile(PP_ROOT, '技术笔记/媒体/subs.vtt', 'WEBVTT\n');
writeFile(PP_ROOT, '私人/媒体/secret.mp4', Buffer.from('private mp4'));
// Widget-channel fixtures: a note may load code shipped next to itself.
writeFile(PP_ROOT, '技术笔记/widgets/clock.js', '// demo widget\n');
writeFile(PP_ROOT, '技术笔记/widgets/clock.css', '.w-clock{}\n');
writeFile(PP_ROOT, '私人/widgets/secret.js', '// private widget\n');

function ppCtx(overrides = {}) {
  const broken: unknown[] = [];
  const assets = makeAssetNamer(fs.realpathSync(PP_ROOT));
  const ctx = {
    // relDirOf(pageRelPath) is the resolution base for the relative-link
    // fixtures below — the directory part is functional, not cosmetic.
    pageRelPath: '技术笔记/语法测试.md',
    siteHost: 'example.com',
    basePath: '',
    contentRoot: '/',
    urlMap: new Map([
      ['技术笔记/Kubernetes/架构', '/posts/aaa'],
      ['README', '/posts/bbb'],
    ]),
    assets: { add: ({ srcRel }: { srcRel: string }) => assets.assign('p1', srcRel) },
    isPublicAsset: (rel: string) => !rel.startsWith('私人/'),
    isPrivatePage: (rel: string) => rel === '私人/日记',
    onBroken: (b: unknown) => broken.push(b),
    ...overrides,
  };
  return { ctx: ctx as never, broken };
}

function pp(html: string, overrides = {}) {
  const { ctx, broken } = ppCtx(overrides);
  const r = postprocess(html, ctx);
  return { html: r.html, toc: r.toc, broken, csp: r.csp };
}

test('link rewriting: relative .md → /posts/xxx (extensionless), anchor preserved', () => {
  const { html, broken } = pp('<a href="./Kubernetes/%E6%9E%B6%E6%9E%84.md#控制平面">x</a>');
  assert.equal(broken.length, 0);
  assert.ok(html.includes('href="/posts/aaa#%E6%8E%A7%E5%88%B6%E5%B9%B3%E9%9D%A2"'), html);
});

test('media: local <video>/<audio>/<source>/<track> sources and posters get hashed /assets/ URLs', () => {
  const { html, broken } = pp(
    '<video controls src="./媒体/clip.mp4" poster="./媒体/cover.png"><source src="./媒体/clip.mp4" type="video/mp4"><track src="./媒体/subs.vtt" kind="captions"></video>' +
      '<audio controls src="./媒体/song.mp3"></audio>',
  );
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.match(html, /<video controls="?"[^>]* src="\/assets\/p1\/clip\.[0-9a-f]{8}\.mp4"/, html);
  assert.match(html, /poster="\/assets\/p1\/cover\.[0-9a-f]{8}\.png"/, html);
  assert.match(html, /<source src="\/assets\/p1\/clip\.[0-9a-f]{8}\.mp4" type="video\/mp4"/, html);
  assert.match(html, /<track src="\/assets\/p1\/subs\.[0-9a-f]{8}\.vtt"/, html);
  assert.match(html, /<audio controls="?"[^>]* src="\/assets\/p1\/song\.[0-9a-f]{8}\.mp3"/, html);
  assert.match(html, /preload="metadata"/, 'video gets a metadata preload when the author gave none');
});

test('media: a private attachment fails closed like an image', () => {
  const { html } = pp('<video controls src="./../私人/媒体/secret.mp4"></video>');
  assert.ok(html.includes('(media not public)'), html);
  assert.ok(!html.includes('secret.mp4'), html);
});

test('media: only allowlisted off-site media ships; posters remain images', () => {
  const bad = pp('<video controls src="https://cdn.example.com/x.mp4"></video>');
  assert.equal(bad.broken.length, 1, JSON.stringify(bad.broken));
  assert.match(String((bad.broken[0] as { msg: string }).msg), /off-site/);
  assert.ok(!bad.html.includes('cdn.example.com'), 'the blocked URL is dropped, never shipped');

  for (const tag of ['audio', 'video', 'source']) {
    const ok = pp(`<${tag} src="https://dict.youdao.com/dictvoice?audio=compass&type=2"></${tag}>`);
    assert.equal(ok.broken.length, 0, `${tag}: ${JSON.stringify(ok.broken)}`);
    assert.ok(ok.html.includes('https://dict.youdao.com/dictvoice?audio=compass&amp;type=2') || ok.html.includes('https://dict.youdao.com/dictvoice?audio=compass&type=2'), tag);
  }
  const trick = pp('<audio src="https://dict.youdao.com.evil.example/x.mp3"></audio>');
  assert.equal(trick.broken.length, 1, 'origin match is exact, not a prefix');

  // A poster is an image (img-src allows https:) and a local one is rewritten.
  const ok = pp('<video controls src="./媒体/clip.mp4" poster="https://cdn.example.com/p.jpg"></video>');
  assert.equal(ok.broken.length, 0, JSON.stringify(ok.broken));
  assert.ok(ok.html.includes('poster="https://cdn.example.com/p.jpg"'), ok.html);
});

test('embed: a sole YouTube/Bilibili link becomes a sandbox-free provider iframe', async () => {
  const { parseEmbed } = await import('../src/render/embeds.ts');
  assert.equal(parseEmbed('https://youtu.be/KLuTLF3x9sA')?.src, 'https://www.youtube-nocookie.com/embed/KLuTLF3x9sA?rel=0');
  assert.equal(parseEmbed('https://www.youtube.com/watch?v=KLuTLF3x9sA&t=42')?.src, 'https://www.youtube-nocookie.com/embed/KLuTLF3x9sA?rel=0&start=42');
  assert.match(
    parseEmbed('https://www.bilibili.com/video/BV1j4411W7F7')?.src ?? '',
    /^https:\/\/player\.bilibili\.com\/player\.html\?bvid=BV1j4411W7F7&autoplay=0/,
    'autoplay=0 must be explicit: Bilibili autoplays when it is absent',
  );
  // Not a video page, a lookalike host, or a non-web scheme: stay a plain link.
  for (const href of ['https://www.youtube.com/', 'https://evil.example/youtu.be/x', 'javascript:alert(1)', 'https://youtu.be/short']) {
    assert.equal(parseEmbed(href), null, href);
  }

  const { html, broken } = pp('<p><a href="https://www.bilibili.com/video/BV1j4411W7F7" class="embed">看</a></p>');
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.ok(html.includes('<div class="embed" data-embed="bilibili">'), html);
  assert.ok(/<iframe[^>]+src="https:\/\/player\.bilibili\.com\/[^"]+"/.test(html), html);
  assert.ok(!/sandbox=/.test(html), 'Bilibili needs a non-sandboxed frame');
  assert.ok(!/allow="[^"]*autoplay/.test(html), 'the frame must not be granted autoplay');
  assert.ok(/<a class="embed-fallback"[^>]+target="_blank"/.test(html), 'the fallback link opens a new tab');
});

test('embed: a link inside a paragraph of prose is not turned into a frame', () => {
  const { html } = pp('<p>看看这个 <a href="https://youtu.be/KLuTLF3x9sA" class="embed">视频</a> 很有意思</p>');
  assert.ok(!html.includes('<iframe'), html);
});

test('sanitize: media keeps only passive attributes; autoplay/crossorigin are dropped, handlers kept for the CSP', () => {
  const out = sanitize(
    '<video controls autoplay crossorigin onerror="alert(1)" src="a.mp4" poster="p.png" width="640">' +
      '<track src="s.vtt" kind="captions" label="中文字幕" default></video>' +
      '<audio controls src="javascript:alert(1)"></audio>',
  );
  assert.ok(out.includes('controls'), out);
  assert.ok(out.includes('width="640"'), out);
  // Playback never autoplays and never crosses origins; an event handler is
  // channel-2 code the CSP will hash, so it survives sanitize.
  assert.ok(!/autoplay|crossorigin/.test(out), out);
  assert.ok(out.includes('onerror="alert(1)"'), 'a handler is kept for the CSP hash');
  assert.ok(out.includes('label="中文字幕"') && out.includes('default'), out);
  assert.ok(!out.includes('javascript:'), out);
});

test('sanitize: widget channel keeps src-only relative scripts and stylesheet links; stray attrs dropped', () => {
  const out = sanitize(
    '<script src="./widgets/clock.js" defer onload="evil()" async></script>' +
      '<script src="widgets/clock.js"></script>' +
      '<script src="./sub/dir/viz.min.js" defer></script>' +
      '<link rel="stylesheet" href="./widgets/clock.css" media="print">',
  );
  assert.ok(out.includes('<script src="./widgets/clock.js" defer></script>'), out);
  assert.ok(out.includes('<script src="widgets/clock.js"></script>'), out);
  assert.ok(out.includes('<script src="./sub/dir/viz.min.js" defer></script>'), out);
  assert.ok(/<link rel="stylesheet" href="\.\/widgets\/clock\.css"\s*\/?>/.test(out), out);
  // A src script carries exactly src+defer: onload/async/media are not its form.
  assert.ok(!/onload|async|media=/.test(out), out);
});

test('sanitize: a widget src that is external, absolute, dotfile or a wrong extension degrades to a span', () => {
  const out = sanitize(
    '<script src="https://evil.example.org/x.js"></script>' +
      '<script src="//evil.example.org/x.js"></script>' +
      '<script src="/abs/x.js"></script>' +
      '<script src=".hidden.js"></script>' +
      '<script src="./widgets/clock.css"></script>' +
      '<script src="javascript:alert(1).js"></script>' +
      '<link rel="stylesheet" href="https://evil.example.org/x.css">' +
      '<link rel="preload" href="./widgets/clock.css">' +
      '<link rel="stylesheet" href="./widgets/clock.js">',
  );
  // No sanctioned src/link survives; each bad one degrades to a plain span.
  assert.ok(!out.includes('<script') && !out.includes('<link'), out);
});

test('sanitize: a widget may climb out of its own page directory with ../', () => {
  // x/index.md referencing a sidecar beside x/ is the ordinary shape now.
  const out = sanitize('<script src="../widgets/clock.js" defer></script><link rel="stylesheet" href="../widgets/clock.css">');
  assert.ok(out.includes('<script src="../widgets/clock.js" defer></script>'), out);
  assert.ok(/<link rel="stylesheet" href="\.\.\/widgets\/clock\.css"/.test(out), out);
});

test('sanitize: an inline script body is channel-2 code, kept verbatim (not degraded)', () => {
  // Channel 2 keeps the body; the build hashes the exact bytes into the CSP.
  const out = sanitize('<script>alert(1)</script>');
  assert.ok(out.includes('<script>alert(1)</script>'), out);
});

test('channel 2: postprocess collects the exact CSP inputs and refuses a fetching style', () => {
  const ok = pp(
    '<style>.v { stroke: var(--fg) }</style>' +
      '<div class="v" style="--d:1s" onclick="go()" onpointerdown="down()">x</div>' +
      '<script>window.v = 1</script>',
  );
  assert.deepEqual([...ok.csp.styles].sort(), ['.v { stroke: var(--fg) }', '--d:1s'].sort());
  assert.deepEqual([...ok.csp.scripts].sort(), ['go()', 'down()', 'window.v = 1'].sort());
  assert.equal(ok.broken.length, 0);

  // CSS escapes decode before the check: `\75 rl(` is url(), and must fail.
  for (const css of ['url(http://x)', 'u\\72l(http://x)', 'image-set(x)', 'expression(1)', '@import url(x)']) {
    const bad = pp(`<div style="${css}">x</div>`);
    assert.equal(bad.broken.length, 1, `style should be refused: ${css}`);
    assert.ok(!bad.html.includes('style='), `refused style must not ship: ${bad.html}`);
  }
  const badBlock = pp('<style>@\\69mport "x.css";</style>');
  assert.equal(badBlock.broken.length, 1, 'an escaped @import in a style block must be refused');
  assert.ok(!badBlock.csp.styles.length, 'a refused style block must not enter the hash list');
});

test('channel 2: inert script types are not hashed; a live body is', () => {
  const r = pp('<script type="application/ld+json">{"@type":"Note"}</script><script>live()</script>');
  assert.deepEqual(r.csp.scripts, ['live()']);
});

test('postprocess: only a pandoc task-list checkbox is floored read-only', () => {
  const { html } = pp(
    '<ul class="task-list"><li><label><input type="checkbox" checked="">done</label></li></ul>' +
      '<input type="checkbox" aria-label="toggle" checked>' +
      '<input type="radio" name="pick">',
  );
  assert.match(html, /<input type="checkbox" checked\b[^>]* disabled\b/);
  assert.ok(!/<input type="checkbox" aria-label="toggle" checked\b[^>]* disabled/.test(html), 'an authored checkbox stays live');
});

test('sanitize: a checkbox outside a task list is untouched (no global disable)', () => {
  const out = sanitize('<ul class="plain"><li><input type="checkbox" checked></li></ul>');
  assert.ok(/\bchecked\b/.test(out), out);
  assert.ok(!out.includes('disabled'), out);
});

test('sanitize: channel-2 classes survive (any CSS-identifier name), theme w- classes included', () => {
  const out = sanitize('<div class="w-orbit callout-demo"><span class="w-x evil">t</span></div>');
  // Channel 2 needs ordinary class hooks; a class is a selector name only.
  assert.ok(out.includes('class="w-orbit callout-demo"'), out);
  assert.ok(out.includes('class="w-x evil"'), out);
});

test('sanitize: the built-in w- components keep their classes through the whitelist', () => {
  // The theme's component layer is spelled in prose (pandoc link/span/div
  // attributes), so every class must survive sanitize or the piece vanishes.
  const out = sanitize(
    '<a class="w-btn w-ghost" href="/">go</a>' +
      '<span class="w-chip">tag</span>' +
      '<div class="w-grid"><div class="w-card">c</div></div>' +
      '<div class="w-timeline"><div class="w-tl">e</div></div>',
  );
  for (const cls of ['w-btn', 'w-ghost', 'w-chip', 'w-grid', 'w-card', 'w-timeline', 'w-tl']) {
    assert.ok(out.includes(cls), `${cls} was filtered: ${out}`);
  }
});

test('widgets: script and link rewrite to hashed /assets/ URLs; the body never ships', () => {
  const { html, broken } = pp(
    '<script src="./widgets/clock.js" defer>stale body bytes</script>' +
      '<link rel="stylesheet" href="./widgets/clock.css">',
  );
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.match(html, /<script src="\/assets\/p1\/clock\.[0-9a-f]{8}\.js" defer=""><\/script>/, html);
  assert.match(html, /<link rel="stylesheet" href="\/assets\/p1\/clock\.[0-9a-f]{8}\.css"/, html);
  assert.ok(!html.includes('stale body'), html);
});

test('widgets: a missing file is a broken reference like any other', () => {
  const { broken } = pp('<script src="./widgets/none.js" defer></script>');
  assert.equal(broken.length, 1, JSON.stringify(broken));
  assert.match(String((broken[0] as { msg: string }).msg), /not found/);
});

test('widgets: a private widget reference disappears rather than publishing it', () => {
  const { html, broken } = pp('<script src="./widgets/secret.js" defer></script>', { pageRelPath: '私人/日记.md' });
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.ok(!/<script/.test(html) && !html.includes('secret'), html);
});

test('display math: wrapped in .equation with per-page (n) counter; inline math untouched', () => {
  const M = 'xmlns="http://www.w3.org/1998/Math/MathML"';
  const { html } = pp(
    `<p>inline <math ${M}><mi>x</mi></math> stays</p>` +
      `<p>alone <math display="block" ${M}><mi>a</mi></math></p>` +
      `<ul><li>text <math display="block" ${M}><mi>b</mi></math></li></ul>`,
  );
  assert.equal((html.match(/class="equation"/g) || []).length, 2, html);
  assert.ok(html.includes('class="eq-no">(1)</span>'), html);
  assert.ok(html.includes('class="eq-no">(2)</span>'), html);
  assert.ok(!/<span class="equation"><math [^>]*><mi>x/.test(html), html);
});

test('math labels and refs: \\label gives the equation an id, \\ref/\\eqref link to it', () => {
  const M = 'xmlns="http://www.w3.org/1998/Math/MathML"';
  const eq = (tex: string) =>
    `<p><math display="block" ${M}><semantics><mi>a</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></p>`;
  // The span shape is what pandoc emits when texmath rejects \ref.
  const { html, broken } = pp(
    `<p>see <span class="math inline">$\\ref{area}$</span> and <span class="math inline">$\\eqref{area}$</span></p>` +
      eq('A = \\pi r^2 \\label{area}'),
  );
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.ok(html.includes('<span class="equation" id="eq-area">'), html);
  assert.ok(html.includes('<a class="eq-ref" href="#eq-area">1</a>'), html);
  assert.ok(html.includes('<a class="eq-ref" href="#eq-area">(1)</a>'), html);
  assert.ok(!html.includes('\\ref'), 'raw TeX must not survive: ' + html);
});

test('math refs are fail-closed: missing target, duplicate label, unparsable formula', () => {
  const M = 'xmlns="http://www.w3.org/1998/Math/MathML"';
  const eq = (tex: string) =>
    `<p><math display="block" ${M}><semantics><mi>a</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math></p>`;

  const missing = pp('<p><span class="math inline">$\\ref{nope}$</span></p>');
  assert.equal(missing.broken.length, 1, JSON.stringify(missing.broken));
  assert.match(String((missing.broken[0] as { msg: string }).msg), /not found/);
  assert.ok(!missing.html.includes('nope'), missing.html);

  const dup = pp(eq('a \\label{d}') + eq('b \\label{d}'));
  assert.equal(dup.broken.length, 1, JSON.stringify(dup.broken));
  assert.match(String((dup.broken[0] as { msg: string }).msg), /duplicate/);

  // pandoc leaves the whole formula unparsed when \ref sits next to real math.
  const mixed = pp('<p><span class="math inline">$x = \\ref{d}$</span></p>' + eq('a \\label{d}'));
  assert.equal(mixed.broken.length, 1, JSON.stringify(mixed.broken));
  assert.match(String((mixed.broken[0] as { msg: string }).msg), /cannot parse/);

  const bad = pp(eq('a \\label{中文}'));
  assert.equal(bad.broken.length, 1, JSON.stringify(bad.broken));
  assert.match(String((bad.broken[0] as { msg: string }).msg), /invalid/);

  // Two labels on one equation resolve to a single id; refuse to guess.
  const twoLabels = pp(eq('a \\label{p} \\label{q}'));
  assert.equal(twoLabels.broken.length, 1, JSON.stringify(twoLabels.broken));
  assert.match(String((twoLabels.broken[0] as { msg: string }).msg), /several/);

  // \tag overrides the displayed number without advancing the counter (amsmath).
  const tag = pp(eq('a \\tag{7}') + eq('b') + '<p><span class="math inline">$\\eqref{t}$</span></p>' + eq('c \\tag{9} \\label{t}'));
  assert.equal(tag.broken.length, 0, JSON.stringify(tag.broken));
  assert.ok(tag.html.includes('class="eq-no">(7)</span>'), tag.html);
  assert.ok(tag.html.includes('class="eq-no">(2)</span>'), 'counter still advances past a tag: ' + tag.html);
  assert.ok(tag.html.includes('<a class="eq-ref" href="#eq-t">(9)</a>'), 'ref shows the tagged number: ' + tag.html);

  // Tag content the build cannot faithfully display must not be guessed at.
  const badTag = pp(eq('a \\tag{\\alpha}'));
  assert.equal(badTag.broken.length, 1, JSON.stringify(badTag.broken));
  assert.match(String((badTag.broken[0] as { msg: string }).msg), /unsupported/);

  // \ref left as literal text: pandoc read `$ \ref{a} $` as prose.
  const prose = pp('<p>see $ \\ref{d} $</p>');
  assert.equal(prose.broken.length, 1, JSON.stringify(prose.broken));
  assert.match(String((prose.broken[0] as { msg: string }).msg), /unrendered/);

  // The same string inside a fence is sample source and must not abort.
  const sample = pp('<pre><code>see $ \\ref{d} $</code></pre>');
  assert.equal(sample.broken.length, 0, JSON.stringify(sample.broken));

  // Literal prose about \href is not a stray \ref.
  const href = pp('<p>write &lt;\\href{https://x}&gt; here</p>');
  assert.equal(href.broken.length, 0, JSON.stringify(href.broken));
});

test('code blocks: every pre ships chrome; a hand-written div.sourceCode keeps its other children', () => {
  const { html } = pp(
    '<pre><code>plain</code></pre>' +
      '<div class="sourceCode"><pre class="js"><code>x</code></pre><p>note</p></div>',
  );
  // language-less: plain card, no head bar, icon-only corner copy
  assert.ok(html.includes('<div class="sourceCode code-plain"><div class="code-wrap"><button class="code-copy"'), html);
  const plain = html.slice(0, html.indexOf('</pre></div></div>'));
  assert.ok(!plain.includes('code-head'), html);
  assert.ok(!plain.includes('code-lang'), html);
  // with a language: head bar with the label
  assert.ok(html.includes('<span class="code-lang">js</span>'), html);
  assert.ok(/<\/pre><\/div><p>note<\/p><\/div>/.test(html), `sibling lost: ${html}`);

  // A fence title becomes a centered header; pandoc puts it on the <pre> for
  // an unhighlighted block and on the sourceCode div when highlighting.
  const plainTitle = pp('<pre class="ts" title="sort.ts"><code>x</code></pre>');
  assert.ok(plainTitle.html.includes('<span class="code-title">sort.ts</span><span class="code-lang">ts</span>'), plainTitle.html);
  assert.ok(!plainTitle.html.includes('title="sort.ts"'), 'the consumed title must not linger as a tooltip');
  const boxed = pp('<div class="sourceCode" title="app.ts"><pre class="ts"><code>x</code></pre></div>');
  assert.ok(boxed.html.includes('<span class="code-title">app.ts</span>'), boxed.html);
  assert.ok(!boxed.html.includes('title="app.ts"'), boxed.html);
  // Title without a language still earns a head bar (not a plain card).
  const titleOnly = pp('<pre title="notes"><code>x</code></pre>');
  assert.ok(titleOnly.html.includes('code-head') && !titleOnly.html.includes('code-plain'), titleOnly.html);
});

test('code blocks: only a long block ships the fold bar; the count is of rendered lines', () => {
  const fence = (n: number): string =>
    '<pre class="js"><code>' + Array.from({ length: n }, (_, i) => `line ${i}\n`).join('') + '</code></pre>';
  // The threshold in src/render/code-blocks.ts is 36 lines.
  assert.ok(!pp(fence(35)).html.includes('code-fold-bar'), '35 lines stay whole');
  const long = pp(fence(36)).html;
  assert.ok(long.includes('class="sourceCode code-fold"'), long);
  assert.ok(long.includes('<span class="code-fold-more">Show all 36 lines</span>'), long);
  // The toggle ships collapsed and with the full count already baked in.
  assert.match(long, /<button class="code-fold-btn" type="button" aria-expanded="false">/, long);
  assert.ok(!long.includes('is-expanded'), 'the folded state is the markup default');

  // Per-line highlight spans must not inflate the count: the newlines live in
  // the text between them, so 40 wrapped lines still read as 40.
  const highlighted = pp('<pre class="js"><code>' +
    Array.from({ length: 40 }, (_, i) => `<span id="cb${i}"><a href="#cb${i}"></a>x${i}</span>`).join('\n') +
    '</code></pre>').html;
  assert.ok(highlighted.includes('Show all 40 lines'), highlighted);
});

test('link rewriting: private target → plain text "(page not public)"', () => {
  const { html } = pp('<a href="../私人/日记.md">私密</a>');
  assert.ok(!/<a /.test(html), html);
  assert.ok(html.includes('(page not public)'));
  assert.ok(!html.includes('私密'), html);
});

test('link rewriting: missing target → build-failure callback (no silent keep)', () => {
  const { broken } = pp('<a href="./不存在.md">x</a>');
  assert.equal(broken.length, 1);
});

test('link rewriting: directory → index page; escaping the root → failure', () => {
  const { html } = pp('<a href="./Docker/">d</a>', {
    urlMap: new Map([['技术笔记/Docker', '/posts/idx.html']]),
    dirIndexHref: (r: string) => (r === '技术笔记/Docker' ? '/posts/idx.html' : null),
  });
  assert.ok(html.includes('href="/posts/idx.html"'), html);
  const out = pp('<a href="../../../越界.md">x</a>');
  assert.equal(out.broken.length, 1);
});

test('images: public → root-absolute /assets/<abbrlink>/; private → text', () => {
  const { html } = pp('<img src="./img/demo.png"><img src="../私人/img/secret.png">');
  assert.match(html, /src="\/assets\/p1\/demo\.[0-9a-f]{8}\.png"/, html);
  assert.ok(html.includes('(image not public)'), html);
  assert.ok(!html.includes('secret.png'), html);
});

test('images: a root-absolute src means the site root, not the note directory', () => {
  // The note lives in 技术笔记/, where ./img/demo.png is 技术笔记/img/demo.png.
  // A leading slash must not resolve against that directory.
  const { html, broken } = pp('<img src="/img/demo.png">');
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.ok(html.includes('src="/img/demo.png"'), html);
  assert.ok(!html.includes('/assets/'), html);
});

test('images: a root-absolute src carries the base path when the site has one', () => {
  const { html } = pp('<img src="/img/demo.png">', { basePath: '/noteflow' });
  assert.ok(html.includes('src="/noteflow/img/demo.png"'), html);
});

test('link policy: external URLs open a new tab, keeping the author href and rel', () => {
  const { html, broken } = pp(
    '<a href="https://x.com/a">1</a><a href="https://x.com/b" rel="nofollow">2</a>' +
      '<a href="https://example.com/posts/aaa">same host</a>' +
      '<a href="http://example.com/posts/bbb">same host, other scheme</a>' +
      '<a href="ftp://mirror.example.net/x">ftp</a>',
  );
  assert.equal(broken.length, 0);
  assert.ok(html.includes('<a href="https://x.com/a" target="_blank" rel="noopener noreferrer">'), html);
  // The author's rel tokens survive and gain ours.
  assert.ok(html.includes('<a href="https://x.com/b" rel="nofollow noopener noreferrer" target="_blank">'), html);
  assert.ok(html.includes('<a href="ftp://mirror.example.net/x" target="_blank" rel="noopener noreferrer">'), html);
  // The site's own host is navigation whatever the scheme.
  assert.ok(html.includes('<a href="https://example.com/posts/aaa">same host</a>'), html);
  assert.ok(html.includes('<a href="http://example.com/posts/bbb">same host, other scheme</a>'), html);
});

test('link policy: page navigation and in-page jumps stay in the current tab', () => {
  const { html } = pp(
    '<a href="./Kubernetes/架构.md">page</a><a href="#标题">anchor</a><a href="mailto:a@b.c">mail</a>',
  );
  assert.ok(html.includes('<a href="/posts/aaa">page</a>'), html);
  assert.ok(html.includes('<a href="#标题">anchor</a>'), html);
  assert.ok(html.includes('<a href="mailto:a@b.c">mail</a>'), html);
  assert.ok(!html.includes('target='), html);
});

test('link policy: a hand-written root-absolute /assets/ link is a download too; code blocks are untouched', () => {
  const { html } = pp(
    '<p><a href="/assets/abc/manual.pdf">dl</a></p>' +
      '<pre><code>&lt;a href="https://x.com/a"&gt;x&lt;/a&gt;</code></pre>',
  );
  assert.ok(html.includes('<a href="/assets/abc/manual.pdf" target="_blank" rel="noopener noreferrer">'), html);
  // Quoted markup inside a code block is never rewritten.
  assert.ok(!/https:\/\/x\.com\/a"[^>]*target=/.test(html), html);
});

test('link policy: an attachment download opens a new tab', () => {
  writeFile(PP_ROOT, '技术笔记/附件/手册.pdf', Buffer.from('%PDF'));
  const { html, broken } = pp('<a href="./附件/手册.pdf">pdf</a>');
  assert.equal(broken.length, 0, JSON.stringify(broken));
  assert.match(html, /href="\/assets\/p1\/[^"]+\.[0-9a-f]{8}\.pdf" target="_blank" rel="noopener noreferrer"/, html);
});

test('base path: hand-written root-absolute links/srcs carry the prefix, raw form preserved', () => {
  const { html } = pp(
    '<p><a href="/assets/p1/%E6%89%8B%E5%86%8C.pdf?v=2#x">pdf</a></p><video src="/assets/p1/clip.mp4"></video>',
    { basePath: '/noteflow' },
  );
  assert.ok(html.includes('href="/noteflow/assets/p1/%E6%89%8B%E5%86%8C.pdf?v=2#x"'), html);
  assert.ok(html.includes('src="/noteflow/assets/p1/clip.mp4"'), html);
  assert.ok(html.includes('target="_blank"'), 'a download keeps opening a new tab');
});

test('base path: no prefix leaves hand-written root-absolute URLs untouched', () => {
  const { html } = pp('<p><a href="/assets/p1/%E6%89%8B%E5%86%8C.pdf">pdf</a></p>');
  assert.ok(html.includes('href="/assets/p1/%E6%89%8B%E5%86%8C.pdf"'), html);
});

test('TOC extraction: id from the section, math subtree excluded from text', () => {
  const { toc } = pp(
    '<section id="内联-x-标题" class="level2"><h2>内联 <math><mi>x</mi><annotation encoding="application/x-tex">x</annotation></math> 标题</h2></section><section id="三级" class="level3"><h3>三级</h3></section>',
  );
  assert.deepEqual(toc, [
    { level: 2, id: '内联-x-标题', text: '内联 标题' },
    { level: 3, id: '三级', text: '三级' },
  ]);
});

test('TOC: a body H1 is an entry, keyed on its section id', () => {
  const { toc } = pp('<section id="正文标题" class="level1"><h1>正文标题</h1></section><section id="背景" class="level2"><h2>背景</h2></section>');
  assert.deepEqual(toc, [
    { level: 1, id: '正文标题', text: '正文标题' },
    { level: 2, id: '背景', text: '背景' },
  ]);
});

test('TOC rail: the title is a button that leads back to the top, with or without comments', () => {
  const t = strings('en');
  const toc = tocNav(t, [{ level: 1, id: 'one', text: 'One' }]);
  const withComments = tocRail(t, toc, '', true);
  const bare = tocRail(t, toc, '', false);
  assert.match(bare, /<div class="toc-head">\n<button type="button" class="toc-title" data-scroll-top><svg class="icon i-list"[^]*?<\/svg><span class="toc-title-label"><span class="toc-title-name">On this page<\/span><span class="toc-title-action">Jump to top<\/span><\/span><\/button>\n/, 'the icon and both labels are one button: the name it shows, and what it does when pointed at');
  assert.match(withComments, /<button type="button" class="toc-title" data-scroll-top>/, 'the comments do not decide whether it is there');
  assert.match(withComments, /\n<div class="toc-foot"><a class="toc-comments" href="#comments" data-scroll-comments><span class="toc-comments-label">Jump to comments<\/span><\/a><\/div>/);
  assert.ok(!bare.includes('data-scroll-comments'), 'no comments entry without comments');
  assert.match(tocRail(strings('zh'), toc, '', true), /<span class="toc-title-name">本页内容<\/span><span class="toc-title-action">跳转到顶部<\/span>/);
});

test('mermaid placeholder keeps its class and key through sanitize', () => {
  // Extraction happens before pandoc, so postprocess only sees the placeholder.
  const { html } = pp('<div class="mermaid-host" data-mermaid-key="p1-1"></div>');
  assert.ok(html.includes('class="mermaid-host"'), html);
  assert.ok(html.includes('data-mermaid-key="p1-1"'), html);
});

test('code block language names survive sanitizing (the copy button label depends on them)', () => {
  const { html } = pp('<pre class="sourceCode js"><code class="sourceCode javascript"><span class="kw">const</span></code></pre>');
  assert.ok(html.includes('class="sourceCode js"'), html);
  assert.ok(html.includes('class="sourceCode javascript"'), html);
  // Channel 2 admits arbitrary class hooks, so a made-up class now survives
  // (it is only a selector name); the property is what the CSP bounds, not the name.
  const other = pp('<p class="totally-made-up">x</p>');
  assert.ok(other.html.includes('totally-made-up'), other.html);
});

test('fenced-div callout normalization: class and title → semantic class + data-note', () => {
  const { html } = pp('<div class="callout warning" title="注意"><p>x</p></div>');
  assert.ok(html.includes('class="callout warning"'), html);
  assert.ok(html.includes('data-note="注意"'), html);
  assert.ok(!/\stitle=/.test(html), `title should be absorbed into data-note: ${html}`);
});

test('fenced-div callout without a title falls back to the kind name', () => {
  const { html } = pp('<div class="callout tip"><p>x</p></div>');
  assert.ok(html.includes('data-note="Tip"'), html);
});

test('GFM alert drops the pandoc-provided English title for the kind name', () => {
  const alert =
    '<div class="tip alert"><div class="title"><p>Tip</p></div><p>x</p></div>';
  const { html } = pp(alert);
  assert.ok(html.includes('class="callout tip"'), html);
  assert.ok(html.includes('data-note="Tip"'), html);
  assert.ok(!html.includes('>Tip<'), html);
  assert.ok(!html.includes('alert'), html);
});

test('emoji shortcodes keep their semantic attributes', () => {
  const { html } = pp('<p><span class="emoji" data-emoji="sparkles">✨</span></p>');
  assert.ok(html.includes('class="emoji"'), html);
  assert.ok(html.includes('data-emoji="sparkles"'), html);
});

test('caution and danger map to the same danger semantics, distinct from warning', () => {
  const { html } = pp('<div class="caution alert"><div class="title"><p>Caution</p></div><p>x</p></div>');
  assert.ok(html.includes('class="callout caution"'), html);
  assert.ok(html.includes('data-note="Danger"'), html);
});

test('scan: nodes are directories and loose .md leaves; hidden entries are skipped', () => {
  const root = tmpDir();
  writeFile(root, 'a.md', '---\ntitle: a\n---\n');
  writeFile(root, 'index.md', '---\ntitle: own\n---\n');
  fs.mkdirSync(path.join(root, 'b'));
  fs.mkdirSync(path.join(root, '.cache'));
  fs.mkdirSync(path.join(root, '_meta'));
  writeFile(root, '_draft.md', '---\ntitle: draft\n---\n');
  writeFile(root, 'sort.txt', 'b\n');
  const nodes = collectNodes(root);
  assert.deepEqual([...nodes.keys()].sort(), ['a', 'b'], 'index.md is the directory own page, not a child node');
});

test('sort.txt accepts a leaf written as x.md as well as x', () => {
  const root = tmpDir();
  writeFile(root, 'z.md', '---\ntitle: z\nabbrlink: "zzzz"\n---\n');
  writeFile(root, 'a.md', '---\ntitle: a\nabbrlink: "aaaa"\n---\n');
  writeFile(root, 'sort.txt', 'z.md\n');
  const { pages } = resolveTree(scanTree(root).root);
  assert.deepEqual(pages.map((p) => p.relPath), ['z', 'a'], 'z is pinned first, a sorts after');
});

test('scan: a loose x.md is a leaf page; index.md belongs to its directory', () => {
  const root = tmpDir();
  writeFile(root, 'a.md', '---\ntitle: a\n---\n');
  fs.mkdirSync(path.join(root, 'b'));
  writeFile(root, 'b/index.md', '---\ntitle: b\n---\n');
  writeFile(root, 'b/c.md', '---\ntitle: c\n---\n');
  const { root: tree } = scanTree(root);
  const a = tree.children.find((n) => n.name === 'a')!;
  assert.equal(a.pagePath, path.join(root, 'a.md'), 'a leaf is its own page file');
  assert.equal(a.dirPath, null, 'a leaf has no directory');
  assert.deepEqual(a.children, []);
  const b = tree.children.find((n) => n.name === 'b')!;
  assert.equal(b.pagePath, path.join(root, 'b/index.md'), "a directory's page is its index.md");
  assert.equal(b.children.find((n) => n.name === 'c')!.pagePath, path.join(root, 'b/c.md'));
});

test("scan: a directory's own page is index.md in any case", () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'b'));
  writeFile(root, 'b/Index.md', '---\ntitle: b\nabbrlink: "bbbb"\n---\n');
  const { pages } = resolveTree(scanTree(root).root);
  assert.deepEqual(pages.map((p) => p.relPath), ['b'], 'Index.md is b own page, not a leaf b/Index');
  assert.equal(sourceRelOf(pages[0]), 'b/Index.md', 'the edit link names the file as written');
});

test("scan: two files that both fold to index.md are refused", () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'b'));
  writeFile(root, 'b/index.md', '---\ntitle: b\n---\n');
  writeFile(root, 'b/INDEX.MD', '---\ntitle: c\n---\n');
  assert.throws(() => scanTree(root), /all name the directory's page/);
});

test('scan: a name shared by x.md and x/ is refused', () => {
  const root = tmpDir();
  writeFile(root, 'x.md', '---\n---\n');
  fs.mkdirSync(path.join(root, 'x'));
  assert.throws(() => scanTree(root), /both x\.md and x\/ exist/);
});

test('scan: _-prefixed entries are hidden', () => {
  const hidden = tmpDir();
  fs.mkdirSync(path.join(hidden, '_meta'));
  writeFile(hidden, 'x/_draft.md', '---\ntitle: draft\n---\n');
  writeFile(hidden, '_notes.md', '---\ntitle: notes\n---\n');
  const { root: tree } = scanTree(hidden);
  const x = tree.children.find((c) => c.name === 'x');
  assert.ok(x, 'the directory is still a node');
  assert.deepEqual(x!.children, [], 'a hidden file inside a directory is not a node');
  assert.deepEqual(tree.children.map((c) => c.name), ['x'], 'a hidden file or directory at the root is skipped');
});

test('reserved root-name collision raises', () => {
  for (const name of ['archives', 'login', 'logout']) {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, name));
    const { root: tree } = scanTree(root);
    assert.throws(() => assertReserved(tree), /fixed route/);
  }
});

test('case-folding collision check (independent of filesystem case behavior)', () => {
  const nodes = new Map([
    ['Posts', 'Posts'],
    ['posts', 'posts'],
  ]);
  assert.throws(() => assertNoCaseCollision(nodes, ''), /differing only by case/);
});

test('symbolic links always raise', () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'a'));
  fs.symlinkSync(path.join(root, 'a'), path.join(root, 'link'));
  assert.throws(() => scanTree(root), /symbolic link/);
});

test('public accepts a bare quoted boolean, rejects anything else', () => {
  const root = tmpDir();
  writeFile(root, 'a/index.md', '---\npublic: "true"\n---\n');
  writeFile(root, 'b/index.md', '---\npublic: "FALSE"\n---\n');
  writeFile(root, 'c/index.md', '---\ntitle: c\n---\n');
  const { pages } = resolveTree(scanTree(root).root);
  // Default is public, so `c` (no field) and `a` publish; `b` is sealed.
  assert.deepEqual(pages.map((p) => p.relPath).sort(), ['a', 'c']);
});

test('public rejects non-boolean spellings the parser did not coerce', () => {
  const root = tmpDir();
  writeFile(root, 'a/index.md', '---\npublic: "yes"\n---\n');
  assert.throws(() => resolveTree(scanTree(root).root), /YAML boolean/);
});

test('fail-closed: a sealed directory keeps children private, even one that says public: true', () => {
  const root = tmpDir();
  writeFile(root, '私人/index.md', '---\ntitle: p\npublic: false\n---\n');
  writeFile(root, '私人/子/index.md', '---\ntitle: c\npublic: true\n---\n');
  const { pages, privateItems } = resolveTree(scanTree(root).root);
  assert.equal(pages.length, 0);
  assert.equal(privateItems.length, 2);
});

test('published by default: a page with no public field is public', () => {
  const root = tmpDir();
  writeFile(root, 'a/index.md', '---\ntitle: a\n---\n');
  writeFile(root, 'a/b/index.md', '---\ntitle: b\n---\n');
  const { pages, privateItems } = resolveTree(scanTree(root).root);
  assert.deepEqual(pages.map((p) => p.relPath), ['a', 'a/b']);
  assert.deepEqual(privateItems, []);
});

test('a sealed directory also guards its attachments', () => {
  const root = tmpDir();
  writeFile(root, '机密/index.md', '---\ntitle: 机密目录\npublic: false\n---\n');
  writeFile(root, '机密/笔记/index.md', '---\ntitle: 笔记\n---\n');
  writeFile(root, '机密/img/secret.png', PNG);
  const { privateItems } = resolveTree(scanTree(root).root);
  const blocked = new Set(privateItems.flatMap((i) => [i.relPath, ...privateItems.map((j) => j.relPath + '/')]));
  assert.ok(blocked.has('机密') && blocked.has('机密/'), 'the seal is recorded at the node that starts it');
  assert.ok([...blocked].some((p) => '机密/img/secret.png'.startsWith(p)), 'an attachment below it falls under the record');
});

test('default public: only a public: false (own or above) keeps a page private', () => {
  // [the ancestor index.md's public, the page's own public, published?]
  const cells: [string | null, string | null, boolean][] = [
    [null, 'true', true],
    [null, null, true],
    [null, 'false', false],
    ['true', 'true', true],
    ['true', null, true],
    ['true', 'false', false],
    ['false', 'true', false],
    ['false', null, false],
    ['false', 'false', false],
  ];
  for (const [ancestor, own, expected] of cells) {
    const root = tmpDir();
    if (ancestor) writeFile(root, 'd/index.md', `---\npublic: ${ancestor}\n---\n`);
    writeFile(root, 'd/n/index.md', own ? `---\npublic: ${own}\n---\n` : '---\ntitle: n\n---\n');
    const { pages } = resolveTree(scanTree(root).root);
    assert.equal(pages.some((p) => p.relPath === 'd/n'), expected, `ancestor: ${ancestor}, page: ${own}`);
  }
});

test('a public: false seals its branch for good; a nested page cannot reopen it', () => {
  const root = tmpDir();
  writeFile(root, 'ai/index.md', '---\ntitle: ai\n---\n');
  writeFile(root, 'ai/a/index.md', '---\ntitle: a\n---\n');
  writeFile(root, 'ai/b/c/index.md', '---\ntitle: c\n---\n');
  writeFile(root, 'ai/closed/index.md', '---\npublic: false\n---\n');
  writeFile(root, 'ai/closed/x/index.md', '---\ntitle: x\n---\n');
  writeFile(root, 'ai/closed/reopen/index.md', '---\npublic: true\n---\n');
  writeFile(root, 'ai/closed/reopen/y/index.md', '---\ntitle: y\n---\n');
  const { pages, privateItems } = resolveTree(scanTree(root).root);
  // Unmarked pages publish by default; everything under the seal stays out.
  assert.deepEqual(pages.map((p) => p.relPath), ['ai', 'ai/a', 'ai/b/c']);
  assert.deepEqual(privateItems.filter((i) => i.kind === 'page').map((i) => i.relPath).sort(), ['ai/closed', 'ai/closed/reopen', 'ai/closed/reopen/y', 'ai/closed/x']);
  assert.deepEqual(privateItems.filter((i) => i.kind === 'dir'), [], 'every node here has an index.md of its own');
});

test('a grouping node is transparent: its pages surface on the nearest page-owning ancestor', () => {
  const root = tmpDir();
  writeFile(root, 'a/index.md', '---\ntitle: A\n---\n');
  writeFile(root, 'a/b/index.md', '---\ntitle: B\n---\n');
  // c has no index.md: a grouping node holding two pages.
  writeFile(root, 'a/c/e/index.md', '---\ntitle: E\n---\n');
  writeFile(root, 'a/c/f.md', '---\ntitle: F\n---\n');
  // d is a grouping node whose child g owns a page: g is itself the card,
  // so g's own child h stays off A's list.
  writeFile(root, 'a/d/g/index.md', '---\ntitle: G\n---\n');
  writeFile(root, 'a/d/g/h.md', '---\ntitle: H\n---\n');
  const { pages } = resolveTree(scanTree(root).root);
  const byNode = new Map(pages.map((p) => [p.node, p]));
  const a = pages.find((p) => p.relPath === 'a')!;
  assert.deepEqual(
    collectChildPages(a.node, byNode).map((p) => p.title),
    ['B', 'E', 'F', 'G'],
    'grouping nodes float their pages up; a page-owning child is one card, its own children stay off the list',
  );

  // A grouping node that also holds a nested grouping node still resolves
  // through both: the deepest page surfaces on A, the nearest page-owning one.
  const nested = tmpDir();
  writeFile(nested, 'a/index.md', '---\ntitle: A\n---\n');
  writeFile(nested, 'a/x/y/z/index.md', '---\ntitle: Z\n---\n');
  const r = resolveTree(scanTree(nested).root);
  const m = new Map(r.pages.map((p) => [p.node, p]));
  assert.deepEqual(collectChildPages(r.pages[0].node, m).map((p) => p.title), ['Z']);
});

test('an unrecognized public spelling fails the build even where it would have no effect', () => {
  const root = tmpDir();
  writeFile(root, 'd/index.md', '---\npublic: false\n---\n');
  writeFile(root, 'd/n/index.md', '---\npublic: "maybe"\n---\n');
  assert.throws(() => resolveTree(scanTree(root).root), /d\/n\/index\.md: frontmatter field public must be a YAML boolean/);
});

test('pageAt: what the build would do with a page, before it exists', () => {
  const root = tmpDir();
  writeFile(root, 'ai/index.md', '---\npublic: true\n---\n');
  writeFile(root, 'ai/closed/index.md', '---\npublic: false\n---\n');
  const at = (rel: string, own?: boolean) => pageAt(root, path.join(root, rel), own);
  assert.deepEqual(at('n'), { isPublic: true, sealed: false, scope: { gate: true } }, 'unmarked is published by default');
  assert.deepEqual(at('ai/deep/not yet'), { isPublic: true, sealed: false, scope: { gate: true } });
  assert.deepEqual(at('ai/closed/x'), { isPublic: false, sealed: true, scope: { gate: false } });
  assert.equal(pageAt(root, tmpDir()).isPublic, true, 'outside the content root nothing is sealed');
});

test("a page's own public: false seals it and everything below it", () => {
  const root = tmpDir();
  writeFile(root, 'p/index.md', '---\npublic: false\n---\n');
  writeFile(root, 'p/child/index.md', '---\ntitle: c\n---\n');
  const { pages } = resolveTree(scanTree(root).root);
  assert.deepEqual(pages.map((p) => p.relPath), []);
});

test('the content root has no page: a root-level index.md is reported, never read', () => {
  const root = tmpDir();
  assert.equal(rootHasIndex(root), false);
  writeFile(root, 'index.md', '---\npublic: false\n---\n');
  assert.equal(rootHasIndex(root), true);
  writeFile(root, 'a/index.md', '---\ntitle: a\n---\n');
  assert.deepEqual(resolveTree(scanTree(root).root).pages.map((p) => p.relPath), ['a'], 'the root index.md is not a node');
});

test('a directory without index.md is a bare grouping node with no page', () => {
  const root = tmpDir();
  writeFile(root, '图/img/a.png', PNG);
  writeFile(root, 't/index.md', '---\ntitle: t\n---\n');
  const { pages } = resolveTree(scanTree(root).root);
  assert.deepEqual(pages.map((p) => p.relPath), ['t']);
});

test('assets: escaping the root and symlink escapes are refused', () => {
  const root = tmpDir();
  writeFile(root, 'img/a.png', PNG);
  const outside = tmpDir();
  writeFile(outside, 'evil.png', PNG);
  fs.symlinkSync(path.join(outside, 'evil.png'), path.join(root, 'img/link.png'));
  const realRoot = fs.realpathSync(root);
  assert.ok(resolveAsset(realRoot, 'img/a.png'));
  assert.throws(() => resolveAsset(realRoot, '../evil.png'), /dotfiles|escapes the content root/);
  assert.throws(() => resolveAsset(realRoot, 'img/link.png'), /escapes the content root/);
});

test('mermaid extraction: both fenced and fenced-div forms recognized, source kept byte-exact', () => {
  const md = [
    '# 图',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '::: {.mermaid caption="时序"}',
    'sequenceDiagram',
    'A->>B: hi',
    ':::',
    '',
  ].join('\n');
  const { markdown, blocks } = extractMermaid(md, 'ab12');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].source, 'flowchart LR\n  A --> B');
  assert.equal(blocks[1].caption, '时序');
  assert.ok(markdown.includes('class="mermaid-host"'));
  assert.ok(!markdown.includes('```mermaid'), 'source should not remain in the document');
});

test('mermaid extraction: a quoted caption keeps its spaces in every fence/div form', () => {
  const forms = [
    ':::{.mermaid caption="The request/response handshake"}\nA->>B: x\n:::',
    '```mermaid {caption="The request/response handshake"}\nA->>B: x\n```',
    "```{.mermaid caption='The request/response handshake' #flow}\nA->>B: x\n```",
  ];
  for (const md of forms) {
    const { blocks } = extractMermaid(md, 'k');
    assert.equal(blocks[0].caption, 'The request/response handshake', md);
  }
  const { blocks } = extractMermaid('```{.mermaid caption="Cap" #flow}\nA-->B\n```', 'k');
  assert.equal(blocks[0].key, 'k-flow');
});

test('mermaid extraction: examples inside .demo and nested fences are not diagrams', () => {
  const md = [
    '::: {.demo}',
    '````markdown',
    '```mermaid',
    'A --> B',
    '```',
    '````',
    '```mermaid',
    'X --> Y',
    '```',
    ':::',
    '',
  ].join('\n');
  const { blocks } = extractMermaid(md, 'k');
  assert.deepEqual(blocks.map((b) => b.source), ['X --> Y']);
});

test('mermaid CSS: per-type shared rules emitted once and gated per theme, per-diagram rules stay hash-scoped', () => {
  const one: RenderedDiagram = {
    key: 'a',
    svg: '<svg data-mmd="h1"/>',
    css: 'svg[data-mmd="h1"] .ms0{stroke-width:1}',
    cssDark: '[data-theme="dark"] svg[data-mmd="h1"] .mp0{fill:#222}',
    typeCss: 'svg[data-mmd] .n{fill:#111}',
    typeCssDark: 'svg[data-mmd] .n{fill:#888} svg[data-mmd] .actor{filter:drop-shadow(1px 2px 2px rgba(185, 185, 185, 1))}',
  };
  const two: RenderedDiagram = {
    ...one,
    key: 'b',
    svg: '<svg data-mmd="h2"/>',
    css: 'svg[data-mmd="h2"] .ms0{stroke-width:2}',
    cssDark: '',
  };
  const { css, typeOf } = mergeDiagramCss([one, two]);
  const type = String(typeOf.get('a'));

  assert.equal(typeOf.get('a'), typeOf.get('b'), 'same diagram type should share one type id');
  // The shared block is emitted once per theme, each on its own page only.
  assert.ok(css.includes(`:root:not([data-theme="dark"]) svg[data-mmdt="${type}"] .n{fill:#111}`), css);
  assert.ok(
    // The dark themes shadow sequence actors in opaque grey; the site restyles it.
    css.includes(`[data-theme="dark"] svg[data-mmdt="${type}"] .n{fill:#888}`) &&
      css.includes(`[data-theme="dark"] svg[data-mmdt="${type}"] .actor{filter:drop-shadow(0 1px 2px rgba(0,0,0,0.55))}`),
    css,
  );
  assert.equal(css.split('fill:#111').length - 1, 1, css);
  assert.equal(css.split('fill:#888').length - 1, 1, css);
  // Per-drawing rules stay under their own hash.
  assert.ok(css.includes('svg[data-mmd="h1"] .ms0'));
  assert.ok(css.includes('svg[data-mmd="h2"] .ms0'));
  assert.ok(css.includes('[data-theme="dark"] svg[data-mmd="h1"] .mp0'));
  assert.ok(!css.includes('svg[data-mmd]'), 'a bare data-mmd selector should not remain');
});

test('mermaid figure: carries the shared type id so shared styles hit', () => {
  const html = figureHtml({ key: 'p-1', caption: '图注', svg: '<svg data-mmd="h1"></svg>', source: 'A --> B', type: 'tp1' });
  assert.ok(html.includes('data-mmdt="tp1"'), html);
  assert.ok(html.includes('data-mmd="h1"'), html);
  assert.ok(html.includes('<figcaption class="diagram-caption">图注</figcaption>'), html);
});

test('mermaid figure: the source panel ships with the diagram and defaults to the diagram', () => {
  const html = figureHtml({ key: 'p-1', caption: '', svg: '<svg data-mmd="h1"></svg>', source: 'flowchart LR\n  A --> B' });
  assert.ok(/<figure class="diagram" id="diagram-p-1" data-view="diagram">/.test(html), html);
  // The switch marks the diagram pressed and owns the source panel.
  assert.ok(html.includes('data-view="diagram" aria-controls="diagram-src-p-1" aria-pressed="true"'), html);
  assert.ok(html.includes('data-view="source" aria-controls="diagram-src-p-1" aria-pressed="false"'), html);
  assert.ok(html.includes('<span class="code-lang">mermaid</span>'), html);
  assert.ok(html.includes('flowchart LR\n  A --&gt; B'), html);
  // The copy affordance is the same button the code-block handler picks up.
  assert.ok(html.includes('<button class="code-copy" type="button" title="Copy source">'), html);
  // No source panel chrome in the caption-less figure beyond the switch.
  assert.ok(!html.includes('<figcaption'), html);
});

test('mermaid figure: an unrendered diagram shows its source without a view switch', () => {
  const html = sourceFigure('p-1', '说明', 'A --> B');
  assert.ok(html.includes('diagram-unrendered'), html);
  assert.ok(!html.includes('diagram-tabs'), html);
  assert.ok(html.includes('Diagram not prerendered'), html);
  assert.ok(html.includes('A --&gt; B'), html);
});

test('images: lazy loading added; block-level images become captioned figures, inline icons untouched', () => {
  const { html } = pp(
    '<p><img src="./img/a.png" alt="图注文字" /></p>' +
      '<p>文字 <img src="./img/b.png" alt="内联" width="24" /> 继续</p>' +
      '<p><img src="./img/c.png" alt="普通" /></p>',
  );
  assert.equal((html.match(/<figure>/g) || []).length, 2, html);
  assert.ok(html.includes('<figcaption>图注文字</figcaption>'), html);
  assert.ok(/loading="lazy"/.test(html));
  assert.ok(/data-inline/.test(html), 'small images should be marked inline, not wrapped in figures');
});

test('module import rewriting: only real imports are rewritten; nested paths fail closed', async () => {
  const { rewriteModuleImports } = await import('../src/build/static-assets.ts');
  const names = new Map([['search.js', 'search.abc12345.js'], ['media.js', 'media.def67890.js']]);
  assert.equal(
    rewriteModuleImports('loader ??= import("./search.js"); void import("./media.js");', names),
    'loader ??= import("./search.abc12345.js"); void import("./media.def67890.js");',
  );
  assert.equal(rewriteModuleImports('import x from "./search.js";', names), 'import x from "./search.abc12345.js";');
  assert.equal(rewriteModuleImports('const s = "./search.js";', names), 'const s = "./search.js";', 'plain strings should not be treated as modules');
  assert.throws(() => rewriteModuleImports('import("./sub/mod.js")', names), /unhandled relative import/, 'nested specifiers must abort the build');
  assert.throws(() => rewriteModuleImports('import("./missing.js")', names), /unhandled relative import/);
});

test('browser module emission order: dependencies first, entry last, cycles fail closed', async () => {
  const { topoOrder } = await import('../src/build/static-assets.ts');
  const sources = new Map([
    ['app.js', 'import { a } from "./spa.js";'],
    ['spa.js', 'import { b } from "./tabs.js"; import { c } from "./anchor.js";'],
    ['tabs.js', 'import { c } from "./anchor.js";'],
    ['anchor.js', 'export const c = 1;'],
  ]);
  const order = topoOrder(sources);
  assert.deepEqual(order, ['anchor.js', 'tabs.js', 'spa.js', 'app.js'], 'deterministic dependency-first order, entry last');
  // Diamond tie-break: an entry importing b then a must still emit a first.
  assert.deepEqual(
    topoOrder(new Map([['app.js', 'import "./b.js"; import "./a.js";'], ['a.js', 'export const a = 1;'], ['b.js', 'import "./a.js";']])),
    ['a.js', 'b.js', 'app.js'],
  );

  assert.throws(
    () => topoOrder(new Map([['app.js', 'import "./spa.js";'], ['spa.js', 'import "./app.js";']])),
    /cycle/,
    'a cycle must abort the build, not emit a broken graph',
  );
  assert.throws(
    () => topoOrder(new Map([['app.js', 'import "./nope.js";']])),
    /missing module/,
    'an unknown import 404s at runtime and must fail closed',
  );
});

test('link cards: sole-line link becomes a card keeping its attrs; inline and unknown stay plain; text is escaped', async () => {
  const { expandLinkCards } = await import('../src/render/link-preview.ts');
  const meta = {
    url: 'https://a.io/x',
    title: 'T <i> & more',
    desc: '</span><img onerror=alert(1)>',
    host: 'a.io',
  };
  const html =
    '<p><a href="https://a.io/x" class="accent link-preview" id="card1" title="docs">fallback</a></p>' +
    '<p>see <a href="https://a.io/x" class="link-preview">t</a> here</p>' +
    '<p><a href="https://b.io/y" class="link-preview">unknown</a></p>';
  const r = expandLinkCards(html, new Map([['https://a.io/x', meta]]));
  assert.equal(r.expanded, 1);
  // In-place mutation: href/id/title survive, the class is swapped in place, rel appended.
  assert.ok(r.html.includes('<p class="link-card-row"><a href="https://a.io/x" class="accent link-card" id="card1" title="docs" target="_blank" rel="noopener noreferrer">'));
  // External metadata only ever becomes text; the serializer escapes it.
  assert.ok(r.html.includes('T &lt;i&gt; &amp; more'));
  assert.ok(r.html.includes('&lt;/span&gt;&lt;img onerror=alert(1)&gt;'));
  assert.ok(!r.html.includes('<img onerror'));
  assert.ok(!r.html.includes('<i>'));
  // Inline among text and no-metadata links keep their plain shape.
  assert.ok(r.html.includes('see <a href="https://a.io/x" class="link-preview">t</a> here'));
  assert.ok(r.html.includes('<a href="https://b.io/y" class="link-preview">unknown</a>'));
});

test('link cards: a card for the site\'s own host stays in the current tab', async () => {
  const { expandLinkCards } = await import('../src/render/link-preview.ts');
  const cards = new Map([['https://example.com/posts/abc', { url: 'https://example.com/posts/abc', title: 'Own', desc: '', host: 'example.com' }]]);
  const html = '<p><a href="https://example.com/posts/abc" class="link-preview">own</a></p>';
  const r = expandLinkCards(html, cards, 'example.com');
  assert.equal(r.expanded, 1);
  assert.ok(!/link-card"[^>]*target=/.test(r.html), r.html);
  // A card for another host does open a new tab.
  const off = expandLinkCards('<p><a href="https://a.io/x" class="link-preview">x</a></p>',
    new Map([['https://a.io/x', { url: 'https://a.io/x', title: 'A', desc: '', host: 'a.io' }]]), 'example.com');
  assert.ok(/link-card" target="_blank" rel="noopener noreferrer"/.test(off.html), off.html);
});

test('link cards: a soft-break paragraph of card links promotes every link', async () => {
  const { expandLinkCards } = await import('../src/render/link-preview.ts');
  const cards = new Map([
    ['https://x.io/1', { url: 'https://x.io/1', title: 'X1', desc: '', host: 'x.io' }],
    ['https://y.io/2', { url: 'https://y.io/2', title: 'Y2', desc: '', host: 'y.io' }],
  ]);
  const html = '<p><a href="https://x.io/1" class="link-preview">a</a>\n<a href="https://y.io/2" class="link-preview">b</a></p>';
  const r = expandLinkCards(html, cards);
  assert.equal(r.expanded, 2);
  assert.equal((r.html.match(/class="link-card"/g) || []).length, 2);
  // One plain neighbor link in the same paragraph keeps all of them plain.
  const mixed = '<p><a href="https://x.io/1" class="link-preview">a</a>\n<a href="https://plain.io">plain</a></p>';
  assert.equal(expandLinkCards(mixed, cards).expanded, 0);
});

test('link cards: nothing to expand → byte-identical output (no round-trip churn)', async () => {
  const { expandLinkCards } = await import('../src/render/link-preview.ts');
  const html = '<p><svg><path d="M0 0"/></svg></p><p><a href="https://b.io/y" class="link-preview">x</a></p>';
  assert.strictEqual(expandLinkCards(html, new Map()).html, html);
});

test('link cards: letter avatar when no icon was fetched; host text is plain', async () => {
  const { expandLinkCards } = await import('../src/render/link-preview.ts');
  const meta = { url: 'https://7-zip.org/', title: '', desc: '', host: '7-zip.org' };
  const r = expandLinkCards('<p><a href="https://7-zip.org/" class="link-preview">7-Zip</a></p>', new Map([['https://7-zip.org/', meta]]));
  assert.ok(r.html.includes('class="lc-icon lc-glyph"'), 'no icon → letter avatar');
  assert.ok(r.html.includes('>7</span>'), 'first host alnum becomes the glyph');
  assert.ok(r.html.includes('>7-Zip</span>'), 'empty fetched title falls back to the link text');
});

test('link cards: collect only external http(s) hrefs from the final html', async () => {
  const { collectLinkPreviewHrefs } = await import('../src/render/link-preview.ts');
  const html =
    '<p><a href="https://a.io/x" class="link-preview">one</a></p>' +
    '<p><a href="/posts/abc/" class="link-preview">rewritten-internal</a></p>' +
    '<p><a href="mailto:someone@a.io" class="link-preview">mailto</a></p>' +
    '<p><a href="https://a.io/x" class="link-preview">dupe</a></p>';
  assert.deepEqual(collectLinkPreviewHrefs(html), ['https://a.io/x']);
});

test('link cards: refresh with fetch disabled keeps serving the cache', async () => {
  const { loadCards } = await import('../src/render/link-preview.ts');
  const dir = (await import('../tests/helpers.ts')).tmpDir('lp-cache-');
  const { writeFile } = await import('../tests/helpers.ts');
  writeFile(dir, 'cache.json', JSON.stringify({
    version: 1,
    entries: { 'https://a.io/x': { ok: true, at: 0, title: 'T', desc: 'D', host: 'a.io' } },
  }));
  const { cards, notes } = await loadCards(['https://a.io/x'], { cacheDir: dir, network: false, refresh: true });
  assert.equal(cards.size, 1, 'a contradictory --refresh-links --no-link-fetch must serve the cache');
  assert.equal(notes.length, 0);
});

test('link cards: cache entries failing the fresh-fetch invariants are ignored', async () => {
  const { loadCards } = await import('../src/render/link-preview.ts');
  const dir = (await import('../tests/helpers.ts')).tmpDir('lp-cache-');
  const { writeFile } = await import('../tests/helpers.ts');
  writeFile(dir, 'cache.json', JSON.stringify({
    version: 1,
    entries: {
      'https://svg.io/x': { ok: true, at: 0, title: 'T', desc: '', host: 'svg.io', icon: { mime: 'image/svg+xml', b64: 'AAAA' } },
      'https://fat.io/x': { ok: true, at: 0, title: 'T'.repeat(500), desc: '', host: 'fat.io' },
      'https://good.io/x': { ok: true, at: 0, title: 'T', desc: '', host: 'good.io' },
    },
  }));
  const { cards, notes } = await loadCards(['https://svg.io/x', 'https://fat.io/x', 'https://good.io/x'], { cacheDir: dir, network: false });
  assert.deepEqual([...cards.keys()], ['https://good.io/x'], 'only the sane entry may serve');
  assert.equal(notes.filter((n) => n.includes('fetch disabled')).length, 2, 'rejected entries degrade with a note');
});

test('link cards: head metadata extraction (og first, icon candidates ranked)', async () => {
  const { extractHead } = await import('../src/render/link-preview.ts');
  const head = extractHead(
    '<meta charset="utf-8"><title>plain</title>' +
      '<meta property="og:title" content="OG 标题">' +
      '<meta property="og:description" content="OG 描述">' +
      '<link rel="apple-touch-icon" href="/touch.png">' +
      '<link rel="shortcut icon" sizes="32x32" href="/f.png">' +
      '<link rel="icon" href="/icon.svg">',
  );
  assert.equal(head.ogTitle, 'OG 标题');
  assert.equal(head.ogDesc, 'OG 描述');
  assert.equal(head.title, 'plain');
  // Ranking only — an SVG candidate may be collected; the byte sniffer
  // decides what actually ships.
  assert.deepEqual(head.icons, ['/f.png', '/icon.svg', '/touch.png']);
});

test('link cards: SSRF guard blocks local and non-http targets (literal hosts, no DNS needed)', async () => {
  const { assertPublicHost } = await import('../src/render/link-preview.ts');
  for (const u of [
    'http://127.0.0.1:7060/',
    'http://10.1.2.3/',
    'http://192.168.1.1/',
    'http://172.16.0.9/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/', // Aliyun metadata, inside CGNAT 100.64/10
    'http://100.64.0.1/',
    'http://100.127.255.255/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:10.0.0.1]/',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => assertPublicHost(new URL(u)), /blocked/, `${u} must be blocked`);
  }
  // Just outside the blocked ranges (v4-mapped public too: compressed v6 forms
  // must parse, not fail closed into false blocks).
  await assert.doesNotReject(() => assertPublicHost(new URL('http://100.128.0.1/')));
  await assert.doesNotReject(() => assertPublicHost(new URL('http://172.32.0.1/')));
  await assert.doesNotReject(() => assertPublicHost(new URL('http://[::ffff:8.8.8.8]/')));
});

test('firstParagraph skips link-card rows: external og text is not the page description', async () => {
  const { firstParagraph } = await import('../src/site/index.ts');
  const html =
    '<p class="link-card-row"><a class="link-card" href="https://a.io/x"><span class="lc-title">External Title</span></a></p>' +
    '<p>真正的第一段正文。</p>';
  assert.equal(firstParagraph(html), '真正的第一段正文。');
  assert.equal(firstParagraph('<p class="link-card-row">only a card</p>'), '');
});

test('firstParagraph: a `>` inside a quoted attribute does not truncate the tag', async () => {
  const { firstParagraph } = await import('../src/site/index.ts');
  // A naive /<[^>]*>/ strip would cut this to ` 2">link and more`.
  const html = '<p>Hello <a href="/x" title="1 &gt; 2">link</a> and more</p>';
  assert.equal(firstParagraph(html), 'Hello link and more');
  assert.equal(firstParagraph('<p><abbr title="a > b">x</abbr></p>'), 'x');
});

test('datePart: single-digit month/day are padded; a non-existent date is null', () => {
  assert.equal(datePart('2022-8-12T17:42:15.000Z'), '2022-08-12');
  assert.equal(datePart('2022-8-1'), '2022-08-01');
  assert.equal(datePart('2026-02-30'), null, 'February has no 30th');
  assert.equal(datePart('2026-13-45'), null);
  assert.equal(datePart('2026-11-12T23:00:00.000-05:00'), '2026-11-12', 'the prefix date is used as written');
});

test('description: a non-string fails the build; a body-less page falls back to its first paragraph; the meta tag is cut near 160', async () => {
  const { descriptionOf } = await import('../src/site/helpers.ts');
  const root = tmpDir();
  writeFile(root, 'bad/index.md', '---\ntitle: T\npublic: true\ndescription: [a, b]\n---\nbody');
  assert.throws(() => resolveTree(scanTree(root).root), /description must be a string/);
  assert.equal(descriptionOf({ description: '  a subtitle ' } as never), 'a subtitle');
  assert.equal(descriptionOf({ description: null, html: '<p>正文第一段。</p>' } as never), '正文第一段。');
  assert.ok(Array.from(descriptionOf({ description: '长'.repeat(500) } as never)).length <= 161, 'the meta description is cut');
});

test('date: an unparseable frontmatter date fails the build instead of vanishing from archives', () => {
  const root = tmpDir();
  writeFile(root, 'a/index.md', '---\ntitle: T\npublic: true\ndate: 2026-02-30\n---\nbody');
  const { root: tree } = scanTree(root);
  assert.throws(() => resolveTree(tree), /date is not a valid YYYY-MM-DD date/);
});

test('output writes refuse a dist-relative path that escapes the root (crafted abbrlink)', async () => {
  const { writeDiff, writeMissing } = await import('../src/build/outputs.ts');
  const dist = tmpDir('out-escape-');
  const src = writeFile(tmpDir('out-src-'), 'attachments/a.mp4', 'bytes');
  for (const bad of ['posts/../../escaped/index.html', '../evil.txt', '/abs/path']) {
    assert.throws(() => writeDiff(dist, new Map([[bad, 'x']]), new Set()), /escapes the root/, bad);
    assert.throws(() => writeMissing(dist, bad, src), /escapes the root/, bad);
  }
  // Legitimate nested writes still work.
  writeDiff(dist, new Map([['posts/abcd/index.html', 'ok']]), new Set());
  assert.ok(fs.existsSync(path.join(dist, 'posts/abcd/index.html')));
  assert.ok(writeMissing(dist, 'assets/p/a.mp4', src), 'a fresh attachment copy must be written');
  assert.equal(fs.readFileSync(path.join(dist, 'assets/p/a.mp4'), 'utf8'), 'bytes');
  assert.ok(!writeMissing(dist, 'assets/p/a.mp4', src), 'an existing copy must not be rewritten');
});

test('writeDiff: stale attachments are collected, live ones are kept without being read', async () => {
  const { writeDiff } = await import('../src/build/outputs.ts');
  const dist = tmpDir('out-gc-');
  fs.mkdirSync(path.join(dist, 'assets/p'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'assets/p/live.aaaa.png'), 'live');
  fs.writeFileSync(path.join(dist, 'assets/p/stale.bbbb.png'), 'stale');
  fs.mkdirSync(path.join(dist, 'posts/old'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'posts/old/index.html'), 'old');

  const keep = new Set(['assets/p/live.aaaa.png']);
  // A stale attachment from a previous build (not in keep) must be collected
  // without its bytes ever being read: give the file unreadable permissions.
  fs.chmodSync(path.join(dist, 'assets/p/stale.bbbb.png'), 0o000);
  const r = writeDiff(dist, new Map([['posts/new/index.html', 'new']]), keep);
  assert.ok(fs.existsSync(path.join(dist, 'assets/p/live.aaaa.png')), 'a kept attachment must survive');
  assert.ok(!fs.existsSync(path.join(dist, 'assets/p/stale.bbbb.png')), 'a dropped attachment must be deleted');
  assert.ok(!fs.existsSync(path.join(dist, 'posts/old/index.html')), 'a dropped page must be deleted');
  assert.ok(fs.existsSync(path.join(dist, 'posts/new/index.html')));
  assert.equal(r.removed, 2);
  cleanupTmpDirs();
});

test('frontend.ts passes real warnings through instead of throwing', () => {
  // The wrapper is installed at import and calls the real emitWarning; a lost
  // spread there makes every non-suppressed warning throw ERR_INVALID_ARG_TYPE.
  const r = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import './src/build/frontend.ts'; process.emitWarning('a warning'); process.stdout.write('ok');"],
    { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' },
  );
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout, 'ok', 'a real warning must not abort the process');
});

// ---------------------------------------------------------------------------
// Base-path derivation (GitHub Pages sub-path deployment)
// ---------------------------------------------------------------------------
test('basePathOf: derived from the url pathname; empty for root deployments', async () => {
  const { basePathOf } = await import('../src/core/config.ts');
  assert.equal(basePathOf('https://example.com'), '');
  assert.equal(basePathOf('https://example.com/'), '');
  assert.equal(basePathOf('https://user.github.io/noteflow'), '/noteflow');
  assert.equal(basePathOf('https://user.github.io/noteflow/'), '/noteflow');
  assert.equal(basePathOf('https://user.github.io/a/b'), '/a/b');
});

test('siteUrlOf/siteRelOf: prefix and strip are inverse; stripping is fail-closed', async () => {
  const { siteUrlOf, siteRelOf } = await import('../src/core/config.ts');
  const url = 'https://user.github.io/noteflow';
  assert.equal(siteUrlOf(url, '/posts/x'), '/noteflow/posts/x');
  assert.equal(siteUrlOf(url, 'posts/x'), '/noteflow/posts/x');
  assert.equal(siteUrlOf('https://example.com', '/posts/x'), '/posts/x');
  assert.equal(siteRelOf(url, '/noteflow/posts/x'), '/posts/x');
  assert.equal(siteRelOf(url, '/noteflow'), '/');
  assert.throws(() => siteRelOf(url, '/posts/x'), /missing the site's base path/);
  // Root deployment: both are the identity.
  assert.equal(siteRelOf('https://example.com', '/posts/x'), '/posts/x');
});

test('absUrl: base path applied exactly once, whether the path is site-rel or an emitted href', async () => {
  const { absUrl } = await import('../src/site/helpers.ts');
  const site = { url: 'https://user.github.io/noteflow', siteName: 't', lang: 'en', postPattern: '/posts/{abbrlink}', pageSize: { home: 5, feed: 5 } };
  assert.equal(absUrl(site, '/feed.xml'), 'https://user.github.io/noteflow/feed.xml');
  assert.equal(absUrl(site, '/noteflow/feed.xml'), 'https://user.github.io/noteflow/feed.xml');
  assert.equal(absUrl(site, '/noteflow/posts/abc'), 'https://user.github.io/noteflow/posts/abc');
  assert.equal(absUrl({ ...site, url: 'https://example.com' }, '/'), 'https://example.com/');
});

test('postHref/postOutRel: href carries the prefix, the disk path does not', async () => {
  const { postHref, postOutRel } = await import('../src/site/aggregates.ts');
  const site = { url: 'https://user.github.io/noteflow', siteName: 't', lang: 'en', postPattern: '/posts/{abbrlink}', pageSize: { home: 5, feed: 5 } };
  assert.equal(postHref(site, 'abc'), '/noteflow/posts/abc');
  assert.equal(postOutRel(site, postHref(site, 'abc')), 'posts/abc/index.html');
  assert.equal(postOutRel({ ...site, url: 'https://example.com' }, '/posts/abc'), 'posts/abc/index.html');
});

test('footer: the theme mark, the linked © line and the author credit, all optional', async () => {
  const { footer } = await import('../src/site/footer.ts');
  const base = { url: 'https://example.com', siteName: 'my notes', lang: 'en', postPattern: '/posts/{abbrlink}', pageSize: { home: 5, feed: 5 } };
  const ctx = (site: object, builtAt = new Date('2026-03-04T00:00:00Z')) =>
    ({ site, builtAt, t: strings('en'), assets: { mark: '/static/img/mark.abc12345.png' } }) as unknown as Parameters<typeof footer>[0];

  const plain = footer(ctx(base));
  assert.ok(plain.startsWith('<footer class="site-footer" data-region="footer">'), 'the footer is a semantic, swappable region');
  // Without copyrightUrl the © line is this project's link; the mark is not on it.
  assert.ok(
    plain.includes('<a class="foot-copy" href="https://github.com/gogongxt/noteflow" target="_blank" rel="noopener noreferrer">© 2026 my notes</a>'),
    plain,
  );
  assert.ok(plain.indexOf('logo-mark') < plain.indexOf('foot-copy'), 'the © line carries no mark: the mark belongs to the leading credit');
  // The generator credit opens the row with the theme mark and the name as one
  // target.
  assert.ok(
    plain.includes(
      '<span class="foot-powered">Powered by <a class="foot-project" href="https://github.com/gogongxt/noteflow" target="_blank" rel="noopener noreferrer"><img class="logo-mark" src="/static/img/mark.abc12345.png" alt="" decoding="async">NoteFlow</a></span>',
    ),
    plain,
  );
  assert.ok(!plain.includes('foot-by') && !plain.includes('foot-icp'), plain);

  // since → a year range; a custom template interpolates year and site.
  const ranged = footer(ctx({ ...base, footer: { since: 2024, copyright: 'Copyright {year} · {site}' } }));
  assert.ok(ranged.includes('Copyright 2024–2026 · my notes'), ranged);
  assert.ok(footer(ctx({ ...base, footer: { since: 2026 } })).includes('© 2026 my notes'), 'a current-year since stays one year');

  // A configured copyrightUrl still wins: a site path gains the base path,
  // another host opens a new tab. The mark stays on the generator credit.
  const prefixed = footer(ctx({ ...base, url: 'https://user.github.io/noteflow', footer: { copyrightUrl: '/about' } }));
  assert.ok(prefixed.includes('<a class="foot-copy" href="/noteflow/about">© 2026 my notes</a>'), prefixed);
  assert.ok(prefixed.includes('<img class="logo-mark"'), 'the mark stays on the generator credit');
  const sameHost = footer(ctx({ ...base, url: 'https://user.github.io/noteflow', footer: { copyrightUrl: 'https://user.github.io/noteflow/archives' } }));
  assert.ok(sameHost.includes('<a class="foot-copy" href="https://user.github.io/noteflow/archives">'), 'same-host links stay in the tab');
  const offsite = footer(ctx({ ...base, footer: { copyrightUrl: 'https://pandoc.org' } }));
  assert.ok(offsite.includes('<a class="foot-copy" href="https://pandoc.org" target="_blank" rel="noopener noreferrer">'), offsite);
  // credit: false keeps the © line as a text link but drops the mark and the
  // generator credit.
  const noCredit = footer(ctx({ ...base, footer: { copyrightUrl: '/about', credit: false } }));
  assert.ok(!noCredit.includes('logo-mark') && noCredit.includes('<a class="foot-copy" href="/about">© 2026 my notes</a>'), noCredit);
  assert.ok(!noCredit.includes('foot-powered') && !noCredit.includes('NoteFlow'), 'credit: false drops the generator credit');
  // Without copyrightUrl a creditless © line is plain text, unlinked.
  const unlinked = footer(ctx({ ...base, footer: { credit: false } }));
  assert.ok(unlinked.includes('<span class="foot-copy">© 2026 my notes</span>') && !unlinked.includes('github.com/gogongxt/noteflow'), unlinked);
  // The credit leads the row, the © line follows it on the left, and the
  // filing number closes the row on the right.
  const both = footer(ctx({ ...base, footer: { icp: 'X' } }));
  assert.ok(
    both.indexOf('foot-powered') < both.indexOf('foot-copy') && both.indexOf('foot-copy') < both.indexOf('foot-icp'),
    both,
  );

  // By <author>, optionally linked; unset renders nothing.
  assert.ok(footer(ctx({ ...base, footer: { author: 'gogongxt' } })).includes('<span class="foot-by">By gogongxt</span>'));
  assert.ok(
    footer(ctx({ ...base, footer: { author: 'gogongxt', authorUrl: 'https://github.com/gogongxt' } })).includes(
      '<span class="foot-by">By <a class="foot-author" href="https://github.com/gogongxt" target="_blank" rel="noopener noreferrer">gogongxt</a></span>',
    ),
  );
  assert.ok(!footer(ctx({ ...base, footer: { authorUrl: 'https://github.com/x' } })).includes('foot-by'), 'authorUrl without an author renders nothing');

  // credit: false drops the theme mark; the © text then renders unlinked.
  const icp = footer(ctx({ ...base, footer: { icp: '京ICP备00000000号', credit: false } }));
  assert.ok(icp.includes('<a class="foot-icp" href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">京ICP备00000000号</a>'), icp);
  assert.ok(icp.includes('<span class="foot-copy">© 2026 my notes</span>'), 'credit: false leaves a plain © line');
  const custom = footer(ctx({ ...base, footer: { icp: 'X', icpUrl: 'https://example.org/icp' } }));
  assert.ok(custom.includes('href="https://example.org/icp"'), custom);

  // Every configured string is escaped, including the template itself.
  const hostile = footer(ctx({ ...base, footer: { copyright: '© {year} <script>alert(1)</script>', author: '<b>me</b>', icp: '<b>x</b>' } }));
  assert.ok(!hostile.includes('<script>') && !hostile.includes('<b>'), hostile);
});

test('config file missing: one readable line, not a module-resolution stack trace', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  // The usual cause: a --config path that still names the old .ts profile.
  await assert.rejects(
    loadConfig(path.join(tmpDir('nf-cfg-missing-'), 'site.config.docs.ts')),
    /^BuildError: config file not found: .*site\.config\.docs\.ts$/,
  );
});

test('config: a bad value names the file that set it, and a partial override merges', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const root = tmpDir('nf-cfg-origin-');
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(
    path.join(root, 'site.config.mjs'),
    "export default { url: 'https://example.com', siteName: 'base', pageSize: { home: 3, feed: 4 } };\n",
  );
  // Only the keys it changes: the rest stays from the profile and DEFAULTS.
  fs.writeFileSync(
    path.join(root, 'notes', 'site.config.local.mjs'),
    "export default { siteName: 'mine', footer: { author: 'me' } };\n",
  );
  const cfg = await loadConfig(undefined, undefined, root);
  assert.deepEqual(
    { siteName: cfg.siteName, url: cfg.url, pageSize: cfg.pageSize, footer: cfg.footer, contentDir: cfg.contentDir },
    { siteName: 'mine', url: 'https://example.com', pageSize: { home: 3, feed: 4 }, footer: { author: 'me' }, contentDir: 'notes' },
  );

  // A bad value in the override points at the override, not the neutral file.
  fs.writeFileSync(path.join(root, 'notes', 'site.config.local.mjs'), "export default { pageSize: { home: 0, feed: 1 } };\n");
  await assert.rejects(loadConfig(undefined, undefined, root), /^BuildError: site\.config\.local\.mjs: pageSize\.home must be a positive integer$/);

  // A --config profile outside the root names itself, not site.config.mjs.
  const profile = path.join(tmpDir('nf-cfg-prof-'), 'my-site.mjs');
  fs.writeFileSync(profile, "export default { siteName: 'x' };\n");
  await assert.rejects(loadConfig(profile), /my-site\.mjs: url is required/);

  // No url anywhere: the required key is reported against the base profile.
  fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { lang: 'en' };\n");
  fs.rmSync(path.join(root, 'notes', 'site.config.local.mjs'));
  await assert.rejects(loadConfig(undefined, undefined, root), /site\.config\.mjs: url is required/);
});

test('config validation: an unknown key fails the build instead of silently doing nothing', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-cfg-keys-');
  const write = (name: string, src: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `export default { url: 'https://example.com', siteName: 't', lang: 'en', ${src} };\n`);
    return file;
  };
  const ok = await loadConfig(write('ok.mjs', "postPattern: '/posts/{abbrlink}', pageSize: { home: 1, feed: 1 },"));
  assert.equal(ok.lang, 'en');
  // A typo — in the profile or the personal override — names the file and the key.
  await assert.rejects(loadConfig(write('bad.mjs', 'siteNmae: "x",')), /bad\.mjs: unknown key 'siteNmae'/);
  // repoUrl becomes an href: a non-http(s) value would be a broken or unsafe link.
  await assert.rejects(loadConfig(write('bad-url.mjs', "repoUrl: 'javascript:alert(1)',")), /bad-url\.mjs: repoUrl must be an absolute http\(s\) URL/);
  const root = tmpDir('nf-cfg-keys-');
  fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { url: 'https://example.com', siteName: 't', lang: 'en', pageSize: { home: 1, feed: 1 } };\n");
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, 'notes', 'site.config.local.mjs'), 'export default { footr: {} };\n');
  await assert.rejects(loadConfig(undefined, undefined, root), /site\.config\.local\.mjs: unknown key 'footr'/);
});

test('config validation: absolute path fields load as-is; ~ and backslashes are rejected', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-cfg-paths-');
  const write = (name: string, src: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `export default { url: 'https://example.com', siteName: 't', lang: 'en', ${src} };\n`);
    return file;
  };
  const ok = await loadConfig(write('ok.mjs', "contentDir: '../notes',"));
  assert.equal(ok.contentDir, '../notes');
  const abs = await loadConfig(write('abs.mjs', "cacheDir: '/tmp/noteflow-cache',"));
  assert.equal(abs.cacheDir, '/tmp/noteflow-cache');
  const bad: [string, RegExp][] = [
    ["contentDir: '~/.cache/notes',", /contentDir must not start with ~/],
    ["themeDir: 'themes\\\\default',", /themeDir must use \/ separators/],
    ["outDir: '',", /outDir must be a non-empty string/],
    ["siteIcon: '',", /siteIcon must be a non-empty string/],
    ["siteIcon: 'https://example.org/logo.svg',", /siteIcon must be a local/],
    ["siteIcon: '//example.org/logo.png',", /siteIcon must be a local/],
    ["siteIcon: 'settings.json',", /siteIcon must be a local/],
  ];
  for (const [src, re] of bad) {
    await assert.rejects(loadConfig(write(`bad-${Math.random()}.mjs`, src)), re, src);
  }
});

test('config validation: the mermaid block takes a known theme and CSS colours only', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-cfg-mermaid-');
  const write = (name: string, mermaid: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `export default { url: 'https://example.com', siteName: 't', lang: 'en', pageSize: { home: 1, feed: 1 }, ${mermaid} };\n`);
    return file;
  };
  const ok = await loadConfig(write('ok.mjs', "mermaid: { theme: 'redux-color', themeVariables: { primaryColor: '#ECECFE', lineColor: 'rgb(40, 37, 61)' } },"));
  assert.equal(ok.mermaid!.theme, 'redux-color');
  assert.equal(ok.mermaid!.themeVariables!.primaryColor, '#ECECFE');
  await assert.rejects(loadConfig(write('bad-theme.mjs', "mermaid: { theme: 'sunset' },")), /bad-theme\.mjs: mermaid\.theme must be one of/);
  // A color value that is not a colour would paint nothing, or reach into a url().
  await assert.rejects(
    loadConfig(write('bad-color.mjs', "mermaid: { themeVariables: { primaryColor: 'url(http://x/y.png)' } },")),
    /bad-color\.mjs: mermaid\.themeVariables\.primaryColor must be a CSS colour/,
  );
  // The font is measured by the renderer; an override would desync metrics.
  await assert.rejects(
    loadConfig(write('bad-font.mjs', "mermaid: { themeVariables: { fontFamily: 'Comic Sans' } },")),
    /mermaid\.themeVariables\.fontFamily is set from the theme/,
  );
});

test('config validation: footer shape is checked up front, not mid-build', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-cfg-');
  const base = "url: 'https://example.com',\nsiteName: 't',\nlang: 'en',\npostPattern: '/posts/{abbrlink}',\npageSize: { home: 5, feed: 5 }";
  const write = (name: string, footer: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `export default {\n${base},\n${footer}\n};\n`);
    return file;
  };
  const ok = await loadConfig(write('ok.mjs', "footer: { copyright: '© {year}', since: 2024, credit: false, icp: 'x', author: 'me', authorUrl: 'mailto:me@x.y', copyrightUrl: '/about' },"));
  assert.equal(ok.footer!.since, 2024);
  assert.equal(ok.footer!.author, 'me');

  const bad: [string, RegExp][] = [
    ["footer: 'nope',", /footer must be an object/],
    ['footer: [],', /footer must be an object/],
    ["footer: { copyright: '  ' },", /footer\.copyright must be a non-empty string/],
    ["footer: { author: '' },", /footer\.author must be a non-empty string/],
    ['footer: { since: 24 },', /footer\.since must be a four-digit year/],
    ['footer: { since: 2024.5 },', /footer\.since must be a four-digit year/],
    ["footer: { credit: 'no' },", /footer\.credit must be a boolean/],
    ["footer: { copyrightUrl: 'javascript:alert(1)' },", /footer\.copyrightUrl must start with/],
    ["footer: { authorUrl: '//evil.example/x' },", /footer\.authorUrl must start with/],
    ["footer: { icp: 'x', icpUrl: 'pandoc.org' },", /footer\.icpUrl must start with/],
  ];
  for (const [src, re] of bad) {
    await assert.rejects(loadConfig(write(`bad-${Math.random()}.mjs`, src)), re, src);
  }
});

test('config validation: the edit block is checked up front, not mid-build', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-cfg-edit-');
  const base = "url: 'https://example.com',\nsiteName: 't',\nlang: 'en',\npostPattern: '/posts/{abbrlink}',\npageSize: { home: 5, feed: 5 }";
  const write = (name: string, edit: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `export default {\n${base},\n${edit}\n};\n`);
    return file;
  };
  const ok = await loadConfig(
    write('ok.mjs', "edit: { repoUrl: 'https://git.example.com/you/notes/', branch: 'dev', provider: 'gitlab', root: 'notes' },"),
  );
  assert.equal(ok.edit!.branch, 'dev');
  // '' is the documented spelling for "the content dir is the repo root".
  const atRoot = await loadConfig(write('root.mjs', "edit: { repoUrl: 'https://git.example.com/you/notes', root: '' },"));
  assert.equal(atRoot.edit!.root, '');

  const bad: [string, RegExp][] = [
    ["edit: 'nope',", /edit must be an object/],
    ['edit: [],', /edit must be an object/],
    ["edit: { branch: 'main' },", /edit\.repoUrl must be an absolute http\(s\) URL/],
    ["edit: { repoUrl: 'git@example.com:notes' },", /edit\.repoUrl must be an absolute http\(s\) URL/],
    ["edit: { repoUrl: 'https://x.example/n?tab=readme' },", /edit\.repoUrl must not carry a query string or fragment/],
    ["edit: { repoUrl: 'https://x.example/n#readme' },", /edit\.repoUrl must not carry a query string or fragment/],
    ["edit: { repoUrl: 'https://x.example/n', branch: ' ' },", /edit\.branch must be a non-empty string/],
    ["edit: { repoUrl: 'https://x.example/n', provider: 'sourcehut' },", /edit\.provider must be one of gitea, github, gitlab/],
    ["edit: { repoUrl: 'https://x.example/n', root: '/docs' },", /edit\.root must be a repo-relative path/],
    ["edit: { repoUrl: 'https://x.example/n', root: 'docs/' },", /edit\.root must be a repo-relative path/],
    ["edit: { repoUrl: 'https://x.example/n', root: '../docs' },", /edit\.root must be a repo-relative path/],
    ["edit: { repoUrl: 'https://x.example/n', root: 'a//b' },", /edit\.root must be a repo-relative path/],
  ];
  for (const [src, re] of bad) {
    await assert.rejects(loadConfig(write(`bad-${Math.random()}.mjs`, src)), re, src);
  }
});

test('editUrlOf: forge routes, a repo subdir, slashed branches and encoded file names', async () => {
  const { editUrlOf } = await import('../src/core/config.ts');
  const repo = 'https://git.example.com/you/notes/';
  const gitea = { edit: { repoUrl: repo } };
  assert.equal(editUrlOf(gitea, 'Intro.md'), 'https://git.example.com/you/notes/_edit/main/Intro.md');
  assert.equal(editUrlOf({ edit: { repoUrl: repo, provider: 'github' } }, 'Intro.md'), 'https://git.example.com/you/notes/edit/main/Intro.md');
  assert.equal(editUrlOf({ edit: { repoUrl: repo, provider: 'gitlab' } }, 'Intro.md'), 'https://git.example.com/you/notes/-/edit/main/Intro.md');
  assert.equal(editUrlOf({ edit: { repoUrl: repo, branch: 'release/1.0' } }, 'Intro.md'), 'https://git.example.com/you/notes/_edit/release/1.0/Intro.md');
  assert.equal(editUrlOf({ edit: { repoUrl: repo, root: 'site/docs' } }, 'Syntax/Features.md'), 'https://git.example.com/you/notes/_edit/main/site/docs/Syntax/Features.md');
  assert.equal(editUrlOf(gitea, '笔记 一.md'), 'https://git.example.com/you/notes/_edit/main/%E7%AC%94%E8%AE%B0%20%E4%B8%80.md');
  assert.equal(editUrlOf({}, 'Intro.md'), null);
  assert.equal(editUrlOf({ edit: { repoUrl: repo } }, ''), 'https://git.example.com/you/notes/_edit/main/');
});

test('abbrlink is a URL path segment: traversal and separators are refused', () => {
  // The value becomes both a URL segment and a cache-file name; anything that
  // could escape either must fail at parse time, not at write time.
  for (const bad of ['../../package', 'a/b', '.hidden', 'a b', 'a.b']) {
    assert.throws(() => readAbbrlink({ abbrlink: bad }), /abbrlink must be letters/, bad);
  }
  assert.equal(readAbbrlink({ abbrlink: 'c182255e' }), 'c182255e');
  assert.equal(readAbbrlink({ abbrlink: '' }), null);
  assert.equal(readAbbrlink({}), null);
});

test('local config: the one personal override lives at the content root', async () => {
  const { loadConfig, LOCAL_CONFIG_FILE } = await import('../src/core/config.ts');
  assert.equal(LOCAL_CONFIG_FILE, 'site.config.local.mjs');
  const root = tmpDir('nf-local-');
  const content = path.join(root, 'notes');
  fs.mkdirSync(content, { recursive: true });
  fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { url: 'https://example.com', siteName: 'base' };\n");

  // A project-root copy is never read.
  fs.writeFileSync(path.join(root, LOCAL_CONFIG_FILE), "export default { siteName: 'from root' };\n");
  assert.equal((await loadConfig(undefined, undefined, root)).siteName, 'base');

  // The content-root file is the one override.
  fs.writeFileSync(path.join(content, LOCAL_CONFIG_FILE), "export default { siteName: 'from notes' };\n");
  assert.equal((await loadConfig(undefined, undefined, root)).siteName, 'from notes');
  assert.equal((await loadConfig(undefined, content, root)).siteName, 'from notes', 'an absolute contentDir works');

  // Only the .mjs spelling counts.
  fs.rmSync(path.join(content, LOCAL_CONFIG_FILE));
  fs.writeFileSync(path.join(content, 'site.config.local.ts'), 'export default { siteName: "ts" };\n');
  assert.equal((await loadConfig(undefined, undefined, root)).siteName, 'base');
});

test('local config: the content-root file must not re-point contentDir', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const root = tmpDir('nf-cfg-move-');
  fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { url: 'https://example.com', siteName: 'base', contentDir: 'notes' };\n");
  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, 'notes', 'site.config.local.mjs'), "export default { contentDir: 'elsewhere' };\n");
  await assert.rejects(loadConfig(undefined, undefined, root), /site\.config\.local\.mjs: cannot set contentDir/);
});

test('sync bootstrap: NOTEFLOW_SYNC_* arms and overrides sync before the notes config exists', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const keys = ['NOTEFLOW_SYNC_REMOTE', 'NOTEFLOW_SYNC_BRANCH', 'NOTEFLOW_SYNC_INTERVAL_SEC', 'NOTEFLOW_SYNC_PROXY', 'NOTEFLOW_SYNC_WEBHOOK_SECRET'];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    const root = tmpDir('nf-sync-env-');
    fs.writeFileSync(path.join(root, 'site.config.mjs'), "export default { url: 'https://example.com', siteName: 'base', contentDir: 'notes' };\n");
    // Before the clone exists there is no local config at all; env alone arms sync.
    assert.equal((await loadConfig(undefined, undefined, root)).sync, undefined);
    process.env.NOTEFLOW_SYNC_REMOTE = 'https://example.com/notes.git';
    const armed = await loadConfig(undefined, undefined, root);
    assert.deepEqual(armed.sync, { branch: 'master', intervalSec: 15, remote: 'https://example.com/notes.git' });

    // Once cloned, the notes' own site.config.local.mjs merges in; env still overrides its sync fields.
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(
      path.join(root, 'notes', 'site.config.local.mjs'),
      "export default { siteName: 'notes', sync: { remote: 'https://example.com/old.git', branch: 'main', intervalSec: 30, proxy: 'http://p:1' } };\n",
    );
    process.env.NOTEFLOW_SYNC_BRANCH = 'release';
    process.env.NOTEFLOW_SYNC_INTERVAL_SEC = '5';
    process.env.NOTEFLOW_SYNC_PROXY = '';
    process.env.NOTEFLOW_SYNC_WEBHOOK_SECRET = 'hook';
    const live = await loadConfig(undefined, undefined, root);
    assert.equal(live.siteName, 'notes', 'the notes config is read once it exists');
    assert.deepEqual(live.sync, {
      remote: 'https://example.com/notes.git', branch: 'release', intervalSec: 5, proxy: '', webhookSecret: 'hook',
    });

    // A bad interval is refused, naming its variable.
    process.env.NOTEFLOW_SYNC_INTERVAL_SEC = '1';
    await assert.rejects(loadConfig(undefined, undefined, root), /NOTEFLOW_SYNC_INTERVAL_SEC/);

    // Other sync variables without any remote are an error, not a silent no-op.
    for (const k of keys) delete process.env[k];
    fs.rmSync(path.join(root, 'notes', 'site.config.local.mjs'));
    process.env.NOTEFLOW_SYNC_BRANCH = 'main';
    await assert.rejects(loadConfig(undefined, undefined, root), /sync\.remote/);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('local config: --config (a profile) never merges local overrides', async () => {
  const { loadConfig } = await import('../src/core/config.ts');
  const dir = tmpDir('nf-profile-');
  const profile = path.join(dir, 'profile.mjs');
  fs.writeFileSync(
    profile,
    "export default { url: 'https://example.com', siteName: 'profile', contentDir: 'notes', postPattern: '/posts/{abbrlink}', pageSize: { home: 1, feed: 1 } };\n",
  );
  // A content-root override that would otherwise apply.
  const content = path.join(dir, 'notes');
  fs.mkdirSync(content, { recursive: true });
  fs.writeFileSync(path.join(content, 'site.config.local.mjs'), "export default { siteName: 'leaked' };\n");
  const cfg = await loadConfig(profile, content);
  assert.equal(cfg.siteName, 'profile', 'a profile replaces the stack; content-root overrides are not read');
});

test('render cache digest covers library versions, not just the builder source', async () => {
  const { renderCacheRoot } = await import('../src/build/render-cache.ts');
  const srcDir = tmpDir('nf-src-');
  fs.writeFileSync(path.join(srcDir, 'a.ts'), 'export {};\n');
  const base = {
    pandocVersion: '3.13',
    urlMap: new Map([['a', '/posts/a']]),
    privateRels: [] as string[],
    basePath: '',
    siteHost: 'example.com',
    allowPrivateAssets: false,
    contentRoot: '/content',
    srcDirs: [srcDir],
  };
  const v1 = renderCacheRoot({ ...base, versions: { sanitizeHtml: '2.18.1', parse5: '8.1.1' } });
  assert.equal(v1, renderCacheRoot({ ...base, versions: { sanitizeHtml: '2.18.1', parse5: '8.1.1' } }), 'same inputs, same digest');
  // A sanitizer or DOM-parser upgrade can change rendered bytes with src/ untouched.
  assert.notEqual(v1, renderCacheRoot({ ...base, versions: { sanitizeHtml: '2.19.0', parse5: '8.1.1' } }));
  assert.notEqual(v1, renderCacheRoot({ ...base, versions: { sanitizeHtml: '2.18.1', parse5: '9.0.0' } }));
});

test('realInside resolves through symlinks, including a path that does not exist yet', async () => {
  const { realInside } = await import('../src/core/util.ts');
  const root = tmpDir('nf-real-');
  const releases = path.join(root, 'releases/a');
  fs.mkdirSync(releases, { recursive: true });
  fs.symlinkSync(releases, path.join(root, 'current'), 'dir');
  assert.ok(realInside(root, path.join(root, 'current/x.html')), 'a path through the current symlink is inside');
  assert.ok(realInside(root, path.join(root, 'not/created/yet.html')), 'a not-yet-existing path under root is inside');
  assert.ok(!realInside(root, `${root}-sibling/x`), 'a sibling sharing the root as a prefix is outside');
});

test('scan: an NFD-named note (a macOS volume) opens through its on-disk name', () => {
  const root = tmpDir('nf-nfd-');
  // "é" decomposed: e + U+0301. A Mac volume reports exactly these bytes, and
  // the NFC form it normalizes to is a different path that does not exist here.
  const nfd = 'é';
  writeFile(root, `${nfd}/index.md`, '---\ntitle: NFD\npublic: true\n---\nbody\n');
  const { root: tree } = scanTree(root);
  const note = tree.children.find((c) => c.name === nfd.normalize('NFC'));
  assert.ok(note, 'the node key is NFC');
  assert.ok(note!.pagePath && fs.existsSync(note!.pagePath), 'the recorded path is the real, on-disk one');
});

test('realInside/isInside: the filesystem root has no trailing-separator blind spot', async () => {
  const { realInside, isInside } = await import('../src/core/util.ts');
  assert.ok(isInside('/', '/etc'), 'anything is inside /');
  assert.ok(realInside('/', '/etc'));
  assert.ok(!isInside('/a', '/ab'), 'a sibling sharing the root as a string prefix is outside');
  assert.ok(isInside('/a', '/a/b'));
});

test('dependencyVersions resolves the versions the builder actually loads', async () => {
  const { dependencyVersions } = await import('../src/build/pipeline.ts');
  const v = dependencyVersions();
  // Installed for the suite; resolution must not depend on a guessed
  // node_modules path (parse5's exports map hides its package.json).
  assert.match(v.sanitizeHtml, /^\d+\.\d+/, 'sanitize-html version must resolve');
  assert.match(v.parse5, /^\d+\.\d+/, 'parse5 version must resolve');
});

test('scan: two names that differ only by normalization fail loudly instead of merging', () => {
  const root = tmpDir('nf-nfccollide-');
  const nfc: string = '\u00e9';          // precomposed
  const nfd: string = 'e\u0301';         // e + combining acute
  if (nfc.normalize('NFC') !== nfd.normalize('NFC') || (nfc as string) === nfd) return; // platform folded them
  fs.mkdirSync(path.join(root, nfc));
  fs.mkdirSync(path.join(root, nfd));
  assert.throws(() => scanTree(root), /differing only by Unicode normalization/);
});
