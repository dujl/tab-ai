import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { acpTool, codexTool } from '../src/agents/tool-events.js';
import {
  captureCheckpoint,
  revertToCheckpoint,
  summarizeCheckpointDiff,
} from '../src/core/git-checkpoint.js';
import { git } from '../src/core/git-command.js';
import {
  commitGitChanges,
  createTaskWorktree,
  getGitDiff,
  getGitStatus,
  removeTaskWorktree,
} from '../src/core/git-workspace.js';
import type { Session } from '../src/core/types.js';
import { detectServerWorkspaceConflicts } from '../src/core/workspace-conflicts.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, until } from './helpers.js';

function temp(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tab-ai-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function repo(root: string) {
  const dir = join(root, 'repo');
  mkdirSync(dir);
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.name', 'Test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  writeFileSync(join(dir, 'a.txt'), 'before\n');
  writeFileSync(join(dir, 'b.txt'), 'other\n');
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\ncache/\n');
  await git(dir, ['add', '--', '.']);
  await git(dir, ['commit', '-qm', 'initial']);
  return dir;
}

test('worktree setup stays inside both trees and only removes a registered linked tree', async (t) => {
  const root = temp(t),
    dir = await repo(root);
  const options = { repoDir: dir, worktreesRoot: join(root, 'trees'), shortId: 'feature' };
  mkdirSync(join(dir, '.tab-ai'));
  mkdirSync(join(dir, 'cache'));
  writeFileSync(join(dir, '.env'), 'local');
  symlinkSync(root, join(dir, 'escape'));
  const config = (input: unknown) =>
    writeFileSync(join(dir, '.tab-ai/worktree.json'), JSON.stringify(input));
  for (const value of [
    { copyFiles: ['../escape'] },
    { symlinkDirs: ['.git'] },
    { copyFiles: ['escape/file'] },
    { script: 'invalid' },
  ]) {
    config(value);
    await assert.rejects(createTaskWorktree(options));
  }
  config({ copyFiles: ['.env'], symlinkDirs: ['cache'] });
  const tree = await createTaskWorktree(options);
  assert.equal(tree.branch, 'tab-ai/feature');
  assert.equal((await getGitStatus(tree.path)).isWorktree, true);
  assert.equal(readFileSync(join(tree.path, '.env'), 'utf8'), 'local');
  assert.equal(realpathSync(join(tree.path, 'cache')), join(dir, 'cache'));
  await assert.rejects(removeTaskWorktree({ repoRoot: dir, worktreePath: root, force: true }));
  await removeTaskWorktree({ repoRoot: dir, worktreePath: tree.path, force: true });
  assert.ok(!existsSync(tree.path));
  const second = await createTaskWorktree(options);
  assert.equal(second.branch, 'tab-ai/feature-2');
  await removeTaskWorktree({ repoRoot: dir, worktreePath: second.path, force: true });
});

test('checkpoints preserve real index, HEAD and history, revert selectively and provide a usable backup', async (t) => {
  const dir = await repo(temp(t));
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  write('a.txt', 'staged\n');
  await git(dir, ['add', '--', 'a.txt']);
  write('a.txt', 'before turn\n');
  write('.gitignore', 'ignored.log\n.env\ncache/\n');
  const state = async () => [
    await git(dir, ['rev-parse', 'HEAD']),
    await git(dir, ['status', '--porcelain=v1', '-z', '-uall']),
    await git(dir, ['log', '--oneline']),
    readFileSync(join(dir, '.git/index')),
  ];
  const before = await state();
  assert.deepEqual(await captureCheckpoint(dir, 'skip', { maxFiles: 1 }), {
    ok: false,
    reason: 'too_many_files',
  });
  const cp = await captureCheckpoint(dir, 'one/pre');
  assert.ok(cp.ok);
  assert.deepEqual(await state(), before);
  write('a.txt', 'after\n');
  write('b.txt', 'after b\n');
  write('ignored.log', 'keep');
  write('.env', 'keep env');
  mkdirSync(join(dir, 'new'));
  write('new/added', 'new\n');
  const after = await captureCheckpoint(dir, 'one/post');
  assert.ok(after.ok);
  const summary = await summarizeCheckpointDiff(dir, cp.ref, after.ref);
  assert.equal(summary.additions, 3);
  assert.equal(summary.deletions, 2);
  await assert.rejects(revertToCheckpoint(dir, 'HEAD'));
  await assert.rejects(revertToCheckpoint(dir, cp.ref, { paths: ['.env'] }));
  const partial = await revertToCheckpoint(dir, cp.ref, { paths: ['b.txt'] });
  assert.equal(read('b.txt'), 'other\n');
  assert.equal(read('a.txt'), 'after\n');
  assert.equal(read('new/added'), 'new\n');
  await revertToCheckpoint(dir, cp.ref);
  assert.equal(read('a.txt'), 'before turn\n');
  assert.ok(!existsSync(join(dir, 'new')));
  assert.equal(read('ignored.log'), 'keep');
  assert.equal(read('.env'), 'keep env');
  assert.deepEqual(await state(), before);
  await revertToCheckpoint(dir, partial.safetyRef);
  assert.equal(read('a.txt'), 'after\n');
  assert.equal(read('new/added'), 'new\n');
});

test('working and turn diffs omit secrets and commits select literal files only', async (t) => {
  const dir = await repo(temp(t));
  const pre = await captureCheckpoint(dir, 'pre');
  assert.ok(pre.ok);
  for (const file of ['.env', 'secret.pem', 'a.txt', 'b.txt', 'new.txt'])
    writeFileSync(join(dir, file), file.endsWith('.txt') ? 'hello\n' : 'private\n');
  await git(dir, ['add', '--', '.env', 'b.txt']);
  const post = await captureCheckpoint(dir, 'post');
  assert.ok(post.ok);
  for (const opts of [{}, { baseRef: pre.ref, targetRef: post.ref }]) {
    const result = await getGitDiff(dir, opts);
    assert.deepEqual(result.sensitiveOmitted.sort(), ['.env', 'secret.pem']);
    assert.doesNotMatch(result.diff, /private/);
    assert.match(result.diff, /diff --git a\/new.txt b\/new.txt/);
    assert.match(result.diff, /-before\n\+hello/);
  }
  const limited = await getGitDiff(dir, { maxBytes: 40 });
  assert.ok(limited.truncated);
  assert.equal(Buffer.byteLength(limited.diff), 40);
  await assert.rejects(getGitDiff(dir, { baseRef: '--output=x', targetRef: post.ref }));
  await assert.rejects(getGitDiff(dir, { path: '../a.txt' }));
  for (const file of [
    '.env',
    'secret.pem',
    '.ssh/id',
    '.tab-ai/file',
    'credentials.json',
    'state.sqlite',
    '../a',
    '-a',
    '.',
    '*',
    ':(all)',
  ])
    await assert.rejects(commitGitChanges(dir, { message: 'test', paths: [file] }));
  const result = await commitGitChanges(dir, { message: 'one', paths: ['a.txt'] });
  assert.equal(
    (await git(dir, ['show', '--format=', '--name-only', result.commit])).trim(),
    'a.txt',
  );
  assert.equal((await git(dir, ['diff', '--cached', '--name-only'])).trim(), '.env\nb.txt');
});

test('dashboard worktree, automatic turn checkpoint, diff, revert and commit through HTTP', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  t.after(async () => {
    release();
    server.close();
    await f.cleanup();
  });
  const dir = await repo(f.dir);
  f.agent.handler = async (run) => {
    writeFileSync(join(run.session.workspace, 'a.txt'), 'after\n');
    await pending;
    run.hooks.text('done');
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = async (path: string, body?: unknown, status = 200) => {
    const response = await fetch(
      'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/' + path,
      {
        headers: { authorization: 'Bearer token' },
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
      },
    );
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  };
  const node = await request(
    'task-nodes',
    {
      key: 'git',
      title: 'test',
      objective: 'edit',
      workspace: dir,
      workspaceMode: 'worktree',
      start: true,
    },
    201,
  );
  const url = 'sessions/' + node.sessionId + '/git/';
  assert.notEqual(node.workspace, dir);
  assert.equal(node.workspace, node.worktree.path);
  await until(() => f.agent.inputs.length > 0);
  const commit = { message: 'one', paths: ['a.txt'] };
  await request(url + 'commit', commit, 409);
  await request(url + 'revert', { runId: 'unknown' }, 409);
  await request(url + 'worktree/remove', {}, 409);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'before\n');
  assert.deepEqual((await request('state')).workspaceConflicts, {});
  release();
  await f.manager.idle();
  const status = await request(url + 'status');
  assert.equal(status.branch, node.worktree.branch);
  assert.deepEqual(status.worktree, node.worktree);
  const [cp] = status.checkpoints;
  assert.equal(cp.additions, 1);
  assert.equal(cp.deletions, 1);
  const { diff } = await request(url + 'diff?scope=turn&runId=' + cp.runId);
  assert.equal(diff, await git(node.workspace, ['diff', cp.preRef, cp.postRef, '--']));
  await request(url + 'diff?scope=turn&runId=missing', undefined, 404);
  await request(url + 'revert', { runId: cp.runId });
  assert.equal(readFileSync(join(node.workspace, 'a.txt'), 'utf8'), 'before\n');
  writeFileSync(join(node.workspace, 'a.txt'), 'commit\n');
  assert.ok((await request(url + 'commit', commit)).ok);
  const child = await f.manager.createChildSession(node.sessionId, {
    key: 'child',
    title: 'child',
    workspaceMode: 'worktree',
  });
  assert.notEqual(child.workspace, node.workspace);
  assert.equal(child.workspace, child.worktree?.path);
  await request('sessions/' + child.id + '/git/worktree/remove', {});
  await request(url + 'worktree/remove', {});
  assert.equal(f.store.get(node.sessionId)?.worktree, undefined);
  assert.equal(f.store.taskRecord(node.taskId)?.worktree, undefined);
});

test('Codex and ACP changes render readable patches', () => {
  const diff = '@@ -1 +1 @@\n-old\n+new';
  const codex = codexTool(
    {
      id: 'a',
      type: 'fileChange',
      changes: [
        { path: 'a', diff },
        { path: 'b', kind: { type: 'delete' } },
      ],
    },
    true,
  );
  assert.equal(codex?.output, 'diff --git a/a b/a\n' + diff + '\n\ndelete: b');
  for (const entry of [{ diff }, { oldText: 'old\n', newText: 'new\n' }]) {
    const tool = acpTool({ toolCallId: '1', content: [{ type: 'diff', path: 'a', ...entry }] });
    assert.match(tool!.output!, /^diff --git a\/a b\/a\n[\s\S]*-old\n\+new/);
  }
});

test('server conflicts include canonical aliases and ancestors, excluding read-only sessions', (t) => {
  const root = temp(t);
  mkdirSync(join(root, 'repo'));
  symlinkSync(join(root, 'repo'), join(root, 'alias'));
  const session = (id: string, workspace: string, readOnly = false) =>
    ({
      id,
      workspace: join(root, workspace),
      status: 'running',
      executionPolicy: { boundary: readOnly ? 'read-only' : 'workspace-write' },
    }) as Session;
  const pair = [session('a', 'repo'), session('b', 'alias'), session('c', 'repo', true)];
  assert.deepEqual(detectServerWorkspaceConflicts(pair).a, {
    count: 2,
    sessionIds: ['a', 'b'],
    overlap: 'same',
  });
  const result = detectServerWorkspaceConflicts([
    ...pair,
    session('d', 'repo/sub'),
    session('e', 'repo2'),
  ]);
  assert.deepEqual(result.d, { count: 3, sessionIds: ['a', 'b', 'd'], overlap: 'nested' });
  assert.equal(result.c, undefined);
  assert.equal(result.e, undefined);
});

test('unborn repos, rename metadata, sensitive sources and staged deletions', async (t) => {
  const dir = temp(t);
  assert.equal((await getGitStatus(dir)).isGit, false);
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.name', 'Test']);
  await git(dir, ['config', 'user.email', 'test@example.org']);
  writeFileSync(join(dir, 'credentials.json'), 'secret\n');
  writeFileSync(join(dir, 'a.txt'), 'first\n');
  await git(dir, ['add', '--', '.']);
  assert.equal((await getGitStatus(dir)).head, undefined);
  assert.match((await getGitDiff(dir)).diff, /\+first/);
  await git(dir, ['commit', '-qm', 'initial']);
  await git(dir, ['mv', '--', 'credentials.json', 'safe name.txt']);
  writeFileSync(join(dir, 'a.txt'), 'second\n');
  const status = await getGitStatus(dir);
  const renamed = status.files.find((f) => f.path === 'safe name.txt');
  assert.equal(renamed?.status, 'renamed');
  assert.equal(renamed?.sensitive, true);
  const diff = await getGitDiff(dir);
  assert.doesNotMatch(diff.diff, /secret/);
  assert.ok(diff.sensitiveOmitted.includes('credentials.json'));
  await git(dir, ['rm', '-f', '--', 'a.txt']);
  await commitGitChanges(dir, { paths: ['a.txt'], message: 'delete' });
  assert.equal((await git(dir, ['show', '--format=', '--name-only', 'HEAD'])).trim(), 'a.txt');
});

test('ignored files are protected when a path changes ownership or shares an untracked directory', async (t) => {
  const dir = await repo(temp(t));
  const cp = await captureCheckpoint(dir, 'first');
  assert.ok(cp.ok);
  mkdirSync(join(dir, 'mix'));
  writeFileSync(join(dir, 'mix/ignored.log'), 'keep');
  writeFileSync(join(dir, 'mix/new'), 'remove');
  await revertToCheckpoint(dir, cp.ref);
  assert.equal(readFileSync(join(dir, 'mix/ignored.log'), 'utf8'), 'keep');
  assert.ok(!existsSync(join(dir, 'mix/new')));
  writeFileSync(join(dir, 'local.txt'), 'old');
  const second = await captureCheckpoint(dir, 'second');
  assert.ok(second.ok);
  writeFileSync(join(dir, '.gitignore'), 'local.txt\nignored.log\n');
  writeFileSync(join(dir, 'local.txt'), 'ignored');
  await assert.rejects(revertToCheckpoint(dir, second.ref));
  assert.equal(readFileSync(join(dir, 'local.txt'), 'utf8'), 'ignored');
});

test('status caps entries and merges staged and unstaged line counts', async (t) => {
  const dir = await repo(temp(t));
  writeFileSync(join(dir, 'a.txt'), 'staged\n');
  await git(dir, ['add', '--', 'a.txt']);
  writeFileSync(join(dir, 'a.txt'), 'unstaged\n');
  for (let i = 0; i < 501; i++) writeFileSync(join(dir, 'new' + i), '');
  const status = await getGitStatus(dir);
  assert.ok(status.truncated);
  assert.equal(status.files.length, 500);
  assert.deepEqual(
    status.files.find((f) => f.path === 'a.txt'),
    {
      path: 'a.txt',
      status: 'modified',
      staged: true,
      unstaged: true,
      sensitive: false,
      additions: 2,
      deletions: 2,
    },
  );
});
