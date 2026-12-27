import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiAdapter } from '../src/agents/pi.js';
import { larkCard } from '../src/channels/lark-cards.js';
import { larkToolCard } from '../src/channels/lark-tool-card.js';
import { loadConfig } from '../src/config.js';
import { agentUsageSchema } from '../src/core/token-usage.js';
import type {
  AgentHooks,
  AgentUsage,
  Interaction,
  Session,
  ToolActivity,
} from '../src/core/types.js';
import { fixture, incoming, until } from './helpers.js';

test('Pi is selectable in configuration, dashboard tasks and chat', async () => {
  const f = fixture();
  try {
    const file = join(f.dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        defaultAgent: 'Pi Coding Agent',
        topicRouterAgent: 'pi',
        workspaces: { default: f.dir },
      }),
    );
    const config = loadConfig(file);
    assert.equal(config.defaultAgent, 'pi');
    assert.equal(config.topicRouterAgent, 'pi');
    assert.equal(config.agents.pi.command, 'pi');
    assert.equal(f.manager.agentCatalog().find((agent) => agent.id === 'pi')?.name, 'Pi');
    const task = await f.manager.createDashboardTask({ key: 'pi', title: 'Pi task', agent: 'pi' });
    assert.equal(f.store.get(task.sessionId!)?.agent, 'pi');
    const message = incoming('/tab new pi default --instructions Preserve this');
    await f.manager.receive(message);
    assert(
      f.store
        .list()
        .some((session) => session.agent === 'pi' && session.instructions === 'Preserve this'),
    );
  } finally {
    await f.cleanup();
  }
});

test('Feishu shows Pi confirmation detail and expiry and keeps group tool cards to summaries', () => {
  const question = { id: 'native-dialog', question: '确认执行？', options: ['确认', '拒绝'] };
  const request: Interaction = {
    id: 'dialog',
    kind: 'question',
    sessionId: 'session',
    title: 'Pi 扩展',
    detail: '具体操作详情',
    questions: [question],
    createdAt: 0,
    expiresAt: 1000,
  };
  const card = JSON.stringify(larkCard({ id: request.id, request, question, index: 0, count: 1 }));
  assert.match(card, /具体操作详情/);
  assert.match(card, /有效期至/);
  const group = JSON.stringify(
    larkToolCard({
      id: 'run',
      agent: 'pi',
      status: 'completed',
      summaryOnly: true,
      total: 2,
      tools: [
        {
          id: 'tool',
          name: 'bash',
          status: 'completed',
          input: 'HIDDEN_INPUT',
          output: 'HIDDEN_OUTPUT',
          durationMs: 2500,
          exitCode: 0,
        },
        { id: 'blocked', name: 'write', status: 'blocked' },
      ],
    }),
  );
  assert.doesNotMatch(group, /HIDDEN_INPUT|HIDDEN_OUTPUT/);
  assert.match(group, /2\.5 秒/);
  assert.match(group, /退出码 0/);
  assert.match(group, /未执行/);
});

test('Pi RPC waits for settled, relays dialogs and tools, and reopens the same transcript', async () => {
  const f = fixture();
  try {
    const command = join(f.dir, 'fake-pi.mjs');
    copyFileSync(new URL('./fixtures/fake-pi.mjs', import.meta.url), command);
    chmodSync(command, 0o755);
    const adapter = new PiAdapter(command);
    const session = f.store.create(incoming('').route, 'pi', f.dir, '附加指令');
    const output: string[] = [];
    const tools: ToolActivity[] = [];
    const usage: AgentUsage[] = [];
    const accepted: Parameters<NonNullable<AgentHooks['inputAccepted']>>[0][] = [];
    const hooks: AgentHooks = {
      nativeId: (id) => {
        session.nativeId = id;
      },
      text: (value) => output.push(value),
      activity() {},
      tool: (tool) => tools.push(tool),
      usage: (value) => usage.push(agentUsageSchema.parse(value)),
      inputAccepted: (receipt) => accepted.push(receipt),
      async ask(request) {
        assert.equal(request.questions?.[0]?.question, 'Confirm?');
        assert.equal(request.detail, 'Confirm fixture operation');
        return { answers: { 'confirm-me': ['确认'] } };
      },
    };
    const signal = AbortSignal.timeout(5000);
    const models = await adapter.models(session, signal);
    assert.deepEqual(
      models.map((model) => model.id),
      ['local/fixture/model', 'other/fixture/model'],
    );
    assert.deepEqual(
      models[1]?.efforts.map((effort) => effort.id),
      ['off', 'low', 'medium', 'high', 'max'],
    );
    session.settings = { model: models[0]!.id, provider: models[0]!.provider, effort: 'high' };
    await adapter.run({
      session,
      hooks,
      text: 'ask me',
      signal,
      taskBridge: {
        url: 'http://127.0.0.1:1234/mcp',
        token: 'fake',
        discoveryProbe: () => ({ id: 'test', seen: () => true, close() {} }),
      },
    });
    const nativeId = session.nativeId;
    assert.equal(nativeId, join(f.dir, 'pi-history.jsonl'));
    assert.equal(accepted[0]?.nativeId, nativeId);
    assert.deepEqual(output, ['第一\u2028轮']);
    assert.deepEqual(
      tools.map((tool) => tool.status),
      ['running', 'completed'],
    );
    assert.equal(usage[0]?.last?.inputTokens, 15);
    assert.equal(usage[1]?.contextTokens, 19);
    assert.deepEqual(adapter.resumeCommand(session).slice(0, 7), [
      command,
      '--session',
      nativeId,
      '--model',
      'local/fixture/model',
      '--thinking',
      'high',
    ]);
    await new PiAdapter(command).run({ session, hooks, text: 'continue', signal });
    assert.equal(session.nativeId, nativeId);
    assert.deepEqual(output, ['第一\u2028轮', '第二轮']);
    assert.equal((await adapter.compact(session, signal)).contextBefore, 50);
    await adapter.run({ session, hooks, text: '/handled', signal });
    assert.match(accepted.at(-1)?.evidence ?? '', /handled/);
    assert.equal(output.length, 2);

    const controller = new AbortController();
    const turn = adapter.run({ session, hooks, text: 'stop me', signal: controller.signal });
    const stopped = assert.rejects(turn, /user stopped/);
    await until(() => accepted.length === 4);
    assert(await adapter.steer(session, 'change direction', signal));
    controller.abort(new Error('user stopped'));
    await stopped;
    assert.equal(await adapter.steer(session, 'too late', signal), false);
    const trace = readFileSync(join(f.dir, 'rpc-commands.jsonl'), 'utf8');
    assert.match(trace, /"type":"abort"/);
    assert(existsSync(nativeId!));
    await assert.rejects(
      adapter.run({
        session: { ...session, nativeId: join(f.dir, 'missing.jsonl') },
        hooks,
        text: 'no',
        signal,
      }),
      /Pi 原生会话文件不存在/,
    );
  } finally {
    await f.cleanup();
  }
});

test('Pi approves the exact call once and keeps blocked tools and missing MCP discovery out of execution', async () => {
  const f = fixture();
  try {
    const command = join(f.dir, 'fake-pi.mjs');
    copyFileSync(new URL('./fixtures/fake-pi.mjs', import.meta.url), command);
    chmodSync(command, 0o755);
    const adapter = new PiAdapter(command);
    const session = f.store.create(incoming('').route, 'pi', f.dir);
    const tools: ToolActivity[] = [];
    const receipts: string[] = [];
    let mode = 'approve tool';
    const hooks: AgentHooks = {
      nativeId: (id) => {
        session.nativeId = id;
      },
      text() {},
      activity() {},
      tool: (tool) => tools.push(tool),
      approvalResult: (_id, state) => receipts.push(state),
      async ask(request) {
        assert.equal(request.kind, 'approval');
        assert.equal(
          request.approvalEvidence?.command,
          mode === 'deny tool' ? 'rm -rf output' : 'printf ok',
        );
        if (mode === 'deny tool')
          assert.match(request.approvalSummary!.operation, /删除文件或目录/);
        assert.equal(request.approvalEvidence?.toolId, 'shell');
        assert.deepEqual(
          request.approvalOptions?.map(({ id }) => id),
          ['allow', 'deny'],
        );
        assert.doesNotMatch(request.detail, /TEST_SENSITIVE_VALUE/);
        if (mode === 'timeout tool') throw new Error('approval deadline');
        return { allow: mode === 'approve tool' };
      },
    };
    for (mode of ['approve tool', 'deny tool', 'timeout tool'])
      await adapter.run({ session, text: mode, hooks, signal: AbortSignal.timeout(5000) });
    assert.equal(tools.filter((tool) => tool.status === 'completed').length, 1);
    assert.equal(tools.filter((tool) => tool.status === 'waiting').length, 3);
    assert.equal(tools.at(-1)?.status, 'blocked');
    assert(
      tools.some(
        (tool) => tool.status === 'completed' && tool.durationMs === 2500 && tool.exitCode === 0,
      ),
    );
    assert(tools.some((tool) => tool.status === 'running' && tool.output?.includes('[已脱敏]')));
    assert.doesNotMatch(JSON.stringify(tools), /TEST_SENSITIVE_VALUE/);
    assert.deepEqual(receipts, Array(3).fill(['native_submitted', 'native_accepted']).flat());

    let probeClosed = false;
    await assert.rejects(
      adapter.run({
        session,
        hooks,
        text: 'do not send',
        signal: AbortSignal.timeout(5000),
        taskBridge: {
          url: 'http://127.0.0.1:1234/mcp',
          token: 'fake',
          discoveryProbe: () => ({
            id: 'test',
            seen: () => false,
            close: () => {
              probeClosed = true;
            },
          }),
        },
      }),
      /MCP 任务工具/,
    );
    assert(probeClosed);
    assert.doesNotMatch(readFileSync(join(f.dir, 'rpc-commands.jsonl'), 'utf8'), /do not send/);
  } finally {
    await f.cleanup();
  }
});

test('native interaction expiry closes the session request as timed out at the earlier deadline', async () => {
  const f = fixture();
  try {
    f.config.interactionTimeoutMs = 30_000;
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(
        {
          kind: 'question',
          title: 'Pi 扩展',
          detail: '具体操作详情',
          questions: [{ id: 'native', question: '确认？', options: ['确认', '拒绝'] }],
          expiresAt: Date.now() + 100,
        },
        signal,
      );
    };
    const message = { ...incoming('测试本机有效期'), direct: true };
    const session = f.store.create(message.route, 'pi', f.dir);
    await f.manager.receive(message);
    await f.manager.idle();
    assert(
      f.store
        .events(session.id, 30)
        .some(
          (event) =>
            event.type === 'interaction_closed' && JSON.parse(event.text).status === 'timed_out',
        ),
    );
    assert(f.channel.sent.some(({ text }) => text.includes('具体操作详情')));
    assert(f.channel.sent.some(({ text }) => text.includes('提问已超时')));
  } finally {
    await f.cleanup();
  }
});
