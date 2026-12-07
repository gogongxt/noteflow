// The theme's layout steps, named once. CSS media queries cannot read custom
// properties, so the stylesheets repeat these numbers; tests/breakpoints.test.ts
// keeps both lists equal. theme-init.ts (inline: it cannot import) mirrors
// desktop and tocColumn by hand — move those numbers with their steps.

export const steps = {
  phone: 480,
  tablet: 768,
  desktop: 1080,
  crumbs: 1100,
  search: 1280,
  tocColumn: 1420,
  measure: 1600,
} as const;

// The 0.02 gap keeps a max query from overlapping its min twin on a fractional width.
const min = (px: number): string => `(min-width: ${px}px)`;
const max = (px: number): string => `(max-width: ${px - 0.02}px)`;

export const mqSidebarDock = min(steps.desktop);
export const mqSidebarDrawer = max(steps.desktop);
export const mqTocDrawer = max(steps.tablet);
export const mqTocColumn = min(steps.tocColumn);
