// Mermaid is rendered in headless Chromium at build time because the site's
// CSP (`style-src` = self + build-time hashes) blocks the <style> and style=""
// mermaid injects at run time — its CSS is not known when the hashes are made.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { BuildError, isInside, log } from '../core/util.ts';
import { CACHE_DIRS } from '../core/caches.ts';
import { ICON_CHECK_D, ICON_COPY_D } from './code-blocks.ts';
import type { MermaidConfig, MermaidTheme } from '../core/config.ts';
import type { Page } from '../core/types.ts';
import { strings, type UiStrings } from '../site/strings.ts';

// Label metrics come from the theme's sans family, else the system stack.
const SYSTEM_FONT_STACK = '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';

/** The dark twin each selectable light theme renders with. */
const DARK_TWIN: Record<MermaidTheme, string> = {
  default: 'dark',
  redux: 'redux-dark',
  'redux-color': 'redux-dark-color',
  neo: 'neo-dark',
};

/** The theme a config with no `mermaid.theme` gets. */
export const DEFAULT_THEME: MermaidTheme = 'redux-color';

export function renderTheme(fontFamily: string, theme: MermaidTheme = DEFAULT_THEME, vars: Record<string, string> = {}) {
  const shared = { ...vars, fontFamily, fontSize: '16px' };
  return {
    // The redux presets are drawn for the neo look; classic would stretch
    // their thicker borders and 12px radii back into the old shape language.
    look: theme.startsWith('redux') ? 'neo' : 'classic',
    light: { name: theme, vars: { ...shared } },
    dark: { name: DARK_TWIN[theme], vars: { ...shared } },
  };
}

/** Bump when the pre-render post-processing changes so cached SVGs are rebuilt. */
const STYLE_REVISION = 'r10';

/** Fallbacks for the theme tokens the dark render is measured against
 *  (`themes/default/css/tokens.css`: the light `--fg` and the dark `--bg`/`--fg`). */
const PAGE_COLORS = { lightFg: '#1d1d1f', darkBg: '#0a0a0b', darkFg: '#f5f5f7' };

/** The theme's `--bg`/`--fg` for the two page modes: text the dark render paints
 *  nowhere near a shape is read against `--bg`, and a colour the prerender page
 *  gives it by inheritance is the dark page's `--fg`. */
export function pageColorsOf(themeDir: string): typeof PAGE_COLORS {
  let css = '';
  try {
    css = fs.readFileSync(path.join(themeDir, 'css', 'tokens.css'), 'utf8');
  } catch {
    return { ...PAGE_COLORS };
  }
  const block = (test: RegExp): string => {
    for (const m of css.matchAll(/([^{}]*)\{([^}]*)\}/g)) {
      if (test.test(m[1])) return m[2];
    }
    return '';
  };
  const token = (decls: string, name: string): string | null => {
    const m = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+);`).exec(decls);
    return m ? m[1].trim() : null;
  };
  const light = block(/(?:^|,)\s*:root\s*(?:,|$)/);
  const dark = block(/\[data-theme="dark"\]/);
  return {
    lightFg: token(light, '--fg') ?? PAGE_COLORS.lightFg,
    darkBg: token(dark, '--bg') ?? PAGE_COLORS.darkBg,
    darkFg: token(dark, '--fg') ?? PAGE_COLORS.darkFg,
  };
}

export interface MermaidBlock {
  key: string;
  source: string;
  caption: string;
}

interface ExtractedSource {
  markdown: string;
  blocks: MermaidBlock[];
}

function placeholderHtml(key: string): string {
  return `<div class="mermaid-host" data-mermaid-key="${escapeAttr(key)}"></div>`;
}

const FENCE = /^(\s*)(`{3,}|~{3,})[ \t]*(.*)$/;
const DIV_OPEN = /^\s*:::\s*(\{[^}]*\}|\S+.*)?$/;

interface Attrs {
  id?: string;
  caption?: string;
  key?: string;
}

function parseInfo(info: string): { lang: string; attrs: Attrs } {
  let rest = info.trim();
  const brace = /\{([^}]*)\}\s*$/.exec(rest);
  // `:::{.mermaid caption="…"}` keeps everything in the braces; ```` ```mermaid {…}`
  // spreads it over both sides, so the brace text is appended when present.
  let attrText = '';
  if (brace) {
    attrText = brace[1].trim();
    rest = rest.slice(0, brace.index).trim();
  }
  rest = [rest, attrText].filter(Boolean).join(' ');
  // Quoted values keep their spaces: `caption="The request handshake"` is one token.
  const tokens: string[] = [];
  for (const m of rest.matchAll(/([^\s="']+)=("[^"]*"|'[^']*')|\S+/g)) {
    tokens.push(m[0]);
  }
  const attrs: Attrs = {};
  let lang = '';
  for (const t of tokens) {
    if (t.startsWith('#')) attrs.id = t.slice(1);
    else if (t.startsWith('.')) {
      if (!lang) lang = t.slice(1).toLowerCase();
      continue;
    }
    else {
      const eq = /^([a-z-]+)=(.*)$/.exec(t);
      if (eq) {
        const key = eq[1].toLowerCase();
        const val = unquote(eq[2]);
        if (key === 'caption' || key === 'title') attrs.caption = val;
        else if (key === 'id' || key === 'key') attrs.id = val;
      } else if (!lang) lang = t.toLowerCase();
    }
  }
  return { lang, attrs };
}

function unquote(s: string): string {
  const m = /^(['"])([\s\S]*)\1$/.exec(s.trim());
  return m ? m[2] : s.trim();
}

export function extractMermaid(markdown: string, keyPrefix: string): ExtractedSource {
  const lines = markdown.split('\n');
  const out: string[] = [];
  const blocks: MermaidBlock[] = [];
  let n = 0;

  const push = (source: string, attrs: Attrs): void => {
    const key = attrs.id ? `${keyPrefix}-${attrs.id}` : `${keyPrefix}-${++n}`;
    blocks.push({ key, source: source.replace(/\s+$/, ''), caption: attrs.caption ?? '' });
    out.push('', placeholderHtml(key), '');
  };

  let outerFence = 0;
  let fenceChar = '`';
  const divScopes: boolean[] = [];
  const inDemo = (): boolean => divScopes.some(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[2];
      const info = fence[3] || '';
      const ch = marker[0];

      if (outerFence) {
        if (/^\s*$/.test(info) && marker.length >= outerFence && marker.split('').every((c) => c === ch) && ch === fenceChar) {
          outerFence = 0;
        }
        out.push(line);
        continue;
      }

      const { lang, attrs } = parseInfo(info);
      let j = i + 1;
      while (j < lines.length) {
        const m = FENCE.exec(lines[j]);
        if (m && m[2][0] === ch && m[2].length >= marker.length && /^\s*$/.test(m[3] || '')) break;
        j++;
      }
      if (j < lines.length && lang === 'mermaid' && !inDemo()) {
        push(lines.slice(i + 1, j).join('\n'), attrs);
        i = j;
        continue;
      }
      if (!/^\s*$/.test(info)) {
        outerFence = marker.length;
        fenceChar = ch;
      }
      out.push(line);
      continue;
    }

    const div = DIV_OPEN.exec(line);
    if (div) {
      const rawInfo = div[1] ?? '';
      if (!rawInfo.trim()) {
        divScopes.pop();
        out.push(line);
        continue;
      }
      const info = parseInfo(rawInfo);
      if (info.lang === 'mermaid' && !inDemo() && !outerFence) {
        let j = i + 1;
        while (j < lines.length && !/^\s*:::\s*$/.test(lines[j])) j++;
        if (j < lines.length) {
          push(lines.slice(i + 1, j).join('\n'), info.attrs);
          i = j;
          continue;
        }
      }
      divScopes.push(/(^|[\s.])demo(\s|$)/.test(rawInfo));
      out.push(line);
      continue;
    }

    out.push(line);
  }
  return { markdown: out.join('\n'), blocks };
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** `css` holds a diagram's own rules for the light page (some of them valid
 *  on both), `cssDark` the dark-only ones; `typeCss`/`typeCssDark` are the
 *  <style> blocks mermaid emitted per theme, as written (mergeDiagramCss
 *  scopes them). */
export interface RenderedDiagram {
  key: string;
  svg: string;
  css: string;
  cssDark: string;
  typeCss: string;
  typeCssDark: string;
}

type Rendered = Omit<RenderedDiagram, 'key'>;
export type DiagramCache = Map<string, Rendered>;
type InPageResult = Rendered & { error?: string };

function copyButton(t: UiStrings = strings('en')): string {
  return (
    `<button class="code-copy" type="button" title="${escapeAttr(t.copySource)}">` +
    `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON_COPY_D}"/></svg>` +
    `<svg viewBox="0 0 24 24" aria-hidden="true" class="icon-done"><path d="${ICON_CHECK_D}"/></svg>` +
    `<span class="code-copy-label">${escapeHtml(t.copy)}</span></button>`
  );
}

/** Same classes as a fenced code block, so article.ts's copy handler picks it
 *  up without knowing diagrams exist. */
function sourcePanel(key: string, source: string, note = '', t: UiStrings = strings('en')): string {
  return (
    `<div class="sourceCode diagram-source" id="diagram-src-${escapeAttr(key)}">` +
    (note ? `<p class="diagram-error-note">${escapeHtml(note)}</p>` : '') +
    '<div class="code-wrap"><div class="code-head"><span class="code-lang">mermaid</span>' +
    `${copyButton(t)}</div><pre><code>${escapeHtml(source.trim())}</code></pre></div>` +
    '</div>'
  );
}

function viewTabs(key: string, t: UiStrings = strings('en')): string {
  const tab = (view: 'diagram' | 'source', label: string): string =>
    `<button class="diagram-tab" type="button" data-view="${view}" ` +
    `aria-controls="diagram-src-${escapeAttr(key)}" aria-pressed="${view === 'diagram'}">${escapeHtml(label)}</button>`;
  return `<div class="diagram-tools" role="group" aria-label="${escapeAttr(t.diagramView)}">${tab('diagram', t.diagram)}${tab('source', t.source)}</div>`;
}

export function figureHtml(
  { key, caption, svg, source, type = '', t = strings('en') }: { key: string; caption: string; svg: string; source: string; type?: string; t?: UiStrings },
): string {
  const cap = caption.trim();
  const tagged = type ? svg.replace('<svg ', `<svg data-mmdt="${escapeAttr(type)}" `) : svg;
  return (
    `<figure class="diagram" id="diagram-${escapeAttr(key)}" data-view="diagram">\n` +
    viewTabs(key, t) + '\n' +
    `<div class="diagram-frame" data-mermaid-key="${escapeAttr(key)}">${tagged}</div>\n` +
    sourcePanel(key, source, '', t) + '\n' +
    (cap ? `<figcaption class="diagram-caption">${escapeHtml(cap)}</figcaption>\n` : '') +
    '</figure>'
  );
}

// The scope the lifted <style> block is written against, shared by every
// diagram of a type; renderInPage rewrites mermaid's `#<svg id>` to it.
const TYPE_SCOPE = 'svg[data-mmd]';

export function mergeDiagramCss(rendered: Iterable<RenderedDiagram>): { css: string; typeOf: Map<string, string> } {
  const groups = new Map<string, { light: string; dark: string }>();
  const typeOf = new Map<string, string>();
  const perDiagram: string[] = [];
  for (const d of rendered) {
    if (!d.svg) continue;
    const type = crypto.createHash('sha1').update(d.typeCss).update('\0').update(d.typeCssDark).digest('hex').slice(0, 10);
    typeOf.set(d.key, type);
    if (!groups.has(type)) groups.set(type, { light: d.typeCss, dark: d.typeCssDark });
    if (d.css.trim()) perDiagram.push(d.css.trim());
    if (d.cssDark.trim()) perDiagram.push(d.cssDark.trim());
  }

  // Both themes write the same selectors, so each is gated to its own page:
  // on a dark one the light rules would otherwise reach it and outspecify the
  // dark ones.
  const scoped = (css: string, gate: string, type: string): string =>
    css.split(TYPE_SCOPE).join(`${gate}svg[data-mmdt="${type}"]`).trim();
  const blocks = [
    ...[...groups].flatMap(([type, g]) => [
      scoped(g.light, ':root:not([data-theme="dark"]) ', type),
      // The dark themes draw their drop shadows in opaque grey; shadow dark.
      scoped(g.dark, '[data-theme="dark"] ', type).replace(
        /drop-shadow\(\s*1px 2px 2px rgba\(\s*185,\s*185,\s*185,\s*1\s*\)\s*\)/g,
        'drop-shadow(0 1px 2px rgba(0,0,0,0.55))',
      ),
    ]),
    ...perDiagram,
  ];
  return { css: blocks.filter(Boolean).join('\n'), typeOf };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function diagramHash(block: MermaidBlock, version: string, fontStack = SYSTEM_FONT_STACK, mermaid: MermaidConfig = {}): string {
  const h = crypto.createHash('sha256');
  h.update(version);
  h.update('\0');
  h.update(block.source);
  h.update('\0');
  h.update(JSON.stringify(renderTheme(fontStack, mermaid.theme ?? DEFAULT_THEME, mermaid.themeVariables)));
  h.update('\0');
  h.update(fontStack);
  h.update('\0');
  h.update(STYLE_REVISION);
  return h.digest('hex').slice(0, 20);
}

interface RenderJob {
  hash: string;
  source: string;
}

interface PageLike {
  setContent(html: string, opts?: Record<string, unknown>): Promise<void>;
  addScriptTag(opts: { path: string }): Promise<unknown>;
  evaluate(fn: unknown, arg?: unknown): Promise<unknown>;
  close(): Promise<void>;
}
interface BrowserLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}

/** The theme's sans family and its `fonts/<dir>/faces.css` directory, if any.
 *  Math faces are skipped: they label formulas, not diagrams. */
function themeFontFace(fontsDir: string): { family: string; dir: string } | null {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(fontsDir).filter((d) => fs.existsSync(path.join(fontsDir, d, 'faces.css'))).sort();
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const m = /font-family:\s*['"]([^'"]+)['"]/.exec(fs.readFileSync(path.join(fontsDir, dir, 'faces.css'), 'utf8'));
    if (m && !/math/i.test(m[1])) return { family: m[1], dir };
  }
  return null;
}

export function mermaidVersion(mermaidPath: string): string {
  try {
    const pkg = path.join(path.dirname(mermaidPath), '..', 'package.json');
    return String(JSON.parse(fs.readFileSync(pkg, 'utf8')).version || '');
  } catch {
    return '';
  }
}

export function findChromiumExecutable(): string | null {
  const rels = [
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-win/chrome.exe',
  ];
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(process.env.HOME || '', '.cache/ms-playwright'),
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'),
  ].filter(Boolean) as string[];
  for (const root of roots) {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(root).filter((d) => d.startsWith('chromium-')).sort().reverse();
    } catch {
      continue;
    }
    for (const d of dirs) {
      for (const rel of rels) {
        const p = path.join(root, d, rel);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

export class PlaywrightMermaidRenderer {
  private browser: BrowserLike | null = null;
  private page: PageLike | null = null;
  private launchError: string | null = null;
  private fontServer: http.Server | null = null;
  private readonly cacheDir: string;
  private readonly memoryCache?: DiagramCache;
  private readonly fontsDir: string;
  private readonly mermaidPath: string;
  private readonly executablePath: string | null;
  private readonly face: { family: string; dir: string } | null;
  private readonly themes: ReturnType<typeof renderTheme>;
  private readonly pageColors: typeof PAGE_COLORS;
  readonly fontStack: string;

  constructor({ cacheDir, memoryCache, themeDir, mermaidPath, executablePath = null, mermaid = {} }: {
    cacheDir: string;
    memoryCache?: DiagramCache;
    themeDir: string;
    mermaidPath: string;
    executablePath?: string | null;
    mermaid?: MermaidConfig;
  }) {
    this.cacheDir = cacheDir;
    this.memoryCache = memoryCache;
    this.fontsDir = path.resolve(themeDir, 'fonts');
    this.mermaidPath = mermaidPath;
    this.executablePath = executablePath ?? process.env.MERMAID_CHROMIUM ?? null;
    this.face = themeFontFace(this.fontsDir);
    this.fontStack = this.face ? `"${this.face.family}", ${SYSTEM_FONT_STACK}` : SYSTEM_FONT_STACK;
    this.themes = renderTheme(this.fontStack, mermaid.theme ?? DEFAULT_THEME, mermaid.themeVariables ?? {});
    this.pageColors = pageColorsOf(themeDir);
  }

  private cacheFile(hash: string): string {
    return path.join(this.cacheDir, hash + '.json');
  }

  private readCache(hash: string): Rendered | null {
    const cached = this.memoryCache?.get(hash);
    if (cached) return cached;
    try {
      const e = JSON.parse(fs.readFileSync(this.cacheFile(hash), 'utf8')) as Rendered;
      const ok =
        typeof e?.svg === 'string' &&
        typeof e?.css === 'string' &&
        typeof e?.cssDark === 'string' &&
        typeof e?.typeCss === 'string' &&
        typeof e?.typeCssDark === 'string';
      return ok ? e : null;
    } catch {
      return null;
    }
  }

  private writeCache(hash: string, entry: Rendered): void {
    if (this.memoryCache) {
      this.memoryCache.set(hash, entry);
      return;
    }
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const dest = this.cacheFile(hash);
    fs.writeFileSync(dest + '.tmp', JSON.stringify(entry));
    fs.renameSync(dest + '.tmp', dest);
  }

  private async launch(): Promise<void> {
    if (this.launchError) throw new BuildError(this.launchError);
    try {
      const mod = (await import('playwright-core')) as unknown as {
        chromium: { launch(opts: Record<string, unknown>): Promise<BrowserLike> };
      };
      const opts: Record<string, unknown> = { headless: true, args: ['--font-render-hinting=none'] };
      const exe = this.executablePath || findChromiumExecutable();
      if (exe) opts.executablePath = exe;
      this.browser = await mod.chromium.launch(opts);
      this.page = await this.browser.newPage();
    } catch (err) {
      this.launchError =
        `Mermaid prerendering needs Chromium, but launching it failed: ${(err as Error).message}\n` +
        '  Install: npx playwright-core install chromium\n' +
        '  Or set MERMAID_CHROMIUM=/path/to/chrome';
      throw new BuildError(this.launchError);
    }
    try {
      // Headless Chromium blocks file:// font loads, so the theme fonts ride a
      // throwaway local HTTP origin; with fallback metrics baked foreignObjects
      // are too narrow and CJK labels clip. The page also has to default to
      // that font: mermaid measures some labels (sequence notes among them)
      // in the page's default font while drawing them in the theme's, and the
      // browser's default serif leaves their boxes too narrow.
      let css = `body{font-family:${this.fontStack}}`;
      if (this.face) {
        const origin = await this.startFontServer();
        css += fs
          .readFileSync(path.join(this.fontsDir, this.face.dir, 'faces.css'), 'utf8')
          .replace(/url\(\s*(['"]?)\.\//g, (_m, q: string) => `url(${q}${origin}/`)
          .replace(/<\/style/gi, '<\\/style');
      }
      await this.page.setContent(
        `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body></body></html>`,
        { waitUntil: 'load' },
      );
      await this.page.addScriptTag({ path: this.mermaidPath });
    } catch (err) {
      this.fontServer?.close();
      this.fontServer = null;
      this.launchError = `Mermaid prerender page failed to start: ${(err as Error).message}`;
      throw new BuildError(this.launchError);
    }
  }

  // faces.css references ./<family>/<file>, so this serves fonts/.
  private async startFontServer(): Promise<string> {
    const dir = this.fontsDir;
    const server = http.createServer((req, res) => {
      const send = (status: number, type: string, body: string | Buffer): void => {
        // The prerender page is about:blank, a null origin.
        res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*' });
        res.end(body);
      };
      try {
        const name = path.normalize(decodeURIComponent((req.url || '').split('?')[0])).replace(/^([/\\])+/, '');
        const full = path.join(dir, name);
        if (!isInside(dir, full) || !fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
          send(404, 'text/plain', 'not found');
          return;
        }
        const type = full.endsWith('.css') ? 'text/css' : 'font/woff2';
        send(200, type, fs.readFileSync(full));
      } catch {
        send(400, 'text/plain', 'bad request');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    this.fontServer = server;
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return `http://127.0.0.1:${port}`;
  }

  /** Width of `text` set in the theme font, as the prerender page lays it out:
   *  what every box drawn around it on the page has to allow for. */
  async textWidth(text: string): Promise<number> {
    if (!this.page) await this.launch();
    return (await this.page!.evaluate(
      async ([str, font]: [string, string]): Promise<number> => {
        await document.fonts.load(`16px ${font}`, str);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        el.setAttribute('style', `font-family:${font};font-size:16px`);
        el.textContent = str;
        svg.appendChild(el);
        document.body.appendChild(svg);
        const width = el.getComputedTextLength();
        svg.remove();
        return width;
      },
      [text, this.fontStack] as [string, string],
    )) as number;
  }

  async render(blocks: MermaidBlock[], hashFor: (block: MermaidBlock) => string): Promise<Map<string, RenderedDiagram>> {
    const out = new Map<string, RenderedDiagram>();
    const hashOf = new Map<string, string>();
    const todo = new Map<string, MermaidBlock>();
    for (const b of blocks) {
      const hash = hashFor(b);
      hashOf.set(b.key, hash);
      const cached = this.readCache(hash);
      if (cached) out.set(b.key, { key: b.key, ...cached });
      else todo.set(hash, b);
    }
    if (!todo.size) return out;
    if (!this.page) await this.launch();

    const queue = [...todo];
    const results = (await this.page!.evaluate(renderInPage, {
      jobs: queue.map(([hash, { source }]) => ({ hash, source })),
      themes: this.themes,
      fontFamily: this.fontStack,
      pageColors: this.pageColors,
    })) as InPageResult[];

    for (const [i, [hash, b]] of queue.entries()) {
      const r = results[i];
      if (!r || r.error) {
        throw new BuildError(
          `Mermaid rendering failed (${b.key}): ${r?.error ?? 'no output'}\n` +
            '  Source:\n' +
            b.source
              .split('\n')
              .slice(0, 14)
              .map((l) => '    ' + l)
              .join('\n'),
        );
      }
      const entry: Rendered = {
        svg: r.svg,
        css: r.css,
        cssDark: r.cssDark,
        typeCss: r.typeCss,
        typeCssDark: r.typeCssDark,
      };
      this.writeCache(hash, entry);
      for (const [key, h] of hashOf) {
        if (h === hash) out.set(key, { key, ...entry });
      }
    }
    return out;
  }

  async close(): Promise<void> {
    const page = this.page;
    this.page = null;
    if (page) await page.close().catch(() => {});
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => {});
    this.fontServer?.close();
    this.fontServer = null;
  }
}

// Serialized via toString() and run in the browser page: no module scope.
// Each diagram renders in both themes and ships once, as the light tree plus
// stylesheet rules: <style> lifted whole per type (mergeDiagramCss), style=""
// turned into a per-diagram class, and text measured against the dark page
// (measureDarkText) so mermaid's own colour cannot vanish into the panel.
async function renderInPage({
  jobs,
  themes,
  fontFamily,
  pageColors,
}: {
  jobs: RenderJob[];
  themes: {
    look: 'classic' | 'handDrawn' | 'neo';
    light: { name: string; vars: Record<string, string> };
    dark: { name: string; vars: Record<string, string> };
  };
  fontFamily: string;
  pageColors: { lightFg: string; darkBg: string; darkFg: string };
}): Promise<InPageResult[]> {
  const mermaid = (globalThis as unknown as {
    mermaid: {
      initialize(cfg: unknown): void;
      render(id: string, src: string): Promise<{ svg: string }>;
    };
  }).mermaid;

  const PAINT = ['fill', 'stroke', 'stop-color', 'flood-color', 'color'];
  const DECORATIVE = new Set(['defs', 'linearGradient', 'stop', 'radialGradient', 'pattern']);
  const TYPE_SCOPE = 'svg[data-mmd]';
  const LIGHT = ':root:not([data-theme="dark"]) ';
  const DARK = '[data-theme="dark"] ';
  const URL_REF = /url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g;
  // WCAG AA: 4.5:1 for body text, 3:1 once it is large.
  const MIN_CONTRAST = 4.5;

  const warm = document.createElement('div');
  warm.textContent = jobs.map((j) => j.source).join('\n');
  warm.setAttribute(
    'style',
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font-family:' + fontFamily,
  );
  document.body.appendChild(warm);
  // unicode-range subsets load on demand; have the faces covering these
  // glyphs ready before mermaid's first getBBox.
  await document.fonts.load(`16px ${fontFamily}`, warm.textContent || '');

  const render = async (theme: { name: string; vars: Record<string, string> }, id: string, source: string): Promise<SVGSVGElement> => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: theme.name,
      look: themes.look,
      themeVariables: theme.vars,
      flowchart: { htmlLabels: true, useMaxWidth: false },
      sequence: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
    });
    const host = document.createElement('div');
    host.innerHTML = (await mermaid.render(id, source)).svg;
    const svg = host.querySelector('svg');
    if (!svg) throw new Error('mermaid produced no <svg>');
    return svg as unknown as SVGSVGElement;
  };

  // The <style> block is rewritten from `#<svg id>` to the shared type scope,
  // so its `url(#<svg id>…)` references now name nothing; list them for restating.
  const liftStyles = (svg: SVGSVGElement): { css: string; refs: [string, string, string][] } => {
    let css = '';
    for (const s of svg.querySelectorAll('style')) {
      css += (s.textContent || '') + '\n';
      s.remove();
    }
    const id = svg.id;
    const refs: [string, string, string][] = [];
    for (const m of css.matchAll(/([-\w]+)\s*:\s*url\(\s*(['"]?)#([^'")\s]+)\2\s*\)/g)) {
      if (!id || !m[3].startsWith(id)) continue;
      const open = css.lastIndexOf('{', m.index);
      const selector = css.slice(css.lastIndexOf('}', open) + 1, open).replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
      refs.push([selector.split('#' + id).join(TYPE_SCOPE), m[1], m[3].slice(id.length)]);
    }
    if (id) css = css.split('#' + id).join(TYPE_SCOPE);
    return { css, refs };
  };

  // The declarations of a style="", which the element loses on the way out.

  const declsOf = (el: Element): string[] => {
    const decls = (el.getAttribute('style') || '')
      .split(';')
      .map((d) => d.trim())
      .filter((d) => d.indexOf(':') > 0 && !/NaN/.test(d));
    el.removeAttribute('style');
    return decls;
  };

  // One class per distinct key; true when the class is new.
  const classifier = (prefix: string) => {
    const seen = new Map<string, string>();
    return (key: string): [string, boolean] => {
      const cls = seen.get(key);
      if (cls) return [cls, false];
      const name = prefix + seen.size;
      seen.set(key, name);
      return [name, true];
    };
  };

  const important = (decls: string[]): string =>
    decls.map((d) => (/!important\s*$/i.test(d) ? d : d + ' !important')).join(';');

  // A dark theme draws its text on its own idea of a page. The prerender page
  // has no site CSS, so the dark render is measured against the dark page's
  // actual background — a label mermaid paints `#ccc` on the site's light band
  // is fine there, and invisible on the real page.
  const parseColor = (s: string): [number, number, number, number] | null => {
    const src = (s || '').trim();
    // The theme's tokens are hex (`--fg: #1d1d1f`); computed styles are rgb().
    const hex = /^#([0-9a-f]{3,8})$/i.exec(src);
    if (hex) {
      const h = hex[1].length <= 4 ? [...hex[1]].map((ch) => ch + ch).join('') : hex[1];
      if (h.length !== 6 && h.length !== 8) return null;
      const n = (i: number): number => parseInt(h.slice(i, i + 2), 16);
      return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
    }
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,\/]\s*([\d.]+))?\s*\)/.exec(src);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : +m[4];
    return [+m[1], +m[2], +m[3], a];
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
  // `top` with alpha over `under`; both opaque triples out.
  const over = (top: number[], under: number[]): number[] => {
    const a = top[3];
    return [0, 1, 2].map((i) => Math.round(top[i] * a + under[i] * (1 - a)));
  };
  // The first of the site's own text colours that reads on `bg`, else whichever
  // of black/white does — one of them always reaches 4.5:1.
  const readable = (bg: number[]): string => {
    const dark = parseColor(pageColors.lightFg) ?? [0, 0, 0, 1];
    const light = parseColor(pageColors.darkFg) ?? [255, 255, 255, 1];
    const candidates = luminance(bg) < 0.18
      ? [light, [255, 255, 255, 1], dark, [0, 0, 0, 1]]
      : [dark, [0, 0, 0, 1], light, [255, 255, 255, 1]];
    for (const c of candidates) if (contrast(c, bg) >= MIN_CONTRAST) return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    return contrast(candidates[0], bg) >= contrast(candidates[1], bg) ? '#ffffff' : '#000000';
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const hasText = (el: Element): boolean => [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent || '').trim() !== '');

  // The dark page's background, as the browser will actually paint what is
  // under each text box. Markers and filters paint from <defs> at a use site,
  // so a raster is the only faithful reading; foreignObject is stripped from
  // the raster (it taints the canvas) and its HTML layers are composited in.
  const rasterDark = (svg: SVGSVGElement): Promise<{ data: Uint8ClampedArray; w: number; h: number } | null> => {
    const r = svg.getBoundingClientRect();
    const w = Math.max(1, Math.ceil(r.width));
    const h = Math.max(1, Math.ceil(r.height));
    const clone = svg.cloneNode(true) as SVGSVGElement;
    for (const fo of clone.querySelectorAll('foreignObject')) fo.remove();
    const style = document.createElementNS(SVG_NS, 'style');
    style.textContent = 'text,text *{visibility:hidden !important}';
    clone.insertBefore(style, clone.firstChild);
    clone.removeAttribute('style');
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return resolve(null);
          ctx.fillStyle = pageColors.darkBg;
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve({ data: ctx.getImageData(0, 0, w, h).data, w, h });
        } catch {
          resolve(null);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  };

  /** The declaration that makes each failing dark-render text leaf readable,
   *  keyed by the (dark) element. Only leaves below AA are returned; what
   *  mermaid got right stays its own colour. */
  const measureDarkText = async (svg: SVGSVGElement): Promise<Map<Element, { prop: string; value: string }>> => {
    const stage = document.createElement('div');
    stage.setAttribute(
      'style',
      `position:fixed;left:0;top:0;z-index:2147483647;background:${pageColors.darkBg};color:${pageColors.darkFg};font-family:${fontFamily};`,
    );
    document.body.appendChild(stage);
    stage.appendChild(svg);
    try {
      const raster = await rasterDark(svg);
      if (!raster) return new Map();
      const sr = svg.getBoundingClientRect();
      const pixel = (x: number, y: number): number[] => {
        const ix = Math.min(raster.w - 1, Math.max(0, Math.round(x)));
        const iy = Math.min(raster.h - 1, Math.max(0, Math.round(y)));
        const o = (iy * raster.w + ix) * 4;
        return [raster.data[o], raster.data[o + 1], raster.data[o + 2], raster.data[o + 3] / 255];
      };

      interface Leaf { el: Element; kind: 'svg' | 'html'; fg: number[]; threshold: number }
      const leaves: Leaf[] = [];
      const collect = (el: Element, kind: 'svg' | 'html'): void => {
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') return;
        const fg = parseColor(kind === 'svg' ? cs.fill : cs.color);
        if (!fg || fg[3] < 0.5) return;
        const fs = parseFloat(cs.fontSize) || 16;
        leaves.push({ el, kind, fg, threshold: fs >= 24 || (fs >= 18.66 && Number(cs.fontWeight) >= 700) ? 3 : MIN_CONTRAST });
      };
      for (const text of svg.querySelectorAll('text')) {
        const spans = [...text.querySelectorAll('tspan')].filter(hasText);
        for (const el of spans.length ? spans : [text]) if (hasText(el)) collect(el, 'svg');
      }
      for (const fo of svg.querySelectorAll('foreignObject')) {
        for (const el of fo.querySelectorAll('*')) if (hasText(el)) collect(el, 'html');
      }

      const fixes = new Map<Element, { prop: string; value: string }>();
      for (const leaf of leaves) {
        const r = leaf.el.getBoundingClientRect();
        if (r.width < 0.5 || r.height < 0.5) continue;
        const counts = new Map<string, number>();
        for (const fx of [0.25, 0.5, 0.75]) {
          for (const fy of [0.25, 0.5, 0.75]) {
            let bg = pixel(r.left - sr.left + fx * r.width, r.top - sr.top + fy * r.height);
            // HTML backgrounds paint below their children: outermost first, so
            // a label's own box ends up on top.
            const boxes = [];
            for (let e: Element | null = leaf.el; e && e !== svg; e = e.parentElement) boxes.push(e);
            for (const e of boxes.reverse()) {
              const p = parseColor(getComputedStyle(e).backgroundColor);
              if (p && p[3] > 0) bg = over(p, bg);
            }
            const key = bg.slice(0, 3).join(',');
            counts.set(key, (counts.get(key) || 0) + 1);
          }
        }
        let best: number[] | null = null;
        let bestN = 0;
        for (const [k, n] of counts) {
          if (n > bestN) {
            best = [...k.split(',').map(Number), 1];
            bestN = n;
          }
        }
        if (!best) continue;
        const fg = leaf.fg[3] < 1 ? [...over(leaf.fg, best), 1] : leaf.fg;
        if (contrast(fg, best) >= leaf.threshold) continue;
        fixes.set(leaf.el, { prop: leaf.kind === 'svg' ? 'fill' : 'color', value: readable(best) });
      }
      return fixes;
    } finally {
      stage.remove();
    }
  };

  const results: InPageResult[] = [];
  for (const job of jobs) {
    try {
      const scope = `svg[data-mmd="${job.hash}"]`;
      const light = await render(themes.light, 'mmd-l-' + job.hash, job.source);
      const dark = await render(themes.dark, 'mmd-d-' + job.hash, job.source);
      const textFixes = await measureDarkText(dark);
      const lightLift = liftStyles(light);
      const darkLift = liftStyles(dark);

      // Only the light tree ships: a reference resolves against its defs or
      // not at all (`fill: url(#missing)` hides the element).
      const shipId = 'mmd-l-' + job.hash;
      const shipIds = new Set([...light.querySelectorAll('[id]')].map((el) => el.id));
      const toShip = (decl: string): string | null => {
        const back = decl.split('#mmd-d-' + job.hash).join('#' + shipId);
        return [...back.matchAll(URL_REF)].every((m) => shipIds.has(m[1])) ? back : null;
      };

      const lightAt = LIGHT + scope;
      const darkAt = DARK + scope;
      const both: string[] = [];
      // The shared block keeps its (inert) copy of these: restate them against
      // the defs of the tree that ships, each comma part on its own page.
      const restated = ({ refs }: typeof lightLift, gate: string): string[] =>
        refs.flatMap(([selector, prop, rest]) => {
          if (!shipIds.has(shipId + rest)) return [];
          const at = selector.split(TYPE_SCOPE).join(scope).split(',').map((s) => gate + s.trim());
          return [at.join(',') + `{${prop}:url(#${shipId}${rest})}`];
        });
      const lightRules = restated(lightLift, LIGHT);
      const darkRules = restated(darkLift, DARK);

      // The dark themes add paint servers (defs, gradients, stops) between
      // siblings; the rest is expected to line up one for one.
      const tree = (svg: SVGSVGElement): Element[] => [...svg.querySelectorAll('*')].filter((el) => !DECORATIVE.has(el.tagName));
      const lightEls = tree(light);
      const darkEls = tree(dark);
      const pairable = lightEls.length === darkEls.length && lightEls.every((el, i) => el.tagName === darkEls[i].tagName);
      const attrs = classifier('mp');
      const inline = classifier('ms');
      const textCls = classifier('mt');

      // A text colour is a paint of the dark render, but the element it lands
      // on ships from the light one; the two trees line up when pairable.
      if (pairable && textFixes.size) {
        const at = new Map(darkEls.map((el, i) => [el, i]));
        for (const [darkEl, fix] of textFixes) {
          const i = at.get(darkEl);
          const el = i === undefined ? undefined : lightEls[i];
          if (!el) continue;
          const [cls, fresh] = textCls(`${fix.prop}:${fix.value}`);
          if (fresh) darkRules.push(`${darkAt} .${cls}{${fix.prop}:${fix.value} !important}`);
          el.classList.add(cls);
        }
      }
      // Stock themes can diverge structurally: keep a light-only diagram
      // rather than abort the build over cosmetics.
      const pairs: [Element, Element | null][] = pairable
        ? lightEls.map((el, i) => [el, darkEls[i]])
        : [...light.querySelectorAll('[style]')].map((el) => [el, null]);
      for (const [el, twin] of pairs) {
        const darkPaint: string[] = [];
        for (const name of PAINT) {
          const value = twin?.getAttribute(name) ?? null;
          if (value !== null && value !== el.getAttribute(name)) darkPaint.push(`${name}:${value}`);
        }
        if (darkPaint.length) {
          const decls = darkPaint.join(';');
          const [cls, fresh] = attrs(decls);
          if (fresh) darkRules.push(`${darkAt} .${cls}{${decls}}`);
          el.classList.add(cls);
        }

        const mine = declsOf(el);
        const theirs = twin ? declsOf(twin).flatMap((d) => toShip(d) ?? []) : [];
        const a = mine.join(';');
        const b = theirs.join(';');
        if (!a && !b) continue;
        const [cls, fresh] = inline(a + '|' + b);
        if (fresh) {
          // An inline style outranks every stylesheet rule, and so must the
          // class standing in for it.
          if (twin && a === b) both.push(`${scope} .${cls}{${important(mine)}}`);
          else {
            if (a) lightRules.push(`${lightAt} .${cls}{${important(mine)}}`);
            if (b) darkRules.push(`${darkAt} .${cls}{${important(theirs)}}`);
            else if (!twin) both.push(`${scope} .${cls}{${a}}`);
          }
        }
        el.classList.add(cls);
      }
      light.removeAttribute('style');

      const vb = light.viewBox.baseVal;
      if (vb && vb.width && vb.height) {
        light.setAttribute('width', String(Math.ceil(vb.width)));
        light.setAttribute('height', String(Math.ceil(vb.height)));
        light.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      }
      light.setAttribute('data-mmd', job.hash);
      light.removeAttribute('id');

      results.push({
        svg: light.outerHTML,
        css: [...lightRules, ...both].join('\n'),
        cssDark: darkRules.join('\n'),
        typeCss: lightLift.css,
        typeCssDark: darkLift.css,
      });
    } catch (err) {
      results.push({ svg: '', css: '', cssDark: '', typeCss: '', typeCssDark: '', error: String((err as Error).message || err) });
    }
  }
  warm.remove();
  return results;
}

export function sourceFigure(key: string, caption: string, source: string, t: UiStrings = strings('en')): string {
  const cap = caption.trim();
  return (
    `<figure class="diagram diagram-unrendered" id="diagram-${escapeAttr(key)}">\n` +
    sourcePanel(key, source, t.diagramNotRendered, t) + '\n' +
    (cap ? `<figcaption class="diagram-caption">${escapeHtml(cap)}</figcaption>\n` : '') +
    '</figure>'
  );
}

// ------------------------------------------------------ build-time stage

export interface MermaidState {
  renderer: PlaywrightMermaidRenderer | null;
  rendered: Map<string, RenderedDiagram>;
  cssText: string;
  sourceByPage: Map<string, Map<string, MermaidBlock>>;
  captionOf: (key: string) => string;
  typeOf: Map<string, string>;
  t: UiStrings;
}

export async function prepareMermaid(opts: {
  pages: Page[];
  themeDir: string;
  mermaidBin: string;
  noMermaid: boolean;
  memoryCache?: DiagramCache;
  root: string;
  cacheDir: string;
  mermaid?: MermaidConfig;
  strict: boolean;
  /** The interface's text; defaults to English when a caller omits it. */
  strings?: UiStrings;
}): Promise<MermaidState> {
  const { pages, themeDir, mermaidBin, noMermaid, root, cacheDir, mermaid = {}, strings: t = strings('en') } = opts;
  const blocks: MermaidBlock[] = [];
  const sourceByPage = new Map<string, Map<string, MermaidBlock>>();
  const captionByKey = new Map<string, string>();
  for (const page of pages) {
    const { markdown, blocks: found } = extractMermaid(page.content, page.abbrlink);
    if (!found.length) continue;
    blocks.push(...found);
    for (const b of found) captionByKey.set(b.key, b.caption);
    sourceByPage.set(page.relPath, new Map(found.map((b) => [b.key, b])));
    page.content = markdown;
  }
  const captionOf = (key: string): string => captionByKey.get(key) ?? '';
  const empty = (): Map<string, RenderedDiagram> =>
    new Map(blocks.map((b) => [b.key, { key: b.key, svg: '', css: '', cssDark: '', typeCss: '', typeCssDark: '' }]));

  const renderer =
    noMermaid || !blocks.length
      ? null
      : new PlaywrightMermaidRenderer({ cacheDir: path.resolve(root, cacheDir, CACHE_DIRS.mermaid), memoryCache: opts.memoryCache, themeDir, mermaidPath: mermaidBin, mermaid });

  let rendered: Map<string, RenderedDiagram> = empty();
  if (renderer) {
    if (!fs.existsSync(mermaidBin)) throw new BuildError(`mermaid not found: ${mermaidBin}\n  Run npm install before building.`);
    log.info(`✓ mermaid: prerendering ${blocks.length} diagrams`);
    const started = Date.now();
    try {
      const version = mermaidVersion(mermaidBin);
      rendered = await renderer.render(blocks, (b) => diagramHash(b, version, renderer.fontStack, mermaid));
      log.info(`  mermaid rendering done in ${Date.now() - started}ms`);
    } catch (err) {
      const msg = (err as Error).message;
      // Fail closed: only the *known* browser-missing error may degrade to
      // source figures, and only without --strict-mermaid.
      const browserMissing = /needs Chromium, but launching it failed/.test(msg);
      await renderer.close();
      if (!browserMissing || opts.strict) throw err;
      rendered = empty();
      log.warn(`  mermaid prerendering unavailable; ${blocks.length} diagrams will show as source:\n  ${msg.split('\n')[0]}`);
    }
  } else if (blocks.length) {
    log.info(`  Skipped mermaid prerendering (--no-mermaid); ${blocks.length} diagrams shown as source`);
  }

  const merged = mergeDiagramCss(rendered.values());
  const hasDiagrams = [...rendered.values()].some((d) => d.svg);
  return {
    renderer,
    rendered,
    cssText: hasDiagrams ? merged.css + '\n' : '',
    sourceByPage,
    captionOf,
    typeOf: merged.typeOf,
    t,
  };
}

/** Replace the mermaid placeholders in a converted page with rendered figures. */
export function applyMermaid(body: string, page: Page, m: MermaidState): string {
  if (!m.sourceByPage.has(page.relPath)) return body;
  return body.replace(/<div class="mermaid-host"[^>]*data-mermaid-key="([^"]+)"[^>]*>\s*<\/div>/g, (whole, key: string) => {
    const diagram = m.rendered.get(key);
    if (!diagram) return whole;
    if (!diagram.svg) return sourceFigure(key, m.captionOf(key), m.sourceByPage.get(page.relPath)?.get(key)?.source ?? '', m.t);
    return figureHtml({
      key,
      caption: m.captionOf(key),
      svg: diagram.svg,
      source: m.sourceByPage.get(page.relPath)?.get(key)?.source ?? '',
      type: m.typeOf.get(key),
      t: m.t,
    });
  });
}
