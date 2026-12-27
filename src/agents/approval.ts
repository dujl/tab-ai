import { redactToolText } from '../core/tool-privacy.js';
import type { Interaction } from '../core/types.js';
import { sameWorkspace } from '../core/session-workspace.js';
import { commandEffectSummary } from './command-effects.js';

const labels: Record<string, string> = {
  sessionPermissionRules: '本会话授权规则',
  command: '执行命令',
  cwd: '本次执行目录',
  reason: '申请原因',
  description: '操作说明',
  additionalPermissions: '额外权限',
  networkApprovalContext: '网络访问',
  grantRoot: '授权目录',
  changes: '文件修改',
  file_path: '文件路径',
  old_string: '原内容',
  new_string: '新内容',
  content: '内容',
  timeout: '超时设置',
  permission: '权限类型',
  patterns: '授权匹配范围',
  metadata: '原生工具信息',
};
function readable(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '未提供';
  if (Array.isArray(value)) return value.map((v) => `- ${readable(v)}`).join('\n');
  if (typeof value === 'object')
    return Object.entries(value)
      .map(([k, v]) => `${labels[k] ?? k}：${readable(v)}`)
      .join('\n');
  return String(value);
}
const compact = (value: string, max = 180) => {
  const chars = Array.from(value.replace(/\s+/g, ' ').trim());
  return chars.slice(0, max).join('') + (chars.length > max ? '…（完整内容见详情）' : '');
};

// A small, conservative lexer for presentation, never an executable shell parser.
// Only unwrap a shell when its entire argv is a known `shell -c SCRIPT` shape.
// Operators, substitutions and redirects keep the request marked as complex.
function words(command: string): { argv: string[]; complex: boolean } {
  const argv: string[] = [];
  let word = '',
    quote = '',
    started = false,
    complex = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\' && quote !== "'") {
      const next = command[++i];
      if (next === undefined) {
        complex = true;
        break;
      }
      // In double quotes the shell only removes these particular escapes.
      word += quote === '"' && !['$', '`', '"', '\\', '\n'].includes(next) ? '\\' + next : next;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      else {
        word += c;
        if (c === '$' || c === '`') complex = true;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (started) {
        argv.push(word);
        word = '';
        started = false;
      }
      if (c === '\n') complex = true;
      continue;
    }
    if (/[;&|<>$`()*?{}]/.test(c)) complex = true;
    word += c;
    started = true;
  }
  if (started) argv.push(word);
  return { argv, complex: complex || !!quote };
}
function commandSummary(command: string): {
  operation: string;
  caution?: string;
  executors: string;
  facts?: { label: string; value: string }[];
} {
  let parsed = words(command),
    shells: string[] = [],
    source = command;
  for (let depth = 0; depth < 3; depth++) {
    const exe = parsed.argv[0]?.split('/').at(-1) ?? '';
    if (
      !['sh', 'bash', 'zsh', 'dash', 'fish'].includes(exe) ||
      parsed.complex ||
      parsed.argv.length !== 3 ||
      !/^-[a-z]*c[a-z]*$/.test(parsed.argv[1] ?? '')
    )
      break;
    shells.push(exe);
    source = parsed.argv[2]!;
    parsed = words(source);
  }
  // Shell environment assignments precede the executable; they are not commands.
  // This only improves the label and never changes the native approval payload.
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(parsed.argv[0] ?? '')) parsed.argv.shift();
  const exe = parsed.argv[0]?.split('/').at(-1) ?? '';
  let testRunner: string | undefined;
  if (!parsed.complex && exe === 'uv' && parsed.argv[1] === 'run') {
    const flags = new Set(['--no-sync', '--offline', '--frozen', '--locked', '--no-project']);
    let index = 2;
    while (flags.has(parsed.argv[index] ?? '')) index++;
    if (parsed.argv[index]?.split('/').at(-1) === 'pytest') testRunner = 'pytest';
  }
  if (!parsed.complex && /^python(?:\d(?:\.\d+)?)?$/.test(exe)) {
    if (parsed.argv[1] === '-m' && parsed.argv[2] === 'pytest') testRunner = 'pytest';
  }
  const executors = [...shells, /^[\w.+-]+$/.test(exe) ? compact(exe, 60) : '未识别执行器'].join(
    ' → ',
  );
  const effects = commandEffectSummary(source, words);
  if (effects) return { ...effects, executors };
  if (!parsed.complex && (testRunner || exe === 'pytest'))
    return {
      operation: '运行 pytest 测试',
      executors: testRunner ? `${executors} → ${testRunner}` : executors,
    };
  const inline =
    /^(?:python(?:\d(?:\.\d+)?)?|node|ruby|perl)$/.test(exe) &&
    parsed.argv.some((arg) => arg === '-c' || arg === '-e');
  if (inline && !parsed.complex) {
    const flag = parsed.argv.findIndex((arg) => arg === '-c' || arg === '-e');
    const lines = (parsed.argv[flag + 1] ?? '').split('\n').length;
    const name = exe.startsWith('python') ? 'Python' : exe === 'node' ? 'Node.js' : exe;
    return {
      operation: `执行 ${name} 内联脚本（${lines} 行）`,
      executors,
      caution: '脚本摘要仅识别执行器；具体操作请核对完整请求。',
    };
  }
  const operations: Record<string, string> = {
    ls: '列出目录内容',
    cat: '读取文件内容',
    pwd: '查看当前工作目录',
    rg: '搜索文本或文件',
    grep: '搜索文本',
    rm: '删除文件或目录',
    mv: '移动或重命名文件',
    cp: '复制文件',
    mkdir: '创建目录',
    curl: '执行 curl 网络命令',
    wget: '执行 wget 网络命令',
    git: '执行 Git 命令',
    sed: '执行 sed 文本处理',
    python: '执行 Python 程序',
    python3: '执行 Python 程序',
    node: '执行 Node.js 程序',
  };
  return {
    operation: parsed.complex
      ? '执行复合命令或脚本'
      : (operations[exe] ?? `执行 ${/^[\w.+-]+$/.test(exe) ? compact(exe, 60) : '工具命令'}`),
    executors,
    ...(parsed.complex
      ? { caution: '包含 shell 语法，摘要无法代表全部操作；请核对完整请求。' }
      : {}),
  };
}

type Summary = NonNullable<Interaction['approvalSummary']>;
type Preview = NonNullable<Summary['preview']>;

function commandPreview(command: string): Preview {
  // Mask whole arguments before clipping, including credentials split over lines.
  let masked = command.replace(
    /((?:^|\s)--(?:password|token|api-key|access-token)(?:=|\s+))(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)/gi,
    '$1[已脱敏]',
  );
  if (/\b(?:curl|wget)\b/i.test(command)) {
    masked = masked.replace(
      /((?:^|\s)(?:--(?:data(?:-\w+)?|json|form|header|cookie|user|post-data)(?:=|\s+)|-[dFHbu]\s*))(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g,
      '$1[已脱敏]',
    );
  }
  masked = masked.replace(/(https?:\/\/[^\s'"?\\]+)\?[^\s'"\\]*/gi, '$1?[已脱敏]');
  const lines = redactToolText(masked, Infinity)
    .split(/\r\n?|\n/)
    .filter((line) => line.trim());
  const chars = Array.from(lines.slice(0, 3).join('\n'));
  const truncated = lines.length > 3 || chars.length > 220;
  return {
    kind: 'command',
    text: truncated ? chars.slice(0, 219).join('').trimEnd() + '…' : chars.join(''),
    truncated,
  };
}

type LineStats = { added: number; removed: number; write: boolean };
const lineCount = (text: string) => (text ? text.replace(/\r?\n$/, '').split('\n').length : 0);
function totalStats(parts: (LineStats | undefined)[]): LineStats | undefined {
  if (!parts.length) return;
  const total = { added: 0, removed: 0, write: true };
  for (const part of parts) {
    if (!part) return;
    total.added += part.added;
    total.removed += part.removed;
    total.write &&= part.write;
  }
  return total;
}
function lineStats(value: unknown): LineStats | undefined {
  if (!value || typeof value !== 'object') return;
  const data = value as Record<string, unknown>;
  const diff = data.diff ?? data.unified_diff ?? data.unifiedDiff;
  if (typeof diff === 'string') {
    let added = 0,
      removed = 0;
    for (const line of diff.split('\n')) {
      if (/^(?:\+\+\+|---)(?:\s|$)/.test(line)) continue;
      if (line.startsWith('+')) added++;
      if (line.startsWith('-')) removed++;
    }
    if (added || removed) return { added, removed, write: false };
  }
  const edits = data.Edits ?? data.edits;
  if (Array.isArray(edits)) return totalStats(edits.map(lineStats));
  const before = data.old_string ?? data.Target ?? data.oldText;
  const after = data.new_string ?? data.Replacement ?? data.newText;
  if (typeof before === 'string' && typeof after === 'string')
    return { added: lineCount(after), removed: lineCount(before), write: false };
  const content = data.Content ?? data.CodeContent ?? data.content;
  if (typeof content === 'string') {
    const deletion = /delete|remove/.test(String(data.kind ?? data.type ?? ''));
    return deletion
      ? { added: 0, removed: lineCount(content), write: false }
      : { added: lineCount(content), removed: 0, write: true };
  }
}

function filePreview(stats: LineStats | undefined, files: number): Preview | undefined {
  if (!stats) return files ? { kind: 'files', text: `涉及 ${files} 个文件` } : undefined;
  return stats.write
    ? { kind: 'files', text: `写入 ${stats.added} 行` }
    : { kind: 'diff', text: `+${stats.added} / -${stats.removed} 行` };
}

// Presentation only: the native approval request and the decision are never rewritten.
// Suppress Codex transport bookkeeping and alternative (persistent) approval choices.
const codexMetadata = new Set([
  'kind',
  'threadId',
  'turnId',
  'itemId',
  'startedAtMs',
  'environmentId',
  'approvalId',
  'commandActions',
  'availableDecisions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
]);
export function approvalPresentation(
  params: unknown,
  workspace: string,
  codex = false,
  commandExpected = false,
  tool?: string,
): Pick<Interaction, 'detail' | 'approvalSections' | 'approvalSummary'> {
  const data =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : { request: params };
  const sections: NonNullable<Interaction['approvalSections']> = [];
  const command =
    typeof data.command === 'string' && data.command.trim() ? data.command : undefined;
  if (command) sections.push({ label: labels.command!, value: command });
  else if (commandExpected || (codex && data.kind === 'command'))
    sections.push({
      label: labels.command!,
      value: 'Agent 未提供具体命令；请拒绝并在原生终端确认。',
    });
  const executionCwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : undefined;
  const differentDirectory =
    !!executionCwd && executionCwd !== workspace && !sameWorkspace(executionCwd, workspace);
  sections.push(
    { label: labels.cwd!, value: executionCwd ?? '原生未单独提供' },
    { label: '会话默认目录', value: workspace },
  );
  for (const key of ['reason', 'description'])
    if (data[key] != null && data[key] !== '')
      sections.push({ label: labels[key]!, value: readable(data[key]) });
  for (const [key, value] of Object.entries(data)) {
    if (
      ['cwd', 'reason', 'description'].includes(key) ||
      (key === 'command' && typeof value === 'string') ||
      (codex && codexMetadata.has(key)) ||
      value == null
    )
      continue;
    sections.push({ label: labels[key] ?? key, value: readable(value) });
  }
  const facts =
    executionCwd && !differentDirectory
      ? [{ label: '工作目录', value: compact(workspace, 240) }]
      : [
          { label: labels.cwd!, value: compact(executionCwd ?? '原生未单独提供', 240) },
          { label: '会话默认目录', value: compact(workspace, 240) },
        ];
  let operation = tool ? `调用 ${compact(tool, 60)}` : '执行原生工具操作',
    caution: string | undefined;
  let preview: Preview | undefined;
  if (command) {
    preview = commandPreview(command);
    const summary = commandSummary(command);
    operation = summary.operation;
    caution = summary.caution;
    facts.push({ label: '执行器', value: summary.executors });
    for (const fact of summary.facts ?? [])
      facts.push({ ...fact, value: redactToolText(fact.value, Infinity) });
    if (codex && Array.isArray(data.commandActions)) {
      const hints: string[] = [];
      for (const action of data.commandActions) {
        if (!action || typeof action !== 'object') continue;
        const { type, path, name, query } = action;
        const label =
          type === 'read'
            ? '读取'
            : type === 'listFiles'
              ? '列出文件'
              : type === 'search'
                ? '搜索'
                : undefined;
        if (label)
          hints.push([label, query, path ?? name].filter((v) => typeof v === 'string').join(' '));
      }
      if (hints.length) facts.push({ label: '原生操作提示', value: compact(hints.join('、')) });
    }
    const hosts = new Set<string>();
    let urls = 0;
    for (const match of command.matchAll(/https?:\/\/[^\s'"<>\\]+/g)) {
      try {
        const url = new URL(match[0]);
        hosts.add(url.hostname);
        urls++;
      } catch {
        /* Not a literal URL. */
      }
    }
    if (hosts.size)
      facts.push({ label: '命令含网址', value: compact(`${urls} 处 · ${[...hosts].join('、')}`) });
  } else if (commandExpected || (codex && data.kind === 'command')) {
    operation = '未提供具体命令';
    caution = '请拒绝并在原生终端确认。';
  } else if (typeof (data.file_path ?? data.path) === 'string' && !data.changes) {
    operation = tool === 'Read' ? '读取文件' : '操作文件';
    facts.push({ label: '文件路径', value: compact(String(data.file_path ?? data.path)) });
    preview = filePreview(lineStats(data), 0);
  } else if (data.changes) {
    const entries = Array.isArray(data.changes)
      ? data.changes.map((v) => [undefined, v] as const)
      : typeof data.changes === 'object'
        ? Object.entries(data.changes)
        : [];
    const actions: string[] = [],
      targets: string[] = [];
    for (const [key, value] of entries) {
      const change = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
      const kind =
        change.kind && typeof change.kind === 'object'
          ? (change.kind as Record<string, unknown>)
          : {};
      const type = String(kind.type ?? change.kind ?? change.type ?? '');
      const path = key ?? change.path ?? change.file_path;
      const move = kind.movePath ?? kind.move_path ?? change.movePath ?? change.move_path;
      actions.push(
        /delete|remove/.test(type) ? '删除文件' : move ? '移动或重命名文件' : '修改文件',
      );
      targets.push(
        `${typeof path === 'string' ? compact(path) : '动态或未知路径'}${typeof move === 'string' ? ` → ${compact(move)}` : ''}`,
      );
    }
    preview = filePreview(
      totalStats(entries.map(([, value]) => lineStats(value))) ?? lineStats(data),
      targets.length,
    );
    const operations = [...new Set(actions)].sort(
      (a, b) => Number(b === '删除文件') - Number(a === '删除文件'),
    );
    operation = operations.length ? operations.join('、') : '文件修改（具体范围待核对）';
    if (targets.length)
      facts.push({
        label: '影响文件',
        value:
          targets.slice(0, 8).join('\n') +
          (targets.length > 8 ? `\n另有 ${targets.length - 8} 项，查看完整请求。` : ''),
      });
  } else if (data.networkApprovalContext) operation = '申请网络访问权限';
  else if (data.additionalPermissions || data.grantRoot) operation = '申请额外执行权限';
  else if (typeof data.permission === 'string') {
    operation = `申请 ${compact(data.permission, 50)} 工具权限`;
    caution = '原生仅提供权限类型或匹配范围，不能据此确认本次具体操作；请核对完整请求。';
  }
  const directoryNote = differentDirectory
    ? '本次执行目录不同，批准不会修改会话设置。'
    : !executionCwd
      ? '未提供执行目录，不能据此确认实际路径。'
      : undefined;
  caution = [directoryNote, caution].filter(Boolean).join('\n') || undefined;
  // Native declarations remain explicitly attributed; these are not a model's safety assessment.
  for (const section of sections) {
    if (
      [labels.cwd!, '会话默认目录', '执行命令', '原内容', '新内容', '内容'].includes(
        section.label,
      ) ||
      !section.value.trim() ||
      (section.label === '文件路径' && typeof data.file_path === 'string') ||
      (!command &&
        [
          'path',
          'Target',
          'Replacement',
          'Content',
          'CodeContent',
          'diff',
          'unified_diff',
          'unifiedDiff',
          'Edits',
          'edits',
          'oldText',
          'newText',
          '文件修改',
        ].includes(section.label) &&
        !!preview) ||
      (section.label === '操作说明' && (section.value === command || section.value === tool))
    )
      continue;
    facts.push({
      label:
        section.label === '申请原因' || section.label === '操作说明'
          ? `Agent ${section.label}`
          : section.label,
      value: [
        '申请原因',
        '操作说明',
        '额外权限',
        '网络访问',
        '授权目录',
        '权限类型',
        '授权匹配范围',
        '本会话授权规则',
        '超时设置',
      ].includes(section.label)
        ? compact(redactToolText(section.value, Infinity), 100)
        : '已提供，查看完整请求。',
    });
  }
  const priorities = [
    '工作目录',
    'Agent 申请原因',
    '操作明细',
    '原生操作提示',
    '影响文件',
    '涉及服务',
    '服务操作',
    '额外权限',
    '网络访问',
    '授权目录',
    '权限类型',
    '授权匹配范围',
    '执行器',
    '命令含网址',
    '文件路径',
  ];
  const primary = facts.filter(
    (f) => [labels.cwd!, '会话默认目录'].includes(f.label) || priorities.includes(f.label),
  );
  const secondary = facts.filter((f) => !primary.includes(f));
  const serviceFacts = primary.filter((f) =>
    ['操作明细', '影响文件', '涉及服务', '服务操作'].includes(f.label),
  );
  const limit = Math.max(6, primary.length);
  const visibleFacts = [
    ...serviceFacts,
    ...primary.filter((f) => !serviceFacts.includes(f)),
    ...secondary,
  ].slice(0, limit);
  if (facts.length > visibleFacts.length)
    visibleFacts.push({
      label: '其他参数',
      value: `${facts.length - visibleFacts.length} 项，查看完整请求。`,
    });
  if (preview)
    visibleFacts.unshift({
      label:
        preview.kind === 'command' ? '命令预览' : preview.kind === 'diff' ? '变更行数' : '文件概览',
      value: preview.text,
    });
  return {
    approvalSections: sections,
    approvalSummary: {
      operation,
      ...(preview ? { preview } : {}),
      facts: visibleFacts,
      ...(caution ? { caution } : {}),
    },
    detail: sections.map((s) => `${s.label}\n${s.value}`).join('\n\n'),
  };
}
