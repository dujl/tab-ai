import { test } from 'node:test';
import assert from 'node:assert/strict';

// A small DOM fixture exercises the renderer's actual node tree and click handlers.
// Entity decoding is the only HTML parsing used by the renderer; browser behavior
// is also checked with Chromium independently of this fixture.
class DomNode {
  childNodes: DomNode[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event: any) => void)[]>();
  classes = new Set<string>();
  classList = {
    add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
    remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)),
    contains: (name: string) => this.classes.has(name),
  };
  constructor(
    readonly ownerDocument: DomDocument,
    readonly tagName = '',
    private text = '',
  ) {}
  get textContent(): string {
    return this.tagName === '#text'
      ? this.text
      : this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = [this.ownerDocument.createTextNode(value)];
  }
  get value() {
    return this.textContent;
  }
  set innerHTML(value: string) {
    assert.match(value, /^&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);$/i);
    const entities: Record<string, string> = {
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      colon: ':',
      Tab: '\t',
      NewLine: '\n',
      nbsp: '\u00a0',
    };
    const entity = value.slice(1, -1);
    this.textContent = entity.startsWith('#')
      ? String.fromCodePoint(
          entity[1].toLowerCase() === 'x'
            ? parseInt(entity.slice(2), 16)
            : parseInt(entity.slice(1), 10),
        )
      : (entities[entity] ?? value);
  }
  append(...nodes: (DomNode | string)[]) {
    for (const node of nodes) {
      if (typeof node === 'string') this.childNodes.push(this.ownerDocument.createTextNode(node));
      else if (node.tagName === '#fragment') this.childNodes.push(...node.childNodes);
      else this.childNodes.push(node);
    }
  }
  replaceChildren(...nodes: (DomNode | string)[]) {
    this.childNodes = [];
    this.append(...nodes);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(name: string, callback: (event: any) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), callback]);
  }
  click() {
    const event = {
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
    for (const handler of this.listeners.get('click') ?? []) handler(event);
    return event;
  }
}
class DomDocument {
  createElement(tag: string) {
    return new DomNode(this, tag);
  }
  createTextNode(text: string) {
    return new DomNode(this, '#text', text);
  }
  createDocumentFragment() {
    return new DomNode(this, '#fragment');
  }
}
function elements(node: DomNode, tag?: string): DomNode[] {
  return node.childNodes.flatMap((child) => [
    ...(child.tagName !== '#text' && (!tag || child.tagName === tag) ? [child] : []),
    ...elements(child, tag),
  ]);
}
async function render(text: string, options = {}) {
  let module;
  try {
    module = await import(new URL('../src/web/public/markdown.js', import.meta.url).href);
  } catch (error: any) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') assert.fail('Markdown renderer is not implemented');
    throw error;
  }
  const root = new DomDocument().createElement('div');
  assert.equal(module.renderMarkdown(root, text, options), root);
  return root;
}

test('Markdown replies render headings, emphasis, code spans, and decoded text as DOM nodes', async () => {
  const root = await render(
    '# 工作进展\n\n**完成**、*复核*、~~旧结论~~ 与 `a < b &amp;`。\n\n&amp; &lt;em&gt; \\*literal\\*',
  );
  assert.equal(elements(root, 'h1')[0].textContent, '工作进展');
  assert.equal(elements(root, 'strong')[0].textContent, '完成');
  assert.equal(elements(root, 'em')[0].textContent, '复核');
  assert.equal(elements(root, 'del')[0].textContent, '旧结论');
  assert.equal(elements(root, 'code')[0].textContent, 'a < b &amp;');
  assert.ok(root.textContent.includes('& <em> *literal*'));
  assert.equal(elements(root, 'p').length, 2);
  assert.equal(root.classList.contains('markdown-body'), true);
});

test('Markdown replies render nested lists, ordered starts, quotes, and GFM task markers', async () => {
  const root = await render(
    '3. 第三项\n4. 第四项\n\n- 父项\n  - **子项**\n- [x] 已复核\n- [ ] 待复核\n\n> 引用\n>\n> 第二段\n\n---',
  );
  assert.equal(elements(root, 'ol')[0].getAttribute('start'), '3');
  assert.equal(elements(root, 'ul').length, 2);
  assert.equal(elements(root, 'li').length, 6);
  assert.equal(elements(root, 'strong')[0].textContent, '子项');
  assert.equal(elements(root, 'blockquote').length, 1);
  assert.equal(elements(root, 'hr').length, 1);
  const markers = elements(root).filter((node) => node.classList.contains('markdown-task-check'));
  assert.deepEqual(
    markers.map((node) => node.getAttribute('aria-label')),
    ['已完成', '未完成'],
  );
});

test('code blocks and GFM tables preserve text and render semantic cells', async () => {
  const root = await render(
    '```js\n<script>literal()</script>\n  a & b\n```\n\n| 项目 | 结果 |\n| :--- | ---: |\n| **测试** | `PASS` |\n| a \\| b | 2 |',
  );
  assert.equal(elements(root, 'pre').length, 1);
  assert.equal(
    elements(elements(root, 'pre')[0], 'code')[0].textContent,
    '<script>literal()</script>\n  a & b',
  );
  assert.equal(elements(root, 'script').length, 0);
  assert.equal(elements(root, 'table').length, 1);
  assert.equal(elements(root, 'th').length, 2);
  assert.equal(elements(root, 'th')[0].getAttribute('scope'), 'col');
  assert.equal(elements(root, 'th')[0].getAttribute('align'), 'left');
  assert.equal(elements(root, 'th')[1].getAttribute('align'), 'right');
  assert.equal(elements(root, 'td')[2].textContent, 'a | b');
  assert.ok(elements(root).some((node) => node.classList.contains('markdown-table-scroll')));
});

test('HTTP(S) links are clickable and unsafe schemes never receive anchors', async () => {
  const root = await render(
    '[文档](https://example.com/docs?a=1&amp;b=2 "说明")\n\nhttps://example.com/plain\n\n' +
      '[bad](javascript:alert%281%29) [encoded](jav&#x61;script:alert%281%29) ' +
      '[entity](javascript&colon;alert%281%29) [data](data:text/html,evil) ' +
      '[vb](vbscript:evil) [remote](//evil.example/path) [mail](mailto:x@example.com) ' +
      '[control](java&#10;script:evil) [relative](#fragment)',
  );
  const links = elements(root, 'a');
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute('href'), 'https://example.com/docs?a=1&b=2');
  assert.equal(links[0].getAttribute('title'), '说明');
  for (const link of links) {
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(link.getAttribute('referrerpolicy'), 'no-referrer');
  }
  for (const label of [
    'bad',
    'encoded',
    'entity',
    'data',
    'vb',
    'remote',
    'mail',
    'control',
    'relative',
  ])
    assert.ok(root.textContent.includes(label));
});

test('local file links delegate to the caller without navigating or loading resources', async () => {
  const calls: { path: string; line?: number }[] = [];
  const source =
    '[app.js](/workspace/sample-project/src/web/public/app.js:337) [测试](./test/a.test.ts:12)';
  const root = await render(source, {
    onFileLink: (file: { path: string; line?: number }) => calls.push(file),
  });
  const links = elements(root, 'a');
  assert.equal(links.length, 2);
  assert.equal(
    links[0].getAttribute('data-file-path'),
    '/workspace/sample-project/src/web/public/app.js',
  );
  assert.equal(links[0].getAttribute('data-file-line'), '337');
  assert.equal(
    links[0].getAttribute('title'),
    '/workspace/sample-project/src/web/public/app.js:337',
  );
  assert.equal(links[0].getAttribute('href'), '#');
  const event = links[0].click();
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
  links[1].click();
  assert.deepEqual(calls, [
    { path: '/workspace/sample-project/src/web/public/app.js', line: 337 },
    { path: './test/a.test.ts', line: 12 },
  ]);
  const passive = await render(source);
  assert.equal(elements(passive, 'a').length, 0);
  assert.equal(passive.textContent, 'app.js 测试');
});

test('local file URIs delegate decoded paths and line references without direct navigation', async () => {
  const calls: { path: string; line?: number }[] = [];
  const source =
    '[colon](file:///workspace/sample-project/src/app.ts:12) ' +
    '[fragment](file:///workspace/sample-project/src/app.ts#L27) ' +
    '[localhost](file://LOCALHOST/opt/My%20Project/app.ts#L3) ' +
    '[plain](file:///workspace/sample-project/README.md)';
  const root = await render(source, {
    onFileLink: (file: { path: string; line?: number }) => calls.push(file),
  });
  const links = elements(root, 'a');
  assert.equal(links.length, 4);
  for (const link of links) {
    assert.equal(link.getAttribute('href'), '#');
    const event = link.click();
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.propagationStopped, true);
  }
  assert.deepEqual(calls, [
    { path: '/workspace/sample-project/src/app.ts', line: 12 },
    { path: '/workspace/sample-project/src/app.ts', line: 27 },
    { path: '/opt/My Project/app.ts', line: 3 },
    { path: '/workspace/sample-project/README.md' },
  ]);
  assert.equal(links[2].getAttribute('data-file-path'), '/opt/My Project/app.ts');
  assert.equal(links[2].getAttribute('data-file-line'), '3');
  const passive = await render(source);
  assert.equal(elements(passive, 'a').length, 0);
  assert.equal(passive.textContent, 'colon fragment localhost plain');
});

test('sandbox local URIs and line ranges delegate safely while malformed sandbox URIs stay text', async () => {
  const calls: { path: string; line?: number }[] = [];
  const source =
    '[clip](sandbox:/mnt/data/01-comparison.mp4) ' +
    '[triple](sandbox:///mnt/data/report.md#L10-L20) ' +
    '[range](file:///opt/app.ts#L5-L12) ' +
    '[relrange](./src/a.ts#L7-L9) ' +
    '[badhost](sandbox://evil.example/a.mp4) ' +
    '[badrel](sandbox:relative/a.mp4) ' +
    '[badquery](sandbox:/mnt/data/a.mp4?x=1) ' +
    '[badhash](sandbox:/mnt/data/a.mp4#section)';
  const root = await render(source, {
    onFileLink: (file: { path: string; line?: number }) => calls.push(file),
  });
  const links = elements(root, 'a');
  assert.equal(links.length, 4);
  links.forEach((link) => link.click());
  assert.deepEqual(calls, [
    { path: '/mnt/data/01-comparison.mp4' },
    { path: '/mnt/data/report.md', line: 10 },
    { path: '/opt/app.ts', line: 5 },
    { path: './src/a.ts', line: 7 },
  ]);
});

test('remote or malformed file URIs remain noninteractive text', async () => {
  const rejected = [
    'file://evil.example/opt/app.ts:12',
    'file://127.0.0.1/opt/app.ts',
    'file://localhost.evil.example/opt/app.ts',
    'file://localhost./opt/app.ts',
    'file://localhost:80/opt/app.ts',
    'file://user@localhost/opt/app.ts',
    'file://user:secret@localhost/opt/app.ts',
    'file://local%68ost/opt/app.ts',
    'file:///opt/app.ts?download=1',
    'file:///opt/app.ts?',
    'file:///opt/app.ts?x=1#L12',
    'file:///opt/app%ZZ.ts',
    'file:///opt/app%C0%AF.ts',
    'file:///opt/app%00.ts',
    'file:///opt/app.ts#section',
    'file:///opt/app.ts#',
    'file:///opt/app.ts#L0',
    'file:///opt/app.ts#L%31%32',
    'file:///opt/app.ts#L12-extra',
    'file:///opt/app.ts:12#L13',
    'file:///opt/app.ts:9007199254740992',
    'file:////evil.example/path',
    'file:///%2F%2Fevil.example/path',
    'file:///opt/%5Cevil.ts',
    'file:/opt/app.ts',
    'file:relative/app.ts',
    'f%69le:///opt/app.ts',
  ];
  const calls: { path: string; line?: number }[] = [];
  const source = rejected.map((uri, index) => `[rejected-${index}](${uri})`).join(' ');
  const root = await render(source, {
    onFileLink: (file: { path: string; line?: number }) => calls.push(file),
  });
  assert.equal(elements(root, 'a').length, 0);
  assert.deepEqual(calls, []);
  rejected.forEach((_, index) => assert.ok(root.textContent.includes(`rejected-${index}`)));
  for (const node of elements(root)) {
    assert.equal(node.getAttribute('src'), null);
    assert.equal(node.getAttribute('href'), null);
  }
});

test('raw HTML and Markdown images remain harmless readable text without resource elements', async () => {
  const source =
    '<script>alert(1)</script>\n\n<img src="https://evil.example/a" onerror="alert(2)">\n\n' +
    '<a href="javascript:evil" onclick="evil()">raw link</a>\n\n![架构图](https://evil.example/image.png)';
  const root = await render(source);
  assert.ok(root.textContent.includes('<script>alert(1)</script>'));
  assert.ok(root.textContent.includes('onerror="alert(2)"'));
  assert.ok(root.textContent.includes('架构图'));
  for (const tag of ['script', 'img', 'iframe', 'a', 'style', 'svg'])
    assert.equal(elements(root, tag).length, 0);
  for (const node of elements(root))
    assert.ok([...node.attributes.keys()].every((attribute) => !/^on/i.test(attribute)));
});

test('encoded local destinations cannot bypass protocol or path validation', async () => {
  const calls: { path: string; line?: number }[] = [];
  const root = await render(
    '[readme](README.md:8) [named](</opt/My Project/readme.md#L9>) ' +
      '[network](%2F%2Fevil.example/file) [control](/src/evil%0Afile.ts) ' +
      '[scheme](javascript%3Aalert%281%29) [backslash](/%5Cevil.example/file) ' +
      '[overflow](/src/app.js:9007199254740992) [file](file://remote.example/src/app.js)',
    { onFileLink: (file: { path: string; line?: number }) => calls.push(file) },
  );
  const links = elements(root, 'a');
  assert.equal(links.length, 2);
  links.forEach((link) => link.click());
  assert.deepEqual(calls, [
    { path: 'README.md', line: 8 },
    { path: '/opt/My Project/readme.md', line: 9 },
  ]);
});

test('long Markdown falls back to complete literal text instead of blocking or truncating a reply', async () => {
  const source = '**原始内容** ' + 'x'.repeat(200_000) + '\nEND';
  const root = await render(source);
  assert.equal(root.textContent, source);
  assert.equal(elements(root, 'strong').length, 0);
  assert.equal(root.classList.contains('markdown-fallback'), true);
});

test('deeply nested or excessively fragmented Markdown falls back without losing the source', async () => {
  for (const source of ['> '.repeat(40) + '深层引用', '**x** '.repeat(12_000)]) {
    const root = await render(source);
    assert.equal(root.textContent, source);
    assert.equal(root.classList.contains('markdown-fallback'), true);
  }
});

test('re-rendering replaces only the target contents and handles empty replies', async () => {
  const { renderMarkdown } = await import(
    new URL('../src/web/public/markdown.js', import.meta.url).href
  );
  const document = new DomDocument();
  const outside = document.createElement('button');
  outside.textContent = '保持焦点';
  const root = document.createElement('div');
  root.textContent = '旧回复';
  renderMarkdown(root, '**新回复**');
  assert.equal(root.textContent, '新回复');
  assert.equal(outside.textContent, '保持焦点');
  renderMarkdown(root, '');
  assert.equal(root.childNodes.length, 0);
});
