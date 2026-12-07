// What the long-lived server re-reads as the files behind it change: the
// config stack and the build's CSP hashes. Both are probed by mtime, never
// parsed per request, and both keep their last good value when a file breaks.
import fs from 'node:fs';
import type { AppConfig } from '../core/config.ts';
import { hashesOf, type CspHashes } from '../core/csp.ts';

const mtimeKey = (files: string[]): string => files.map((f) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return 0;
  }
}).join(':');

export interface ConfigFeed {
  /** The config in force; `load` has run again when a file of `files()` changed. */
  (): Promise<AppConfig>;
  /** The config in force right now, without waiting for that reload. */
  current: AppConfig;
}

export function configFeed(initial: AppConfig, files: (cfg: AppConfig) => string[], load: () => Promise<AppConfig>): ConfigFeed {
  let key = mtimeKey(files(initial));
  const feed: ConfigFeed = Object.assign(
    async (): Promise<AppConfig> => {
      const next = mtimeKey(files(feed.current));
      if (next === key) return feed.current;
      try {
        feed.current = await load();
        key = next;
      } catch {
        /* an edit that no longer parses keeps the last good config */
      }
      return feed.current;
    },
    { current: initial },
  );
  return feed;
}

const NONE: CspHashes = { script: [], style: [] };

/** The hashes of the build in the served root, read from the first of
 *  `sources()` that exists (dist/build-info.json, else the manifest). */
export function hashFeed(sources: () => string[]): () => CspHashes {
  let lastGood: CspHashes = NONE;
  let key = '';
  return () => {
    const src = sources().find((p) => fs.existsSync(p));
    if (!src) return lastGood;
    try {
      const next = `${src}:${fs.statSync(src).mtimeMs}`;
      if (next === key) return lastGood;
      const hashes = hashesOf(JSON.parse(fs.readFileSync(src, 'utf8')));
      // Empty lists would lock every inline script and style out.
      if (hashes.script.length || hashes.style.length) {
        lastGood = hashes;
        key = next;
      }
    } catch {
      /* a half-written manifest keeps the last good hashes */
    }
    return lastGood;
  };
}
