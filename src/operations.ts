import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { agentEnvironment } from './agents/environment.js';
import { piLaunchCommand } from './agents/pi-launch.js';
import { runWecomCli } from './channels/wecom-cli.js';
import { type Config, type ChannelConfig, loadConfig, topicRouterAgent } from './config.js';
import { DatabaseMaintenance } from './core/database-maintenance.js';
import { type AgentKind, errorMessage } from './core/types.js';
import { readInstanceLock } from './instance-lock.js';
import { credentialKeys } from './runtime.js';
import { credentialResolver } from './setup/storage.js';

export const agentPriority: AgentKind[] = ['codex', 'claude', 'traecli', 'agy', 'opencode', 'pi'];
export const serviceHint = '未找到访问令牌或本地服务未运行，请先执行 tab-ai serve';
export function localToken(c: Config) {
  try {
    return readFileSync(join(c.dataDir, 'token'), 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error(serviceHint);
    throw error;
  }
}

const healthSchema = z.object({
  ok: z.boolean(),
  closing: z.boolean(),
  version: z.string(),
  uptimeSec: z.number(),
  activeRuns: z.number(),
  channels: z.object({ total: z.number(), ready: z.number(), error: z.number() }),
});
async function probe(c: Config) {
  const lock = readInstanceLock(c.dataDir);
  let health;
  try {
    const response = await fetch(`http://127.0.0.1:${c.port}/healthz`, {
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (response.ok || response.status === 503) health = healthSchema.parse(await response.json());
  } catch {
    /* A missing listener is expected before first launch. */
  }
  const pid = lock?.alive ? lock.info.pid : null;
  const status = !pid
    ? 'stopped'
    : health?.closing
      ? 'closing'
      : health?.ok
        ? 'running'
        : 'unreachable';
  return { status, pid, health: pid ? health : undefined };
}

const stateSchema = z.object({
  interactions: z.array(z.object({ kind: z.enum(['approval', 'question']) })),
  delegatedQuestions: z.array(z.unknown()),
  channels: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      connection: z.object({ state: z.string() }).optional(),
    }),
  ),
});
export async function serviceStatus(c: Config) {
  const { status, pid, health } = await probe(c);
  let state;
  if (pid && health) {
    try {
      const response = await fetch(`http://127.0.0.1:${c.port}/api/state`, {
        headers: { Authorization: 'Bearer ' + localToken(c) },
        signal: AbortSignal.timeout(3000),
        redirect: 'error',
      });
      if (response.ok) state = stateSchema.parse(await response.json());
    } catch {
      /* Report partial status if the token or state is unavailable. */
    }
  }
  return {
    status,
    pid,
    version: health?.version ?? null,
    uptimeSec: health?.uptimeSec ?? null,
    activeRuns: health?.activeRuns ?? null,
    pendingApprovals: state?.interactions.filter((i) => i.kind === 'approval').length ?? null,
    pendingQuestions: state
      ? state.interactions.filter((i) => i.kind === 'question').length +
        state.delegatedQuestions.length
      : null,
    channels: state
      ? state.channels.map(({ id, type, connection }) => ({
          id,
          type,
          state: connection?.state ?? 'unknown',
        }))
      : c.channels.map(({ id, type }) => ({ id, type, state: pid ? 'unknown' : 'stopped' })),
    storage: DatabaseMaintenance.sizes(c.dataDir),
  };
}

function channelEndpoint(channel: ChannelConfig) {
  switch (channel.type) {
    case 'lark':
      return channel.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    case 'wechat':
      return channel.baseUrl;
    case 'dingtalk':
      return 'https://api.dingtalk.com';
    case 'wecom':
      return 'https://openws.work.weixin.qq.com';
  }
}

type Check = { name: string; status: 'ok' | 'warn' | 'error'; detail: string };
export async function diagnose(file: string, live = false) {
  const checks: Check[] = [];
  function add(name: string, status: Check['status'], detail: string) {
    checks.push({ name, status, detail });
  }
  const result = () => ({ ok: !checks.some((check) => check.status === 'error'), checks });
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  add(
    'node',
    major > 22 || (major === 22 && minor >= 16) ? 'ok' : 'error',
    process.version + ' (需要 >=22.16)',
  );
  let c;
  try {
    c = loadConfig(file);
    add('config', 'ok', '工作区 ' + Object.keys(c.workspaces).join(', '));
  } catch (error) {
    add(
      'config',
      'error',
      error instanceof SyntaxError ? '配置文件 JSON 格式无效' : errorMessage(error),
    );
    return result();
  }
  for (const [key, path] of Object.entries(c.unavailableWorkspaces ?? {}))
    add('workspace:' + key, 'warn', '目录不可用 ' + path);
  const router = topicRouterAgent(c);
  const env = agentEnvironment(credentialKeys(c));
  for (const agent of agentPriority) {
    const roles = [
      agent === c.defaultAgent ? 'defaultAgent' : '',
      agent === router ? 'topicRouterAgent' : '',
    ].filter(Boolean);
    let version;
    try {
      const command = c.agents[agent].command ?? agent;
      const [bin, ...args] =
        agent === 'pi' ? piLaunchCommand(command, c.agents.pi.runAs) : [command];
      const proc = spawnSync(bin!, [...args, '--version'], {
        env,
        timeout: 3000,
        encoding: 'utf8',
      });
      if (proc.status === 0) version = proc.stdout.trim().split('\n')[0] || '可用';
    } catch {
      /* Invalid platform for pi.runAs. */
    }
    add(
      agent,
      version ? 'ok' : roles.length ? 'error' : 'warn',
      [...roles, version ?? '不可用，请安装或检查 command 配置'].join(' '),
    );
  }
  if (c.channels.some((channel) => channel.type === 'wecom' && channel.contextGroups?.length)) {
    try {
      await runWecomCli(['--version'], AbortSignal.timeout(3000));
      add('@wecom/cli', 'ok', '可用');
    } catch {
      add('@wecom/cli', 'warn', '群上下文依赖不可用');
    }
  }
  let secret: ReturnType<typeof credentialResolver> | undefined;
  try {
    secret = credentialResolver(c);
  } catch {
    add('credentials', 'error', '无法读取 credentials.json');
  }
  const available: ChannelConfig[] = [];
  for (const channel of c.channels) {
    const missing = Object.entries(channel)
      .filter(([key]) => key.endsWith('Env'))
      .map(([, value]) => String(value))
      .filter((key) => {
        try {
          return !secret?.(key).trim();
        } catch {
          return true;
        }
      });
    add(
      'channel:' + channel.id,
      missing.length ? 'error' : 'ok',
      missing.length ? '缺少凭证 ' + missing.join(', ') : '凭证可读取',
    );
    if (!missing.length) available.push(channel);
  }
  try {
    const { status, pid, health } = await probe(c);
    add(
      'daemon',
      status === 'running' ? 'ok' : 'warn',
      `${status} ${pid ? 'PID ' + pid : ''} ${health ? '/healthz ' + health.version : '未检测到运行中的 tab-ai serve'}`.trim(),
    );
    if (live && health)
      add(
        '/healthz',
        health.ok && !health.channels.error ? 'ok' : 'warn',
        `就绪 ${health.channels.ready}/${health.channels.total}，错误 ${health.channels.error}`,
      );
  } catch (error) {
    add('daemon', 'warn', errorMessage(error));
  }
  if (live) {
    const results = await Promise.all(
      available.map(async (channel) => {
        try {
          const response = await fetch(channelEndpoint(channel), {
            method: 'HEAD',
            redirect: 'manual',
            signal: AbortSignal.timeout(3000),
          });
          return { ok: response.status < 500, detail: '平台入口可达 HTTP ' + response.status };
        } catch {
          return { ok: false, detail: '平台入口连接失败' };
        }
      }),
    );
    results.forEach(({ ok, detail }, i) =>
      add('live:' + available[i]!.id, ok ? 'ok' : 'warn', detail),
    );
  }
  return result();
}
