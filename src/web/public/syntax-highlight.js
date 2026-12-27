// Match only token boundaries. All gaps and matches come directly from the source.
const families = new Map();
for (const aliases of [
  'js ts jsx tsx mjs cjs javascript typescript go rs rust',
  'py python',
  'sh bash zsh shell',
  'json',
  'yaml yml',
  'sql',
  'css',
  'html xml',
  'diff patch',
]) {
  const names = aliases.split(' ');
  for (const name of names) families.set(name, names[0]);
}
const keywords = new Set(
  (
    'as async await break case catch class const continue default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of private public return static super switch this throw true try type typeof undefined var void while yield abstract readonly declare require ' +
    'and assert def del elif except global is lambda nonlocal not or pass raise with False None True ' +
    'then fi done esac echo local set unset source exit sudo cd printf alias until ' +
    'package func defer range go chan map select struct nil fallthrough fn impl mod move mut pub self use crate match loop ref trait unsafe where'
  ).split(' '),
);
const sql = new Set(
  'select distinct from where order group by limit offset having join inner left right outer on as and or is null not in like between case when then else end insert into values update set delete create alter drop table index primary key default true false union all asc desc'.split(
    ' ',
  ),
);

/** @returns {[string, RegExp][]} */
function rules(family) {
  if (family === 'diff')
    return [
      ['diff-hunk', /^@@.*$|^diff --git .*$/],
      ['diff-add', /^\+.*$/],
      ['diff-del', /^-.*$/],
    ];
  /** @type {[string, RegExp][]} */
  const result = [];
  if (family === 'html')
    result.push(
      ['comment', /<!--[\s\S]*?(?:-->|(?![\s\S]))/],
      ['keyword', /<\/?[\w:-]+/],
      ['key', /\b[\w:-]+(?=\s*=)/],
    );
  if (['py', 'sh', 'yaml'].includes(family)) result.push(['comment', /#.*/]);
  if (family === 'js') result.push(['comment', /\/\/.*/]);
  if (family === 'sql') result.push(['comment', /--.*/]);
  if (['js', 'css', 'sql'].includes(family))
    result.push(['comment', /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))/]);
  if (family === 'sh') result.push(['key', /\$\w+|\$\{[^}\n]*\}/]);
  result.push(
    ['string', /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/],
    ['number', /\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/],
    ['word', ['css', 'yaml', 'html'].includes(family) ? /[a-zA-Z_$][\w$-]*/ : /[a-zA-Z_$][\w$]*/],
  );
  return result;
}

export function highlightCode(codeEl, source, language) {
  const doc = codeEl.ownerDocument;
  let family = families.get(language?.toLowerCase());
  if (!family && source.length <= 40_000 && /^(?:@@|diff --git |[+-].+)/m.test(source))
    family = 'diff';
  if (!family || source.length > 40_000) {
    codeEl.textContent = source;
    return;
  }
  const tokens = rules(family);
  const pattern = new RegExp(tokens.map(([, re]) => '(' + re.source + ')').join('|'), 'gm');
  const keySuffix = /[ \t]*:/y;
  let cursor = 0;
  codeEl.replaceChildren();
  for (const match of source.matchAll(pattern)) {
    const value = match[0],
      end = match.index + value.length;
    let kind = tokens[match.slice(1).findIndex((part) => part !== undefined)][0];
    keySuffix.lastIndex = end;
    if (
      (kind === 'string' || kind === 'word') &&
      ['json', 'yaml', 'css', 'js'].includes(family) &&
      keySuffix.test(source)
    )
      kind = 'key';
    if (kind === 'word') {
      if (!(family === 'sql' ? sql.has(value.toLowerCase()) : keywords.has(value))) continue;
      kind = 'keyword';
    }
    if (cursor < match.index) codeEl.append(doc.createTextNode(source.slice(cursor, match.index)));
    const span = doc.createElement('span');
    span.classList.add('tok-' + kind);
    span.append(doc.createTextNode(value));
    codeEl.append(span);
    cursor = end;
  }
  if (cursor < source.length) codeEl.append(doc.createTextNode(source.slice(cursor)));
}
