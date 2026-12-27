import { TraecliAdapter } from './agents/traecli.js';
import { AgyAdapter } from './agents/agy.js';
import { lockDirectory } from './instance-lock.js';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { TopicRouter } from './core/topic-router.js';
import type { ReportWriter } from './core/session-reports.js';
import { type Config, topicRouterAgent } from './config.js';
import { Store } from './core/store.js';
import { Manager } from './core/manager.js';
import { type Channel } from './core/types.js';
import { startChannel, type ChannelState } from './channels/lifecycle.js';
import { CodexAdapter } from './agents/codex.js';
import { OpenCodeAdapter } from './agents/opencode.js';
import { ClaudeAdapter } from './agents/claude.js';
import { PiAdapter } from './agents/pi.js';
import { NativeTopicRouter } from './agents/topic-router.js';
import { createChannel } from './channels/factory.js';
import { credentialResolver, SetupStorage } from './setup/storage.js';
import { SetupService } from './setup/service.js';
import { createDashboard } from './web/server.js';

export function credentialKeys(config: Config): string[] {
  return config.channels.flatMap((channel) =>
    Object.entries(channel)
      .filter(([key]) => key.endsWith('Env'))
      .map(([, value]) => String(value)),
  );
}
export function accessToken(config: Config): string {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const path = join(config.dataDir, 'token');
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  chmodSync(path, 0o600);
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token))
    throw new Error('本地 token 文件无效；停止服务后删除该文件以重新生成。');
  return token;
}
export { lockDirectory } from './instance-lock.js';
export async function serve(
  config: Config,
  configFile?: string,
  { drainTimeoutMs = 0 }: { drainTimeoutMs?: number } = {},
): Promise<(force?: boolean) => Promise<void>> {
  const unlock = lockDirectory(config.dataDir);
  let store: Store | undefined;
  let manager: Manager | undefined;
  let server: ReturnType<typeof createDashboard> | undefined;
  let setup: SetupService | undefined;
  const channels = new Map<string, Channel>();
  const channelErrors = new Map<string, ChannelState>();
  try {
    store = new Store(config.dataDir, { recover: false });
    store.recover();
    if (!store.list().length && !store.taskRecords().length && !store.taskModelUnified())
      store.enableEmptyTaskModel();
    const keys = credentialKeys(config);
    const resolveSecret = credentialResolver(config);
    for (const c of config.channels) {
      try {
        const channel = createChannel(c, resolveSecret, config.dataDir);
        channels.set(c.id, channel);
      } catch {
        channelErrors.set(c.id, {
          state: 'error',
          at: Date.now(),
          detail: '连接初始化失败；请检查机器人凭证和配置，网页仍可使用',
        });
      }
    }
    // Resolve at dispatch so a default change never interrupts in-flight requests.
    function router(): TopicRouter & ReportWriter {
      const instances = new Map<string, NativeTopicRouter>();
      function current() {
        const kind = topicRouterAgent(config);
        let instance = instances.get(kind);
        if (!instance) {
          instance = new NativeTopicRouter(kind, config.agents[kind].command, keys, {
            model: config.topicRouterModel,
            piRunAs: config.agents.pi.runAs,
          });
          instances.set(kind, instance);
        }
        return instance;
      }
      return {
        classify: (...args) => current().classify(...args),
        generate: (...args) => current().generate(...args),
        async close() {
          await Promise.all([...instances.values()].map((instance) => instance.close()));
        },
      };
    }
    manager = new Manager(
      config,
      store,
      {
        traecli: new TraecliAdapter(config.agents.traecli.command, keys),
        agy: new AgyAdapter(
          config.agents.agy.command,
          keys,
          config.agents.agy.inputAcceptanceTimeoutMs,
        ),
        codex: new CodexAdapter(config.agents.codex.command, keys),
        claude: new ClaudeAdapter(config.agents.claude.command, keys),
        opencode: new OpenCodeAdapter(config.agents.opencode.command, keys),
        pi: new PiAdapter(config.agents.pi.command, keys, config.agents.pi.runAs),
      },
      channels,
      router(),
      configFile ? (id, role) => new SetupStorage(configFile).setManager(id, role) : undefined,
      configFile
        ? (id, chat, mode) => new SetupStorage(configFile).setGroupMode(id, chat, mode)
        : undefined,
      undefined,
      router(),
    );
    if (configFile)
      setup = new SetupService(configFile, {
        receive: (message) => manager!.receive(message),
        onStateChange: (id, state) => manager!.channelStates.set(id, state),
        adopt: (channelConfig, channel) => {
          config.channels.push(channelConfig);
          manager!.registerChannel(channel);
          manager!.channelStates.set(channel.id, {
            state: 'ready',
            at: Date.now(),
            detail: '已在线接入并启动连接',
          });
        },
      });
    server = createDashboard(manager, accessToken(config), setup);
    const readyServer = server;
    const host = config.dashboardLanHost ? '0.0.0.0' : '127.0.0.1';
    await new Promise<void>((resolve, reject) => {
      readyServer.once('error', reject);
      readyServer.listen(config.port, host, resolve);
    });
    for (const [id, state] of channelErrors) manager.channelStates.set(id, state);
    await Promise.all(
      [...channels.values()].map((channel) =>
        startChannel(
          channel,
          (message) => manager!.receive(message),
          (state) => manager!.channelStates.set(channel.id, state),
        ),
      ),
    );
    manager.continuity.kick();
    // A quiet maintenance restart must not publish new cards into historical chats.
    if (process.env.TAB_AI_SKIP_STARTUP_CARDS !== '1') manager.refreshSessionCards();
    manager.tasks.start();
    void manager.resumeInbox();
    const address = readyServer.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    console.log(`tab-ai listening on http://${host}:${port}`);
    if (config.dashboardLanHost)
      console.log(
        `本机 http://127.0.0.1:${port} · 局域网 http://${config.dashboardLanHost}:${port}`,
      );
    console.log('Run tab-ai dashboard to get the authenticated local URL.');
  } catch (error) {
    await shutdown();
    throw error;
  }

  const forceStop = new AbortController();
  let stopping: Promise<void> | undefined;
  return (force = false) => {
    if (force) forceStop.abort();
    return (stopping ??= shutdown(forceStop.signal));
  };

  async function shutdown(signal?: AbortSignal): Promise<void> {
    const errors: unknown[] = [];
    const record = (error: unknown) => {
      errors.push(error);
    };
    try {
      await setup?.close().catch(record);
      manager?.beginShutdown();
      for (const channel of channels.values()) await channel.stop().catch(() => {});
      const finishHttp = server && stopListening(server);
      if (signal && !signal.aborted && drainTimeoutMs > 0 && manager?.activeCount()) {
        console.log(
          `正在关闭，等待 ${manager.activeCount()} 个活跃轮次完成（最多 ${drainTimeoutMs} ms）`,
        );
        await manager.waitDrain(drainTimeoutMs, signal).catch(record);
      }
      await manager?.close().catch(record);
      await finishHttp?.();
      if (errors.length) throw errors[0];
    } finally {
      try {
        store?.close();
      } finally {
        unlock();
      }
    }
  }
}

// Stop admission now, but allow in-flight HTTP requests to finish during the drain.
function stopListening(server: ReturnType<typeof createDashboard>) {
  let closed = false;
  server.closeIdleConnections?.();
  const done = new Promise<void>((resolve) => {
    server.close(() => {
      closed = true;
      resolve();
    });
  });
  return async () => {
    if (closed) return;
    server.closeAllConnections?.();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3000);
      }),
    ]);
    clearTimeout(timer);
  };
}
