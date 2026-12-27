import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const MAX_INLINE_TOOL_CHARS = 16_384;
export interface BlobRef {
  ref: string;
  bytes: number;
}
const validRef = /^[a-f0-9]{64}$/;

export class BlobStore {
  private root: string;
  constructor(dataDir: string) {
    this.root = join(dataDir, 'blobs');
  }

  private directory(path: string, create = false): boolean {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      if (create) throw Error('无效的 blob 目录');
      return false;
    }
    if (create) chmodSync(path, 0o700);
    return true;
  }

  put(text: string): BlobRef {
    const ref = createHash('sha256').update(text).digest('hex');
    const dir = join(this.root, ref.slice(0, 2));
    this.directory(this.root, true);
    this.directory(dir, true);
    const file = join(dir, ref + '.txt');
    const reuse = () => {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
      chmodSync(file, 0o600);
      const now = new Date();
      utimesSync(file, now, now);
      return true;
    };
    if (!reuse()) {
      const tmp = join(dir, randomUUID() + '.tmp');
      try {
        writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
        // Publish only a complete file, without replacing another writer's copy.
        try {
          linkSync(tmp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !reuse()) throw error;
        }
      } finally {
        if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
      }
    }
    return { ref, bytes: Buffer.byteLength(text) };
  }

  get(ref: string, maxBytes = Infinity): string | undefined {
    if (typeof ref !== 'string' || !validRef.test(ref)) return;
    const dir = join(this.root, ref.slice(0, 2));
    if (!this.directory(this.root) || !this.directory(dir)) return;
    const file = join(dir, ref + '.txt');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes) return;
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private *entries() {
    if (!this.directory(this.root)) return;
    for (const prefix of readdirSync(this.root)) {
      const dir = join(this.root, prefix);
      if (!/^[a-f0-9]{2}$/.test(prefix) || !this.directory(dir)) continue;
      for (const name of readdirSync(dir)) {
        const ref = name.slice(0, -4);
        if (!name.endsWith('.txt') || !ref.startsWith(prefix) || !validRef.test(ref)) continue;
        const file = join(dir, name);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile()) yield { ref, file, stat };
      }
    }
  }

  // olderThanMs is the exclusive mtime cutoff (Unix milliseconds).
  prune(olderThanMs: number, dryRun = false, keep?: ReadonlySet<string>) {
    let removedFiles = 0,
      freedBytes = 0;
    for (const { ref, file, stat } of this.entries()) {
      if (!(stat.mtimeMs < olderThanMs) || keep?.has(ref)) continue;
      if (!dryRun) unlinkSync(file);
      removedFiles++;
      freedBytes += stat.size;
    }
    return { removedFiles, freedBytes };
  }

  stats() {
    let files = 0,
      bytes = 0;
    for (const { stat } of this.entries()) {
      files++;
      bytes += stat.size;
    }
    return { files, bytes };
  }
}
