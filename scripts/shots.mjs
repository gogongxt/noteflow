#!/usr/bin/env node
// Regenerate the README screenshots under assets/shots/ from the docs site.
// The shots go stale the moment the theme, icons or a page's content moves, so
// recapturing them is one command: build the docs, serve the result on a
// private port, and drive a headless Chromium through the states the README
// shows (an article, the dark theme, a diagram, math, the image viewer, search,
// and the phone layout).
//
//   node scripts/shots.mjs            # rebuild docs/, then capture
//   node scripts/shots.mjs --no-build # capture against the existing dist-docs/
//
// Requires the same Chromium the mermaid build uses (npx playwright-core
// install chromium) and a build of the docs profile. Not part of `npm test`.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChromiumExecutable } from '../src/render/mermaid.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'shots');
const PORT = Number(process.env.SHOTS_PORT ?? 7099);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const BASE = `${ORIGIN}/noteflow`; // docs profile: the url carries /noteflow
const WIDE = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

// The docs pages the shots frame, by abbrlink (stable across rebuilds).
const PAGE = {
  features: '/posts/9d19226c', // NoteFlow features: callouts, diagrams, images, tabs…
  syntax: '/posts/1142a6a4', // Markdown syntax: the phone shot
  standard: '/posts/c182255e', // Standard Markdown: the mathematics section
};

function die(msg) {
  console.error(`shots: ${msg}`);
  process.exit(1);
}

function run(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });
}

async function waitUp(url) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  die(`preview did not come up at ${url}`);
}

// Screens the docs build that the shots frame, so a page that moved fails loudly.
function checkPages() {
  for (const [name, href] of Object.entries(PAGE)) {
    if (!fs.existsSync(path.join(ROOT, 'dist-docs', href, 'index.html'))) die(`docs page ${name} (${href}) is missing; rebuild the docs`);
  }
}

async function main() {
  const exe = process.env.MERMAID_CHROMIUM || findChromiumExecutable();
  if (!exe) die('Chromium is not installed: npx playwright-core install chromium');
  if (!fs.existsSync(path.join(ROOT, 'node_modules/playwright-core'))) die('playwright-core is not installed: npm install');

  if (!process.argv.includes('--no-build')) {
    console.log('shots: building docs…');
    await run(['src/cli/build.ts', '--config', 'site.config.docs.mjs']);
  }
  checkPages();
  fs.mkdirSync(OUT, { recursive: true });

  const server = spawn(process.execPath, ['src/cli/serve.ts', '--config', 'site.config.docs.mjs', '--root', 'dist-docs', '--port', String(PORT)], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  const stop = () => server.kill();
  process.on('exit', stop);
  process.on('SIGINT', () => (stop(), process.exit(130)));

  try {
    await waitUp(`${BASE}/`);
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ executablePath: exe });

    const tab = async (viewport, dark = false) => {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
      if (dark) await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
      return page;
    };
    const settle = async (page) => {
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(600);
    };
    const shot = async (page, name) => {
      await page.screenshot({ path: path.join(OUT, `${name}.png`) });
      console.log(`  wrote ${name}.png`);
    };
    const open = async (page, href) => {
      await page.goto(BASE + href, { waitUntil: 'load' });
      await settle(page);
    };
    const until = (page, fn) => page.waitForFunction(fn, { timeout: 10000 });

    // Article, light and dark.
    {
      const p = await tab(WIDE);
      await open(p, PAGE.features);
      await shot(p, 'article-light');
      await p.close();
    }
    {
      const p = await tab(WIDE, true);
      await open(p, PAGE.features);
      await shot(p, 'article-dark');
      await p.close();
    }

    // Home.
    {
      const p = await tab(WIDE);
      await open(p, '/');
      await shot(p, 'home-light');
      await p.close();
    }

    // Phone: the syntax index.
    {
      const p = await tab(PHONE);
      await open(p, PAGE.syntax);
      await shot(p, 'mobile');
      await p.close();
    }

    // Mermaid: the first diagram figure alone, with its Diagram/Source switch.
    {
      const p = await tab(WIDE);
      await open(p, PAGE.features);
      const fig = p.locator('.diagram').first();
      await fig.scrollIntoViewIfNeeded();
      await p.waitForTimeout(300);
      await fig.screenshot({ path: path.join(OUT, 'diagram.png') });
      console.log('  wrote diagram.png');
      await p.close();
    }

    // Math: scroll the Mathematics heading to the top of the column.
    {
      const p = await tab(WIDE);
      await open(p, PAGE.standard);
      await p.evaluate(() => {
        const h = [...document.querySelectorAll('h1,h2')].find((n) => /Mathematics/i.test(n.textContent || ''));
        h?.scrollIntoView({ block: 'start' });
      });
      await p.waitForTimeout(600);
      await shot(p, 'math');
      await p.close();
    }

    // The media viewer: open the first body image, show the thumbnail rail.
    {
      const p = await tab(WIDE);
      await open(p, PAGE.features);
      const img = p.locator('.post-body img:not([data-inline])').first();
      await img.scrollIntoViewIfNeeded();
      await img.hover();
      await p.waitForSelector('.mv', { state: 'attached', timeout: 10000 }).catch(() => {});
      await img.click();
      await until(p, () => {
        const mv = document.querySelector('.mv');
        return !!mv && !mv.hidden;
      });
      await p.waitForTimeout(900);
      await shot(p, 'viewer');
      await p.close();
    }

    // Search: the dialog on a query that hits several pages.
    {
      const p = await tab(WIDE);
      await open(p, '/');
      await p.click('.search-trigger').catch(() => p.keyboard.press('Control+k'));
      await p.waitForSelector('dialog.search-dialog[open]', { timeout: 10000 });
      await p.waitForTimeout(400);
      await p.fill('#sr-input', 'mermaid');
      await p.waitForSelector('.sr-result-group', { timeout: 10000 });
      await p.waitForTimeout(500);
      await shot(p, 'search');
      await p.close();
    }

    await browser.close();
    console.log('shots: done');
  } finally {
    stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
