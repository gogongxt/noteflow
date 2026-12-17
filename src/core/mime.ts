import path from 'node:path';
import { ATTACHMENT_TYPES } from '../render/attachments.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.pdf': 'application/pdf',
};
// Media types come from the build's own table: a new type must not be served
// as octet-stream (Safari then refuses to play it). nginx mirrors the set.
for (const [ext, mime] of Object.entries(ATTACHMENT_TYPES)) {
  TYPES['.' + ext] = mime.startsWith('text/') ? `${mime}; charset=utf-8` : mime;
}

export function mimeType(file: string): string {
  return TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}
