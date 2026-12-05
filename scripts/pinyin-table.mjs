#!/usr/bin/env node
// Regenerate src/render/pinyin-table.ts from the Unicode Character Database.
// The search index transliterates hanzi with this table; it is generated, not
// hand-edited, so a Unihan update is one command.
//
//   node scripts/pinyin-table.mjs [Unihan.zip] > src/render/pinyin-table.ts
//
// Unihan.zip: https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip
// Readings: kHanyuPinlu (frequency-ordered) where present, else kMandarin.
// Character set: GB2312's 6763 common hanzi plus their simplified/traditional
// variants, so 繁簡 both transliterate. Licence: Unicode License v3.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const zip = process.argv[2];
if (!zip) {
  console.error('usage: node scripts/pinyin-table.mjs <Unihan.zip> > src/render/pinyin-table.ts');
  process.exit(2);
}
const unzip = (name) => execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', maxBuffer: 64 << 20 });

// ü survives NFD as u + diaeresis; map the ü family to v before stripping tones.
const UMLAUT = /[üǖǘǚǜ]/g;
const strip = (s) => s.replace(UMLAUT, 'v').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const mandarin = new Map();
const pinlu = new Map();
for (const line of unzip('Unihan_Readings.txt').split('\n')) {
  if (!line || line[0] === '#') continue;
  const t = line.split('\t');
  if (t.length < 3) continue;
  const cp = parseInt(t[0].slice(2), 16);
  if (t[1] === 'kMandarin') {
    const syl = strip(t[2].split(/\s+/)[0]);
    if (/^[a-z]+$/.test(syl)) mandarin.set(cp, syl);
  } else if (t[1] === 'kHanyuPinlu') {
    const rs = [...t[2].matchAll(/([^()\s]+)\((\d+)\)/g)]
      .map((m) => [strip(m[1]), Number(m[2])])
      .filter(([s]) => /^[a-z]+$/.test(s))
      .sort((a, b) => b[1] - a[1]);
    if (rs.length) pinlu.set(cp, rs);
  }
}
const readingOf = (cp) => pinlu.get(cp)?.[0]?.[0] ?? mandarin.get(cp);

const variants = new Map();
for (const line of unzip('Unihan_Variants.txt').split('\n')) {
  if (!line || line[0] === '#') continue;
  const m = /^U\+([0-9A-F]+)\t(kSimplifiedVariant|kTraditionalVariant)\t(.*)$/.exec(line);
  if (!m) continue;
  const cp = parseInt(m[1], 16);
  const targets = [...m[3].matchAll(/U\+([0-9A-F]+)/g)].map((x) => parseInt(x[1], 16));
  variants.set(cp, [...(variants.get(cp) ?? []), ...targets]);
}

// GB2312 hanzi: decode the two-byte ranges through GBK.
const gbk = new TextDecoder('gbk');
const gb = [];
for (let hi = 0xb0; hi <= 0xf7; hi++) {
  for (let lo = 0xa1; lo <= 0xfe; lo++) {
    const ch = gbk.decode(new Uint8Array([hi, lo]));
    if (/^[㐀-鿿]$/.test(ch)) gb.push(ch.codePointAt(0));
  }
}
const set = new Set(gb);
for (let pass = 0; pass < 3; pass++) {
  for (const cp of [...set]) for (const v of variants.get(cp) ?? []) set.add(v);
}

const groups = new Map();
const alts = [];
let missing = '';
for (const cp of [...set].sort((a, b) => a - b)) {
  const p = pinlu.get(cp);
  const syl = p?.[0]?.[0] ?? mandarin.get(cp);
  if (!syl) { missing += String.fromCodePoint(cp); continue; }
  let g = groups.get(syl);
  if (!g) groups.set(syl, (g = []));
  g.push(String.fromCodePoint(cp));
  // A second reading that carries real usage (>= 2% of the primary) rides in
  // the alts table; rarer ones would only add noise (行 is xing/hang, not heng).
  if (p) {
    const extra = [...new Set(p.slice(1).filter(([s, f]) => s !== syl && f >= p[0][1] * 0.02).map(([s]) => s))];
    if (extra.length) alts.push(String.fromCodePoint(cp) + extra.join(','));
  }
}
if (missing) console.error(`warning: no reading for ${missing} (${[...missing].length} chars)`);

const rows = [...groups.keys()].sort().map((s) => `  ${JSON.stringify(`${s}:${groups.get(s).join('')}`)},`);
console.log(`// Pinyin readings for the search index: ${rows.length} syllables -> their hanzi, over
// the GB2312 set plus simplified/traditional counterparts. Generated from the
// Unicode Character Database (Unihan kHanyuPinlu, frequency-ordered, falling
// back to kMandarin) by scripts/pinyin-table.mjs; do not hand-edit.
// Source: https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip
// Licence: Unicode License v3 (https://www.unicode.org/license.txt).
export const PINYIN_TABLE: readonly string[] = [
${rows.join('\n')}
];

// Characters with a second reading that carries real usage (frequency >= 2% of
// the primary): "char alt,alt ..." entries, space-separated. The table above
// holds the primary, this the alternates (银行 is yin-xing and yin-hang).
export const PINYIN_ALTS =
  ${JSON.stringify(alts.join(' '))};`);
