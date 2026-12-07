// What the build derives from output bytes through a pure function — a file's
// audit, a page's search documents — kept between builds under a hash of the
// bytes and of every other input. Any change under src/ voids the whole store;
// a stored value that fails its reader's shape check is computed again.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './outputs.ts';

const SECTIONS = ['audit', 'page'] as const;
type Section = (typeof SECTIONS)[number];

export type Remember = <T>(key: string, valid: (x: unknown) => x is T, compute: () => T) => T;

interface Stored {
  v: 1;
  /** A hash of everything under src/: a change voids every entry. */
  version: string;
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

  /** The docs and the personal build share cacheDir; `profile` keeps their stores apart. */
  constructor({ dir, profile, version, read = true, write }: { dir: string; profile: string[]; version: string; read?: boolean; write: boolean }) {
    this.file = path.join(dir, `${crypto.createHash('sha256').update(profile.join('\0')).digest('hex').slice(0, 16)}.json`);
    this.version = version;
    this.read = read;
    this.write = write;
    this.stored = this.load();
    if (this.stored.version !== version) this.stored = this.empty();
  }

  /** A kept audit result says nothing under another context, so all of them go. */
  auditScope(scope: string): void {
    if (this.stored.auditScope === scope) return;
    if (Object.keys(this.stored.entries.audit).length) this.dirty = true;
    this.stored.auditScope = scope;
    this.stored.entries.audit = {};
    this.live.audit.clear();
  }

  remember<T>(section: Section, key: string, valid: (x: unknown) => x is T, compute: () => T): T {
    this.live[section].add(key);
    if (this.read) {
      const kept = this.stored.entries[section][key];
      if (kept !== undefined) {
        try {
          const value: unknown = JSON.parse(kept);
          if (valid(value)) return value;
        } catch {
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
