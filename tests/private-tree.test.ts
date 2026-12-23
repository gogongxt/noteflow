// The dual-tree build: dist/ excludes private content (fail-closed), while the
// private-enabled tree next to it holds every page, carries the sign-out link
// and the private badge, and stays opt-out via --public-only / publicOnly.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cleanupTmpDirs, tmpDir, writeFile } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const NOTES = path.join(REPO, 'tests/fixtures/content');
let seq = 0;

after(() => cleanupTmpDirs());

function copyContent(): string {
  const dest = tmpDir('nf-priv-content-');
  fs.cpSync(NOTES, dest, { recursive: true });
  return dest;
}

function runBuild(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['src/cli/build.ts', '--config', 'site.config.mjs', '--skip-mermaid', '--no-link-fetch', '--link-cache', tmpDir('nf-priv-links-'), ...args], {
      cwd: REPO,
      env: { ...process.env, PANDOC_BIN: process.env.PANDOC_BIN || 'pandoc' },
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d: Buffer) => (stdout += d));
    p.stderr.on('data', (d: Buffer) => (stderr += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

function outArgs(): { out: string; priv: string; manifest: string; privManifest: string } {
  const n = seq++;
  const base = tmpDir('nf-priv-out-');
  const out = path.join(base, 'dist');
  const manifest = path.join(base, `manifest${n}.json`);
  return { out, priv: out + '-private', manifest, privManifest: path.join(base, `manifest${n}.private.json`) };
}

test('a default build writes both trees: the public one excludes private content, the private one holds it', async () => {
  const content = copyContent();
  const o = outArgs();
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest]);
  assert.equal(r.status, 0, `build failed:\n${r.stdout}\n${r.stderr}`);

  // Public tree: unchanged exclusion.
  assert.ok(fs.existsSync(path.join(o.out, 'posts/d1b06489/index.html')));
  assert.ok(!fs.existsSync(path.join(o.out, 'posts/3e812dcb/index.html')));
  assert.ok(!filesUnder(o.out).some((f) => f.includes('assets/99520ce3/')), 'the private attachment is absent from the public tree');
  for (const f of filesUnder(o.out).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(f, 'utf8');
    assert.ok(!html.includes('Account secrets'), `${path.relative(o.out, f)} leaks a private title`);
    assert.ok(!html.includes('/logout'), 'the public tree carries no sign-out link');
    assert.ok(!html.includes('<form class="auth-form"'), 'login navigation never submits an empty credential form');
    assert.ok(!html.includes('post-private'), 'the public tree carries no private badge');
  }
  assert.match(read(o.out, 'index.html'), /<a class="icon-btn auth-btn" href="\/login"/, 'the public login control is a GET link');
  const pubManifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
  assert.equal(pubManifest.includesPrivate, undefined);
  assert.ok(pubManifest.counts.private > 0, 'the public manifest still records how many private items were left out');

  // Private-enabled tree: every page, same URL space, plus the badge and sign-out.
  assert.ok(fs.existsSync(path.join(o.priv, 'build-info.json')), 'the private tree is a full build');
  assert.ok(fs.existsSync(path.join(o.priv, 'posts/d1b06489/index.html')));
  const secret = read(o.priv, 'posts/3e812dcb/index.html');
  assert.match(secret, /Account secrets/);
  assert.match(secret, /class="post-private"/);
  assert.match(secret, /class="tree-link is-private" href="\/posts\/3e812dcb" data-history-id="[a-f0-9]{24}"/);
  assert.doesNotMatch(read(o.out, 'index.html'), /data-history-id/);
  assert.match(secret, /<form class="auth-form" method="post" action="\/logout">/, 'only sign-out is a POST form');
  const journal = read(o.priv, 'posts/c0ea536a/index.html');
  assert.match(journal, /Weekend journal/);
  assert.match(journal, /class="post-private"/, 'public: true under a sealed parent is still private');
  assert.match(read(o.priv, 'posts/d1b06489/index.html'), /\/logout/);
  assert.ok(filesUnder(o.priv).some((f) => /assets\/99520ce3\/secret\.[0-9a-f]{8}\.png$/.test(f)), 'private attachments ship in the private tree');

  const privManifest = JSON.parse(fs.readFileSync(o.privManifest, 'utf8'));
  assert.equal(privManifest.includesPrivate, true);
  assert.equal(privManifest.counts.private, pubManifest.counts.private);
  assert.ok(privManifest.counts.published > pubManifest.counts.published);
  assert.equal(privManifest.audited, true);
  assert.ok(r.stdout.includes('Private tree complete'), r.stdout);
});

test('--public-only skips the private tree entirely', async () => {
  const content = copyContent();
  const o = outArgs();
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest, '--public-only']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(path.join(o.out, 'index.html')));
  assert.ok(!fs.existsSync(o.priv), 'no private tree is created');
  assert.ok(!read(o.out, 'index.html').includes('/login'), 'static-only output has no dead login link');
  assert.ok(!fs.existsSync(o.privManifest), 'nor its manifest');
  const pubManifest = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
  assert.equal(pubManifest.includesPrivate, undefined);
  // --no-public-only (and =true) parse as the same boolean flag.
  const o2 = outArgs();
  const withPriv = await runBuild(['--content', content, '--out', o2.out, '--manifest', o2.manifest, '--no-public-only']);
  assert.equal(withPriv.status, 0, `${withPriv.stdout}\n${withPriv.stderr}`);
  assert.ok(fs.existsSync(path.join(o2.priv, 'posts/3e812dcb/index.html')), '--no-public-only builds the private tree');
});

test('publicOnly in the config is the same switch', async () => {
  const content = copyContent();
  const o = outArgs();
  const cfg = writeFile(tmpDir('nf-priv-cfg-'), 'site.config.mjs',
    `export default { url: 'https://example.com', siteName: 't', contentDir: ${JSON.stringify(content)}, outDir: ${JSON.stringify(o.out)},` +
      ` themeDir: 'themes/default', cacheDir: ${JSON.stringify(path.join(path.dirname(o.out), 'cache'))}, publicOnly: true, postPattern: '/posts/{abbrlink}' };\n`);
  const r = await runBuild(['--config', cfg, '--out', o.out, '--manifest', o.manifest]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(!fs.existsSync(o.priv));
  assert.ok(!read(o.out, 'index.html').includes('/login'), 'publicOnly config has no login chrome');
});

test('privateOutDir overlapping outDir is refused before anything is written', async () => {
  const content = copyContent();
  const o = outArgs();
  for (const bad of [o.out, path.join(o.out, 'private'), path.dirname(o.out)]) {
    const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest, '--private-out', bad]);
    assert.notEqual(r.status, 0, `${bad} should be refused`);
    assert.match(r.stderr, /privateOutDir .* must be separate from outDir/, r.stderr);
  }
  assert.ok(!fs.existsSync(o.out), 'nothing was created');
});

test('a symlinked privateOutDir cannot merge the two output trees', async () => {
  const content = copyContent();
  const o = outArgs();
  fs.mkdirSync(o.out, { recursive: true });
  fs.symlinkSync(o.out, o.priv, 'dir');
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /privateOutDir .* must be separate from outDir/);
  assert.ok(!fs.existsSync(path.join(o.out, 'posts/3e812dcb/index.html')), 'no private page reaches the public tree');
});

test('a private note without an abbrlink is pinned and its write-back reaches the public manifest', async () => {
  const content = copyContent();
  const accounts = path.join(content, 'private/accounts.md');
  fs.writeFileSync(accounts, fs.readFileSync(accounts, 'utf8').replace(/^abbrlink:.*\n/m, ''));
  const o = outArgs();
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(accounts, 'utf8'), /^abbrlink: "[0-9a-f]{8}"$/m, 'the private note is pinned');
  const pub = JSON.parse(fs.readFileSync(o.manifest, 'utf8'));
  assert.ok(pub.abbrlinkWrites.includes('private/accounts.md'), `public manifest carries the private write: ${JSON.stringify(pub.abbrlinkWrites)}`);
});

test('when no private content exists and no previous private tree, none is written', async () => {
  const content = tmpDir('nf-priv-onlypublic-');
  writeFile(content, 'hello.md', '---\ntitle: Hello\nabbrlink: "abcd1234"\n---\n\nBody.\n');
  const o = outArgs();
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(!fs.existsSync(o.priv));
  assert.match(r.stdout, /no private content/);
});

test('deleting the last private note removes the previous private tree and manifest', async () => {
  const content = copyContent();
  const o = outArgs();
  assert.equal((await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest])).status, 0);
  fs.rmSync(path.join(content, 'private'), { recursive: true });
  fs.rmSync(path.join(content, 'tech/private-refs.md'));
  fs.rmSync(path.join(content, 'articles/draft.md'));
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(!fs.existsSync(o.priv), `the deleted note is not left in the private tree: ${r.stdout}\n${r.stderr}`);
  assert.ok(!fs.existsSync(o.privManifest), 'nor in its manifest');
});

test('--public-only removes a stale private tree and its manifest from an earlier build', async () => {
  const content = copyContent();
  const o = outArgs();
  assert.equal((await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest])).status, 0);
  assert.ok(fs.existsSync(path.join(o.priv, 'posts/3e812dcb/index.html')));
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest, '--public-only']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(!fs.existsSync(o.priv), 'the stale private tree is gone');
  assert.ok(!fs.existsSync(o.privManifest), 'and its manifest');
  assert.ok(fs.existsSync(path.join(o.out, 'index.html')));
  // A directory that is not a previous build output is never deleted.
  const o2 = outArgs();
  fs.mkdirSync(o2.priv, { recursive: true });
  writeFile(o2.priv, 'keep.txt', 'not ours');
  const r2 = await runBuild(['--content', content, '--out', o2.out, '--manifest', o2.manifest, '--public-only']);
  assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
  assert.ok(fs.existsSync(path.join(o2.priv, 'keep.txt')), 'a foreign directory at privateOutDir is left alone');
});

test('the private manifest must not be the public manifest', async () => {
  const content = copyContent();
  const o = outArgs();
  const r = await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest, '--private-manifest', o.manifest]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /privateManifestFile .* must differ from manifestFile/);
});

test('a private page just turned public vanishes from a pre-existing private tree', async () => {
  const content = copyContent();
  const o = outArgs();
  assert.equal((await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest])).status, 0);
  assert.ok(fs.existsSync(path.join(o.priv, 'posts/3e812dcb/index.html')));
  // Seal only one leaf now: the journal under the sealed dir can't be reopened, so unseal the dir
  // and seal a single leaf instead.
  fs.writeFileSync(path.join(content, 'private/index.md'), '---\ntitle: Private notes\nabbrlink: "33ee67f2"\n---\n\nOpen now.\n');
  fs.writeFileSync(path.join(content, 'private/accounts.md'), fs.readFileSync(path.join(content, 'private/accounts.md'), 'utf8').replace('public: false', 'public: true'));
  fs.writeFileSync(path.join(content, 'private/journal.md'), fs.readFileSync(path.join(content, 'private/journal.md'), 'utf8').replace('public: true', 'public: false'));
  assert.equal((await runBuild(['--content', content, '--out', o.out, '--manifest', o.manifest])).status, 0);
  assert.ok(fs.existsSync(path.join(o.priv, 'posts/3e812dcb/index.html')), 'now public: still in the private tree');
  assert.ok(!read(o.priv, 'posts/3e812dcb/index.html').includes('post-private'), 'no longer badged private');
  assert.match(read(o.priv, 'posts/c0ea536a/index.html'), /post-private/);
});
