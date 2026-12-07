// `description` is plain text, not Markdown: a blank line ends a block,
// `- ` / `1. ` lines start lists, an unmarked line continues the item above.
// Cards, the meta tags, the feed and the page's abstract all read it.

export type DescriptionBlock =
  | { kind: 'p'; text: string }
  | { kind: 'ul' | 'ol'; start: number; items: string[] };

// Two digits max: `2026. 年我们发布了…` is prose, not item 2026 of a list.
const MARKER_RE = /^([-*•]|\d{1,2}[.)])\s+(.*)$/;

// Joined without a space when either side is CJK: notes wrap Chinese prose
// across lines, and a space there lands mid-sentence after a full stop.
const CJK = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;
function joinLines(a: string, b: string): string {
  return CJK.test(a.slice(-1)) || CJK.test(b.slice(0, 1)) ? a + b : `${a} ${b}`;
}

export function parseDescription(text: string): DescriptionBlock[] {
  const blocks: DescriptionBlock[] = [];
  let para: string[] = [];
  let list: DescriptionBlock | null = null;
  let afterBlank = false;

  const flush = (): void => {
    if (para.length) {
      blocks.push({ kind: 'p', text: para.reduce(joinLines) });
      para = [];
    }
    if (list) {
      blocks.push(list);
      list = null;
    }
  };

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) {
      afterBlank = true;
      flush();
      continue;
    }

    const marker = MARKER_RE.exec(line);
    if (marker) {
      if (para.length) flush();
      const ordered = !/^[-*•]$/.test(marker[1]);
      const kind = ordered ? 'ol' : 'ul';
      if (!list || list.kind !== kind || afterBlank) {
        if (list) flush();
        list = { kind, start: ordered ? Number.parseInt(marker[1], 10) : 1, items: [] };
      }
      list.items.push(marker[2].trim());
      afterBlank = false;
      continue;
    }

    // No blank line since the list began: this line is that item's continuation.
    if (list) list.items[list.items.length - 1] = joinLines(list.items[list.items.length - 1], line);
    else para.push(line);
    afterBlank = false;
  }
  flush();
  return blocks;
}

/** One line for cards, meta tags and search: block structure flattened,
 *  list markers dropped. */
export function descriptionPlainText(text: string): string {
  return parseDescription(text)
    .map((b) => (b.kind === 'p' ? b.text : b.items.join(' ')))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A description is more than a one-line subtitle when it spans several
 *  blocks or any list: only then does the page render the abstract card. */
export function isLongDescription(text: string): boolean {
  const blocks = parseDescription(text);
  return blocks.length > 1 || blocks.some((b) => b.kind !== 'p');
}
