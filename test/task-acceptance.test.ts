import { test } from 'node:test';
import { codexTool } from '../src/agents/tool-events.js';
import { createDashboard } from '../src/web/server.js';
import { assessApproval } from '../src/core/approval-risk.js';
import { sanitizeToolActivity, toolSummary } from '../src/core/tool-privacy.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fixture as manualFixture, incoming, until } from './helpers.js';

function fixture() {
  const f = manualFixture();
  f.config.taskAcceptance = { enabled: true };
  return f;
}

const result = (summary: string, artifacts: string[] = []) => ({
  summary,
  artifacts,
  checks: ['独立可核验'],
  issues: [],
});
async function root(f: ReturnType<typeof fixture>) {
  const source = f.store.create(incoming('').route, 'codex', f.dir);
  return f.manager.createTask({
    sourceSessionId: source.id,
    key: randomUUID(),
    title: 'main',
    objective: 'finish the whole goal',
    workspace: f.dir,
  });
}
function child(key = 'development') {
  return {
    key,
    title: key,
    objective: 'deliver the complete child goal',
    criteria: 'verified deliverable',
  };
}

test('formal delivery automatically reaches independent parent acceptance without a browser or user message', async () => {
  const f = fixture();
  delete f.config.taskAcceptance;
  const artifact = join(f.dir, 'deliverable.txt');
  let parentChecks = 0;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else {
        const c = f.manager.tasks.listForSession(run.session.id)[1]!;
        assert.equal(readFileSync(artifact, 'utf8'), 'verified artifact');
        parentChecks++;
        run.hooks.tool?.({
          id: 'independent-check',
          name: 'read artifact and verify',
          status: 'completed',
          output: 'verified artifact',
          exitCode: 0,
        });
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, '独立读取产物并验证通过');
        f.manager.tasks.report(run.session.id, result('main complete'));
      }
    } else {
      writeFileSync(artifact, 'verified artifact');
      f.manager.tasks.report(run.session.id, result('child complete', [artifact]));
    }
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    await f.manager.idle();
    const c = f.manager.tasks.tree(t)[1]!;
    assert.equal(c.state, 'completed');
    assert.equal(c.acceptance?.state, 'passed');
    assert.equal(parentChecks, 1);
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === t.sessionId && r.text.includes('child_ready')),
    );
    assert.ok(c.acceptance?.evidence?.toolEventIds.length);
  } finally {
    await f.cleanup();
  }
});

test('stage progress stays local while the child continues its work', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) await f.manager.tasks.createChild(run.session.id, child());
    else {
      f.manager.tasks.progress(run.session.id, 'temporary file inventory');
      await gate;
    }
  };
  try {
    const t = await root(f);
    await until(() => f.manager.tasks.tree(t).some((task) => task.progress));
    assert.equal(f.agent.inputs.filter((r) => r.session.id === t.sessionId).length, 1);
    assert.ok(!f.store.taskJobs().some((j) => j.acceptance));
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('parent acceptance waits until the child turn ends successfully', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
    } else {
      f.manager.tasks.report(run.session.id, result('candidate'));
      await gate;
    }
  };
  try {
    const t = await root(f);
    await until(() => f.manager.tasks.tree(t).some((x) => x.state === 'review'));
    assert.equal(f.agent.inputs.filter((r) => r.session.id === t.sessionId).length, 1);
    release();
    await until(() => f.agent.inputs.some((r) => r.text.includes('child_ready')));
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('a report followed by a failed turn is not delivered as a successful completed candidate', async () => {
  const f = fixture();
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
    } else {
      f.manager.tasks.report(run.session.id, result('premature'));
      throw Error('failed after report');
    }
  };
  try {
    const t = await root(f);
    await until(() => f.manager.tasks.tree(t).length === 2);
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_ready')));
  } finally {
    await f.cleanup();
  }
});

test('an existing ready review is adopted once without rerunning the child', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.manager.tasks.report(c.sessionId!, result('existing candidate'));
    await until(() => f.store.reports.task(c.id, 1)?.state === 'ready');
    await until(() => f.store.taskJobs().some((j) => j.acceptance?.taskId === c.id));
    assert.equal(f.agent.inputs.filter((r) => r.session.id === c.sessionId).length, 0);
    f.manager.tasks.kick();
    f.manager.tasks.kick();
    assert.equal(
      f.store.taskJobs().filter((j) => j.acceptance?.taskId === c.id && j.state === 'pending')
        .length <= 1,
      true,
    );
  } finally {
    await f.cleanup();
  }
});

test('failed independent validation automatically returns the same child for rework and accepts its new version', async () => {
  const f = fixture();
  let runs = 0;
  let reviews = 0;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else {
        const c = f.manager.tasks.listForSession(run.session.id)[1]!;
        reviews++;
        if (c.state === 'review')
          f.manager.tasks.review(
            run.session.id,
            c.id,
            c.revision,
            runs > 1,
            runs > 1 ? 'verified' : 'fix the missing assertion',
          );
        if (runs > 1) f.manager.tasks.report(run.session.id, result('complete'));
      }
    } else {
      runs++;
      run.hooks.nativeId('same-child-native');
      f.manager.tasks.report(run.session.id, result(runs > 1 ? 'fixed' : 'needs rework'));
    }
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    const c = f.manager.tasks.tree(t)[1]!;
    assert.equal(runs, 2);
    assert.equal(reviews, 2);
    assert.equal(c.revision, 2);
    assert.equal(f.store.get(c.sessionId!)?.nativeId, 'same-child-native');
    assert.equal(c.acceptance?.state, 'passed');
  } finally {
    await f.cleanup();
  }
});

test('an explicitly paused parent does not run automatic acceptance', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.manager.tasks.pause(t.id);
    const source = f.store.taskRecord(c.id)!;
    source.state = 'review';
    source.result = result('ready');
    source.revision = 1;
    f.store.saveTask(source);
    const report = f.store.reports.request(
      f.store.get(c.sessionId!)!,
      source,
      'task',
      'paused-report',
      f.store.lastEventId(c.sessionId!),
    );
    report.state = 'ready';
    f.store.reports.save(report);
    f.manager.tasks.kick();
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_ready')));
  } finally {
    await f.cleanup();
  }
});

test('code acceptance requires an independently successful execution rather than only reading the file', async () => {
  const f = fixture();
  const path = join(f.dir, 'test_module.py');
  let checked = false;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else {
        const c = f.manager.tasks.listForSession(run.session.id)[1]!;
        run.hooks.tool?.({
          id: 'read',
          name: 'read file',
          status: 'completed',
          output: readFileSync(path, 'utf8'),
        });
        assert.throws(
          () =>
            f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'file looks correct'),
          /执行验证/,
        );
        for (const [index, command] of [
          "echo 'pytest tests -q'",
          'which python pytest video-dedup || true',
          'pytest tests -q || true',
          'pytest tests -q; true',
          'pytest tests --collect-only',
        ].entries()) {
          run.hooks.tool?.({
            id: `inspection-${index}`,
            name: 'execute command',
            status: 'completed',
            input: command,
            output: 'inspection only',
            exitCode: 0,
          });
          assert.throws(
            () =>
              f.manager.tasks.review(
                run.session.id,
                c.id,
                c.revision,
                true,
                'inspection is not validation',
              ),
            /执行验证/,
          );
        }
        run.hooks.tool?.({
          id: 'test',
          name: 'execute tests',
          status: 'completed',
          input: 'env PYTHONUNBUFFERED=1 timeout 60 python -m pytest tests -q',
          output: '1 passed',
          exitCode: 0,
        });
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'independent test passed');
        checked = true;
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    } else {
      writeFileSync(path, 'assert True\n');
      f.manager.tasks.report(run.session.id, result('code done', [path]));
    }
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.equal(checked, true);
    assert.ok(f.manager.tasks.tree(t)[1]?.acceptance?.evidence?.executionEventIds.length);
  } finally {
    await f.cleanup();
  }
});

test('a partial report with remaining work stays in the child and cannot trigger acceptance', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    assert.throws(
      () =>
        f.manager.tasks.report(c.sessionId!, {
          ...result('partial'),
          remainingWork: ['run remaining tests'],
        }),
      /剩余工作/,
    );
    assert.ok(!f.store.taskJobs().some((j) => j.acceptance?.taskId === c.id));
  } finally {
    await f.cleanup();
  }
});

test('a busy parent receives the queued acceptance after its current work finishes', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.agent.handler = async (run) => {
      if (run.text.startsWith('busy parent')) await gate;
      else if (run.session.id === c.sessionId)
        f.manager.tasks.report(run.session.id, result('ready'));
      else if (run.text.includes('child_ready')) {
        f.manager.tasks.review(run.session.id, c.id, 1, true, 'verified');
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    };
    await f.manager.receive({ ...incoming('busy parent'), route: t.route });
    await until(() => f.store.get(t.sessionId!)?.status === 'running');
    await f.manager.receive({ ...incoming('start child'), route: c.route });
    await until(() => f.store.taskJobs().some((j) => j.acceptance?.taskId === c.id));
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_ready')));
    release();
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('a newer child report replaces a queued old acceptance before it executes', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.agent.handler = async (run) => {
      if (run.text.startsWith('busy parent')) await gate;
      else if (run.text.includes('child_ready')) {
        const current = f.store.taskRecord(c.id)!;
        assert.equal(current.revision, 2);
        f.manager.tasks.review(run.session.id, c.id, 2, true, 'new version verified');
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    };
    await f.manager.receive({ ...incoming('busy parent'), route: t.route });
    await until(() => f.store.get(t.sessionId!)?.status === 'running');
    f.manager.tasks.report(c.sessionId!, result('old'));
    await until(() => f.store.taskJobs().some((j) => j.acceptance?.revision === 1));
    f.manager.tasks.report(c.sessionId!, result('new'));
    await until(() => f.store.reports.task(c.id, 2)?.state === 'ready');
    release();
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.ok(
      !f.agent.inputs.some((r) => r.text.startsWith('【正式') && r.text.includes('"revision":1')),
    );
    assert.ok(
      f.store.taskJobs().some((j) => j.acceptance?.revision === 1 && j.state === 'cancelled'),
    );
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('changed artifact content cannot be accepted using the submitted snapshot', async () => {
  const f = fixture();
  const path = join(f.dir, 'artifact.txt');
  let rejected = false;
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.config.maxConcurrentRuns = 0;
    writeFileSync(path, 'original');
    f.manager.tasks.report(c.sessionId!, result('candidate', [path]));
    const report = f.store.reports.task(c.id, 1)!;
    report.state = 'ready';
    f.store.reports.save(report);
    writeFileSync(path, 'changed');
    f.agent.handler = async (run) => {
      if (run.text.includes('child_ready')) {
        run.hooks.tool?.({
          id: 'read',
          name: 'read artifact',
          status: 'completed',
          output: readFileSync(path, 'utf8'),
        });
        assert.throws(() => f.manager.tasks.review(run.session.id, c.id, 1, true, 'read'), /快照/);
        rejected = true;
        f.manager.tasks.review(run.session.id, c.id, 1, false, '重新核对变化并交付新快照');
      }
    };
    f.config.maxConcurrentRuns = 2;
    f.manager.tasks.kick();
    await until(() => rejected);
    await f.manager.idle();
    assert.notEqual(f.store.taskRecord(c.id)?.state, 'completed');
    assert.equal(f.store.taskRecord(c.id)?.acceptance?.state, 'rework');
  } finally {
    await f.cleanup();
  }
});

test('acceptance of a new report cannot reuse an old in-flight verification', async () => {
  const f = fixture();
  let verified!: () => void, release!: () => void;
  const ready = new Promise<void>((r) => {
    verified = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.agent.handler = async () => {};
  let staleRejected = false;
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.agent.handler = async (run) => {
      if (run.text.includes('child_ready')) {
        const version = f.store.taskRecord(c.id)!.revision;
        if (version === 1) {
          verified();
          await gate;
          assert.throws(
            () => f.manager.tasks.review(run.session.id, c.id, 2, true, 'old verification'),
            /版本已更新/,
          );
          staleRejected = true;
        } else {
          f.manager.tasks.review(run.session.id, c.id, 2, true, 'new report verified');
          f.manager.tasks.report(run.session.id, result('complete'));
        }
      }
    };
    f.manager.tasks.report(c.sessionId!, result('old'));
    await ready;
    f.manager.tasks.report(c.sessionId!, result('new'));
    await until(() => f.store.reports.task(c.id, 2)?.state === 'ready');
    release();
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.equal(staleRejected, true);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('service restart reconnects an interrupted acceptance without replaying child development', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let restored: import('../src/core/manager.js').Manager | undefined;
  let store: import('../src/core/store.js').Store | undefined;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else if (run.text.includes('child_ready')) await gate;
    } else f.manager.tasks.report(run.session.id, result('ready'));
  };
  try {
    const t = await root(f);
    await until(() => f.agent.inputs.some((r) => r.text.includes('child_ready')));
    const childRuns = f.agent.inputs.filter((r) => r.session.id !== t.sessionId).length;
    const closing = f.manager.close();
    release();
    await closing;
    const { Store } = await import('../src/core/store.js');
    const { Manager } = await import('../src/core/manager.js');
    store = new Store(f.config.dataDir);
    f.agent.handler = async (run) => {
      const p = restored!.tasks.forSession(run.session.id)!;
      if (run.text.includes('child_ready')) {
        const c = restored!.tasks.listForSession(run.session.id)[1]!;
        restored!.tasks.review(run.session.id, c.id, c.revision, true, 'restart verified');
        restored!.tasks.report(run.session.id, result('complete'));
      }
    };
    restored = new Manager(
      f.config,
      store,
      {
        codex: f.agent,
        claude: f.agent,
        opencode: f.agent,
        traecli: f.agent,
        agy: f.agent,
        pi: f.agent,
      },
      new Map([[f.channel.id, f.channel]]),
    );
    restored.tasks.start();
    await until(() => store!.taskRecord(t.id)?.state === 'completed');
    assert.equal(f.agent.inputs.filter((r) => r.session.id !== t.sessionId).length, childRuns);
  } finally {
    release?.();
    await restored?.close();
    store?.close();
    await f.cleanup();
  }
});

test('a report-producing turn that times out cannot enter automatic acceptance', async () => {
  const f = fixture();
  f.agent.handler = async (run) => {
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (!task.parentId) {
      if (run.text.startsWith('任务：')) {
        // Apply the tight timeout only to the child turn so slow CI runners do not time out parent createChild().
        f.config.turnTimeoutMs = 150;
        await f.manager.tasks.createChild(run.session.id, child());
      }
    } else {
      f.manager.tasks.report(run.session.id, result('premature'));
      await new Promise<void>((r) =>
        run.signal.addEventListener('abort', () => r(), { once: true }),
      );
    }
  };
  try {
    const t = await root(f);
    await until(() =>
      f.manager.tasks
        .tree(t)
        .some((c) => c.parentId && c.acceptance?.sourceOutcome === 'timed-out'),
    );
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_ready')));
    const c = f.manager.tasks.tree(t)[1]!;
    assert.equal(c.state, 'blocked');
    assert.equal(c.acceptance?.sourceOutcome, 'timed-out');
  } finally {
    await f.cleanup();
  }
});

test('directory artifacts detect changed code even when directory metadata does not change', async () => {
  const f = fixture();
  const { mkdirSync } = await import('node:fs');
  const directory = join(f.dir, 'code');
  mkdirSync(directory);
  const file = join(directory, 'module.py');
  writeFileSync(file, 'value=1\n');
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.config.maxConcurrentRuns = 0;
    f.manager.tasks.report(c.sessionId!, result('directory', [directory]));
    assert.equal(f.store.taskRecord(c.id)?.acceptance?.artifacts[0]?.code, true);
    const report = f.store.reports.task(c.id, 1)!;
    report.state = 'ready';
    f.store.reports.save(report);
    writeFileSync(file, 'value=2\n');
    assert.throws(
      () => f.manager.tasks.review(t.sessionId!, c.id, 1, true, 'metadata unchanged'),
      /快照/,
    );
    assert.notEqual(f.store.taskRecord(c.id)?.state, 'completed');
  } finally {
    await f.cleanup();
  }
});

test('directory code delivery requires independent execution even when its content is unchanged', async () => {
  const f = fixture();
  const { mkdirSync } = await import('node:fs');
  const directory = join(f.dir, 'code');
  mkdirSync(directory);
  const file = join(directory, 'module.py');
  writeFileSync(file, 'assert True\n');
  let checked = false;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else if (run.text.includes('child_ready')) {
        const c = f.manager.tasks.listForSession(run.session.id)[1]!;
        run.hooks.tool?.({
          id: 'read-directory',
          name: 'read file',
          status: 'completed',
          output: readFileSync(file, 'utf8'),
        });
        assert.throws(
          () => f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'only read'),
          /执行验证/,
        );
        run.hooks.tool?.({
          id: 'test-directory',
          name: 'execute tests',
          status: 'completed',
          input: 'pytest code -q',
          output: '1 passed',
          exitCode: 0,
        });
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'independent test passed');
        checked = true;
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    } else f.manager.tasks.report(run.session.id, result('code delivered', [directory]));
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.equal(checked, true);
    assert.ok(f.manager.tasks.tree(t)[1]?.acceptance?.evidence?.executionEventIds.length);
  } finally {
    await f.cleanup();
  }
});

test('disabling automation prevents previously queued acceptance from executing', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child(), start: false });
    f.config.maxConcurrentRuns = 0;
    f.manager.tasks.report(c.sessionId!, result('ready'));
    const report = f.store.reports.task(c.id, 1)!;
    report.state = 'ready';
    f.store.reports.save(report);
    f.manager.tasks.kick();
    await until(() => f.store.taskJobs().some((j) => j.acceptance?.taskId === c.id));
    f.config.taskAcceptance = { enabled: false, maxAttempts: 2, maxReworks: 2 };
    f.config.maxConcurrentRuns = 2;
    f.manager.tasks.kick();
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_ready')));
    assert.ok(
      f.store.taskJobs().some((j) => j.acceptance?.taskId === c.id && j.state === 'pending'),
    );
  } finally {
    await f.cleanup();
  }
});

test('a delegated goal that stops after real work is automatically continued to formal delivery', async () => {
  const f = fixture();
  let childRuns = 0;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (!t.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else if (run.text.includes('child_ready')) {
        const c = f.manager.tasks.listForSession(run.session.id)[1]!;
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'verified');
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    } else if (++childRuns === 1) run.hooks.text('已完成第一步，继续验证后交付');
    else f.manager.tasks.report(run.session.id, result('done'));
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.equal(childRuns, 2);
    assert.equal(f.manager.tasks.tree(t)[1]?.acceptance?.state, 'passed');
  } finally {
    await f.cleanup();
  }
});

test('a child that makes no progress is corrected by its parent before human intervention', async () => {
  const f = fixture();
  let corrections = 0;
  f.agent.handler = async (run) => {
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (!task.parentId) {
      if (run.text.startsWith('任务：')) await f.manager.tasks.createChild(run.session.id, child());
      else if (run.text.includes('child_failed')) {
        corrections++;
        const source = f.manager.tasks.listForSession(run.session.id)[1]!,
          session = f.store.get(source.sessionId!)!;
        await f.manager.tasks.recover(run.session.id, source.id, {
          failureId: source.failure!.id,
          key: 'finish-delivery',
          expectedStageId: session.currentStageId!,
          expectedRevision: session.settingsRevision ?? 0,
          action: 'reconcile',
          text: '已核对现有状态，目标已完成；只需补齐正式交付报告，不重复实施。',
        });
      } else if (run.text.includes('child_ready')) {
        const source = f.manager.tasks.listForSession(run.session.id)[1]!;
        f.manager.tasks.review(run.session.id, source.id, source.revision, true, 'verified');
        f.manager.tasks.report(run.session.id, result('complete'));
      }
    } else if (run.text.startsWith('任务恢复'))
      f.manager.tasks.report(run.session.id, result('ready'));
    else run.hooks.text('I will continue later');
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    assert.equal(corrections, 1);
    assert.equal(f.manager.tasks.tree(t)[1]?.acceptance?.state, 'passed');
  } finally {
    await f.cleanup();
  }
});

test('queued acceptance waits for a late asynchronous parent question before dispatch', async () => {
  const f = fixture();
  f.config.interactionTimeoutMs = 60000;
  Object.assign(f.agent, { steer: async () => true });
  Object.assign(f.channel, { sendInteraction: async () => ({ close: async () => {} }) });
  f.agent.handler = async (run) => {
    run.hooks.nativeId('async-parent-native');
    if (run.text.startsWith('任务：')) {
      const c = await f.manager.tasks.createChild(run.session.id, { ...child(), start: false });
      f.manager.tasks.report(c.sessionId!, result('ready'));
      const report = f.store.reports.task(c.id, 1)!;
      report.state = 'ready';
      f.store.reports.save(report);
      f.manager.tasks.acceptance.sync();
      assert.ok(
        f.store
          .taskJobs()
          .some((job) => job.acceptance?.taskId === c.id && job.state === 'pending'),
      );
      run.hooks.askAsync!({
        kind: 'question',
        title: '确认目标',
        detail: '',
        questions: [{ id: 'choice', question: '选择目标', options: ['A', 'B'] }],
      });
    } else if (run.text.includes('child_ready')) {
      const c = f.manager.tasks.listForSession(run.session.id)[1]!;
      f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'verified');
    }
  };
  try {
    const t = await root(f);
    await until(
      () =>
        f.store.get(t.sessionId!)?.status === 'idle' &&
        f.manager.interactions().some((i) => i.sessionId === t.sessionId),
    );
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((run) => run.text.includes('child_ready')));
    const request = f.manager.interactions().find((i) => i.sessionId === t.sessionId)!;
    assert.ok(f.store.taskJobs().some((job) => job.acceptance && job.state === 'pending'));
    f.manager.answer(t.sessionId!, request.id, { answers: { choice: ['A'] } });
    await until(() => f.manager.tasks.tree(t)[1]?.state === 'completed');
    assert.equal(f.manager.tasks.tree(t)[1]?.acceptance?.state, 'passed');
  } finally {
    await f.cleanup();
  }
});

test('native full-command names support nested uv, Go, and unittest validation', async () => {
  for (const command of [
    'uv run python -m pytest tests -q',
    'go test ./...',
    'python -m unittest discover',
  ]) {
    const f = fixture();
    const path = join(f.dir, 'module.py');
    writeFileSync(path, 'assert True\n');
    f.agent.handler = async (run) => {
      const t = f.manager.tasks.forSession(run.session.id)!;
      if (!t.parentId) {
        if (run.text.startsWith('任务：'))
          await f.manager.tasks.createChild(run.session.id, child());
        else if (run.text.includes('child_ready')) {
          const c = f.manager.tasks.listForSession(run.session.id)[1]!;
          run.hooks.tool?.({
            id: 'native-validation',
            name: command,
            status: 'completed',
            input: command,
            output: JSON.stringify({ output: 'Command exited with code 0.', exit_code: 0 }),
          });
          f.manager.tasks.review(
            run.session.id,
            c.id,
            c.revision,
            true,
            'independent native validation passed',
          );
          f.manager.tasks.report(run.session.id, result('complete'));
        }
      } else f.manager.tasks.report(run.session.id, result('ready', [path]));
    };
    try {
      const t = await root(f);
      await until(() => f.store.taskRecord(t.id)?.state === 'completed');
      assert.ok(
        f.manager.tasks.tree(t)[1]?.acceptance?.evidence?.executionEventIds.length,
        command,
      );
    } finally {
      await f.cleanup();
    }
  }
});

test('a fresh parent check after an explicit retry recognizes native pytest evidence without widening approval', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'secret');
  f.config.taskAcceptance = { enabled: true, maxAttempts: 1 };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const path = join(f.dir, 'module.py');
  const command = "/usr/bin/zsh -lc 'pytest tests -q > /tmp/test-results.log 2>&1'";
  const native = (cmd: string, exitCode?: number) =>
    codexTool(
      {
        id: randomUUID(),
        type: 'commandExecution',
        cwd: f.dir,
        command: cmd,
        exitCode,
        aggregatedOutput: 'Command exited with code 0',
      },
      true,
    )!;
  let attempts = 0,
    childRuns = 0;
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (t.parentId) {
      childRuns++;
      writeFileSync(path, 'pass\n');
      f.manager.tasks.report(run.session.id, result('done', [path]));
    } else if (run.text.startsWith('任务：'))
      await f.manager.tasks.createChild(run.session.id, child());
    else if (run.text.includes('child_ready')) {
      const c = f.manager.tasks.listForSession(run.session.id)[1]!;
      attempts++;
      const accept = () =>
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, 'checked');
      if (attempts === 1) {
        run.hooks.tool?.(native('pytest tests -q', 0));
        return;
      }
      run.hooks.tool?.({ id: 'read', name: 'read', status: 'completed', input: path });
      assert.throws(accept, /执行验证/);
      for (const tool of [
        native(command, 1),
        native(command),
        native('pytest -q | cat', 0),
        native('pytest -q > out || true', 0),
        native('pytest -q > out; true', 0),
        native("echo 'pytest -q' > out", 0),
        native('pytest --collect-only > out', 0),
        native('pytest > $(echo output)', 0),
      ]) {
        run.hooks.tool?.(tool);
        assert.throws(accept, /执行验证/);
      }
      assert.equal(
        assessApproval(run.session, {
          agent: 'codex',
          nativeRequestId: 'test',
          kind: 'command',
          command,
          cwd: f.dir,
        }).automatic,
        false,
      );
      const checked = native(command, 0);
      assert.match(checked.input!, /工作目录/);
      run.hooks.tool?.(checked);
      accept();
      f.manager.tasks.report(run.session.id, result('main complete'));
    }
  };
  try {
    const main = await root(f);
    const current = () => f.manager.tasks.tree(main)[1];
    await until(() => current()?.acceptance?.retryable === false, 5000);
    const c = current()!;
    assert.equal(c.acceptance?.state, 'blocked');
    assert.equal(c.acceptance?.evidence?.executionEventIds.length, 1);
    const item = { id: c.id, revision: c.revision, jobId: c.acceptance!.jobId! };
    const submit = (items: (typeof item)[], token = 'secret', parent = main.id) =>
      fetch(
        'http://127.0.0.1:' +
          (server.address() as { port: number }).port +
          '/api/tasks/' +
          parent +
          '/retry-acceptance',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ items }),
        },
      );
    assert.equal((await submit([item], 'invalid')).status, 401);
    assert.equal((await submit([item], 'secret', c.id)).status, 400);
    assert.equal((await submit([{ ...item, revision: 2 }])).status, 400);
    assert.equal((await submit([{ ...item, jobId: randomUUID() }])).status, 400);
    assert.equal((await submit([item, item])).status, 400);
    assert.equal(current()?.acceptance?.retryable, false);
    const response = await submit([item]);
    assert.ok(response.ok, await response.text());
    assert.equal((await submit([item])).status, 400);
    await until(() => f.store.taskRecord(main.id)?.state === 'completed', 5000);
    assert.equal(attempts, 2);
    assert.equal(childRuns, 1);
    assert.equal(current()?.acceptance?.state, 'passed');
    assert.equal(current()?.acceptance?.evidence?.executionEventIds.length, 1);
    assert.equal(f.store.taskRecord(main.id)?.userAcceptance, undefined);
    const secret = sanitizeToolActivity(native('pytest --token=privatevalue', 0));
    assert.doesNotMatch(JSON.stringify(secret), /privatevalue/);
    assert.ok(!('executionCommand' in toolSummary(secret)));
  } finally {
    server.close();
    await f.cleanup();
  }
});

test('acceptance reuses unchanged hashes, skips queued snapshots and flags a same-size replacement', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.agent.handler = async () => {};
  const parent = await root(f);
  await until(() => f.store.taskRecord(parent.id)?.state === 'waiting');
  const c = await f.manager.tasks.createChild(parent.sessionId!, { ...child(), start: false });
  f.config.maxConcurrentRuns = 0;
  const path = join(f.dir, 'cached.txt');
  writeFileSync(path, 'first');
  f.manager.tasks.report(c.sessionId!, result('ready', [path]));
  const report = f.store.reports.task(c.id, 1)!;
  report.state = 'ready';
  f.store.reports.save(report);
  const acceptance = f.manager.tasks.acceptance;
  const cached = acceptance['fileHashes'].get(path);
  assert.ok(cached);
  const scan = t.mock.method(f.store, 'taskRecords');
  const jobs = t.mock.method(f.store, 'taskJobs');
  const snapshots = t.mock.method(acceptance, 'snapshot');
  acceptance.sync();
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(jobs.mock.callCount(), 0);
  assert.equal(snapshots.mock.callCount(), 1);
  assert.equal(acceptance['fileHashes'].get(path), cached);
  const job = f.store.taskJobById(f.store.taskRecord(c.id)!.acceptance!.jobId!)!;
  assert.equal(job.acceptance?.stale, false);
  acceptance.sync();
  assert.equal(snapshots.mock.callCount(), 1);
  const { renameSync, symlinkSync, unlinkSync } = await import('node:fs');
  writeFileSync(path + '.new', 'other');
  renameSync(path + '.new', path);
  acceptance.validate(job, f.store.taskRecord(parent.id)!, f.store.get(parent.sessionId!)!);
  assert.equal(f.store.taskJobById(job.id)?.acceptance?.stale, true);
  unlinkSync(path);
  symlinkSync(process.execPath, path);
  assert.equal(acceptance['snapshot'](f.store.taskRecord(c.id)!)[0]?.hash, undefined);
});
