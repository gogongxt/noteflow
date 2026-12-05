// Pandoc's structural table styling — column/table width percentages and
// cell alignment — rewritten to classes at postprocess time, so a page full
// of tables carries no style attribute the CSP must hash. Every other style
// value (a note's own `style=""`, a multi-property value) passes through and
// stays a hashed inline style.
import { classesOf, dropAttr, getAttr, setAttr, type P5Any } from '../core/dom.ts';

/** The elements pandoc styles structurally; every other tag is untouched. */
export const TABLE_TAGS = /^(?:table|col|colgroup|td|th)$/;

// Whole-value matches only: a style pandoc did not write in exactly this shape
// (`text-align: right; padding-right: 0`, a decimal width) is the note's own
// and must stay a hashed inline style, byte for byte.
const WIDTH = /^width:\s*(\d{1,3})%\s*;?$/;
const ALIGN = /^text-align:\s*(left|center|right)\s*;?$/;
const ALIGN_CLASS = { left: 'ta-l', center: 'ta-c', right: 'ta-r' } as const;

/** Fold one element's structural table style into a class, in place. */
export function normalizeTableStyle(node: P5Any): void {
  const style = getAttr(node, 'style');
  if (style === undefined) return;
  let cls: string | null = null;
  if (node.nodeName === 'col' || node.nodeName === 'colgroup' || node.nodeName === 'table') {
    const m = WIDTH.exec(style.trim());
    const pct = m ? Number(m[1]) : 0;
    if (pct >= 1 && pct <= 100) cls = `tw-${pct}`;
  } else if (node.nodeName === 'td' || node.nodeName === 'th') {
    const m = ALIGN.exec(style.trim());
    if (m) cls = ALIGN_CLASS[m[1] as keyof typeof ALIGN_CLASS];
  }
  if (!cls) return;
  const classes = classesOf(node);
  if (!classes.includes(cls)) setAttr(node, 'class', [...classes, cls].join(' '));
  dropAttr(node, 'style');
}

/** The generated half of the theme sheet: every width class pandoc can need.
 *  A fixed rule set keeps the build deterministic and needs no per-build
 *  collection; the alignment classes are semantic and live in article.css. */
export function tableCss(): string {
  const rules: string[] = [];
  for (let pct = 1; pct <= 100; pct++) rules.push(`.post-body .tw-${pct}{width:${pct}%}`);
  return `/* Generated: pandoc table widths as classes (src/render/table-styles.ts). */\n${rules.join('\n')}\n`;
}
