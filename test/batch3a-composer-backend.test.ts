import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OpenCodeAdapter } from '../src/agents/opencode.js';
import { PiAdapter } from '../src/agents/pi.js';
import { PiRunExtension } from '../src/agents/pi-extension.js';
import { sessionAttachments } from '../src/core/session-attachments.js';
import type { AgentKind, Session } from '../src/core/types.js';
import { listWorkspaceFiles, searchWorkspaceFiles } from '../src/core/workspace-files.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming, until } from './helpers.js';

async function dashboard(t: TestContext) {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  const headers = { Authorization: 'Bearer token' };
  const get = (path: string) => fetch(base + path, { headers });
  const post = (path: string, data: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const upload = (id: string, name: string, mime: string, data: Buffer) =>
    fetch(base + '/sessions/' + id + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': mime, 'X-File-Name': encodeURIComponent(name) },
      body: data,
    });
  const create = (agent: AgentKind = 'codex', workspace = f.dir) =>
    f.store.create(incoming('', 'alice', randomUUID()).route, agent, workspace);
  return { ...f, base, create, get, post, upload };
}

function populate(dir: string, files: string[]) {
  for (const file of files) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
}

const sensitive = [
  '.env',
  'keys/test.pem',
  '.ssh/config',
  '.tab-ai/x',
  'credentials.json',
  'state.sqlite',
];

test('Git index includes tracked and untracked files and hides ignored and sensitive names in search', async (t) => {
  const f = await dashboard(t);
  const dir = join(f.dir, 'repo');
  populate(dir, [...sensitive, 'tracked.ts', 'src/new.ts', 'ignored.ts']);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', 'tracked.ts'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'ignored.ts\ntracked.ts\n');
  const index = await listWorkspaceFiles(dir);
  assert.deepEqual(index.files.sort(), ['.gitignore', 'src/new.ts', 'tracked.ts']);
  assert.equal(index.truncated, false);
  const { id } = f.create('codex', dir);
  const path = '/sessions/' + id + '/files';
  assert.equal((await fetch(f.base + path)).status, 401);
  assert.equal((await f.get('/sessions/missing/files')).status, 404);
  assert.deepEqual(await (await f.get(path + '?q=%40snt')).json(), {
    files: [{ path: 'src/new.ts', name: 'new.ts', dir: 'src' }],
    truncated: false,
  });
  assert.equal((await (await f.get(path + '?q=ts&limit=0')).json()).files.length, 1);
});

test('filesystem fallback skips build and private directories, respects caps and expires its cache', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const dir = join(f.dir, 'plain');
  populate(dir, [...sensitive, '.git/config', 'node_modules/x', 'dist/y', 'a.txt', 'src/b.txt']);
  const small = await listWorkspaceFiles(dir, { maxFiles: 1 });
  assert.equal(small.files.length, 1);
  assert.equal(small.truncated, true);
  const all = await listWorkspaceFiles(dir);
  assert.deepEqual(all, { files: ['a.txt', 'src/b.txt'], truncated: false });
  populate(dir, ['new.txt']);
  assert.deepEqual(await listWorkspaceFiles(dir), all);
  assert.ok((await listWorkspaceFiles(dir, { ttlMs: 0 })).files.includes('new.txt'));
});

test('search ranks exact names through ordered subsequences and prefers shallow paths for empty queries', () => {
  const ranked = [
    'deep/src',
    'lib/src.ts',
    'src/index.ts',
    'mysrc.js',
    'lib/src-old/index.ts',
    'search.ts',
  ];
  const files = [...ranked].reverse();
  assert.deepEqual(
    searchWorkspaceFiles(files, ' @./SRC ').map((f) => f.path),
    ranked,
  );
  assert.deepEqual(searchWorkspaceFiles(files, '', 2), [
    { path: 'mysrc.js', name: 'mysrc.js', dir: '' },
    { path: 'search.ts', name: 'search.ts', dir: '' },
  ]);
});

test('uploads round trip as recorded attachments and message receipts bind ordered, session-local IDs', async (t) => {
  const f = await dashboard(t);
  const { id } = f.create();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF4cAAAAASUVORK5CYII=',
    'base64',
  );
  const log = Buffer.from('第一行\nsecond line');
  const files = [];
  for (const [name, mime, bytes, kind] of [
    ['', 'image/png', png, 'image'],
    ['..\\../记录\n.log', 'Text/Plain; charset=UTF-8', log, 'text'],
  ] as const) {
    const response = await f.upload(id, name, mime, bytes);
    assert.equal(response.status, 201);
    const file = await response.json();
    files.push(file);
    if (name) assert.equal(file.name, '记录.log');
    else assert.match(file.name, /^pasted-[\da-f]+\.png$/);
    assert.equal(file.kind, kind);
    assert.equal(file.path, join(f.store.dataDir, 'attachments', id, file.id + '-' + file.name));
    const raw = await f.get(
      '/sessions/' + id + '/workspace-document/raw?path=' + encodeURIComponent(file.path),
    );
    assert.equal(raw.status, 200);
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
    assert.deepEqual(sessionAttachments(f.store, id).at(-1)?.file, {
      name: file.name,
      path: file.path,
      key: file.id,
      messageId: 'web-upload:' + file.id,
      mime: mime.split(';')[0]!.toLowerCase(),
      size: bytes.length,
    });
  }
  const other = f.create();
  const foreignRaw = await f.get(
    '/sessions/' + other.id + '/workspace-document/raw?path=' + encodeURIComponent(files[0].path),
  );
  assert.equal(foreignRaw.status, 400);
  const attachmentIds = files.map((file) => file.id);
  const payload = { text: '', key: randomUUID(), attachmentIds };
  const path = '/sessions/' + id + '/messages';
  assert.equal((await f.post('/sessions/' + other.id + '/messages', payload)).status, 400);
  assert.equal((await f.post(path, { ...payload, attachmentIds: [randomUUID()] })).status, 400);
  assert.equal((await f.post(path, payload)).status, 200);
  await f.manager.idle();
  const note =
    '[附带文件]\n' +
    files.map((file) => `- ${file.name} (${file.size} bytes): ${file.path}`).join('\n');
  assert.equal(f.agent.inputs[0]?.text, '请查看以下附带文件：\n' + note);
  assert.equal((await f.post(path, payload)).status, 200);
  assert.equal(
    (await f.post(path, { ...payload, attachmentIds: [...attachmentIds].reverse() })).status,
    400,
  );
  assert.equal(f.agent.inputs.length, 1);
  assert.equal((await f.post(path.slice(0, -1), { text: '请检查', attachmentIds })).status, 200);
  await f.manager.idle();
  assert.equal(f.agent.inputs[1]?.text, '请检查\n\n' + note);
});

test('uploads reject oversized, empty, sensitive and binary files without recording events', async (t) => {
  const f = await dashboard(t);
  const { id } = f.create();
  const large = await f.upload(id, 'large.png', 'image/png', Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.equal(large.status, 413);
  assert.equal((await large.json()).code, 'payload_too_large');
  assert.equal((await f.upload(id, 'empty.txt', 'text/plain', Buffer.alloc(0))).status, 400);
  const env = await f.upload(id, '.env', 'text/plain', Buffer.from('x'));
  assert.equal(env.status, 400);
  assert.deepEqual(await env.json(), { error: '不允许上传敏感文件名' });
  assert.equal(
    (await f.upload(id, 'run.exe', 'application/octet-stream', Buffer.from('x'))).status,
    400,
  );
  assert.deepEqual(sessionAttachments(f.store, id), []);
});

test('plan toggle round trips all six agents, including repeated requests and native modes', async (t) => {
  const f = await dashboard(t);
  Object.assign(f.agent, {
    executionCapabilities: async () => ({
      presets: ['inherit', 'ask', 'risk', 'quiet'],
      boundaries: ['inherit', 'read-only', 'workspace', 'sandbox'],
      unsupported: [{ preset: 'quiet', boundary: 'read-only' }],
      source: 'test',
      detail: '',
    }),
  });
  const state = async (id: string) =>
    (await (await f.get('/state')).json()).sessions.find((s: Session) => s.id === id);
  for (const agent of ['codex', 'traecli', 'opencode', 'pi', 'claude', 'agy'] as const) {
    const session = f.create(agent);
    if (agent === 'agy') session.approvalPolicy = 'accept-edits';
    else
      session.executionPolicy = {
        version: 1,
        preset: agent === 'codex' ? 'quiet' : 'risk',
        boundary:
          agent === 'claude'
            ? 'sandbox'
            : agent === 'codex' || agent === 'traecli'
              ? 'workspace'
              : 'inherit',
      };
    f.store.save(session);
    const { id } = session;
    const path = '/sessions/' + id + '/plan-mode';
    for (const enabled of [true, true, false, false]) {
      const response = await f.post(path, { enabled });
      assert.equal(response.status, 200, agent);
      const result = await response.json();
      assert.equal(result.planMode, enabled);
      const current = await state(id);
      assert.equal(current.planMode, enabled);
      if (enabled) {
        assert.deepEqual(current.previousWriteMode.executionPolicy, session.executionPolicy);
        assert.equal(current.previousWriteMode.approvalPolicy, session.approvalPolicy);
        if (agent === 'claude' || agent === 'agy') {
          assert.equal(current.approvalPolicy, 'plan');
          assert.equal(current.executionPolicy, undefined);
        } else {
          assert.equal(current.executionPolicy.boundary, 'read-only');
          assert.equal(current.executionPolicy.preset, agent === 'codex' ? 'ask' : 'risk');
        }
      } else {
        assert.equal(current.previousWriteMode, undefined);
        assert.deepEqual(current.executionPolicy, session.executionPolicy);
        assert.equal(current.approvalPolicy, session.approvalPolicy);
      }
    }
  }
});

test('plan mode rejects active turns, unavailable sessions and non-strict requests', async (t) => {
  const f = await dashboard(t);
  const { id } = f.create();
  const path = '/sessions/' + id + '/plan-mode';
  assert.equal((await f.post(path, { enabled: true, extra: 1 })).status, 400);
  assert.equal((await f.post('/sessions/missing/plan-mode', { enabled: true })).status, 404);
  let finish!: () => void;
  f.agent.handler = async () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  f.manager.submit(id, 'work');
  await until(() => !!finish);
  try {
    const rejected = await f.post(path, { enabled: true });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /请等待当前轮结束后再切换规划模式/);
    assert.equal(f.store.get(id)?.previousWriteMode, undefined);
  } finally {
    finish();
  }
  await f.manager.idle();
  for (const status of ['closed', 'detached'] as const) {
    f.store.save({ ...f.store.get(id)!, status });
    assert.equal((await f.post(path, { enabled: true })).status, 400);
  }
});

test('read-only OpenCode permissions override quiet and Pi blocks writes before asking', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const session = f.store.create(incoming('').route, 'opencode', f.dir);
  session.executionPolicy = { version: 1, preset: 'quiet', boundary: 'read-only' };
  const config = new OpenCodeAdapter().resumeCommand(session)[1]!;
  assert.deepEqual(JSON.parse(config.slice(config.indexOf('=') + 1)).permission, {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
  });
  const pi = new PiAdapter('pi');
  Object.assign(f.agent, { executionCapabilities: () => pi.executionCapabilities() });
  const piSession = f.store.create(incoming('', 'alice', 'pi').route, 'pi', f.dir);
  const result = await f.manager.setPlanMode(piSession.id, true);
  assert.equal(result.session.executionPolicy?.boundary, 'read-only');
  const extension = new PiRunExtension();
  const mod = await import(
    'data:text/javascript;base64,' + Buffer.from(extension.source(true)).toString('base64')
  );
  let command: any, call: any;
  mod.default({
    registerCommand: (_: string, c: any) => (command = c),
    on: (_: string, c: any) => (call = c),
    getActiveTools: () => [],
  });
  const ctx = { cwd: f.dir, ui: { notify() {} } };
  await command.handler('', ctx);
  assert.equal((await call({ toolName: 'write', input: {} }, ctx)).block, true);
  assert.equal(await call({ toolName: 'ls', input: {} }, ctx), undefined);
});

test('plan mode restores defaults and leaves the write policy untouched on unsupported boundaries', async (t) => {
  const f = await dashboard(t);
  for (const agent of ['codex', 'pi', 'claude'] as const) {
    const { id } = f.create(agent);
    const path = '/sessions/' + id + '/plan-mode';
    assert.equal((await f.post(path, { enabled: true })).status, 200);
    assert.equal((await f.post(path, { enabled: false })).status, 200);
    const restored = f.store.get(id)!;
    assert.equal(restored.previousWriteMode, undefined);
    assert.equal(restored.approvalPolicy, undefined);
    assert.deepEqual(
      restored.executionPolicy,
      agent === 'codex' ? { version: 1, preset: 'risk', boundary: 'workspace' } : undefined,
    );
  }
  Object.assign(f.agent, {
    executionCapabilities: async () => ({
      presets: ['inherit', 'ask'],
      boundaries: ['inherit'],
      source: 'test',
      detail: '',
    }),
  });
  const original = f.create('opencode');
  const path = '/sessions/' + original.id + '/plan-mode';
  assert.equal((await f.post(path, { enabled: true })).status, 400);
  assert.deepEqual(f.store.get(original.id), original);
});
