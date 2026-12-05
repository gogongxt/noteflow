// Pinyin streams for the search index. A stream marks each syllable with a
// capital first letter, so a client-side query must begin on a syllable
// boundary ("tidu" hits 梯度; "idu" does not). Latin runs stay as typed and
// lowercase: in a mixed stream ("卡 grid" -> "Kagrid") they keep the Latin
// part of a query searchable next to the hanzi.
import { PINYIN_TABLE, PINYIN_ALTS } from './pinyin-table.ts';

/** CJK ideographs the table covers: Unified + Ext A + compatibility. */
const HAN = /[㐀-䶿一-鿿豈-﫿]/;

const readings = new Map<string, string[]>();
for (const row of PINYIN_TABLE) {
  const at = row.indexOf(':');
  const syl = row.slice(0, at);
  for (const ch of row.slice(at + 1)) readings.set(ch, [syl]);
}
for (const entry of PINYIN_ALTS.split(' ')) {
  if (!entry) continue;
  readings.get(entry[0])?.push(...entry.slice(1).split(','));
}

const cap = (s: string): string => s[0].toUpperCase() + s.slice(1);

/** Pinyin for `text`, or '' when it has no hanzi (Latin text is already
 *  searchable as text; a Latin-only stream would only double-count it).
 *  `maxChars` caps the stream length. `alts` appends a second stream reading
 *  polyphonic characters their alternate way (银行 matches yinhang as well as
 *  yinxing), separated by '|'; sections skip it to keep the body index small. */
export function pinyinStream(text: string, maxChars = 0, alts = true): string {
  if (!HAN.test(text)) return '';
  let primary = '';
  let alt = '';
  for (const ch of text) {
    let a = '';
    if (HAN.test(ch)) {
      const r = readings.get(ch);
      if (!r) continue;
      a = cap(r[0]);
      alt += cap(r[1] ?? r[0]);
    } else if (/[A-Za-z0-9]/.test(ch)) {
      a = ch.toLowerCase();
      alt += a;
    } else {
      continue;
    }
    if (!a || (maxChars && primary.length + a.length > maxChars)) break;
    primary += a;
  }
  return alts && primary !== alt ? `${primary}|${alt}` : primary;
}

/** First letters of the hanzi in `text` ("梯度下降" -> "TDXJ"). */
export function pinyinInitials(text: string): string {
  let out = '';
  for (const ch of text) {
    const r = readings.get(ch);
    if (r) out += r[0][0].toUpperCase();
  }
  return out;
}
