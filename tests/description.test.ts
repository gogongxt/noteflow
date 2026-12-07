import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';
import { descriptionPlainText, isLongDescription, parseDescription } from '../src/content/description.ts';
import { themeCss } from '../src/build/static-assets.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');

function build(content: string, out: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['src/cli/build.ts', '--content', content, '--out', out, '--skip-mermaid'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function findPageByTitle(root: string, title: string): string {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
  for (const f of walk(root).filter((x) => x.endsWith('.html'))) {
    const html = fs.readFileSync(f, 'utf8');
    if (html.includes(`<title>${title} ·`)) return html;
  }
  throw new Error(`page not found: ${title}`);
}

test('description parse: paragraphs, bullets, numbered lists, lazy continuation, blank-line list breaks', () => {
  const blocks = parseDescription(
    '导语一\n续上导语。\n\n' +
      '1. 第一步\n2. 第二步\n\n' +
      '- 要点一\n  续行并入要点\n- 要点二\n\n' +
      '收尾段落',
  );
  assert.deepEqual(blocks, [
    { kind: 'p', text: '导语一续上导语。' },
    { kind: 'ol', start: 1, items: ['第一步', '第二步'] },
    { kind: 'ul', start: 1, items: ['要点一续行并入要点', '要点二'] },
    { kind: 'p', text: '收尾段落' },
  ]);
  assert.equal(descriptionPlainText('- 甲\n- 乙\n\n丙'), '甲 乙 丙', 'list markers are dropped for search');
  assert.deepEqual(parseDescription('  \n\n '), [], 'blank-only input yields no blocks');
  assert.deepEqual(parseDescription('7) 从七开始'), [{ kind: 'ol', start: 7, items: ['从七开始'] }], 'ordered lists keep their start');
  assert.deepEqual(
    parseDescription('不改任何组件规则。\n文章围绕三层结构展开。'),
    [{ kind: 'p', text: '不改任何组件规则。文章围绕三层结构展开。' }],
    'CJK wrap points join without a stray space',
  );
  assert.deepEqual(
    parseDescription('first line\nsecond line'),
    [{ kind: 'p', text: 'first line second line' }],
    'Latin wrap points keep the separating space',
  );
  assert.deepEqual(
    parseDescription('2026. 年我们发布了版本。'),
    [{ kind: 'p', text: '2026. 年我们发布了版本。' }],
    'a numeric sentence is prose, not an ordered list',
  );
});

test('isLongDescription: a one-line subtitle stays short, blocks and lists read as an abstract', () => {
  assert.equal(isLongDescription('一句副标题。'), false);
  assert.equal(isLongDescription('一句。\n接着写。'), false, 'wrapped lines are still one paragraph');
  assert.equal(isLongDescription('第一段。\n\n第二段。'), true, 'two paragraphs make an abstract');
  assert.equal(isLongDescription('- 要点一\n- 要点二'), true, 'a list makes an abstract');
});

test('description: a date-like value and a long unbroken token are handled', () => {
  const content = tmpDir('s-description2-');
  const out = tmpDir('d-description2-');
  const url = 'https://example.com/' + 'a'.repeat(120);
  fs.mkdirSync(path.join(content, '日期'));
  fs.mkdirSync(path.join(content, '长词'));
  fs.writeFileSync(path.join(content, '日期/index.md'), '---\ntitle: 日期\npublic: true\nabbrlink: "ab12cd34"\ndescription: 2026-11-14\n---\n正文\n');
  fs.writeFileSync(path.join(content, '长词/index.md'), `---\ntitle: 长词\npublic: true\nabbrlink: "cd34ef56"\ndescription: 链接 ${url}\n---\n正文\n`);
  const r = build(content, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(path.join(out, 'posts/ab12cd34/index.html'), 'utf8'), /<meta name="description" content="2026-11-14">/, 'an unquoted date reads as text');

  // overflow-wrap lives in the stylesheet; assert the token is escaped and intact.
  const longHtml = fs.readFileSync(path.join(out, 'posts/cd34ef56/index.html'), 'utf8');
  assert.ok(longHtml.includes(url), 'the long token survives escaping');
  assert.match(themeCss(path.join(REPO, 'themes/default')), /\.description-card-body \{[^}]*overflow-wrap: break-word/, 'the card must break long tokens');

  for (const d of [content, out]) fs.rmSync(d, { recursive: true, force: true });
});

test('description: a multi-block description is an open <details> card above the body, escaped plain text', () => {
  const content = tmpDir('s-description-');
  const out = tmpDir('d-description-');
  fs.mkdirSync(path.join(content, '摘要测试'));
  fs.writeFileSync(
    path.join(content, '摘要测试/index.md'),
    '---\ntitle: 摘要测试\npublic: true\nabbrlink: "aa11bb22"\n' +
      'description: |\n' +
      '  第一段 **不是加粗** 与 <script>alert(1)</script> 按纯文本显示。\n\n' +
      '  - 要点一\n' +
      '  - 要点二 & 符号\n' +
      '---\n正文\n',
  );
  // A directory's own page (index.md beside child pages): its abstract must not vanish.
  fs.mkdirSync(path.join(content, '索引摘要'), { recursive: true });
  fs.writeFileSync(path.join(content, '索引摘要/index.md'), '---\ntitle: 索引摘要\npublic: true\ndescription: |\n  目录页也有摘要。\n\n  - 一项\n---\n');
  fs.mkdirSync(path.join(content, '索引摘要/子页'));
  fs.writeFileSync(path.join(content, '索引摘要/子页/index.md'), '---\ntitle: 子页\npublic: true\nabbrlink: "ee55ff66"\n---\n正文\n');

  const r = build(content, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const html = fs.readFileSync(path.join(out, 'posts/aa11bb22/index.html'), 'utf8');
  const card = /<details class="description-card" open>([\s\S]*?)<\/details>/.exec(html);
  assert.ok(card, 'the abstract card should be a details element, open by default');
  const cardAt = html.indexOf('<details class="description-card"');
  assert.ok(
    cardAt > html.indexOf('<header class="post-header">') && cardAt < html.indexOf('<div class="post-body">'),
    'the card sits between the header and the body',
  );
  assert.ok(!/\sstyle="/.test(html), 'the card must be styled by CSS, not inline styles');
  assert.ok(!html.includes('<style'), 'no <style> may be introduced');
  assert.ok(card[1].includes('<summary>'), 'an expandable summary should exist (native toggle: no script)');
  assert.ok(!/aria-expanded|data-toggle|onclick/i.test(card[1]), 'the toggle must not depend on script');
  assert.ok(card[1].includes('**不是加粗**') && !card[1].includes('<strong>'), 'Markdown syntax stays literal text');
  assert.ok(card[1].includes('&lt;script&gt;') && !card[1].includes('<script'), 'description text is escaped');
  assert.ok(card[1].includes('<ul>') && card[1].includes('要点二 &amp; 符号'), 'blank-line paragraphs and bullets are laid out');

  const indexHtml = findPageByTitle(out, '索引摘要');
  assert.match(indexHtml, /<details class="description-card" open>[\s\S]*目录页也有摘要。/, 'a directory page abstract must render');

  // A page without the field in the same build renders no card.
  const plain = fs.readFileSync(path.join(out, 'posts/ee55ff66/index.html'), 'utf8');
  assert.ok(!plain.includes('description-card'), 'a page without a description must render no card');

  // A single-sentence description stays a subtitle: the card/meta carry it, the page does not.
  fs.writeFileSync(path.join(content, '索引摘要/子页/index.md'), '---\ntitle: 子页\npublic: true\nabbrlink: "ee55ff66"\ndescription: 一句话副标题。\n---\n正文\n');
  const subOut = tmpDir('d-subdesc-');
  const sub = build(content, subOut);
  assert.equal(sub.status, 0, sub.stdout + sub.stderr);
  const subHtml = fs.readFileSync(path.join(subOut, 'posts/ee55ff66/index.html'), 'utf8');
  assert.ok(!subHtml.includes('description-card'), 'a one-line description renders no abstract card');
  assert.match(subHtml, /<meta name="description" content="一句话副标题。">/, 'but the meta tag still carries it');

  // A structured value fails closed instead of rendering "[object Object]".
  fs.writeFileSync(path.join(content, '摘要测试/index.md'), '---\ntitle: 摘要测试\npublic: true\nabbrlink: "aa11bb22"\ndescription: [a, b]\n---\n正文\n');
  const badOut = tmpDir('d-baddescription-');
  const bad = build(content, badOut);
  assert.notEqual(bad.status, 0, 'a non-string description must fail the build');
  assert.match(bad.stderr + bad.stdout, /description must be a string/);

  for (const d of [content, out, subOut, badOut]) fs.rmSync(d, { recursive: true, force: true });
});
