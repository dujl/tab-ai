import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Manager } from '../src/core/manager.js';
import { renderMarkdown } from '../src/web/public/markdown.js';
import { MATHML_NS, renderMath } from '../src/web/public/math-render.js';
import { createDashboard } from '../src/web/server.js';

class DomNode {
  readonly children: DomNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  readonly classes = new Set<string>();
  readonly classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
  };

  constructor(
    readonly ownerDocument: DomDocument,
    readonly tag: string,
    readonly namespaceURI?: string,
    private text = '',
  ) {}

  get textContent(): string {
    return this.text + this.children.map((node) => node.textContent).join('');
  }

  set textContent(value: string) {
    this.text = value;
    this.children.length = 0;
  }

  set innerHTML(value: string) {
    assert.match(value, /^&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);$/i);
    this.textContent = value;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  addEventListener(name: string, handler: () => void) {
    this.listeners.set(name, handler);
  }

  append(...nodes: DomNode[]) {
    for (const node of nodes)
      this.children.push(...(node.tag === '#fragment' ? node.children : [node]));
  }

  replaceChildren(...nodes: DomNode[]) {
    this.textContent = '';
    this.append(...nodes);
  }
}

class DomDocument {
  createElement(tag: string) {
    return new DomNode(this, tag);
  }

  createElementNS(namespace: string, tag: string) {
    return new DomNode(this, tag, namespace);
  }

  createTextNode(text: string) {
    return new DomNode(this, '#text', undefined, text);
  }

  createDocumentFragment() {
    return new DomNode(this, '#fragment');
  }
}

function elements(root: DomNode, tag?: string): DomNode[] {
  return [root, ...root.children.flatMap((child) => elements(child))].filter(
    (node) => !node.tag.startsWith('#') && (!tag || node.tag === tag),
  );
}

function render(source: string, onCopyCode?: (tex: string) => void) {
  const root = new DomDocument().createElement('div');
  renderMarkdown(root as unknown as HTMLElement, source, { onCopyCode });
  assert.equal(root.classes.has('markdown-fallback'), false);
  return root;
}

function formula(source: string, display = false) {
  return renderMath(
    new DomDocument() as unknown as Document,
    source,
    display,
  ) as unknown as DomNode;
}

const estimatorDecomposition = String.raw`对样本量为 \(n\) 的独立观测，设估计量为 \(\hat\theta_n\)，真值为 \(\theta_0\)，在样本规模 \(n\) 下有均方误差分解：

\[
\mathbb E\big[|\hat\theta_n-\theta_0|^2\big]
=
\underbrace{|\theta-\theta_0|^2}_{\text{偏差平方}}
+
\underbrace{\frac{1-|\theta|^2}{n}}_{\text{有限样本方差}}
\]`;

test('display and inline MathML render decomposition formulas and copy the exact TeX', async () => {
  const copied: string[] = [];
  const root = render(estimatorDecomposition, (text) => copied.push(text));
  const inline = elements(root, 'span').filter((node) => node.classes.has('markdown-math-inline'));
  assert.deepEqual(
    inline.map((node) => node.attributes.get('data-tex')),
    ['n', String.raw`\hat\theta_n`, String.raw`\theta_0`, 'n'],
  );
  assert.equal(elements(root, 'math').length, 5);
  assert.equal(elements(root, 'h1').length, 0);
  assert.equal(elements(root, 'em').length, 0);
  const display = elements(root, 'div').find((node) => node.classes.has('markdown-math-block'))!;
  const rawTeX = estimatorDecomposition.slice(
    estimatorDecomposition.indexOf('\\[') + 2,
    estimatorDecomposition.lastIndexOf('\\]'),
  );
  assert.equal(display.attributes.get('data-tex'), rawTeX);
  assert.equal(display.children[0].classes.has('markdown-math-scroll'), true);
  const math = elements(display, 'math')[0];
  assert.equal(math.attributes.get('display'), 'block');
  assert.ok(elements(math).every((node) => node.namespaceURI === MATHML_NS));
  for (const text of ['𝔼', '=', '−']) assert.ok(math.textContent.includes(text), text);
  const labels = ['偏差平方', '有限样本方差'];
  const braces = elements(math, 'munder').filter((node) => node.children[0].tag === 'munder');
  assert.deepEqual(
    braces.map((node) => node.children[1].textContent),
    labels,
  );
  for (const brace of braces) assert.equal(brace.children[0].children[1].textContent, '⏟');
  assert.equal(elements(math, 'mfrac').length, 1);
  const subscript = elements(inline[1], 'msub')[0];
  assert.equal(subscript.children[0].tag, 'mover');
  assert.equal(subscript.children[1].textContent, 'n');
  assert.deepEqual(
    elements(render(String.raw`当 \(\theta=\theta_0\) 时。`), 'mo').map((node) => node.textContent),
    ['='],
  );

  const button = elements(display, 'button')[0];
  assert.equal(button.textContent, '复制 LaTeX');
  assert.equal(button.classes.has('math-copy'), true);
  assert.equal(button.attributes.get('type'), 'button');
  button.listeners.get('click')!();
  await Promise.resolve();
  assert.deepEqual(copied, [rawTeX]);
  assert.equal(button.textContent, '已复制');
});

test('display math interrupts paragraphs before Marked can form a Setext heading', () => {
  const root = render(estimatorDecomposition.replace('\n\n', '\n'));
  assert.equal(elements(root, 'p').length, 1);
  assert.equal(elements(root, 'h1').length, 0);
  assert.equal(elements(root, 'math').length, 5);
  assert.equal(elements(render('A real heading\n='), 'h1').length, 1);
});

test('display delimiters and standalone math environments render rows and columns', () => {
  const root = render(String.raw`  $$ \sqrt[3]{x} $$

$$
\sum_{i=1}^n \int_0^\infty \left( \frac{a}{b} \right)
$$

\begin{aligned}
x &= y \\[2pt]
z &= w
\end{aligned}

\begin{cases}
\mathcal{L} & x > 0 \\
\mathbf{x} & x \le 0
\end{cases}

\begin{bmatrix} a & b \\ c & d \end{bmatrix}`);
  assert.equal(elements(root, 'math').length, 5);
  assert.equal(elements(root, 'mroot')[0].children[1].textContent, '3');
  const sum = elements(root, 'munderover')[0];
  assert.equal(sum.children[0].textContent, '∑');
  assert.equal(sum.children[0].attributes.get('movablelimits'), 'true');
  assert.equal(elements(root, 'msubsup')[0].children[0].textContent, '∫');
  assert.ok(
    elements(root, 'mo').some(
      (node) => node.textContent === '(' && node.attributes.get('stretchy') === 'true',
    ),
  );
  assert.equal(elements(root, 'mfrac').length, 1);
  const tables = elements(root, 'mtable');
  assert.equal(tables.length, 3);
  for (const table of tables) {
    assert.deepEqual(
      table.children.map((row) => row.children.length),
      [2, 2],
    );
  }
  assert.deepEqual(
    elements(tables[0], 'mtd')
      .slice(0, 2)
      .map((node) => [...node.attributes.values()]),
    [['math-cell-r'], ['math-cell-l']],
  );
  assert.equal(tables[1].attributes.get('class'), 'math-cases');
  assert.ok(root.textContent.includes('ℒ'));
  assert.ok(root.textContent.includes('𝐱'));
  assert.ok(root.textContent.includes('[abcd]'));

  const nested = render(String.raw`\begin{equation*}
\begin{array}{lcr} x & y & z \end{array}
\end{equation*}`);
  assert.equal(elements(nested, 'mtable').length, 2);
  assert.equal(
    elements(render(String.raw`\begin{document} example \end{document}`), 'math').length,
    0,
  );
});

test('inline delimiters work anywhere in prose and leave Markdown code and currency intact', () => {
  const source = [
    'Variables $x + y_i$ are inline.',
    String.raw`Between \(x\) and \$1, see \[y\] or $$z$$.`,
    '$5, $10 to $20, $100-$200, $5 and $10, $99.50 or $100.00.',
    'echo $HOME and $USER or $HOME:$PATH; /tmp and tmp; /opt/bin:/usr/bin.',
    String.raw`Escaped \$x$ and \\$y$ and literal \\(z\\).`,
    'A code span ' + '\u0060$x+y$\u0060' + ' and a potential math opener $a \u0060b\u0060 c$.',
    'A blank-line break $a\n\nb$.',
    '\u0060\u0060\u0060tex\n$z$ \\[a = b\\]\n\u0060\u0060\u0060',
  ].join('\n\n');
  const root = render(source);
  assert.deepEqual(
    elements(root, 'math').map((node) => [node.attributes.get('display'), node.textContent]),
    [
      ['inline', 'x+yi'],
      ['inline', 'x'],
      ['block', 'y'],
      ['block', 'z'],
    ],
  );
  assert.ok(root.textContent.includes('$10 to $20, $100-$200'));
  assert.ok(root.textContent.includes('echo $HOME and $USER or $HOME:$PATH'));
  assert.ok(root.textContent.includes('Escaped $x$ and \\$y$'));
  assert.equal(elements(root, 'code')[0].textContent, '$x+y$');
  assert.equal(elements(root, 'pre')[0].textContent, '$z$ \\[a = b\\]');
});

test('incomplete streamed delimiters leave their content in Markdown', () => {
  const source =
    String.raw`Incomplete \[ \frac{a` +
    '\n\nUnfinished $x + y' +
    String.raw`

Also \(x + z`;
  const root = render(source);
  assert.equal(elements(root, 'math').length, 0);
  assert.match(root.textContent, /\[ \\frac\{a/);
  assert.match(root.textContent, /\$x \+ y/);
  assert.match(root.textContent, /\(x \+ z/);
});

test('scripts, accents, annotations, and operator limit placement follow TeX arguments', () => {
  const math = formula(
    String.raw`x_i^2 x^2_i \hat\phi_B \bar x' x'' x'''
\underbrace{x}^{u} \underbrace{x} \overbrace{x}^{v} \underset{a}{b} \overset{c}{d} \stackrel{!}{=}
\arg\min_x \operatorname*{argmax}_{x} \sum\nolimits_i^n \int\limits_0^1
\bigl( \frac12 \Bigr) \left. x \middle\Vert y \right\rceil`,
    true,
  );
  assert.equal(math.tag, 'math');
  assert.deepEqual(
    elements(math, 'msubsup').map((node) => node.textContent),
    ['xi2', 'xi2', '∑in'],
  );
  assert.deepEqual(
    elements(math, 'msup').map((node) => node.children[1].textContent),
    ['′', '″', '‴', 'u'],
  );
  assert.ok(elements(math, 'munder').some((node) => node.textContent === 'arg minx'));
  assert.ok(elements(math, 'munder').some((node) => node.textContent === 'argmaxx'));
  assert.ok(
    elements(math, 'mover').some(
      (node) => node.textContent === 'x⏞v' && node.children[0].tag === 'mover',
    ),
  );
  assert.equal(
    elements(math, 'munderover')[0].children[0].attributes.get('movablelimits'),
    'false',
  );
  assert.deepEqual(
    elements(math, 'mo')
      .filter((node) => node.attributes.has('minsize'))
      .map((node) => node.attributes.get('minsize')),
    ['1.2em', '1.8em'],
  );
  assert.ok(
    elements(math, 'mo').some(
      (node) => node.textContent === '‖' && node.attributes.get('form') === 'infix',
    ),
  );
});

test('Unicode alphabets, text variants and decorators use MathML Core nodes', () => {
  const math =
    formula(String.raw`\mathbb E\mathbb{RNZQCPH} \mathcal L \mathfrak{CH} \mathsf{x1} \mathtt{x2}
\mathbf{\alpha x} \bm{\varphi} \boldsymbol x \mathrm{d} \mathit{h}
\text{多字 测试} \textrm{normal} \textbf{B} \textit{I} \texttt{T} \mbox{M} \hbox{H}
\binom{n}{k} \boxed{\phantom{x}} \tag{3}\label{test}\nonumber\notag \quad \displaystyle y`);
  assert.match(math.textContent, /𝔼ℝℕℤℚℂℙℍℒℭℌ𝗑𝟣𝚡𝟸𝛂𝐱𝝋𝒙dℎ/);
  assert.deepEqual(
    elements(math, 'mtext').map((node) => node.textContent),
    ['多字 测试', 'normal', '𝐁', '𝐼', '𝚃', 'M', 'H'],
  );
  for (const node of elements(math, 'mi'))
    assert.ok([undefined, 'normal'].includes(node.attributes.get('mathvariant')));
  assert.equal(elements(math, 'mfrac')[0].attributes.get('linethickness'), '0');
  assert.ok(elements(math).some((node) => node.attributes.get('class') === 'math-boxed'));
  assert.equal(elements(math, 'mphantom').length, 1);
  assert.ok(math.textContent.endsWith('(3)y'));
});

test('MathML construction uses the fake DOM fallback and respects input, depth, and node limits', () => {
  const doc = new DomDocument();
  Object.defineProperty(doc, 'createElementNS', { value: undefined });
  const math = renderMath(doc as unknown as Document, 'x', true) as unknown as DomNode;
  assert.equal(math.tag, 'math');
  assert.equal(math.namespaceURI, undefined);
  for (const tex of [
    'x'.repeat(20_001),
    '{'.repeat(65) + 'x' + '}'.repeat(65),
    'x'.repeat(2600),
    String.raw`\frac{x}`,
  ]) {
    const fallback = formula(tex);
    assert.equal(fallback.tag, 'code');
    assert.equal(fallback.classes.has('markdown-math-fallback'), true);
    assert.equal(fallback.textContent, tex);
  }
});

test('HTML and unknown TeX commands in math never create active elements or attributes', () => {
  const root = render(String.raw`\[\text{<script>alert(1)</script><img onerror=alert(1)>}\]

\(\href{javascript:alert(1)}{click}\)`);
  assert.equal(elements(root, 'math').length, 1);
  assert.equal(
    elements(root, 'mtext')[0].textContent,
    '<script>alert(1)</script><img onerror=alert(1)>',
  );
  assert.equal(
    elements(root, 'code')[0].textContent,
    String.raw`\href{javascript:alert(1)}{click}`,
  );
  for (const node of elements(root)) {
    assert.ok(!['script', 'img', 'a', 'style'].includes(node.tag));
    for (const attr of node.attributes.keys())
      assert.doesNotMatch(attr, /^(?:style|href|src|on\w+)$/i);
  }
});

test('dashboard serves MathML renderer as a local ESM asset under strict CSP', async () => {
  const manager = { config: {} } as Manager;
  const server = createDashboard(manager, 'token');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const response = await fetch(base + '/math-render.js');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/javascript\b/);
    const csp = response.headers
      .get('content-security-policy')
      ?.split(';')
      .map((rule) => rule.trim());
    assert.ok(csp?.includes("style-src 'self'"));
    assert.ok(csp?.includes("script-src 'self'"));
    assert.match(await response.text(), /export function renderMath/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
