// Presentation only. Never evaluates a script or grants permission.
const actions: Record<string, string> = {
  kill: '发送进程信号',
  stop: '停止服务',
  kickstart: '启动或重启服务',
  bootstrap: '加载服务',
  bootout: '卸载服务',
  load: '加载服务',
  unload: '卸载服务',
  enable: '启用服务',
  disable: '禁用服务',
};
function summaryLines(values: string[]) {
  const lines = values
    .slice(0, 8)
    .map((v) => (v.length > 200 ? v.slice(0, 200) + '…（详见完整请求）' : v));
  if (values.length > lines.length)
    lines.push(`另有 ${values.length - lines.length} 项，详见完整请求。`);
  return lines.join('\n');
}
export function pythonTokens(source: string) {
  return [
    ...source.matchAll(
      /#[^\n]*|'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[A-Za-z_]\w*|[^\s]/g,
    ),
  ]
    .map((m) => m[0])
    .filter((v) => !v.startsWith('#'))
    .map((v) => ({
      value: /^["']/.test(v)
        ? v.slice(
            v.startsWith("'''") || v.startsWith('"""') ? 3 : 1,
            v.startsWith("'''") || v.startsWith('"""') ? -3 : -1,
          )
        : v,
      quoted: /^["']/.test(v),
    }));
}
export function pythonScript(source: string, argv: string[]) {
  let index = 0;
  if (argv[0]?.split('/').at(-1) === 'uv' && argv[1] === 'run') {
    index = 2;
    while (
      ['--no-sync', '--offline', '--frozen', '--locked', '--no-project'].includes(argv[index] ?? '')
    )
      index++;
  }
  let script = '';
  if (/^python(?:\d(?:\.\d+)?)?$/.test(argv[index]?.split('/').at(-1) ?? '')) {
    if (argv[index + 1] === '-c') script = argv[index + 2] ?? '';
    else if (argv[index + 1] === '-') {
      const heredoc = source.match(/<<\s*(['"]?)([A-Za-z_]\w*)\1\s*\r?\n/);
      if (heredoc) {
        const body = source.slice(heredoc.index! + heredoc[0].length);
        const end = body.search(new RegExp(`^${heredoc[2]}\\r?$`, 'm'));
        if (end >= 0) script = body.slice(0, end);
      }
    }
  }
  return script;
}
export function pythonSubprocessCommands(script: string) {
  const calls: string[][] = [];
  const ts = pythonTokens(script),
    bindings = new Map<string, string>();
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    if (
      !t.quoted &&
      ['+', '-', '*', '/', '%'].includes(ts[i + 1]?.value ?? '') &&
      ts[i + 2]?.value === '='
    )
      bindings.delete(t.value);
    if (!t.quoted && /^[A-Za-z_]\w*$/.test(t.value) && ts[i + 1]?.value === '=') {
      bindings.delete(t.value);
      if (ts[i + 2]?.quoted && !['+', '%', '.', '['].includes(ts[i + 3]?.value ?? ''))
        bindings.set(t.value, ts[i + 2]!.value);
    }
    // Only explicit subprocess argv lists; strings containing code are not calls.
    if (
      t.quoted ||
      t.value !== 'subprocess' ||
      ts[i + 1]?.value !== '.' ||
      !['run', 'Popen', 'check_call', 'check_output'].includes(ts[i + 2]?.value ?? '') ||
      ts[i + 3]?.value !== '(' ||
      ts[i + 4]?.value !== '['
    )
      continue;
    const parts: (typeof ts)[] = [[]];
    let depth = 0;
    for (let j = i + 5; j < ts.length; j++) {
      const item = ts[j]!;
      if (!item.quoted && item.value === ']' && depth === 0) break;
      if (!item.quoted && ['(', '[', '{'].includes(item.value)) depth++;
      if (!item.quoted && [')', ']', '}'].includes(item.value)) depth--;
      if (!item.quoted && item.value === ',' && depth === 0) parts.push([]);
      else parts.at(-1)!.push(item);
    }
    const values = parts.map((p) =>
      p
        .map((v) => (v.quoted ? v.value : v.value === '+' ? '' : (bindings.get(v.value) ?? '?')))
        .join(''),
    );
    calls.push(values);
  }
  return calls;
}
export function serviceControlSummary(source: string, argv: string[], complex: boolean) {
  const calls = pythonSubprocessCommands(pythonScript(source, argv));
  // A literal executable/action is still informative when its target is dynamic.
  // This does not make the proposal eligible for automatic approval.
  if (!complex || argv[0]?.split('/').at(-1) === 'launchctl') calls.unshift(argv);
  const relevant = calls.filter(
    (c) => c[0]?.split('/').at(-1) === 'launchctl' && actions[c[1] ?? ''],
  );
  if (!relevant.length) return;
  const services = new Set<string>(),
    steps: string[] = [];
  for (const call of relevant) {
    const target = call.at(-1) ?? '';
    const service = target.split('/').at(-1) ?? '';
    // A partially resolved dynamic target must never be presented as exact.
    const known = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(service);
    services.add(known ? service : '动态目标（查看完整请求）');
    const action = call[1] === 'kill' ? `发送 ${call[2]} 信号` : actions[call[1]!]!;
    steps.push(
      `${known ? service : '动态目标'}：${action}${call.includes('-k') ? '（终止现有进程后重启）' : ''}`,
    );
  }
  return {
    operation:
      relevant.some((c) => c[1] === 'kickstart' && c.includes('-k')) ||
      relevant.some(
        (c) =>
          c[1] === 'kickstart' &&
          relevant.some(
            (prior) => ['kill', 'stop'].includes(prior[1]!) && prior.at(-1) === c.at(-1),
          ),
      )
        ? '系统服务重启'
        : relevant.some((c) => c[1] === 'kickstart')
          ? '系统服务启动或重启'
          : '系统服务控制',
    facts: [
      { label: '涉及服务', value: summaryLines([...services]) },
      { label: '服务操作', value: summaryLines([...new Set(steps)]) },
    ],
    caution: '服务操作由原生命令静态提取，脚本可能包含其他操作；完整请求及审批范围保持不变。',
  };
}
