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
  pageColorsOf,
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
  darkBg,
}: {
  lifted: Lifted[];
  dark: Record<string, string>;
  fontFamily: string;
  darkBg: string;
}): Promise<string[]> => {
  const mermaid = (globalThis as unknown as { mermaid: { initialize(cfg: unknown): void; render(id: string, src: string): Promise<{ svg: string }> } }).mermaid;
  const DECORATIVE = new Set(['style', 'defs', 'linearGradient', 'stop', 'radialGradient', 'pattern']);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MIN = 4.5;

  const parseColor = (s: string): [number, number, number, number] | null => {
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,\/]\s*([\d.]+))?\s*\)/.exec(s || '');
    if (!m) return null;
    return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
  };
  const luminance = ([r, g, b]: number[]): number => {
    const f = (v: number): number => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a: number[], b: number[]): number => {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  interface Painted {
    tag: string;
    paint: string;
    /** A text leaf's colour and box, when this element carries text. */
    text?: { el: Element; kind: 'svg' | 'html'; color: string; size: number; box: number[] };
  }
  // fill, stroke and filter of every drawn element; a reference into the
  // element's own tree is written as SELF so two trees can be compared.
  const describe = (svg: Element, own: string): Painted[] =>
    [...svg.querySelectorAll('*')]
      .filter((el) => !DECORATIVE.has(el.tagName))
      .map((el) => {
        const cs = getComputedStyle(el);
        const paint = el.tagName + ' ' + [cs.fill, cs.stroke, cs.filter].map((v) => v.split(own).join('SELF')).join(' | ');
        const leaf = [...el.childNodes].some((nd) => nd.nodeType === 3 && (nd.textContent ?? '').trim());
        if (!leaf) return { tag: el.tagName, paint };
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          paint,
          text: {
            el,
            kind: el.namespaceURI === SVG_NS ? 'svg' : 'html',
            // SVG text paints with fill; HTML text with color.
            color: el.namespaceURI === SVG_NS ? cs.fill : cs.color,
            size: parseFloat(cs.fontSize) || 16,
            box: [r.left, r.top, r.width, r.height],
          },
        };
      });
  // What the browser paints under each text leaf, measured the way the build
  // does: a raster of mermaid's own tree with glyphs hidden (markers included,
  // they paint from <defs>), the dark page behind it, and HTML label
  // backgrounds composited on top, outermost box first.
  const backgrounds = async (svg: Element, leaves: { el: Element; box: number[] }[]): Promise<number[][]> => {
    const r = svg.getBoundingClientRect();
    const w = Math.max(1, Math.ceil(r.width));
    const h = Math.max(1, Math.ceil(r.height));
    const clone = svg.cloneNode(true) as Element;
    for (const fo of clone.querySelectorAll('foreignObject')) fo.remove();
    const style = document.createElementNS(SVG_NS, 'style');
    style.textContent = 'text,text *{visibility:hidden !important}';
    clone.insertBefore(style, clone.firstChild);
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no 2d context');
    ctx.fillStyle = darkBg;
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(url);
    const over = ([tr, tg, tb, ta]: number[], [ur, ug, ub]: number[]): number[] => [tr * ta + ur * (1 - ta), tg * ta + ug * (1 - ta), tb * ta + ub * (1 - ta)];
    const out: number[][] = [];
    for (const leaf of leaves) {
      const counts = new Map<string, number>();
      for (const fx of [0.25, 0.5, 0.75]) {
        for (const fy of [0.25, 0.5, 0.75]) {
          const x = Math.min(w - 1, Math.max(0, Math.round(leaf.box[0] - r.left + fx * leaf.box[2])));
          const y = Math.min(h - 1, Math.max(0, Math.round(leaf.box[1] - r.top + fy * leaf.box[3])));
          const d = ctx.getImageData(x, y, 1, 1).data;
          let bg = [d[0], d[1], d[2]];
          // The leaf's HTML ancestors paint above the raster, outermost first.
          const boxes: Element[] = [];
          for (let e: Element | null = leaf.el; e && e !== svg; e = e.parentElement) boxes.push(e);
          for (const e of boxes.reverse()) {
            const p = parseColor(getComputedStyle(e).backgroundColor);
            if (p && p[3] > 0) bg = over(p, bg);
          }
          const key = bg.map(Math.round).join(',');
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
      let best = '';
      let bestN = 0;
      for (const [k, c] of counts) if (c > bestN) { best = k; bestN = c; }
      out.push([...best.split(',').map(Number), 1]);
    }
    return out;
  };
  // Mount mermaid's own render and return both its paint and the tree.
  const reference = async (source: string, theme: string, look: string, id: string): Promise<{ paint: Painted[]; svg: Element }> => {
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
    const svg = host.querySelector('svg') as Element;
    return { paint: describe(svg, id), svg };
  };

  const diffs: string[] = [];
  const darkRepairs = new Map<string, number>();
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
        const { paint: want, svg: refSvg } = await reference(it.source, mode === 'dark' ? dark[set.theme] : set.theme, set.look, `ref-${n++}`);
        const svg = hosts[i].querySelector('svg') as Element;
        const got = describe(svg, 'mmd-l-' + it.hash);
        if (want.length !== got.length) {
          diffs.push(`${set.theme} ${mode} ${it.key}: ${want.length} elements in mermaid's render, ${got.length} on the page`);
        }
        // Leaves whose colour the page changed from mermaid's own render.
        const repaired: { k: number; w: Painted; g: Painted }[] = [];
        for (const [k, w] of want.entries()) {
          const g = got[k];
          if (!g) continue;
          // The dark themes shadow sequence actors in opaque grey; the site
          // restyles that one shadow, on the dark page only.
          const shadow = (paint: string): string =>
            mode === 'dark' ? paint.replace(/drop-shadow\((?:rgba\(0, 0, 0, 0\.55\) 0px 1px 2px|rgb\(185, 185, 185\) 1px 2px 2px)\)/g, 'drop-shadow(SHADOW)') : paint;
          if (mode === 'dark' && w.text && g.text && w.text.color !== g.text.color) repaired.push({ k, w, g });
          else if (shadow(w.paint) !== shadow(g.paint)) diffs.push(`${set.theme} ${mode} ${it.key} #${k}: mermaid ${w.paint} — page ${g.paint}`);
        }
        if (repaired.length) {
          // Backgrounds come from mermaid's own tree: same markup, same boxes,
          // and the dark page on the canvas.
          const refText = describe(refSvg, 'ref');
          const bgs = await backgrounds(refSvg, repaired.map(({ k }) => refText[k].text!));
          for (const [j, { k, w, g }] of repaired.entries()) {
            const wantFg = parseColor(w.text!.color);
            const pageFg = parseColor(g.text!.color);
            if (!wantFg || !pageFg) continue;
            const bg = bgs[j];
            const threshold = g.text!.size >= 24 ? 3 : MIN;
            const pageReads = contrast(pageFg, bg);
            const mermaidReads = contrast(wantFg, bg);
            if (pageReads < threshold) {
              diffs.push(`${set.theme} ${mode} ${it.key} #${k}: page text ${g.text!.color} on ${bg.slice(0, 3).join(',')} reads ${pageReads.toFixed(2)}:1`);
            }
            // Only text mermaid itself drew below AA may be touched.
            if (mermaidReads >= threshold) {
              diffs.push(`${set.theme} ${mode} ${it.key} #${k}: page re-coloured ${g.text!.color} over mermaid's ${w.text!.color}, which already read ${mermaidReads.toFixed(2)}:1`);
            }
          }
          darkRepairs.set(set.theme, (darkRepairs.get(set.theme) ?? 0) + repaired.length);
        }
      }
    }
    style.remove();
    for (const host of hosts) host.remove();
  }
  // The `default` dark theme's note text sits below AA on its own note fill;
  // if the build stops repairing text, the checks above would pass vacuously.
  const repaired = darkRepairs.get('default') ?? 0;
  if (repaired === 0) diffs.push('default dark: nothing was repaired, though its note text reads below AA');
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
    const cacheDir = tmpDir('noteflow-mermaid-');
    const memoryCache = theme === themes[0] ? new Map() : undefined;
    const renderer = new PlaywrightMermaidRenderer({
      cacheDir,
      memoryCache,
      themeDir: THEME_DIR,
      mermaidPath: MERMAID,
      executablePath: exe,
      mermaid,
    });
    try {
      const hashFor = (b: (typeof blocks)[number]): string => diagramHash(b, version, renderer.fontStack, mermaid);
      const rendered = await renderer.render(blocks, hashFor);
      assert.equal(fs.readdirSync(cacheDir).length > 0, !memoryCache);
      if (memoryCache) assert.ok(memoryCache.size > 0);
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
      darkBg: pageColorsOf(THEME_DIR).darkBg,
    })) as string[];
    assert.deepEqual(diffs.slice(0, 12), [], `${diffs.length} painted elements differ from mermaid's own render`);
  } finally {
    await browser.close();
  }
});
