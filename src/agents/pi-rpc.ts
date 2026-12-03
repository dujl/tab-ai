import { spawn } from 'node:child_process';
import { z } from 'zod';
import { redactToolText } from '../core/tool-privacy.js';

const recordSchema = z.looseObject({ type: z.string() });
const responseSchema = z.object({
  id: z.string(),
  command: z.string(),
  success: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().optional(),
});
export type PiEvent = z.infer<typeof recordSchema>;

export class PiRpc {
  private child;
  private closed: Promise<void>;
  private stopped = false;
  private sequence = 0;
  private pending = new Map<string, (value: unknown) => void>();
  readonly failed: Promise<never>;
  private rejectFailure!: (error: Error) => void;
  onEvent: (event: PiEvent) => void = () => {};

  constructor(
    command: string | [string, ...string[]],
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const [executable, ...prefix] = typeof command === 'string' ? [command] : command;
    const child = (this.child = spawn(executable!, [...prefix, '--mode', 'rpc', ...args], {
      cwd,
      env,
    }));
    this.closed = new Promise((resolve) => child.once('close', () => resolve()));
    this.failed = new Promise((_, reject) => (this.rejectFailure = reject));
    void this.failed.catch(() => {});
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', (error) => {
      this.fail(new Error(`无法启动 Pi，请检查 PATH 或 agents.pi.command。${error.message}`));
    });
    child.stdin.on('error', (error) => this.fail(error));
    child.on('close', (code, signal) => {
      this.stopped = true;
      this.fail(
        new Error(
          `Pi 进程退出（${code ?? signal}）${stderr.trim() ? `：${redactToolText(stderr.trim(), 2000)}` : ''}`,
        ),
      );
    });
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      // Pi frames JSONL with LF only. JSON strings can contain U+2028 and U+2029.
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line || this.stopped) continue;
        try {
          const record = recordSchema.parse(JSON.parse(line));
          if (record.type === 'response') {
            if (typeof record.id === 'string') this.pending.get(record.id)?.(record);
          } else this.onEvent(record);
        } catch (error) {
          this.fail(new Error('Pi RPC 处理失败。', { cause: error }));
        }
      }
    });
  }

  fail(error: unknown): void {
    this.rejectFailure(error instanceof Error ? error : new Error('Pi RPC 处理失败。'));
  }

  send(record: object): void {
    if (this.stopped || !this.child.stdin.writable) throw new Error('Pi RPC 连接已关闭');
    this.child.stdin.write(JSON.stringify(record) + '\n');
  }

  async request(type: string, fields: object = {}, timeoutMs = 30_000): Promise<unknown> {
    const id = String(++this.sequence);
    let timer: NodeJS.Timeout | undefined;
    try {
      const inFlight = new Promise<unknown>((resolve, reject) => {
        this.pending.set(id, resolve);
        if (timeoutMs > 0)
          timer = setTimeout(() => reject(new Error(`Pi 请求超时：${type}`)), timeoutMs);
        this.send({ ...fields, type, id });
      });
      const response = responseSchema.parse(await Promise.race([inFlight, this.failed]));
      if (response.command !== type) throw new Error('Pi RPC 响应与请求不匹配');
      if (!response.success) throw new Error(response.error || `Pi 请求失败：${type}`);
      return response.data;
    } finally {
      this.pending.delete(id);
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.stopped) return this.closed;
    this.stopped = true;
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill('SIGTERM'), 500);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 2_000);
    try {
      await this.closed;
    } finally {
      clearTimeout(terminate);
      clearTimeout(kill);
    }
  }
}

export async function withPiRpc<T>(
  command: string | [string, ...string[]],
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  action: (rpc: PiRpc) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const rpc = new PiRpc(command, args, cwd, env);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([action(rpc), aborted, rpc.failed]);
  } finally {
    signal.removeEventListener('abort', onAbort);
    rpc.onEvent = () => {};
    if (signal.aborted) await rpc.request('abort', {}, 1000).catch(() => {});
    await rpc.close();
  }
}
