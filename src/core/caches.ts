/** The caches under cacheDir (AppConfig.cacheDir), one directory each. The
 *  writers name theirs through this table and clean removes exactly these, so
 *  a cacheDir shared with other tools loses nothing of theirs. */
export const CACHE_DIRS = { render: 'render', mermaid: 'mermaid', links: 'link-previews', images: 'image-sizes', derived: 'derived' } as const;
