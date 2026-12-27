import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AddressInfo } from 'node:net';
import { loadConfig, parseConfig } from '../src/config.js';
import { diagnose, serviceStatus, agentPriority } from '../src/operations.js';
import { lockDirectory } from '../src/instance-lock.js';
import { SetupService } from '../src/setup/service.js';
import { APP_VERSION } from '../src/version.js';
import { startLanProxy } from '../src/web/lan-proxy.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming, until } from './helpers.js';

const channel = {
  id: 'bot',
  type: 'wecom',
  botIdEnv: 'OPS_TEST_ID',
  secretEnv: 'OPS_TEST_SECRET',
  allowedUsers: ['alice'],
};

test('concurrency defaults to unlimited and accepts positive caps above 32', () => {
  const parse = (patch: object) =>
    parseConfig({ workspaces: { default: '.' }, ...patch }, 'config.json').maxConcurrentRuns;
  assert.equal(parse({}), null);
  assert.equal(parse({ maxConcurrentRuns: null }), null);
  assert.equal(parse({ maxConcurrentRuns: 64 }), 64);
  for (const maxConcurrentRuns of [0, -1, 1.5, '2'])
    assert.throws(() => parse({ maxConcurrentRuns }));
});

test('unlimited capacity lets six independent sessions run together', async (t) => {
  const f = fixture();
  f.config.maxConcurrentRuns = null;
  const gate = Promise.withResolvers<void>();
  f.agent.handler = () => gate.promise;
  t.after(async () => {
    gate.resolve();
    await f.cleanup();
  });
  for (let i = 0; i < 6; i++) {
    const session = f.store.create(incoming('', 'alice', `topic-${i}`).route, 'codex', f.dir);
    f.manager.submit(session.id, 'run');
  }
  await until(() => f.agent.inputs.length === 6);
  assert.equal(f.manager.activeCount(), 6);
});

test('a full run cap reports usage and clearing it wakes queued tasks before the next poll', async (t) => {
  // Keep periodic scheduling from masking a missing wake-up on reload.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture();
  const file = join(f.dir, 'config.json');
  writeFileSync(file, JSON.stringify({ workspaces: { default: '.' }, maxConcurrentRuns: 1 }));
  Object.assign(f.config, loadConfig(file));
  const gate = Promise.withResolvers<void>();
  f.agent.handler = () => gate.promise;
  const setup = new SetupService(file);
  const server = createDashboard(f.manager, 'secret', setup).listen(0, '127.0.0.1');
  t.after(async () => {
    gate.resolve();
    server.close();
    await setup.close();
    await f.cleanup();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { Authorization: 'Bearer secret', 'Content-Type': 'application/json' };
  const state = () => fetch(base + '/api/state', { headers }).then((r) => r.json());
  const first = f.store.create(incoming('').route, 'codex', f.dir);
  const second = f.store.create(incoming('', 'alice', 'topic-2').route, 'codex', f.dir);
  f.manager.submit(first.id, 'occupy slot');
  await until(() => f.agent.inputs.length === 1);
  assert.throws(
    () => f.manager.submit(second.id, 'blocked'),
    /并发上限（当前运行 1\/1）.*maxConcurrentRuns/,
  );
  second.nativeId = 'existing';
  f.store.save(second);
  Object.assign(f.agent, { compact: async () => ({ compacted: true }) });
  assert.throws(() => f.manager.startCompaction(second.id), /执行名额已满（1\/1）/);
  const task = await f.manager.createDashboardTask({
    key: 'queued',
    title: 'queued',
    objective: 'wait for capacity',
    start: true,
  });
  const before = await state();
  assert.deepEqual(before.concurrency, { active: 1, limit: 1 });
  assert.equal(before.messageQueues[task.taskId!].items.length, 1);
  const response = await fetch(base + '/api/config/runtime', {
    method: 'POST',
    headers,
    body: JSON.stringify({ maxConcurrentRuns: null }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).maxConcurrentRuns, null);
  assert.equal(loadConfig(file).maxConcurrentRuns, null);
  await until(() => f.agent.inputs.length === 2);
  assert.equal(f.agent.inputs[1]!.session.id, task.sessionId);
  assert.deepEqual((await state()).concurrency, { active: 2, limit: null });
});

test('loadConfig skips missing optional directories only, preserving global and channel defaults', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const file = join(f.dir, 'config.json');
  function load(overrides: object = {}) {
    writeFileSync(
      file,
      JSON.stringify({
        workspaces: { default: '.', away: 'gone', nested: 'config.json/sub' },
        ...overrides,
      }),
    );
    return loadConfig(file);
  }
  const config = load();
  assert.deepEqual(config.workspaces, { default: f.dir });
  assert.deepEqual(config.unavailableWorkspaces, {
    away: join(f.dir, 'gone'),
    nested: join(file, 'sub'),
  });
  assert.throws(() => load({ defaultWorkspace: 'away' }));
  assert.throws(() => load({ defaultWorkspace: 'toString' }));
  assert.throws(() => load({ channels: [{ ...channel, defaultWorkspace: 'away' }] }), /工作区/);
  assert.throws(() => load({ unavailableWorkspaces: {} }));
});

test('dashboard persists only validated runtime changes, refreshes state and re-resolves channel aliases', async (t) => {
  const f = fixture();
  const file = join(f.dir, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      workspaces: { default: '.', away: 'gone' },
      channels: [{ ...f.config.channels[0], defaultWorkspace: 'default' }],
      port: 4356,
    }),
  );
  Object.assign(f.config, loadConfig(file));
  const setup = new SetupService(file);
  const server = createDashboard(f.manager, 'secret', setup).listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    await setup.close();
    await f.cleanup();
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const headers = { Authorization: 'Bearer secret' };
  const post = (path: string, data: unknown, auth = headers) =>
    fetch(base + '/api/' + path, { method: 'POST', headers: auth, body: JSON.stringify(data) });
  const state = () => fetch(base + '/api/state', { headers }).then((r) => r.json());
  const before = await state();
  assert.deepEqual(before.workspaces, ['default']);
  assert.deepEqual(before.workspacePaths, { default: f.dir });
  assert.deepEqual(before.unavailableWorkspaces, { away: join(f.dir, 'gone') });
  for (const workspace of ['default', f.dir, '~/']) {
    const res = await post('sessions', { agent: 'codex', workspace });
    assert.equal(res.status, 201);
    assert.equal(
      (await res.json()).workspace,
      workspace === '~/' ? realpathSync(homedir()) : f.dir,
    );
  }
  const url = 'config/runtime';
  assert.equal((await post(url, { defaultAgent: 'pi' }, { Authorization: 'secret' })).status, 401);
  const original = readFileSync(file, 'utf8');
  for (const patch of [
    { port: 6000 },
    { turnTimeoutMs: 10 },
    { maxConcurrentRuns: 0 },
    { maxConcurrentRuns: 1.5 },
    { defaultAgent: 'unknown' },
    { defaultWorkspace: 'away' },
    { workspaces: { default: '.', bad: 'missing' } },
    { workspaces: { other: '.' }, defaultWorkspace: 'other' },
  ]) {
    assert.equal((await post(url, patch)).status, 400);
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.equal(f.config.defaultAgent, 'codex');
  }
  assert.equal((await post(url, { turnTimeoutMs: 7777 })).status, 200);
  assert.equal((await state()).turnTimeoutMs, 7777);
  const path = join(f.dir, 'project');
  mkdirSync(path);
  const patch = {
    workspaces: { default: 'project', away: '.' },
    defaultAgent: 'pi',
    defaultWorkspace: 'away',
    turnTimeoutMs: 8765,
    maxConcurrentRuns: 64,
  };
  assert.equal((await post(url, patch)).status, 200);
  const current = await state();
  assert.deepEqual(current.workspacePaths, { default: path, away: f.dir });
  assert.deepEqual(current.unavailableWorkspaces, {});
  assert.equal(current.channels[0].defaultWorkspace, path);
  assert.equal(current.defaultAgent, 'pi');
  assert.equal(current.defaultWorkspace, 'away');
  assert.equal(current.turnTimeoutMs, 8765);
  assert.deepEqual(current.concurrency, { active: 0, limit: 64 });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...JSON.parse(original), ...patch });
  assert.equal(
    (await post(url, { workspaces: { default: '.' }, defaultWorkspace: 'default' })).status,
    200,
  );
  assert.deepEqual((await state()).workspaces, ['default']);
});

test('healthz exposes only aggregates, enforces Origin, reports shutdown and supports status', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'secret').listen(0, '127.0.0.1');
  const unlock = lockDirectory(f.config.dataDir);
  t.after(async () => {
    server.close();
    unlock();
    await f.cleanup();
  });
  await once(server, 'listening');
  f.config.port = (server.address() as AddressInfo).port;
  writeFileSync(join(f.config.dataDir, 'token'), 'secret');
  f.manager.channelStates.set('test-lark', { state: 'ready', at: Date.now(), detail: 'private' });
  const base = 'http://127.0.0.1:' + f.config.port;
  const url = base + '/healthz';
  assert.equal((await fetch(url, { headers: { Origin: 'https://invalid.example' } })).status, 403);
  const health = await fetch(url);
  assert.equal(health.status, 200);
  const data = await health.json();
  assert.deepEqual(data, {
    ok: true,
    version: APP_VERSION,
    closing: false,
    uptimeSec: data.uptimeSec,
    activeRuns: 0,
    channels: { total: 1, ready: 1, error: 0 },
  });
  assert.ok(Number.isInteger(data.uptimeSec));
  const status = await serviceStatus(f.config);
  assert.equal(status.status, 'running');
  assert.equal(status.pid, process.pid);
  assert.equal(status.channels[0]?.state, 'ready');
  assert.ok(status.storage.dbBytes > 0);
  assert.equal(status.pendingApprovals, 0);
  assert.equal(status.pendingQuestions, 0);
  assert.equal(
    (
      await fetch(base + '/api/config/runtime', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
        body: '{}',
      })
    ).status,
    503,
  );
  f.manager.beginShutdown();
  const closing = await fetch(url);
  assert.equal(closing.status, 503);
  assert.equal((await closing.json()).closing, true);
});

function cli(file: string, ...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', '-c', file, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: join(file, '..') },
  });
}
test('doctor distinguishes missing required agents, implicit OpenCode router, optional agents and credentials', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-doctor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const agents = Object.fromEntries(
    agentPriority.map((name) => [
      name,
      { command: name === 'codex' ? join(dir, 'missing') : process.execPath },
    ]),
  );
  function save(options: object) {
    writeFileSync(file, JSON.stringify({ workspaces: { default: '.' }, agents, ...options }));
  }
  save({});
  assert.equal((await diagnose(file)).ok, false);
  save({ defaultAgent: 'opencode' });
  const report = await diagnose(file);
  assert.equal(report.ok, false);
  assert.ok(
    report.checks.some(
      (c) => c.name === 'codex' && c.status === 'error' && c.detail.includes('topicRouterAgent'),
    ),
  );
  const failed = cli(file, 'doctor', '--json');
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).ok, false);
  save({ defaultAgent: 'opencode', topicRouterAgent: 'pi' });
  assert.equal((await diagnose(file)).ok, true);
  save({ defaultAgent: 'pi', channels: [channel] });
  assert.equal((await diagnose(file)).ok, false);
  assert.equal((await serviceStatus(loadConfig(file))).status, 'stopped');
});

test('live diagnostics only probe health and credential-free channel endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const dataDir = join(dir, 'data');
  const unlock = lockDirectory(dataDir);
  t.after(unlock);
  writeFileSync(
    join(dataDir, 'credentials.json'),
    JSON.stringify({ OPS_TEST_ID: 'test-bot', OPS_TEST_SECRET: 'do-not-send' }),
  );
  const agents = Object.fromEntries(
    agentPriority.map((name) => [name, { command: process.execPath }]),
  );
  writeFileSync(
    file,
    JSON.stringify({ workspaces: { default: '.' }, agents, channels: [channel] }),
  );
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const request = new Request(url, options);
    requests.push(request);
    if (request.method === 'HEAD') return new Response(null, { status: 405 });
    return Response.json({
      ok: true,
      closing: false,
      version: APP_VERSION,
      uptimeSec: 30,
      activeRuns: 0,
      channels: { total: 1, ready: 1, error: 0 },
    });
  });
  const report = await diagnose(file, true);
  assert.ok(report.ok);
  assert.ok(report.checks.some((check) => check.name === 'live:bot' && check.status === 'ok'));
  assert.ok(report.checks.some((check) => check.name === '/healthz' && check.status === 'ok'));
  assert.deepEqual(
    requests.map((request) => [request.method, request.url]),
    [
      ['GET', 'http://127.0.0.1:4317/healthz'],
      ['HEAD', 'https://openws.work.weixin.qq.com/'],
    ],
  );
  for (const request of requests) {
    assert.equal(request.body, null);
    assert.deepEqual([...request.headers], []);
  }
  assert.ok(!JSON.stringify(report).includes('do-not-send'));
});

test('CLI init uses PATH priority or explicit overrides, status and dashboard handle stopped service', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tab-init-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  for (const name of ['claude', 'pi'])
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal(JSON.parse(cli(file, 'status', '--json').stdout).status, 'stopped');
  const init = cli(file, 'init', '--local', '--workspace', dir);
  assert.equal(init.status, 0, init.stderr);
  const config = loadConfig(file);
  assert.equal(config.defaultAgent, 'claude');
  assert.equal(config.workspaces.default, dir);
  const other = join(dir, 'other.json');
  assert.equal(cli(other, 'init', '--local', '--agent', 'pi').status, 0);
  assert.equal(loadConfig(other).defaultAgent, 'pi');
  const stopped = cli(file, 'status', '--json');
  assert.equal(JSON.parse(stopped.stdout).status, 'stopped');
  assert.match(cli(file, 'dashboard').stderr, /请先执行 tab-ai serve/);
});

test('service templates quote paths, include drain timeout and leave configuration untouched', () => {
  const file = '/tmp/tab ai & 50%.json';
  const systemd = cli(file, 'service', 'template', '--systemd');
  assert.equal(systemd.status, 0, systemd.stderr);
  assert.match(systemd.stdout, /\[Service\]/);
  assert.ok(systemd.stdout.includes('ExecStart="' + process.execPath + '"'));
  assert.ok(systemd.stdout.includes('"/tmp/tab ai & 50%%.json" "serve" "--drain-timeout" "15"'));
  assert.match(systemd.stdout, /WantedBy=default.target/);
  const launch = cli(file, 'service', 'template', '--launchd');
  assert.equal(launch.status, 0, launch.stderr);
  assert.match(launch.stdout, /<plist version="1.0">/);
  assert.ok(launch.stdout.includes('<string>/tmp/tab ai &amp; 50%.json</string>'));
  assert.match(launch.stdout, /<string>--drain-timeout<\/string>\s*<string>15<\/string>/);
});
test('LAN proxy rejects public, loopback, and unassigned private addresses', () => {
  for (const host of ['8.8.8.8', '127.0.0.1', '192.168.254.253'])
    assert.throws(() => startLanProxy(host), /私有局域网/);
});
