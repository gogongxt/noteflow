// Shared by the browser tests: a content tree built and served under the
// preview's CSP, a headless Chromium, and tabs that record what goes wrong.
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Browser, Page } from 'playwright-core';
import { findChromiumExecutable } from '../src/render/mermaid.ts';
import { tmpDir } from './helpers.ts';

export const REPO = path.resolve(import.meta.dirname, '..');
export const CHROMIUM = process.env.MERMAID_CHROMIUM || findChromiumExecutable();
/** The `skip` option of a suite or test: false, or why it cannot run. */
export const NO_CHROMIUM: false | string = CHROMIUM ? false : 'Chromium is not installed: npx playwright-core install chromium';

export function runNode(args: string[]): ChildProcess {
  return spawn(process.execPath, args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function exited(p: ChildProcess): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    p.stdout?.on('data', (d: Buffer) => (output += d));
    p.stderr?.on('data', (d: Buffer) => (output += d));
    p.on('close', (code) => resolve({ code, output }));
  });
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

export interface ServedSite {
  base: string;
  dist: string;
  stop: () => void;
}

/** Builds `content` (offline: no mermaid, no link fetch) and previews the
 *  result under production's CSP. */
export async function serveSite(content: string, config = 'site.config.mjs'): Promise<ServedSite> {
  const dist = tmpDir('browser-dist-');
  const build = await exited(
    runNode([
      'src/cli/build.ts',
      '--config',
      config,
      '--content',
      content,
      '--out',
      dist,
      '--manifest',
      path.join(tmpDir('browser-manifest-'), 'manifest.json'),
      '--skip-mermaid',
      '--no-link-fetch',
      '--link-cache',
      tmpDir('browser-links-'),
    ]),
  );
  assert.equal(build.code, 0, build.output);
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const preview = runNode(['src/cli/serve.ts', '--config', config, '--root', dist, '--port', String(port)]);
  for (let tries = 0; ; tries++) {
    try {
      if ((await fetch(base)).ok) break;
    } catch {
      /* not listening yet */
    }
    if (tries === 50) throw new Error(`the preview server did not come up:\n${await exited(preview)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, dist, stop: () => preview.kill() };
}

export async function launchBrowser(): Promise<Browser> {
  return (await import('playwright-core')).chromium.launch({ executablePath: CHROMIUM ?? undefined });
}

export interface Tab {
  page: Page;
  /** Pathnames fetched as documents. */
  documents: string[];
  /** Page errors and console errors. */
  errors: string[];
}

/** A fresh tab: light scheme, no motion, and a record of everything that goes wrong. */
export async function openTab(browser: Browser, viewport: { width: number; height: number } = { width: 1280, height: 800 }, opts: { hasTouch?: boolean; motion?: 'reduce' | 'no-preference' } = {}): Promise<Tab> {
  const page = await browser.newPage({ viewport, hasTouch: !!opts.hasTouch });
  await page.emulateMedia({ reducedMotion: opts.motion ?? 'reduce', colorScheme: 'light' });
  await page.addInitScript(() => {
    const w = window as unknown as { swaps: number; violations: string[] };
    w.swaps = 0;
    w.violations = [];
    document.addEventListener('noteflow:navigated', () => w.swaps++);
    document.addEventListener('securitypolicyviolation', (e) => w.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const tab: Tab = { page, documents: [], errors: [] };
  page.on('pageerror', (err) => tab.errors.push(String(err)));
  page.on('console', (m) => m.type() === 'error' && tab.errors.push(m.text()));
  page.on('request', (r) => r.resourceType() === 'document' && tab.documents.push(new URL(r.url()).pathname));
  return tab;
}

/** What the CSP refused on the page. */
export const violations = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { violations: string[] }).violations);

/** Soft navigations finished so far. */
export const swaps = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { swaps: number }).swaps);

export const settled = (page: Page): Promise<void> => page.waitForTimeout(250);

/** Run what starts a soft navigation and wait for the swap it ends in. */
export async function untilSwapped(page: Page, action: () => Promise<void>): Promise<void> {
  const before = await swaps(page);
  await action();
  await page.waitForFunction((n) => (window as unknown as { swaps: number }).swaps === n + 1, before, { timeout: 10_000 });
  await settled(page);
}

export const historyGo = (page: Page, step: 'back' | 'forward'): Promise<void> => page.evaluate((s) => history[s](), step);
