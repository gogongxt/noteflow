// Breadcrumb menus in a real browser: the build ships only the crumb row, and
// each menu is built from the sidebar tree the first time its trigger is used.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { REPO, NO_CHROMIUM, launchBrowser, openTab, type ServedSite, serveSite, settled, swaps, untilSwapped, violations } from './browser.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

interface Row {
  title: string;
  href: string | null;
  hasSub: boolean;
}

interface OpenPanel {
  key: string;
  side: string;
  rows: Row[];
  /** `current:<title>` and `crumb:<title>` rows. */
  marks: string[];
  box: number[];
}

/** What the open menus hold, by key, in page order. */
const openPanels = (page: Page): Promise<OpenPanel[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLUListElement>('.crumb-panel.open')].map((ul) => ({
      key: ul.dataset.crumbPanel!,
      side: ul.dataset.side ?? '',
      rows: [...ul.querySelectorAll(':scope > .crumb-item')].map((li) => ({
        title: li.querySelector('.crumb-item-link')!.textContent!,
        href: li.querySelector(':scope > a.crumb-item-link')?.getAttribute('href') ?? null,
        hasSub: li.classList.contains('has-sub'),
      })),
      marks: [...ul.querySelectorAll('.crumb-item-link.is-current, .crumb-item-link.is-crumb')].map((a) => `${a.classList.contains('is-current') ? 'current' : 'crumb'}:${a.textContent}`),
      box: (({ x, y, width, height }) => [x, y, width, height].map((n) => Math.round(n)))(ul.getBoundingClientRect()),
    })),
  );

/** What a menu at `path` ("" = top level) must list: labels and hrefs. */
const sidebarLevel = (page: Page, at: string): Promise<Row[]> =>
  page.evaluate((p) => {
    let ul = document.querySelector('#sidebar .tree');
    for (const i of p ? p.split('.') : []) ul = ul!.children[Number(i)].querySelector(':scope > details > ul');
    return [...ul!.children].map((li) => {
      const label = li.querySelector('.tree-link, .tree-label')!;
      return { title: label.textContent!, href: label instanceof HTMLAnchorElement ? label.getAttribute('href') : null, hasSub: li.classList.contains('has-children') };
    });
  }, at);

/** Every trigger and whether it reports itself open. */
const expanded = (page: Page): Promise<string[]> =>
  page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-crumb-key]')].filter((el) => el.getAttribute('aria-expanded') === 'true').map((el) => el.dataset.crumbKey!));

const openKeys = (page: Page): Promise<string> => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.crumb-panel.open')].map((ul) => ul.dataset.crumbPanel).join(' '));
const row = (key: string, n: number): string => `.crumb-panel[data-crumb-panel="${key}"] > .crumb-item:nth-child(${n}) > .crumb-item-link`;
/** The n-th crumb of the row. */
const crumb = (n: number): string => `.crumbs .crumb:nth-child(${n}) .crumb-label`;
const built = (page: Page): Promise<number> => page.evaluate(() => document.querySelectorAll('.crumb-panel').length);

async function untilOpen(page: Page, keys: string[]): Promise<void> {
  await page.waitForFunction((k) => [...document.querySelectorAll<HTMLElement>('.crumb-panel.open')].map((ul) => ul.dataset.crumbPanel).join(' ') === k, keys.join(' '), { timeout: 5000 }).catch(async (err: Error) => {
    throw new Error(`expected the open menus [${keys.join(' ')}], found [${await openKeys(page)}]: ${err.message}`);
  });
  await settled(page);
}

/** Point at `selector` and wait until exactly `keys` are open. */
async function hover(page: Page, selector: string, keys: string[]): Promise<void> {
  await page.hover(selector);
  await untilOpen(page, keys);
}

function assertListsLevel(panel: OpenPanel, expected: Row[], what: string): void {
  assert.deepEqual(panel.rows, expected, `${what}: menu ${panel.key} lists the sidebar level ${JSON.stringify(panel.key.split('.').slice(1).join('.'))}`);
}

suite('breadcrumb menus', { skip: NO_CHROMIUM }, () => {
  // tech/docker/deep/level-4.md of the fixture: Home / Tech notes / Docker / deep / Level 4.
  const LEVEL4 = '/posts/e513bdd3';
  // The note below the long titles: its crumb row reaches into the right half of a 1200px window.
  const OPERATOR = '/posts/cccc0004';
  let site: ServedSite;
  let browser: Browser;

  before(async () => {
    const content = tmpDir('crumbs-content-');
    fs.cpSync(path.join(REPO, 'tests/fixtures/content'), content, { recursive: true });
    const note = (rel: string, title: string, abbrlink: string): string =>
      writeFile(content, `platform/${rel}`, `---\ntitle: ${title}\nabbrlink: "${abbrlink}"\n---\n\nNotes on ${title.toLowerCase()}.\n`);
    note('index.md', 'Platform infrastructure and reliability notes', 'cccc0001');
    note('kubernetes/index.md', 'Kubernetes clusters, workloads and ingress', 'cccc0002');
    note('kubernetes/ingress.md', 'Ingress and network policies at scale', 'cccc0006');
    note('kubernetes/operators/index.md', 'Operators, controllers and custom resources', 'cccc0003');
    note('kubernetes/operators/lifecycle.md', 'Operator lifecycle, upgrades and rollbacks', 'cccc0004');
    note('kubernetes/operators/second.md', 'Reconciliation loops and eventual consistency', 'cccc0005');
    note('kubernetes/operators/patterns/index.md', 'Patterns for controller design', 'cccc0008');
    note('kubernetes/operators/patterns/retries.md', 'Retry, backoff and timeout strategies', 'cccc0009');
    note('observability.md', 'Observability, logging and tracing', 'cccc0007');
    site = await serveSite(content);
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    site?.stop();
    cleanupTmpDirs();
  });

  test('hover: every menu lists the sidebar level it stands for, marks the crumb and the current page, and one chain is open at a time', async () => {
    const { page, errors } = await openTab(browser, { width: 1600, height: 900 });
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    // A crumb's key is `<crumb>.<path of the level's parent>`: the top level for Home and the first ancestor.
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.crumbs [data-crumb-key]')].map((li) => [li.dataset.crumbKey, li.getAttribute('aria-haspopup'), li.getAttribute('aria-expanded')])),
      [['0', 'true', 'false'], ['1', 'true', 'false'], ['2.1', 'true', 'false'], ['3.1.0', 'true', 'false'], ['4.1.0.2', 'true', 'false']],
    );
    assert.equal(await built(page), 0, 'no menu is in the page before one is used');

    // Tech notes → Toolchain → Terminal & shell.
    await hover(page, crumb(2), ['1']);
    await hover(page, row('1', 3), ['1', '1.2']);
    await hover(page, row('1.2', 2), ['1', '1.2', '1.2.1']);
    let panels = await openPanels(page);
    assertListsLevel(panels[0], await sidebarLevel(page, ''), 'Tech notes');
    assertListsLevel(panels[1], await sidebarLevel(page, '2'), 'Toolchain');
    assertListsLevel(panels[2], await sidebarLevel(page, '2.1'), 'Terminal & shell');
    assert.deepEqual(panels.map((p) => p.side), ['right', 'right', 'right']);
    assert.deepEqual(panels[0].marks, ['crumb:Tech notes'], 'the crumb that opened the menu is marked in it');
    assert.deepEqual(panels.slice(1).map((p) => p.marks), [[], []], 'a nested menu marks nothing');
    // Each menu sits beside the one that opened it, never on top.
    assert.ok(panels[1].box[0] >= panels[0].box[0] + panels[0].box[2] - 1 && panels[2].box[0] >= panels[1].box[0] + panels[1].box[2] - 1, JSON.stringify(panels.map((p) => p.box)));
    // …and its first row at the height of the row that opened it, not a padding deeper.
    const rowY = await page.evaluate(() => ['.crumb-panel[data-crumb-panel="1"] > .crumb-item:nth-child(3) > .crumb-item-link', '.crumb-panel[data-crumb-panel="1.2"] > .crumb-item:nth-child(2) > .crumb-item-link'].map((s) => Math.round(document.querySelector(s)!.getBoundingClientRect().top)));
    const firstRowY = await page.evaluate(() => ['.crumb-panel[data-crumb-panel="1.2"]', '.crumb-panel[data-crumb-panel="1.2.1"]'].map((s) => Math.round(document.querySelector(`${s} > .crumb-item > .crumb-item-link`)!.getBoundingClientRect().top)));
    assert.deepEqual(firstRowY, rowY, 'a nested menu lines its first row up with the row that opened it');
    assert.deepEqual(await expanded(page), ['1', '1.2', '1.2.1'], 'exactly the triggers of the open chain report aria-expanded');
    assert.equal(await built(page), 3, 'only the menus that were used are built');

    // Over a leaf row of the middle menu: the chain retreats to it.
    await hover(page, row('1.2', 1), ['1', '1.2']);
    // Over another crumb: the chain is replaced, and the current page's own menu marks it.
    await hover(page, crumb(5), ['4.1.0.2']);
    panels = await openPanels(page);
    assertListsLevel(panels[0], await sidebarLevel(page, '1.0.2'), 'the current page');
    assert.deepEqual(panels[0].marks, ['current:Level 4']);
    assert.equal(await page.evaluate((s) => document.querySelector(s)!.getAttribute('aria-current'), row('4.1.0.2', 1)), 'page');
    // A directory crumb without a page marks nothing: it has no link to be known by.
    await hover(page, crumb(4), ['3.1.0']);
    assert.deepEqual((await openPanels(page))[0].marks, []);
    assert.deepEqual(await expanded(page), ['3.1.0']);

    // Away from the row and the menus: everything closes.
    await page.mouse.move(900, 600);
    await untilOpen(page, []);
    assert.deepEqual(await expanded(page), []);
    assert.equal(await page.evaluate(() => (document.querySelector('.crumb-layer') as HTMLElement).hidden), true, 'the layer is hidden again');

    assert.deepEqual(errors, []);
    assert.deepEqual(await violations(page), []);
  });

  test('rapid moves paint only the pointed row, even before the next submenu opens', async () => {
    const { page, errors } = await openTab(browser, { width: 1600, height: 900 }, { motion: 'no-preference' });
    await page.goto(site.base + LEVEL4);
    await hover(page, crumb(2), ['1']);
    await hover(page, row('1', 3), ['1', '1.2']);
    // Sample on entry, while the previous submenu is still inside its close delay.
    const sweep = async (selectors: string[]): Promise<void> => {
      for (const selector of selectors) {
        const target = page.locator(selector);
        await target.evaluate((link) => {
          link.addEventListener('pointerover', () => {
            const rows = document.querySelectorAll('.crumb-panel.open .crumb-item-link');
            const painted = [...rows].filter((row) => getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)');
            link.setAttribute('data-painted', painted.map((row) => row.textContent).join(' | '));
          }, { once: true });
        });
        await target.hover();
        assert.equal(await target.getAttribute('data-painted'), await target.textContent());
      }
    };
    await sweep([row('1.2', 1), row('1', 2), row('1', 1), row('1', 3)]);
    await page.goto(site.base + OPERATOR);
    await hover(page, crumb(5), ['4.4.0.1']);
    await sweep([row('4.4.0.1', 2), row('4.4.0.1', 1), row('4.4.0.1', 3)]);
    assert.deepEqual(errors, []);
    await page.close();
  });

  test('click: a directory row toggles its menu without navigating; a menu that holds the focus stays open', async () => {
    const { page, documents, errors } = await openTab(browser, { width: 1600, height: 900 });
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    await hover(page, crumb(2), ['1']);
    await page.click(row('1', 3));
    await untilOpen(page, ['1', '1.2']);
    await page.click(row('1', 3));
    await untilOpen(page, ['1']);
    assert.equal(new URL(page.url()).pathname, LEVEL4, 'a press on a directory row is a menu action, not a navigation');
    assert.equal(await swaps(page), 0);

    // The clicked row holds the focus: the pointer leaving is not a close, and
    // Escape parks the focus on the crumb, whose focus opens its own menu again.
    await page.mouse.move(900, 600);
    await settled(page);
    assert.equal(await openKeys(page), '1', 'a menu that holds the focus stays open');
    await page.keyboard.press('Escape');
    await untilOpen(page, ['1']);
    assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'Tech notes', 'Escape returns the focus to the crumb');
    assert.equal(await page.evaluate(() => document.activeElement!.className), 'crumb-label');
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await untilOpen(page, []);

    // The keyboard reaches the crumb "deep" (a directory without a page), and its focus opens the menu.
    await page.focus(crumb(4));
    await untilOpen(page, ['3.1.0']);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'Docker networking', 'Tab steps from the crumb into its menu');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'deep', 'and Shift+Tab steps back out');
    assert.deepEqual(await expanded(page), ['3.1.0'], 'nothing below the crumb\'s own menu stays open');
    // A row without a page is a plain span: Tab passes it by and leaves the menu.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await untilOpen(page, []);
    assert.equal(await page.evaluate(() => document.activeElement!.closest('.crumbs, .crumb-layer') === null), true, 'Tab after the last row leaves the menu, which closes');

    await page.focus(crumb(4));
    await untilOpen(page, ['3.1.0']);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Escape');
    await untilOpen(page, ['3.1.0']);
    assert.equal(await page.evaluate(() => document.activeElement!.textContent), 'deep', 'Escape returns the focus to the crumb');

    assert.deepEqual(documents, [LEVEL4]);
    assert.deepEqual(errors, []);
    assert.deepEqual(await violations(page), []);
  });

  test('keyboard: Tab walks a crumb into its menu, on through directory rows into nested ones, and back', async () => {
    // Without reduced motion: under it a menu shown by the keypress is not
    // focusable in the same instant.
    const { page, errors } = await openTab(browser, { width: 1600, height: 900 }, { motion: 'no-preference' });
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    const focused = (): Promise<string> => page.evaluate(() => document.activeElement!.textContent!.trim());
    const step = async (key: string, text: string, open: string[]): Promise<void> => {
      await page.keyboard.press(key);
      await untilOpen(page, open);
      assert.equal(await focused(), text, `${key} moves focus to ${text}`);
    };
    await page.focus(crumb(2));
    await untilOpen(page, ['1']);
    await step('Tab', 'Knowledge base', ['1']);
    await step('Tab', 'Tech notes', ['1']);
    assert.deepEqual(await expanded(page), ['1'], 'a directory row is closed until it is stepped into');
    await step('Tab', 'Docker', ['1', '1.1']);
    assert.deepEqual(await expanded(page), ['1', '1.1'], 'stepping onto a directory row opens its menu and lands on its first row');
    await step('Tab', 'Docker networking', ['1', '1.1', '1.1.0']);
    await step('Shift+Tab', 'Docker', ['1', '1.1']);
    await step('Shift+Tab', 'Tech notes', ['1']);
    // A directory row is a doorway backwards: Shift+Tab returns to its opener, the crumb.
    await page.keyboard.press('Shift+Tab');
    await untilOpen(page, ['1']);
    assert.deepEqual(
      await page.evaluate(() => [document.activeElement!.textContent!.trim(), document.activeElement!.className]),
      ['Tech notes', 'crumb-label'],
      'Shift+Tab from a directory row returns to the crumb that opened the menu',
    );
    assert.deepEqual((await openPanels(page))[0].marks, ['crumb:Tech notes'], 'the crumb is marked in its own menu');
    assert.deepEqual(await expanded(page), ['1'], "and the crumb's own menu, which its focus keeps open, is what stays");
    assert.deepEqual(errors, []);
    assert.deepEqual(await violations(page), []);
  });

  test('a link in a menu navigates by soft navigation, and the next page builds its menus the same way', async () => {
    const { page, documents, errors } = await openTab(browser, { width: 1600, height: 900 });
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    await hover(page, crumb(2), ['1']);
    await hover(page, row('1', 3), ['1', '1.2']);
    const target = await page.evaluate((s) => document.querySelector<HTMLAnchorElement>(s)!.getAttribute('href'), row('1.2', 1));
    await untilSwapped(page, () => page.click(row('1.2', 1)));
    assert.equal(new URL(page.url()).pathname, target, 'the link of a leaf row navigates');

    // toolchain/cheat-sheet.md: Home / Toolchain / Cheat sheet.
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.crumbs [data-crumb-key]')].map((li) => [li.dataset.crumbKey, li.getAttribute('aria-expanded')])),
      [['0', 'false'], ['1', 'false'], ['2.2', 'false']],
      'the next page ships its own crumb row, closed',
    );
    assert.equal(await built(page), 0, "the previous page's menus went with its header");
    assert.equal(await page.evaluate(() => document.querySelectorAll('.crumb-layer').length), 1, 'one layer, not one per page');
    await hover(page, crumb(2), ['1']);
    let panels = await openPanels(page);
    assertListsLevel(panels[0], await sidebarLevel(page, ''), 'the next page');
    assert.deepEqual(panels[0].marks, ['crumb:Toolchain']);
    await hover(page, crumb(3), ['2.2']);
    panels = await openPanels(page);
    assertListsLevel(panels[0], await sidebarLevel(page, '2'), 'the current page');
    assert.deepEqual(panels[0].marks, ['current:Cheat sheet'], 'the new current page is the one marked');

    assert.deepEqual(documents, [LEVEL4], 'the second page was not fetched as a document');
    assert.deepEqual(errors, []);
    assert.deepEqual(await violations(page), []);
  });

  test('a chain that does not fit to the right of its crumb opens to the left, arrows mirrored', async () => {
    /** The directory row of the first open menu: the one row there with a menu of its own. */
    const directoryRow = (page: Page): Promise<string> =>
      page.evaluate(() => {
        const ul = document.querySelector<HTMLUListElement>('.crumb-panel.open')!;
        const n = [...ul.children].findIndex((li) => li.classList.contains('has-sub')) + 1;
        return `.crumb-panel[data-crumb-panel="${ul.dataset.crumbPanel}"] > .crumb-item:nth-child(${n}) > .crumb-item-link`;
      });
    const walk = async (page: Page): Promise<OpenPanel[]> => {
      await page.goto(site.base + OPERATOR, { waitUntil: 'load' });
      await settled(page);
      await hover(page, crumb(5), ['4.4.0.1']);
      await hover(page, await directoryRow(page), ['4.4.0.1', '4.4.0.1.1']);
      return openPanels(page);
    };
    const wide = await openTab(browser, { width: 1600, height: 800 });
    assert.deepEqual((await walk(wide.page)).map((p) => p.side), ['right', 'right'], 'with room, the chain opens rightward');
    await wide.page.close();

    const narrow = await openTab(browser, { width: 1200, height: 800 });
    const panels = await walk(narrow.page);
    assert.deepEqual(panels.map((p) => p.side), ['left', 'left'], 'past the middle of the window the chain opens leftward');
    assertListsLevel(panels[1], await sidebarLevel(narrow.page, '4.0.1.1'), 'the flipped menu');
    const crumbBox = await narrow.page.evaluate((s) => document.querySelector(s)!.getBoundingClientRect().left, crumb(5));
    assert.ok(Math.abs(panels[0].box[0] - crumbBox) <= 1, `the first menu starts at its crumb (${panels[0].box}, crumb at ${crumbBox})`);
    assert.ok(panels[1].box[0] + panels[1].box[2] <= panels[0].box[0] + 1, 'the nested menu sits flush to the left of the one that opened it');
    assert.deepEqual(
      await narrow.page.evaluate((sel) => {
        const cs = getComputedStyle(document.querySelector<HTMLElement>(sel)!);
        return [cs.paddingLeft, cs.paddingRight];
      }, await directoryRow(narrow.page)),
      ['24px', '8px'],
      'the arrow of a leftward chain points left',
    );
    assert.deepEqual(narrow.errors, []);
    assert.deepEqual(await violations(narrow.page), []);
  });

  test('a phone (hover: none) never shows a menu, and Tab is not held by the crumb row', async () => {
    const tab = await openTab(browser, { width: 390, height: 844 }, { hasTouch: true });
    const { page } = tab;
    assert.equal(await page.evaluate(() => matchMedia('(hover: none)').matches), true, 'the tab emulates a touch-only device');
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    await page.hover(crumb(5));
    await page.focus(crumb(5));
    await page.keyboard.press('Enter');
    await settled(page);
    assert.deepEqual(await openPanels(page), [], 'pointing at or focusing a crumb opens nothing');
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.crumb-layer') as HTMLElement).display), 'none', 'and the layer stays out');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement!.closest('.crumbs, .crumb-layer') === null), true, 'Tab leaves the crumb row for the rest of the page');
    assert.deepEqual(tab.errors, []);
    assert.deepEqual(await violations(page), []);
  });

  test('without the sidebar tree the crumbs stay plain links and nothing is thrown', async () => {
    const { page, documents, errors } = await openTab(browser, { width: 1600, height: 900 });
    await page.goto(site.base + LEVEL4, { waitUntil: 'load' });
    await settled(page);
    await page.evaluate(() => document.querySelector('#sidebar .tree')!.remove());
    await page.hover(crumb(2));
    await page.focus(crumb(4));
    await page.keyboard.press('Enter');
    await settled(page);
    assert.deepEqual(await openPanels(page), [], 'no tree, no menu');
    await untilSwapped(page, () => page.click(crumb(2)));
    assert.equal(new URL(page.url()).pathname, '/posts/682daffa', 'the crumb link still navigates');
    assert.deepEqual(documents, [LEVEL4]);
    assert.deepEqual(errors, []);
  });
});
