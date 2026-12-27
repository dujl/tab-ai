import type { ExecutionCapabilities } from '../core/execution-policy.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { agentEnvironment } from './environment.js';
import { join } from 'node:path';
const execute = promisify(execFile);
const CAPABILITY_TTL_MS = 5 * 60_000;
const capabilityCache = new Map<
  string,
  { value: { modes: string[]; sandboxes: string[] }; at: number }
>();
const capabilityInflight = new Map<string, Promise<{ modes: string[]; sandboxes: string[] }>>();

async function binarySignature(command: string): Promise<string> {
  try {
    const info = await stat(command);
    return `${command}:${info.ino}:${info.mtimeMs}:${info.size}`;
  } catch {
    return command;
  }
}
function values(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const data = value as Record<string, unknown>;
  return [
    ...(Array.isArray(data.enum)
      ? data.enum.filter((v): v is string => typeof v === 'string')
      : []),
    ...(Array.isArray(data.oneOf) ? data.oneOf.flatMap(values) : []),
  ];
}
async function appServerCapabilities(
  command: string,
  signal: AbortSignal,
  secretKeys: string[] = [],
): Promise<{ modes: string[]; sandboxes: string[] }> {
  const key = JSON.stringify([await binarySignature(command), ...secretKeys]);
  const cached = capabilityCache.get(key);
  if (cached && Date.now() - cached.at < CAPABILITY_TTL_MS) return structuredClone(cached.value);
  const existing = capabilityInflight.get(key);
  if (existing) return existing.then((v) => structuredClone(v));
  const job = (async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tab-ai-approval-schema-'));
    try {
      await execute(command, ['app-server', 'generate-json-schema', '--out', directory], {
        signal,
        env: agentEnvironment(secretKeys),
        timeout: 8000,
        maxBuffer: 256 * 1024,
      });
      const schema = JSON.parse(
        await readFile(join(directory, 'v2', 'ThreadStartResponse.json'), 'utf8'),
      );
      const definitions = schema.definitions ?? schema.$defs ?? {};
      const policies = values(definitions.AskForApproval).filter((v) =>
        ['on-request', 'untrusted', 'never'].includes(v),
      );
      if (
        policies.includes('on-request') &&
        values(definitions.ApprovalsReviewer).includes('auto_review')
      )
        policies.push('on-request-auto-review');
      let sandboxes: string[] = [];
      try {
        const params = JSON.parse(
          await readFile(join(directory, 'v2', 'ThreadStartParams.json'), 'utf8'),
        );
        sandboxes = values((params.definitions ?? params.$defs ?? {}).SandboxMode);
      } catch {
        /* Older schemas do not advertise explicit sandbox selection. */
      }
      const value = { modes: policies, sandboxes };
      capabilityCache.set(key, { value, at: Date.now() });
      return structuredClone(value);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })().finally(() => {
    if (capabilityInflight.get(key) === job) capabilityInflight.delete(key);
  });
  capabilityInflight.set(key, job);
  return job;
}

export async function appServerApprovalModes(
  command: string,
  signal: AbortSignal,
  secretKeys: string[] = [],
) {
  return (await appServerCapabilities(command, signal, secretKeys)).modes;
}
export async function appServerExecutionCapabilities(
  command: string,
  signal: AbortSignal,
  secretKeys: string[] = [],
): Promise<ExecutionCapabilities> {
  const { modes, sandboxes } = await appServerCapabilities(command, signal, secretKeys);
  return {
    presets: [
      'inherit',
      ...(modes.includes('on-request') ? (['ask', 'risk'] as const) : []),
      ...(modes.includes('never') ? (['quiet'] as const) : []),
      ...(modes.includes('on-request-auto-review') ? (['native-auto'] as const) : []),
    ],
    boundaries: [
      'inherit',
      ...(sandboxes.includes('read-only') ? (['read-only'] as const) : []),
      ...(sandboxes.includes('workspace-write') ? (['workspace'] as const) : []),
      ...(sandboxes.includes('danger-full-access') ? (['unrestricted'] as const) : []),
    ],
    source: 'app-server schema',
    detail:
      '按当前可执行文件协议探测，下一轮由原生回执核验审批、审查者及沙箱。不改变宿主外层隔离。',
  };
}

export async function nativeHelp(
  command: string,
  args: string[],
  signal: AbortSignal,
  secretKeys: string[] = [],
) {
  const result = await execute(command, args, {
    signal,
    env: agentEnvironment(secretKeys),
    timeout: 8000,
    maxBuffer: 512 * 1024,
  });
  return result.stdout + result.stderr;
}
