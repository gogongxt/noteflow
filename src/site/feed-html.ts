// A note's body as a feed item carries it: every URL absolute, and no code.
// None of the site's scripts and styles runs in a feed reader, so none ships.
import { parseFragment, serialize } from 'parse5';
import { classesOf, dropAttr, setAttr, SKIP, walk, type P5Any } from '../core/dom.ts';
import { HANDLER_ATTR } from '../render/sanitize.ts';
import { absUrl } from './helpers.ts';
import type { SiteConfig } from '../core/config.ts';

const DROPPED = new Set(['script', 'style', 'link', 'object', 'embed', 'template', 'button']);
const URL_ATTRS = new Set(['src', 'poster', 'href', 'xlink:href']);
const SRCSET_TAGS = new Set(['img', 'source']);

function detach(node: P5Any): void {
  const parent = node.parentNode;
  if (!parent?.childNodes) return;
  parent.childNodes.splice(parent.childNodes.indexOf(node), 1);
}

/** A fragment points into the note itself; anything else root-relative. */
function absolute(site: SiteConfig, pageUrl: string, url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) return url;
  return url.startsWith('#') ? pageUrl + url : absUrl(site, url);
}

function resolveSrcset(site: SiteConfig, pageUrl: string, value: string): string {
  return value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const at = candidate.search(/\s/);
      return at < 0 ? absolute(site, pageUrl, candidate) : absolute(site, pageUrl, candidate.slice(0, at)) + candidate.slice(at);
    })
    .join(', ');
}

export function feedBody(html: string, site: SiteConfig, pageUrl: string): string {
  const root = parseFragment(html) as unknown as P5Any;
  walk(root, (node) => {
    if (DROPPED.has(node.nodeName) || classesOf(node).includes('code-fold-bar')) {
      detach(node);
      return SKIP;
    }
    const name = node.nodeName;
    // <use href="#id"> references the SVG it sits in, not the note.
    const fragmentOnly = name === 'use';
    for (const attr of node.attrs ?? []) {
      if (HANDLER_ATTR.test(attr.name)) dropAttr(node, attr.name);
      else if (attr.name === 'srcset' && SRCSET_TAGS.has(name)) setAttr(node, attr.name, resolveSrcset(site, pageUrl, attr.value));
      else if (URL_ATTRS.has(attr.name) && !fragmentOnly) setAttr(node, attr.name, absolute(site, pageUrl, attr.value));
    }
  });
  return serialize(root as never);
}
