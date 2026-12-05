// Mermaid's own render is the reference. The build cannot ship the <style> and
// style="" mermaid emits (the CSP only hashes what is known at build time), so
// it lifts them into stylesheet rules — and what reaches the page has to paint
// the same, on the dark theme as much as on the light one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import type { MermaidConfig, MermaidTheme } from '../src/core/config.ts';
import {
  PlaywrightMermaidRenderer,
  diagramHash,
  findChromiumExecutable,
  figureHtml,
  mergeDiagramCss,
  mermaidVersion,
  renderTheme,
} from '../src/render/mermaid.ts';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const THEME_DIR = path.join(REPO, 'themes/default');
const MERMAID = path.join(REPO, 'node_modules/mermaid/dist/mermaid.min.js');
after(() => cleanupTmpDirs());

// One sample per way mermaid paints: inline (sequence participants and
// activations), through the <style> block (flowchart nodes and their shadows),
// and through an inline filter reference (state).
const SAMPLES: [string, string][] = [
  [
    'sequence',
    [
      'sequenceDiagram',
      '  participant P as P 主进程',
      '  participant R as 渲染进程',
      // A `×` is half as wide again in the theme font as in a serif: nothing
      // sized by another font's metrics fits it.
      '  participant W as dp×cp×tp×pp 才 ready；之前全局 GET 503',
      '  P->>W: load',
      '  activate W',
      '  W-->>W: retry',
      '  W-->>P: ready',
      '  deactivate W',
      '  Note over R: 攒满 dp×cp×tp×pp 才 ready；之前全局 GET 503',
    ].join('\n'),
  ],
  [
    'flowchart',
    [
      'flowchart LR',
      '  A[开始] --> B{判断}',
      '  B -- 是 --> C[结束]',
      '  B -. 否 .-> A',
      '  classDef done fill:#9f9,stroke:#393,stroke-width:2px',
      '  class C done',
    ].join('\n'),
  ],
  ['state', ['stateDiagram-v2', '  [*] --> 待处理', '  待处理 --> 完成: 提交', '  完成 --> [*]'].join('\n')],
  ['er', ['erDiagram', '  USER ||--o{ ORDER : places', '  ORDER {', '    int id', '  }'].join('\n')],
];

/** [box width, lines of its label] for every note and actor box of a sequence diagram. */
const labelledBoxes = (svg: string): [number, string[]][] =>
  [...svg.matchAll(/<rect([^>]*\bclass="(?:note|actor)\b[^>]*)><\/rect><text[^>]*>(.*?)<\/text>/g)].map((m) => [
    Number(/ width="([\d.]+)"/.exec(m[1])?.[1]),
    [...m[2].matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((t) => t[1]),
  ]);

interface PageLike {
  setContent(html: string, opts?: Record<string, unknown>): Promise<void>;
  addScriptTag(opts: { path: string }): Promise<unknown>;
  evaluate(fn: unknown, arg?: unknown): Promise<unknown>;
}
interface BrowserLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}

/** What the build produced for one theme, ready to mount in the reference page. */
interface Lifted {
  theme: MermaidTheme;
  look: string;
  css: string;
  items: { key: string; source: string; hash: string; html: string }[];
}

// Runs in the page: mounts each theme's diagrams with the stylesheet the build
// emits and compares what the browser paints, element for element, with what
// mermaid paints for the same source.
const compareWithMermaid = async ({
  lifted,
  dark,
  fontFamily,
}: {
  lifted: Lifted[];
  dark: Record<string, string>;
  fontFamily: string;
}): Promise<string[]> => {
  const mermaid = (globalThis as unknown as { mermaid: { initialize(cfg: unknown): void; render(id: string, src: string): Promise<{ svg: string }> } }).mermaid;
  const DECORATIVE = new Set(['style', 'defs', 'linearGradient', 'stop', 'radialGradient', 'pattern']);
  // fill, stroke and filter of every drawn element; a reference into the
  // element's own tree is written as SELF so two trees can be compared.
  const paintOf = (svg: Element, own: string): string[] =>
    [...svg.querySelectorAll('*')]
      .filter((el) => !DECORATIVE.has(el.tagName))
      .map((el) => {
        const cs = getComputedStyle(el);
        return el.tagName + ' ' + [cs.fill, cs.stroke, cs.filter].map((v) => v.split(own).join('SELF')).join(' | ');
      });
  const reference = async (source: string, theme: string, look: string, id: string): Promise<string[]> => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme,
      look,
      themeVariables: { fontFamily, fontSize: '16px' },
      flowchart: { htmlLabels: true, useMaxWidth: false },
      sequence: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
    });
    const host = document.createElement('div');
    host.innerHTML = (await mermaid.render(id, source)).svg;
    document.body.appendChild(host);
    const paint = paintOf(host.querySelector('svg') as Element, id);
    host.remove();
    return paint;
  };

  const diffs: string[] = [];
  let n = 0;
  for (const set of lifted) {
    const style = document.createElement('style');
    style.textContent = set.css;
    document.head.appendChild(style);
    const hosts = set.items.map((it) => {
      const host = document.createElement('div');
      host.innerHTML = it.html;
      document.body.appendChild(host);
      return host;
    });
    for (const mode of ['light', 'dark']) {
      document.documentElement.setAttribute('data-theme', mode);
      for (const [i, it] of set.items.entries()) {
        const want = await reference(it.source, mode === 'dark' ? dark[set.theme] : set.theme, set.look, `ref-${n++}`);
        const got = paintOf(hosts[i].querySelector('svg') as Element, 'mmd-l-' + it.hash);
        if (want.length !== got.length) {
          diffs.push(`${set.theme} ${mode} ${it.key}: ${want.length} elements in mermaid's render, ${got.length} on the page`);
        }
        for (const [k, w] of want.entries()) {
          // The dark themes shadow sequence actors in opaque grey; the site
          // restyles that one shadow, on the dark page only.
          const shadow = (paint: string): string =>
            mode === 'dark' ? paint.replace(/drop-shadow\((?:rgba\(0, 0, 0, 0\.55\) 0px 1px 2px|rgb\(185, 185, 185\) 1px 2px 2px)\)/g, 'drop-shadow(SHADOW)') : paint;
          if (got[k] && shadow(w) !== shadow(got[k])) diffs.push(`${set.theme} ${mode} ${it.key} #${k}: mermaid ${w} — page ${got[k]}`);
        }
      }
    }
    style.remove();
    for (const host of hosts) host.remove();
  }
  return diffs;
};

test("mermaid: the lifted diagrams paint like mermaid's own render and the text fits its boxes, in every theme", async (t) => {
  const exe = process.env.MERMAID_CHROMIUM || findChromiumExecutable();
  if (!exe) return t.skip('Chromium is not installed: npx playwright-core install chromium');
  assert.ok(fs.existsSync(MERMAID), `mermaid not found: ${MERMAID}`);

  const themes = ['redux-color', 'redux', 'neo', 'default'] as MermaidTheme[];
  const blocks = SAMPLES.map(([key, source]) => ({ key, source, caption: '' }));
  const version = mermaidVersion(MERMAID);
  const lifted: Lifted[] = [];
  for (const theme of themes) {
    const mermaid: MermaidConfig = { theme };
    const renderer = new PlaywrightMermaidRenderer({
      cacheDir: tmpDir('noteflow-mermaid-'),
      themeDir: THEME_DIR,
      mermaidPath: MERMAID,
      executablePath: exe,
      mermaid,
    });
    try {
      const hashFor = (b: (typeof blocks)[number]): string => diagramHash(b, version, renderer.fontStack, mermaid);
      const rendered = await renderer.render(blocks, hashFor);
      // Boxes are sized from text measured in the prerender page: it has to
      // measure in the font the text then ships in.
      if (theme === themes[0]) {
        const boxes = labelledBoxes(rendered.get('sequence')?.svg ?? '');
        assert.ok(boxes.length >= 5, `expected the notes and actors of the sequence sample, found ${boxes.length}`);
        for (const [box, lines] of boxes) {
          const widest = Math.max(...(await Promise.all(lines.map((line) => renderer.textWidth(line)))));
          assert.ok(box >= widest, `a ${box}px box for ${widest.toFixed(1)}px of text: ${lines.join(' / ')}`);
        }
      }
      const { css, typeOf } = mergeDiagramCss(rendered.values());
      lifted.push({
        theme,
        look: renderTheme(renderer.fontStack, theme).look,
        css,
        items: blocks.map((b) => {
          const svg = rendered.get(b.key)?.svg;
          assert.ok(svg, `${theme}/${b.key} did not render`);
          return { key: b.key, source: b.source, hash: hashFor(b), html: figureHtml({ key: b.key, caption: '', svg, source: b.source, type: typeOf.get(b.key) }) };
        }),
      });
    } finally {
      await renderer.close();
    }
  }

  const { chromium } = (await import('playwright-core')) as unknown as { chromium: { launch(opts: Record<string, unknown>): Promise<BrowserLike> } };
  const browser = await chromium.launch({ executablePath: exe });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
    await page.addScriptTag({ path: MERMAID });
    const diffs = (await page.evaluate(compareWithMermaid, {
      lifted,
      dark: Object.fromEntries(themes.map((theme) => [theme, renderTheme('', theme).dark.name])),
      fontFamily: 'sans-serif',
    })) as string[];
    assert.deepEqual(diffs.slice(0, 12), [], `${diffs.length} painted elements differ from mermaid's own render`);
  } finally {
    await browser.close();
  }
});
