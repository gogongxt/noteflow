// Pandoc's structural table styling is rewritten to classes at postprocess
// time; the page ships no style attribute for it and the CSP style-hash list
// shrinks. A note's own style value still stays inline and hashed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';
import { postprocess } from '../src/render/postprocess.ts';
import { sanitize } from '../src/render/sanitize.ts';
import { makeAssetNamer } from '../src/render/attachments.ts';
import { buildStaticAssets } from '../src/build/static-assets.ts';
import { normalizeTableStyle, TABLE_TAGS, tableCss } from '../src/render/table-styles.ts';

after(() => cleanupTmpDirs());

const REPO = path.resolve(import.meta.dirname, '..');
const sha = (s: string): string => 'sha256-' + createHash('sha256').update(s, 'utf8').digest('base64');

function run(html: string): { html: string; styles: string[]; broken: unknown[] } {
  const broken: unknown[] = [];
  const root = tmpDir('nf-tables-');
  const assets = makeAssetNamer(root);
  const r = postprocess(html, {
    pageRelPath: 'note.md',
    siteHost: 'example.com',
    basePath: '',
    urlMap: new Map(),
    assets: { add: ({ srcRel }: { srcRel: string }) => assets.assign('p1', srcRel) },
    isPublicAsset: () => true,
    isPrivatePage: () => false,
    onBroken: (b: unknown) => broken.push(b),
  });
  return { html: r.html, styles: r.csp.styles, broken };
}

test('pandoc table styles: col/table widths and cell alignment become classes, never CSP hashes', () => {
  const r = run(
    '<table style="width:99%;"><colgroup><col style="width: 42%"><col style="width: 58%"></colgroup>' +
      '<thead><tr><th style="text-align: left;">Name</th><th style="text-align: right;">Count</th></tr></thead>' +
      '<tbody><tr><td style="text-align: center;">middle</td><td>1</td></tr></tbody></table>',
  );
  assert.equal(r.broken.length, 0);
  assert.deepEqual(r.styles, [], 'no structural table style may enter the hash list');
  assert.ok(!/<(?:table|col|td|th)\b[^>]*\sstyle=/i.test(r.html), r.html);
  assert.match(r.html, /<table class="tw-99">/);
  assert.match(r.html, /<col class="tw-42">/);
  assert.match(r.html, /<col class="tw-58">/);
  assert.match(r.html, /<th class="ta-l">Name<\/th>/);
  assert.match(r.html, /<th class="ta-r">Count<\/th>/);
  assert.match(r.html, /<td class="ta-c">middle<\/td>/);
});

test("a note's own style value stays inline and hashed; only pandoc's exact shapes are folded", () => {
  // What is not one of the documented shapes passes through byte-for-byte.
  const own = run('<div style="color:red">x</div>');
  assert.deepEqual(own.styles, ['color:red']);
  assert.match(own.html, /style="color:red"/);

  // A structural tag with a value pandoc never writes as that shape stays inline.
  for (const [tag, style] of [
    ['table', 'width: 50.0%'],
    ['col', 'width: 101%'],
    ['col', 'width: 0%'],
    ['td', 'text-align: justify'],
    ['td', 'text-align: right; padding-right: 0'],
    ['th', 'background: red'],
  ]) {
    const r = run(`<table><tbody><tr><${tag} style="${style}"></${tag}></tr></tbody></table>`);
    assert.deepEqual(r.styles, [style], `${tag} ${style} should stay a hashed inline style`);
    assert.ok(!/\b(?:tw|ta)-/.test(r.html), `${tag} ${style} must not get a class: ${r.html}`);
  }

  // An authored class on the element is kept; the table class is appended.
  const both = run('<td class="num" style="text-align: right;">1</td>');
  assert.match(both.html, /<td class="num ta-r">/);
});

test('normalizeTableStyle is exact about the shape: whitespace, case and extra declarations', () => {
  const el = (tag: string, style: string) => {
    const node = { nodeName: tag, attrs: [{ name: 'style', value: style }] } as never;
    normalizeTableStyle(node);
    return node as unknown as { attrs: { name: string; value: string }[] };
  };
  const attr = (n: { attrs: { name: string; value: string }[] }, name: string): string | undefined => n.attrs.find((a) => a.name === name)?.value;
  for (const [tag, style, cls] of [
    ['col', 'width: 5%', 'tw-5'],
    ['colgroup', 'width: 100%', 'tw-100'],
    ['table', 'width:99%;', 'tw-99'],
    ['th', 'text-align: center;', 'ta-c'],
    ['td', 'text-align:right', 'ta-r'],
  ] as const) {
    const n = el(tag, style);
    assert.equal(attr(n, 'class'), cls, `${tag} ${style}`);
    assert.equal(attr(n, 'style'), undefined, `${tag} ${style}: style must be dropped`);
  }
  assert.match(TABLE_TAGS.source, /table/);
  // Leading/trailing whitespace around a legal value is tolerated.
  assert.equal(attr(el('td', ' text-align: left '), 'class'), 'ta-l');
  // A comma-joined/unrelated declaration is not the shape.
  assert.equal(attr(el('col', 'width: 40%; color: red'), 'class'), undefined);
});

test('the generated sheet defines every width class and the alignment classes; it ships in the one style URL', () => {
  const css = tableCss();
  for (let pct = 1; pct <= 100; pct++) {
    assert.ok(css.includes(`.post-body .tw-${pct}{width:${pct}%}`), `tw-${pct} missing`);
  }
  const theme = fs.readFileSync(path.join(REPO, 'themes/default/css/article.css'), 'utf8');
  for (const [cls, align] of [['ta-l', 'left'], ['ta-c', 'center'], ['ta-r', 'right']]) {
    assert.match(theme, new RegExp(`\\.post-body \\.${cls} \\{\\s*text-align: ${align};`), `${cls} rule missing from article.css`);
  }
  const bundle = buildStaticAssets({ themeDir: path.join(REPO, 'themes/default'), diagramsCss: '', searchIndexJson: '', strip: (s) => s, basePath: '' });
  const styleFile = [...bundle.files.keys()].find((k) => /^static\/style\.[0-9a-f]{8}\.css$/.test(k));
  assert.ok(styleFile, 'the style sheet is not emitted under a content hash');
  assert.ok(String(bundle.files.get(styleFile)).includes('.post-body .tw-42{width:42%}'), 'the generated widths must ship in style.css');
});

test('sanitize keeps the classes postprocess will add (they are ordinary CSS identifiers)', () => {
  const out = sanitize('<table class="tw-42"><tr><td class="ta-c">x</td></tr></table>');
  assert.match(out, /class="tw-42"/);
  assert.match(out, /class="ta-c"/);
});

// The build-level claim: a page with pandoc tables carries no structural
// style attribute and adds no style hash; a note's own inline style still does.
test('build: a table page ships classified tables and adds no style hash for them', () => {
  const out = tmpDir('nf-tables-dist-');
  const manifest = path.join(tmpDir('nf-tables-manifest-'), 'm.json');
  const content = tmpDir('nf-tables-content-');
  fs.writeFileSync(
    path.join(content, 'tables.md'),
    '---\ntitle: Tables\npublic: true\nabbrlink: "0a1b2c3d"\n---\n\n' +
      '| Left | Center | Right |\n|:-----|:------:|------:|\n| a | b | 1,234 |\n\n' +
      '<table style="width:99%;"><colgroup><col style="width: 42%"><col style="width: 58%"></colgroup>' +
      '<tbody><tr><td style="text-align: center;">x</td></tr></tbody></table>\n\n' +
      '<p style="color:red">own</p>\n',
  );
  const r = spawnSync(
    process.execPath,
    ['src/cli/build.ts', '--content', content, '--out', out, '--skip-mermaid', '--no-link-fetch', '--manifest', manifest, '--link-cache', tmpDir('nf-tables-links-')],
    { cwd: REPO, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const html = fs.readFileSync(path.join(out, 'posts/0a1b2c3d/index.html'), 'utf8');
  const body = html.slice(html.indexOf('<div class="post-body">'), html.indexOf('</article>'));
  assert.ok(!/<(?:table|col|colgroup|td|th)\b[^>]*\sstyle=/i.test(body), 'pandoc table styling must not ship as style attributes');
  assert.match(body, /class="tw-99"/);
  assert.match(body, /class="tw-42"/);
  assert.match(body, /class="ta-l"/);
  assert.match(body, /class="ta-c"/);
  assert.match(body, /class="ta-r"/);
  // The note's own style is the only style hash the page contributes.
  const hashes = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { csp: { inlineStyleHashes: string[] } }).csp.inlineStyleHashes;
  assert.ok(hashes.includes(sha('color:red')), 'the note-authored style must still be hashed');
  assert.ok(!hashes.includes(sha('width: 42%')), 'a rewritten width must not be hashed');
  assert.ok(!hashes.includes(sha('text-align: center;')), 'a rewritten alignment must not be hashed');
  // The style sheet the page links is the one carrying the rules.
  const styleHref = html.match(/<link rel="stylesheet" href="([^"]*style\.[0-9a-f]{8}\.css)">/)?.[1];
  assert.ok(styleHref, 'the page is missing its style sheet link');
  assert.ok(fs.readFileSync(path.join(out, styleHref.slice(1)), 'utf8').includes('.post-body .tw-42{width:42%}'));
});
