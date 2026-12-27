#!/usr/bin/env node
import { APP_VERSION } from './version.js';
import { readInstanceLock } from './instance-lock.js';
import QRCode from 'qrcode';
import type { ManagementResult } from './core/management-api.js';
import { Command } from 'commander';
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DEFAULT_DATA_DIRECTORY, defaultConfigFile, loadConfig, expandPath } from './config.js';
import type { TaskCatalogEntry } from './core/task-catalog.js';
import { statusText } from './core/task-status.js';
import { DatabaseMaintenance } from './core/database-maintenance.js';
import { migrateTaskDatabase } from './core/task-migration.js';
import { SLOGAN } from './brand.js';
import { serve, credentialKeys, lockDirectory } from './runtime.js';
import { agentEnvironment } from './agents/environment.js';
import { once } from 'node:events';
import { customWorkspace } from './core/session-workspace.js';
import { startLanProxy } from './web/lan-proxy.js';
import { agentPriority, diagnose, localToken, serviceHint, serviceStatus } from './operations.js';
import { serviceTemplate } from './service-template.js';
import { sessionName } from './core/session-title.js';
import { type Session, errorMessage, agentKind } from './core/types.js';
import { runWizard } from './setup/wizard.js';
import { confirm, input } from '@inquirer/prompts';

const program = new Command()
  .name('tab-ai')
  .description(SLOGAN)
  .version(APP_VERSION)
  .option('-c, --config <path>', '配置文件', defaultConfigFile());
const configPath = () => resolve(program.opts<{ config: string }>().config);
const initHint = '未找到配置文件，请检查 -c 路径或先执行 tab-ai init --local。';
function config() {
  const file = configPath();
  if (!existsSync(file)) throw Error(initHint);
  return loadConfig(file);
}
function detectAvailableAgents() {
  return agentPriority.filter(
    (cmd) => spawnSync(cmd, ['--version'], { timeout: 3000, env: agentEnvironment() }).status === 0,
  );
}
type InitOptions = { local?: boolean; workspace?: string; agent?: string };
function workspacePath(value: string) {
  if (!value.trim()) throw Error('请填写工作目录');
  return customWorkspace(expandPath(value.trim()));
}
async function ensureConfig(options: InitOptions = { local: true }): Promise<string> {
  const file = configPath();
  if (!existsSync(file)) {
    let workspace = options.workspace ?? process.cwd();
    if (!options.local && process.stdin.isTTY && process.stdout.isTTY) {
      workspace = await input({
        message: '请确认默认工作目录',
        default: workspace,
        validate(value) {
          try {
            workspacePath(value);
            return true;
          } catch (error) {
            return errorMessage(error);
          }
        },
      });
    }
    workspace = workspacePath(workspace);
    const available = detectAvailableAgents();
    const defaultAgent =
      options.agent === undefined ? (available[0] ?? 'codex') : agentKind(options.agent);
    if (!available.length)
      console.warn(
        `未检测到可用 Agent，默认使用 ${defaultAgent}，请先安装并登录，再运行 tab-ai doctor。`,
      );
    else if (!available.includes(defaultAgent))
      console.warn(`未检测到指定 Agent ${defaultAgent}，请检查安装和 PATH。`);
    if (defaultAgent === 'opencode' && !available.includes('codex'))
      console.warn(
        'OpenCode 默认依赖 codex 处理话题路由，请安装 codex 或配置可用的 topicRouterAgent。',
      );
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify(
        {
          dataDir: DEFAULT_DATA_DIRECTORY,
          port: 4317,
          defaultAgent,
          defaultWorkspace: 'default',
          workspaces: { default: workspace },
          channels: [],
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
    console.log(`已创建 ${file}，默认 Agent ${defaultAgent}，工作目录 ${workspace}`);
  }
  return file;
}
async function api(path: string, method = 'GET', data?: unknown) {
  const c = config();
  const token = localToken(c);
  const response = await fetch(`http://127.0.0.1:${c.port}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(data ? { body: JSON.stringify(data) } : {}),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  }).catch((error: Error) => {
    if (
      error.message === 'fetch failed' ||
      (error.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED'
    )
      throw Error(serviceHint);
    throw error;
  });
  const value = await response.json();
  if (!response.ok) throw new Error((value as { error: string }).error);
  return value;
}

program
  .command('init')
  .description('初始化并按提示接入机器人')
  .option('--local', '只创建本地配置，不进入交互向导')
  .option('--workspace <dir>', '首次创建时指定默认工作目录')
  .option('--agent <agent>', '首次创建时指定默认 Agent')
  .action(async (options: InitOptions) => {
    if (!options.local && (!process.stdin.isTTY || !process.stdout.isTTY))
      throw new Error(
        '请在 SSH / 本机交互终端运行 init；自动化脚本用 init --local，随后在网页中接入机器人。',
      );
    const file = await ensureConfig(options);
    if (!options.local && (await confirm({ message: '现在接入聊天机器人？', default: true })))
      await runWizard(file);
    console.log('启动服务：tab-ai serve\n网页向导：tab-ai dashboard --setup');
  });
program
  .command('setup')
  .description('按提示接入机器人；支持已运行的服务')
  .action(async () => {
    await runWizard(await ensureConfig({}));
  });
program
  .command('serve')
  .description('启动本地管理界面与聊天连接')
  .option('--drain-timeout <seconds>', '等待运行中轮次完成的秒数（0–300）', '15')
  .action(async ({ drainTimeout }: { drainTimeout: string }) => {
    const seconds = Number(drainTimeout);
    if (!drainTimeout.trim() || !Number.isFinite(seconds) || seconds < 0 || seconds > 300)
      throw new Error('--drain-timeout 必须在 0 到 300 秒之间');
    const drainTimeoutMs = Math.round(seconds * 1000);
    const file = await ensureConfig();
    const close = await serve(config(), file, { drainTimeoutMs });
    let stopping = false;
    const stop = () => {
      if (stopping) {
        void close(true);
        return;
      }
      stopping = true;
      setTimeout(() => {
        console.error('服务关闭超时，强制退出');
        process.exit(1);
      }, drainTimeoutMs + 10_000).unref();
      void close().then(
        () => process.exit(0),
        (error) => {
          console.error(errorMessage(error));
          process.exit(1);
        },
      );
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
program
  .command('dashboard')
  .description('显示带访问令牌的本地管理页面地址')
  .option('--setup', '打开机器人接入向导')
  .option('--work', '打开任务工作台')
  .action((options: { setup?: boolean; work?: boolean }) => {
    const c = config();
    if (!readInstanceLock(c.dataDir)?.alive)
      console.warn('提示：当前未检测到运行中的 tab-ai serve，请先启动服务后再打开链接');
    const token = localToken(c);
    console.log(
      `http://${c.dashboardLanHost || '127.0.0.1'}:${c.port}/${options.work ? 'work' : options.setup || !c.channels.length ? 'setup' : ''}#token=${encodeURIComponent(token)}`,
    );
  });
function runDatabase(
  readOnly: boolean,
  action: (db: DatabaseMaintenance, directory: string) => unknown,
  offline = false,
) {
  const directory = config().dataDir;
  const unlock = offline ? lockDirectory(directory) : undefined;
  try {
    const db = new DatabaseMaintenance(directory, { readOnly });
    try {
      console.log(JSON.stringify(action(db, directory), null, 2));
    } finally {
      db.close();
    }
  } finally {
    unlock?.();
  }
}

const database = program.command('db').description('统计、清理、压缩或备份本地数据库');
database
  .command('stats')
  .description('只读查看数据库、WAL、事件和外置文件大小（字节）')
  .action(() => runDatabase(true, (db) => ({ ...db.dbStats(), blobs: db.blobs.stats() })));
database
  .command('prune')
  .description('清理过期任务作业、噪声、已关闭会话的工具记录、授权和无引用外置文件')
  .option('--days <days>', '保留天数，至少 1 天', '30')
  .option('--dry-run', '仅统计将清理的行数和文件体积')
  .action(({ days, dryRun }: { days: string; dryRun?: boolean }) =>
    runDatabase(!!dryRun, (db) => {
      const result = db.prune({ olderThanDays: Number(days), dryRun });
      return { ...result, blobs: db.pruneBlobs(result) };
    }),
  );
database
  .command('vacuum')
  .description('停服后压缩数据库，显示前后字节数')
  .action(() => runDatabase(false, (db) => db.compact(), true));
database
  .command('backup [outputPath]')
  .description('在线备份 state.sqlite（外置文件需单独备份）')
  .action((outputPath?: string) =>
    runDatabase(true, (db, directory) =>
      db.backupTo(outputPath ?? join(directory, 'backups', `manual-${Date.now()}.sqlite`)),
    ),
  );

program
  .command('migrate-tasks')
  .description('预览统一任务全量回填；--apply 在停服后备份并执行')
  .option('--apply', '备份后执行，默认只读预览')
  .action(async (options: { apply?: boolean }) => {
    const c = config();
    if (options.apply && readInstanceLock(c.dataDir)?.alive)
      throw Error('请先停止服务，再执行任务回填；不会中断正在运行的会话');
    console.log(
      JSON.stringify(
        await migrateTaskDatabase(join(c.dataDir, 'state.sqlite'), !!options.apply),
        null,
        2,
      ),
    );
  });
program
  .command('doctor')
  .description('检查配置、原生 CLI、服务与平台凭证')
  .option('--live', '只读检查平台网络连通性')
  .option('--json', '输出 JSON')
  .action(async ({ live, json }: { live?: boolean; json?: boolean }) => {
    const report = await diagnose(configPath(), live);
    if (json) console.log(JSON.stringify(report, null, 2));
    else
      for (const { name, status, detail } of report.checks)
        console.log(`[${status}] ${name}  ${detail}`);
    if (!report.ok) process.exitCode = 1;
  });
program
  .command('status')
  .description('查看本机服务、任务、渠道与存储状态')
  .option('--json', '输出 JSON')
  .action(async ({ json }: { json?: boolean }) => {
    if (!existsSync(configPath())) {
      console.log(
        json
          ? JSON.stringify({ status: 'stopped', pid: null, detail: initHint })
          : '服务 stopped  ' + initHint,
      );
      return;
    }
    const s = await serviceStatus(config());
    if (json) return console.log(JSON.stringify(s, null, 2));
    console.log(
      `服务 ${s.status}  PID ${s.pid ?? '-'}  版本 ${s.version ?? '-'}  运行秒数 ${s.uptimeSec ?? '-'}`,
    );
    console.log(
      `活跃轮次 ${s.activeRuns ?? '-'}  待审批 ${s.pendingApprovals ?? '-'}  待答问题 ${s.pendingQuestions ?? '-'}`,
    );
    if (s.pid && s.pendingApprovals === null)
      console.warn('无法读取 /api/state，请检查服务、端口与访问令牌。');
    for (const channel of s.channels)
      console.log(`${channel.id} (${channel.type})  ${channel.state}`);
    console.log(
      `存储（字节） SQLite ${s.storage.dbBytes}  WAL ${s.storage.walBytes}  Blobs ${s.storage.blobBytes}`,
    );
  });
program
  .command('lan-proxy <host> [port]')
  .description('在本机私有 IPv4 上转发到回环 Dashboard')
  .action(async (host: string, port?: string) => {
    const number =
      port === undefined ? (existsSync(configPath()) ? config().port : 4317) : Number(port);
    const server = startLanProxy(host, number);
    await once(server, 'listening');
    console.log(`Dashboard 局域网入口 http://${host}:${number}`);
    function close() {
      const timer = setTimeout(() => server.closeAllConnections(), 5000).unref();
      server.close(() => clearTimeout(timer));
    }
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
program
  .command('service')
  .description('服务管理模板')
  .command('template')
  .description('只输出模板，不写入系统文件')
  .option('--systemd', 'systemd 用户服务')
  .option('--launchd', 'macOS launchd plist')
  .action(({ systemd, launchd }: { systemd?: boolean; launchd?: boolean }) => {
    if (!!systemd === !!launchd) throw Error('请指定 --systemd 或 --launchd 其中一项');
    console.log(serviceTemplate(configPath(), systemd ? 'systemd' : 'launchd'));
  });
program
  .command('bot-role <bot> <role>')
  .description('设置 BOT 权限：manager 或 scoped；立即生效并保存')
  .action(async (id: string, role: string) => {
    if (!['manager', 'scoped'].includes(role)) throw new Error('角色必须是 manager 或 scoped');
    await api(`/channels/${encodeURIComponent(id)}/role`, 'POST', { manager: role === 'manager' });
    console.log(`${id}: ${role}（已保存并生效）`);
  });
program
  .command('group-mode <bot> <chat> [mode]')
  .description('飞书群模式：mention、context、auto；不填 mode 则查询')
  .action(async (id: string, chat: string, mode?: string) => {
    if (mode !== undefined && !['mention', 'context', 'auto'].includes(mode))
      throw new Error('模式必须是 mention、context 或 auto');
    const result = (await api('/management', 'POST', {
      intent: mode === undefined ? 'group_mode.get' : 'group_mode.set',
      parameters: { botId: id, chatId: chat, ...(mode === undefined ? {} : { mode }) },
    })) as ManagementResult;
    console.log(`${id} / ${chat}: ${result.mode}`);
    if (result.permission) {
      console.log(result.permission.message);
      if (result.permission.status !== 'ready' && result.permission.url) {
        console.log(`权限申请链接：${result.permission.url}`);
        console.log(
          await QRCode.toString(result.permission.url, { type: 'terminal', small: true }),
        );
      }
    }
  });
program
  .command('bots')
  .description('列出已接入 BOT 及管理权限')
  .action(async () => {
    const state = (await api('/state')) as {
      channels: { id: string; type: string; manager: boolean }[];
    };
    console.table(
      state.channels.map((c) => ({
        id: c.id,
        platform: c.type,
        role: c.manager ? 'manager' : 'scoped',
      })),
    );
  });
program
  .command('list')
  .description('列出运行实例中的会话')
  .action(async () => {
    const state = (await api('/state')) as { sessions: Session[]; taskNodes?: TaskCatalogEntry[] };
    const nodes = new Map(state.taskNodes?.map((n) => [n.sessionId, n]));
    console.table(
      state.sessions.map((s) => ({
        name: sessionName(s),
        managementId: s.id,
        nativeId: s.nativeId ?? '未启动',
        agent: s.agent,
        status: nodes.get(s.id)?.presentation
          ? statusText(nodes.get(s.id)!.presentation!)
          : s.status,
        workspace: s.workspace,
      })),
    );
  });
program
  .command('stop <session>')
  .description('中断指定会话')
  .action(async (id: string) => {
    await api(`/sessions/${encodeURIComponent(id)}/stop`, 'POST');
    console.log('Stop requested');
  });
program
  .command('native <session>')
  .description('释放桥接会话并在原生 CLI 中继续；退出时交回')
  .action(async (id: string) => {
    const c = config();
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('无效的会话 ID');
    const unlock = lockDirectory(join(c.dataDir, 'native', id));
    let detached = false;
    try {
      const result = (await api(`/sessions/${encodeURIComponent(id)}/detach`, 'POST')) as {
        command: string[];
        cwd: string;
      };
      detached = true;
      console.log(`Resuming native session in ${result.cwd}`);
      const code = await new Promise<number>((resolve, reject) => {
        const child = spawn(result.command[0]!, result.command.slice(1), {
          cwd: result.cwd,
          env: agentEnvironment(credentialKeys(c)),
          stdio: 'inherit',
          shell: false,
        });
        const interrupt = () => child.kill('SIGINT');
        const terminate = () => child.kill('SIGTERM');
        const cleanup = () => {
          process.removeListener('SIGINT', interrupt);
          process.removeListener('SIGTERM', terminate);
        };
        process.on('SIGINT', interrupt);
        process.on('SIGTERM', terminate);
        child.once('error', (error) => {
          cleanup();
          reject(error);
        });
        child.once('exit', (code, signal) => {
          cleanup();
          resolve(code ?? (signal ? 130 : 0));
        });
      });
      process.exitCode = code;
    } finally {
      try {
        if (detached) await api(`/sessions/${encodeURIComponent(id)}/attach`, 'POST');
      } finally {
        unlock();
      }
    }
  });
program.parseAsync().catch((error) => {
  console.error(
    `tab-ai: ${error instanceof Error && ['ExitPromptError', 'AbortPromptError', 'AbortError'].includes(error.name) ? '已取消向导。' : errorMessage(error)}`,
  );
  process.exitCode = 1;
});
