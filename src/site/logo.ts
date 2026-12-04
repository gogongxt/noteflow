import { esc } from '../core/util.ts';

// The theme mark, shared by the header brand and the footer credit: one hashed
// PNG, cached forever, rather than inline SVG repeated on every page.
export function logoMark(src: string): string {
  return `<img class="logo-mark" src="${esc(src)}" alt="" decoding="async">`;
}
