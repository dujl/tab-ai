import { lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  canonicalApprovalPath,
  insideApprovalRoot,
  protectedApprovalPath,
} from './approval-paths.js';

// Reject ambiguous paths before normalization. In particular a symlink followed
// by ".." need not resolve to its lexical parent.
function readable(path: string, cwd: string, root: string, directory = false): boolean {
  if (!path || /[\x00-\x1f]/.test(path) || path.split(/[/\\]/).includes('..')) return false;
  const file = resolve(cwd, path);
  if (!insideApprovalRoot(file, root) || protectedApprovalPath(file, 'read')) return false;
  try {
    if (canonicalApprovalPath(file) !== file) return false;
    const info = lstatSync(file, { throwIfNoEntry: false });
    return directory
      ? !!info?.isDirectory()
      : !info || info.isDirectory() || (info.isFile() && info.nlink === 1);
  } catch {
    return false;
  }
}

export function workspaceDirectory(path: string, cwd: string, root: string) {
  if (!path.startsWith('-') && readable(path, cwd, root, true)) return resolve(cwd, path);
}

const displayFlags = new Map([
  ['ls', /^(?:-[laAh1FtSrRd]+|--color(?:=always|=auto|=never)?)$/],
  ['cat', /^-[AbEenstTv]+$/],
  ['head', /^-[qv]+$/],
  ['tail', /^-[qv]+$/],
  ['wc', /^-[clmwL]+$/],
  ['nl', /^-b[atn]$/],
  ['stat', /^-(?:f|t)$/],
  ['file', /^-[biN]+$/],
]);

function display(
  exe: string,
  args: string[],
  path: (v: string) => boolean,
  piped: boolean,
): boolean {
  const flags = displayFlags.get(exe);
  if (!flags) return false;
  let operands = 0,
    options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (options && arg === '--') {
      options = false;
      continue;
    }
    if (options && arg.startsWith('-') && arg !== '-') {
      if (flags.test(arg)) continue;
      if (exe === 'head' || exe === 'tail') {
        if (/^(?:-[nc]|--(?:lines|bytes)=)[+-]?\d+$/.test(arg)) continue;
        if (['-n', '-c', '--lines', '--bytes'].includes(arg) && /^[+-]?\d+$/.test(args[++i] ?? ''))
          continue;
      }
      if (exe === 'stat' && ['-c', '--format', '--printf'].includes(arg) && args[++i]) continue;
      if (exe === 'stat' && /^--(?:format|printf)=.+$/.test(arg)) continue;
      if (exe === 'nl' && arg === '-b' && /^[atn]$/.test(args[++i] ?? '')) continue;
      return false;
    }
    if (arg === '-' ? !piped : !path(arg)) return false;
    operands++;
  }
  return operands > 0 || exe === 'ls' || (piped && !['stat', 'file'].includes(exe));
}

function search(exe: string, args: string[], path: (v: string) => boolean): boolean {
  const rg = exe === 'rg';
  // Options such as -e and --files change the role of the first positional
  // argument even if they occur later. Resolve that role before checking paths.
  const operands: string[] = [];
  let explicitPattern = false,
    options = true;
  const flags = rg ? /^-[inHhFSswxlcvqoaIUP]+$/ : /^-[inHhFEswxlLcvqoabIPGr]+$/;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (options && a === '--') {
      options = false;
      continue;
    }
    if (options && a.startsWith('-') && a !== '-') {
      if (rg && a === '--files') {
        explicitPattern = true;
        continue;
      }
      if (flags.test(a)) continue;
      if (
        /^--(?:line-number|ignore-case|fixed-strings|word-regexp|files-with-matches|count|no-heading|heading|no-filename|with-filename|color=(?:never|always|auto))$/.test(
          a,
        )
      )
        continue;
      if (/^-[ABCm]\d+$/.test(a)) continue;
      if (/^-[ABCm]$/.test(a) && /^\d+$/.test(args[++i] ?? '')) continue;
      if (['-f', '--file', '-e', '--regexp'].includes(a) || /^--(?:file|regexp)=/.test(a)) {
        const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
        if (value === undefined || ((a === '-f' || a.startsWith('--file')) && !path(value)))
          return false;
        explicitPattern = true;
        continue;
      }
      if (rg && ['-g', '--glob', '-t', '--type', '-T', '--type-not'].includes(a) && args[++i])
        continue;
      if (rg && /^--(?:glob|type|type-not)=.+$/.test(a)) continue;
      return false;
    }
    operands.push(a);
  }
  if (!explicitPattern && !operands.length) return false;
  return operands.slice(explicitPattern ? 0 : 1).every((a) => a === '-' || path(a));
}

function findFiles(args: string[], path: (v: string) => boolean) {
  if (args.some((a) => /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(a)))
    return false;
  let predicates = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!predicates && !a.startsWith('-') && a !== '!') {
      if (!path(a)) return false;
      continue;
    }
    predicates = true;
    if (['-not', '!', '-o', '-a', '-print', '-print0'].includes(a)) continue;
    if (
      !['-name', '-iname', '-path', '-type', '-maxdepth', '-mindepth', '-size', '-mtime'].includes(
        a,
      ) ||
      !args[++i] ||
      (args[i]!.startsWith('-') && a !== '-mtime' && a !== '-size')
    )
      return false;
  }
  return true;
}

function gitRead(args: string[], cwd: string, root: string) {
  let i = 0;
  while (i < args.length) {
    const flag = args[i]!;
    if (flag === '--no-pager' || flag === '-P') i++;
    else if (flag === '-C') {
      const dir = workspaceDirectory(args[i + 1] ?? '', cwd, root);
      if (!dir) return false;
      cwd = dir;
      i += 2;
    } else break;
  }
  const sub = args[i++];
  if (!sub) return false;
  const rest = args.slice(i);
  if (sub === 'tag' || sub === 'branch') {
    const list = rest.includes('-l') || rest.includes('--list');
    if (sub === 'tag' && rest.length && !list) return false;
    return rest.every(
      (a) =>
        a === '--list' ||
        a === '-l' ||
        (sub === 'branch' && /^(?:-[arv]+|--(?:all|remotes|show-current|verbose))$/.test(a)) ||
        (list && !a.startsWith('-') && !protectedApprovalPath(a, 'read')),
    );
  }
  if (
    ![
      'status',
      'diff',
      'log',
      'show',
      'rev-parse',
      'ls-files',
      'describe',
      'shortlog',
      'blame',
    ].includes(sub)
  )
    return false;
  let options = true;
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j]!;
    if (options && arg === '--') {
      options = false;
      continue;
    }
    if (options && arg.startsWith('-')) {
      if (arg === '-n' && (sub === 'log' || sub === 'show') && /^\d+$/.test(rest[j + 1] ?? '')) {
        j++;
        continue;
      }
      if (
        /^(?:-\d+|-n\d+|-U\d+|-[sbpuvzwM]+|--(?:short|branch|porcelain(?:=v[12])?|untracked-files(?:=all|=normal|=no)?|stat|numstat|shortstat|name-only|name-status|cached|staged|check|summary|patch|raw|no-color|no-ext-diff|no-textconv|exit-code|quiet|oneline|graph|all|decorate|no-decorate|no-merges|first-parent|reverse|abbrev-ref|show-toplevel|show-prefix|is-inside-work-tree|verify|others|exclude-standard|modified|deleted|tags|always|long|max-count=\d+|(?:format|pretty|grep|author|since|until)=.*))$/.test(
          arg,
        )
      )
        continue;
      return false;
    }
    if (!readable(arg, cwd, root) || arg.startsWith(':')) return false;
    if (arg.includes(':') && !readable(arg.slice(arg.indexOf(':') + 1), cwd, root)) return false;
  }
  return true;
}

function processList(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (/^(?:aux|ax|-[aAefuxwl]+|\d+(?:,\d+)*)$/.test(flag)) continue;
    if (/^-f?p$/.test(flag) && /^\d+(?:,\d+)*$/.test(args[++i] ?? '')) continue;
    if (
      /^(?:-[aAefuxwl]*o|--format)$/.test(flag) &&
      args[++i]
        ?.split(',')
        .every((field) =>
          /^(?:pid|ppid|stat|etime|pcpu|pmem|rss|cmd|comm|args|user|time)=?$/.test(field),
        )
    )
      continue;
    return false;
  }
  return true;
}

export function readCommand(
  argv: string[],
  cwd: string,
  root: string,
  piped: boolean,
): 'workspace-read' | 'process-inspection' | undefined {
  const name = argv[0]!,
    exe = basename(name),
    args = argv.slice(1);
  if (![exe, '/bin/' + exe, '/usr/bin/' + exe].includes(name) || protectedApprovalPath(cwd, 'read'))
    return;
  const path = (value: string) => readable(value, cwd, root);
  switch (exe) {
    case 'pwd':
      if (args.length) return;
      break;
    case 'rg':
    case 'grep':
      if (!search(exe, args, path)) return;
      break;
    case 'find':
      if (!findFiles(args, path)) return;
      break;
    case 'git':
      if (!gitRead(args, cwd, root)) return;
      break;
    case 'which':
      if (!args.length || !args.every((a) => a === '-a' || /^[\w.+]+[\w.+-]*$/.test(a))) return;
      break;
    case 'uname':
      if (!args.every((a) => /^-[asnrvmpio]+$/.test(a))) return;
      break;
    case 'date':
      if (!args.every((a) => /^(-[uR]|--utc|--iso-8601|\+.*)$/.test(a))) return;
      break;
    case 'ps':
      return processList(args) ? 'process-inspection' : undefined;
    default:
      if (!display(exe, args, path, piped)) return;
  }
  return 'workspace-read';
}

const scripts = new Set([
  'test',
  'check',
  'typecheck',
  'lint',
  'format:check',
  'build',
  'docs:check',
]);
function manifest(argv: string[], cwd: string, root: string) {
  const [exe, sub, script] = argv;
  if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn') {
    if (
      (sub === 'test' && argv.length === 2) ||
      (exe !== 'yarn' && sub === 'run' && argv.length === 3 && scripts.has(script ?? ''))
    )
      return 'package.json';
    return;
  }
  const [runner, action, ...targets] = exe === 'npx' ? argv.slice(1) : argv;
  if (runner === 'tsc' && action === '--noEmit' && !targets.length) return 'package.json';
  const vitest = runner === 'vitest' && action === 'run';
  const cargo = exe === 'cargo' && ['test', 'check', 'clippy'].includes(sub ?? '');
  const go = exe === 'go' && (sub === 'test' || sub === 'vet');
  if (!vitest && !cargo && !go) return;
  for (let i = 0; i < targets.length; i++) {
    const arg = targets[i]!;
    if (
      (cargo &&
        /^(?:--(?:workspace|all|all-features|no-default-features|all-targets|lib|tests|bins|release|locked|frozen|offline|quiet|verbose|no-run|nocapture)|-[qpv])$/.test(
          arg,
        )) ||
      (go && /^-(?:v|race|short|cover|count=\d+|run=.+)$/.test(arg)) ||
      (vitest && /^(?:--coverage|--silent|--reporter=verbose)$/.test(arg))
    )
      continue;
    if (
      (vitest && /^(?:-c|--config(?:=.*)?)$/.test(arg)) ||
      (cargo && /^--manifest-path(?:=.*)?$/.test(arg))
    ) {
      const target = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : targets[++i];
      if (!target || target.startsWith('-') || !readable(target, cwd, root)) return;
    } else if (arg.startsWith('-') || !readable(arg, cwd, root)) return;
  }
  return cargo ? 'Cargo.toml' : go ? 'go.mod' : 'package.json';
}

export function testProject(argv: string[], cwd: string, root: string) {
  const name = manifest(argv, cwd, root);
  if (!name || protectedApprovalPath(cwd, 'read')) return;
  for (let dir = cwd; insideApprovalRoot(dir, root); dir = dirname(dir)) {
    const file = join(dir, name);
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) return stat.isFile() && stat.nlink === 1 ? dir : undefined;
    } catch {
      return;
    }
    if (dir === root) break;
  }
}
