import { execFile, type ExecFileException } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { agentEnvironment } from '../agents/environment.js';

export interface ProjectScript {
  id: string;
  name: string;
  source: 'tab-ai' | 'package.json' | 'makefile';
  command: string[];
  description?: string;
}

const scriptSchema = z.strictObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  command: z
    .array(z.string().refine((arg) => !arg.includes('\0')))
    .min(1)
    .refine((args) => !!args[0]),
  description: z.string().optional(),
});
// Validate entries separately so a broken entry doesn't hide valid siblings.
const entries = z.array(z.unknown());
const fileSchema = z.union([entries, z.strictObject({ scripts: entries })]);
const limit = 60;

export async function discoverProjectScripts(
  workspace: string,
): Promise<{ scripts: ProjectScript[]; sources: string[] }> {
  const scripts: ProjectScript[] = [];
  const sources: string[] = [];
  const ids = new Set<string>();
  function add(script: ProjectScript) {
    if (ids.has(script.id)) return;
    ids.add(script.id);
    scripts.push(script);
  }
  async function read(file: string) {
    return readFile(join(workspace, file), 'utf8').catch(() => undefined);
  }
  async function json(file: string): Promise<unknown> {
    const text = await read(file);
    if (!text) return;
    try {
      return JSON.parse(text);
    } catch {
      return;
    }
  }
  const custom = fileSchema.safeParse(await json('.tab-ai/scripts.json'));
  if (custom.success) {
    sources.push('.tab-ai/scripts.json');
    for (const entry of Array.isArray(custom.data) ? custom.data : custom.data.scripts) {
      const result = scriptSchema.safeParse(entry);
      if (!result.success) continue;
      const script = result.data;
      add({ ...script, id: 'tab-ai:' + (script.id ?? script.name), source: 'tab-ai' });
      if (scripts.length === limit) return { scripts, sources };
    }
  }
  const pkg = z
    .object({ scripts: z.record(z.string(), z.unknown()) })
    .safeParse(await json('package.json'));
  if (pkg.success) {
    sources.push('package.json');
    const exists = (file: string) =>
      access(join(workspace, file)).then(
        () => true,
        () => false,
      );
    const pm = (await exists('pnpm-lock.yaml'))
      ? 'pnpm'
      : (await exists('yarn.lock'))
        ? 'yarn'
        : 'npm';
    for (const [name, value] of Object.entries(pkg.data.scripts)) {
      if (typeof value !== 'string' || !name || name.includes('\0')) continue;
      add({
        id: 'pkg:' + name,
        name,
        source: 'package.json',
        command: [pm, 'run', name],
        description: value.slice(0, 160),
      });
      if (scripts.length === limit) return { scripts, sources };
    }
  }
  const makefile = await read('Makefile');
  if (makefile !== undefined) {
    sources.push('Makefile');
    for (const line of makefile.split('\n')) {
      const name = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\s*:(?!=)/.exec(line)?.[1];
      if (!name) continue;
      add({ id: 'make:' + name, name, source: 'makefile', command: ['make', name] });
      if (scripts.length === limit) break;
    }
  }
  return { scripts, sources };
}

export class ProjectScriptNotFound extends Error {
  readonly status = 404;
  constructor() {
    super('未找到对应的工作区脚本');
  }
}

export async function runProjectScript(
  workspace: string,
  scriptId: string,
  {
    timeoutMs = 60_000,
    maxOutputBytes = 256 * 1024,
    credentialKeys = [],
  }: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    credentialKeys?: string[];
  } = {},
) {
  const { scripts } = await discoverProjectScripts(workspace);
  const script = scripts.find((item) => item.id === scriptId);
  if (!script) throw new ProjectScriptNotFound();
  const { id, name, source, command } = script;
  const started = performance.now();
  const { error, stdout, stderr } = await new Promise<{
    error: ExecFileException | null;
    stdout: Buffer;
    stderr: Buffer;
  }>((resolve) => {
    execFile(
      command[0]!,
      command.slice(1),
      {
        cwd: workspace,
        shell: false,
        env: agentEnvironment(credentialKeys),
        timeout: Math.max(1_000, Math.min(120_000, timeoutMs)),
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    ).stdin?.end();
  });
  const exitCode = !error ? 0 : typeof error.code === 'number' ? error.code : null;
  const signal = error?.signal ?? null;
  const bytes = Math.max(0, Math.trunc(maxOutputBytes));
  // Don't emit a replacement character for a partial code point at the byte limit.
  const clip = (data: Buffer) =>
    data.length <= bytes
      ? data.toString()
      : new StringDecoder('utf8').write(data.subarray(0, bytes));
  return {
    id,
    name,
    source,
    ok: exitCode === 0 && !signal,
    exitCode,
    signal,
    durationMs: Math.round(performance.now() - started),
    stdout: clip(stdout),
    stderr: clip(stderr),
    truncated:
      stdout.length > bytes ||
      stderr.length > bytes ||
      error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  };
}
