// An image's pixel size, so a lazy <img> reserves its box instead of jumping
// the page when the bytes arrive. Local attachments are measured from the file
// header (a few KB read, no decode). An external image is measured from the
// first bytes of its response only — never the whole file — cached and
// fetched the way link cards are: on by default, off with --no-link-fetch.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { CACHE_DIRS } from '../core/caches.ts';
import { writeAtomic } from '../build/outputs.ts';

export interface Size {
  width: number;
  height: number;
}

/** Bytes fetched from an external image: enough for any supported header. */
const PROBE_BYTES = 64 * 1024;
// A long-haul host can spend many seconds on TLS alone; the idle timer guards
// a stalled socket, the total timer bounds one image, and the batch budget
// bounds the whole build (images reached after it are left for the next run).
const IDLE_MS = 10_000;
const TOTAL_MS = 25_000;
const BATCH_BUDGET_MS = 60_000;
/** A timeout may succeed on a better network: retried, but only after this,
 *  so a slow host never stalls every rebuild within the window. */
const TTL_RETRY_MS = 10 * 60_000;
const TTL_NET_MS = 30 * 60_000;
const TTL_HTTP_MS = 24 * 3_600_000;
const CONCURRENCY = 4;
const REDIRECT_LIMIT = 4;
const UA = 'Mozilla/5.0 (compatible; noteflow-imgprobe/0.1; +build-time dimension probe)';

// ------------------------------------------------------------- header parse

const ascii = (b: Buffer, at: number, len: number): string => b.toString('latin1', at, at + len);

/** JPEG: walk the marker segments to the SOFn frame header. */
function jpegSize(b: Buffer): Size | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) {
      at++;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const len = b.readUInt16BE(at + 2);
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC): the frame header.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    }
    if (len < 2) return null;
    at += 2 + len;
  }
  return null;
}

/** PNG: IHDR is always the first chunk. */
function pngSize(b: Buffer): Size | null {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** GIF: the logical screen descriptor. */
function gifSize(b: Buffer): Size | null {
  if (b.length < 10 || ascii(b, 0, 3) !== 'GIF') return null;
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

/** WebP: VP8 (lossy), VP8L (lossless) and VP8X (extended) layouts. */
function webpSize(b: Buffer): Size | null {
  if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  const kind = ascii(b, 12, 4);
  if (kind === 'VP8 ') {
    // A lossy frame header: 3-byte start code, then 14-bit w-1/h-1.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (kind === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8X') {
    // Canvas width/height are minus one, 24-bit little-endian.
    return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  }
  return null;
}

/** BMP: the DIB header's width and height. */
function bmpSize(b: Buffer): Size | null {
  if (b.length < 26 || b[0] !== 0x42 || b[1] !== 0x4d) return null;
  return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
}

/** SVG: the root's width/height (px units), else its viewBox. */
function svgSize(b: Buffer): Size | null {
  const text = b.toString('utf8', 0, Math.min(b.length, 4096));
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const attr = (name: string): string | null => new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)?.[1] ?? null;
  const px = (v: string | null): number | null => {
    const m = v && /^\s*([\d.]+)\s*(px)?\s*$/.exec(v);
    return m ? Math.round(Number(m[1])) : null;
  };
  const w = px(attr('width'));
  const h = px(attr('height'));
  if (w && h) return { width: w, height: h };
  const vb = attr('viewbox')?.trim().split(/[\s,]+/).map(Number);
  if (vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0) return { width: vb[2], height: vb[3] };
  return null;
}

const PARSERS: [string, (b: Buffer) => Size | null][] = [
  ['png', pngSize], ['jpeg', jpegSize], ['gif', gifSize], ['webp', webpSize], ['bmp', bmpSize], ['svg', svgSize],
];

/** The pixel size from an image's leading bytes, or null for a type it does
 *  not read (avif/ico) or bytes that are not the whole header. */
export function sizeFromBytes(b: Buffer): Size | null {
  for (const [, parse] of PARSERS) {
    const s = parse(b);
    if (s && s.width > 0 && s.height > 0) return s;
  }
  return null;
}

/** A local attachment's size, read from the file header. */
export function localImageSize(abs: string): Size | null {
  let fd: number;
  try {
    fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(PROBE_BYTES);
    const n = fs.readSync(fd, buf, 0, PROBE_BYTES, 0);
    return sizeFromBytes(buf.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd! !== undefined) fs.closeSync(fd!);
  }
}

// ------------------------------------------------------- external probing

interface CacheOk {
  ok: true;
  at: number;
  width: number;
  height: number;
}
interface CacheErr {
  ok: false;
  at: number;
  error: string;
}
type CacheEntry = CacheOk | CacheErr;

/** Fetch only an image's leading bytes: one ranged GET, the response closed as
 *  soon as the header arrives. Follows redirects; a host that answers with the
 *  whole body is cut off at PROBE_BYTES. */
function fetchHead(url: string, hops = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (hops > REDIRECT_LIMIT) return reject(new Error('too many redirects'));
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return reject(new Error('not a URL'));
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return reject(new Error('not http(s)'));
    const lib = parsed.protocol === 'https:' ? https : http;
    // One outcome only: tearing the socket down after a resolve must not turn
    // into a rejection (Promise ignores the second call, but the error would
    // go unhandled).
    let done = false;
    const finish = (err: Error | null, buf?: Buffer): void => {
      if (done) return;
      done = true;
      clearTimeout(totalTimer);
      if (err) reject(err);
      else resolve(buf!);
    };
    // A slow first byte is normal on a long path; a stalled body is not. The
    // idle timer resets on every chunk, the total timer bounds the whole read.
    const totalTimer = setTimeout(() => req.destroy(new Error('timed out')), TOTAL_MS);
    const req = lib.request(
      parsed,
      {
        method: 'GET',
        // Some servers ignore Range; the cap below still bounds the read.
        headers: { Range: `bytes=0-${PROBE_BYTES - 1}`, 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8' },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return fetchHead(new URL(res.headers.location, parsed).toString(), hops + 1).then(
            (b) => finish(null, b),
            (e) => finish(e as Error),
          );
        }
        if (status >= 400) {
          res.resume();
          return finish(new Error(`HTTP ${status}`));
        }
        const chunks: Buffer[] = [];
        let got = 0;
        res.on('data', (c: Buffer) => {
          chunks.push(c);
          got += c.length;
          if (got >= PROBE_BYTES) {
            res.destroy();
            finish(null, Buffer.concat(chunks).subarray(0, PROBE_BYTES));
          }
        });
        res.on('end', () => finish(null, Buffer.concat(chunks).subarray(0, PROBE_BYTES)));
        res.on('error', (e) => finish(e));
      },
    );
    req.setTimeout(IDLE_MS, () => req.destroy(new Error('stalled')));
    req.on('error', (e) => finish(e));
    req.end();
  });
}

export interface ImageProbeOptions {
  cacheDir: string;
  /** false for --no-link-fetch: cache only, never touch the network. */
  network: boolean;
  /** The site's own host: never probe it, those images are local attachments. */
  siteHost: string;
  concurrency?: number;
}

/** The sizes of external images by URL. A response that does not name a size
 *  is cached as such (the head is parsed, not the whole file). */
export async function loadImageSizes(urls: string[], opts: ImageProbeOptions): Promise<Map<string, Size>> {
  const sizes = new Map<string, Size>();
  const unique = [...new Set(urls.filter((u) => /^https?:/i.test(u)))];
  if (!unique.length) return sizes;
  const dir = path.resolve(opts.cacheDir, CACHE_DIRS.images);

  const cachePathOf = (url: string): string => path.join(dir, `${Buffer.from(url).toString('base64url').slice(0, 120)}.json`);
  const readCache = (url: string): CacheEntry | null => {
    try {
      const e = JSON.parse(fs.readFileSync(cachePathOf(url), 'utf8')) as CacheEntry;
      const ttl = e.ok ? TTL_NET_MS : TTL_HTTP_MS;
      if (Date.now() - e.at > ttl) return null;
      return e;
    } catch {
      return null;
    }
  };
  const writeCache = (url: string, e: CacheEntry): void => {
    try {
      writeAtomic(cachePathOf(url), JSON.stringify(e));
    } catch {
      /* best-effort */
    }
  };

  // A timeout is the network's fault, not the image's: it is retried on the
  // next build even inside its TTL, so a slow host eventually fills in. Other
  // failures (404, a header with no size) stand until the TTL.
  const deadline = Date.now() + BATCH_BUDGET_MS;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency ?? CONCURRENCY, unique.length) }, async () => {
      while (cursor < unique.length) {
        const url = unique[cursor++];
        const kept = readCache(url);
        if (kept?.ok) {
          sizes.set(url, { width: kept.width, height: kept.height });
          continue;
        }
        if (!opts.network || Date.now() > deadline) continue;
        // A timeout may clear up; anything else (a 404, a header with no size)
        // stands for its TTL. Both are cached so a rebuild is cheap.
        if (kept && (!RETRYABLE.has(kept.error) || Date.now() - kept.at < TTL_RETRY_MS)) continue;
        let size: Size | null = null;
        let error = '';
        try {
          size = sizeFromBytes(await fetchHead(url));
          if (!size) error = 'no size in the image header';
        } catch (err) {
          const msg = (err as Error).message;
          // A socket reset after resolve is the teardown; name it retryable too.
          error = /ECONNRESET|socket hang up/.test(msg) ? 'stalled' : msg;
        }
        if (size) {
          writeCache(url, { ok: true, at: Date.now(), ...size });
          sizes.set(url, size);
        } else if (error) {
          writeCache(url, { ok: false, at: Date.now(), error });
        }
      }
    }),
  );
  return sizes;
}

/** A cached failure worth retrying next build regardless of its TTL. */
const RETRYABLE = new Set(['timed out', 'stalled']);

/** External image URLs in a note's source: Markdown `![alt](url)` and raw
 *  `<img src>`, both as written. Runs before pandoc, so both forms count. */
export function externalImageUrls(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)) {
    if (/^https?:\/\//i.test(m[1])) out.push(m[1]);
  }
  for (const m of source.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    if (/^https?:\/\//i.test(m[1])) out.push(m[1]);
  }
  return out;
}
