import { lstat, mkdtemp, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkpointPrefix, git, resolveCommit, validatePath } from './git-command.js';
import { changedFiles, detectGitRepo, porcelain } from './git-workspace.js';

export interface TurnCheckpointRecord {
  runId: string;
  preRef: string;
  postRef: string;
  branch?: string;
  files: { path: string; status: string; additions?: number; deletions?: number }[];
  additions: number;
  deletions: number;
  at: number;
}

async function temporaryIndex<T>(job: (env: NodeJS.ProcessEnv) => Promise<T>) {
  const temp = await mkdtemp(join(tmpdir(), 'tab-ai-index-'));
  try {
    return await job({ GIT_INDEX_FILE: join(temp, 'index'), GIT_LITERAL_PATHSPECS: '1' });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function captureCheckpoint(
  dir: string,
  label: string,
  options: { maxFiles?: number } = {},
) {
  try {
    const repo = await detectGitRepo(dir);
    if (!repo.isGit) return { ok: false as const, reason: 'not_git' };
    if (!repo.head) return { ok: false as const, reason: 'no_head' };
    const { repoRoot, head, branch } = repo;
    if ((await porcelain(repoRoot, options.maxFiles ?? 5000)).truncated)
      return { ok: false as const, reason: 'too_many_files' };
    const safeLabel = label
      .split('/')
      .map((part) => part.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 120) || '_')
      .join('/');
    const ref = checkpointPrefix + safeLabel;
    return await temporaryIndex(async (env) => {
      await git(repoRoot, ['read-tree', head], env);
      await git(repoRoot, ['add', '-A', '--', '.'], env);
      const tree = (await git(repoRoot, ['write-tree'], env)).trim();
      const commit = (
        await git(
          repoRoot,
          [
            '-c',
            'user.name=tab-ai',
            '-c',
            'user.email=checkpoint@tab-ai.local',
            'commit-tree',
            tree,
            '-p',
            head,
            '-m',
            'tab-ai checkpoint ' + safeLabel,
          ],
          env,
        )
      ).trim();
      await git(repoRoot, ['update-ref', ref, commit], env);
      return { ok: true as const, ref, commit, tree, branch };
    });
  } catch {
    return { ok: false as const, reason: 'checkpoint_failed' };
  }
}

export async function summarizeCheckpointDiff(dir: string, preRef: string, postRef: string) {
  const refs = await Promise.all([resolveCommit(dir, preRef), resolveCommit(dir, postRef)]);
  const { files } = await changedFiles(dir, refs);
  let additions = 0,
    deletions = 0;
  const summary = files.map((file) => {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
    return {
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
    };
  });
  return { hasChanges: files.length > 0, files: summary, additions, deletions };
}

async function removeAdded(root: string, path: string) {
  const file = join(root, path);
  // Never follow a replaced parent symlink outside the worktree.
  for (let parent = dirname(file); parent !== root; parent = dirname(parent)) {
    if (!(await lstat(parent)).isDirectory()) throw Error('回滚路径已变化');
  }
  await unlink(file);
  for (let parent = dirname(file); parent !== root; parent = dirname(parent)) {
    try {
      await rmdir(parent);
    } catch {
      break;
    }
  }
}

export async function revertToCheckpoint(
  dir: string,
  targetRef: string,
  options: { paths?: string[] } = {},
) {
  if (!targetRef.startsWith(checkpointPrefix)) throw Error('无效的快照引用');
  const repo = await detectGitRepo(dir);
  if (!repo.isGit) throw Error('当前目录不是 Git 仓库');
  const root = repo.repoRoot;
  const target = await resolveCommit(root, targetRef);
  const selected = options.paths && new Set(options.paths);
  if (selected) {
    if (!selected.size) throw Error('请选择要回滚的文件');
    for (const path of selected) validatePath(path);
  }
  const safety = await captureCheckpoint(root, 'safety/pre-revert-' + Date.now());
  if (!safety.ok) throw Error('无法创建安全备份，未回滚：' + safety.reason);
  // Treat renames as delete + add so that the new name also gets removed.
  const changes = (
    await git(root, ['diff', '--no-renames', '--name-status', '-z', target, safety.commit, '--'])
  ).split('\0');
  const unselected: string[] = [];
  const added: string[] = [],
    restore: string[] = [];
  for (let i = 0; i < changes.length - 1; i += 2) {
    const path = changes[i + 1]!;
    if (selected && !selected.has(path)) {
      if (changes[i] === 'A') unselected.push(path);
    } else {
      validatePath(path, 'workspace');
      (changes[i] === 'A' ? added : restore).push(path);
    }
  }
  // An ignored file may now occupy a path present in the old tree. Git checkout
  // can overwrite it, so refuse before making any changes in that case.
  const ignored = (
    await git(root, [
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
    ])
  )
    .split('\0')
    .filter(Boolean);
  const affected = new Set([...restore, ...added]);
  const parents = new Set<string>();
  for (const path of affected) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      parents.add(path.slice(0, i));
  }
  function overlaps(path: string) {
    if (affected.has(path) || parents.has(path)) return true;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (affected.has(path.slice(0, i))) return true;
    }
    return false;
  }
  if (ignored.some((path) => overlaps(path.replace(/\/$/, ''))))
    throw Error('回滚路径包含被 Git 忽略的文件，未回滚');
  if (unselected.some(overlaps)) throw Error('回滚路径与未选择的文件冲突，未回滚');
  await temporaryIndex(async (env) => {
    await git(root, ['read-tree', target], env);
    for (const path of added) await removeAdded(root, path);
    if (restore.length) {
      await git(root, ['checkout', target, '--', ...(selected ? restore : ['.'])], env);
    }
  });
  return {
    ok: true as const,
    restoredRef: targetRef,
    safetyRef: safety.ref,
    revertedFiles: [...affected],
  };
}
