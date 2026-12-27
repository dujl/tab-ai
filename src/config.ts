import { isolatedTestsSchema } from './core/isolated-tests.js';
import { agentKindSchema } from './core/agent-kind.js';
import { executionPolicySchema } from './core/execution-policy.js';
import { groupIdSchema, groupModeSchema } from './core/group-mode.js';
import { z } from 'zod';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { WECHAT_BASE, wechatBase } from './channels/wechat-api.js';
import { instructionsSchema } from './core/session-instructions.js';
import { sessionWorkspace } from './core/session-workspace.js';
import { isIPv4 } from 'node:net';

// Configuration and data live in the user-level directory, independent of the working directory.
export const CONFIG_DIRECTORY = join(homedir(), '.tab-ai');
export const DEFAULT_DATA_DIRECTORY = 'data';

export function defaultConfigFile(): string {
  return join(CONFIG_DIRECTORY, 'config.json');
}

const access = {
  manager: z.boolean().optional(),
  id: z.string().min(1),
  displayName: z.string().min(1).optional(),
  defaultWorkspace: z.string().trim().min(1).optional(),
  allowedUsers: z.array(z.string().min(1)).min(1),
};
const defaultExecutionPolicy = executionPolicySchema
  .refine(
    (p) => p.boundary !== 'sandbox' && (p.preset !== 'inherit' || p.boundary === 'inherit'),
    '默认策略须使用原生支持的执行范围。沿用原生策略时范围也须沿用。',
  )
  .nullable()
  .optional();
const schema = z
  .object({
    dataDir: z.string().default(DEFAULT_DATA_DIRECTORY),
    port: z.number().int().min(1024).max(65535).default(4317),
    dashboardLanHost: z
      .string()
      .refine(
        (value) =>
          isIPv4(value) &&
          (/^(?:10\.|192\.168\.)/.test(value) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(value)),
        '请输入私有局域网 IPv4 地址',
      )
      .optional(),
    defaultAgent: agentKindSchema.default('codex'),
    defaultInstructions: instructionsSchema.optional(),
    handoffInlineLimit: z.number().int().min(1).max(1000).optional(),
    topicRouterAgent: agentKindSchema
      .pipe(z.enum(['codex', 'claude', 'traecli', 'agy', 'pi']))
      .optional(),
    topicRouterModel: z.string().trim().min(1).max(256).optional(),
    defaultWorkspace: z.string().default('default'),
    workspaces: z.record(z.string(), z.string()).refine((v) => Object.keys(v).length > 0),
    agents: z
      .object({
        traecli: z
          .object({
            command: z.string().default('traecli'),
            defaultExecutionPolicy,
          })
          .default({ command: 'traecli' }),
        agy: z
          .object({
            command: z.string().default('agy'),
            inputAcceptanceTimeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
          })
          .default({ command: 'agy' }),
        codex: z
          .object({ command: z.string().default('codex'), defaultExecutionPolicy })
          .default({ command: 'codex' }),
        claude: z.object({ command: z.string().optional() }).default({}),
        opencode: z
          .object({ command: z.string().default('opencode') })
          .default({ command: 'opencode' }),
        pi: z
          .object({
            command: z.string().default('pi'),
            runAs: z
              .object({
                uid: z.number().int().min(1).max(4_294_967_294),
                gid: z.number().int().min(1).max(4_294_967_294),
              })
              .strict()
              .optional(),
          })
          .default({ command: 'pi' }),
      })
      .default({
        codex: { command: 'codex' },
        claude: {},
        opencode: { command: 'opencode' },
        traecli: { command: 'traecli' },
        agy: { command: 'agy' },
        pi: { command: 'pi' },
      }),
    taskAcceptance: z
      .object({
        enabled: z.boolean().default(true),
        maxAttempts: z.number().int().min(1).max(3).default(2),
        maxReworks: z.number().int().min(0).max(3).default(2),
      })
      .strict()
      .optional(),
    maxConcurrentRuns: z.number().int().min(1).nullable().default(null),
    taskRecovery: z
      .object({
        transientRetries: z.number().int().min(0).max(3).default(3),
        transientDelayMs: z.number().int().min(0).max(30000).default(1000),
        maxRepairs: z.number().int().min(1).max(2).default(2),
      })
      .strict()
      .optional(),
    turnTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .default(4 * 60 * 60 * 1000),
    turnIdleTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .default(30 * 60 * 1000),
    turnUnconfirmedTimeoutMs: z.number().int().min(1000).optional(),
    isolatedTests: isolatedTestsSchema.optional(),
    approvalReuse: z
      .object({
        agents: z.array(agentKindSchema).optional(),
        categories: z
          .array(
            z.enum([
              'workspace-read',
              'workspace-edit',
              'directory-read',
              'directory-edit',
              'project-test',
              'process-inspection',
              'local-inspection',
              'bounded-commands',
            ]),
          )
          .optional(),
        percent: z.number().int().min(0).max(100).default(0),
      })
      .strict()
      .optional(),
    approvalBatchMs: z.number().int().min(0).max(2000).optional(),
    interactionTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .default(10 * 60 * 1000),
    channels: z
      .array(
        z.discriminatedUnion('type', [
          z.object({
            ...access,
            type: z.literal('lark'),
            groupModes: z.record(groupIdSchema, groupModeSchema).optional(),
            appIdEnv: z.string(),
            appSecretEnv: z.string(),
            botOpenId: z.string().min(1),
            domain: z.enum(['feishu', 'lark']).default('feishu'),
          }),
          z.object({
            ...access,
            type: z.literal('dingtalk'),
            clientIdEnv: z.string(),
            clientSecretEnv: z.string(),
            cardTemplateId: z.string().trim().min(1).max(200).optional(),
          }),
          z.object({
            ...access,
            type: z.literal('wecom'),
            botIdEnv: z.string(),
            secretEnv: z.string(),
            contextGroups: z
              .array(
                z.string().regex(/^wr[A-Za-z0-9_-]{1,128}$/, '请输入企微群 chat_id（wr 开头）'),
              )
              .max(50)
              .optional(),
          }),
          z.object({
            ...access,
            type: z.literal('wechat'),
            botIdEnv: z.string(),
            tokenEnv: z.string(),
            baseUrl: z
              .string()
              .default(WECHAT_BASE)
              .refine((value) => {
                try {
                  wechatBase(value);
                  return true;
                } catch {
                  return false;
                }
              }, '微信 API 地址无效'),
          }),
        ]),
      )
      .default([]),
  })
  .strict();
export type Config = z.infer<typeof schema> & {
  unavailableWorkspaces?: Readonly<Record<string, string>>;
};
export type RuntimeConfig = Pick<
  Config,
  | 'workspaces'
  | 'defaultWorkspace'
  | 'defaultAgent'
  | 'turnTimeoutMs'
  | 'maxConcurrentRuns'
  | 'unavailableWorkspaces'
>;
export function credentialKeys(config: Config): string[] {
  return config.channels.flatMap((channel) =>
    Object.entries(channel)
      .filter(([key]) => key.endsWith('Env'))
      .map(([, value]) => String(value)),
  );
}

export function topicRouterAgent(config: Config) {
  return (
    config.topicRouterAgent ?? (config.defaultAgent === 'opencode' ? 'codex' : config.defaultAgent)
  );
}
export type ChannelConfig = Config['channels'][number];

// Path values are absolute, ~/ or relative to the configuration file's directory.
export function expandPath(value: string, base = process.cwd()): string {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return resolve(base, value);
}

export function loadConfig(file: string): Config {
  return parseConfig(JSON.parse(readFileSync(file, 'utf8')), file);
}

export function parseConfig(raw: unknown, file: string): Config {
  const base = dirname(resolve(file));
  const config: Config = schema.parse(raw);
  config.dataDir = expandPath(config.dataDir, base);
  const unavailable: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.workspaces)) {
    const expanded = expandPath(value, base);
    try {
      const path = realpathSync(expanded);
      if (!statSync(path).isDirectory()) throw new Error(`工作目录不是文件夹: ${key}`);
      config.workspaces[key] = path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (key === config.defaultWorkspace || (code !== 'ENOENT' && code !== 'ENOTDIR')) throw error;
      delete config.workspaces[key];
      unavailable[key] = expanded;
      console.warn(`工作区 ${key} 暂不可用，已跳过：${expanded}`);
    }
  }
  if (Object.keys(unavailable).length) config.unavailableWorkspaces = unavailable;
  if (!Object.hasOwn(config.workspaces, config.defaultWorkspace))
    throw new Error('defaultWorkspace 不在 workspaces 中');
  for (const channel of config.channels) {
    if (channel.defaultWorkspace)
      channel.defaultWorkspace = sessionWorkspace(channel.defaultWorkspace, config.workspaces);
  }
  const ids = config.channels.map((c) => c.id);
  if (new Set(ids).size !== ids.length) throw new Error('channel id 必须唯一');
  return config;
}
export function secret(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}
