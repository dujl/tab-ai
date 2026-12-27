import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createScriptsDialog, groupProjectScripts } from '../src/web/public/scripts-drawer.js';
import { createDashboard } from '../src/web/server.js';
import { doc, node, scriptsControlIds } from './dashboard-dom.js';
import { fixture, incoming } from './helpers.js';

const custom = {
  source: 'tab-ai',
  id: 'tab-ai:check',
  name: '<b>check</b>',
  command: ['node', 'check.js'],
  description: '<img src=x>',
};
const pkg = { source: 'package.json', id: 'pkg:test', name: 'test', command: ['npm', 'test'] };
const make = { source: 'makefile', id: 'make:all', name: 'all', command: ['make', 'all'] };

test('script groups preserve source and declaration order and omit empty groups', () => {
  const next = { ...custom, id: 'tab-ai:next' };
  const groups = [
    { source: 'tab-ai', label: '自定义脚本 (.tab-ai/scripts.json)', scripts: [custom, next] },
    { source: 'package.json', label: 'package.json 脚本', scripts: [pkg] },
    { source: 'makefile', label: 'Makefile 目标', scripts: [make] },
  ];
  assert.deepEqual(groupProjectScripts([make, custom, pkg, next]), groups);
  assert.deepEqual(groupProjectScripts([make, custom, next]), [groups[0], groups[2]]);
  assert.deepEqual(groupProjectScripts([]), []);
});

test('dashboard serves the scripts module as JavaScript', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  t.after(async () => {
    server.close();
    await f.cleanup();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const response = await fetch(url + '/scripts-drawer.js');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/javascript\b/);
  assert.equal(await response.text(), readFileSync('src/web/public/scripts-drawer.js', 'utf8'));
});

test('scripts dialog locks runs, copies literal output and discards stale scans', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controls = new Map(scriptsControlIds.map((id) => [id, node('div')]));
  const get = (name: string) => controls.get('scripts-' + name)!;
  const dialog = get('dialog');
  Object.assign(dialog, {
    showModal: () => (dialog.open = true),
    close: () => (dialog.open = false),
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { ...doc, getElementById: (id: string) => controls.get(id) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
  });
  let session = { id: 's', workspace: '/work' };
  const pending = Promise.withResolvers<unknown>();
  const stale = Promise.withResolvers<unknown>();
  const refresh = t.mock.fn();
  const writes: unknown[] = [];
  let copied = '';
  const ui = createScriptsDialog({
    getSelectedSession: () => session,
    api(path: string, data?: unknown) {
      if (data) {
        writes.push([path, data]);
        return pending.promise;
      }
      if (path === '/sessions/s/scripts') return { scripts: [pkg, custom] };
      if (path === '/sessions/old/scripts') return stale.promise;
      return { scripts: [] };
    },
    copyText: (text: string) => {
      copied = text;
    },
    showError: assert.fail,
    refresh,
  });
  await controls.get('project-scripts-open')!.onclick!();
  assert.ok(dialog.open);
  assert.match(get('list').textContent, /<b>check<\/b>node check.js<img src=x>/);
  const buttons = get('list')
    .all()
    .filter((el) => el.tag === 'button');
  assert.equal(buttons.length, 2);
  const run = buttons[0]!.onclick!();
  assert.ok(buttons.every((button) => Reflect.get(button, 'disabled')));
  assert.match(get('status').textContent, /正在运行…/);
  await buttons[1]!.onclick!();
  assert.deepEqual(writes, [['/sessions/s/scripts/run', { scriptId: custom.id }]]);
  pending.resolve({
    ...custom,
    ok: false,
    exitCode: 2,
    durationMs: 15,
    truncated: true,
    stdout: '<script>hello</script>',
    stderr: 'bad input',
  });
  await run;
  assert.equal(refresh.mock.callCount(), 1);
  assert.ok(buttons.every((button) => !Reflect.get(button, 'disabled')));
  assert.equal(get('output-wrap').hidden, false);
  const output = get('output').textContent;
  assert.match(output, /失败.*2.*15 ms.*截断.*stdout.*<script>hello<\/script>.*stderr.*bad input/s);
  await get('copy-output').onclick!();
  assert.equal(copied, output);
  assert.equal(get('copy-output').textContent, '已复制');
  t.mock.timers.tick(1400);
  assert.equal(get('copy-output').textContent, '复制输出');
  session = { id: 'old', workspace: '/old' };
  ui.sync();
  assert.ok(!dialog.open);
  const scan = ui.open();
  session = { id: 'new', workspace: '/new' };
  ui.sync();
  await ui.open();
  stale.resolve({ scripts: [make] });
  await scan;
  assert.match(get('status').textContent, /当前工作目录未发现/);
  assert.equal(get('list').textContent, '');
  assert.ok(get('output-wrap').hidden);
});

test('Manager delegates chat commands and retains the same native session through handoff', async (t) => {
  const source = readFileSync('src/core/manager.ts', 'utf8');
  assert.ok(source.split('\n').length < 5000);
  assert.ok(existsSync('src/core/manager/command-router.ts'));
  assert.match(source, /routeChatCommand\(this\.commandContext\(\), message, current\)/);
  const f = fixture();
  t.after(() => f.cleanup());
  async function command(text: string) {
    const count = f.channel.sent.length;
    await f.manager.receive(incoming('/tab ' + text));
    assert.ok(f.channel.sent.length > count);
    return f.channel.sent.at(-1)!.text;
  }
  assert.match(await command('help'), /tab-ai 管理命令/);
  const start = incoming('hello');
  assert.equal(f.store.current(start.route), undefined);
  await f.manager.receive(start);
  await f.manager.idle();
  const session = f.store.current(start.route)!;
  assert.match(await command('status'), /已打开，空闲/);
  assert.ok((await command('detach')).includes('tab-ai native ' + session.id));
  assert.equal(f.store.get(session.id)?.status, 'detached');
  assert.match(await command('attach'), /会话已交回/);
  assert.equal(f.store.current(start.route)?.status, 'idle');
  assert.equal(f.store.current(start.route)?.nativeId, session.nativeId);
  assert.equal(f.agent.inputs.length, 1);
});

test('web typecheck includes the scripts dialog and emits no bundles', () => {
  const config = JSON.parse(readFileSync('tsconfig.web.json', 'utf8'));
  assert.equal(config.compilerOptions.checkJs, true);
  assert.equal(config.compilerOptions.noEmit, true);
  assert.ok(config.include.includes('src/web/public/scripts-drawer.js'));
});
