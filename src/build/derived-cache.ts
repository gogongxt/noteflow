// What the build derives from output bytes through a pure function — the audit
// of one output file, a page's search documents, its feed body — kept from one
// build to the next under a hash of the bytes and of every other input. A
// rebuild whose output barely moved then computes almost nothing twice.
//
// Like the render cache, an entry is either exactly right or not used: the key
// holds every input, any change under src/ voids the whole store, and a value
// that is not in the shape its user expects is computed again. A store that
// cannot be read is ignored, --check reads one and never writes, and one is
// written only by a build that passed its audit.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './outputs.ts';

const SECTIONS = ['audit', 'page'] as const;
type Section = (typeof SECTIONS)[number];

/** `remember` for one section: what the code filling it is handed. */
export type Remember = <T>(key: string, valid: (x: unknown) => x is T, compute: () => T) => T;

interface Stored {
  v: 1;
  /** What the code was when the entries were computed: a hash of everything under src/. */
  version: string;
  /** The context every audit entry was found under. */
  auditScope: string | null;
  entries: Record<Section, Record<string, string>>;
}

export class DerivedCache {
  private readonly file: string;
  private readonly version: string;
  private readonly read: boolean;
  private readonly write: boolean;
  private stored: Stored;
  private readonly live: Record<Section, Set<string>> = { audit: new Set(), page: new Set() };
  private dirty = false;

  /** `profile` tells this site's store from another's: the docs and the
   *  personal build share cacheDir, and neither drops the other's entries. */
  constructor({ dir, profile, version, read = true, write }: { dir: string; profile: string[]; version: string; read?: boolean; write: boolean }) {
    this.file = path.join(dir, `${crypto.createHash('sha256').update(profile.join('\0')).digest('hex').slice(0, 16)}.json`);
    this.version = version;
    this.read = read;
    this.write = write;
    this.stored = this.load();
    if (this.stored.version !== version) this.stored = this.empty();
  }

  /** Every kept audit result was found under one context (see runAuditDetailed);
   *  under another it says nothing, so all of them go. */
  auditScope(scope: string): void {
    if (this.stored.auditScope === scope) return;
    if (Object.keys(this.stored.entries.audit).length) this.dirty = true;
    this.stored.auditScope = scope;
    this.stored.entries.audit = {};
    this.live.audit.clear();
  }

  /** The value under `key`, or `compute()`'s result — stored — when there is
   *  none, or when what is stored does not pass `valid`. */
  remember<T>(section: Section, key: string, valid: (x: unknown) => x is T, compute: () => T): T {
    this.live[section].add(key);
    if (this.read) {
      const kept = this.stored.entries[section][key];
      if (kept !== undefined) {
        try {
          const value: unknown = JSON.parse(kept);
          if (valid(value)) return value;
        } catch {
          /* not JSON: computed again below */
        }
      }
    }
    const value = compute();
    const raw = JSON.stringify(value);
    if (this.stored.entries[section][key] !== raw) this.dirty = true;
    this.stored.entries[section][key] = raw;
    return value;
  }

  of(section: Section): Remember {
    return (key, valid, compute) => this.remember(section, key, valid, compute);
  }

  /** Forgets what this build did not use, then writes: the one write. */
  flush(): void {
    for (const section of SECTIONS) {
      for (const key of Object.keys(this.stored.entries[section])) {
        if (this.live[section].has(key)) continue;
        delete this.stored.entries[section][key];
        this.dirty = true;
      }
    }
    if (!this.write || !this.dirty) return;
    writeAtomic(this.file, JSON.stringify(this.stored));
  }

  private empty(): Stored {
    return { v: 1, version: this.version, auditScope: null, entries: { audit: {}, page: {} } };
  }

  private load(): Stored {
    if (!this.read) return this.empty();
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Stored;
      if (s.v !== 1 || typeof s.version !== 'string' || !(typeof s.auditScope === 'string' || s.auditScope === null)) return this.empty();
      const entries = {} as Record<Section, Record<string, string>>;
      for (const section of SECTIONS) {
        const bag = s.entries?.[section];
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return this.empty();
        for (const value of Object.values(bag)) if (typeof value !== 'string') return this.empty();
        entries[section] = bag;
      }
      return { v: 1, version: s.version, auditScope: s.auditScope, entries };
    } catch {
      return this.empty();
    }
  }
}
