import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchIndex, splitSections } from '../src/render/search-index.ts';
import { attachBody, parseQuery, prepare, prepareIndex, rankPages } from '../themes/default/js/search-model.ts';
import { pinyinStream, pinyinInitials } from '../src/render/pinyin.ts';
import type { SearchBody, SearchDoc, SearchIndex } from '../src/render/search-index.ts';
import type { Page } from '../src/core/types.ts';

function note(over: Partial<Page> & { relPath: string; title: string }): Page {
  return {
    node: { children: [] } as never,
    abbrlink: 'abcd1234',
    href: '/posts/abcd1234',
    date: null,
    tags: [],
    description: null,
    html: '',
    toc: [],
    content: '',
    raw: '',
    data: {},
    ...over,
  } as Page;
}

function expand(index: SearchIndex, body: SearchBody | null): SearchDoc[] {
  const docs = prepareIndex(index);
  if (body) assert.ok(attachBody(docs, index.layout, body));
  return docs.map((row) => row.doc);
}

/** The documents the client sees: the core index and the body file expanded. */
function indexDocs(pages: Page[], opts: { dirsOf?: (p: Page) => string[] } = {}) {
  const { index, body } = buildSearchIndex(pages, opts);
  return expand(index, body);
}

test('sections split by h2/h3; anchors take the nearest ancestor with an id (pandoc section)', () => {
  const html =
    '<p>导语</p>' +
    '<section id="网络模式" class="level2"><h2>网络模式</h2><p>正文一</p></section>' +
    '<section id="端口" class="level2"><h2>端口发布</h2>' +
    '<section id="参数" class="level3"><h3>参数</h3><p>正文二</p></section></section>' +
    '<section id="尾部" class="level2"><h2>尾部</h2></section>';
  const secs = splitSections(html);
  assert.deepEqual(
    secs.map((s) => [s.level, s.id, s.heading]),
    [
      [0, '', ''],
      [2, '网络模式', '网络模式'],
      [2, '端口', '端口发布'],
      [3, '参数', '参数'],
      [2, '尾部', '尾部'],
    ],
  );
  assert.equal(secs[1].text, '正文一');
  assert.equal(secs[3].text, '正文二');
  assert.equal(secs[4].text, '', 'sections with only a heading are kept');
});

test('a heading with its own id wins', () => {
  const secs = splitSections('<section id="outer"><h2 id="inner">标题</h2></section>');
  assert.equal(secs[0].id, 'inner');
});

test('code text is searchable; SVG and scripts stay out of body text; image alt kept as text', () => {
  const html =
    '<h2 id="a">A</h2>' +
    '<pre><code>docker compose up -d</code></pre>' +
    '<svg><path d="M0 0 secret_path"/></svg>' +
    '<script>secret_script</script>' +
    '<p>看图 <img src="x.png" alt="架构图"> 结束</p>';
  const [sec] = splitSections(html);
  assert.ok(sec.text.includes('docker compose up -d'), 'code text is searchable');
  assert.ok(!sec.text.includes('secret_path'), sec.text);
  assert.ok(!sec.text.includes('secret_script'), sec.text);
  assert.ok(sec.text.includes('架构图'), sec.text);
});

test('index: the intro becomes its own entry, sections carry anchor URLs, duplicate anchors dedupe', () => {
  const p = note({
    relPath: '技术笔记/Docker',
    title: 'Docker 实践笔记',
    date: '2026-11-02T10:00:00+08:00',
    tags: ['docker', '运维'],
    description: '容器化相关的记录。',
    href: '/posts/abcd1234',
    html:
      '<p>导语正文</p>' +
      '<section id="常用操作"><h2>常用操作</h2><p>compose up</p></section>' +
      '<section id="重复"><h2>重复</h2><p>一</p></section>' +
      '<section id="重复"><h2>重复</h2><p>二</p></section>',
  });
  const docs = indexDocs([p], { dirsOf: () => ['技术笔记'] });
  assert.equal(docs.length, 3);
  assert.equal(docs[0].h, '');
  assert.equal(docs[0].f, 'Docker', 'filename = basename without .md');
  assert.equal(docs[0].u, '/posts/abcd1234');
  assert.match(docs[0].x, /容器化相关的记录/);
  assert.match(docs[0].x, /导语正文/);
  assert.equal(docs[0].d, '2026-11-02', 'date keeps only YYYY-MM-DD');
  assert.deepEqual(docs[0].g, ['docker', '运维']);
  assert.deepEqual(docs[0].p, ['技术笔记']);
  assert.equal(docs[1].u, '/posts/abcd1234#%E5%B8%B8%E7%94%A8%E6%93%8D%E4%BD%9C');
  assert.equal(docs[1].h, '常用操作');
});

test('index: the description joins the lead entry text, ahead of the body lead', () => {
  const p = note({
    relPath: '技术笔记/Docker',
    title: 'Docker 实践笔记',
    description: '容器化相关的记录。',
    href: '/posts/abcd1234',
    html: '<p>导语正文</p>',
  });
  const docs = indexDocs([p], { dirsOf: () => ['技术笔记'] });
  assert.equal(docs.length, 1);
  const order = ['容器化相关的记录', '导语正文'];
  const at = order.map((s) => {
    const i = docs[0].x.indexOf(s);
    assert.ok(i >= 0, `lead text is missing "${s}": ${docs[0].x}`);
    return i;
  });
  assert.ok(at[0] < at[1], 'the description precedes the body lead');
});

test('pages without an href stay out of the index', () => {
  const docs = indexDocs([note({ relPath: 'a', title: 'A', href: '' })]);
  assert.equal(docs.length, 0);
});

test('a long note is split into multiple entries with non-overlapping bodies', () => {
  const body = Array.from({ length: 30 }, (_, i) => `<section id="s${i}"><h2>小节 ${i}</h2><p>内容 ${i}</p></section>`).join('');
  const docs = indexDocs([note({ relPath: 'a', title: 'A', html: body })]);
  assert.equal(docs.length, 31);
  const seen = new Set(docs.map((d) => d.u));
  assert.equal(seen.size, docs.length, 'anchors must be unique');
});

test('a body-leading h1 that duplicates the title folds into the lead entry', () => {
  const p = note({
    relPath: 'a/Docker',
    title: 'Docker 实践笔记',
    html: '<h1 id="标题">Docker 实践笔记</h1><p>开篇导语</p>' +
      '<section id="s1"><h2>小节</h2><p>内容</p></section>',
  });
  const docs = indexDocs([p]);
  assert.equal(docs.length, 2);
  assert.equal(docs[0].h, '');
  assert.match(docs[0].x, /开篇导语/);
  assert.equal(docs[1].h, '小节');
});

test('a body-leading h1 that differs from the title stays its own anchored section', () => {
  const p = note({
    relPath: 'a/Deploy',
    title: '部署手册',
    html: '<h1 id="页面大标题">页面大标题</h1><p>开篇导语</p>',
  });
  const docs = indexDocs([p]);
  assert.equal(docs.length, 2);
  assert.equal(docs[1].h, '页面大标题');
  assert.ok(docs[1].u.endsWith('#%E9%A1%B5%E9%9D%A2%E5%A4%A7%E6%A0%87%E9%A2%98'), docs[1].u);
});

test('a heading with no text is not a section boundary', () => {
  const secs = splitSections('<h2><svg><path d="M0 0"/></svg></h2><p>正文</p><h2 id="b">有字</h2><p>后文</p>');
  assert.deepEqual(
    secs.map((s) => [s.level, s.heading]),
    [[0, ''], [2, '有字']],
  );
  assert.ok(secs[0].text.includes('正文'));
});

function sdoc(over: Partial<SearchDoc>): SearchDoc {
  return { u: '', t: '', f: '', h: '', p: [], g: [], d: '', x: '', ...over };
}

test('ranking tiers: title > section heading > tag > body-only', () => {
  const docs = [
    sdoc({ t: 'Docker 实践笔记', x: '引言', u: '/a' }),
    sdoc({ t: '部署手册', x: '', u: '/b' }),
    sdoc({ t: '部署手册', h: 'docker 安装', x: '步骤', u: '/b#安装' }),
    sdoc({ t: '运维杂记', g: ['docker'], x: '杂项', u: '/c' }),
    sdoc({ t: '回滚预案', x: '先降流量，docker 再换版本 docker docker docker docker docker', u: '/d' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('docker'));
  assert.deepEqual(
    ranked.map((p) => [p.pageDoc.doc.u, p.tier]),
    [['/a', 0], ['/b', 1], ['/c', 2], ['/d', 3]],
  );
});

test('a title covering the whole query outranks a partial title plus heading match', () => {
  const docs = [
    sdoc({ t: 'Docker 入门', x: '引言', u: '/b' }),
    sdoc({ t: 'Docker 入门', h: '安装', x: '内容', u: '/b#安装' }),
    sdoc({ t: 'Docker 安装指南', x: '引言', u: '/a' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('docker 安装'));
  assert.equal(ranked[0].pageDoc.doc.u, '/a');
  assert.equal(ranked[0].tier, 0);
  assert.equal(ranked[1].pageDoc.doc.u, '/b');
  assert.equal(ranked[1].tier, 1);
});

test('a title match outranks any number of body matches', () => {
  const docs = [
    sdoc({ t: '部署手册', x: 'docker docker docker docker docker docker docker docker', u: '/body' }),
    sdoc({ t: 'Docker 实践笔记', x: '一点引言', u: '/title' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('docker'));
  assert.equal(ranked[0].pageDoc.doc.u, '/title');
});

test('sections become rows only on their own matches; the page row is always the page doc', () => {
  const docs = [
    sdoc({ t: 'Docker 实践笔记', x: '引言', u: '/a' }),
    sdoc({ t: 'Docker 实践笔记', h: '安装', x: '安装 docker 的步骤', u: '/a#安装' }),
    sdoc({ t: 'Docker 实践笔记', h: '清理', x: '删除镜像', u: '/a#清理' }),
    sdoc({ t: '部署手册', x: '引言', u: '/b' }),
    sdoc({ t: '部署手册', h: '安装', x: 'docker 步骤', u: '/b#安装' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('docker'));
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].pageDoc.doc.u, '/a');
  assert.deepEqual(ranked[0].sections.map((s) => s.prep.doc.h), ['安装']);
  // /b qualifies only through its section body; the page row still points at the page doc
  assert.equal(ranked[1].pageDoc.doc.u, '/b');
  assert.equal(ranked[1].pageDoc.doc.h, '');
  assert.equal(ranked[1].sections.length, 1);
});

test('compact rescue: a CJK+Latin spacing mismatch still counts as a title match', () => {
  const docs = [
    sdoc({ t: '单用户 root 模式', x: '正文', u: '/a' }),
    sdoc({ t: '其他', h: '关于 root 模式', x: '', u: '/b#h' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('root模式'));
  assert.equal(ranked[0].tier, 0);
  assert.equal(ranked[0].pageDoc.doc.u, '/a');
  assert.equal(ranked[1].tier, 1);
});

test('every token must match somewhere in a doc', () => {
  const docs = [sdoc({ t: 'Docker 笔记', x: '只有 docker', u: '/a' })].map(prepare);
  assert.equal(rankPages(docs, parseQuery('docker compose')).length, 0);
});

test('tag mode: one row per page, sections never listed, content order kept', () => {
  const docs = [
    sdoc({ t: 'A', g: ['docker', 'ops'], u: '/a' }),
    sdoc({ t: 'A', h: '小节', g: ['docker'], x: '内容', u: '/a#sec' }),
    sdoc({ t: 'B', g: ['docker'], u: '/b' }),
    sdoc({ t: 'C', g: ['ops'], u: '/c' }),
  ].map(prepare);
  const ranked = rankPages(docs, parseQuery('#docker'));
  assert.deepEqual(ranked.map((p) => p.pageDoc.doc.u), ['/a', '/b']);
  assert.equal(ranked[0].sections.length, 0);
});

test('tag: narrows a keyword search to the notes carrying the tag', () => {
  const docs = [
    sdoc({ t: 'Deploy with Docker', g: ['docker', 'ops'], x: 'how to deploy', u: '/a' }),
    sdoc({ t: 'Deploy on a VPS', g: ['ops'], x: 'how to deploy', u: '/b' }),
    sdoc({ t: 'Docker notes', g: ['docker'], x: 'nothing about it here', u: '/c' }),
    sdoc({ t: 'Untagged', x: 'how to deploy', u: '/d' }),
  ].map(prepare);
  const hits = (tokens: string[], all = true): string[] => rankPages(docs, parseQuery(tokens.join(' ')), all).map((p) => p.pageDoc.doc.u);
  assert.deepEqual(hits(['deploy']), ['/a', '/b', '/d'], 'without a filter every note on the subject');
  assert.deepEqual(hits(['tag:docker', 'deploy']), ['/a'], 'the words must match inside the tag');
  assert.deepEqual(hits(['TAG:Docker']), ['/a', '/c'], 'tag: alone lists like # does, whatever its case');
  assert.deepEqual(hits(['tag:docker', 'tag:ops', 'deploy']), ['/a'], 'two filters must both hold');
  assert.deepEqual(hits(['tag:docker', 'vps']), [], 'a word missing from every tagged note finds nothing');
  assert.deepEqual(hits(['tag:docker', 'deploy', 'vps'], false), ['/a'], 'the any-word fallback applies to the words only');
  assert.deepEqual(hits(['tag:nosuchtag']), [], 'an unknown tag finds nothing');
  assert.deepEqual(rankPages(docs, parseQuery('tag:docker deploy'))[0].terms, ['deploy'], 'a filter is not a matched term');
});

test('splitSections skips link-card text: external og metadata is not search corpus', () => {
  const html =
    '<h2 id="s">节</h2>' +
    '<p class="link-card-row"><a class="link-card" href="https://a.io/x"><span class="lc-title">External Title Words</span><span class="lc-desc">og description text</span></a></p>' +
    '<p>本页自己的正文词汇。</p>';
  const s = splitSections(html);
  assert.ok(s.length >= 1);
  assert.ok(!s.some((x) => x.text.includes('External Title')), JSON.stringify(s));
  assert.ok(s.some((x) => x.text.includes('本页自己的正文词汇')));
});

test('index: the split files round-trip to the same documents as before, with the prose in the body file', () => {
  const many = Array.from({ length: 12 }, (_, i) =>
    note({
      relPath: `dir/note-${i}`,
      title: `Note ${i}`,
      tags: ['t', 'docker'],
      description: `lead ${i}`,
      href: `/posts/aa00${String(i).padStart(4, '0')}`,
      html: byteBody(i),
    }),
  );
  const { index, body } = buildSearchIndex(many);
  const docs = expand(index, body);
  assert.equal(docs.length, many.length * 5, 'one page row plus four sections each');

  // The core index carries no prose at all, and a page's metadata is written
  // once rather than repeated on every document.
  const rawIndex = JSON.stringify(index);
  assert.ok(!rawIndex.includes('prose body'), 'the core index must not carry section prose');
  assert.equal(rawIndex.split('"t":"Note 0"').length - 1, 1, 'a page title is stored once');

  // The body is a separate, larger file.
  assert.ok(JSON.stringify(body).length > rawIndex.length, 'the prose is the heavy half');

  // Before the body lands, titles and headings still name every hit — only
  // the snippets await it.
  const lean = expand(index, null);
  assert.deepEqual(lean.map((d) => [d.u, d.h]), docs.map((d) => [d.u, d.h]));
  assert.ok(lean.every((d) => d.x === ''), 'no prose before the body file loads');
});

test('index: a body from a different row layout never attaches, even with the same number of rows', () => {
  const a = note({ title: 'A', href: '/a', relPath: 'a', html: '<p>First</p>' });
  const b = note({ title: 'B', href: '/b', relPath: 'b', html: '<p>Second</p>' });
  const { index, body } = buildSearchIndex([a, b]);
  const docs = prepareIndex(index);
  assert.equal(attachBody(docs, index.layout, buildSearchIndex([b, a]).body), false);
  assert.throws(() => attachBody(docs, index.layout, { ...body, text: ['First'] }), /column/);
  assert.deepEqual(docs.map((row) => row.doc.x), ['', '']);
  const edited = buildSearchIndex([{ ...a, html: '<p>Changed</p>' }, b]);
  assert.deepEqual(edited.index, index);
  assert.ok(attachBody(docs, index.layout, edited.body));
  assert.deepEqual(docs.map((row) => row.doc.x), ['Changed', 'Second']);
});

test('index: unanchored headings keep their own prose, and body pinyin selects the matching section', () => {
  const { index, body } = buildSearchIndex([note({
    title: '手册', relPath: 'docker', tags: ['ops'],
    html: '<p>Intro</p><h2>配置</h2><p>梯度裁剪</p><h2 id="b">部署</h2><p>Other</p>',
  })]);
  const docs = prepareIndex(index);
  assert.ok(attachBody(docs, index.layout, body));
  assert.deepEqual(docs.map((r) => r.doc.x), ['Intro', '梯度裁剪', 'Other']);
  assert.equal(rankPages(docs, parseQuery('tidu'))[0].sections[0].prep.doc.h, '配置');
  for (const word of ['tidu', '梯度', 'intro', 'ops', 'docker']) {
    assert.equal(rankPages(docs, parseQuery(word, true)).length, 0, `titles exclude ${word}`);
  }
  for (const word of ['配置', 'peizhi', 'pz']) {
    const [hit] = rankPages(docs, parseQuery(`#ops ${word}`, true));
    assert.equal(hit.tier, 1);
    assert.equal(hit.sections[0].prep.doc.h, '配置');
  }
});

function byteBody(i: number): string {
  const pad = Array.from({ length: 20 }, (_, k) => `prose body ${i}-${k} 一段足够长的正文用来堆体积`).join(' ');
  return Array.from({ length: 4 }, (_, s) => `<section id="s${i}-${s}"><h2>Section ${i}-${s}</h2><p>${pad}</p></section>`).join('');
}

test('index: hanzi titles and headings gain pinyin fields; Latin-only text gains none', () => {
  const p = note({
    relPath: 'ai/梯度',
    title: '梯度裁剪',
    href: '/posts/aaaa0001',
    html: '<h2 id="s">决策树</h2><p>调度策略</p>',
  });
  const docs = indexDocs([p]);
  assert.equal(docs[0].y, 'TiDuCaiJian', 'title pinyin, syllable-cased');
  assert.equal(docs[0].i, 'TDCJ', 'title initials');
  assert.match(docs[1].b ?? '', /DiaoDu/, 'a section body prefix keeps pinyin');
  assert.equal(docs[1].s, 'JueCeShu');
  assert.equal(docs[1].i, 'JCS');

  const latin = note({ relPath: 'a/Docker', title: 'Docker notes', href: '/posts/bbbb0002', html: '<p>compose up</p>' });
  const d = indexDocs([latin])[0];
  assert.equal(d.y, undefined, 'a Latin title needs no pinyin field');
  assert.equal(d.b, undefined);

  // The page's lead prose (the intro before the first heading) rides the body
  // file's pinyin too, and expand() reattaches it to the lead document.
  const lead = note({ relPath: 'ai/lead', title: 'Lead', href: '/posts/cccc0003', html: '<p>梯度调度策略</p><h2 id="s">标题</h2><p>x</p>' });
  const { index, body } = buildSearchIndex([lead]);
  assert.match(expand(index, body)[0].b ?? '', /TiDuDiaoDu/, 'the lead document carries its body pinyin');
});

test('pinyin streams mark syllables: a polyphonic character carries its alternate reading', () => {
  assert.equal(pinyinStream('梯度'), 'TiDu');
  assert.equal(pinyinStream('银行'), 'YinXing|YinHang');
  assert.equal(pinyinStream('卡 grid'), 'Kagrid');
  assert.equal(pinyinInitials('梯度下降'), 'TDXJ');
  assert.equal(pinyinStream('Docker'), '');
});

test('pinyin matching: a Latin query finds the hanzi title/heading/body', () => {
  const docs = [
    sdoc({ t: '梯度下降', x: '内容', u: '/a', y: pinyinStream('梯度下降'), i: pinyinInitials('梯度下降') }),
    sdoc({ t: '训练细节', h: '梯度', x: '', u: '/b#gc', y: pinyinStream('训练细节'), i: pinyinInitials('训练细节'), s: pinyinStream('梯度') }),
    sdoc({ t: '其他笔记', x: '正文提到梯度', u: '/c', b: pinyinStream('正文提到梯度', 60, false) }),
  ].map(prepare);
  assert.deepEqual(rankPages(docs, parseQuery('tidu')).map((p) => p.pageDoc.doc.u), ['/a', '/b#gc', '/c']);
  assert.equal(rankPages(docs, parseQuery('tidu'))[0].tier, 0, 'a title hit is a title-tier hit');
  // Syllable boundaries: "idu" starts mid-syllable and must not hit.
  assert.equal(rankPages(docs, parseQuery('idu')).length, 0);
  // Initials: a run of capitals at syllable starts ("td" -> 梯度).
  assert.deepEqual(rankPages(docs, parseQuery('td')).map((p) => p.pageDoc.doc.u), ['/a']);
  // A single letter is not an initials query: Latin letters live in the text.
  assert.equal(rankPages([prepare(sdoc({ t: '梯度下降', x: '', u: '/d', i: pinyinInitials('梯度下降') }), 0)], parseQuery('x')).length, 0);
  // A body transliteration keeps body tier; it cannot outrank a heading match.
  const body = prepare(sdoc({ t: 'Docker 部署', x: '', u: '/e', b: pinyinStream('调度策略', 60, false) }), 0);
  const head = prepare(sdoc({ t: '其他笔记', h: '调度', x: '', u: '/f#dd', s: pinyinStream('调度') }), 1);
  const ranked = rankPages([body, head], parseQuery('diao'));
  assert.deepEqual(ranked.map((p) => p.pageDoc.doc.u), ['/f#dd', '/e']);
  assert.equal(ranked[0].tier, 1, 'a heading hit is name tier');
  assert.equal(ranked[1].tier, 3, 'a body hit stays body tier');
});

test('mixed query: a Latin token and a hanzi token both count, pinyin included', () => {
  const docs = [
    sdoc({ t: '卡 grid 布局', x: '', u: '/a', y: pinyinStream('卡 grid 布局'), i: pinyinInitials('卡 grid 布局') }),
    sdoc({ t: 'SGLang 调度', x: '', u: '/b', y: pinyinStream('SGLang 调度'), i: pinyinInitials('SGLang 调度') }),
  ].map(prepare);
  assert.deepEqual(rankPages(docs, parseQuery('kagrid')).map((p) => p.pageDoc.doc.u), ['/a']);
  assert.deepEqual(rankPages(docs, parseQuery('sglang 调度')).map((p) => p.pageDoc.doc.u), ['/b']);
});

test('all-words fallback: when AND finds nothing, OR ranks by how many words matched', () => {
  const docs = [
    sdoc({ t: 'SGLang 分布式', x: '', u: '/a' }),
    sdoc({ t: '调度策略', x: '', u: '/b' }),
    sdoc({ t: 'SGLang 调度', x: '', u: '/c' }),
    sdoc({ t: '无关笔记', x: 'lang 出现在正文', u: '/d' }),
  ].map(prepare);
  const query = parseQuery('sg lang trace');
  assert.equal(rankPages(docs, query).length, 0, 'AND: sg requires a "g" beyond "lang"');
  const or = rankPages(docs, query, false);
  assert.deepEqual(or.map((p) => [p.pageDoc.doc.u, p.terms.length]), [
    ['/a', 2],
    ['/c', 2],
    ['/d', 1],
  ]);
  assert.deepEqual(or[0].terms.sort(), ['lang', 'sg']);
  assert.ok(!or.some((p) => p.pageDoc.doc.u === '/b'), 'a doc matching no token stays out');
  assert.ok(or.every((p) => p.terms.length < query.words.length), 'no partial hit covers the whole query');
});

test('a single-word query never needs the fallback: a miss stays a miss', () => {
  const docs = [sdoc({ t: 'Docker 笔记', x: '', u: '/a' })].map(prepare);
  assert.equal(rankPages(docs, parseQuery('compose'), false).length, 0);
});
