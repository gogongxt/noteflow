// The theme's layout breakpoints exist in two places CSS cannot unify: media
// queries in the stylesheets (custom properties do not resolve inside them)
// and matchMedia calls in the scripts. This file pins both to the one list in
// themes/default/js/breakpoints.ts, so a width nobody named — or a named step
// drifted against the CSS — fails the suite instead of one window width.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as bp from '../themes/default/js/breakpoints.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const CSS_DIR = path.join(REPO, 'themes/default/css');
const JS_DIR = path.join(REPO, 'themes/default/js');

/** Every step, with the reason it exists — the one list this file agrees on
 *  with breakpoints.ts. */
const STEPS: ReadonlyArray<[name: string, px: number, why: string]> = [
  ['phone', 480, 'hero, cards and buttons shrink on small phones'],
  ['tablet', 768, 'below it the phone layout takes over: drawers, no top nav'],
  ['desktop', 1080, 'below it the sidebar and the TOC dock become drawers and the shell is one column'],
  ['crumbs', 1100, 'below it the header keeps only the current crumb; the full trail needs the wider row'],
  ['search', 1280, 'above it the search trigger widens and shows its kbd hint'],
  ['tocColumn', 1420, 'above it the TOC pins as a column (attribute-gated in JS, no CSS query uses it)'],
  ['measure', 1600, 'above it the text measure widens to 48rem'],
];

const stepPx = STEPS.map(([, px]) => px);
// The 0.02 gap keeps a max query from ever overlapping its min twin.
const maxOf = (px: number): string => `(max-width: ${px - 0.02}px)`;
const minOf = (px: number): string => `(min-width: ${px}px)`;

interface MediaQuery {
  file: string;
  prelude: string;
  kind: 'min' | 'max';
  raw: string;
}

function cssWidthQueries(): MediaQuery[] {
  const found: MediaQuery[] = [];
  for (const file of fs.readdirSync(CSS_DIR).filter((f) => f.endsWith('.css'))) {
    const src = fs.readFileSync(path.join(CSS_DIR, file), 'utf8');
    for (const prelude of src.matchAll(/@media[^{]*/g)) {
      for (const m of prelude[0].matchAll(/\((min|max)-width:\s*([\d.]+)px\)/g)) {
        found.push({ file, prelude: prelude[0].replace(/\s+/g, ' ').trim(), kind: m[1] as 'min' | 'max', raw: m[2] });
      }
    }
  }
  return found;
}

test('breakpoints.ts names exactly the steps above', () => {
  assert.deepEqual(
    Object.entries(bp.steps).map(([name, px]) => [name, px]),
    STEPS.map(([name, px]) => [name, px]),
    'steps in breakpoints.ts and the list here are the same names at the same widths',
  );
});

test('every width query the module exports derives from a named step', () => {
  const exported = Object.entries(bp).filter(([, v]) => typeof v === 'string' && /width/.test(v as string));
  assert.ok(exported.length > 0, 'the module exports at least one width query');
  for (const [name, q] of exported as [string, string][]) {
    const derivable = stepPx.some((px) => q === minOf(px) || q === maxOf(px));
    assert.ok(derivable, `${name} = ${q} is not the min or max form of a named step`);
  }
});

test('every width in a CSS media query is a named step, with max queries at step − 0.02px', () => {
  const queries = cssWidthQueries();
  // Where a step also has a min query, its max twin must sit 0.02 below. A
  // step with no min twin (480, whose phone rules are max-only) may use the
  // bare number: the gap exists only to keep twins apart.
  const withMinTwin = new Set(queries.filter((q) => q.kind === 'min').map((q) => Number(q.raw)));
  for (const q of queries) {
    const ok =
      q.kind === 'min'
        ? stepPx.some((px) => `${px}` === q.raw)
        : stepPx.some((px) => `${px - 0.02}` === q.raw || (`${px}` === q.raw && !withMinTwin.has(px)));
    assert.ok(ok, `${q.file}: ${q.prelude} uses ${q.kind}-width ${q.raw}px, which no named step produces`);
  }
});

test('every width query in a script comes from breakpoints.ts, never a local literal', () => {
  for (const file of fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.ts') && f !== 'breakpoints.ts')) {
    const src = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
    const imported = new Set<string>();
    for (const im of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\.\/breakpoints\.js['"]/g))
      for (const piece of im[1].split(',')) {
        const name = piece.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) imported.add(name);
      }
    for (const call of src.matchAll(/matchMedia\s*\(\s*([^)]+)\)/g)) {
      const arg = call[1].trim();
      if (/^['"`]/.test(arg)) {
        assert.ok(
          !/width/i.test(arg),
          `${file}: the literal matchMedia(${arg}) spells a width query; import it from breakpoints.ts instead`,
        );
        continue; // preference queries (prefers-reduced-motion, hover, …) stay inline
      }
      const name = arg.split('.').pop()!;
      assert.ok(
        imported.has(name),
        `${file}: matchMedia(${arg}) must take a query imported from ./breakpoints.js`,
      );
    }
  }
});

test('theme-init.ts mirrors its steps at the same widths', () => {
  // The pre-paint script is inline, so it cannot import the module; its raw
  // innerWidth comparisons must at least move with the named steps.
  const src = fs.readFileSync(path.join(REPO, 'themes/default/theme-init.ts'), 'utf8');
  const compared = [...src.matchAll(/innerWidth\s*>=\s*(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(compared.length > 0, 'theme-init.ts still mirrors the TOC column logic');
  for (const px of compared) {
    assert.ok(stepPx.includes(px), `theme-init.ts compares innerWidth >= ${px}, which is not a named step`);
  }
});
