// The theme's behaviour in a real browser, on a real build served under the
// preview's CSP.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { REPO, NO_CHROMIUM, launchBrowser, observeTab, openTab, serveSite, settled, type ServedSite, untilSwapped, violations, historyGo } from './browser.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

/** 4×300, grey. The markup below gives it no size, so the page grows by its height only once it has loaded. */
const TALL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAEsCAIAAABrG4XGAAAAG0lEQVR4nO3BgQAAAADDIPWh3+AEVQEAAADPAMjwnmpzKeWSAAAAAElFTkSuQmCC',
  'base64',
);

suite('the built site in a browser', { skip: NO_CHROMIUM }, () => {
  const A = '/posts/aaaa0001';
  const B = '/posts/aaaa0002';
  const C = '/posts/aaaa0003';
  const D = '/posts/aaaa0004';
  let base: string;
  let browser: Browser;
  let site: ServedSite;

  before(async () => {
    // The fixture tree plus, in a top-level directory: two notes long enough to
    // scroll; a third whose height depends on its images; a fourth with a tab
    // group and a <details> between its sections, which every load shows closed.
    const content = tmpDir('spa-content-');
    fs.cpSync(path.join(REPO, 'tests/fixtures/content'), content, { recursive: true });
    const body = Array.from({ length: 150 }, (_, i) => `## Part ${i + 1}\n\nParagraph ${i + 1} of a note written to be scrolled.\n`).join('\n');
    writeFile(content, 'long/a/index.md', `---\ntitle: Long A\nabbrlink: "aaaa0001"\n---\n${body}`);
    writeFile(content, 'long/b/index.md', `---\ntitle: Long B\nabbrlink: "aaaa0002"\n---\n${body}`);
    const withImages = Array.from({ length: 60 }, (_, i) => `## Part ${i + 1}\n\n![](${i + 1}.png)\n\nParagraph ${i + 1}.\n`).join('\n');
    writeFile(content, 'long/c/index.md', `---\ntitle: Long C\nabbrlink: "aaaa0003"\n---\n${withImages}`);
    for (let i = 1; i <= 60; i++) writeFile(content, `long/c/${i}.png`, TALL_PNG);
    const sections = (from: number, count: number): string => Array.from({ length: count }, (_, i) => `## Part ${from + i}\n\nParagraph ${from + i}.\n`).join('\n');
    const closable = [
      '::: {.tabs}',
      '',
      '::: {.tab data-title="First"}',
      '',
      'The first panel, short.',
      '',
      ':::',
      '',
      '::: {.tab data-title="Second"}',
      '',
      'Paragraph one of the second panel.',
      '',
      'Paragraph two, where the reader stands.',
      '',
      ':::',
      '',
      ':::',
      '',
      '<details class="folded">',
      '<summary>More</summary>',
      '',
      'A paragraph inside a details, where the reader stands too.',
      '',
      '</details>',
    ].join('\n');
    writeFile(content, 'long/d/index.md', `---\ntitle: Long D\nabbrlink: "aaaa0004"\n---\n${sections(1, 10)}\n${closable}\n${sections(11, 40)}`);

    site = await serveSite(content);
    base = site.base;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    site?.stop();
    cleanupTmpDirs();
  });

  const open = (viewport?: { width: number; height: number }) => openTab(browser, viewport);
  const scrollY = (page: Page): Promise<number> => page.evaluate(() => window.scrollY);
  const scrollTo = (page: Page, top: number): Promise<void> => page.evaluate((y) => window.scrollTo(0, y), top);
  const go = historyGo;

  test('recently read follows article visits, survives reopening and stays independent of the directory', async (t) => {
    const context = await browser.newContext();
    t.after(() => context.close());
    const { page, errors } = await observeTab(await context.newPage());
    const panel = page.locator('.reading-history');
    const links = panel.locator('a');
    const titles = () => links.locator('span').allTextContents();
    await page.goto(base + '/');
    assert.equal(await links.count(), 0);
    await page.goto(base + A + '#part-3');
    await untilSwapped(page, () => page.locator(`.tree-link[href="${B}"]`).click());
    assert.deepEqual(await titles(), ['Long B', 'Long A']);
    await untilSwapped(page, () => links.last().click());
    assert.deepEqual(await titles(), ['Long B', 'Long A']);
    assert.equal(await links.last().getAttribute('aria-current'), 'page');
    await untilSwapped(page, () => go(page, 'back'));
    assert.deepEqual(await titles(), ['Long B', 'Long A']);
    await page.fill('#tree-filter', 'no such note');
    assert.ok(await links.last().isVisible());
    await panel.locator('.rh-toggle').click();
    assert.ok(await links.first().isHidden());

    const other = await context.newPage();
    await other.goto(base + '/archives');
    const reopened = other.locator('.reading-history');
    assert.equal(await reopened.locator('.rh-toggle').getAttribute('aria-expanded'), 'false');
    await reopened.locator('.rh-toggle').click();
    assert.deepEqual(await reopened.locator('a span').allTextContents(), ['Long B', 'Long A']);
    await reopened.locator('li button').first().click();
    await links.nth(1).waitFor({ state: 'detached' });
    assert.deepEqual(await titles(), ['Long A']);
    other.once('dialog', (dialog) => dialog.accept());
    await reopened.locator('.rh-clear').click();
    await links.first().waitFor({ state: 'detached' });
    assert.ok(await reopened.locator('p').isVisible());
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('recently read keeps rows under the pointer while recording visits in newest-first order', async (t) => {
    const { page, errors } = await open();
    t.after(() => page.close());
    await page.goto(base + '/');
    await page.evaluate((ids) => {
      localStorage.setItem('noteflow:reading:/', JSON.stringify(ids.map((id, i) => [id, ids.length - i])));
      localStorage.setItem('noteflow:reading:/:height', '64');
    }, [B, C, D]);
    await page.goto(base + A);
    const list = page.locator('#reading-list');
    const links = list.locator('a');
    const order = () => links.evaluateAll((rows) => rows.map((a) => (a as HTMLAnchorElement).pathname));
    const current = () => list.locator('a[aria-current="page"]').evaluate((a) => (a as HTMLAnchorElement).pathname);
    const scroll = () => list.evaluate((el) => el.scrollTop);
    await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const before = await scroll();
    assert.ok(before > 0);
    const last = links.last();
    const time = await last.locator('time').getAttribute('datetime');
    await untilSwapped(page, () => last.click());
    assert.equal(await current(), D);
    assert.deepEqual(await order(), [A, B, C, D]);
    assert.equal(await scroll(), before);
    assert.notEqual(await last.locator('time').getAttribute('datetime'), time);

    await untilSwapped(page, () => links.nth(2).press('Enter'));
    assert.equal(await current(), C);
    assert.deepEqual(await order(), [A, B, C, D]);
    assert.equal(await scroll(), before);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('noteflow:reading:/')!) as [string, number][]);
    assert.deepEqual(saved.map(([id]) => id), [C, D, A, B]);

    const lastRemove = list.locator('li button').last();
    await lastRemove.click();
    assert.deepEqual(await order(), [A, B, C]);
    assert.equal(await page.locator('.rh-count').textContent(), '3');
    assert.ok(await lastRemove.evaluate((el) => el === document.activeElement));
    const toggle = page.locator('.rh-toggle');
    await toggle.click();
    await toggle.click();
    assert.deepEqual(await order(), [C, A, B]);
    assert.equal(await scroll(), 0);
    await untilSwapped(page, () => links.nth(1).click());
    await untilSwapped(page, () => page.locator(`.tree-link[href="${B}"]`).click());
    assert.deepEqual(await order(), [B, A, C]);
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('site navigation moves from the header to the phone drawer and follows soft navigation', async () => {
    const { page, documents, errors } = await openTab(browser, { width: 1280, height: 800 }, { hasTouch: true });
    await page.goto(base + A);
    const top = page.locator('.top-nav');
    const drawer = page.locator('.drawer-nav');
    const menu = page.locator('#menu-toggle');
    const paths = (selector: string) => page.locator(selector).evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    assert.deepEqual(await paths('.top-nav a:visible'), ['/archives', '/tags']);
    assert.ok(await drawer.isHidden());
    assert.deepEqual(await paths('a[href="/feed.xml"]:visible'), ['/feed.xml']);
    assert.equal(await page.locator('.site-footer .foot-feed').getAttribute('href'), '/feed.xml');
    await page.setViewportSize({ width: 820, height: 900 });
    await menu.tap();
    assert.ok(await top.isVisible());
    assert.ok(await drawer.isHidden(), 'tablets keep header links without duplicating them in the drawer');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 320, height: 640 });
    assert.ok(await top.isHidden());
    await menu.tap();
    await drawer.waitFor({ timeout: 3000 });
    assert.deepEqual(await paths('.drawer-nav a:visible'), ['/', '/archives', '/tags']);
    assert.ok(await drawer.evaluate((nav) => nav.scrollWidth <= nav.clientWidth));
    for (const path of ['/archives', '/tags', '/']) {
      await untilSwapped(page, () => drawer.locator(`a[href="${path}"]`).tap());
      assert.equal(new URL(page.url()).pathname, path);
      assert.equal(await page.locator('body.nav-open').count(), 0);
      await menu.tap();
      await drawer.waitFor();
      assert.deepEqual(await paths('.drawer-nav [aria-current="page"]'), [path]);
    }
    await drawer.locator('a[href="/"]').tap();
    assert.equal(await page.locator('body.nav-open').count(), 0, 'tapping the current section also dismisses the drawer');
    assert.deepEqual(documents, [A]);
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('the sidebar width splitter still works independently of the reading divider', async () => {
    const { page } = await open({ width: 1280, height: 800 });
    await page.goto(base + A);
    const handle = page.locator('[data-sidebar-resizer]');
    const width = () => page.locator('#sidebar').evaluate((el) => el.clientWidth);
    const initial = await width();
    await handle.press('ArrowRight');
    assert.equal(await width(), initial + 16);
    await page.reload();
    assert.equal(await width(), initial + 16);
    await page.setViewportSize({ width: 390, height: 740 });
    await page.waitForFunction(() => matchMedia('(max-width: 390px)').matches);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await width(), initial + 16, 'drawer layout does not overwrite the desktop width');
    await handle.dblclick();
    assert.equal(await width(), initial);
    await page.close();
  });

  test('divider hover stays put and small pointer movements do not toggle the reading list repeatedly', async () => {
    const { page, errors } = await openTab(browser, { width: 1280, height: 800 }, { motion: 'no-preference' });
    await page.goto(base + A);
    const handle = page.locator('.rh-resizer');
    const list = page.locator('#reading-list');
    const box = (await handle.boundingBox())!;
    const x = box.x + 60;
    const y = box.y + box.height / 2;
    const mid = y + (await list.evaluate((el) => el.clientHeight)) / 2;
    const cursor = (at: number) => page.evaluate(([x, y]) => getComputedStyle(document.elementFromPoint(x, y)!).cursor, [x, at]);
    await page.mouse.move(x, y);
    const resizing = await cursor(y);
    assert.match(resizing, /^(row|ns)-resize$/);
    await settled(page);
    assert.deepEqual(await handle.boundingBox(), box);
    assert.equal(await cursor(y), resizing);
    assert.ok(await handle.evaluate((el) => el.matches(':hover') && !el.getAnimations({ subtree: true }).length));
    await page.mouse.down();
    for (const offset of [-1, 1, -1, 1]) {
      await page.mouse.move(x, mid + offset);
      assert.ok(await list.isVisible(), 'minor movements near the threshold should not close the list');
      assert.equal(await cursor(mid + offset), resizing, 'the toggle under the pointer cannot steal the drag cursor');
    }
    await page.mouse.move(x, mid + 16);
    for (const offset of [1, -1, 1, -1]) {
      await page.mouse.move(x, mid + offset);
      assert.ok(await list.isHidden(), 'minor movements should not reopen the folded pane');
    }
    await page.mouse.up();
    assert.equal(await page.locator('html').getAttribute('data-resizing'), null);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('the reading divider resizes both panes, remembers its height and resets to content sizing', async () => {
    const { page, errors } = await open({ width: 1280, height: 800 });
    await page.goto(base + A);
    const handle = page.locator('.rh-resizer');
    const toggle = page.locator('.rh-toggle');
    const height = (selector: string) => page.locator(selector).evaluate((el) => el.clientHeight);
    const reading = () => height('#reading-list');
    const tree = () => height('.sidebar-nav');
    const initial = await reading();
    const directory = await tree();
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 350, y - 150, { steps: 5 });
    await page.mouse.up();
    assert.equal(await reading(), initial + 150);
    assert.equal(await tree(), directory - 150);
    assert.equal(await page.locator('html').getAttribute('data-resizing'), null);
    await untilSwapped(page, () => page.locator(`.tree-link[href="${B}"]`).click());
    await toggle.click();
    assert.ok(await handle.isVisible());
    assert.equal(await reading(), 0);
    assert.ok(await tree() > directory);
    await toggle.click();
    assert.equal(await reading(), initial + 150);
    await page.reload();
    await handle.waitFor();
    assert.equal(await reading(), initial + 150);
    await handle.press('ArrowDown');
    assert.equal(await reading(), initial + 134);
    await handle.press('Shift+ArrowUp');
    assert.equal(await reading(), initial + 182);
    await page.setViewportSize({ width: 1280, height: 340 });
    assert.ok(await tree() >= 60, 'the directory keeps usable space on a short screen');
    assert.ok(await reading() < initial + 182);
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await reading(), initial + 182, 'the short screen did not overwrite the chosen size');
    await handle.press('End');
    assert.ok(await tree() >= 96);
    assert.ok(await reading() > initial + 182);
    await handle.press('Home');
    assert.equal(await reading(), 0);
    await handle.press('ArrowUp');
    assert.equal(await reading(), initial);
    await handle.press('ArrowDown');
    assert.equal(await reading(), 0);
    await handle.dblclick();
    assert.equal(await reading(), 2 * initial);
    await page.reload();
    await handle.waitFor();
    assert.equal(await reading(), 2 * initial, 'double-click restores automatic sizing on reload');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('dragging the reading divider opens and folds the list without losing the last chosen height', async () => {
    const { page, errors } = await open({ width: 1280, height: 800 });
    await page.goto(base + A);
    const handle = page.locator('.rh-resizer');
    const toggle = page.locator('.rh-toggle');
    const list = page.locator('#reading-list');
    await handle.press('End');
    await toggle.click();
    await page.reload();
    await handle.click();
    assert.ok(await list.isHidden());
    const box = (await handle.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 12);
    assert.ok(await list.isHidden(), 'moving down does not open a folded pane');
    await page.mouse.move(x, y - 70);
    assert.equal(await list.evaluate((el) => el.clientHeight), 70, 'the divider follows the pointer before release');
    await page.mouse.move(x, y - 140);
    await page.mouse.up();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(await page.locator('.rh-clear').isVisible());
    await page.reload();
    await list.waitFor();
    assert.equal(await list.evaluate((el) => el.clientHeight), 140);
    await page.mouse.move(x, y - 140);
    await page.mouse.down();
    await page.mouse.move(x, y, { steps: 6 });
    assert.ok(await list.isHidden(), 'dragging to the bottom folds the list before release');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(await page.locator('.rh-clear').isHidden());
    await page.mouse.move(x, y - 90);
    assert.equal(await list.evaluate((el) => el.clientHeight), 90, 'the same gesture can reverse direction');
    await page.mouse.move(x, y + 10, { steps: 5 });
    await page.mouse.up();
    await page.reload();
    await handle.waitFor();
    assert.ok(await list.isHidden(), 'dragging shut persists across reload');
    await toggle.click();
    assert.equal(await list.evaluate((el) => el.clientHeight), 140, 'reopen at the last committed height, not an intermediate drag position');
    await toggle.click();
    await handle.press('ArrowDown');
    assert.ok(await list.isHidden());
    await handle.press('ArrowUp');
    assert.ok(await list.isVisible());
    await toggle.click();
    await handle.dblclick();
    assert.ok(await list.isVisible());
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('the mobile reading list ignores unrecognized destinations and closes the drawer on navigation', async () => {
    const { page } = await open({ width: 390, height: 740 });
    await page.goto(base + A);
    await page.evaluate((href) => {
      localStorage.setItem('noteflow:reading:/', JSON.stringify([null, ['https://example.org/', 1], ['/deleted', 2], [href, 3]]));
    }, A);
    await page.goto(base + B);
    await page.locator('#menu-toggle').click();
    const links = page.locator('.reading-history a');
    assert.deepEqual(await links.locator('span').allTextContents(), ['Long B', 'Long A']);
    await untilSwapped(page, () => links.last().click());
    assert.equal(page.url(), base + A);
    assert.equal(await page.locator('body.nav-open').count(), 0);
    assert.deepEqual(await violations(page), []);
    await page.close();
  });

  test('soft navigation: every way back finds the page where the reader left it, and none loads it again', async () => {
    const { page, documents, errors } = await open();

    await page.goto(base + A, { waitUntil: 'load' });
    await settled(page);
    assert.equal(await scrollY(page), 0, 'a page opened as a new document starts at the top');

    // Left by a link, after the hover that warms it up.
    await scrollTo(page, 700);
    await page.evaluate((h) => document.querySelector(`#sidebar a.tree-link[href="${h}"]`)!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })), B);
    await untilSwapped(page, () => page.evaluate((h) => document.querySelector<HTMLAnchorElement>(`#sidebar a.tree-link[href="${h}"]`)!.click(), B));
    assert.equal(await page.evaluate(() => location.pathname), B);
    assert.equal(await scrollY(page), 0, 'a page reached by a link starts at the top');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main', 'focus moves into the content that was swapped in');
    assert.equal(await page.evaluate(() => document.querySelector('[data-nav-status]')?.textContent), await page.title(), 'screen readers hear the new title');

    // Left by Back, then by Forward.
    await scrollTo(page, 400);
    await untilSwapped(page, () => go(page, 'back'));
    assert.equal(await scrollY(page), 700, 'Back returns to where the first page was left');
    await untilSwapped(page, () => go(page, 'forward'));
    assert.equal(await scrollY(page), 400, 'Forward returns to where the second page was left by Back');

    // Left by a reload.
    await scrollTo(page, 900);
    await page.reload({ waitUntil: 'load' });
    await settled(page);
    assert.equal(await scrollY(page), 900, 'a reload returns to where the page stood');

    // Left by an in-page link: that adds an entry, and Back out of it only scrolls.
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.href = '#part-90';
      a.textContent = 'jump';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    await page.waitForFunction(() => window.scrollY > 900);
    await go(page, 'back');
    await settled(page);
    assert.equal(await scrollY(page), 900, 'Back from an in-page anchor returns to where the page stood');

    // Left for another page: its Back is a fresh document, and finds this one the same way.
    await page.goto(base + '/archives/', { waitUntil: 'load' });
    await page.goBack({ waitUntil: 'load' });
    await settled(page);
    assert.equal(await page.evaluate(() => location.pathname), B);
    assert.equal(await scrollY(page), 900, 'Back from another page returns to where this one was left');

    assert.deepEqual(documents, [A, B, '/archives/', B], 'the hover, the click and every way back fetched one document each');
    assert.deepEqual(await violations(page), [], 'nothing was blocked by the CSP');
    assert.deepEqual(errors, []);
  });

  test('a page whose images carry no size comes back to the same text, not merely the same offset', async () => {
    const { page, documents, errors } = await open();
    // Images arrive late on every load, as on a slow connection: until they do the page is far shorter.
    await page.route((url) => url.pathname.endsWith('.png'), async (route) => {
      await new Promise((r) => setTimeout(r, 150));
      await route.continue();
    });
    /** Resolves once the images lazy loading starts near the window have arrived, and nothing new has for a moment. */
    const arrived = async (): Promise<void> => {
      for (let i = 0; i < 3; i++) {
        await page.waitForFunction(() => [...document.images].filter((img) => Math.abs(img.getBoundingClientRect().top) < 1100).every((img) => img.complete), null, { timeout: 15_000 });
        await settled(page);
      }
    };
    /** Where the heading of the second part stands, in px from the top of the window. */
    const stood = async (): Promise<number> => {
      await arrived();
      return page.evaluate(() => Math.round(document.getElementById('part-2')!.getBoundingClientRect().top));
    };
    const sameText = async (left: number, how: string): Promise<void> => {
      const back = await stood();
      assert.ok(Math.abs(back - left) <= 1, `${how} returns to the same text (the heading of the second part ${left}px from the window top before, ${back}px after)`);
    };

    await page.goto(base + C, { waitUntil: 'load' });
    await arrived();
    // The first part's image ends just above the window top. Until it has
    // loaded again the page is 300px too short above this heading, and left to
    // the browser's own scroll anchoring the place lands 300px further down.
    await page.evaluate(() => {
      const heading = document.getElementById('part-2')!;
      window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY - 9);
    });
    const left = await stood();
    const offset = await scrollY(page);
    assert.ok(offset > 300 && left === 9, `the first part's image gave the page its height (${offset}px down, heading ${left}px from the window top)`);

    await page.reload({ waitUntil: 'load' });
    await sameText(left, 'a reload');

    await page.goto(base + '/archives/', { waitUntil: 'load' });
    await page.goBack({ waitUntil: 'load' });
    assert.equal(await page.evaluate(() => location.pathname), C);
    await sameText(left, 'Back from another page');

    await untilSwapped(page, () => page.evaluate((h) => document.querySelector<HTMLAnchorElement>(`#sidebar a.tree-link[href="${h}"]`)!.click(), A));
    await untilSwapped(page, () => go(page, 'back'));
    await sameText(left, 'Back out of a page reached by a link');

    // The hold ends with the reader's first move, and no image arriving after it undoes that move.
    await page.evaluate(() => window.scrollBy(0, 300));
    await arrived();
    assert.ok(Math.abs((await scrollY(page)) - offset - 300) <= 1, 'the window stays where the reader put it');
    assert.equal(await page.evaluate(() => document.documentElement.style.overflowAnchor), '', 'and scroll anchoring is the browser\'s again');
    assert.deepEqual(documents, [C, C, '/archives/', C], 'only the reload and the other page were fetched as documents');
    assert.deepEqual(errors, []);
  });

  test('a tab or a <details> closed again by the time the page is returned to opens once more', async () => {
    const { page, documents, errors } = await open();
    const ready = async (): Promise<void> => {
      await page.waitForFunction(() => !!document.querySelector('.tabs[data-tabs-ready]'));
    };
    /** Put `sel` 120px below the top of the window. */
    const standOn = (sel: string): Promise<void> =>
      page.evaluate((s) => {
        const el = document.querySelector<HTMLElement>(s)!;
        window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 120);
      }, sel);
    const stood = async (sel: string, what: string): Promise<void> => {
      const top = await page.evaluate((s) => document.querySelector(s)!.getBoundingClientRect().top, sel);
      assert.ok(Math.abs(top - 120) <= 1, `${what} heads the window where the reader stood (${top}px from the window top, 120 before)`);
    };
    const secondTab = '.tabs > .tab:last-child';
    await page.goto(base + D, { waitUntil: 'load' });
    await ready();

    // Every load builds the group on its first panel.
    await page.evaluate(() => document.querySelectorAll<HTMLButtonElement>('.tab-link')[1].click());
    await standOn(`${secondTab} > p:last-child`);
    await page.reload({ waitUntil: 'load' });
    await ready();
    await settled(page);
    assert.equal(await page.evaluate((s) => (document.querySelector(s) as HTMLElement).hidden, secondTab), false, 'the panel the reader was on is the open one');
    await stood(`${secondTab} > p:last-child`, 'its paragraph');
    // A panel the reader switches away from stays closed. Their click is a real
    // one, since a scripted click is not theirs; it must not move the window,
    // or the hold would end for that instead.
    const stoodAt = await scrollY(page);
    await page.locator(`${secondTab} > p:last-child`).click();
    assert.equal(await scrollY(page), stoodAt, "clicking where they stand doesn't scroll");
    await page.evaluate(() => document.querySelectorAll<HTMLButtonElement>('.tab-link')[0].click());
    await settled(page);
    assert.equal(await page.evaluate((s) => (document.querySelector(s) as HTMLElement).hidden, secondTab), true, 'the panel the reader switched away from');

    // And closes a <details> the build did not mark open.
    await page.evaluate(() => {
      document.querySelector<HTMLDetailsElement>('details.folded')!.open = true;
    });
    await settled(page);
    await standOn('details.folded p');
    await page.reload({ waitUntil: 'load' });
    await settled(page);
    assert.equal(await page.evaluate(() => document.querySelector<HTMLDetailsElement>('details.folded')!.open), true);
    await stood('details.folded p', 'its paragraph');

    assert.deepEqual(documents, [D, D, D]);
    assert.deepEqual(errors, []);
  });

  test('the theme follows the system until the reader picks one', async () => {
    const { page, errors } = await open();
    await page.goto(base + A, { waitUntil: 'load' });
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const scheme = (colorScheme: 'light' | 'dark') => page.emulateMedia({ reducedMotion: 'reduce', colorScheme });
    const followed = async (colorScheme: 'light' | 'dark'): Promise<void> => {
      await scheme(colorScheme);
      await page.waitForFunction((c) => document.documentElement.dataset.theme === c, colorScheme);
    };
    assert.equal(await theme(), 'light');
    await followed('dark');
    await followed('light');

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    assert.equal(await theme(), 'dark');
    await scheme('light');
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches === false);
    assert.equal(await theme(), 'dark', 'a choice of their own outranks the system');
    assert.deepEqual(errors, []);
  });

  test('the skip link moves focus into the content without adding a history entry', async () => {
    const { page, documents, errors } = await open();
    await page.goto(base + A, { waitUntil: 'load' });
    const where = () => page.evaluate(() => [location.href, history.length]);
    const before = await where();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'skip-link', 'it is the first thing Tab reaches');
    await page.keyboard.press('Enter');
    await settled(page);
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main');
    assert.deepEqual(await where(), before);
    assert.deepEqual(documents, [A]);
    assert.deepEqual(errors, []);
  });

  test('the title of the table of contents returns to the top of the page', async () => {
    /** The heading the rail has lit, or nothing where none is. */
    const lit = (page: Page): Promise<string | null> => page.evaluate(() => document.querySelector('.toc a.active')?.textContent ?? null);
    const hash = (page: Page): Promise<string> => page.evaluate(() => location.hash);
    const entries = (page: Page): Promise<number> => page.evaluate(() => history.length);
    const drawerOpen = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.dataset.tocOpen === 'true');
    // The title is shown in two forms: the pinned column, and the phone drawer.
    // The first click lands on the icon, the second on the words.
    for (const [form, viewport, target] of [
      ['pinned column', { width: 1600, height: 900 }, '.toc-title .i-list'],
      ['phone drawer', { width: 390, height: 844 }, '.toc-title'],
    ] as const) {
      const { page, documents, errors } = await open(viewport);
      await page.goto(base + A, { waitUntil: 'load' });
      await settled(page);
      const atTop = await lit(page);
      await scrollTo(page, 6000);
      await settled(page);
      if (form === 'phone drawer') {
        await page.click('#toc-btn');
        await page.waitForFunction(() => document.documentElement.dataset.tocOpen === 'true');
      }
      await page.locator(target).click();
      await settled(page);
      assert.equal(await scrollY(page), 0, `${form}: the title returns to the top`);
      assert.equal(await lit(page), atTop, `${form}: the rail then lights what a page opened at the top lights (${JSON.stringify(atTop)})`);
      assert.ok(!(await drawerOpen(page)), `${form}: no drawer is left open over the page`);
      assert.deepEqual(documents, [A], `${form}: nothing is fetched, the page only scrolls`);
      assert.deepEqual(await violations(page), [], `${form}: nothing was blocked by the CSP`);
      assert.deepEqual(errors, []);
    }

    // Pointed at or focused from the keyboard, the title says what it does — and keeps its place.
    {
      const { page, documents, errors } = await open({ width: 1600, height: 900 });
      await page.goto(base + A, { waitUntil: 'load' });
      await settled(page);
      /** The labels the title shows, and the box it occupies. */
      const title = (): Promise<{ name: boolean; action: boolean; box: string }> =>
        page.evaluate(() => {
          const shown = (sel: string): boolean => getComputedStyle(document.querySelector(sel)!).visibility === 'visible';
          const b = document.querySelector('.toc-title')!.getBoundingClientRect();
          return { name: shown('.toc-title-name'), action: shown('.toc-title-action'), box: [b.x, b.y, b.width, b.height].map(Math.round).join() };
        });
      const rest = await title();
      assert.deepEqual([rest.name, rest.action], [true, false], 'at rest the title names the list');
      await page.hover('.toc-title');
      await settled(page);
      const pointed = await title();
      assert.deepEqual([pointed.name, pointed.action], [false, true], 'pointed at, it says what it does');
      assert.equal(pointed.box, rest.box, 'and it keeps its place');
      await page.mouse.move(0, 0);
      // A key first: focus that follows one counts as the keyboard's.
      await page.keyboard.press('Tab');
      await page.focus('.toc-title');
      await settled(page);
      assert.deepEqual(await title(), { ...rest, name: false, action: true }, 'focused from the keyboard too');
      assert.deepEqual(documents, [A]);
      assert.deepEqual(errors, []);
    }

    // The address follows the page; the history does not grow.
    const { page, documents, errors } = await open({ width: 1600, height: 900 });
    await page.goto(base + A, { waitUntil: 'load' });
    await settled(page);
    await scrollTo(page, 2000);
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.href = '#part-90';
      a.textContent = 'jump';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    await page.waitForFunction(() => window.scrollY > 2000);
    await settled(page);
    const before = await entries(page);
    await page.locator('.toc-title').click();
    await settled(page);
    assert.equal(await hash(page), '', 'the address no longer names a section the reader has left');
    assert.equal(await entries(page), before, 'no history entry is added');
    await go(page, 'back');
    await settled(page);
    assert.equal(await scrollY(page), 2000, 'Back still returns to where the reader stood before the in-page link');
    await go(page, 'forward');
    await settled(page);
    assert.equal(await scrollY(page), 0, 'Forward returns to the top, where that entry was left');
    assert.deepEqual(documents, [A]);
    assert.deepEqual(errors, []);

    // With motion it glides there, and lands the same way.
    const moving = await open({ width: 1600, height: 900 });
    await moving.page.emulateMedia({ reducedMotion: 'no-preference' });
    await moving.page.goto(base + A, { waitUntil: 'load' });
    await settled(moving.page);
    const atTop = await lit(moving.page);
    await scrollTo(moving.page, 6000);
    await settled(moving.page);
    await moving.page.locator('.toc-title').click();
    await moving.page.waitForFunction(() => window.scrollY === 0, null, { timeout: 5000 });
    await settled(moving.page);
    assert.equal(await scrollY(moving.page), 0);
    assert.equal(await lit(moving.page), atTop);
    assert.deepEqual(moving.errors, []);
  });

  test('a same-page link to a section scrolls there even when the address already carries it, and a link to the page root returns to the top', async () => {
    const { page, documents, errors } = await open({ width: 1280, height: 800 });
    await page.goto(base + A, { waitUntil: 'load' });
    await settled(page);

    // A search result row is a full-path link, `/posts/x#frag` — not a bare
    // `#frag`, so it goes through the same-document branch of the router.
    const clickFullPath = (hash: string): Promise<void> =>
      page.evaluate((h) => {
        const a = document.createElement('a');
        a.href = location.pathname + h;
        a.textContent = 'go';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }, hash);

    // Jump to a section, scroll back up but keep the fragment (as a prior jump
    // leaves it), then click the very same section: it must scroll again, not
    // be swallowed because `url.hash === location.hash`.
    await clickFullPath('#part-90');
    await page.waitForFunction(() => location.hash === '#part-90' && window.scrollY > 1000);
    await scrollTo(page, 0);
    await settled(page);
    await clickFullPath('#part-90');
    await page.waitForFunction(() => window.scrollY > 1000, null, { timeout: 5000 });
    assert.ok((await scrollY(page)) > 1000, 'clicking the section again scrolls to it');

    // A link to the page root (no fragment) returns to the top from anywhere.
    await page.waitForFunction(() => window.scrollY > 1000);
    await clickFullPath('');
    await page.waitForFunction(() => window.scrollY === 0, null, { timeout: 5000 });
    assert.equal(await scrollY(page), 0, 'a link to the page root returns to the top');
    assert.equal(await page.evaluate(() => location.hash), '', 'the fragment it left is dropped');

    // It got its own history entry, so Back returns to the section.
    await go(page, 'back');
    await page.waitForFunction(() => window.scrollY > 1000, null, { timeout: 5000 });
    assert.ok((await scrollY(page)) > 1000, 'Back returns to the section the root link left');

    assert.deepEqual(documents, [A], 'none of it fetched a document');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });
});
