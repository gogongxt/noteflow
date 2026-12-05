// The interface's own text. The build emits the site-language table as an
// inert JSON block (`<script type="application/json" id="ui-strings">`,
// src/site/strings.ts); this module parses it once and caches it. When the
// block is absent (an older page, a stripped-down host) the English table
// stands in — it is injected at build time from the same source table
// (static-assets.ts), so there is one source of truth.
import type { UiStrings } from "../../../src/site/strings.js";

export type { UiStrings };

// Replaced by buildStaticAssets with the English table as a JSON literal.
const EN_JSON = "__NOTEFLOW_UI_STRINGS__";

let cached: UiStrings | null = null;

export function uiStrings(): UiStrings {
  if (cached) return cached;
  cached = JSON.parse(EN_JSON) as UiStrings;
  const el = document.getElementById("ui-strings");
  const raw = el?.textContent?.trim();
  if (raw) {
    try {
      cached = { ...cached, ...(JSON.parse(raw) as Partial<UiStrings>) };
    } catch {
      /* malformed: keep the English table */
    }
  }
  return cached;
}

/** Fill `{name}` placeholders; unknown keys are left as written. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
