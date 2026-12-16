// Older servers may send a combined "auto" action. Never interpret an
// unfamiliar option as either a one-time approval or a denial.
export function supportedApprovalOptions(request) {
  return (
    request.approvalOptions ?? [
      { id: 'allow', label: '允许本次' },
      { id: 'deny', label: '拒绝' },
    ]
  ).filter(({ id }) => {
    if (['allow', 'deny', 'cancel'].includes(id)) return true;
    return (
      ['class', 'session'].includes(id) &&
      !!request.approvalOffer?.id &&
      ['low', 'medium'].includes(request.approvalRisk?.level)
    );
  });
}
export function futureTurnPresets(data, boundary) {
  const caps = data.executionCapabilities;
  if (!['workspace', 'read-only'].includes(boundary) || !caps?.boundaries.includes(boundary))
    return [];
  return ['risk', 'ask', 'quiet'].filter(
    (id) =>
      caps.presets.includes(id) &&
      !caps.unsupported?.some((p) => p.boundary === boundary && p.preset === id),
  );
}
export function savedNotice(saved, request) {
  if (request.revoke)
    return {
      text: saved.releasePending
        ? '已撤销本轮授权，原生许可将在本轮结束后清理。审批策略不变。'
        : '本会话临时授权已清除。',
      tone: 'success',
    };
  if (saved.pendingExecutionPolicy)
    return {
      text: `审批策略已保存：${saved.pendingExecutionLabel || '所选执行策略'}。已排队，下一轮生效；当前轮保持不变。`,
      requestId: saved.pendingExecutionRequestId,
      tone: 'info',
    };
  const label =
    saved.executionLabel ||
    saved.frameworkModes?.find((mode) => mode.id === saved.frameworkMode)?.label ||
    '所选审批设置';
  return { text: `审批策略已保存：${label}。后续执行使用此配置。`, tone: 'success' };
}

export function updateApprovalPolicyNotice(notice, session) {
  const result = session?.executionPolicyQueueResult;
  if (!notice?.requestId || result?.id !== notice.requestId) return notice;
  return {
    ...notice,
    text: result.message || (result.state === 'applied' ? '排队的审批策略已应用。' : notice.text),
    tone: result.state === 'failed' ? 'error' : result.state === 'applied' ? 'success' : 'info',
  };
}

export function createApprovalPolicySaver({ api, refresh, view }) {
  return async (request) => {
    const { target, data, context } = request;
    if (!target || !data) return false;
    const current = () => view.isCurrent(target, context);
    view.setBusy(true);
    let saved;
    try {
      let body;
      if (!request.revoke && request.preset !== 'legacy')
        body = {
          executionPolicy: { version: 1, preset: request.preset, boundary: request.boundary },
          revision: data.revision,
        };
      else {
        const mode =
          request.frameworkMode === 'native'
            ? request.nativeSource === 'inherit'
              ? 'native'
              : request.nativeMode
            : data.manualNativeMode;
        if (!request.revoke && !mode)
          throw Error('请先读取并选择当前 Agent 支持的原生策略，或使用沿用原生配置。');
        body = {
          mode: request.revoke ? data.mode : mode,
          frameworkMode: request.revoke ? undefined : request.frameworkMode,
          revision: data.revision,
          revoke: request.revoke,
        };
      }
      saved = await api(`/sessions/${target}/approval-policy`, body);
    } catch (error) {
      if (current()) view.showError(error.message || String(error));
      return false;
    } finally {
      if (current()) view.setBusy(false);
    }
    view.showFeedback(target, savedNotice(saved, request));
    if (current()) {
      view.showError('');
      view.close();
    }
    // A failed refresh cannot turn an acknowledged save into a failed write.
    await refresh().catch(() => {});
    return true;
  };
}
