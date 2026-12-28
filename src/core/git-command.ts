import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { isAbsolute, win32 } from 'node:path';
import { promisify } from 'node:util';
import { isSensitiveWorkspacePath } from './workspace-document.js';

const run = promisify(execFile);
export const checkpointPrefix = 'refs/tab-ai/checkpoints/';

export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  // Automatic checkouts and private index/ref writes must not invoke repository
  // hooks. Explicit user commits retain their normal Git checks.
  if (env.GIT_INDEX_FILE || args[0] === 'worktree') {
    args = ['-c', 'core.hooksPath=' + devNull, ...args];
  }
  const { stdout } = await run('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...env },
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15_000,
  });
  return stdout;
}

export function validatePath(file: string, mode: 'public' | 'workspace' | 'diff' = 'public') {
  if (
    !file ||
    file.includes('\0') ||
    file.includes('\\') ||
    isAbsolute(file) ||
    win32.isAbsolute(file) ||
    /^[A-Za-z]:/.test(file) ||
    file
      .split('/')
      .some((p) => !p || p === '.' || p === '..' || (mode !== 'diff' && p.toLowerCase() === '.git'))
  )
    throw Error('文件路径无效，必须是仓库内的相对路径');
  if (mode === 'public' && isSensitiveWorkspacePath(file)) throw Error('不允许操作敏感文件');
}

export async function resolveCommit(dir: string, ref: string) {
  if (!/^[0-9a-f]{4,64}$/i.test(ref)) {
    if (!ref.startsWith(checkpointPrefix)) throw Error('无效的 Git 引用');
    await git(dir, ['check-ref-format', ref]);
  }
  return (await git(dir, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])).trim();
}
