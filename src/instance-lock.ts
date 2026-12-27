import { chmodSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LockInfo {
  pid: number;
  startedAt?: number;
  cmd?: string;
}

function alive({ pid, cmd }: LockInfo): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  if (process.platform === 'linux' && cmd) {
    try {
      return /node|tab-ai/i.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
    } catch {
      // Restricted /proc: retain the lock if the process exists.
    }
  }
  return true;
}

export function readInstanceLock(
  directory: string,
): { path: string; info: LockInfo; alive: boolean } | undefined {
  const path = join(directory, 'daemon.lock');
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let info: LockInfo;
  const invalid = new Error('daemon.lock 无效，请确认没有运行实例后移除该文件');
  try {
    info = /^\d+$/.test(raw) ? { pid: Number(raw) } : JSON.parse(raw);
  } catch {
    throw invalid;
  }
  if (
    !Number.isInteger(info?.pid) ||
    info.pid <= 0 ||
    info.pid > 0x7fffffff ||
    (info.startedAt !== undefined && !Number.isSafeInteger(info.startedAt)) ||
    (info.cmd !== undefined && typeof info.cmd !== 'string')
  )
    throw invalid;
  return { path, info, alive: alive(info) };
}

function removeLock(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function lockDirectory(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, 'daemon.lock');
  const info = { pid: process.pid, startedAt: Date.now(), cmd: process.argv.slice(0, 3).join(' ') };
  for (let attempt = 0; ; attempt++) {
    const lock = readInstanceLock(directory);
    if (lock?.alive) throw new Error(`已有 tab-ai 实例运行中 (pid ${lock.info.pid})`);
    if (lock) {
      // Serialize stale removers. Two independent check/unlink pairs could
      // otherwise delete a newly created lock even when both writers use wx.
      const guard = path + '.cleanup';
      try {
        mkdirSync(guard, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!attempt) continue;
        throw new Error('daemon.lock.cleanup 已存在，请确认是否有其他实例正在清理陈旧锁');
      }
      try {
        const current = readInstanceLock(directory);
        if (current && !current.alive) removeLock(path);
      } finally {
        rmdirSync(guard);
      }
    }
    try {
      writeFileSync(path, JSON.stringify(info), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (attempt) throw new Error('daemon.lock 创建冲突，已有其他实例正在启动，请稍后重试');
    }
  }
  let released = false;
  return () => {
    if (released) return;
    const current = readInstanceLock(directory);
    if (current?.info.pid === process.pid && current.info.startedAt === info.startedAt)
      removeLock(path);
    released = true;
  };
}
