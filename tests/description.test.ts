import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');

function build(content: string, out: string): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ['src/cli/build.ts', '--content', content, '--out', out, '--skip-mermaid'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test('description: a one-line subtitle fills the meta tag, the card and the feed; a page with none falls back to the body lead', () => {
  const content = tmpDir('s-description-');
  const out = tmpDir('d-description-');
  fs.mkdirSync(path.join(content, '日期'));
  fs.mkdirSync(path.join(content, '正文回退'));
  fs.writeFileSync(path.join(content, '日期/index.md'), '---\ntitle: 日期\npublic: true\nabbrlink: "ab12cd34"\ndescription: 2026-11-14\n---\n正文\n');
  fs.writeFileSync(path.join(content, '正文回退/index.md'), '---\ntitle: 正文回退\npublic: true\nabbrlink: "cd34ef56"\n---\n这是正文的第一段，充当卡片描述的回退。\n');
  const r = build(content, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  // An unquoted date reads back as text, not a parsed date.
  const dated = fs.readFileSync(path.join(out, 'posts/ab12cd34/index.html'), 'utf8');
  assert.match(dated, /<meta name="description" content="2026-11-14">/);
  // No abstract card on the page body any more.
  assert.ok(!dated.includes('description-card'), 'description no longer renders a page card');

  // A page without the field falls back to its first paragraph for the card.
  const home = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.ok(home.includes('这是正文的第一段'), 'a missing description falls back to the body lead');
  assert.ok(home.includes('2026-11-14'), 'the description fills the home card');

  // A structured value fails closed instead of rendering "[object Object]".
  fs.writeFileSync(path.join(content, '日期/index.md'), '---\ntitle: 日期\npublic: true\nabbrlink: "ab12cd34"\ndescription: [a, b]\n---\n正文\n');
  const badOut = tmpDir('d-baddescription-');
  const bad = build(content, badOut);
  assert.notEqual(bad.status, 0, 'a non-string description must fail the build');
  assert.match(bad.stderr + bad.stdout, /description must be a string/);

  for (const d of [content, out, badOut]) fs.rmSync(d, { recursive: true, force: true });
});

test('description: the meta tag is cut to a sane length', () => {
  const content = tmpDir('s-description-limit-');
  const out = tmpDir('d-description-limit-');
  fs.mkdirSync(path.join(content, '长描述'));
  fs.writeFileSync(
    path.join(content, '长描述/index.md'),
    '---\ntitle: 长描述\npublic: true\nabbrlink: "ef12ab34"\ndescription: ' + '很长的一句话。'.repeat(60) + '\n---\n正文\n',
  );
  const r = build(content, out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = fs.readFileSync(path.join(out, 'posts/ef12ab34/index.html'), 'utf8');
  const meta = /<meta name="description" content="([^"]*)">/.exec(html);
  assert.ok(meta, 'a meta description is present');
  assert.ok(Array.from(meta[1].replace(/&[^;]+;/g, 'x')).length <= 161, 'the meta tag is cut near 160 chars');

  for (const d of [content, out]) fs.rmSync(d, { recursive: true, force: true });
});
