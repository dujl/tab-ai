import assert from 'node:assert/strict';
import { chmodSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { AgyAdapter } from '../src/agents/agy.js';
import { ClaudeAdapter, type ClaudeQuery } from '../src/agents/claude.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { OpenCodeAdapter } from '../src/agents/opencode.js';
import { OpenCodeServer } from '../src/agents/opencode-server.js';
import { PiAdapter } from '../src/agents/pi.js';
import { TraecliAdapter } from '../src/agents/traecli.js';
import type { ManagerStreamEvent } from '../src/core/manager/event-bus.js';
import { LiveStreamStore } from '../src/core/manager/live-stream.js';
import type { AgentAdapter, AgentKind, LiveStreamDelta } from '../src/core/types.js';
import { parseSseChunk } from '../src/web/public/sse-client.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming, until } from './helpers.js';

function live(options?: ConstructorParameters<typeof LiveStreamStore>[1]) {
  const events: Extract<ManagerStreamEvent, { type: 'stream_delta' }>[] = [];
  const store = new LiveStreamStore(
    {
      emit(event) {
        assert.equal(event.type, 'stream_delta');
        events.push(event);
      },
    },
    options,
  );
  store.startRun('s', 'run');
  const push = (chunk: LiveStreamDelta) => store.push('s', 'run', chunk);
  return { store, events, push };
}

test('coalesces each kind for 50 ms, separates items and enforces independent caps', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, events, push } = live({ maxTextChars: 9, maxReasoningChars: 4 });
  assert.equal(store.snapshot('s'), undefined);
  push({ kind: 'text', itemId: 'a', delta: 'Hel' });
  push({ kind: 'reasoning', itemId: 'a', delta: 'ab' });
  t.mock.timers.tick(49);
  push({ kind: 'text', itemId: 'a', delta: 'lo' });
  push({ kind: 'text', itemId: 'b', delta: 'world' });
  push({ kind: 'reasoning', itemId: 'a', delta: 'cde' });
  assert.equal(events.length, 0);
  t.mock.timers.tick(1);
  const base = { type: 'stream_delta', sessionId: 's', runId: 'run' };
  assert.deepEqual(events, [
    { ...base, seq: 1, kind: 'reasoning', delta: 'abcd' },
    { ...base, seq: 2, kind: 'text', delta: 'Hello\n\nwo' },
  ]);
  push({ kind: 'text', delta: 'overflow' });
  push({ kind: 'reasoning', delta: 'overflow' });
  const snapshot = store.snapshot('s')!;
  assert.deepEqual(snapshot, {
    sessionId: 's',
    runId: 'run',
    seq: 2,
    text: 'Hello\n\nwo',
    reasoning: 'abcd',
    updatedAt: snapshot.updatedAt,
  });
  assert.ok(snapshot.updatedAt > 0);
  assert.equal(events.length, 2);
});

test('cumulative snapshots emit only newly appended text per kind and part', () => {
  const { store, events, push } = live({ throttleMs: 0 });
  for (const snapshot of ['Hel', 'Hello', 'Hello', 'He', 'Hello world'])
    push({ kind: 'text', snapshot, itemId: 'a' });
  assert.deepEqual(
    events.map((e) => e.delta),
    ['Hel', 'lo', ' world'],
  );
  push({ kind: 'reasoning', snapshot: 'reason', itemId: 'a' });
  push({ kind: 'text', snapshot: 'Next', itemId: 'b' });
  push({ kind: 'text', snapshot: 'Hello world', itemId: 'a' });
  push({ kind: 'text', snapshot: 'Next!', itemId: 'b' });
  assert.equal(store.snapshot('s')?.text, 'Hello world\n\nNext!');
  assert.equal(store.snapshot('s')?.reasoning, 'reason');
  store.clearText('s', 'run');
  assert.equal(store.snapshot('s')?.text, '');
  assert.equal(store.snapshot('s')?.reasoning, '');
  push({ kind: 'text', snapshot: 'Hel', itemId: 'a' });
  assert.equal(events.at(-1)?.delta, 'Hel');
  store.endRun('s', 'run');
  assert.equal(events.at(-1)?.kind, 'end');
  assert.equal(store.snapshot('s'), undefined);
});

test('snapshot flushes pending frames once and clear discards queued content before commit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, events, push } = live();
  push({ kind: 'text', delta: 'one' });
  push({ kind: 'reasoning', delta: 'two' });
  const snapshot = store.snapshot('s')!;
  assert.equal(snapshot.seq, 2);
  assert.equal(snapshot.text, 'one');
  assert.equal(snapshot.reasoning, 'two');
  assert.deepEqual(store.snapshot('s'), snapshot);
  push({ kind: 'text', delta: 'three' });
  store.clearText('s', 'run');
  store.clearText('s', 'run');
  assert.equal(store.snapshot('s')?.seq, 3);
  store.endRun('s', 'run');
  t.mock.timers.tick(100);
  assert.deepEqual(
    events.map((e) => [e.seq, e.kind]),
    [
      [1, 'reasoning'],
      [2, 'text'],
      [3, 'clear'],
      [4, 'end'],
    ],
  );
});

test('a fast commit discards pending previews and resets both item trackers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, push, events } = live();
  push({ kind: 'reasoning', snapshot: 'one', itemId: 'r' });
  push({ kind: 'text', delta: 'draft', itemId: 'a' });
  store.clearText('s', 'run');
  t.mock.timers.tick(100);
  assert.deepEqual(
    events.map((e) => e.kind),
    ['clear'],
  );
  push({ kind: 'reasoning', snapshot: 'one', itemId: 'r' });
  push({ kind: 'text', delta: 'first\n\n', itemId: 'b' });
  push({ kind: 'text', delta: 'second', itemId: 'c' });
  assert.equal(store.snapshot('s')?.text, 'first\n\nsecond');
  assert.equal(store.snapshot('s')?.reasoning, 'one');
  store.endRun('s', 'run');
  assert.deepEqual(
    events.map((e) => e.kind),
    ['clear', 'reasoning', 'text', 'end'],
  );
});

test('replacement, stale callbacks, silent runs and shutdown leave no timers emitting', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, push, events } = live();
  push({ kind: 'text', delta: 'pending' });
  store.startRun('s', 'new');
  store.push('s', 'new', { kind: 'text', delta: 'current' });
  push({ kind: 'text', delta: 'old' });
  store.clearText('s', 'run');
  store.endRun('s', 'run');
  t.mock.timers.tick(50);
  assert.equal(store.snapshot('s')?.text, 'current');
  assert.equal(events.length, 1);
  store.startRun('other', 'silent');
  store.push('other', 'silent', { kind: 'text', delta: 'pending' });
  store.endRun('other', 'silent');
  store.push('s', 'new', { kind: 'text', delta: 'pending' });
  store.close();
  t.mock.timers.tick(100);
  assert.equal(events.length, 1);
  assert.equal(store.snapshot('s'), undefined);
});

function executable(dir: string, name: string) {
  const file = 'fake-' + name + '.mjs';
  const path = join(dir, file);
  copyFileSync(new URL('./fixtures/' + file, import.meta.url), path);
  chmodSync(path, 0o755);
  return path;
}

async function capture(t: TestContext, kind: AgentKind, make: (dir: string) => AgentAdapter) {
  const f = fixture();
  t.after(f.cleanup);
  const adapter = make(f.dir);
  t.after(() => adapter.close?.());
  const session = f.store.create(incoming('').route, kind, f.dir);
  const chunks: LiveStreamDelta[] = [];
  f.agent.handler = async (run) =>
    adapter.run({
      session: run.session,
      text: run.text,
      signal: run.signal,
      hooks: {
        ...run.hooks,
        streamDelta(chunk) {
          chunks.push(chunk);
          run.hooks.streamDelta!(chunk);
        },
      },
    });
  f.manager.submit(session.id, kind === 'agy' ? 'output-activity-fixture' : 'stream-fixture');
  await f.manager.idle();
  const rows = f.store.events(session.id);
  assert.deepEqual(
    rows.filter((r) => r.type === 'error'),
    [],
  );
  assert.deepEqual(
    rows.filter((r) => r.type === 'assistant').map((r) => r.text),
    ['Visible result'],
  );
  assert.doesNotMatch(JSON.stringify(rows), /private thought|stream_delta/);
  assert.deepEqual(
    f.channel.sent.map((m) => m.text),
    ['Visible result'],
  );
  return chunks;
}

for (const kind of ['codex', 'traecli'] as const) {
  test(
    kind + ' streams current assistant and reasoning items, excluding tool deltas',
    async (t) => {
      const chunks = await capture(t, kind, (dir) => {
        const command = executable(dir, 'codex');
        return kind === 'codex' ? new CodexAdapter(command) : new TraecliAdapter(command);
      });
      assert.deepEqual(chunks, [
        { kind: 'reasoning', delta: 'private thought', itemId: 'r' },
        { kind: 'text', delta: 'Visible', itemId: 'a' },
        { kind: 'text', delta: ' result', itemId: 'a' },
      ]);
    },
  );
}

const expectedChunks = [
  { kind: 'reasoning', delta: 'private thought' },
  { kind: 'text', delta: 'Visible result' },
];

test('AGY isolates thoughts from completed text and ignores other sessions', async (t) => {
  const chunks = await capture(t, 'agy', (dir) => new AgyAdapter(executable(dir, 'agy')));
  assert.deepEqual(chunks, expectedChunks);
});

test('Pi streams text and thinking updates without tool updates', async (t) => {
  const chunks = await capture(t, 'pi', (dir) => new PiAdapter(executable(dir, 'pi')));
  assert.deepEqual(chunks, expectedChunks);
});

test('OpenCode forwards only current-session cumulative snapshots with native part IDs', async (t) => {
  const chunks = await capture(
    t,
    'opencode',
    (dir) =>
      new OpenCodeAdapter('opencode', [], (cwd, signal) =>
        OpenCodeServer.start(
          process.execPath,
          cwd,
          {
            ...process.env,
            TEST_OPENCODE_MODE: 'stream',
            TEST_OPENCODE_LOG: join(dir, 'requests.jsonl'),
          },
          signal,
          [resolve('test/fixtures/fake-opencode.mjs')],
        ),
      ),
  );
  assert.deepEqual(chunks, [
    { kind: 'reasoning', snapshot: 'private', itemId: 'r' },
    { kind: 'reasoning', snapshot: 'private thought', itemId: 'r' },
    { kind: 'text', snapshot: 'Visible', itemId: 'a' },
    { kind: 'text', snapshot: 'Visible result', itemId: 'a' },
  ]);
});

test('Claude requests partial messages and skips nested, foreign and tool streams', async (t) => {
  const runtime: ClaudeQuery = ({ options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      assert.equal(options?.includePartialMessages, true);
      yield { type: 'system', subtype: 'init', session_id: 'native' } as SDKMessage;
      const partial = (
        delta: object,
        parent_tool_use_id: string | null = null,
        session_id = 'native',
      ) =>
        ({
          type: 'stream_event',
          session_id,
          parent_tool_use_id,
          event: { type: 'content_block_delta', delta },
        }) as SDKMessage;
      yield partial({ type: 'text_delta', text: 'nested' }, 'tool');
      yield partial({ type: 'thinking_delta', thinking: 'foreign' }, null, 'other');
      yield partial({ type: 'input_json_delta', partial_json: '{}' });
      yield partial({ type: 'thinking_delta', thinking: 'private thought' });
      yield partial({ type: 'text_delta', text: 'Visible result' });
      yield {
        type: 'assistant',
        session_id: 'native',
        message: { content: [{ type: 'text', text: 'Visible result' }] },
      } as SDKMessage;
      yield {
        type: 'result',
        subtype: 'success',
        session_id: 'native',
        result: 'Visible result',
      } as SDKMessage;
    },
  });
  const chunks = await capture(t, 'claude', () => new ClaudeAdapter(undefined, [], runtime));
  assert.deepEqual(chunks, expectedChunks);
});

test(
  'authenticated SSE and late-join snapshots share a sequence until commit and end',
  { timeout: 10000 },
  async () => {
    const f = fixture();
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    const sessionId = session.id;
    const server = createDashboard(f.manager, 'local-key');
    const headers = { Authorization: 'Bearer local-key' };
    const commit = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.agent.handler = async ({ hooks }) => {
      hooks.streamDelta!({ kind: 'text', delta: 'preview-' });
      hooks.streamDelta!({ kind: 'reasoning', delta: 'private thought' });
      hooks.streamDelta!({ kind: 'text', delta: 'only' });
      await commit.promise;
      hooks.text('final answer');
      await finish.promise;
    };
    let ended: Promise<void> | undefined;
    try {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
      const url = base + '/api/sessions/' + sessionId + '/live-stream';
      const snapshot = async () => {
        const response = await fetch(url, { headers });
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.equal((await fetch(url)).status, 401);
      assert.equal(
        (await fetch(base + '/api/sessions/missing/live-stream', { headers })).status,
        404,
      );
      assert.deepEqual(await snapshot(), { stream: null });
      const response = await fetch(base + '/api/events/stream', { headers });
      assert.equal(response.status, 200);
      const frames: ManagerStreamEvent[] = [];
      ended = (async () => {
        let buffer = '';
        for await (const chunk of response.body!.pipeThrough(new TextDecoderStream()))
          buffer = parseSseChunk(buffer + chunk, (type: string, data: string) => {
            frames.push({ type, ...JSON.parse(data) });
          });
        assert.equal(buffer, '');
      })();
      f.manager.submit(sessionId, 'go');
      const deltas = () => frames.filter((e) => e.type === 'stream_delta');
      await until(() => deltas().length >= 2);
      assert.equal(f.store.get(sessionId)?.status, 'running');
      assert.deepEqual(f.channel.sent, []);
      const { stream } = await snapshot();
      const { runId, updatedAt } = stream;
      assert.ok(runId && updatedAt);
      const baseFrame = { type: 'stream_delta', sessionId, runId };
      assert.deepEqual(deltas(), [
        { ...baseFrame, seq: 1, kind: 'reasoning', delta: 'private thought' },
        { ...baseFrame, seq: 2, kind: 'text', delta: 'preview-only' },
      ]);
      assert.deepEqual(stream, {
        sessionId,
        runId,
        updatedAt,
        seq: 2,
        text: 'preview-only',
        reasoning: 'private thought',
      });
      const revision = f.store.writeRevision;
      const burst = ' plus'.repeat(26_000);
      f.agent.inputs[0]!.hooks.streamDelta!({ kind: 'text', delta: burst });
      await until(() => deltas().length >= 3);
      assert.deepEqual(deltas()[2], {
        ...baseFrame,
        seq: stream.seq + 1,
        kind: 'text',
        delta: burst.slice(0, 128_000 - stream.text.length),
      });
      assert.equal(f.store.writeRevision, revision);
      assert.doesNotMatch(
        JSON.stringify(f.store.events(sessionId)),
        /preview-|private thought|stream_delta/,
      );

      commit.resolve();
      await until(() =>
        frames.some((e) => e.type === 'transcript_event' && e.eventType === 'assistant'),
      );
      const assistant = frames.findIndex(
        (e) => e.type === 'transcript_event' && e.eventType === 'assistant',
      );
      assert.deepEqual(frames[assistant - 1], { ...baseFrame, seq: 4, kind: 'clear' });
      const cleared = (await snapshot()).stream;
      assert.deepEqual([cleared.seq, cleared.text, cleared.reasoning], [4, '', '']);
      finish.resolve();
      await f.manager.idle();
      await until(() => deltas().some((e) => e.kind === 'end'));
      assert.deepEqual(deltas().slice(4), [{ ...baseFrame, seq: 5, kind: 'end' }]);
      assert.deepEqual(await snapshot(), { stream: null });
      const rows = f.store.events(sessionId);
      assert.deepEqual(
        rows.filter((r) => r.type === 'assistant').map((r) => r.text),
        ['final answer'],
      );
      assert.doesNotMatch(
        JSON.stringify(rows),
        /preview-|private thought|stream_delta|"type":"reasoning"| plus/,
      );
      assert.deepEqual(
        f.channel.sent.map((m) => m.text),
        ['final answer'],
      );
    } finally {
      commit.resolve();
      finish.resolve();
      await new Promise<void>((r) => server.close(() => r()));
      await f.cleanup();
      await ended;
    }
  },
);
