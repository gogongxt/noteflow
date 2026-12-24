import { esc } from '../core/util.ts';

export function logoMark(src: string): string {
  return `<img class="logo-mark" src="${esc(src)}" alt="" decoding="async">`;
}
