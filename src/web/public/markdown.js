import { highlightCode } from './syntax-highlight.js';
import { Lexer } from './vendor/marked-15.0.12.js';

// Parse with Marked, but never insert its HTML output. Every rendered tag and
// attribute below is chosen by this module rather than by the reply's author.
const MAX_SOURCE_LENGTH = 200_000;
const MAX_TOKENS = 20_000;
const MAX_DEPTH = 32;
const ENTITY = /&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi;

const copyTimers = new WeakMap();
export async function copyWithFeedback(copy, text, button, label) {
  let ok;
  try {
    ok = (await copy(text, button)) !== false;
  } catch {
    ok = false;
  }
  clearTimeout(copyTimers.get(button));
  button.textContent = ok ? '已复制' : '复制失败';
  copyTimers.set(
    button,
    setTimeout(() => {
      button.textContent = label;
    }, 1400),
  );
}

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
    blocks(fragment, Lexer.lex(source, { gfm: true, breaks: false }), 0);
    target.replaceChildren(fragment);
  } catch {
    target.classList.add('markdown-fallback');
    target.textContent = source;
  }
  return target;
}
