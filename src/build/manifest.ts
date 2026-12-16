// Audit the written tree, then write the manifest (repo root) and the CSP
// hash copy inside dist/ that serve.ts reads.
import path from 'node:path';
import { BuildError, log } from '../core/util.ts';
import { runAuditDetailed } from './audit.ts';
import type { DerivedCache } from './derived-cache.ts';
import { cspHash, hashContent, hashDist, writeAtomic } from './outputs.ts';
import type { AppConfig } from '../core/config.ts';
import type { Page, PrivateItem } from '../core/types.ts';

export interface ManifestInput {
  dist: string;
  contentRoot: string;
  pages: Page[];
  /** Private content the audit probes for; empty for the private-enabled tree,
   *  which holds private content by design. */
  privateItems: PrivateItem[];
  /** How many private items the tree carries (the manifest's count). */
  privateCount?: number;
  /** This output is the private-enabled tree (every page, private included). */
  includesPrivate?: boolean;
  authEnabled?: boolean;
  cfg: AppConfig;
  skipAudit: boolean;
  /** Kept audit results (src/build/derived-cache.ts). */
  memo?: DerivedCache;
  counts: { published: number; assets: number; searchDocs: number };
  buildTime: Date;
  pandocVersion: string | undefined;
  /** The CSP the pages shipped with. The audit re-derives hashes from the
   *  written output and refuses anything this list does not cover. */
  scriptHashes: string[];
  styleHashes: string[];
  /** Content-rel paths the build wrote frontmatter into (abbrlink, a missing
   *  date): exactly what the sync daemon commits back to the notes remote. */
  abbrlinkWrites: string[];
}

export interface FinishedBuild {
  counts: { published: number; private: number; assets: number; searchDocs: number };
}

export function finishBuild(input: ManifestInput, manifestFile: string): FinishedBuild {
  // --skip-audit waives only the hash-completeness check below: gen-nginx
  // refuses such a manifest, and content and link findings still fail here.
  const audit = runAuditDetailed({ dist: input.dist, pages: input.pages, privateItems: input.privateItems, cfg: input.cfg, authEnabled: input.authEnabled, memo: input.memo });
  log.info(`  audit: ${audit.parsed} documents parsed, ${audit.reused} of them kept from the last audited build`);
  if (audit.findings.length) {
    throw new BuildError(
      `Output audit failed (${audit.findings.length} findings):\n` +
        audit.findings.slice(0, 30).map((f) => `  - ${f.file}: ${f.msg}`).join('\n'),
    );
  }
  const styleHashes = input.styleHashes;
  if (!input.skipAudit) {
    // Hashes are the execution boundary, so they must close over the written
    // tree: every inline style/script/handler in it needs a published hash.
    const unclosed = (seen: string[], hashed: readonly string[], what: string): void => {
      const known = new Set(hashed);
      const unknown = [...new Set(seen.map(cspHash))].filter((h) => !known.has(h));
      if (unknown.length) {
        throw new BuildError(
          `Output audit failed: ${unknown.length} ${what} in the written output ${unknown.length === 1 ? 'is' : 'are'} not covered by the CSP hashes; the browser would block ${unknown.length === 1 ? 'it' : 'them'}:\n` +
            unknown.slice(0, 5).map((h) => `  - ${h}`).join('\n'),
        );
      }
    };
    unclosed(audit.inlineStyles, styleHashes, 'inline style value(s)');
    unclosed(audit.inlineScripts, input.scriptHashes, 'inline script body(ies)');
    unclosed(audit.inlineHandlers, input.scriptHashes, 'event-handler value(s)');
  }

  const buildId = input.buildTime.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const manifest = {
    buildId,
    builtAt: input.buildTime.toISOString(),
    pandocVersion: input.pandocVersion,
    counts: { ...input.counts, private: input.privateCount ?? input.privateItems.length },
    contentHash: hashContent(input.contentRoot),
    distHash: hashDist(input.dist),
    abbrlinkWrites: input.abbrlinkWrites,
    // gen-nginx refuses a manifest whose hashes are incomplete, and one of the
    // private-enabled tree (its CSP hashes describe the gated output, not the
    // static deployment).
    audited: !input.skipAudit,
    ...(input.includesPrivate ? { includesPrivate: true } : {}),
    csp: {
      inlineScriptHashes: [...new Set(input.scriptHashes)],
      inlineStyleHashes: [...new Set(styleHashes)],
    },
  };
  writeAtomic(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  writeAtomic(
    path.join(input.dist, 'build-info.json'),
    JSON.stringify({ buildId: manifest.buildId, builtAt: manifest.builtAt, csp: manifest.csp }) + '\n',
  );
  return { counts: manifest.counts };
}