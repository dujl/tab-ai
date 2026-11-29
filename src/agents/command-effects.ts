import {
  pythonScript,
  pythonSubprocessCommands,
  pythonTokens,
  serviceControlSummary,
} from './service-control-summary.js';

type Parsed = { argv: string[]; complex: boolean };
type Effect = { operation: string; target: string; rank: number };
const short = (s: string) => {
  const chars = Array.from(s);
  return chars.slice(0, 160).join('') + (chars.length > 160 ? '…（完整内容见详情）' : '');
};
const target = (args: string[]) =>
  short(args.filter((v) => !v.startsWith('-')).join('、')) || '动态或未提供目标';
function urlTarget(value: string) {
  try {
    const u = new URL(value);
    return `${u.origin}${u.pathname}${u.search ? '（查询参数省略）' : ''}`;
  } catch {
    return '动态地址（查看完整请求）';
  }
}
// Split only unquoted shell control operators. This is presentation analysis,
// never a parser used to authorize or execute a request.
function statements(source: string) {
  if (/<<\s*['"]?\w+/.test(source)) return [source];
  const parts: string[] = [];
  let start = 0,
    quote = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(source[i - 1]!))) {
      const end = source.indexOf('\n', i);
      parts.push(source.slice(start, i));
      if (end < 0) return parts.filter((p) => p.trim());
      start = end + 1;
      i = end;
      continue;
    }
    if (';&|\n'.includes(c)) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts.filter((p) => p.trim());
}
function sqlEffect(sql: string): Effect | undefined {
  // Ignore quoted values and SQL comments when locating executable keywords.
  const code = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:''|[^'])*'/g, "''");
  const verbs = [
    ...code.matchAll(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER|CREATE|GRANT|REVOKE)\b/gi),
  ].map((m) => m[1]!.toUpperCase());
  if (!verbs.length) return;
  const tables = [...code.matchAll(/\b(?:FROM|INTO|UPDATE|TABLE)\s+([\w."`]+)/gi)].map(
    (m) => m[1]!,
  );
  return {
    operation: verbs.some((v) => ['DROP', 'TRUNCATE', 'DELETE'].includes(v))
      ? '删除数据库数据或结构'
      : '修改数据库数据或结构',
    target: `${target(tables)}（${[...new Set(verbs)].join('/')}）`,
    rank: 95,
  };
}
function argvEffects(argv: string[]): Effect[] {
  const a = [...argv];
  while (/^[A-Za-z_]\w*=/.test(a[0] ?? '')) a.shift();
  const exe = a.shift()?.split('/').at(-1) ?? '';
  if (exe === 'sudo' || exe === 'doas')
    return [
      { operation: '以提升权限执行命令', target: '系统权限；具体命令见完整请求', rank: 100 },
      ...argvEffects(a),
    ];
  if (exe === 'uv' && a[0] === 'run') {
    a.shift();
    while (['--no-sync', '--offline', '--frozen', '--locked', '--no-project'].includes(a[0] ?? ''))
      a.shift();
    if (a[0]?.startsWith('-')) return [];
    return argvEffects(a);
  }
  if (['rm', 'rmdir'].includes(exe))
    return [{ operation: '删除文件或目录', target: target(a), rank: 100 }];
  if (['chmod', 'chown'].includes(exe))
    return [{ operation: '修改文件权限或所有者', target: target(a), rank: 90 }];
  if (exe === 'security')
    return [{ operation: '访问或管理系统钥匙串', target: a[0] ?? '具体动作见完整请求', rank: 90 }];
  if (['ssh', 'scp', 'rsync'].includes(exe))
    return [
      {
        operation: exe === 'ssh' ? '建立 SSH 连接或远程执行' : '传输或同步文件',
        target: '远程目标与参数见完整请求',
        rank: 85,
      },
    ];
  if (['kill', 'killall', 'pkill'].includes(exe))
    return [{ operation: '向进程发送信号', target: short(a.join(' ')), rank: 90 }];
  if (exe === 'systemctl' || exe === 'service') {
    const action = a.find((v) => /^(restart|stop|start|reload|disable|enable)$/.test(v));
    if (action)
      return [
        {
          operation: /restart|reload/.test(action) ? '系统服务重启或重载' : '系统服务控制',
          target: `${action}：${target(a.filter((v) => v !== action))}`,
          rank: 90,
        },
      ];
  }
  if (
    ['docker', 'kubectl'].includes(exe) &&
    a.some((v) => /^(restart|stop|kill|rm|delete|apply|scale|rollout)$/.test(v))
  )
    return [
      {
        operation: exe === 'docker' ? '修改容器或容器服务' : '修改 Kubernetes 资源',
        target: short(a.join(' ')),
        rank: 90,
      },
    ];
  if (exe === 'git') {
    if (a[0] === '-C') a.splice(0, 2);
    const op = a[0];
    if (op === 'push')
      return [
        {
          operation: '推送 Git 远程仓库',
          target:
            short(
              a
                .slice(1)
                .map((v) => (v.includes('://') ? urlTarget(v) : v))
                .join(' '),
            ) || '默认远程及分支（原生配置）',
          rank: 90,
        },
      ];
    if (op && ['reset', 'clean', 'restore', 'checkout'].includes(op))
      return [{ operation: '变更 Git 工作区或历史', target: short(a.join(' ')), rank: 90 }];
  }
  if (['npm', 'pnpm', 'yarn'].includes(exe) && a[0] === 'publish')
    return [
      {
        operation: '发布软件包',
        target: target(a.slice(1)) || '当前项目及原生 registry 配置',
        rank: 90,
      },
    ];
  if (['npm', 'pnpm', 'yarn'].includes(exe) && ['install', 'add', 'ci'].includes(a[0] ?? ''))
    return [
      {
        operation: '安装依赖并可能执行安装脚本',
        target: '当前项目；依赖与安装选项见完整请求',
        rank: 70,
      },
    ];
  if (['psql', 'mysql', 'sqlite3'].includes(exe)) {
    const sql =
      a.find((_v, i) => a[i - 1] === '-c' || a[i - 1] === '-e') ??
      (exe === 'sqlite3' ? a[1] : undefined);
    return sql && sqlEffect(sql)
      ? [sqlEffect(sql)!]
      : [
          {
            operation: '执行数据库命令（影响待核对）',
            target: '连接、SQL 或脚本见完整请求',
            rank: 65,
          },
        ];
  }
  if (exe === 'curl') {
    const batches: string[][] = [[]];
    for (const v of a) {
      if (v === '--next') batches.push([]);
      else batches.at(-1)!.push(v);
    }
    return batches.flatMap((args): Effect[] => {
      let method = '',
        data = false,
        upload = false,
        unknown = false,
        output: string | undefined;
      const urls: string[] = [];
      const uploads: string[] = [];
      const values = new Set([
        '--max-time',
        '--connect-timeout',
        '--retry',
        '-H',
        '--header',
        '-u',
        '--user',
        '-A',
        '--user-agent',
        '-x',
        '--proxy',
        '--cacert',
      ]);
      for (let i = 0; i < args.length; i++) {
        const v = args[i]!;
        if (/^https?:\/\//.test(v)) {
          urls.push(urlTarget(v));
          continue;
        }
        if (v === '--url') {
          urls.push(urlTarget(args[++i] ?? ''));
          continue;
        }
        if (v.startsWith('--url=')) {
          urls.push(urlTarget(v.slice(6)));
          continue;
        }
        if (v === '-X' || v === '--request') {
          method = args[++i] ?? '未知';
          continue;
        }
        if (v.startsWith('--request=')) {
          method = v.slice(10);
          continue;
        }
        if (/^-X.+/.test(v)) {
          method = v.slice(2);
          continue;
        }
        if (/^(--data(?:-\w+)?|--form(?:-\w+)?)(=|$)/.test(v) || /^-[dF]/.test(v)) {
          data = true;
          const value =
            !v.includes('=') && (v.startsWith('--') || v.length === 2)
              ? args[++i]
              : v.startsWith('--')
                ? v.slice(v.indexOf('=') + 1)
                : v.slice(2);
          const file = value?.match(/(?:^|=)@([^;]+)/)?.[1];
          if (file) uploads.push(file);
          continue;
        }
        if (v === '--upload-file' || v.startsWith('--upload-file=') || /^-T/.test(v)) {
          upload = true;
          const file =
            v === '--upload-file' || v === '-T'
              ? args[++i]
              : v.startsWith('--')
                ? v.slice(v.indexOf('=') + 1)
                : v.slice(2);
          if (file) uploads.push(file);
          continue;
        }
        if (v === '-o' || v === '--output') {
          output = args[++i];
          continue;
        }
        if (v.startsWith('--output=')) {
          output = v.slice(9);
          continue;
        }
        if (/^-o.+/.test(v)) {
          output = v.slice(2);
          continue;
        }
        if (v === '--head' || /^-[fsSIL]*I[fsSIL]*$/.test(v)) {
          method ||= 'HEAD';
          continue;
        }
        if (v === '--get' || v === '-G') {
          method = 'GET';
          continue;
        }
        if (values.has(v)) {
          i++;
          continue;
        }
        if (v === '--config' || v === '-K') {
          unknown = true;
          i++;
          continue;
        }
        if (
          /^-[fsSL]+$/.test(v) ||
          [
            '--fail',
            '--fail-early',
            '--silent',
            '--show-error',
            '--location',
            '--compressed',
          ].includes(v)
        )
          continue;
        unknown = true;
      }
      method = (method || (upload ? 'PUT' : data ? 'POST' : 'GET')).toUpperCase();
      const operation = unknown
        ? '执行网络请求（部分参数未解析）'
        : method === 'DELETE'
          ? '请求删除远端资源'
          : data || upload || !['GET', 'HEAD'].includes(method)
            ? '向接口提交数据或修改请求'
            : `发送 HTTP ${method} 请求`;
      const effects: Effect[] = [
        {
          operation,
          target: `${urls.join('、') || '动态地址'}（${unknown ? '方法待核对' : method}）`,
          rank: data || upload || !['GET', 'HEAD'].includes(method) || unknown ? 80 : 40,
        },
      ];
      if (output) effects.push({ operation: '将响应写入文件', target: output, rank: 35 });
      if (uploads.length)
        effects.push({ operation: '发送本地文件', target: target(uploads), rank: 85 });
      if (args.includes('--location') || args.some((v) => /^-[fsSIL]*L[fsSIL]*$/.test(v)))
        effects.push({
          operation: '跟随网络重定向',
          target: '后续目的地址由服务响应决定',
          rank: 45,
        });
      return effects;
    });
  }
  if (exe === 'pytest' || (/^python\d*$/.test(exe) && a[0] === '-m' && a[1] === 'pytest'))
    return [
      {
        operation: '运行 pytest 测试',
        target: target(a.filter((v) => v !== '-m' && v !== 'pytest')),
        rank: 30,
      },
    ];
  return [];
}
function pythonEffects(script: string): Effect[] {
  const ts = pythonTokens(script),
    effects: Effect[] = [];
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    if (t.quoted) continue;
    const args = ts.slice(i + 2, i + 4);
    if (ts[i + 1]?.value !== '(') continue;
    if (
      (t.value === 'urlopen' ||
        (ts[i - 2]?.value === 'requests' &&
          ['get', 'post', 'put', 'patch', 'delete', 'head'].includes(t.value))) &&
      args[0]?.quoted
    ) {
      effects.push({
        operation: ['post', 'put', 'patch', 'delete'].includes(t.value)
          ? '向接口提交修改请求'
          : '发送 HTTP 请求',
        target:
          urlTarget(args[0].value) + (args[1]?.value === '+' ? '（地址后续部分为动态表达式）' : ''),
        rank: ['post', 'put', 'patch', 'delete'].includes(t.value) ? 80 : 40,
      });
    }
    if (['execute', 'executescript', 'executemany'].includes(t.value) && args[0]?.quoted) {
      const effect = sqlEffect(args[0].value);
      if (effect) effects.push(effect);
    }
    if (
      ['unlink', 'rmdir', 'rmtree', 'remove'].includes(t.value) &&
      ts[i - 1]?.value === '.' &&
      ['os', 'shutil'].includes(ts[i - 2]?.value ?? '')
    ) {
      effects.push({
        operation: '删除文件或目录',
        target: args[0]?.quoted ? args[0].value : '脚本动态路径（查看完整请求）',
        rank: 100,
      });
    }
    if (['write_text', 'write_bytes'].includes(t.value) && ts[i - 1]?.value === '.')
      effects.push({
        operation: '写入文件',
        target: '脚本计算的文件路径（查看完整请求）',
        rank: 50,
      });
  }
  return effects;
}
export function commandEffectSummary(source: string, parse: (source: string) => Parsed) {
  const effects: Effect[] = [],
    serviceFacts: { label: string; value: string }[] = [];
  function inspect(source: string, depth = 0) {
    if (depth > 3) return;
    for (const statement of statements(source)) {
      const p = parse(statement);
      while (/^[A-Za-z_]\w*=/.test(p.argv[0] ?? '')) p.argv.shift();
      const script = pythonScript(statement, p.argv);
      const service = serviceControlSummary(statement, p.argv, p.complex);
      if (service) {
        effects.push({ operation: service.operation, target: service.facts[0]!.value, rank: 90 });
        serviceFacts.push(...service.facts);
      }
      const inspectArgv = (argv: string[]) => {
        if (
          ['sh', 'bash', 'zsh', 'dash'].includes(argv[0]?.split('/').at(-1) ?? '') &&
          argv.length === 3 &&
          /^-[a-z]*c[a-z]*$/.test(argv[1] ?? '')
        )
          inspect(argv[2]!, depth + 1);
        else effects.push(...argvEffects(argv));
      };
      inspectArgv(p.argv);
      if (script) {
        for (const argv of pythonSubprocessCommands(script)) inspectArgv(argv);
        effects.push(...pythonEffects(script));
      }
    }
  }
  inspect(source);
  if (!effects.length) return;
  const unique = [...new Map(effects.map((e) => [`${e.operation}:${e.target}`, e])).values()].sort(
    (a, b) => b.rank - a.rank,
  );
  const operations = [...new Set(unique.map((e) => e.operation))];
  // Preserve the familiar simple test label; a test plus deletion must not look like a test.
  if (unique.length === 1 && operations[0] === '运行 pytest 测试') return;
  const lines = unique.slice(0, 8).map((e) => `${e.operation}：${short(e.target)}`);
  if (unique.length > 8) lines.push(`另有 ${unique.length - 8} 项，查看完整请求。`);
  return {
    operation: `${operations[0]}${operations.length > 1 ? ` · 另含 ${operations.length - 1} 类操作` : ''}`,
    facts: operations[0]?.startsWith('系统服务')
      ? [...serviceFacts, { label: '操作明细', value: lines.join('\n') }]
      : [{ label: '操作明细', value: lines.join('\n') }, ...serviceFacts],
    caution: '以上为从原生请求识别的操作，可能包含其他或动态行为；完整请求及审批范围保持不变。',
  };
}
