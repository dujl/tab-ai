import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_VERSION } from '../src/version.js';
import { lockDirectory, readInstanceLock } from '../src/instance-lock.js';
import { channelError } from '../src/channels/common.js';
import { startChannel, type ChannelState } from '../src/channels/lifecycle.js';
import { WechatApiError } from '../src/channels/wechat-api.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { loadConfig } from '../src/config.js';
import { type AgentRun, type Channel } from '../src/core/types.js';
import { serve } from '../src/runtime.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, until } from './helpers.js';

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ai-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('version is read from the package root', () => {
  assert.equal(
    APP_VERSION,
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  );
});

test('daemon.lock handles legacy, stale and live owners and never removes a replaced lock', (t) => {
  const dir = tempDir(t),
    path = join(dir, 'daemon.lock');
  assert.equal(readInstanceLock(dir), undefined);
  writeFileSync(path, String(process.pid));
  assert.deepEqual(readInstanceLock(dir), { path, info: { pid: process.pid }, alive: true });
  assert.throws(() => lockDirectory(dir), /已有/);
  writeFileSync(path, 'invalid');
  assert.throws(() => lockDirectory(dir), /无效/);
  writeFileSync(path, '2147483647');
  assert.equal(readInstanceLock(dir)?.alive, false);
  const unlock = lockDirectory(dir);
  const info = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(info.pid, process.pid);
  assert.equal(info.cmd, process.argv.slice(0, 3).join(' '));
  assert.ok(Number.isSafeInteger(info.startedAt));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readInstanceLock(dir), { path, info, alive: true });
  assert.throws(() => lockDirectory(dir), /已有/);
  writeFileSync(path, JSON.stringify({ ...info, pid: 2147483647 }));
  unlock();
  assert.ok(existsSync(path));
  lockDirectory(dir)();
  assert.equal(readInstanceLock(dir), undefined);
});

test(
  'Linux rejects a recycled PID only for a lock with command metadata',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const dir = tempDir(t),
      path = join(dir, 'daemon.lock');
    const child = spawn('sleep', ['10']);
    try {
      await once(child, 'spawn');
      writeFileSync(path, String(child.pid));
      assert.equal(readInstanceLock(dir)?.alive, true);
      writeFileSync(path, JSON.stringify({ pid: child.pid, cmd: 'node dist/cli.js serve' }));
      assert.equal(readInstanceLock(dir)?.alive, false);
      lockDirectory(dir)();
    } finally {
      child.kill();
    }
  },
);

test('channel logs only allow-listed names, codes and HTTP statuses', (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args.join(' ')));
  const sensitive = 'https://example.test/?token=private&secret=hidden';
  channelError(
    'bot',
    Object.assign(Error(sensitive), {
      code: 'ECONNRESET',
      response: { status: 401, url: sensitive },
    }),
  );
  channelError('bot', { code: sensitive, name: sensitive, status: sensitive });
  channelError('bot', { name: 'TimeoutError', message: sensitive, cause: { code: 'ENOTFOUND' } });
  channelError('bot', new WechatApiError(-14));
  const data = logs.map((line) => JSON.parse(line));
  assert.equal(new Date(data[0].at).toISOString(), data[0].at);
  assert.equal(data[0].code, 'ECONNRESET');
  assert.equal(data[0].status, 401);
  assert.equal(data[2].name, 'TimeoutError');
  assert.equal(data[2].code, 'ENOTFOUND');
  assert.equal(data[3].code, -14);
  assert.doesNotMatch(logs.join(' '), /https:|token=|secret=|private|hidden/);
});

test('startup preserves a fast poll error and discards late state changes after timeout', async () => {
  const states: string[] = [];
  const changed = (s: ChannelState) => states.push(s.state);
  const report = (state: ChannelState['state']) => ({ state, at: Date.now(), detail: '' });
  let emit!: typeof changed;
  let release!: () => void;
  const channel: Channel = {
    id: 'bot',
    platform: 'wechat',
    async stop() {},
    async send() {},
    async start(_, cb) {
      emit = cb!;
      emit(report('error'));
    },
  };
  await startChannel(channel, async () => {}, changed);
  emit(report('ready'));
  emit(report('reconnecting'));
  assert.deepEqual(states, ['starting', 'error', 'ready', 'reconnecting']);
  channel.start = async (_, cb) => {
    emit = cb!;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  await startChannel(channel, async () => {}, changed, 10);
  release();
  emit(report('ready'));
  await delay(0);
  assert.deepEqual(states.slice(-2), ['starting', 'error']);
});

test('dashboard reads remain available while shutdown rejects new writes and tasks', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const headers = { Authorization: 'Bearer token' };
    f.manager.beginShutdown();
    assert.equal(await f.manager.waitDrain(0), true);
    const write = await fetch(base + '/api/task-nodes', { method: 'POST', headers });
    assert.equal(write.status, 503);
    assert.deepEqual(await write.json(), { error: '服务正在关闭，暂不接受新写入请求' });
    const read = await fetch(base + '/api/state', { headers });
    assert.equal(read.status, 200);
    await read.json();
    await assert.rejects(f.manager.createDashboardTask({ key: 'late', title: 'late' }));
  } finally {
    server.close();
    await f.cleanup();
  }
});

function waitClosed(socket: {
  destroyed: boolean;
  on(event: 'error', listener: () => void): unknown;
  once(event: 'close', listener: () => void): unknown;
}): Promise<void> {
  socket.on('error', () => {});
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once('close', () => resolve());
  });
}

for (const mode of ['natural', 'timeout', 'force']) {
  test(
    `serve closes keep-alive and drains a running turn: ${mode}`,
    { timeout: 8000 },
    async (t) => {
      t.mock.method(console, 'log', () => {});
      const dir = tempDir(t),
        file = join(dir, 'config.json');
      const reserve = createServer().listen(0, '127.0.0.1');
      await once(reserve, 'listening');
      const { port } = reserve.address() as AddressInfo;
      reserve.close();
      await once(reserve, 'close');
      writeFileSync(
        file,
        JSON.stringify({
          dataDir: 'data',
          port,
          workspaces: { default: '.' },
          channels: [],
          agents: { codex: { command: 'missing-test-agent', defaultExecutionPolicy: null } },
          taskAcceptance: { enabled: false },
        }),
      );
      const config = loadConfig(file);
      let finish: (() => void) | undefined;
      let result = 'pending';
      t.mock.method(CodexAdapter.prototype, 'run', async ({ signal, hooks }: AgentRun) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        result = signal.aborted ? 'aborted' : 'completed';
        signal.throwIfAborted();
        hooks.text('done');
      });
      const close = await serve(config, file, { drainTimeoutMs: mode === 'timeout' ? 120 : 5000 });
      const agent = new Agent({ keepAlive: true });
      let slow: ReturnType<typeof connect> | undefined;
      try {
        const headers = {
          Authorization: 'Bearer ' + readFileSync(join(config.dataDir, 'token'), 'utf8').trim(),
        };
        const req = request({
          hostname: '127.0.0.1',
          port,
          agent,
          headers,
          method: 'POST',
          path: '/api/task-nodes',
        });
        req.end(JSON.stringify({ key: 'run', title: 'run', objective: 'run', start: true }));
        const [response] = await once(req, 'response');
        response.resume();
        await once(response, 'end');
        assert.equal(response.statusCode, 201);
        await until(() => !!finish);
        const socket = req.socket!;
        assert.equal(socket.destroyed, false);
        const disconnected = waitClosed(socket);
        // An incomplete request stays active through closeIdleConnections().
        slow = connect(port, '127.0.0.1');
        await once(slow, 'connect');
        const slowClosed = waitClosed(slow);
        slow.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
        const start = Date.now();
        const closing = close();
        await disconnected;
        if (mode !== 'timeout') {
          assert.ok(readInstanceLock(config.dataDir)?.alive);
          assert.equal(result, 'pending');
          if (mode === 'natural') finish!();
          else assert.equal(close(true), closing);
        }
        await closing;
        await slowClosed;
        if (mode === 'timeout') assert.ok(Date.now() - start >= 100);
        else assert.ok(Date.now() - start < 4000);
        assert.equal(result, mode === 'natural' ? 'completed' : 'aborted');
        assert.equal(readInstanceLock(config.dataDir), undefined);
      } finally {
        slow?.destroy();
        agent.destroy();
        await close(true);
      }
    },
  );
}
