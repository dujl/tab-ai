import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming, until } from './helpers.js';
import type { AgentRun, Answer } from '../src/core/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

async function call(run: AgentRun, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: 'questions-test', version: '1' });
  const bridge = run.taskBridge!;
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(bridge.url), {
        requestInit: { headers: { Authorization: 'Bearer ' + bridge.token } },
      }),
    );
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    if (result.isError) throw Error(text);
    return JSON.parse(text);
  } finally {
    await client.close();
  }
}

const question = {
  kind: 'question' as const,
  title: '选择测试工具',
  detail: '',
  questions: [{ id: '1', question: '用哪种测试工具？', options: ['pytest', 'unittest'] }],
};
const answer = { answers: { '1': ['pytest'] } };
const reason = '项目已有 pytest 配置';
const child = { key: 'child', title: '测试', objective: '补充测试', criteria: '通过测试' };
type Fixture = ReturnType<typeof fixture>;
async function start(f: Fixture) {
  const source = f.store.create(incoming('').route, 'codex', f.dir);
  return f.manager.createTask({
    sourceSessionId: source.id,
    key: 'root',
    title: '主任务',
    objective: '检查项目',
    workspace: 'default',
  });
}

test('parent answers in its original task session via MCP and the child resumes once without a user prompt', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.config.interactionTimeoutMs = 10000;
  const answers: Answer[] = [];
  let parent: AgentRun | undefined;
  let cards = 0;
  Object.assign(f.channel, {
    async sendInteraction() {
      cards++;
    },
  });
  f.agent.handler = async (run) => {
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (task.parentId) answers.push(await run.hooks.ask(question, run.signal));
    else if (run.text.startsWith('任务：'))
      await f.manager.tasks.createChild(run.session.id, child);
    else parent = run;
    if (parent === run) await until(() => answers.length > 0, 5000);
    run.hooks.text('完成');
  };
  const root = await start(f);
  await until(() => !!parent || f.manager.interactions().length > 0, 4000);
  assert.equal(parent?.session.id, root.sessionId, JSON.stringify(f.manager.interactions()));
  const [view] = f.manager.questions.views();
  assert.ok(view);
  assert.equal(f.manager.interactions().length, 0);
  const [record] = await call(parent!, 'task_list');
  assert.equal(record.pendingQuestions[0].requestId, view.id);
  const data = { requestId: view.id, ...answer, reason };
  await assert.rejects(call(parent!, 'task_answer', { ...data, answers: { '1': ['unknown'] } }));
  await assert.rejects(call(parent!, 'task_answer', { ...data, reason: ' ' }));
  await assert.rejects(
    call(
      f.agent.inputs.find((r) => r.session.id === view.sessionId)!,
      'task_answer',
      data,
    ),
  );
  await call(parent!, 'task_answer', data);
  await until(() => answers.length === 1);
  assert.deepEqual(answers, [answer]);
  assert.equal(cards, 0);
  assert.deepEqual(f.manager.questions.views(), []);
  assert.throws(() => f.manager.answer(view.sessionId, view.id, answer));
  const decisions = f.store.events(view.sessionId).filter((e) => e.type === 'decision');
  assert.equal(decisions.length, 1);
  assert.equal(JSON.parse(decisions[0]!.text).reason, reason);
});

test('root, user-created children, approvals and sensitive questions require human input even with spare capacity', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.config.interactionTimeoutMs = 10000;
  let done = false,
    manualAnswered = false;
  f.agent.handler = async (run) => {
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (!task.parentId) {
      await run.hooks.ask(question, run.signal);
      await f.manager.tasks.createChild(
        run.session.id,
        { ...child, key: 'manual' },
        { origin: 'user' },
      );
      await until(() => manualAnswered, 4000);
      await f.manager.tasks.createChild(run.session.id, child);
    } else if (!task.delegatedByParent) {
      await run.hooks.ask(question, run.signal);
      manualAnswered = true;
    } else {
      for (const request of [
        { kind: 'approval' as const, title: '运行命令', detail: '' },
        { ...question, elicitation: { serverName: 'service', mode: 'form' as const } },
        { ...question, detail: '需要付费并删除旧数据' },
        { ...question, questions: [{ id: '1', question: '请输入密码' }] },
        { ...question, title: 'Pi 扩展需要你的回答', humanOnly: true },
        { ...question, questions: [{ id: '1', question: '选哪个？', options: ['普通', '上线'] }] },
      ])
        await run.hooks.ask(request, run.signal);
      done = true;
    }
    run.hooks.text('完成');
  };
  f.config.maxConcurrentRuns = 4;
  await start(f);
  for (let i = 0; i < 8; i++) {
    await until(() => f.manager.interactions().length === 1);
    const [item] = f.manager.interactions();
    assert.deepEqual(f.manager.questions.views(), []);
    f.manager.answer(
      item!.sessionId,
      item!.id,
      item!.kind === 'approval'
        ? { allow: false }
        : i === 7
          ? { answers: { '1': ['普通'] } }
          : answer,
    );
  }
  await until(() => done);
  assert.equal(f.agent.inputs.length, 3);
});

test('a question escalates through direct ancestors only and retains its original ID and deadline', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.config.interactionTimeoutMs = 12000;
  const owners: string[] = [];
  let finished = false;
  let attempts = 0;
  f.agent.handler = async (run) => {
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (run.text.startsWith('任务：')) {
      if (!task.parentId) await f.manager.tasks.createChild(run.session.id, child);
      else if (task.title === child.title)
        await f.manager.tasks.createChild(run.session.id, { ...child, title: '第三层' });
      else {
        await run.hooks.ask(question, run.signal);
        finished = true;
      }
    } else {
      owners.push(run.session.id);
      await until(() => attempts >= owners.length, 4000);
    }
    run.hooks.text('完成');
  };
  const root = await start(f);
  await until(() => owners.length === 1);
  const [view] = f.manager.questions.views();
  assert.ok(view);
  assert.notEqual(view.parentSessionId, root.sessionId);
  assert.throws(() => f.manager.questions.answer(root.sessionId!, view.id, answer.answers, reason));
  f.manager.questions.escalate(owners[0]!, view.id, '需要上级判断');
  attempts++;
  await until(() => owners.length === 2);
  const [next] = f.manager.questions.views();
  assert.equal(next?.parentSessionId, root.sessionId);
  assert.equal(next?.deadline, view.deadline);
  assert.throws(() => f.manager.questions.answer(owners[0]!, view.id, answer.answers, reason));
  f.manager.questions.escalate(owners[1]!, view.id, '用户决定');
  attempts++;
  assert.equal(f.manager.interactions()[0]?.id, view.id);
  f.manager.answer(view.sessionId, view.id, answer);
  await until(() => finished);
});

for (const scenario of [
  'takeover',
  'timeout',
  'unanswered',
  'epoch change',
  'no capacity',
] as const) {
  test('falls back to one human request on ' + scenario, async (t) => {
    const f = fixture();
    t.after(() => f.cleanup());
    f.config.interactionTimeoutMs = scenario === 'timeout' ? 2500 : 10000;
    if (scenario === 'no capacity') f.config.maxConcurrentRuns = 1;
    let answered: Answer | undefined;
    let coordinated = false;
    let cards = 0;
    Object.assign(f.channel, {
      async sendInteraction() {
        cards++;
      },
    });
    f.agent.handler = async (run) => {
      const task = f.manager.tasks.forSession(run.session.id)!;
      if (task.parentId) answered = await run.hooks.ask(question, run.signal);
      else if (run.text.startsWith('任务：'))
        await f.manager.tasks.createChild(run.session.id, child);
      else {
        coordinated = true;
        if (scenario !== 'unanswered') await until(() => !!answered, 4000);
      }
      run.hooks.text('完成');
    };
    const root = await start(f);
    if (scenario !== 'no capacity') await until(() => coordinated);
    if (scenario === 'takeover' || scenario === 'epoch change') {
      const [v] = f.manager.questions.views();
      assert.ok(v);
      assert.equal(
        f.manager.taskCatalog().find((n) => n.sessionId === v.sessionId)?.presentation?.detail,
        '等待父任务回答',
      );
      if (scenario === 'takeover') {
        assert.throws(() => f.manager.questions.takeover(root.sessionId!, v.id));
        f.manager.questions.takeover(v.sessionId, v.id);
      } else {
        const session = f.store.get(root.sessionId!)!;
        session.settingsRevision = (session.settingsRevision ?? 0) + 1;
        f.store.save(session);
        f.manager.questions.list(root.sessionId!);
      }
    }
    await until(() => cards === 1, 4000);
    const [request] = f.manager.interactions();
    assert.ok(request);
    assert.equal(
      f.manager.taskCatalog().find((n) => n.sessionId === request.sessionId)?.presentation?.state,
      'attention',
    );
    assert.throws(() =>
      f.manager.questions.answer(root.sessionId!, request.id, answer.answers, reason),
    );
    assert.equal(answered, undefined);
    f.manager.answer(request.sessionId, request.id, answer);
    await until(() => !!answered);
    assert.deepEqual(answered, answer);
    assert.equal(cards, 1);
    assert.equal(coordinated, scenario !== 'no capacity');
  });
}

test('a running parent receives one native steering message for simultaneous questions', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.config.interactionTimeoutMs = 10000;
  let prompt = '';
  const answers: Answer[] = [];
  Object.assign(f.agent, {
    async steer(_session: unknown, text: string) {
      prompt = text;
      return true;
    },
  });
  f.agent.handler = async (run) => {
    if (f.manager.tasks.forSession(run.session.id)?.parentId) {
      answers.push(
        ...(await Promise.all([
          run.hooks.ask(question, run.signal),
          run.hooks.ask({ ...question, title: '第二个问题' }, run.signal),
        ])),
      );
    } else {
      await f.manager.tasks.createChild(run.session.id, child);
      await until(() => answers.length === 2, 4000);
    }
    run.hooks.text('完成');
  };
  const root = await start(f);
  await until(() => !!prompt);
  const requests = f.manager.questions.list(root.sessionId!);
  assert.equal(requests.length, 2);
  for (const r of requests) {
    assert.ok(prompt.includes(r.requestId));
    f.manager.questions.answer(root.sessionId!, r.requestId, answer.answers, reason);
    assert.throws(() =>
      f.manager.questions.answer(root.sessionId!, r.requestId, answer.answers, reason),
    );
  }
  await until(() => answers.length === 2);
  assert.equal(f.agent.inputs.length, 2);
  assert.equal(
    f.store.taskJobs().some((j) => j.questionBatch),
    false,
  );
});

test('a user follow-up in an agent-created child always waits for a human answer', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  let sid = '',
    done = false;
  f.agent.handler = async (run) => {
    if (!f.manager.tasks.forSession(run.session.id)?.parentId)
      await f.manager.tasks.createChild(run.session.id, child);
    else if (run.text.startsWith('任务：')) sid = run.session.id;
    else {
      await run.hooks.ask(question, run.signal);
      done = true;
    }
    run.hooks.text('完成');
  };
  await start(f);
  await until(() => !!sid && f.store.get(sid)?.status === 'idle');
  f.manager.tasks.enqueueUser(sid, '请继续', 'follow-up');
  await until(() => f.manager.interactions().length === 1);
  assert.equal(f.manager.questions.views().length, 0);
  const [item] = f.manager.interactions();
  f.manager.answer(sid, item!.id, answer);
  await until(() => done);
});
