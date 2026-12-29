export const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

const MAX_INPUT = 20_000;
const MAX_DEPTH = 64;
const MAX_NODES = 5_000;

const ENVIRONMENTS = new Set(
  'matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix cases dcases aligned align align* gather gather* equation equation* split multline multline* array'.split(
    ' ',
  ),
);

/** @param {string} name */
export function isMathEnvironment(name) {
  return ENVIRONMENTS.has(name);
}

const GREEK_GLYPHS = [...'αβγδϵζηθικλμνξοπρστυϕχψωεϑϖϱςφϰΓΔΘΛΞΠΣΥΦΨΩΑΒΕΖΗΙΚΜΝΟΡΤΧ'];
const GREEK = Object.fromEntries(
  'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega varepsilon vartheta varpi varrho varsigma varphi varkappa Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega Alpha Beta Epsilon Zeta Eta Iota Kappa Mu Nu Omicron Rho Tau Chi'
    .split(' ')
    .map((name, index) => [name, GREEK_GLYPHS[index]]),
);

const ORDINARY_SYMBOLS = {
  partial: '∂',
  nabla: '∇',
  infty: '∞',
  emptyset: '∅',
  varnothing: '∅',
  aleph: 'ℵ',
  hbar: 'ℏ',
  hslash: 'ℏ',
  ell: 'ℓ',
  wp: '℘',
  imath: 'ı',
  jmath: 'ȷ',
  Re: 'ℜ',
  Im: 'ℑ',
  top: '⊤',
  bot: '⊥',
  angle: '∠',
  triangle: '△',
  square: '□',
};

const OPERATORS = {
  pm: '±',
  mp: '∓',
  times: '×',
  div: '÷',
  cdot: '⋅',
  ast: '∗',
  star: '⋆',
  circ: '∘',
  bullet: '∙',
  oplus: '⊕',
  ominus: '⊖',
  otimes: '⊗',
  oslash: '⊘',
  odot: '⊙',
  cap: '∩',
  cup: '∪',
  setminus: '∖',
  smallsetminus: '∖',
  uplus: '⊎',
  wedge: '∧',
  land: '∧',
  vee: '∨',
  lor: '∨',
  neg: '¬',
  lnot: '¬',
  xor: '⊻',
  le: '≤',
  leq: '≤',
  leqslant: '⩽',
  ge: '≥',
  geq: '≥',
  geqslant: '⩾',
  lt: '<',
  gt: '>',
  ll: '≪',
  gg: '≫',
  ne: '≠',
  neq: '≠',
  equiv: '≡',
  approx: '≈',
  simeq: '≃',
  sim: '∼',
  cong: '≅',
  asymp: '≍',
  propto: '∝',
  doteq: '≐',
  triangleq: '≜',
  coloneqq: '≔',
  eqqcolon: '≕',
  lesssim: '≲',
  gtrsim: '≳',
  dagger: '†',
  ddagger: '‡',
  in: '∈',
  notin: '∉',
  ni: '∋',
  owns: '∋',
  subset: '⊂',
  supset: '⊃',
  subseteq: '⊆',
  supseteq: '⊇',
  notsubset: '⊄',
  nsubseteq: '⊈',
  nsupseteq: '⊉',
  subsetneq: '⊊',
  supsetneq: '⊋',
  sqsubset: '⊏',
  sqsupset: '⊐',
  sqsubseteq: '⊑',
  sqsupseteq: '⊒',
  sqcup: '⊔',
  sqcap: '⊓',
  prec: '≺',
  succ: '≻',
  preceq: '⪯',
  succeq: '⪰',
  mid: '∣',
  nmid: '∤',
  parallel: '∥',
  nparallel: '∦',
  perp: '⊥',
  implies: '⇒',
  impliedby: '⇐',
  iff: '⇔',
  to: '→',
  gets: '←',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  mapsto: '↦',
  longrightarrow: '⟶',
  longleftarrow: '⟵',
  longleftrightarrow: '⟷',
  longmapsto: '⟼',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  Longrightarrow: '⟹',
  Longleftarrow: '⟸',
  Longleftrightarrow: '⟺',
  hookrightarrow: '↪',
  hookleftarrow: '↩',
  uparrow: '↑',
  downarrow: '↓',
  updownarrow: '↕',
  Uparrow: '⇑',
  Downarrow: '⇓',
  Updownarrow: '⇕',
  nearrow: '↗',
  searrow: '↘',
  swarrow: '↙',
  nwarrow: '↖',
  forall: '∀',
  exists: '∃',
  nexists: '∄',
  therefore: '∴',
  because: '∵',
  prime: '′',
  degree: '°',
  dots: '…',
  ldots: '…',
  cdots: '⋯',
  vdots: '⋮',
  ddots: '⋱',
};

const LARGE_OPERATORS = {
  sum: '∑',
  prod: '∏',
  coprod: '∐',
  bigcup: '⋃',
  bigcap: '⋂',
  bigoplus: '⨁',
  bigotimes: '⨂',
  bigsqcup: '⨆',
  bigvee: '⋁',
  bigwedge: '⋀',
  bigodot: '⨀',
};
const INTEGRALS = { int: '∫', iint: '∬', iiint: '∭', oint: '∮' };
const LIMIT_NAMES = new Map([
  ['lim', 'lim'],
  ['limsup', 'lim sup'],
  ['liminf', 'lim inf'],
  ['sup', 'sup'],
  ['inf', 'inf'],
  ['max', 'max'],
  ['min', 'min'],
]);
const FUNCTIONS = new Set(
  'sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp arg det tr diag rank sign sgn softmax gcd Pr dim ker hom deg erf mod'.split(
    ' ',
  ),
);

const DELIMITERS = new Map([
  ...[...'()[]{}|/'].map((char) => /** @type {[string, string]} */ ([char, char])),
  ['.', ''],
  ['\\{', '{'],
  ['\\}', '}'],
  ['\\lbrace', '{'],
  ['\\rbrace', '}'],
  ['\\lbrack', '['],
  ['\\rbrack', ']'],
  ['\\vert', '|'],
  ['\\lvert', '|'],
  ['\\rvert', '|'],
  ['\\|', '‖'],
  ['\\Vert', '‖'],
  ['\\lVert', '‖'],
  ['\\rVert', '‖'],
  ['\\langle', '⟨'],
  ['\\rangle', '⟩'],
  ['\\lfloor', '⌊'],
  ['\\rfloor', '⌋'],
  ['\\lceil', '⌈'],
  ['\\rceil', '⌉'],
  ['\\backslash', '\\'],
  ['\\uparrow', '↑'],
  ['\\downarrow', '↓'],
  ['\\updownarrow', '↕'],
  ['\\Uparrow', '⇑'],
  ['\\Downarrow', '⇓'],
  ['\\Updownarrow', '⇕'],
]);
const ENVIRONMENT_FENCES = {
  pmatrix: '()',
  bmatrix: '[]',
  Bmatrix: '{}',
  vmatrix: '||',
  Vmatrix: '‖‖',
  cases: '{',
  dcases: '{',
};
const DELIMITER_SIZES = { big: '1.2em', Big: '1.8em', bigg: '2.4em', Bigg: '3em' };
const ACCENTS = {
  hat: '^',
  widehat: '^',
  bar: '¯',
  overline: '¯',
  tilde: '~',
  widetilde: '~',
  vec: '→',
  dot: '˙',
  ddot: '¨',
  check: 'ˇ',
  breve: '˘',
  acute: '´',
  grave: '`',
  underline: '_',
};
const WIDE_ACCENTS = new Set(['widehat', 'overline', 'widetilde', 'vec', 'underline']);
const SPACES = {
  ',': '0.167em',
  ':': '0.222em',
  '>': '0.222em',
  ';': '0.278em',
  ' ': '0.333em',
  quad: '1em',
  qquad: '2em',
  enspace: '0.5em',
};
const STYLES = {
  displaystyle: { displaystyle: 'true', scriptlevel: '0' },
  textstyle: { displaystyle: 'false', scriptlevel: '0' },
  scriptstyle: { displaystyle: 'false', scriptlevel: '1' },
  scriptscriptstyle: { displaystyle: 'false', scriptlevel: '2' },
};

const ALPHABETS = {
  mathbb: {
    upper: 0x1d538,
    lower: 0x1d552,
    digits: 0x1d7d8,
    holes: { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' },
  },
  mathcal: {
    upper: 0x1d49c,
    lower: 0x1d4b6,
    holes: {
      B: 'ℬ',
      E: 'ℰ',
      F: 'ℱ',
      H: 'ℋ',
      I: 'ℐ',
      L: 'ℒ',
      M: 'ℳ',
      R: 'ℛ',
      e: 'ℯ',
      g: 'ℊ',
      o: 'ℴ',
    },
  },
  mathbf: { upper: 0x1d400, lower: 0x1d41a, digits: 0x1d7ce, greek: 0x1d6a8 },
  boldsymbol: { upper: 0x1d468, lower: 0x1d482, digits: 0x1d7ce, greek: 0x1d71c },
  mathfrak: { upper: 0x1d504, lower: 0x1d51e, holes: { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' } },
  mathsf: { upper: 0x1d5a0, lower: 0x1d5ba, digits: 0x1d7e2 },
  mathtt: { upper: 0x1d670, lower: 0x1d68a, digits: 0x1d7f6 },
  mathit: { upper: 0x1d434, lower: 0x1d44e, greek: 0x1d6e2, holes: { h: 'ℎ' } },
  mathrm: {},
};
const TEXT_STYLES = {
  text: '',
  textrm: '',
  mbox: '',
  hbox: '',
  textbf: 'mathbf',
  textit: 'mathit',
  texttt: 'mathtt',
};
const STYLABLE_GREEK = 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ';

/** @typedef {{upper?: number, lower?: number, digits?: number, greek?: number, holes?: Record<string, string>}} Alphabet */

/** @param {string} value @param {Alphabet} [alphabet] */
function mathAlphabet(value, alphabet) {
  if (!alphabet) return value;
  return [...value]
    .map((char) => {
      if (alphabet.holes && Object.hasOwn(alphabet.holes, char)) return alphabet.holes[char];
      const code = char.codePointAt(0);
      if (alphabet.upper && code >= 65 && code <= 90)
        return String.fromCodePoint(alphabet.upper + code - 65);
      if (alphabet.lower && code >= 97 && code <= 122)
        return String.fromCodePoint(alphabet.lower + code - 97);
      if (alphabet.digits && code >= 48 && code <= 57)
        return String.fromCodePoint(alphabet.digits + code - 48);
      const greekIndex = STYLABLE_GREEK.indexOf(char);
      return alphabet.greek && greekIndex >= 0
        ? String.fromCodePoint(alphabet.greek + greekIndex)
        : char;
    })
    .join('');
}

/** @typedef {{node: Element, limit?: 'above' | 'side', brace?: '_' | '^'}} Atom */

class MathParser {
  /** @param {Document} document @param {string} tex */
  constructor(document, tex) {
    this.document = document;
    // Keep trivia for text arguments. Digits remain individual TeX tokens.
    this.tokens = tex.match(/\\(?:[a-zA-Z]+|[^a-zA-Z])|%[^\r\n]*|\s+|[^]/gu) ?? [];
    this.index = 0;
    this.nodeCount = 0;
  }

  peek() {
    while (/^(?:\s|%)/.test(this.tokens[this.index] ?? '')) this.index++;
    return this.tokens[this.index];
  }

  take() {
    const token = this.peek();
    if (token === undefined) throw new Error('Unexpected end of TeX');
    this.index++;
    return token;
  }

  /** @param {string} token */
  expect(token) {
    if (this.take() !== token) throw new Error('Unexpected TeX token');
  }

  /** @param {number} depth */
  checkDepth(depth) {
    if (depth > MAX_DEPTH) throw new Error('TeX nesting limit reached');
  }

  /** @param {string} tag @param {string | Element[]} [content] @param {Record<string, string>} [attributes] */
  element(tag, content, attributes) {
    this.nodeCount += typeof content === 'string' && content ? 2 : 1;
    if (this.nodeCount > MAX_NODES) throw new Error('MathML node limit reached');
    const node =
      typeof this.document.createElementNS === 'function'
        ? this.document.createElementNS(MATHML_NS, tag)
        : this.document.createElement(tag);
    if (typeof content === 'string') node.textContent = content;
    else if (content) node.append(...content);
    for (const [name, value] of Object.entries(attributes ?? {})) node.setAttribute(name, value);
    return node;
  }

  /** @param {number} depth @param {Alphabet | undefined} alphabet @param {string[]} [stop] */
  row(depth, alphabet, stop = []) {
    this.checkDepth(depth);
    const nodes = [];
    let current = nodes;
    let style;
    let token;
    while ((token = this.peek()) !== undefined && !stop.includes(token)) {
      const command = token.slice(1);
      if (token.startsWith('\\') && Object.hasOwn(STYLES, command)) {
        this.take();
        if (style) nodes.push(this.element('mrow', current, style));
        current = [];
        style = STYLES[command];
        continue;
      }
      const base = this.atom(depth, alphabet);
      if (base) current.push(this.scripts(base, depth, alphabet));
    }
    if (style) nodes.push(this.element('mrow', current, style));
    return this.element('mrow', nodes);
  }

  /** @param {number} depth @param {Alphabet} [alphabet] @returns {Element} */
  argument(depth, alphabet) {
    const atom = this.atom(depth, alphabet, true);
    if (!atom) throw new Error('Missing TeX argument');
    return atom.node;
  }

  /** @param {Atom} base @param {number} depth @param {Alphabet} [alphabet] */
  scripts({ node, limit, brace }, depth, alphabet) {
    let sub;
    let sup;
    let onTop = limit === 'above';
    if (limit && (this.peek() === '\\limits' || this.peek() === '\\nolimits')) {
      onTop = this.take() === '\\limits';
      node.setAttribute('movablelimits', 'false');
    }
    while (true) {
      const token = this.peek();
      if (token === '_' && !sub) {
        this.take();
        sub = this.argument(depth + 1, alphabet);
      } else if (token === '^' && !sup) {
        this.take();
        sup = this.argument(depth + 1, alphabet);
      } else if (token === "'" && !sup) {
        let count = 0;
        while (this.peek() === "'") {
          this.take();
          count++;
        }
        const primes = '‴'.repeat(Math.floor(count / 3)) + ['', '′', '″'][count % 3];
        sup = this.element('mo', primes);
        if (this.peek() === '^') {
          this.take();
          sup = this.element('mrow', [sup, this.argument(depth + 1, alphabet)]);
        }
      } else break;
    }
    if (brace === '_' && sub) {
      node = this.element('munder', [node, sub]);
      sub = undefined;
    }
    if (brace === '^' && sup) {
      node = this.element('mover', [node, sup]);
      sup = undefined;
    }
    if (sub && sup) return this.element(onTop ? 'munderover' : 'msubsup', [node, sub, sup]);
    if (sub) return this.element(onTop ? 'munder' : 'msub', [node, sub]);
    if (sup) return this.element(onTop ? 'mover' : 'msup', [node, sup]);
    return node;
  }

  /** Read a literal group or a single TeX token for text-like commands. */
  literal() {
    if (this.peek() !== '{') return this.take();
    this.take();
    const start = this.index;
    let braces = 1;
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index++];
      if (token === '{') this.checkDepth(++braces);
      if (token === '}' && --braces === 0) return this.tokens.slice(start, this.index - 1).join('');
    }
    throw new Error('Unclosed TeX group');
  }

  /** @param {number} depth @param {Alphabet | undefined} alphabet @param {boolean} [single] @returns {Atom | undefined} */
  atom(depth, alphabet, single = false) {
    this.checkDepth(depth);
    const token = this.take();
    if (token === '{') {
      const node = this.row(depth + 1, alphabet, ['}']);
      this.expect('}');
      return { node };
    }
    if (
      /^[\d.]$/.test(token) &&
      (token !== '.' || (!single && /^\d$/.test(this.tokens[this.index] ?? '')))
    ) {
      let number = token;
      if (!single) {
        while (
          /^\d$/.test(this.tokens[this.index] ?? '') ||
          (!number.includes('.') &&
            this.tokens[this.index] === '.' &&
            /^\d$/.test(this.tokens[this.index + 1] ?? ''))
        ) {
          number += this.tokens[this.index++];
        }
      }
      return { node: this.element('mn', mathAlphabet(number, alphabet)) };
    }
    if (/^\p{L}$/u.test(token)) return { node: this.identifier(token, alphabet) };
    const escaped = /^\\([$%#&_ ])$/.exec(token);
    if (escaped && escaped[1] !== ' ') return { node: this.element('mo', escaped[1]) };
    if (token.length > 1 && token.startsWith('\\'))
      return this.command(token.slice(1), depth, alphabet);
    if ('}^_&'.includes(token) || token === "'" || token === '\\')
      throw new Error('Unexpected TeX token');
    return {
      node: this.element(
        'mo',
        token === '-' ? '−' : token,
        DELIMITERS.has(token)
          ? {
              stretchy: 'false',
              ...(token === '|' ? { lspace: '0em', rspace: '0em' } : {}),
            }
          : undefined,
      ),
    };
  }

  /** @param {string} value @param {Alphabet} [alphabet] */
  identifier(value, alphabet) {
    return this.element(
      'mi',
      mathAlphabet(value, alphabet),
      alphabet ? { mathvariant: 'normal' } : undefined,
    );
  }

  /** @param {string} name @param {number} depth @param {Alphabet} [alphabet] @returns {Atom | undefined} */
  command(name, depth, alphabet) {
    const singleArg = () => this.argument(depth + 1, alphabet);
    if (Object.hasOwn(GREEK, name)) return { node: this.identifier(GREEK[name], alphabet) };
    if (Object.hasOwn(ORDINARY_SYMBOLS, name))
      return { node: this.identifier(ORDINARY_SYMBOLS[name], alphabet) };
    if (Object.hasOwn(OPERATORS, name))
      return { node: this.element('mo', mathAlphabet(OPERATORS[name], alphabet)) };
    if (Object.hasOwn(LARGE_OPERATORS, name))
      return this.operator(LARGE_OPERATORS[name], true, true);
    if (Object.hasOwn(INTEGRALS, name)) return this.operator(INTEGRALS[name], false, true);
    if (name === 'arg' && ['\\min', '\\max'].includes(this.peek()))
      return this.operator('arg ' + this.take().slice(1), true);
    if (LIMIT_NAMES.has(name)) return this.operator(LIMIT_NAMES.get(name), true);
    if (FUNCTIONS.has(name)) return this.operator(name, false);
    if (name === '!') {
      return {
        node: this.element('mspace', undefined, { width: '0em', class: 'math-negative-space' }),
      };
    }
    if (Object.hasOwn(SPACES, name))
      return { node: this.element('mspace', undefined, { width: SPACES[name] }) };
    if (name === 'bm') name = 'boldsymbol';
    if (Object.hasOwn(ALPHABETS, name)) return { node: this.argument(depth + 1, ALPHABETS[name]) };
    if (Object.hasOwn(TEXT_STYLES, name)) {
      return {
        node: this.element(
          'mtext',
          mathAlphabet(this.textArgument(), ALPHABETS[TEXT_STYLES[name]]),
        ),
      };
    }
    if (name === 'operatorname') {
      const starred = this.peek() === '*';
      if (starred) this.take();
      return this.operator(this.textArgument(), starred);
    }
    if (Object.hasOwn(ACCENTS, name)) {
      const under = name === 'underline';
      return {
        node: this.element(
          under ? 'munder' : 'mover',
          [
            singleArg(),
            this.element('mo', ACCENTS[name], { stretchy: String(WIDE_ACCENTS.has(name)) }),
          ],
          { [under ? 'accentunder' : 'accent']: 'true' },
        ),
      };
    }
    if (/^[dtc]?frac$/.test(name) || /^[dt]?binom$/.test(name)) {
      const binomial = name.endsWith('binom');
      if (name === 'cfrac' && this.peek() === '[') this.optionalArgument();
      const fraction = this.element(
        'mfrac',
        [singleArg(), singleArg()],
        binomial ? { linethickness: '0' } : undefined,
      );
      let node = binomial ? this.fenced([fraction], '(', ')') : fraction;
      if (/^[dtc]/.test(name))
        node = this.element(
          'mrow',
          [node],
          name[0] === 't' ? STYLES.textstyle : STYLES.displaystyle,
        );
      return { node };
    }
    if (name === 'sqrt') {
      if (this.peek() !== '[') return { node: this.element('msqrt', [singleArg()]) };
      this.take();
      const index = this.row(depth + 1, alphabet, [']']);
      this.expect(']');
      return { node: this.element('mroot', [singleArg(), index]) };
    }
    if (name === 'underbrace' || name === 'overbrace') {
      const under = name === 'underbrace';
      return {
        node: this.element(
          under ? 'munder' : 'mover',
          [singleArg(), this.element('mo', under ? '⏟' : '⏞', { stretchy: 'true' })],
          { [under ? 'accentunder' : 'accent']: 'true' },
        ),
        brace: under ? '_' : '^',
      };
    }
    if (name === 'underset' || name === 'overset' || name === 'stackrel') {
      const annotation = singleArg();
      return {
        node: this.element(name === 'underset' ? 'munder' : 'mover', [singleArg(), annotation]),
      };
    }
    if (name === 'left') {
      const left = this.delimiter();
      const children = [this.row(depth + 1, alphabet, ['\\middle', '\\right'])];
      while (this.peek() === '\\middle') {
        this.take();
        const middle = this.delimiter();
        if (middle) children.push(this.fence(middle, 'infix'));
        children.push(this.row(depth + 1, alphabet, ['\\middle', '\\right']));
      }
      this.expect('\\right');
      return { node: this.fenced(children, left, this.delimiter()) };
    }
    const size = /^(bigg?|Bigg?)([lrm]?)$/.exec(name);
    if (size) {
      const delim = this.delimiter();
      const form = size[2] === 'l' ? 'prefix' : size[2] === 'r' ? 'postfix' : 'infix';
      return delim ? { node: this.fence(delim, form, DELIMITER_SIZES[size[1]]) } : undefined;
    }
    if (DELIMITERS.has('\\' + name))
      return { node: this.element('mo', DELIMITERS.get('\\' + name), { stretchy: 'false' }) };
    if (name === 'begin') return { node: this.environment(depth + 1, alphabet) };
    if (name === 'boxed')
      return { node: this.element('mrow', [singleArg()], { class: 'math-boxed' }) };
    if (name === 'phantom') return { node: this.element('mphantom', [singleArg()]) };
    if (name === 'tag') {
      const starred = this.peek() === '*';
      if (starred) this.take();
      const tag = singleArg();
      return {
        node: this.element('mrow', [
          this.element('mspace', undefined, { width: '1em' }),
          starred ? tag : this.fenced([tag], '(', ')'),
        ]),
      };
    }
    if (name === 'label') this.literal();
    else if (!['nonumber', 'notag', 'limits', 'nolimits'].includes(name))
      throw new Error('Unsupported TeX command');
    return undefined;
  }

  textArgument() {
    return this.literal()
      .replace(/\\([$%#&_{} ])/g, '$1')
      .replace(/\s+/g, ' ')
      .replace(/^ | $/g, '\u00a0');
  }

  /** @param {string} text @param {boolean} above @param {boolean} [large] @returns {Atom} */
  operator(text, above, large = false) {
    return {
      node: this.element('mo', text, {
        movablelimits: String(above),
        ...(large ? { largeop: 'true' } : { lspace: '0em', rspace: '0.167em' }),
      }),
      limit: above ? 'above' : 'side',
    };
  }

  delimiter() {
    const token = this.take();
    if (!DELIMITERS.has(token)) throw new Error('Invalid TeX delimiter');
    return DELIMITERS.get(token);
  }

  /** @param {string} text @param {'prefix' | 'infix' | 'postfix'} form @param {string} [size] */
  fence(text, form, size) {
    return this.element('mo', text, {
      stretchy: 'true',
      symmetric: 'true',
      fence: 'true',
      form,
      ...(size ? { minsize: size, maxsize: size } : {}),
    });
  }

  /** @param {Element[]} content @param {string} left @param {string} right */
  fenced(content, left, right) {
    if (left) content.unshift(this.fence(left, 'prefix'));
    if (right) content.push(this.fence(right, 'postfix'));
    return this.element('mrow', content);
  }

  optionalArgument() {
    this.expect('[');
    let nesting = 1;
    while (nesting) {
      const token = this.take();
      if (token === '[') this.checkDepth(++nesting);
      if (token === ']') nesting--;
    }
  }

  /** @param {number} depth @param {Alphabet} [alphabet] */
  environment(depth, alphabet) {
    const name = this.literal().trim();
    if (!isMathEnvironment(name)) throw new Error('Unsupported TeX environment');
    const columns = name === 'array' ? (this.literal().match(/[lcr]/g) ?? []) : [];
    const cases = name === 'cases' || name === 'dcases';
    const aligned = ['aligned', 'align', 'align*', 'split'].includes(name);
    const rows = [];
    let cells = [];
    while (true) {
      const content = this.row(depth, alphabet, ['&', '\\\\', '\\end']);
      const alignment = cases
        ? 'l'
        : aligned
          ? cells.length % 2
            ? 'l'
            : 'r'
          : columns[cells.length];
      cells.push(
        this.element('mtd', [content], alignment ? { class: 'math-cell-' + alignment } : undefined),
      );
      const separator = this.take();
      if (separator === '&') continue;
      rows.push(this.element('mtr', cells));
      if (separator === '\\end') break;
      if (this.peek() === '[') this.optionalArgument();
      if (this.peek() === '\\end') {
        this.take();
        break;
      }
      cells = [];
    }
    if (this.literal().trim() !== name) throw new Error('Mismatched TeX environment');
    const attributes = cases ? { class: 'math-cases' } : {};
    if (name === 'dcases') attributes.displaystyle = 'true';
    if (name === 'smallmatrix') attributes.scriptlevel = '+1';
    const table = this.element('mtable', rows, attributes);
    const [left, right] = ENVIRONMENT_FENCES[name] ?? '';
    return left ? this.fenced([table], left, right) : table;
  }
}

/**
 * Build a native MathML tree synchronously. Invalid or oversized expressions
 * become a literal HTML code element containing the original TeX.
 * @param {Document} document
 * @param {string} tex TeX source without Markdown math delimiters
 * @param {boolean} display
 * @returns {Element}
 */
export function renderMath(document, tex, display) {
  try {
    if (tex.length > MAX_INPUT) throw new Error('TeX input limit reached');
    const parser = new MathParser(document, tex);
    return parser.element('math', [parser.row(0, undefined)], {
      display: display ? 'block' : 'inline',
    });
  } catch {
    const fallback = document.createElement('code');
    fallback.classList.add('markdown-math-fallback');
    fallback.textContent = tex;
    return fallback;
  }
}
