// The RSS feed: whole note bodies for the readers that show them, as content
// that carries no code and resolves every URL by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { feedBody } from '../src/site/feed-html.ts';
import { renderFeed } from '../src/site/feed.ts';
import { DerivedCache } from '../src/build/derived-cache.ts';
import type { SiteConfig } from '../src/core/config.ts';
import type { SiteCtx } from '../src/site/layout.ts';
import type { Page } from '../src/core/types.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
test.after(cleanupTmpDirs);

const SITE: SiteConfig = { url: 'https://example.com/noteflow', siteName: 's', lang: 'en', postPattern: '/posts/{abbrlink}', pageSize: { home: 20, feed: 20 } };
const PAGE = 'https://example.com/noteflow/posts/abcd1234';

test('feedBody: every URL stands alone, and no code ships', () => {
  const html = [
    '<p><a href="/noteflow/posts/abcd1234#part">in</a> <a href="#top">top</a> <a href="https://x.io/a?b=1">out</a> <a href="mailto:a@b.io">mail</a></p>',
    '<img src="/noteflow/assets/abcd1234/pic.png" srcset="/noteflow/assets/abcd1234/p.png 1x, /noteflow/assets/abcd1234/p@2x.png 2x" alt="" loading="lazy">',
    '<img src="https://cdn.io/x.png" srcset="//cdn.io/a.png 1x">',
    '<img src="data:image/png;base64,AAAA">',
    '<svg><use href="#i"></use><image href="/noteflow/static/img/a.png"></image><path onclick="x()"></path></svg>',
    '<video src="/noteflow/assets/abcd1234/clip.mp4" poster="/noteflow/assets/abcd1234/p.jpg"></video>',
    '<div class="code-wrap"><div class="code-head"><span class="code-lang">js</span></div><pre><code>a</code></pre><div class="code-fold-bar"><button type="button">more</button></div></div>',
    '<button class="code-copy" type="button"><svg><path d="M0 0"></path></svg></button>',
    '<style>p{color:red}</style><script>alert(1)</script><link rel="stylesheet" href="/noteflow/assets/abcd1234/w.css">',
    '<p style="color:red" data-x="1" onmouseover="y()">text</p>',
    '<input type="checkbox" disabled="" checked="">',
  ].join('');
  const out = feedBody(html, SITE, PAGE);
  for (const expected of [
    'href="https://example.com/noteflow/posts/abcd1234#part"',
    'href="https://example.com/noteflow/posts/abcd1234#top"',
    'href="https://x.io/a?b=1"',
    'href="mailto:a@b.io"',
    'src="https://example.com/noteflow/assets/abcd1234/pic.png"',
    'srcset="https://example.com/noteflow/assets/abcd1234/p.png 1x, https://example.com/noteflow/assets/abcd1234/p@2x.png 2x"',
    'src="https://cdn.io/x.png" srcset="//cdn.io/a.png 1x"',
    'src="data:image/png;base64,AAAA"',
    '<use href="#i"></use>',
    'href="https://example.com/noteflow/static/img/a.png"',
    'src="https://example.com/noteflow/assets/abcd1234/clip.mp4" poster="https://example.com/noteflow/assets/abcd1234/p.jpg"',
    '<span class="code-lang">js</span></div><pre><code>a</code></pre>',
    '<p style="color:red" data-x="1">text</p>',
    '<input type="checkbox" disabled="" checked="">',
  ]) {
    assert.ok(out.includes(expected), `${expected}\n${out}`);
  }
  for (const gone of ['<script', '<style', '<link', '<button', 'code-fold-bar', 'onclick', 'onmouseover']) {
    assert.ok(!out.includes(gone), `${gone} must not ship:\n${out}`);
  }
});

function build(args: string[]): Promise<string> {
  const scratch = tmpDir('nf-feed-');
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ['src/cli/build.ts', '--out', path.join(scratch, 'dist'), '--manifest', path.join(scratch, 'm.json'), '--skip-mermaid', '--no-link-fetch', '--link-cache', path.join(scratch, 'lc'), ...args],
      { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' } },
    );
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) return resolve(path.join(scratch, 'dist'));
      reject(new Error(`build failed (${code}):\n${err}`));
    });
  });
}

const decode = (xml: string): string =>
  xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

test('the feed carries each note as content:encoded beside its lead', async () => {
  const dist = await build(['--config', 'site.config.mjs', '--content', path.join(REPO, 'tests/fixtures/content')]);
  const feed = fs.readFileSync(path.join(dist, 'feed.xml'), 'utf8');
  assert.match(feed, /^<rss version="2.0"[^>]* xmlns:content="http:\/\/purl\.org\/rss\/1\.0\/modules\/content\/">/m);
  const items = [...feed.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  assert.ok(items.length > 0, 'the fixture has dated notes');
  for (const item of items) {
    const link = /<link>([^<]+)<\/link>/.exec(item)![1];
    const body = /<content:encoded>([\s\S]*?)<\/content:encoded>/.exec(item)?.[1];
    assert.ok(body, `no content:encoded for ${link}`);
    const html = decode(body);
    assert.ok(!/<(script|style|link|button)\b/.test(html), `code in the feed body of ${link}`);
    assert.ok(!/\son[a-z]+="/.test(html), `a handler in the feed body of ${link}`);
    for (const [, url] of html.matchAll(/\b(?:href|src|poster)="([^"]*)"/g)) {
      assert.match(url, /^(https?:|data:|mailto:)/, `a URL a reader cannot resolve, in ${link}: ${url}`);
    }
    assert.match(item, /<description>[^<]+<\/description>/, 'the lead stays for readers that ignore content:encoded');
  }
});

test('feed bodies follow the base path; feedFullText: false leaves the feed as it was', async () => {
  const fixtures = path.join(REPO, 'tests/fixtures/content');
  const profile = (file: string, settings: string): string =>
    writeFile(tmpDir('nf-feed-profile-'), file, `export default { url: 'https://example.com/noteflow', siteName: 't', lang: 'en', ${settings} };\n`);
  const feed = fs.readFileSync(path.join(await build(['--config', profile('site.config.base.mjs', ''), '--content', fixtures]), 'feed.xml'), 'utf8');
  const bodies = [...feed.matchAll(/<content:encoded>([\s\S]*?)<\/content:encoded>/g)].map((m) => decode(m[1]));
  assert.ok(bodies.length > 0, 'the fixture has dated notes');
  for (const body of bodies) {
    assert.ok(!/="\/noteflow\//.test(body), `a site-relative URL left in a feed body: ${body.match(/="\/noteflow\/[^"]*/)?.[0]}`);
    assert.ok(!/="\/(static|assets|posts)\//.test(body), 'a root-relative URL without its base');
  }

  const plain = fs.readFileSync(path.join(await build(['--config', profile('site.config.nofull.mjs', 'feedFullText: false'), '--content', fixtures]), 'feed.xml'), 'utf8');
  assert.ok(!plain.includes('content:encoded'));
  assert.equal((plain.match(/<description>/g) ?? []).length, (plain.match(/<item>/g) ?? []).length + 1, 'one lead per item, plus the channel');
});

test('an item’s full text is kept while the page, its address and the site are the same, and follows any change of them', () => {
  const HTML = '<p><a href="/noteflow/posts/abcd1234#part">in</a> <img src="/noteflow/assets/abcd1234/pic.png" alt=""></p>';
  const ctx = (html: string, url = SITE.url): SiteCtx =>
    ({ site: { ...SITE, url, description: 'd' }, pages: [{ href: '/posts/abcd1234', title: 'T', date: '2026-01-02', html, description: null, summary: null } as Page], builtAt: new Date(0) }) as SiteCtx;
  const dir = tmpDir('nf-feed-memo-');
  const open = (): DerivedCache => new DerivedCache({ dir, profile: ['feed'], version: 'v1', write: true });

  const first = open();
  assert.equal(renderFeed(ctx(HTML), first.of('page')), renderFeed(ctx(HTML)));
  first.flush();
  const warm = open();
  assert.equal(renderFeed(ctx(HTML), warm.of('page')), renderFeed(ctx(HTML)), 'the next build finds it');

  const changes: [string, SiteCtx][] = [
    ['the page', ctx('<p>changed</p>')],
    ['its address', ctx(HTML, 'https://example.com/elsewhere')],
  ];
  for (const [what, changed] of changes) {
    assert.equal(renderFeed(changed, warm.of('page')), renderFeed(changed), what);
    assert.notEqual(renderFeed(changed, warm.of('page')), renderFeed(ctx(HTML)), `${what} is part of what the text is kept under`);
  }
});
