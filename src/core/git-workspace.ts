import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, realpath, symlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { z } from 'zod';
import { git, resolveCommit, validatePath } from './git-command.js';
import { isSensitiveWorkspacePath } from './workspace-document.js';

export interface GitFileStatus {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
  sensitive: boolean;
}
export interface GitStatusSummary {
  isGit: boolean;
  repoRoot?: string;
  branch?: string;
  head?: string;
  isWorktree?: boolean;
  ahead?: number;
  behind?: number;
  dirty: boolean;
  files: GitFileStatus[];
  truncated?: boolean;
}
export interface GitDiffResult {
  isGit: boolean;
  diff: string;
  files: GitFileStatus[];
  truncated: boolean;
  sensitiveOmitted: string[];
}
export interface WorktreeMetadata {
  path: string;
  branch: string;
  repoRoot: string;
  baseHead: string;
  setupNotes?: string[];
}

export async function detectGitRepo(dir: string) {
  const info = await git(dir, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
    '--git-dir',
  ]).catch(() => undefined);
  const [repoRoot, common, gitDir] = info?.trimEnd().split('\n') ?? [];
  if (!repoRoot || !common || !gitDir) return { isGit: false as const };
  const [head, branch] = await Promise.all([
    git(dir, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => ''),
    git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => ''),
  ]);
  return {
    isGit: true as const,
    repoRoot,
    isWorktree: common !== gitDir,
    head: head.trim() || undefined,
    branch: branch.trim() || (head ? 'HEAD' : undefined),
  };
}

function fileStatus(path: string, code: string, previous?: string): GitFileStatus {
  const [x, y] = code;
  const status = /U|AA|DD/.test(code)
    ? 'conflicted'
    : code === '??'
      ? 'untracked'
      : code.includes('R')
        ? 'renamed'
        : /[AC]/.test(code)
          ? 'added'
          : code.includes('D')
            ? 'deleted'
            : 'modified';
  return {
    path,
    status,
    staged: x !== ' ' && x !== '?',
    unstaged: y !== ' ',
    sensitive: isSensitiveWorkspacePath(path) || (!!previous && isSensitiveWorkspacePath(previous)),
  };
}
export async function porcelain(dir: string, limit: number) {
  let overflow = false;
  const raw = await git(dir, ['status', '--porcelain=v1', '-z', '-uall']).catch((err) => {
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      overflow = true;
      return String(err.stdout).slice(0, String(err.stdout).lastIndexOf('\0') + 1);
    }
    throw err;
  });
  const entries = raw.split('\0'),
    files: GitFileStatus[] = [];
  for (let i = 0; i < entries.length - 1; i++) {
    if (files.length >= limit) return { files, truncated: true };
    const entry = entries[i]!,
      code = entry.slice(0, 2);
    files.push(fileStatus(entry.slice(3), code, /[RC]/.test(code) ? entries[++i] : undefined));
  }
  return { files, truncated: overflow };
}
const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
function mergeStats(files: GitFileStatus[], raw: string) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const fields = raw.split('\0');
  for (let i = 0; i < fields.length - 1; i++) {
    const row = fields[i]!,
      first = row.indexOf('\t'),
      second = row.indexOf('\t', first + 1);
    // In -z mode a rename has an empty path followed by old and new names.
    const path = row.slice(second + 1) || fields[(i += 2)]!;
    const file = byPath.get(path);
    if (!file || row.startsWith('-')) continue;
    file.additions = (file.additions ?? 0) + Number(row.slice(0, first));
    file.deletions = (file.deletions ?? 0) + Number(row.slice(first + 1, second));
  }
}
export async function getGitStatus(dir: string): Promise<GitStatusSummary> {
  const repo = await detectGitRepo(dir);
  if (!repo.isGit) return { ...repo, dirty: false, files: [] };
  const cwd = repo.repoRoot;
  const { files, truncated } = await porcelain(cwd, 500);
  const [working, cached, upstream] = await Promise.all([
    git(cwd, [...diffArgs, '--numstat', '-z', '--']),
    git(cwd, [...diffArgs, '--cached', '--numstat', '-z', '--']),
    git(cwd, ['rev-list', '--left-right', '--count', '@{u}...HEAD']).catch(() => ''),
  ]);
  mergeStats(files, working);
  mergeStats(files, cached);
  const [behind, ahead] = upstream.trim().split(/\s+/).map(Number);
  return {
    ...repo,
    dirty: files.length > 0,
    files,
    truncated,
    ...(upstream ? { ahead, behind } : {}),
  };
}

export async function changedFiles(dir: string, refs: string[]) {
  const [names, stats] = await Promise.all(
    ['--name-status', '--numstat'].map((flag) =>
      git(dir, [...diffArgs, '-M', flag, '-z', ...refs, '--']),
    ),
  );
  const fields = names!.split('\0'),
    files: GitFileStatus[] = [],
    excluded = new Set<string>(),
    renameSources = new Map<string, string>();
  for (let i = 0; i < fields.length - 1;) {
    const code = fields[i++]!;
    const previous = /^[RC]/.test(code) ? fields[i++] : undefined;
    const path = fields[i++]!;
    const file = fileStatus(path, ' ' + code[0], previous);
    files.push(file);
    if (previous) renameSources.set(path, previous);
    if (file.sensitive) {
      excluded.add(path);
      if (previous) excluded.add(previous);
    }
  }
  mergeStats(files, stats!);
  return { files, excluded, renameSources };
}

async function untrackedDiff(root: string, path: string) {
  const file = join(root, path);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 65536 || (await realpath(file)) !== file) return '';
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65537));
    const data = buffer.subarray(0, bytesRead);
    if (bytesRead > 65536 || data.includes(0)) return '';
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const header = `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
    if (!content) return header;
    const lines = content.replace(/\n$/, '').split('\n');
    return (
      header +
      `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` +
      lines.map((line) => '+' + line + '\n').join('') +
      (content.endsWith('\n') ? '' : '\\ No newline at end of file\n')
    );
  } finally {
    await handle.close();
  }
}

export async function getGitDiff(
  dir: string,
  options: { baseRef?: string; targetRef?: string; path?: string; maxBytes?: number } = {},
): Promise<GitDiffResult> {
  const { baseRef, targetRef, path, maxBytes = 512_000 } = options;
  if (path !== undefined) validatePath(path, 'diff');
  const repo = await detectGitRepo(dir);
  const result: GitDiffResult = {
    isGit: repo.isGit,
    diff: '',
    files: [],
    truncated: false,
    sensitiveOmitted: [],
  };
  if (!repo.isGit) return result;
  if (path && isSensitiveWorkspacePath(path)) return { ...result, sensitiveOmitted: [path] };
  const cwd = repo.repoRoot;
  const turn = baseRef !== undefined || targetRef !== undefined;
  if (turn && (!baseRef || !targetRef)) throw Error('请同时指定两个 Git 引用');
  const refs = turn
    ? await Promise.all([resolveCommit(cwd, baseRef!), resolveCommit(cwd, targetRef!)])
    : [repo.head ?? '4b825dc642cb6eb9a060e54bf8d69288fbee4904'];
  const { files, excluded, renameSources } = await changedFiles(cwd, refs);
  if (!turn) {
    const { files: status, truncated } = await porcelain(cwd, Infinity);
    result.truncated = truncated;
    const byPath = new Map(status.map((f) => [f.path, f]));
    for (const file of files) {
      const current = byPath.get(file.path);
      if (current) {
        file.staged = current.staged;
        file.unstaged = current.unstaged;
        if (current.sensitive) excluded.add(file.path);
      }
    }
    for (const f of status)
      if (f.status === 'untracked') {
        files.push(f);
        if (f.sensitive) excluded.add(f.path);
      }
  }
  result.sensitiveOmitted = [...excluded].filter((p) => !path || path === p);
  result.files = files.filter((f) => (!path || f.path === path) && !excluded.has(f.path));
  let remaining = Math.max(0, Math.floor(maxBytes));
  function append(value: string) {
    const bytes = Buffer.from(value);
    if (bytes.length > remaining) result.truncated = true;
    result.diff += new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true });
    remaining = Math.max(0, remaining - bytes.length);
  }
  if (result.files.some((f) => f.status !== 'untracked')) {
    // Exclude both sides of sensitive renames, even when a file becomes a directory.
    const paths = [
      ...result.files
        .filter((f) => f.status !== 'untracked')
        .flatMap((f) => {
          const source = renameSources.get(f.path);
          return source ? [':(literal)' + source, ':(literal)' + f.path] : [':(literal)' + f.path];
        }),
      ...[...excluded].map((p) => ':(exclude,literal)' + p),
    ];
    append(
      await git(cwd, [...diffArgs, '-M', ...refs, '--', ...paths]).catch((err) => {
        if (err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
        result.truncated = true;
        return err.stdout as string;
      }),
    );
  }
  for (const f of result.files) {
    if (f.status !== 'untracked') continue;
    if (!remaining) {
      result.truncated = true;
      break;
    }
    append(await untrackedDiff(cwd, f.path).catch(() => ''));
  }
  return result;
}

export async function commitGitChanges(dir: string, options: { message: string; paths: string[] }) {
  const { message, paths } = z
    .object({
      message: z.string().trim().min(1).max(4000),
      paths: z.array(z.string()).min(1).max(200),
    })
    .parse(options);
  if (new Set(paths).size !== paths.length) throw Error('文件路径重复');
  for (const path of paths) {
    validatePath(path);
    if (path.startsWith('-')) throw Error('无效文件路径');
  }
  const repo = await detectGitRepo(dir);
  if (!repo.isGit) throw Error('当前目录不是 Git 仓库');
  const cwd = repo.repoRoot;
  const literal = { GIT_LITERAL_PATHSPECS: '1' };
  // A directory pathspec would stage descendants, including unrequested secrets.
  const [current, original] = await Promise.all([
    git(
      cwd,
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...paths],
      literal,
    ),
    repo.head
      ? git(cwd, ['ls-tree', '-rz', '--name-only', repo.head, '--', ...paths], literal)
      : '',
  ]);
  const matches = new Set(current.split('\0').filter(Boolean));
  const tracked = new Set(original.split('\0').filter(Boolean));
  if (
    [...matches, ...tracked].some((file) => !paths.includes(file)) ||
    paths.some((path) => !matches.has(path) && !tracked.has(path))
  )
    throw Error('请逐个指定要提交的文件');
  // A deletion already staged in the index no longer matches git add.
  const toStage = paths.filter((path) => matches.has(path));
  if (toStage.length) await git(cwd, ['add', '--', ...toStage], literal);
  await git(cwd, ['commit', '-m', message, '--', ...paths], literal);
  return {
    ok: true as const,
    commit: (await git(cwd, ['rev-parse', 'HEAD'])).trim(),
    branch: repo.branch,
    files: paths,
  };
}

const setupSchema = z
  .object({
    copyFiles: z.array(z.string()).max(50).optional(),
    symlinkDirs: z.array(z.string()).max(20).optional(),
  })
  .strict();

async function statIfPresent(path: string) {
  return lstat(path).catch((err) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
}

// Reject symlinks in every component, including dangling destination links.
async function setupPath(root: string, path: string) {
  validatePath(path, 'workspace');
  let current = root;
  for (const segment of path.split('/')) {
    current = join(current, segment);
    if ((await statIfPresent(current))?.isSymbolicLink())
      throw Error('工作树配置路径不能经过符号链接');
  }
  return current;
}
async function readSetup(root: string) {
  const file = await setupPath(root, '.tab-ai/worktree.json');
  const stat = await statIfPresent(file);
  if (!stat) return [];
  if (!stat.isFile() || stat.size > 256000) throw Error('工作树配置文件无效');
  const config = setupSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const entries = [];
  for (const kind of ['copyFiles', 'symlinkDirs'] as const) {
    for (const path of config[kind] ?? []) {
      const source = await setupPath(root, path);
      const stat = await statIfPresent(source);
      if (stat && (kind === 'copyFiles' ? stat.isFile() : stat.isDirectory()))
        entries.push({ kind, path, source });
    }
  }
  return entries;
}

function checkOutside(root: string, path: string) {
  const rel = relative(root, path);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    throw Error('工作树目录必须位于仓库外部');
}

export async function createTaskWorktree(options: {
  repoDir: string;
  worktreesRoot: string;
  shortId: string;
  baseBranch?: string;
}): Promise<WorktreeMetadata> {
  const repo = await detectGitRepo(options.repoDir);
  if (!repo.isGit) throw Error('当前目录不是 Git 仓库，无法创建工作树');
  if (!repo.head) throw Error('Git 仓库尚无提交，请先创建一次提交');
  const { repoRoot } = repo;
  const id = options.shortId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80);
  if (!id) throw Error('工作树标识无效');
  const setup = await readSetup(repoRoot);
  const baseHead = options.baseBranch
    ? (
        await git(repoRoot, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          options.baseBranch + '^{commit}',
        ])
      ).trim()
    : repo.head;
  const root = resolve(options.worktreesRoot);
  checkOutside(repoRoot, root);
  await mkdir(root, { recursive: true });
  const canonical = await realpath(root);
  checkOutside(repoRoot, canonical);
  const group = await setupPath(
    canonical,
    createHash('sha256').update(repoRoot).digest('hex').slice(0, 12),
  );
  await mkdir(group, { recursive: true });
  const path = join(group, id);
  if (await statIfPresent(path)) throw Error('工作树目录已存在');
  const prefix = 'tab-ai/' + id;
  const branches = new Set(
    (await git(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads/tab-ai/'])).split(
      '\n',
    ),
  );
  let branch = prefix;
  for (let i = 2; branches.has('refs/heads/' + branch); i++) branch = prefix + '-' + i;
  await git(repoRoot, ['worktree', 'add', '-b', branch, '--', path, baseHead]);
  try {
    for (const entry of setup) {
      const dest = await setupPath(path, entry.path);
      await mkdir(dirname(dest), { recursive: true });
      if (entry.kind === 'copyFiles') await copyFile(entry.source, dest);
      else if (!(await statIfPresent(dest))) await symlink(entry.source, dest, 'dir');
    }
  } catch (error) {
    await removeTaskWorktree({ repoRoot, worktreePath: path, force: true });
    throw error;
  }
  return { path, branch, repoRoot, baseHead };
}

export async function removeTaskWorktree(options: {
  repoRoot: string;
  worktreePath: string;
  force?: boolean;
}) {
  const { repoRoot, worktreePath, force } = options;
  const target = await realpath(worktreePath);
  const listed = (await git(repoRoot, ['worktree', 'list', '--porcelain', '-z']))
    .split('\0')
    .filter((line) => line.startsWith('worktree '));
  for (const line of listed.slice(1)) {
    if ((await realpath(line.slice(9)).catch(() => undefined)) === target) {
      await git(repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', target]);
      return;
    }
  }
  throw Error('指定路径不是该仓库的附加工作树');
}
