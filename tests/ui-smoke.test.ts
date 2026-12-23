// Browser smoke tests for the features on every page (search, the table of
// contents, code-block chrome, the image viewer): one test per feature on its
// own tab, asserting what the reader sees, and that nothing errors on the
// console or trips the CSP.
import { test, suite, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { REPO, NO_CHROMIUM, launchBrowser, openTab, serveSite, settled, type ServedSite, untilSwapped, violations } from './browser.ts';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

suite('ui smoke', { skip: NO_CHROMIUM }, () => {
  // The smoke note: unique words for search, headings for the TOC rail, one
  // short and two folding code blocks, the last line-numbered (deep links).
  const SMOKE = '/posts/dddd0001';
  const IMAGES = '/posts/c53c7429';
  let base: string;
  let browser: Browser;
  let site: ServedSite;

  before(async () => {
    const content = tmpDir('ui-smoke-content-');
    fs.cpSync(path.join(REPO, 'tests/fixtures/content'), content, { recursive: true });
    const code = (lang: string, lines: number, prefix: string): string =>
      `\`\`\`${lang}\n${Array.from({ length: lines }, (_, i) => `${prefix}${i + 1} = ${i + 1};`).join('\n')}\n\`\`\``;
    writeFile(
      content,
      'smoke/index.md',
      [
        '---',
        'title: Smoke kitchen sink',
        'abbrlink: "dddd0001"',
        'tags: [smoke]',
        '---',
        '',
        'The xenolith corpus: every word here exists to be found.',
        '',
        '## Alpha section',
        '',
        'Prose under alpha, mentioning xenolith once more.',
        '',
        '```js',
        'const one = 1;',
        '```',
        '',
        '## Beta section',
        '',
        code('js', 40, 'const line'),
        '',
        '### Beta deeper',
        '',
        'A numbered block, also long enough to fold:',
        '',
        '```python {.numberLines}',
        Array.from({ length: 45 }, (_, i) => `value_${i + 1} = ${i + 1}`).join('\n'),
        '```',
        // A prerendered diagram (mermaid is skipped in the smoke build): the
        // viewer pads it, and the padding must scale with the zoom.
        '<div class="diagram-frame"><svg data-mmd="smoke" viewBox="0 0 400 200" width="400" height="200"><rect width="400" height="200" fill="#eef"/></svg></div>',
      ].join('\n'),
    );
    site = await serveSite(content);
    base = site.base;
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    site?.stop();
    cleanupTmpDirs();
  });

  /** A tab on the smoke note, loaded and settled. */
  async function smokeTab(viewport?: { width: number; height: number }): Promise<{ page: Page; documents: string[]; errors: string[] }> {
    const tab = await openTab(browser, viewport);
    await tab.page.goto(base + SMOKE, { waitUntil: 'load' });
    await settled(tab.page);
    return tab;
  }

  /** The code block whose text contains `needle`, with its fold state. */
  const blockWith = (page: Page, needle: string): Promise<{ folded: boolean; expanded: boolean; clamped: boolean }> =>
    page.evaluate((n) => {
      const el = [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes(n))!;
      const pre = el.querySelector('pre')!;
      return { folded: el.classList.contains('code-fold'), expanded: el.classList.contains('is-expanded'), clamped: pre.scrollHeight > pre.clientHeight + 1 };
    }, needle);

  test('search: the dialog lists grouped results, the keyboard walks them, Enter goes to the note', async () => {
    const { page, documents, errors } = await smokeTab();
    const fetched: string[] = [];
    page.on('request', (r) => {
      const u = new URL(r.url()).pathname;
      if (u.endsWith('search-index.json') || u.endsWith('search-body.json')) fetched.push(u.slice(u.lastIndexOf('/') + 1));
    });

    await page.locator('.search-trigger').click();
    await page.waitForSelector('dialog.search-dialog[open]');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'sr-input', 'opening the dialog focuses the input');
    await page.locator('.sr-tag').first().waitFor();
    assert.deepEqual(fetched, ['search-index.json'], 'opening loads only the core index, not the prose');

    await page.fill('#sr-input', 'xenolith');
    await page.waitForSelector('.sr-result-group');
    assert.deepEqual(fetched, ['search-index.json', 'search-body.json'], 'the first keystroke fetches the body file');
    const groups = await page.evaluate(() =>
      [...document.querySelectorAll('.sr-result-group')].map((g) => ({
        title: g.querySelector('.sr-group-title')!.textContent!,
        rows: [...g.querySelectorAll('a.sr-row')].map((a) => ({ href: a.getAttribute('href')!, label: a.getAttribute('aria-label')! })),
      })),
    );
    assert.equal(groups.length, 1, 'the one note mentioning the word is the one group offered');
    assert.equal(groups[0].title, 'Smoke kitchen sink');
    assert.ok(groups[0].rows.length >= 1);
    assert.ok(groups[0].rows.every((r) => r.href.startsWith(SMOKE)), 'every row leads into the note');
    assert.match(await page.evaluate(() => document.querySelector('a.sr-row .sr-row-snip')!.textContent!), /xenolith/, 'the row carries a snippet around the hit');

    // The keyboard walks the rows; the input says which one is active.
    const activeRow = (): Promise<string | null> => page.evaluate(() => document.querySelector('a.sr-row.is-active')?.id ?? null);
    assert.equal(await activeRow(), 'sr-opt-0', 'the first row is active as soon as results render');
    await page.keyboard.press('ArrowDown');
    assert.notEqual(await activeRow(), 'sr-opt-0', 'ArrowDown moves the active row');
    await page.keyboard.press('ArrowUp');
    assert.equal(await activeRow(), 'sr-opt-0', 'ArrowUp moves it back');
    assert.equal(
      await page.evaluate(() => document.getElementById('sr-input')!.getAttribute('aria-activedescendant')),
      await activeRow(),
      'the input names the active row',
    );

    // Enter follows the active row to its note; the dialog closes with it.
    // (A row leading back to the page on screen would be a same-document move
    //  with no swap, so follow a word that lives on another note.)
    await page.fill('#sr-input', 'bridge');
    await page.waitForFunction(() => document.querySelectorAll('.sr-result-group').length > 0);
    await untilSwapped(page, () => page.keyboard.press('Enter'));
    assert.equal(await page.evaluate(() => location.pathname), '/posts/b9d515ff', 'Enter navigated to the note the active row names');
    assert.equal(await page.evaluate(() => (document.querySelector('dialog.search-dialog') as HTMLDialogElement | null)?.open), false, 'the dialog is closed by the navigation');

    // Escape closes an open dialog and hands focus back to the trigger.
    await page.locator('.search-trigger').click();
    await page.waitForSelector('dialog.search-dialog[open]');
    await page.fill('#sr-input', 'alpha');
    await page.waitForSelector('.sr-result-group');
    await page.keyboard.press('Escape');
    await settled(page);
    assert.equal(await page.evaluate(() => (document.querySelector('dialog.search-dialog') as HTMLDialogElement | null)?.open), false);
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('search-trigger')), true, 'focus returns to the trigger');

    assert.deepEqual(documents, [SMOKE], 'the search itself and the navigation it made fetched no documents');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('search: typing while the index loads uses the latest query, even after reopening', async () => {
    const { page, errors } = await smokeTab();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/search-index.json', async (route) => {
      await gate;
      await route.continue();
    });
    await page.keyboard.press('/');
    await page.fill('#sr-input', 'obsolete');
    await page.keyboard.press('Escape');
    await page.locator('.search-trigger').click();
    await page.fill('#sr-input', '#k8s');
    release();
    await page.locator('.sr-group-title').first().waitFor({ timeout: 3000 });
    assert.deepEqual((await page.locator('.sr-group-title').allTextContents()).sort(), ['Docker', 'Docker networking']);
    assert.deepEqual(errors, []);
  });

  test('search: filtering tags alone never requests prose', async () => {
    const { page } = await smokeTab();
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    await page.locator('.search-trigger').click();
    await page.locator('.sr-tag').first().waitFor();
    await page.locator('#sr-input').pressSequentially('#k8s');
    assert.equal(await page.locator('.sr-group-title').count(), 2);
    await page.fill('#sr-input', 'tag:docker tag:k8s');
    assert.ok(await page.locator('.sr-group-title').count());
    assert.equal(requests.some((url) => url.endsWith('search-body.json')), false);
  });

  test('search: title scope skips prose, switches without retyping, and ignores already loaded bodies', async () => {
    const { page, errors } = await smokeTab({ width: 390, height: 720 });
    let bodies = 0;
    page.on('request', (r) => { if (r.url().endsWith('search-body.json')) bodies++; });
    await page.locator('.search-trigger').click();
    const titles = page.getByRole('button', { name: 'Titles & headings' });
    await titles.click();
    assert.equal(await titles.getAttribute('aria-pressed'), 'true');
    await page.fill('#sr-input', '#smoke alpha');
    await page.locator('.sr-row.is-active').waitFor();
    assert.equal(await page.locator('.sr-row.is-active').getAttribute('href'), `${SMOKE}#alpha-section`);
    await page.fill('#sr-input', 'xenolith');
    assert.equal(await page.locator('.sr-empty-title').textContent(), 'No matching notes');
    assert.equal(bodies, 0);
    await page.getByRole('button', { name: 'Full text' }).click();
    await page.locator('.sr-row-snip').first().waitFor();
    assert.equal(await page.locator('#sr-input').inputValue(), 'xenolith');
    assert.equal(bodies, 1);
    await titles.click();
    assert.equal(await page.locator('.sr-empty-title').textContent(), 'No matching notes');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('search: pending text is not a miss and arriving snippets preserve keyboard selection', async () => {
    const { page } = await smokeTab();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/search-body.json', async (route) => {
      await gate;
      await route.continue();
    });
    await page.locator('.search-trigger').click();
    await page.fill('#sr-input', 'xenolith');
    await page.getByText('Searching full text…').waitFor();
    assert.equal(await page.locator('#sr-results').getAttribute('aria-busy'), 'true');
    await page.fill('#sr-input', 'beta');
    await page.keyboard.press('ArrowDown');
    const selected = page.locator('.sr-row.is-active');
    const href = await selected.getAttribute('href');
    assert.equal(href, `${SMOKE}#beta-deeper`);
    release();
    await page.locator('#sr-results[aria-busy="false"] .sr-row-snip').first().waitFor();
    assert.equal(await selected.getAttribute('href'), href);
    assert.equal(await page.locator('.sr-row').first().getAttribute('href'), `${SMOKE}#beta-section`, 'unrelated lead prose must not displace the section');
  });

  test('search: retry recovers from index and prose failures and reloads mismatched layouts', async () => {
    const { page, errors } = await smokeTab();
    let indexes = 0;
    let bodies = 0;
    await page.route('**/search-index.json', (route) => ++indexes === 1 ? route.fulfill({ status: 503 }) : route.continue());
    await page.route('**/search-body.json', (route) => {
      if (++bodies === 1) return route.fulfill({ status: 503 });
      if (bodies === 2) return route.fulfill({ json: { v: 3, layout: 'different' } });
      return route.continue();
    });
    await page.locator('.search-trigger').click();
    await page.fill('#sr-input', 'xenolith');
    const retry = page.getByRole('button', { name: 'Retry' });
    await retry.click();
    await page.getByText('Full text unavailable').waitFor();
    await page.fill('#sr-input', 'kitchen');
    assert.equal(await page.locator('.sr-group-title').textContent(), 'Smoke kitchen sink');
    await retry.click();
    await retry.waitFor();
    assert.equal(indexes, 2, 'a transient error only retries the failed part');
    await retry.click();
    await page.locator('.sr-row-snip').first().waitFor();
    assert.equal(indexes, 3, 'a mismatched layout requires a fresh index');
    assert.equal(bodies, 3);
    assert.equal(await page.locator('#sr-input').inputValue(), 'kitchen');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors.filter((error) => !/^Failed to load resource: .*503/.test(error)), []);
  });

  test('search: #tag lists the tagged notes, tag:name keeps the words inside one tag, and a miss shows the empty state', async () => {
    const { page, errors } = await smokeTab();
    const titles = (): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('.sr-group-title')].map((a) => a.textContent!));

    await page.locator('.search-trigger').click();
    await page.waitForSelector('dialog.search-dialog[open]');

    await page.fill('#sr-input', '#k8s');
    await page.waitForFunction(() => document.querySelectorAll('.sr-result-group').length > 0);
    assert.deepEqual((await titles()).sort(), ['Docker', 'Docker networking'], '#k8s finds the notes tagged k8s (case-insensitive) and only those');

    await page.fill('#sr-input', 'tag:docker container');
    await page.waitForFunction(() => document.querySelectorAll('.sr-result-group').length > 0);
    assert.deepEqual(await titles(), ['Docker'], 'tag:docker keeps the words matching inside notes tagged docker');

    await page.fill('#sr-input', 'qqqqzzzz');
    await page.waitForSelector('.sr-empty-title');
    assert.equal(await page.evaluate(() => document.querySelector('.sr-empty-title')?.textContent), 'No matching notes');

    await page.keyboard.press('Escape');
    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('toc: an entry scrolls its heading under the header and lights it; the phone drawer closes on an entry tap', async () => {
    // The rail lists the sections; clicking one lands it.
    {
      const { page, errors } = await smokeTab({ width: 1280, height: 800 });
      assert.deepEqual(
        await page.evaluate(() => [...document.querySelectorAll('.toc a[href^="#"]')].map((a) => [decodeURIComponent(a.getAttribute('href')!), a.textContent!.trim()])),
        [
          ['#alpha-section', 'Alpha section'],
          ['#beta-section', 'Beta section'],
          ['#beta-deeper', 'Beta deeper'],
        ],
        "the rail lists the page's sections in order",
      );

      await page.evaluate(() => document.querySelector<HTMLAnchorElement>('.toc a[href="#beta-section"]')!.click());
      await settled(page);
      const landed = await page.evaluate(() => {
        const head = (document.querySelector('.site-header') as HTMLElement)!.offsetHeight;
        return { top: Math.round(document.getElementById('beta-section')!.getBoundingClientRect().top - head), scrollY: window.scrollY };
      });
      assert.ok(landed.scrollY > 0, 'the page scrolled');
      assert.ok(Math.abs(landed.top - 24) <= 2, `the heading lands in its place under the header (${landed.top}px; the anchor gap is 24)`);
      assert.equal(await page.evaluate(() => document.querySelector('.toc a.active')?.getAttribute('href')), '#beta-section', 'the entry for the heading on top is the lit one');
      assert.equal(await page.evaluate(() => document.querySelector('.toc a.active')?.getAttribute('aria-current')), 'location');
      assert.deepEqual(await violations(page), []);
      assert.deepEqual(errors, []);
    }

    // #toc-btn opens the rail as a drawer; an entry tap closes it.
    {
      const { page, errors } = await smokeTab({ width: 390, height: 844 });
      await page.locator('#toc-btn').click();
      await page.waitForFunction(() => document.documentElement.dataset.tocOpen === 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('toc-panel')), true, 'the drawer takes focus');

      await page.evaluate(() => document.querySelector<HTMLAnchorElement>('.toc a[href="#alpha-section"]')!.click());
      await settled(page);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.tocOpen === 'true'), false, 'an entry tap closes the drawer');
      assert.ok((await page.evaluate(() => window.scrollY)) > 0, 'and follows the entry');

      // The jump-to-comments foot has no # href; it must close the drawer too.
      await page.evaluate(() => {
        const foot = document.createElement('a');
        foot.setAttribute('data-scroll-comments', '');
        document.querySelector('.toc-panel')!.append(foot);
      });
      await page.locator('#toc-btn').click();
      await page.waitForFunction(() => document.documentElement.dataset.tocOpen === 'true');
      await page.evaluate(() => document.querySelector('[data-scroll-comments]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      assert.equal(await page.evaluate(() => document.documentElement.dataset.tocOpen === 'true'), false, 'the comments jump closes the drawer');
      assert.deepEqual(await violations(page), []);
      assert.deepEqual(errors, []);
    }
  });

  test('code blocks: copy writes the block, a long block folds, and a deep link unfolds its line', async () => {
    const { page, errors } = await smokeTab();

    // The short block needs no fold; the long ones ship folded and clamped.
    assert.deepEqual(await blockWith(page, 'const one'), { folded: false, expanded: false, clamped: false });
    assert.deepEqual(await blockWith(page, 'line40 ='), { folded: true, expanded: false, clamped: true });
    assert.deepEqual(await blockWith(page, 'value_45'), { folded: true, expanded: false, clamped: true });

    // Copy: headless Chromium has no clipboard permission — stub the write.
    await page.evaluate(() => {
      (window as unknown as { __copies: string[] }).__copies = [];
      navigator.clipboard.writeText = (t: string) => {
        (window as unknown as { __copies: string[] }).__copies.push(t);
        return Promise.resolve();
      };
    });
    await page.evaluate(() => [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('const one'))!.querySelector<HTMLButtonElement>('.code-copy')!.click());
    await page.waitForFunction(() => (window as unknown as { __copies: string[] }).__copies.length === 1);
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as { __copies: string[] }).__copies),
      [await page.evaluate(() => [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('const one'))!.querySelector<HTMLElement>('pre code, pre')!.innerText.replace(/\n$/, ''))],
      "the copy button writes the block's text",
    );
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('const one'))!.querySelector<HTMLButtonElement>('.code-copy')!.dataset.copied), 'true', 'the button shows its success state');
    assert.equal(
      await page.evaluate(() => [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('const one'))!.querySelector('.code-copy-label')!.textContent),
      'Copied',
    );

    // The fold button expands the clamped block whole.
    await page.evaluate(() => [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('line40 ='))!.querySelector<HTMLButtonElement>('.code-fold-btn')!.click());
    await settled(page);
    assert.deepEqual(await blockWith(page, 'line40 ='), { folded: true, expanded: true, clamped: false }, 'unfolding removes the clamp');

    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);

    // A deep link into a folded line arrives expanded, on the line.
    const deep = await openTab(browser);
    await deep.page.goto(`${base}${SMOKE}#cb3-45`, { waitUntil: 'load' });
    await settled(deep.page);
    assert.equal(
      await deep.page.evaluate(() => {
        const el = [...document.querySelectorAll('.post-body div.sourceCode')].find((b) => b.textContent!.includes('value_45'))!;
        return el.classList.contains('is-expanded') && document.getElementById('cb3-45')!.getBoundingClientRect().height > 0;
      }),
      true,
      'the folded block behind the linked line is expanded and the line is visible',
    );
    assert.deepEqual(deep.errors, []);
    assert.deepEqual(await violations(deep.page), []);
  });

  test('image viewer: a body image opens it, Escape and the close button close it and give focus back', async () => {
    const { page, errors } = await openTab(browser, { width: 1280, height: 800 });
    await page.goto(base + IMAGES, { waitUntil: 'load' });
    await settled(page);
    const bodyImage = '.post-body img:not([data-inline])';
    const viewerOpen = (): Promise<boolean> => page.evaluate(() => {
      const mv = document.querySelector('.mv') as HTMLElement | null;
      return !!mv && !mv.hidden && document.body.classList.contains('mv-open');
    });

    assert.equal(
      await page.evaluate(() => {
        const icon = document.querySelector('.post-body img[data-inline]');
        return !!icon && (icon.hasAttribute('data-zoomable') || icon.getAttribute('role') === 'button');
      }),
      false,
      'the inline icon stays inline: no viewer affordance on it',
    );

    // The viewer is lazy: pointing at the image is the intent that loads it.
    await page.hover(bodyImage);
    await page.waitForSelector('.mv', { state: 'attached' });
    await page.evaluate((s) => document.querySelector<HTMLImageElement>(s)!.click(), bodyImage);
    await page.waitForFunction(() => !(document.querySelector('.mv') as HTMLElement)!.hidden);
    assert.ok(await viewerOpen(), 'clicking the image opens the viewer');
    assert.equal(
      await page.evaluate((s) => (document.querySelector('.mv img.mv-canvas') as HTMLImageElement)?.currentSrc === document.querySelector<HTMLImageElement>(s)!.currentSrc, bodyImage),
      true,
      'the viewer shows that image',
    );
    await page.waitForFunction(() => document.activeElement?.className === 'mv-btn mv-close');
    assert.ok(true, 'the close button takes focus');

    await page.keyboard.press('Escape');
    await settled(page);
    assert.equal(await viewerOpen(), false, 'Escape closes it');
    assert.equal(await page.evaluate((s) => document.activeElement === document.querySelector(s), bodyImage), true, 'focus returns to the image');

    // A finished close swallows the next click for a moment.
    await page.waitForTimeout(450);
    await page.evaluate((s) => document.querySelector<HTMLImageElement>(s)!.click(), bodyImage);
    await page.waitForFunction(() => !(document.querySelector('.mv') as HTMLElement)!.hidden);
    await page.locator('.mv-close').click();
    await settled(page);
    assert.equal(await viewerOpen(), false, 'the close button closes it');
    assert.equal(await page.evaluate((s) => document.activeElement === document.querySelector(s), bodyImage), true, 'and focus returns too');

    // Desktop keeps the rail as a column beside the stage.
    await page.waitForTimeout(450);
    await page.evaluate((s) => document.querySelector<HTMLImageElement>(s)!.click(), bodyImage);
    await page.waitForFunction(() => !(document.querySelector('.mv') as HTMLElement).hidden);
    assert.equal(
      await page.evaluate(() => {
        const stage = document.querySelector('.mv-stage')!.getBoundingClientRect();
        const rail = document.querySelector('.mv-rail')!.getBoundingClientRect();
        return document.querySelectorAll('.mv-tab').length === 2 && rail.left >= stage.right - 1;
      }),
      true,
      'the rail is a column on the right with one thumb per image',
    );

    // One click shows the other image; clicking it again leaves for it.
    await page.evaluate(() => document.querySelectorAll<HTMLElement>('.mv-tab')[1].click());
    await settled(page);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.mv-tab')[1].getAttribute('aria-selected')), 'true', 'one click selects the image');
    await page.evaluate(() => document.querySelectorAll<HTMLElement>('.mv-tab')[1].click());
    await settled(page);
    assert.equal(await viewerOpen(), false, 'a second click leaves the viewer');

    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('image viewer: the phone rail is a bottom strip, a thumbnail click shows it, a second click leaves for the image', async () => {
    const { page, errors } = await openTab(browser, { width: 390, height: 844 });
    await page.goto(base + IMAGES, { waitUntil: 'load' });
    await settled(page);
    const first = '.post-body img:not([data-inline])';
    const viewerOpen = (): Promise<boolean> => page.evaluate(() => !(document.querySelector('.mv') as HTMLElement).hidden);

    await page.hover(first);
    await page.evaluate((s) => document.querySelector<HTMLImageElement>(s)!.click(), first);
    await page.waitForFunction(() => !(document.querySelector('.mv') as HTMLElement).hidden);

    // The rail sits below the stage on phones, with one thumb per image.
    const layout = await page.evaluate(() => {
      const stage = document.querySelector('.mv-stage')!.getBoundingClientRect();
      const rail = document.querySelector('.mv-rail')!.getBoundingClientRect();
      return { below: rail.top >= stage.bottom - 1, tabs: document.querySelectorAll('.mv-tab').length };
    });
    assert.equal(layout.below, true, 'the rail is a bottom strip');
    assert.equal(layout.tabs, 2, 'one thumb per body image');

    // First click on the other image shows it; a second click leaves for it.
    await page.evaluate(() => (document.querySelectorAll<HTMLElement>('.mv-tab')[1]).click());
    await settled(page);
    assert.equal(await page.evaluate(() => document.querySelectorAll('.mv-tab')[1].getAttribute('aria-selected')), 'true', 'one click selects the image');
    assert.equal(await viewerOpen(), true, 'and the viewer stays open');

    await page.evaluate(() => (document.querySelectorAll<HTMLElement>('.mv-tab')[1]).click());
    await settled(page);
    assert.equal(await viewerOpen(), false, 'a second click leaves the viewer');
    assert.equal(
      await page.evaluate(() => document.activeElement === document.querySelectorAll('.post-body img:not([data-inline])')[1]),
      true,
      'and focus lands on that image',
    );

    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });

  test('image viewer: a diagram\'s padding scales with the zoom, so committing a zoom does not jerk it', async () => {
    const { page, errors } = await smokeTab({ width: 1280, height: 800 });
    assert.equal(await page.evaluate(() => !!document.querySelector('.post-body .diagram-frame')), true, 'the fixture has a diagram');
    await page.evaluate(() => (document.querySelector('.diagram-frame') as HTMLElement).click());
    await page.waitForFunction(() => {
      const mv = document.querySelector('.mv') as HTMLElement | null;
      return !!mv && !mv.hidden;
    });
    await settled(page);

    // The diagram's card carries a pad that scales with its layout; the canvas
    // sits `pad` in from the card's corner, whose edge is a shadow (no
    // layout). Zooming (wheel over the stage) holds all of it during the
    // gesture, then the transform swaps into layout on commit — the card's
    // size and the canvas' inset must not move.
    const stage = await page.evaluate(() => (document.querySelector('.mv-stage') as HTMLElement).getBoundingClientRect().toJSON());
    const read = (): Promise<{ cardW: number; inset: number; insetT: number }> =>
      page.evaluate(() => {
        const r = (document.querySelector('.mv-card') as HTMLElement).getBoundingClientRect();
        const c = (document.querySelector('.mv-canvas') as HTMLElement).getBoundingClientRect();
        return { cardW: r.width, inset: c.left - r.left, insetT: c.top - r.top };
      });
    const before = await read();
    await page.evaluate(() => {
      (window as unknown as { __wheels: number }).__wheels = 0;
      document.querySelector('.mv-stage')!.addEventListener('wheel', () => {
        (window as unknown as { __wheels: number }).__wheels++;
      });
    });
    await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
    // Two notches: a bigger scale makes a stray layout px (a 1px border, a
    // constant pad) show up as (scale − 1)px.
    await page.mouse.wheel(0, -300);
    await page.mouse.wheel(0, -300);
    // Input dispatch resolves before the page handles the wheel; read the
    // gesture state only once both notches have landed, before the commit.
    await page.waitForFunction(() => (window as unknown as { __wheels: number }).__wheels === 2);
    const afterWheel = await read();
    // The commit swaps the scale transform into layout on its idle timer; wait
    // until the browser has applied that layout, not just written the styles.
    await page.waitForFunction(() => {
      const card = document.querySelector('.mv-card') as HTMLElement;
      const canvas = document.querySelector('.mv-canvas') as HTMLElement;
      return !card.style.transform.includes('scale(') && Math.abs(parseFloat(getComputedStyle(canvas).left) - parseFloat(canvas.style.left)) < 0.01;
    });
    const afterCommit = await read();

    assert.ok(afterWheel.cardW > before.cardW + 20, 'the wheel zoomed the card up');
    assert.ok(
      Math.abs(afterCommit.cardW - afterWheel.cardW) < 0.5,
      `the card keeps its size across the commit (${afterWheel.cardW.toFixed(1)} → ${afterCommit.cardW.toFixed(1)})`,
    );
    assert.ok(
      Math.abs(afterCommit.inset - afterWheel.inset) < 0.5 && Math.abs(afterCommit.insetT - afterWheel.insetT) < 0.5,
      `the diagram keeps its place in the card (${afterWheel.inset.toFixed(2)} → ${afterCommit.inset.toFixed(2)})`,
    );

    assert.deepEqual(await violations(page), []);
    assert.deepEqual(errors, []);
  });
});
