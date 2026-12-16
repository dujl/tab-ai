import { test } from 'node:test';
import assert from 'node:assert/strict';

const module = () =>
  import(new URL('../src/web/public/approval-policy-save.js', import.meta.url).href);
const request = {
  target: 'video',
  context: 1,
  data: { revision: 'revision' },
  preset: 'native-auto',
  boundary: 'inherit',
  revoke: false,
};
function screen() {
  const state = {
    open: true,
    busy: false,
    context: 1,
    error: '',
    notices: new Map<string, any>(),
    refreshes: 0,
  };
  return {
    state,
    view: {
      isCurrent: (_target: string, context: number) => context === state.context,
      setBusy: (busy: boolean) => {
        state.busy = busy;
      },
      close: () => {
        state.open = false;
      },
      showError: (text: string) => {
        state.error = text;
      },
      showFeedback: (target: string, notice: unknown) => {
        state.notices.set(target, notice);
      },
    },
    refresh: async () => {
      state.refreshes++;
    },
  };
}

test('a queued approval save closes the dialog and confirms saved work without claiming it is applied', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  const save = createApprovalPolicySaver({
    ...ui,
    api: async (_path: string, body: unknown) => {
      assert.deepEqual(body, {
        executionPolicy: { version: 1, preset: 'native-auto', boundary: 'inherit' },
        revision: 'revision',
      });
      return {
        pendingExecutionPolicy: { preset: 'native-auto', boundary: 'inherit' },
        pendingExecutionRequestId: 'queued-1',
        pendingExecutionLabel: '原生自动审查 · 沿用原生执行范围',
      };
    },
  });
  assert.equal(await save(request), true);
  assert.equal(ui.state.open, false);
  assert.equal(ui.state.busy, false);
  assert.equal(ui.state.refreshes, 1);
  const notice = ui.state.notices.get('video');
  assert.match(notice.text, /已保存/);
  assert.match(notice.text, /已排队/);
  assert.match(notice.text, /下一轮/);
  assert.equal(notice.requestId, 'queued-1');
});

test('a successful idle save returns to the task even if the following refresh fails', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  const save = createApprovalPolicySaver({
    ...ui,
    api: async () => ({ executionLabel: '免审批执行 · 沿用原生执行范围' }),
    refresh: async () => {
      throw Error('network unavailable');
    },
  });
  assert.equal(await save({ ...request, preset: 'quiet' }), true);
  assert.equal(ui.state.open, false);
  assert.equal(ui.state.error, '');
  assert.match(ui.state.notices.get('video').text, /已保存.*免审批执行/);
});

test('a rejected approval save keeps the dialog open and restores its controls', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  const save = createApprovalPolicySaver({
    ...ui,
    api: async () => {
      throw Error('状态已变化');
    },
  });
  assert.equal(await save(request), false);
  assert.equal(ui.state.open, true);
  assert.equal(ui.state.busy, false);
  assert.equal(ui.state.error, '状态已变化');
  assert.equal(ui.state.notices.size, 0);
  assert.equal(ui.state.refreshes, 0);
});

test('legacy native settings save through the same close and confirmation flow', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  const save = createApprovalPolicySaver({
    ...ui,
    api: async (_path: string, body: unknown) => {
      assert.deepEqual(body, {
        mode: 'native',
        frameworkMode: 'native',
        revision: 'revision',
        revoke: false,
      });
      return { frameworkMode: 'native', frameworkModes: [{ id: 'native', label: '原生策略' }] };
    },
  });
  assert.equal(
    await save({ ...request, preset: 'legacy', frameworkMode: 'native', nativeSource: 'inherit' }),
    true,
  );
  assert.equal(ui.state.open, false);
  assert.match(ui.state.notices.get('video').text, /已保存.*原生策略/);
});

test('clearing temporary grants preserves the selected policy and confirms completion', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  const save = createApprovalPolicySaver({
    ...ui,
    api: async (_path: string, body: unknown) => {
      assert.deepEqual(body, {
        mode: 'default',
        frameworkMode: undefined,
        revision: 'revision',
        revoke: true,
      });
      return { mode: 'default' };
    },
  });
  assert.equal(
    await save({ ...request, revoke: true, data: { revision: 'revision', mode: 'default' } }),
    true,
  );
  assert.equal(ui.state.open, false);
  assert.match(ui.state.notices.get('video').text, /临时授权已清除/);
});

test('a delayed save cannot close or overwrite a newly opened approval dialog', async () => {
  const { createApprovalPolicySaver } = await module();
  const ui = screen();
  let release!: (value: unknown) => void;
  const save = createApprovalPolicySaver({
    ...ui,
    api: async () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  const pending = save(request);
  ui.state.context = 2;
  ui.state.busy = false;
  ui.state.error = 'new dialog';
  release({ executionLabel: '原生自动审查' });
  assert.equal(await pending, true);
  assert.equal(ui.state.open, true);
  assert.equal(ui.state.error, 'new dialog');
  assert.equal(ui.state.busy, false);
  assert.match(ui.state.notices.get('video').text, /已保存/);
});

test('queued feedback follows only its own applied or failed request', async () => {
  const { updateApprovalPolicyNotice } = await module();
  const notice = { text: '已保存，已排队', requestId: 'queued-1' };
  assert.deepEqual(
    updateApprovalPolicyNotice(notice, {
      executionPolicyQueueResult: { id: 'other', state: 'failed', message: '其他设置失败' },
    }),
    notice,
  );
  const applied = updateApprovalPolicyNotice(notice, {
    executionPolicyQueueResult: {
      id: 'queued-1',
      state: 'applied',
      message: '执行策略已应用，下一轮使用。',
    },
  });
  assert.equal(applied.text, '执行策略已应用，下一轮使用。');
  assert.equal(applied.tone, 'success');
  const failed = updateApprovalPolicyNotice(notice, {
    executionPolicyQueueResult: {
      id: 'queued-1',
      state: 'failed',
      message: '原策略未改变，请重新设置。',
    },
  });
  assert.equal(failed.text, '原策略未改变，请重新设置。');
  assert.equal(failed.tone, 'error');
});

test('a legacy auto option or an unbound grant never becomes a denial or approval', async () => {
  const { supportedApprovalOptions, futureTurnPresets } = await module();
  const approvalOptions = ['allow', 'auto', 'class', 'session', 'future', 'deny', 'cancel'].map(
    (id) => ({ id }),
  );
  const scope = { approvalOffer: { id: 'scope' }, approvalRisk: { level: 'low' } };
  for (const request of [
    {},
    { ...scope, approvalRisk: { level: 'high' } },
    { ...scope, approvalRisk: { level: 'unknown' } },
  ]) {
    assert.deepEqual(
      supportedApprovalOptions({ approvalOptions, ...request }).map((o: any) => o.id),
      ['allow', 'deny', 'cancel'],
    );
  }
  assert.deepEqual(
    supportedApprovalOptions({ approvalOptions, ...scope }).map((o: any) => o.id),
    ['allow', 'class', 'session', 'deny', 'cancel'],
  );
  const data = {
    executionCapabilities: {
      presets: ['risk', 'ask', 'quiet', 'native-auto'],
      boundaries: ['workspace', 'read-only', 'unrestricted'],
      unsupported: [{ preset: 'quiet', boundary: 'read-only' }],
    },
  };
  assert.deepEqual(futureTurnPresets(data, 'workspace'), ['risk', 'ask', 'quiet']);
  assert.deepEqual(futureTurnPresets(data, 'read-only'), ['risk', 'ask']);
  assert.deepEqual(futureTurnPresets(data, 'unrestricted'), []);
  assert.deepEqual(futureTurnPresets({}, 'workspace'), []);
});
