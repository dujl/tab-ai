import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isSensitiveWorkspacePath } from './workspace-document.js';

const git = promisify(execFile);
const ignoredDirectories = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.cache',
  'target',
]);
interface FileIndex {
  files: string[];
  truncated: boolean;
}
const cache = new Map<string, { at: number; ttl: number; limit: number; index: FileIndex }>();

async function indexDirectory(dir: string, maxFiles: number): Promise<FileIndex> {
  const files: string[] = [];
  let listing: string | undefined;
  let truncated = false;
  try {
    const { stdout } = await git(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd: dir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 4 * 1024 * 1024,
        timeout: 5_000,
      },
    );
    listing = stdout;
  } catch (error) {
    // Keep only complete Git records on overflow. A filesystem walk would expose ignored files.
    const failure = error as { code?: string | number; stdout?: string; killed?: boolean };
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || failure.killed) {
      const partial = failure.stdout ?? '';
      listing = partial.slice(0, partial.lastIndexOf('\0') + 1);
      truncated = true;
    }
  }
  if (listing !== undefined) {
    for (const file of listing.split('\0')) {
      if (!file || isSensitiveWorkspacePath(file)) continue;
      if (files.length === maxFiles) return { files, truncated: true };
      files.push(file);
    }
    return { files, truncated };
  }

  // Limit directory reads too, even for a tree containing mostly empty folders.
  let directoriesLeft = 5000;
  async function walk(relative: string, depth: number): Promise<boolean> {
    if (--directoriesLeft < 0) return false;
    const entries = await readdir(join(dir, relative), { withFileTypes: true }).catch((error) => {
      if (!relative) throw error;
      truncated = true;
      return [];
    });
    for (const entry of entries) {
      const file = relative ? relative + '/' + entry.name : entry.name;
      if (isSensitiveWorkspacePath(file)) continue;
      if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) {
        if (depth === 8) truncated = true;
        else if (!(await walk(file, depth + 1))) return false;
      } else if (entry.isFile()) {
        if (files.length === maxFiles) return false;
        files.push(file);
      }
    }
    return true;
  }
  const complete = await walk('', 0);
  return { files, truncated: truncated || !complete };
}

export async function listWorkspaceFiles(
  dir: string,
  { maxFiles = 5000, ttlMs = 30_000 }: { maxFiles?: number; ttlMs?: number } = {},
): Promise<FileIndex> {
  const key = resolve(dir);
  const limit = Math.max(0, Math.floor(maxFiles));
  let entry = cache.get(key);
  if (
    !entry ||
    Date.now() - entry.at >= Math.min(ttlMs, entry.ttl) ||
    (entry.index.truncated && entry.limit < limit)
  ) {
    const index = await indexDirectory(key, limit);
    entry = { at: Date.now(), ttl: ttlMs, limit, index };
  }
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
  const { files, truncated } = entry.index;
  return { files: files.slice(0, limit), truncated: truncated || files.length > limit };
}

function score(path: string, name: string, query: string): number {
  if (!query) return 0;
  if (name === query) return 6;
  if (name.startsWith(query)) return 5;
  if (path.startsWith(query)) return 4;
  if (name.includes(query)) return 3;
  if (path.includes(query)) return 2;
  let start = 0;
  for (const char of query) {
    const found = path.indexOf(char, start);
    if (found < 0) return -1;
    start = found + char.length;
  }
  return 1;
}

export function searchWorkspaceFiles(files: readonly string[], query: string, limit = 30) {
  const normalized = query.trim().replace(/^@/, '').trimStart().replace(/^\.\//, '').toLowerCase();
  return files
    .map((path) => {
      const slash = path.lastIndexOf('/');
      const name = path.slice(slash + 1);
      return {
        path,
        name,
        dir: path.slice(0, Math.max(0, slash)),
        rank: score(path.toLowerCase(), name.toLowerCase(), normalized),
        depth: path.split('/').length,
      };
    })
    .filter((file) => file.rank >= 0)
    .sort((a, b) => b.rank - a.rank || a.depth - b.depth || a.path.localeCompare(b.path))
    .slice(0, Math.max(0, limit))
    .map(({ path, name, dir }) => ({ path, name, dir }));
}
