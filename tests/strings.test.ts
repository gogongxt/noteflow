// The interface's own text follows site.lang; note text never does.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Browser, Page } from 'playwright-core';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';
import { fill, strings, uiStringsScript } from '../src/site/strings.ts';
import { findChromiumExecutable } from '../src/render/mermaid.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const NOTES = path.join(REPO, 'tests/fixtures/content');

after(() => cleanupTmpDirs());

const CHROMIUM = process.env.MERMAID_CHROMIUM || findChromiumExecutable();

interface BuildResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runBuild(profile: string, out: string): Promise<BuildResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ['src/cli/build.ts', '--config', profile, '--out', out, '--skip-mermaid', '--no-link-fetch', '--link-cache', tmpDir('nf-strings-links-')],
      { cwd: REPO, env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' } },
    );
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d: Buffer) => (stdout += d));
    p.stderr.on('data', (d: Buffer) => (stderr += d));
    p.on('error', reject);
    p.on('close', (code: number | null) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

/** A profile pinning site.lang, everything else under one temp dir. */
function profile(lang: string, dir: string): string {
  const file = path.join(dir, `${lang}.mjs`);
  fs.writeFileSync(
    file,
    `export default { url: 'https://example.com', siteName: 'my notes', lang: ${JSON.stringify(lang)},` +
      ` contentDir: ${JSON.stringify(NOTES)}, outDir: ${JSON.stringify(path.join(dir, 'out'))},` +
      ` themeDir: 'themes/default', cacheDir: ${JSON.stringify(path.join(dir, 'cache'))},` +
      ` manifestFile: ${JSON.stringify(path.join(dir, 'manifest.json'))},` +
      ` giscus: { repo: 'gogongxt/noteflow', repoId: 'R_kgDOAbc123' }, footer: { author: 'Ann' },` +
      ` postPattern: '/posts/{abbrlink}', pageSize: { home: 5, feed: 5 } };\n`,
  );
  return file;
}

function runServe(args: string[]): ChildProcess {
  return spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function exited(p: ChildProcess): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    p.stdout?.on('data', (d: Buffer) => (output += d));
    p.stderr?.on('data', (d: Buffer) => (output += d));
    p.on('close', (code) => resolve({ code, output }));
  });
}

function listHtml(dir: string): string[] {
  const acc: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.html')) acc.push(p);
    }
  };
  walk(dir);
  return acc;
}

test('strings: the table is selected by language prefix and every key exists in both', () => {
  for (const lang of ['en', 'en-US', 'fr', '']) assert.equal(strings(lang).archives, 'Archives', `lang ${JSON.stringify(lang)} → en`);
  for (const lang of ['zh', 'zh-CN', 'zh-Hans', 'ZH-cn']) assert.equal(strings(lang).archives, '归档', `lang ${JSON.stringify(lang)} → zh-CN`);
  // Matching key sets: a language that lost a key would fall back to undefined.
  const en = Object.keys(strings('en')).sort();
  const zh = Object.keys(strings('zh-CN')).sort();
  assert.deepEqual(zh, en, 'the two tables must carry the same keys');
  for (const [k, v] of Object.entries(strings('zh-CN'))) assert.ok(v.trim(), `zh-CN.${k} is empty`);
});

test('strings: fill substitutes only known placeholders', () => {
  assert.equal(fill('Tag: {name}', { name: 'Docker' }), 'Tag: Docker');
  assert.equal(fill('Search results: {n}', { n: 0 }), 'Search results: 0');
  assert.equal(fill('{missing} stays', {}), '{missing} stays');
});

test('strings: the JSON script block is inert data with no premature close', () => {
  const block = uiStringsScript('zh-CN');
  assert.match(block, /^<script type="application\/json" id="ui-strings">/);
  const body = block.slice(block.indexOf('>') + 1, block.lastIndexOf('</script>'));
  assert.ok(!body.includes('</script'), 'no value may close the tag early');
  assert.equal((JSON.parse(body) as Record<string, string>).archives, '归档');
});

test('lang builds: zh-CN shows the Chinese chrome, note text untouched; en stays English', async () => {
  const dir = tmpDir('nf-strings-');
  const enOut = path.join(dir, 'out');
  const en = await runBuild(profile('en', dir), enOut);
  assert.equal(en.status, 0, en.stdout + en.stderr);

  const dirZh = tmpDir('nf-strings-zh-');
  const zhOut = path.join(dirZh, 'out');
  const zh = await runBuild(profile('zh-CN', dirZh), zhOut);
  assert.equal(zh.status, 0, zh.stdout + zh.stderr);

  // <html lang> is the site setting, not the interface's key.
  const homeZh = fs.readFileSync(path.join(zhOut, 'index.html'), 'utf8');
  assert.match(homeZh, /<html lang="zh-CN">/);
  // The table rides in the page as inert JSON for the client.
  const blob = homeZh.match(/<script type="application\/json" id="ui-strings">([\s\S]*?)<\/script>/);
  assert.ok(blob, 'the ui-strings JSON block must be emitted');
  assert.equal((JSON.parse(blob![1]) as Record<string, string>).search, '搜索');

  // Chrome: header, sidebar, aggregates, the search trigger.
  for (const needle of [
    '<a class="skip-link" href="#main">跳到正文</a>',
    '<a class="foot-home" href="/">首页</a>',
    'class="search-trigger-label">搜索</span>',
    'placeholder="筛选笔记…"',
    '<h2 id="recent-heading">最近更新</h2>',
    'aria-label="站点导航"',
  ]) {
    assert.ok(homeZh.includes(needle), `zh-CN home is missing ${JSON.stringify(needle)}`);
  }
  const noteZh = fs.readFileSync(path.join(zhOut, 'posts/d1b06489/index.html'), 'utf8');
  for (const needle of ['← 上一篇', 'aria-label="翻页"', 'aria-label="面包屑导航"']) {
    assert.ok(noteZh.includes(needle), `zh-CN note is missing ${JSON.stringify(needle)}`);
  }
  // Content is not interface text: the English note title stays English.
  assert.ok(noteZh.includes('Post 1: from notes to blog</title>') || noteZh.includes('Post 1: from notes to blog</h1>'), 'note text must not be translated');

  // No leftover of the listed English chrome anywhere in the zh-CN tree.
  const leftovers = [
    '>Archives<', '>Tags<', '>RSS<', '>Search<', '>Subpages<', '>On this page<',
    '>Previous', '>Next', '>Updated ', 'Join the discussion', '>Comments<',
    'Skip to content', 'aria-label="Search notes"', 'Table of contents',
    'class="description-card-label">Abstract<', ' — knowledge base and blog',
    '>Powered by ', '>By ', 'Powered by GitHub Discussions',
  ];
  for (const f of listHtml(zhOut)) {
    const html = fs.readFileSync(f, 'utf8');
    for (const needle of leftovers) {
      assert.ok(!html.includes(needle), `${path.relative(zhOut, f)} still shows English chrome ${JSON.stringify(needle)}`);
    }
  }

  // The English build keeps the English chrome and an English JSON block.
  const homeEn = fs.readFileSync(path.join(enOut, 'index.html'), 'utf8');
  assert.match(homeEn, /<html lang="en">/);
  assert.ok(homeEn.includes('<a class="skip-link" href="#main">Skip to content</a>'));
  assert.ok(homeEn.includes('class="search-trigger-label">Search</span>'));
  const blobEn = homeEn.match(/<script type="application\/json" id="ui-strings">([\s\S]*?)<\/script>/);
  assert.equal((JSON.parse(blobEn![1]) as Record<string, string>).search, 'Search');

  // The client's English fallback table is injected into the emitted module,
  // so a page without the block still reads in English.
  const appHook = homeEn.match(/src="(\/static\/js\/app\.[0-9a-f]{8}\.js)"/)![1];
  const jsDir = path.join(enOut, 'static/js');
  const names = fs.readdirSync(jsDir);
  assert.ok(names.length > 0);
  const all = names.map((n) => fs.readFileSync(path.join(jsDir, n), 'utf8')).join('\n');
  assert.ok(!all.includes('__NOTEFLOW_UI_STRINGS__'), 'the client placeholder must be replaced');
  assert.match(all, /"skip\\":\\"Skip to content\\"/, 'the English fallback table must be baked into the client');
  assert.ok(appHook, 'the entry module reference resolves');
});

// The inert JSON block must not trip the CSP: `script-src` carries no hash for
// it, and a browser only allows it because the type is not executable. Proven
// under the real preview server's headers, not just the HTML.
suite('the ui-strings block under the preview CSP', { skip: CHROMIUM ? false : 'Chromium is not installed' }, () => {
  let browser: Browser;
  let preview: ChildProcess;
  let base: string;
  let out: string;

  before(async () => {
    const dir = tmpDir('nf-strings-browser-');
    out = path.join(dir, 'out');
    const built = await runBuild(profile('zh-CN', dir), out);
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const port = await freePort();
    base = `http://localhost:${port}`;
    preview = runServe(['src/cli/serve.ts', '--config', profile('zh-CN', dir), '--root', out, '--port', String(port)]);
    for (let tries = 0; ; tries++) {
      try {
        if ((await fetch(base)).ok) break;
      } catch {
        /* not listening yet */
      }
      if (tries === 50) throw new Error(`the preview server did not come up:\n${(await exited(preview)).output}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    browser = await (await import('playwright-core')).chromium.launch({ executablePath: CHROMIUM ?? undefined });
  });

  after(async () => {
    await browser?.close();
    preview?.kill();
    cleanupTmpDirs();
  });

  async function open(): Promise<{ page: Page; errors: string[] }> {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    await page.addInitScript(() => {
      const w = window as unknown as { __violations: string[] };
      w.__violations = [];
      document.addEventListener('securitypolicyviolation', (e) => w.__violations.push(`${e.violatedDirective} ${e.blockedURI}`.trim()));
    });
    page.on('pageerror', (err) => errors.push(String(err)));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    return { page, errors };
  }

  test('the inert JSON block loads with no CSP violation, and the client reads it', async () => {
    const { page, errors } = await open();
    await page.goto(base + '/', { waitUntil: 'load' });
    await page.waitForTimeout(200);
    const got = await page.evaluate(() => ({
      present: !!document.getElementById('ui-strings'),
      type: document.getElementById('ui-strings')?.getAttribute('type') || '',
      search: document.querySelector('.search-trigger-label')?.textContent?.trim(),
      htmlLang: document.documentElement.lang,
    }));
    assert.equal(got.present, true, 'the block must be present');
    assert.equal(got.type, 'application/json');
    assert.equal(got.search, '搜索', 'the search trigger follows the table');
    assert.equal(got.htmlLang, 'zh-CN', '<html lang> stays the site setting');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations), [], 'no securitypolicyviolation');
    assert.deepEqual(errors, []);

    // The client module parsed the block (not just the server-rendered text).
    await page.keyboard.press('Control+k');
    await page.waitForSelector('dialog.search-dialog[open]', { timeout: 5000 });
    await page.waitForTimeout(200);
    const dialog = await page.evaluate(() => ({
      aria: document.querySelector('dialog.search-dialog')?.getAttribute('aria-label') || '',
      placeholder: document.querySelector('.sr-input')?.getAttribute('placeholder') || '',
    }));
    assert.equal(dialog.aria, '搜索笔记', 'the dialog title comes from the parsed table');
    assert.equal(dialog.placeholder, '搜索笔记…（# 仅搜标签）');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations), [], 'still no violation after the dialog opens');
    await page.close();
  });

  test('with the block removed, the client falls back to the baked-in English table', async () => {
    const { page, errors } = await open();
    // Intercept the document: strip the inert block before the parser runs.
    await page.route('**/posts/**', async (route) => {
      const res = await route.fetch();
      const body = (await res.text()).replace(/<script type="application\/json" id="ui-strings">[\s\S]*?<\/script>\n?/, '');
      await route.fulfill({ response: res, body });
    });
    await page.goto(base + '/posts/d1b06489/', { waitUntil: 'load' });
    await page.waitForTimeout(200);
    const got = await page.evaluate(() => ({
      present: !!document.getElementById('ui-strings'),
      search: document.querySelector('.search-trigger-label')?.textContent?.trim(),
    }));
    assert.equal(got.present, false, 'the block was stripped');
    await page.keyboard.press('Control+k');
    await page.waitForSelector('dialog.search-dialog[open]', { timeout: 5000 });
    await page.waitForTimeout(200);
    const aria = await page.evaluate(() => document.querySelector('dialog.search-dialog')?.getAttribute('aria-label') || '');
    assert.equal(aria, 'Search notes', 'without the block the dialog falls back to English');
    assert.deepEqual(errors, []);
    await page.close();
  });
});
