import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  canonicalApprovalPath as canonical,
  insideApprovalRoot as inside,
  protectedApprovalPath as protectedPath,
} from './approval-paths.js';
import { readCommand, testProject, workspaceDirectory } from './approval-command-tiers.js';
import type { ApprovalEvidence, ApprovalRisk } from './approval-risk.js';

type Assessment = Pick<ApprovalRisk, 'level' | 'rule' | 'reason' | 'category' | 'profile'>;
type Parsed = { commands: string[][]; complete: boolean };
const unknown = (reason: string): Assessment => ({
  level: 'unknown',
  rule: 'command-unresolved',
  reason,
});
const high = (reason: string, rule = 'external-or-destructive'): Assessment => ({
  level: 'high',
  rule,
  reason,
});

// Authorization grammar, deliberately independent of the presentation parser.
// In approval mode, keep stage boundaries and recognize only the two exact
// stderr suffixes. Literal parsing for configuration and execution evidence
// never treats a pipeline as a list of independent invocations.
// The scan mode only finds high-risk operations. Its partial commands must
// never be used to authorize a request or to establish execution evidence.
function parse(
  source: string,
  mode: 'literal' | 'evidence' | 'scan' | 'approval' = 'literal',
  separators: string[] = [],
): Parsed {
  const scan = mode === 'scan';
  const substitutions: { end: string; quote: string }[] = [];
  let redirect = false;
  const commands: string[][] = [];
  let argv: string[] = [],
    word = '',
    started = false,
    quote = '',
    complete = !scan;
  const token = () => {
    if (started && !redirect) argv.push(word);
    if (started) redirect = false;
    word = '';
    started = false;
  };
  const command = () => {
    token();
    if (argv.length) commands.push(argv);
    else complete = false;
    argv = [];
    redirect = false;
  };
  if (!source || (!scan && (source.length > 32000 || source.includes('\0'))))
    return { commands, complete: false };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (scan && !quote && c === substitutions.at(-1)?.end) {
      command();
      quote = substitutions.pop()!.quote;
      continue;
    }
    if (scan && quote !== "'" && (c === '`' || (c === '$' && source[i + 1] === '('))) {
      command();
      substitutions.push({ end: c === '$' ? ')' : '`', quote });
      if (c === '$') i++;
      quote = '';
      continue;
    }
    if (quote) {
      if (c === quote) {
        quote = '';
        continue;
      }
      if (quote === '"' && (c === '$' || c === '`')) complete = false;
      if (c === '\\' && quote === '"') {
        const next = source[++i];
        if (next === undefined || !['$', '`', '"', '\\'].includes(next)) complete = false;
        word += next ?? '';
      } else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
      continue;
    }
    if (c === '\\') {
      const next = source[++i];
      if (scan && next === '\n') continue;
      if (next === undefined || next === '\n' || next === '\r') complete = false;
      word += next ?? '';
      started = true;
      continue;
    }
    if (scan && '<>'.includes(c)) {
      // Drop the optional descriptor and the redirect target, including
      // redirects preceding the executable or between git and its subcommand.
      if (/^\d+$/.test(word)) started = false;
      token();
      redirect = true;
      if (source[i + 1] === '&') i++;
      continue;
    }
    if (mode === 'approval') {
      if (!started && argv.length && c === '2') {
        const stderr = /^2>(?:&1|\/dev\/null)[ \t]*(?=$|\||&&)/.exec(source.slice(i));
        if (stderr) {
          i += stderr[0].length - 1;
          continue;
        }
      }
      if (c === '|') {
        command();
        separators.push(c);
        continue;
      }
      if (
        c === ';' ||
        c === '[' ||
        (c === '=' && !started) ||
        (/\s/.test(c) && c !== ' ' && c !== '\t')
      )
        complete = false;
    }
    if (c === ';' || c === '\n' || (scan && '|&()'.includes(c))) {
      command();
      continue;
    }
    if (c === '&' && source[i + 1] === '&') {
      if (mode === 'approval') separators.push('&&');
      command();
      i++;
      continue;
    }
    // Only after execution: a literal output file and optional stderr merge leave
    // the command's exit status intact. Never use this for permission decisions.
    if (
      mode === 'evidence' &&
      !started &&
      argv.length &&
      (c === '>' || c === '1') &&
      /^1?>>?[ \t]*[a-zA-Z0-9_./-]+(?:[ \t]+2>&1)?[ \t]*$/.test(source.slice(i))
    )
      break;
    if ('|&<>$`*?{}()~'.includes(c) || (c === '#' && !started)) complete = false;
    if (/\s/.test(c)) {
      token();
      continue;
    }
    word += c;
    started = true;
  }
  if (quote) complete = false;
  token();
  if (argv.length) commands.push(argv);
  else if (/[;&]\s*$/.test(source)) complete = false;
  if (mode === 'approval' && separators.length !== commands.length - 1) complete = false;
  return { commands, complete };
}
const shells = new Set(['sh', 'bash', 'zsh']);
function expandEvidence(source: string, depth = 0): Parsed {
  if (depth > 3) return { commands: [], complete: false };
  const parsed = parse(source, 'evidence'),
    commands: string[][] = [];
  let complete = parsed.complete;
  for (const argv of parsed.commands) {
    const exe = basename(argv[0] ?? '');
    if (shells.has(exe)) {
      // Exact, common native shell wrappers only; no positional shell arguments.
      if (
        ![exe, `/bin/${exe}`, `/usr/bin/${exe}`].includes(argv[0]!) ||
        argv.length !== 3 ||
        !['-c', '-lc'].includes(argv[1] ?? '')
      ) {
        complete = false;
        continue;
      }
      const nested = expandEvidence(argv[2]!, depth + 1);
      commands.push(...nested.commands);
      complete &&= nested.complete;
    } else commands.push(argv);
  }
  return { commands, complete };
}
// Consumers of execution evidence need literal invocations, not words appearing
// in echo/which output or scripts whose control flow cannot be established.
export function validationCommandArguments(source: string): string[][] | undefined {
  const parsed = expandEvidence(source);
  return parsed.complete ? parsed.commands : undefined;
}
function bounded(path: string, cwd: string, root: string): boolean {
  try {
    const actual = canonical(resolve(cwd, path));
    return inside(actual, root) && !protectedPath(actual);
  } catch {
    return false;
  }
}
function project(cwd: string, root: string): string | undefined {
  let dir = cwd;
  while (inside(dir, root)) {
    for (const name of ['pytest.ini', '.pytest.ini', 'pyproject.toml', 'setup.cfg', 'tox.ini']) {
      try {
        const path = join(dir, name);
        const size = statSync(path).size;
        if (
          canonical(path) !== path ||
          !inside(path, root) ||
          !statSync(path).isFile() ||
          size > 256000
        )
          return;
        const text = readFileSync(path, 'utf8');
        if (
          name === 'pyproject.toml'
            ? /^\[(?:project|tool\.pytest(?:\.ini_options)?)\]/m.test(text)
            : /^\[(?:pytest|tool:pytest)\]/m.test(text)
        )
          return configPaths(text, name, dir, root) ? dir : undefined;
      } catch {}
    }
    if (dir === root) break;
    dir = dirname(dir);
  }
}
function configPaths(text: string, name: string, cwd: string, root: string): boolean {
  // This is path evidence, not a TOML/INI interpreter or a claim about fixture
  // effects. Complex config syntax stays manual instead of being guessed.
  const toml = name.endsWith('.toml');
  const section = text.match(
    toml
      ? /^\[tool\.pytest\.ini_options\][ \t]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m
      : /^\[(?:pytest|tool:pytest)\][ \t]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m,
  )?.[1];
  if (!section) return true;
  for (const key of ['testpaths', 'pythonpath']) {
    const match = section.match(
      new RegExp(
        toml
          ? `^[ \\t]*${key}[ \\t]*=[ \\t]*(\\[[\\s\\S]*?\\]|[^\\n]+)`
          : `^[ \\t]*${key}[ \\t]*=[ \\t]*([^\\n]*(?:\\n[ \\t]+[^\\n]*)*)`,
        'm',
      ),
    );
    if (!match) continue;
    let values: string[];
    if (toml) {
      const source = match[1]!.replace(/#[^\n]*/g, '').trim();
      const tokens = source.match(/"[^"\\]*"|'[^'\\]*'/g) ?? [];
      if (
        !source.startsWith('[') ||
        !source.endsWith(']') ||
        source.replace(/"[^"\\]*"|'[^'\\]*'|[\s,\[\]]/g, '') ||
        !tokens.length
      )
        return false;
      values = tokens.map((v) => v.slice(1, -1));
    } else {
      const parsed = parse(match[1]!.replace(/\n/g, ' '));
      if (!parsed.complete || parsed.commands.length !== 1) return false;
      values = parsed.commands[0]!;
    }
    if (values.some((v) => /[*?{}$`]/.test(v) || !bounded(v, cwd, root))) return false;
  }
  return true;
}
function executable(path: string, names: RegExp, cwd: string, root: string): boolean {
  if (!names.test(basename(path))) return false;
  // Bare commands use the native toolchain/PATH under project trust. Project
  // launchers (including venv interpreter symlinks) are trusted project code;
  // this exception never applies to test targets, output or extra file grants.
  return (
    !path.includes('/') ||
    bounded(path, cwd, root) ||
    (bounded(dirname(resolve(cwd, path)), cwd, root) && !protectedPath(resolve(cwd, path))) ||
    (isAbsolute(path) &&
      ['/usr/bin/', '/bin/', '/usr/local/bin/', '/opt/homebrew/'].some((prefix) =>
        path.startsWith(prefix),
      ) &&
      !path.split('/').includes('..'))
  );
}
function environment(argv: string[], cwd: string, root: string) {
  let offset = 0;
  while (/^[A-Za-z_]\w*=/.test(argv[offset] ?? '')) {
    const value = argv[offset++]!,
      equal = value.indexOf('='),
      key = value.slice(0, equal),
      data = value.slice(equal + 1);
    if (['UV_CACHE_DIR', 'PYTHONPYCACHEPREFIX', 'TMPDIR', 'TEMP', 'TMP'].includes(key)) {
      if (!data || !bounded(data, cwd, root)) return;
    } else if (!(
      ['PYTHONDONTWRITEBYTECODE', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD'].includes(key) &&
      ['0', '1'].includes(data)
    ))
      return;
  }
  return argv.slice(offset);
}
const testFlags = new Set([
  '--disable-warnings',
  '--no-header',
  '--no-summary',
  '--collect-only',
  '--co',
  '--lf',
  '--last-failed',
  '--ff',
  '--failed-first',
  '--nf',
  '--new-first',
  '--cache-clear',
  '--strict-markers',
  '--strict-config',
  '--showlocals',
  '--setup-show',
  '--setup-plan',
  '--runxfail',
  '--trace-config',
]);
const testValues = new Set([
  '-k',
  '-m',
  '--maxfail',
  '--tb',
  '--capture',
  '--durations',
  '--durations-min',
  '--color',
  '--code-highlight',
  '--assert',
  '--show-capture',
  '--log-level',
  '--log-cli-level',
]);
const testPaths = new Set([
  '--junitxml',
  '--junit-xml',
  '--ignore',
  '--confcutdir',
  '--rootdir',
  '-c',
]);
function pytest(
  argv: string[],
  cwd: string,
  root: string,
  evidence: ApprovalEvidence,
): Assessment | undefined {
  let a = environment(argv, cwd, root);
  if (!a) return;
  if (basename(a[0] ?? '') === 'uv') {
    if (!executable(a[0]!, /^uv$/, cwd, root) || a[1] !== 'run') return;
    a = a.slice(2);
    let noSync = false;
    while (
      ['--no-sync', '--offline', '--frozen', '--locked', '--no-progress'].includes(a[0] ?? '')
    ) {
      noSync ||= a[0] === '--no-sync';
      a.shift();
    }
    // Dependency installation and its hooks are a separate operation.
    if (!noSync) return unknown('uv run 未限定 --no-sync，可能安装依赖；请单独确认依赖变更。');
  }
  if (
    executable(a[0] ?? '', /^python(?:3(?:\.\d+)?)?$/, cwd, root) &&
    a[1] === '-m' &&
    a[2] === 'pytest'
  )
    a = a.slice(2);
  if (!executable(a[0] ?? '', /^pytest(?:-[\d.]+)?$/, cwd, root)) return;
  const projectRoot = project(cwd, root);
  if (!projectRoot)
    return unknown('尚未找到本工作区的 Python/pytest 项目配置，需要确认项目测试范围。');
  for (let i = 1; i < a.length; i++) {
    const arg = a[i]!,
      equal = arg.indexOf('='),
      flag = equal < 0 ? arg : arg.slice(0, equal);
    const value = () => (equal < 0 ? a[++i] : arg.slice(equal + 1));
    if (/^-[qvxs]+$/.test(arg) || testFlags.has(arg)) continue;
    if (testValues.has(flag)) {
      if (!value()) return unknown('测试选项缺少参数。');
      continue;
    }
    if (testPaths.has(flag)) {
      const path = value();
      if (!path || !bounded(path, cwd, root))
        return high(
          '测试配置、报告或收集路径超出本会话工作区或涉及受保护路径。',
          'test-path-boundary',
        );
      if (flag === '-c') {
        try {
          const file = resolve(cwd, path);
          if (
            statSync(file).size > 256000 ||
            !configPaths(readFileSync(file, 'utf8'), basename(file), dirname(file), root)
          )
            return unknown('自定义 pytest 配置的收集路径无法限定在本会话工作区。');
        } catch {
          return unknown('无法读取自定义 pytest 配置。');
        }
      }
      continue;
    }
    // basetemp deletes its target. It is not a generic output option.
    if (flag === '--basetemp')
      return unknown('pytest --basetemp 会清理目标目录，本次需要单独确认。');
    if (arg === '--') {
      for (const path of a.slice(i + 1))
        if (!bounded(path.split('::')[0]!, cwd, root))
          return high('测试目标超出本会话工作区。', 'test-path-boundary');
      break;
    }
    if (arg.startsWith('-'))
      return unknown('测试包含未适配的插件或执行选项，需要确认其影响；不会仅按 pytest 名称允许。');
    if (!bounded(arg.split('::')[0]!, cwd, root))
      return high('测试目标超出本会话工作区或涉及受保护路径。', 'test-path-boundary');
  }
  const permissions = testPermissions(evidence, cwd, root);
  if (permissions) return permissions;
  return {
    level: 'medium',
    category: 'project-test',
    rule: 'trusted-project-test',
    reason:
      '本会话可信项目的 pytest 回归；允许测试代码、插件、临时测试服务及本次原生执行权限，不代表操作系统隔离。',
    profile: {
      id: 'trusted-project-test',
      project: projectRoot,
      permissionScope: 'native-request',
    },
  };
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function testPermissions(e: ApprovalEvidence, cwd: string, root: string): Assessment | undefined {
  const data = record(e.input) ?? {};
  if (data.grantRoot)
    return high('测试另外申请了文件系统根授权，需要单独确认。', 'test-permission-boundary');
  const extra = record(data.additionalPermissions);
  if (e.extraPermissions && !extra) return unknown('无法核验测试申请的额外权限。');
  if (!extra) return;
  if (Object.keys(extra).some((k) => !['network', 'fileSystem'].includes(k)))
    return unknown('测试额外权限包含未适配字段。');
  if (extra.network != null) {
    const network = record(extra.network);
    if (
      !network ||
      Object.keys(network).some((k) => k !== 'enabled') ||
      (network.enabled != null && typeof network.enabled !== 'boolean')
    )
      return unknown('测试网络权限格式未适配。');
    if (network.enabled === true)
      return high('本次新增通用网络权限，无法仅限本机。需单独确认。', 'network-expansion');
  }
  if (extra.fileSystem != null) {
    const fs = record(extra.fileSystem);
    if (!fs || Object.keys(fs).some((k) => !['read', 'write', 'entries'].includes(k)))
      return unknown('测试额外文件系统权限格式未适配。');
    for (const kind of ['read', 'write']) {
      const paths = fs[kind];
      if (paths == null) continue;
      if (
        !Array.isArray(paths) ||
        paths.some((p) => typeof p !== 'string' || !isAbsolute(p) || !bounded(p, cwd, root))
      )
        return high('测试申请的额外文件权限超出本会话工作区。', 'test-permission-boundary');
    }
    if (fs.entries != null) {
      if (!Array.isArray(fs.entries)) return unknown('测试文件系统条目格式未适配。');
      for (const item of fs.entries) {
        const entry = record(item),
          path = record(entry?.path);
        if (
          !entry ||
          Object.keys(entry).some((k) => !['access', 'path'].includes(k)) ||
          !['read', 'write', 'deny'].includes(String(entry.access)) ||
          !path ||
          path.type !== 'path' ||
          Object.keys(path).some((k) => !['type', 'path'].includes(k)) ||
          typeof path.path !== 'string'
        )
          return unknown('测试文件权限包含非字面路径或未适配条目。');
        if (!isAbsolute(path.path) || !bounded(path.path, cwd, root))
          return high('测试申请的额外文件权限超出本会话工作区。', 'test-permission-boundary');
      }
    }
  }
  if (extra.fileSystem != null) return unknown('本次另申请文件系统权限，需核对完整读写范围。');
}
function processRead(argv: string[]): boolean {
  return (
    ['/usr/bin/pgrep', 'pgrep'].includes(argv[0] ?? '') &&
    argv.length >= 2 &&
    argv.slice(1, -1).every((v) => /^-[flnox]+$/.test(v)) &&
    !argv.at(-1)!.startsWith('-')
  );
}
function localRead(argv: string[], cwd: string, root: string): Assessment | undefined {
  if (!['curl', '/usr/bin/curl'].includes(argv[0] ?? '')) return;
  const batches: string[][] = [[]];
  for (const v of argv.slice(1)) {
    if (v === '--next') batches.push([]);
    else batches.at(-1)!.push(v);
  }
  const inspectionPath =
    /^(?:\/(?:health|healthz|ready|readyz|status|metrics)|\/api\/(?:health|status|collection-tasks)|\/(?:index\.html)?|\/assets\/[\w./-]+)$/;
  for (const args of batches) {
    let urls = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!,
        eq = a.indexOf('='),
        flag = eq < 0 ? a : a.slice(0, eq);
      const value = () => (eq < 0 ? args[++i] : a.slice(eq + 1));
      if (/^-[fsSI]+$/.test(a) || ['--fail', '--silent', '--show-error', '--head'].includes(a))
        continue;
      if (['--max-time', '--connect-timeout', '--retry'].includes(flag)) {
        const v = value();
        if (!v || !/^\d+(?:\.\d+)?$/.test(v)) return unknown('HTTP 检查参数不完整。');
        continue;
      }
      if (['-o', '--output'].includes(flag)) {
        const v = value();
        if (!v || !bounded(v, cwd, root))
          return high('HTTP 输出路径越界或涉及受保护路径。', 'path-boundary');
        continue;
      }
      if (['-X', '--request'].includes(flag)) {
        if (!['GET', 'HEAD'].includes(value() ?? ''))
          return high('HTTP 请求包含非只读方法，需要确认目标操作。');
        continue;
      }
      let url = a;
      if (flag === '--url') url = value() ?? '';
      else if (a.startsWith('-'))
        return unknown('HTTP 请求含未适配选项，不能证明是限定的本机只读检查。');
      try {
        const u = new URL(url);
        if (
          u.protocol !== 'http:' ||
          !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname) ||
          u.username ||
          u.password ||
          u.search ||
          u.hash ||
          !inspectionPath.test(u.pathname)
        )
          return unknown('HTTP 目标不在已适配的本机只读检查范围。');
        urls++;
      } catch {
        return unknown('HTTP 目标无法解析。');
      }
    }
    if (!urls) return unknown('HTTP 请求缺少明确目标。');
  }
  return {
    level: 'medium',
    category: 'local-inspection',
    rule: 'loopback-inspection',
    reason:
      '本会话发起限定本机健康/状态/静态资源读取；不跟随重定向、不发送请求体，输出位于工作区。',
    profile: { id: 'local-inspection', permissionScope: 'native-request' },
  };
}
const dangerousExecutables = new Set([
  'sudo',
  'doas',
  'launchctl',
  'systemctl',
  'service',
  'kill',
  'killall',
  'pkill',
  'chmod',
  'chown',
  'security',
  'osascript',
  'scp',
  'rsync',
  'ssh',
  'rm',
  'rmdir',
  'mkfs',
  'dd',
  'docker',
  'kubectl',
  'su',
  'chroot',
  'mount',
  'umount',
  'iptables',
  'nft',
  'ufw',
  'useradd',
  'usermod',
  'passwd',
  'crontab',
]);
const dangerousGitKey =
  /^(?:core\.(?:sshcommand|fsmonitor|hookspath|pager|editor)|credential\.helper|alias\..*)(?:=|$)/i;
function dangerousGit(args: string[]): boolean {
  let i = 0;
  while (args[i]?.startsWith('-')) {
    const flag = args[i++]!;
    if (flag === '--') break;
    if (flag.startsWith('-c')) {
      const config = flag === '-c' ? args[i++] : flag.slice(2);
      if (config && dangerousGitKey.test(config)) return true;
    } else if (['-C', '--git-dir', '--work-tree'].includes(flag)) i++;
  }
  const sub = args[i++];
  const rest = args.slice(i);
  switch (sub) {
    case 'branch':
      return rest.some((a) => ['-D', '--delete', '-f', '--force'].includes(a));
    case 'config':
      return rest.some((a) => a === '--global' || a === '--system' || dangerousGitKey.test(a));
    case 'remote':
      return ['add', 'set-url'].includes(rest.find((a) => !a.startsWith('-')) ?? '');
    default:
      return ['push', 'reset', 'clean', 'checkout', 'restore'].includes(sub ?? '');
  }
}

// Options taking a separate value. Other wrapper flags are switches or have
// attached values. A wrapper is transparent only for detecting high risk.
const wrapperValues = new Map<string, string[]>([
  ['env', ['-u', '-C', '--unset', '--chdir']],
  ['command', []],
  ['nice', ['-n', '--adjustment']],
  ['nohup', []],
  ['timeout', ['-k', '-s', '--signal', '--kill-after']],
  ['taskset', ['-c', '--cpu-list']],
  ['stdbuf', ['-i', '-o', '-e']],
  ['time', ['-f', '-o', '--format', '--output']],
  [
    'xargs',
    [
      '-n',
      '-P',
      '-I',
      '-L',
      '-d',
      '-s',
      '-a',
      '-E',
      '--max-args',
      '--max-procs',
      '--replace',
      '--max-lines',
      '--delimiter',
    ],
  ],
]);
function peelWrappers(argv: string[], depth: number) {
  let i = 0;
  for (;;) {
    while (/^[A-Za-z_]\w*=/.test(argv[i] ?? '')) i++;
    const name = basename(argv[i] ?? '');
    const values = wrapperValues.get(name);
    if (!values || depth >= 6) return { name, args: argv.slice(i + 1), depth };
    depth++;
    i++;
    let mask = name === 'taskset';
    while (argv[i]?.startsWith('-')) {
      const flag = argv[i++]!;
      if (flag === '--') break;
      if (name === 'env' && (flag === '-S' || flag === '--split-string') && argv[i]) {
        const words = parse(argv[i]!, 'scan').commands[0] ?? [];
        argv = [...words, ...argv.slice(i + 1)];
        i = 0;
        continue;
      }
      if (
        name === 'taskset' &&
        (['-p', '--pid', '--cpu-list'].includes(flag) || flag.startsWith('-c'))
      )
        mask = false;
      if (values.includes(flag)) i++;
    }
    if (name === 'timeout' || (mask && /^(?:0x)?[\da-f,]+$/i.test(argv[i] ?? ''))) i++;
  }
}

function curlUpload(args: string[]): boolean {
  let upload = false;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const data =
      /^(?:--(?:data(?:-raw|-binary|-urlencode|-ascii)?|form|upload-file|json)(?:=(.*))?$|-[fsSLk]*[dFT](.*)$)/s.exec(
        arg,
      );
    if (data) {
      upload = true;
      if (!(data[1] || data[2]) && !arg.includes('=')) i++;
    } else if (arg === '--url') targets.push(args[++i] ?? '');
    else if (arg.startsWith('--url=')) targets.push(arg.slice(6));
    else if (
      [
        '-X',
        '--request',
        '-H',
        '--header',
        '-o',
        '--output',
        '--max-time',
        '--connect-timeout',
      ].includes(arg)
    )
      i++;
    else if (!arg.startsWith('-')) targets.push(arg);
  }
  if (!upload) return false;
  if (args.some((arg) => /@./s.test(arg)) || !targets.length) return true;
  return targets.some((target) => {
    try {
      const url = new URL(target.includes('://') ? target : 'http://' + target);
      return (
        !['localhost', '[::1]'].includes(url.hostname) && !/^127\.\d+\.\d+\.\d+$/.test(url.hostname)
      );
    } catch {
      return true;
    }
  });
}

const bypassFlag =
  /^(?:--dangerously-bypass-approvals-and-sandbox|--dangerously-skip-permissions|--sandbox=false|--yolo)$/;
function scanCommand(command: string, depth: number): Assessment | undefined {
  // Split first to keep scanning linear even for long repeated command names.
  const pipeline = command.split('|');
  if (
    pipeline.some(
      (part, i) =>
        i > 0 &&
        /^\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh\b/.test(part) &&
        /\b(?:curl|wget)\b/.test(pipeline[i - 1]!),
    )
  )
    return high('命令将远程下载内容直接交给 shell 执行，需要人工确认。', 'remote-code-exec');
  const { commands } = parse(command, 'scan');
  for (const original of commands) {
    const { name, args, depth: used } = peelWrappers(original, depth);
    if (args.some((arg) => bypassFlag.test(arg)) || original.some((arg) => bypassFlag.test(arg)))
      return high('命令请求跳过审批或关闭沙箱，需要人工确认。', 'sandbox-bypass');
    if (shells.has(name) && used < 6) {
      const flag = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
      const script = args[flag + 1];
      if (flag >= 0 && script) {
        const nested = scanCommand(script, used + 1);
        if (nested) return nested;
      }
    }
    if (
      (name === 'curl' && curlUpload(args)) ||
      (name === 'wget' && args.some((a) => /^--post-(?:data|file)(?:=|$)/.test(a)))
    )
      return high(
        '命令可能上传本地数据或向外部地址发送请求体，需要人工确认。',
        'data-exfiltration',
      );
    if (
      dangerousExecutables.has(name) ||
      (name === 'git' && dangerousGit(args)) ||
      (['npm', 'pnpm', 'yarn'].includes(name) && args.find((a) => !a.startsWith('-')) === 'publish')
    )
      return high('命令包含系统/进程控制、删除、发布或其他高影响操作，需要人工确认。');
  }
}
export function detectHighRiskCommand(command: string): Assessment | undefined {
  return scanCommand(command, 0);
}

export function assessCommand(evidence: ApprovalEvidence, cwd: string, root: string): Assessment {
  const detected = detectHighRiskCommand(evidence.command ?? '');
  if (detected) return detected;
  return assessSequence(evidence.command ?? '', evidence, cwd, root, 0);
}

function assessSequence(
  source: string,
  evidence: ApprovalEvidence,
  cwd: string,
  root: string,
  depth: number,
): Assessment {
  const separators: string[] = [];
  const parsed = parse(source, 'approval', separators);
  if (!parsed.complete || !parsed.commands.length)
    return unknown('命令包含未适配的 shell 语法或动态展开，不能自动批准。');
  const results: Assessment[] = [];
  for (const [index, argv] of parsed.commands.entries()) {
    if (argv[0] === 'cd' && index === 0 && argv.length === 2 && separators[0] === '&&') {
      const next = workspaceDirectory(argv[1]!, cwd, root);
      if (!next) return unknown('工作目录无法核验。');
      cwd = next;
      continue;
    }
    let result: Assessment | undefined;
    const exe = basename(argv[0]!);
    const read =
      !evidence.extraPermissions && readCommand(argv, cwd, root, separators[index - 1] === '|');
    if (
      shells.has(exe) &&
      depth < 3 &&
      [exe, '/bin/' + exe, '/usr/bin/' + exe].includes(argv[0]!) &&
      argv.length === 3 &&
      ['-c', '-lc'].includes(argv[1]!)
    ) {
      result = assessSequence(argv[2]!, evidence, cwd, root, depth + 1);
    } else if (argv.length === 1 && argv[0] === '/bin/pwd' && !evidence.extraPermissions)
      result = {
        level: 'low',
        rule: 'literal-pwd',
        reason: '查看已核验的实际工作目录。',
        category: 'workspace-read',
      };
    else if ((processRead(argv) || read === 'process-inspection') && !evidence.extraPermissions)
      result = {
        level: 'low',
        rule: 'process-inspection',
        reason: '查询进程；搜索字符串作为数据处理，不执行其中的命令名。',
        category: 'process-inspection',
      };
    else if (read)
      result = {
        level: 'low',
        category: 'workspace-read',
        rule: 'workspace-read-command',
        reason: '工作区内只读检查命令。',
      };
    else {
      result = pytest(argv, cwd, root, evidence);
      if (!result && !evidence.extraPermissions) {
        const project = testProject(argv, cwd, root);
        result = project
          ? {
              level: 'medium',
              category: 'project-test',
              rule: 'trusted-project-test',
              reason: '运行当前项目的测试、检查或构建，可能执行项目代码。',
              profile: { id: 'trusted-project-test', project, permissionScope: 'native-request' },
            }
          : localRead(argv, cwd, root);
      }
    }
    results.push(result ?? unknown('命令不在已适配的项目测试或只读检查范围。'));
  }
  const highRisk = results.find((r) => r.level === 'high');
  if (highRisk) return highRisk;
  const unresolved = results.find((r) => r.level === 'unknown');
  if (unresolved) return unresolved;
  if (results.length > 1) {
    if (results.every((r) => r.level === 'low'))
      return {
        level: 'low',
        category: 'workspace-read',
        rule: 'workspace-read-command',
        reason: '已逐项核验只读检查命令。',
      };
    if (separators.includes('|')) return unknown('管道仅允许逐项核验的只读命令。');
    if (
      results.some(
        (r) =>
          r.category !== results[0]?.category ||
          r.profile?.project !== results[0]?.profile?.project,
      )
    )
      return unknown('组合中包含不同操作，不能复用单项授权。');
    const highest = results.find((r) => r.level === 'medium') ?? results[0]!;
    return {
      ...highest,
      rule: 'bounded-command-batch',
      category: 'bounded-commands',
      reason: `组合包含 ${results.length} 个已适配操作，按其中最高风险授权；每次仍逐项核验。${highest.reason}`,
    };
  }
  return results[0]!;
}
