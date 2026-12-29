import { copyWithFeedback } from './task-structure.js';
import { highlightCode } from './syntax-highlight.js';
import { isMathEnvironment, renderMath } from './math-render.js';
import { Marked, Tokenizer } from './vendor/marked-15.0.12.js';

export { copyWithFeedback };

// Parse with Marked, but never insert its HTML output. Every rendered tag and
// attribute below is chosen by this module rather than by the reply's author.
const MAX_SOURCE_LENGTH = 200_000;
const MAX_TOKENS = 20_000;
const MAX_DEPTH = 32;
const ENTITY = /&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi;

const BLOCK_MATH_OPEN = /^ {0,3}(\\\[|\$\$|\\begin[ \t]*\{([a-zA-Z]+\*?)\})/;
const INLINE_MATH_OPEN = /\\(?:\(|\[)|\$\$?/;
const MATH_CLOSE = new Map([
  ['\\(', '\\)'],
  ['\\[', '\\]'],
  ['$$', '$$'],
  ['$', '$'],
]);

function escapedAt(src, index) {
  let start = index;
  while (start > 0 && src[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

function delimitedMath(src, open, start) {
  const close = MATH_CLOSE.get(open);
  if (open === '$' && (!src[start] || /\s/.test(src[start]))) return;
  const candidates = /\\[()[\]]|\$+|\x60|\n[ \t]*\n/g;
  candidates.lastIndex = start;
  let match;
  while ((match = candidates.exec(src))) {
    const { index, 0: delimiter } = match;
    if (escapedAt(src, index)) continue;
    if (delimiter === close) {
      const text = src.slice(start, index);
      const end = index + close.length;
      if (!text.trim()) return;
      if (open === '$') {
        if (/[\s\\]/.test(src[index - 1]) || /\d/.test(src[end] ?? '')) return;
        // A second shell variable can follow a path separator or punctuation.
        if (/^[A-Za-z_]\w*[/.:=\-]/.test(text) && /[A-Za-z_]/.test(src[end] ?? '')) return;
      }
      return { text, end };
    }
    if (delimiter === open || (open === '$' && /^(?:\x60|\n|\$)/.test(delimiter))) return;
  }
}

// Scan nested environments once per search. An unfinished environment can
// still contain a complete inner one in a streamed reply.
function* mathEnvironments(src, start) {
  const commands = /\\(begin|end)[ \t]*\{([a-zA-Z]+\*?)\}|\\[^\n]|%[^\n]*/g;
  commands.lastIndex = start;
  const stack = [];
  let match;
  while ((match = commands.exec(src))) {
    if (match[1] === 'begin') stack.push({ name: match[2], start: match.index });
    else if (match[1] === 'end') {
      const open = stack.pop();
      if (open?.name === match[2]) yield [open.start, commands.lastIndex];
      else stack.length = 0;
    }
  }
}

function standaloneMath(src, start, end, text) {
  const lineEnd = /^[ \t]*(?:\n+|$)/.exec(src.slice(end));
  if (!lineEnd) return;
  return { type: 'mathBlock', raw: src.slice(start, end + lineEnd[0].length), text };
}

function mathBlock(src) {
  const open = BLOCK_MATH_OPEN.exec(src);
  if (!open) return;
  if (open[2]) {
    if (!isMathEnvironment(open[2])) return;
    const start = open[0].indexOf('\\');
    for (const [begin, end] of mathEnvironments(src, start)) {
      if (begin === start) return standaloneMath(src, 0, end, src.slice(start, end));
    }
    return;
  }
  const match = delimitedMath(src, open[1], open[0].length);
  if (match) return standaloneMath(src, 0, match.end, match.text);
}

function findMathBlock(src, before = Infinity) {
  const candidates = /\n(?= {0,3}(?:\\\[|\$\$|\\begin[ \t]*\{))/g;
  let environments;
  let match;
  while ((match = candidates.exec(src)) && match.index < before) {
    const start = match.index + 1;
    const tail = src.slice(start);
    const open = BLOCK_MATH_OPEN.exec(tail);
    if (!open) continue;
    if (open[2]) {
      if (!isMathEnvironment(open[2])) continue;
      const begin = start + open[0].indexOf('\\');
      environments ??= new Map(mathEnvironments(src, begin));
      const end = environments.get(begin);
      if (end !== undefined && standaloneMath(src, start, end, '')) return start;
    } else if (mathBlock(tail)) return start;
  }
}

const mathBlockExtension = {
  name: 'mathBlock',
  level: 'block',
  start: findMathBlock,
  tokenizer: mathBlock,
};

const mathInlineExtension = {
  name: 'mathInline',
  level: 'inline',
  start(src) {
    return src.search(INLINE_MATH_OPEN);
  },
  tokenizer(src, tokens) {
    const open = INLINE_MATH_OPEN.exec(src);
    if (open?.index !== 0) return;
    const previous = tokens.at(-1)?.raw;
    if (open[0] === '$' && (src.startsWith('$$') || /[\\$]$/.test(previous ?? ''))) return;
    const match = delimitedMath(src, open[0], open[0].length);
    if (match) {
      return {
        type: 'mathInline',
        raw: src.slice(0, match.end),
        text: match.text,
        display: !['$', '\\('].includes(open[0]),
      };
    }
  },
};

const markdownLexer = new Marked({
  gfm: true,
  breaks: false,
  extensions: [mathBlockExtension, mathInlineExtension],
  tokenizer: {
    lheading(src) {
      // Marked checks for Setext headings before it calls the block start hook.
      const heading = this.rules.block.lheading.exec(src);
      if (!heading || findMathBlock(src, heading[1].length) !== undefined) return;
      return Tokenizer.prototype.lheading.call(this, src);
    },
  },
});

/**
 * Render Markdown into one existing element, synchronously. The caller retains
 * the original text for copying or a raw view and owns scroll/focus restoration.
 * HTML is literal text; only validated local images may be hydrated by the caller.
 *
 * @param {HTMLElement} target
 * @param {string} text
 * @param {{onFileLink?: (reference: {path: string, line?: number}, event: MouseEvent) => void, onCopyCode?: Function, onLocalImage?: Function}} [options]
 * @returns {HTMLElement}
 */
export function renderMarkdown(target, text, { onFileLink, onCopyCode, onLocalImage } = {}) {
  const source = String(text ?? ''),
    document = target.ownerDocument;
  let count = 0;
  const element = (tag, value) => {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    return node;
  };
  // Only a single entity enters the detached textarea. Raw tags never enter an
  // HTML parser, including tags or handlers embedded in an entity's neighbors.
  const decoder = element('textarea');
  const decode = (value = '') =>
    value.replace(ENTITY, (entity) => {
      decoder.innerHTML = entity;
      return decoder.value;
    });
  const check = (depth) => {
    if (++count > MAX_TOKENS || depth > MAX_DEPTH) throw new Error('Markdown limit reached');
  };
  const linkTarget = (value) => {
    const href = decode(value).trim();
    if (!href || /[\u0000-\u001f\u007f]/.test(href)) return {};
    let localDestination = href,
      fileUri = false,
      uriLine;
    try {
      const url = new URL(href);
      if (url.protocol === 'http:' || url.protocol === 'https:') return { url: url.href };
      if (url.protocol === 'file:' || url.protocol === 'sandbox:') {
        // File/sandbox URIs are callback references only. Check the original authority
        // too, before URL normalization can reinterpret escapes or backslashes.
        const validScheme =
          url.protocol === 'file:'
            ? /^file:\/\/(?:localhost)?\//i.test(href) && ['', 'localhost'].includes(url.hostname)
            : /^sandbox:(?:\/\/)?\/(?!\/)/i.test(href) && !url.hostname;
        const hashMatch = /^#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(url.hash);
        if (
          !validScheme ||
          /[\\?]/.test(href) ||
          url.username ||
          url.password ||
          url.port ||
          (href.includes('#') && !hashMatch)
        )
          return {};
        const colonLine = /:([1-9]\d*)$/.exec(url.pathname);
        if (url.hash && colonLine) return {};
        uriLine = hashMatch ? Number(hashMatch[1]) : colonLine ? Number(colonLine[1]) : undefined;
        localDestination = colonLine ? url.pathname.slice(0, colonLine.index) : url.pathname;
        fileUri = true;
      }
    } catch {}
    // Local references never navigate directly. Recognize paths only after
    // decoding, so encoded schemes or network paths cannot become callbacks.
    let path;
    try {
      path = decodeURIComponent(localDestination);
    } catch {
      return {};
    }
    const lineMatch = fileUri ? null : /(?::([1-9]\d*)|#L([1-9]\d*)(?:-L?([1-9]\d*))?)$/.exec(path);
    const line = fileUri ? uriLine : lineMatch ? Number(lineMatch[1] ?? lineMatch[2]) : undefined;
    if (lineMatch) path = path.slice(0, lineMatch.index);
    if (fileUri && !/^\/(?!\/)/.test(path)) return {};
    if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\u0000-\u001f\u007f]/i.test(path)) return {};
    if (/[?#]/.test(path) || (line !== undefined && !Number.isSafeInteger(line))) return {};
    const pathWithDirectory = /^(?:\/(?!\/)|\.\.?\/|[^:/\s]+\/)/.test(path);
    const fileName = /^[^:/?#\\]+\.[a-z\d_-]{1,16}$/i.test(path);
    if (!pathWithDirectory && !fileName) return {};
    return { file: line === undefined ? { path } : { path, line } };
  };
  const inline = (parent, tokens, depth) => {
    for (const token of tokens || []) {
      check(depth);
      let node;
      switch (token.type) {
        case 'text':
          if (token.tokens) inline(parent, token.tokens, depth + 1);
          else parent.append(document.createTextNode(decode(token.text)));
          continue;
        case 'escape':
          parent.append(document.createTextNode(token.text));
          continue;
        case 'html':
          parent.append(document.createTextNode(token.raw || token.text));
          continue;
        case 'strong':
        case 'em':
        case 'del':
          node = element(token.type);
          inline(node, token.tokens, depth + 1);
          break;
        case 'mathInline':
          node = element('span');
          node.classList.add('markdown-math-inline');
          if (token.display) node.classList.add('markdown-math-display');
          node.setAttribute('data-tex', token.text);
          node.append(renderMath(document, token.text, token.display));
          break;
        case 'codespan':
          node = element('code', token.text);
          break;
        case 'br':
          node = element('br');
          break;
        case 'image': {
          node = element('span', `[图片：${decode(token.text || '未提供说明')}]`);
          node.classList.add('markdown-image-placeholder');
          if (typeof onLocalImage === 'function') {
            const { file } = linkTarget(token.href);
            if (file && /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(file.path)) {
              const figure = element('figure');
              figure.classList.add('markdown-local-image');
              figure.append(node);
              onLocalImage(file, figure, decode(token.text || ''));
              node = figure;
            }
          }
          break;
        }
        case 'link': {
          const destination = linkTarget(token.href);
          node = element(
            destination.url || (destination.file && typeof onFileLink === 'function')
              ? 'a'
              : 'span',
          );
          inline(node, token.tokens, depth + 1);
          if (destination.url) {
            node.setAttribute('href', destination.url);
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener noreferrer');
            node.setAttribute('referrerpolicy', 'no-referrer');
            if (token.title) node.setAttribute('title', decode(token.title));
          } else if (destination.file) {
            const { path, line } = destination.file;
            node.classList.add('markdown-file-reference');
            node.setAttribute('title', path + (line === undefined ? '' : ':' + line));
            node.setAttribute('data-file-path', path);
            if (line !== undefined) node.setAttribute('data-file-line', String(line));
            if (typeof onFileLink === 'function') {
              node.setAttribute('href', '#');
              node.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                onFileLink(destination.file, event);
              });
            }
          }
          break;
        }
        default:
          node = document.createTextNode(token.raw || token.text || '');
      }
      parent.append(node);
    }
  };
  const blocks = (parent, tokens, depth) => {
    for (const token of tokens || []) {
      check(depth);
      let node;
      switch (token.type) {
        case 'space':
        case 'def':
          continue;
        case 'heading':
          node = element('h' + Math.max(1, Math.min(6, token.depth)));
          inline(node, token.tokens, depth + 1);
          break;
        case 'paragraph':
          node = element('p');
          inline(node, token.tokens, depth + 1);
          break;
        case 'text':
          if (token.tokens) inline(parent, token.tokens, depth + 1);
          else parent.append(document.createTextNode(decode(token.text)));
          continue;
        case 'mathBlock': {
          node = element('div');
          node.classList.add('markdown-math-block');
          node.setAttribute('data-tex', token.text);
          const scroll = element('div');
          scroll.classList.add('markdown-math-scroll');
          scroll.append(renderMath(document, token.text, true));
          node.append(scroll);
          if (typeof onCopyCode === 'function') {
            const copy = element('button', '复制 LaTeX');
            copy.classList.add('math-copy');
            copy.setAttribute('type', 'button');
            copy.addEventListener('click', () =>
              copyWithFeedback(onCopyCode, token.text, copy, '复制 LaTeX'),
            );
            node.append(copy);
          }
          break;
        }
        case 'code': {
          node = element('pre');
          const code = element('code'),
            info = token.lang?.split(/\s+/)[0],
            language = info && /^[a-z\d_+-]{1,40}$/i.test(info) ? info : '';
          if (language) code.classList.add('language-' + language);
          highlightCode(code, token.text, language);
          node.append(code);
          if (typeof onCopyCode === 'function') {
            const block = element('div'),
              head = element('div'),
              copy = element('button', '复制代码');
            block.classList.add('code-block');
            head.classList.add('code-block-head');
            copy.classList.add('code-copy');
            copy.setAttribute('type', 'button');
            copy.addEventListener('click', () =>
              copyWithFeedback(onCopyCode, token.text, copy, '复制代码'),
            );
            head.append(element('span', language || 'text'), copy);
            block.append(head, node);
            node = block;
          }
          break;
        }
        case 'hr':
          node = element('hr');
          break;
        case 'blockquote':
          node = element('blockquote');
          blocks(node, token.tokens, depth + 1);
          break;
        case 'list':
          node = element(token.ordered ? 'ol' : 'ul');
          if (token.ordered && token.start !== 1) node.setAttribute('start', String(token.start));
          for (const item of token.items) {
            check(depth + 1);
            const row = element('li');
            if (item.task) {
              row.classList.add('markdown-task');
              const marker = element('span', item.checked ? '☑ ' : '☐ ');
              marker.classList.add('markdown-task-check');
              marker.setAttribute('aria-label', item.checked ? '已完成' : '未完成');
              row.append(marker);
            }
            blocks(row, item.tokens, depth + 1);
            node.append(row);
          }
          break;
        case 'table': {
          node = element('div');
          node.classList.add('markdown-table-scroll');
          const table = element('table'),
            head = element('thead'),
            body = element('tbody');
          const row = (cells, tag) => {
            const tr = element('tr');
            cells.forEach((cell, index) => {
              check(depth + 1);
              const td = element(tag);
              if (tag === 'th') td.setAttribute('scope', 'col');
              if (['left', 'right', 'center'].includes(token.align[index]))
                td.setAttribute('align', token.align[index]);
              inline(td, cell.tokens, depth + 1);
              tr.append(td);
            });
            return tr;
          };
          head.append(row(token.header, 'th'));
          for (const cells of token.rows) body.append(row(cells, 'td'));
          table.append(head, body);
          node.append(table);
          break;
        }
        case 'html':
          node = element('p', token.raw || token.text);
          node.classList.add('markdown-literal-html');
          break;
        default:
          node = document.createTextNode(token.raw || token.text || '');
      }
      parent.append(node);
    }
  };
  target.classList.add('markdown-body');
  target.classList.remove('markdown-fallback');
  try {
    if (source.length > MAX_SOURCE_LENGTH) throw new Error('Markdown source limit reached');
    const fragment = document.createDocumentFragment();
    blocks(fragment, markdownLexer.lexer(source), 0);
    target.replaceChildren(fragment);
  } catch {
    target.classList.add('markdown-fallback');
    target.textContent = source;
  }
  return target;
}
