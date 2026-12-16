// clean: every guard runs before anything is deleted, and only directories the
// build wrote itself go.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';
import { assertOwnedDir } from '../src/build/owned-dir.ts';

const REPO = path.resolve(import.meta.dirname, '..');
after(() => cleanupTmpDirs());

interface Site {
  root: string;
  content: string;
  dist: string;
  cache: string;
  config: string;
}

/** A profile naming scratch directories; `over` replaces individual keys. */
function site(over: (s: Site) => Record<string, string> = () => ({})): Site {
  const root = tmpDir('nf-clean-');
  const s: Site = { root, content: path.join(root, 'notes'), dist: path.join(root, 'site'), cache: path.join(root, 'cache'), config: path.join(root, 'site.config.mjs') };
  writeFile(root, 'notes/a.md', '---\ntitle: A\n---\n\none note\n');
  // The manifest lives inside the fixture root too: the default repo-root one
  // would otherwise be deleted by every clean fixture.
  const manifestFile = path.join(root, 'manifest.json');
  fs.writeFileSync(s.config, `export default ${JSON.stringify({ url: 'https://e.com', siteName: 't', contentDir: s.content, outDir: s.dist, cacheDir: s.cache, manifestFile, ...over(s) })};\n`);
  return s;
}

function clean(s: Pick<Site, 'config'>, ...args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['src/cli/clean.ts', '--config', s.config, ...args], { cwd: REPO, encoding: 'utf8' });
}

/** A finished build's output root: build-info.json is written last. */
function fakeOutput(dist: string): void {
  writeFile(dist, 'index.html', '<html></html>');
  writeFile(dist, 'build-info.json', '{}');
}

test('a cacheDir inside the content tree is refused before anything is deleted', () => {
  const s = site((d) => ({ cacheDir: d.content }));
  fakeOutput(s.dist);
  const r = clean(s);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /cacheDir overlaps the content directory/);
  assert.ok(fs.existsSync(path.join(s.content, 'a.md')), 'the note was deleted');
  assert.ok(fs.existsSync(path.join(s.dist, 'index.html')), 'outDir was deleted although the cacheDir guard failed');
});

// Called directly: were the guard ever to pass these, the CLI would delete the repository.
test('the project root, its source and the theme are refused for either directory', () => {
  const guard = { content: '/nowhere/notes', themeDir: path.join(REPO, 'themes', 'default') };
  for (const [kind, dir, expected] of [
    ['outDir', REPO, /outDir contains the (project root|home directory)/],
    ['outDir', path.dirname(REPO), /outDir contains the (project root|home directory)/],
    ['outDir', path.join(REPO, 'src'), /outDir overlaps the builder source/],
    ['outDir', path.join(REPO, 'src', 'build'), /outDir overlaps the builder source/],
    ['cacheDir', REPO, /cacheDir contains the (project root|home directory)/],
    ['cacheDir', path.join(REPO, 'themes', 'default', 'css'), /cacheDir overlaps the theme/],
  ] as const) {
    assert.throws(() => assertOwnedDir(kind, dir, guard), expected, `${kind} ${dir}`);
  }
});

test('an outDir that is not a noteflow output is refused and left untouched', () => {
  const s = site();
  writeFile(s.dist, 'docs/README.md', 'keep me');
  writeFile(s.cache, 'render/x', 'cache');
  const r = clean(s);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /outDir holds no noteflow output[\s\S]*docs/);
  assert.equal(fs.readFileSync(path.join(s.dist, 'docs/README.md'), 'utf8'), 'keep me');
  assert.ok(fs.existsSync(path.join(s.cache, 'render/x')), 'the caches were removed although the outDir guard failed');
});

test('a previous output is removed, down to one whose first build was interrupted', () => {
  const s = site();
  fakeOutput(s.dist);
  writeFile(s.dist, 'posts/0a1b2c3d/index.html', '<html></html>');
  const done = clean(s);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /Removed .*site/);
  assert.ok(!fs.existsSync(s.dist));

  // The static bundle is written first and carries content hashes, so it
  // identifies an output even without build-info.json; dotfiles never count.
  const t = site();
  writeFile(t.dist, '.DS_Store', 'x');
  writeFile(t.dist, 'static/js/app.0a1b2c3d.js', '');
  const interrupted = clean(t);
  assert.equal(interrupted.status, 0, interrupted.stderr);
  assert.ok(!fs.existsSync(t.dist), 'an interrupted first build was refused');
});

test('only the noteflow caches go: other tools keep theirs, an all-ours cacheDir goes entirely', () => {
  const s = site();
  for (const name of ['render', 'mermaid', 'link-previews', 'other-tool']) writeFile(s.cache, `${name}/entry`, 'x');
  const r = clean(s);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^✓ Removed the noteflow caches from .*\/cache\/ \(its other contents were left alone\)$/m);
  assert.ok(fs.existsSync(path.join(s.cache, 'other-tool/entry')));
  assert.deepEqual(fs.readdirSync(s.cache), ['other-tool']);

  const t = site();
  for (const name of ['render', 'link-previews']) writeFile(t.cache, `${name}/entry`, 'x');
  const gone = clean(t);
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /^✓ Removed .*\/cache\/$/m);
  assert.ok(!fs.existsSync(t.cache), 'a cacheDir holding only noteflow caches should be removed');
  assert.match(clean(t).stdout, /✓ Nothing to remove/);
});

test('overlapping public/private output trees are refused before clean deletes anything', () => {
  const s = site((d) => ({ privateOutDir: path.dirname(d.dist) }));
  fakeOutput(s.dist);
  writeFile(path.dirname(s.dist), 'unrelated.txt', 'keep');
  const r = clean(s);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /privateOutDir .* must be separate from outDir/);
  assert.equal(fs.readFileSync(path.join(s.dist, 'index.html'), 'utf8'), '<html></html>');
  assert.equal(fs.readFileSync(path.join(path.dirname(s.dist), 'unrelated.txt'), 'utf8'), 'keep');
});
