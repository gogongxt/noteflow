// The theme's layout steps, named once. CSS media queries cannot read custom
// properties, so stylesheets repeat these numbers and tests/breakpoints.test.ts
// is the link that keeps both lists equal. theme-init.ts (inline: no imports)
// mirrors desktop and tocColumn as raw innerWidth comparisons — move those with
// their steps.

export const steps = {
  phone: 480,
  tablet: 768,
  desktop: 1080,
  crumbs: 1100,
  search: 1280,
  tocColumn: 1420,
  measure: 1600,
} as const;

// The 0.02 gap keeps a max query from ever overlapping its min twin on a
// fractional viewport width.
const min = (px: number): string => `(min-width: ${px}px)`;
const max = (px: number): string => `(max-width: ${px - 0.02}px)`;

export const mqSidebarDock = min(steps.desktop);
export const mqSidebarDrawer = max(steps.desktop);
export const mqTocDrawer = max(steps.tablet);
export const mqTocColumn = min(steps.tocColumn);
