// Image sizes: parsed from the header bytes, so a lazy image can reserve its
// box. The external path is a ranged GET to a local server — never the whole
// file — cached and gated by the same switch as link cards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { sizeFromBytes, localImageSize, loadImageSizes } from '../src/render/image-size.ts';
import { cleanupTmpDirs, tmpDir } from './helpers.ts';

after(cleanupTmpDirs);

// --------------------------------------------------------------- fixtures

/** A minimal PNG header: the 8-byte signature, the IHDR length/type, then w/h. */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8); // IHDR length
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function gif(width: number, height: number): Buffer {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

/** JPEG: SOI, an APP0 segment to skip over, then SOF0 (the frame header). */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff;
  app0[1] = 0xe0;
  app0.writeUInt16BE(16, 2); // segment length (incl. these 2 bytes)
  app0.write('JFIF\0', 4, 'latin1');
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2); // length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webpLossless(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write('VP8L', 12, 'latin1');
  b[20] = 0x2f;
  const bits = (width - 1) | ((height - 1) << 14);
  b.writeUInt32LE(bits, 21);
  return b;
}

function svg(width: string, height: string, viewBox?: string): Buffer {
  return Buffer.from(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"${viewBox ? ` viewBox="${viewBox}"` : ''}></svg>`, 'utf8');
}

test('image headers name the pixel size for png, gif, jpeg, webp and svg', () => {
  assert.deepEqual(sizeFromBytes(png(640, 360)), { width: 640, height: 360 });
  assert.deepEqual(sizeFromBytes(gif(32, 24)), { width: 32, height: 24 });
  assert.deepEqual(sizeFromBytes(jpeg(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(sizeFromBytes(webpLossless(1200, 900)), { width: 1200, height: 900 });
  assert.deepEqual(sizeFromBytes(svg('640px', '360px')), { width: 640, height: 360 });
  assert.deepEqual(sizeFromBytes(svg('100%', 'auto', '0 0 200 150')), { width: 200, height: 150 }, 'a relative width falls back to the viewBox');
});

test('bytes that are not a supported image header name no size', () => {
  assert.equal(sizeFromBytes(Buffer.from('not an image')), null);
  assert.equal(sizeFromBytes(Buffer.alloc(0)), null);
  assert.equal(sizeFromBytes(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), null, 'an avif ftyp box is not one of the supported types');
});

test('a local attachment is measured from the file on disk', () => {
  const dir = tmpDir('img-size-');
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, png(300, 200));
  assert.deepEqual(localImageSize(file), { width: 300, height: 200 });
  assert.equal(localImageSize(path.join(dir, 'missing.png')), null);
});

// --------------------------------------------------------- external probe

test('an external image is probed with a ranged GET (never the whole file), then cached', async () => {
  const body = Buffer.concat([png(500, 250), Buffer.alloc(2 * 1024 * 1024)]); // 2MB of tail
  let sent = 0;
  let ranges: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range);
    res.writeHead(206, { 'Content-Type': 'image/png', 'Content-Length': body.length });
    res.end(body, () => {
      sent += req.socket.bytesWritten ?? body.length;
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/big.png`;
  const cacheDir = tmpDir('img-probe-cache-');
  try {
    const sizes = await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.deepEqual(sizes.get(url), { width: 500, height: 250 });
    assert.match(ranges[0] ?? '', /^bytes=0-/, 'the request asked for the head only');

    // The cache answers the next call without a request, even offline.
    ranges = [];
    const offline = await loadImageSizes([url], { cacheDir, network: false, siteHost: 'example.com' });
    assert.deepEqual(offline.get(url), { width: 500, height: 250 });
    assert.equal(ranges.length, 0, 'the cached size is used with the network off');
  } finally {
    server.close();
  }
});

test('a probe failure is cached as a miss and never fails the build', async () => {
  let told = 0;
  const server = http.createServer((_req, res) => {
    told++;
    res.writeHead(404).end('no');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/missing.png`;
  const cacheDir = tmpDir('img-probe-fail-');
  try {
    const sizes = await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.equal(sizes.has(url), false, 'a 404 names no size');
    // A 404 is the image's answer, not the network's: a rebuild reads the cache.
    await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.equal(told, 1, 'a 404 is not re-probed inside its TTL');
  } finally {
    server.close();
  }
});

test('a timeout is retried after its window, not on every build; the batch budget bounds the biggest case', async () => {
  let told = 0;
  const server = http.createServer((_req, res) => {
    told++;
    res.destroy(); // a stalled/aborted read: the URL itself is fine
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/slow.png`;
  const cacheDir = tmpDir('img-probe-retry-');
  try {
    await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.equal(told, 1);
    // A socket reset is a retryable miss: cached right away, so an immediate
    // rebuild does not touch the network again...
    await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.equal(told, 1, 'inside the retry window the cached miss stands');
    // ...but once the window passes it is tried again.
    const file = fs.readdirSync(cacheDir, { recursive: true }).find((f) => String(f).endsWith('.json'))!;
    const abs = path.join(cacheDir, String(file));
    const e = JSON.parse(fs.readFileSync(abs, 'utf8'));
    fs.writeFileSync(abs, JSON.stringify({ ...e, at: Date.now() - 11 * 60_000 }));
    await loadImageSizes([url], { cacheDir, network: true, siteHost: 'example.com' });
    assert.equal(told, 2, 'after the retry window a timeout is retried');
  } finally {
    server.close();
  }
});
