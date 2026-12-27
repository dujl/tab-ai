import { presetLabels, boundaryLabels } from './approval-labels.js';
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
    if (id === 'directory') {
      const risk = request.approvalRisk;
      return (
        !!request.approvalOffer?.id &&
        risk?.version === '3' &&
        risk.level === 'high' &&
        risk.rule === 'path-boundary' &&
        risk.automatic === false &&
        !!risk.scope?.directory &&
        ['directory-read', 'directory-edit'].includes(risk.category)
      );
    }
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
  return ['native-auto', 'risk', 'ask', 'quiet'].filter((id) =>
    allowedBoundaries(caps, id).includes(boundary),
  );
}
export function savedNotice(saved, request) {
  if (request.revoke)
    return {
      text: saved.releasePending
        ? '已撤销框架授权，原生许可将在本轮结束后清理。审批策略不变。'
        : '本会话临时授权已清除。',
      tone: 'success',
    };
  if (saved.pendingExecutionPolicy)
    return {
      text: `任务权限已保存 · ${permissionLabel(saved.pendingExecutionPolicy, saved.pendingExecutionLabel || '所选权限')}。已排队，下一轮生效，当前轮保持不变。`,
      requestId: saved.pendingExecutionRequestId,
      tone: 'info',
    };
  const label =
    (saved.executionPolicy && permissionLabel(saved.executionPolicy)) ||
    saved.executionLabel ||
    saved.frameworkModes?.find((mode) => mode.id === saved.frameworkMode)?.label ||
    '所选审批设置';
  return { text: `任务权限已保存 · ${label}。后续执行使用此配置。`, tone: 'success' };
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
          throw Error('请先读取并选择当前 Agent 支持的原生策略，或使用 Agent 默认设置。');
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

// Keep the wire values shared with IM clients, but describe their effect in the workbench.
export const permissionModes = {
  risk: [
    presetLabels.risk,
    'tab-ai 核验普通文件操作与只读命令。项目测试与检查需核验禁网沙箱或取得授权。',
  ],
  ask: [presetLabels.ask, 'Agent 发出权限申请时由你确认。无需申请的操作仍可直接执行。'],
  'native-auto': [
    presetLabels['native-auto'],
    '减少审批打断。Agent 可直接批准或拒绝申请，拒绝后可能不会再询问你。',
  ],
  quiet: [presetLabels.quiet, '允许范围内的脚本和删除也可能直接执行。超出范围可能失败。'],
  inherit: [presetLabels.inherit, '审批和执行范围都由 Agent 的配置决定。'],
  legacy: ['使用原有审批设置', '在下方调整旧版配置或指定原生审批选项。'],
};
export const permissionBoundaries = {
  inherit: [boundaryLabels.inherit, '实际可写范围由 Agent 配置决定，启动后核对。'],
  workspace: [boundaryLabels.workspace, '工作目录外的修改可能需要额外批准。网络权限单独核验。'],
  'read-only': [
    boundaryLabels['read-only'],
    '不能直接修改文件。需要写入的操作可能申请权限或失败。',
  ],
  sandbox: [boundaryLabels.sandbox, '终端操作受 Agent 沙箱限制，具体范围由 Agent 决定。'],
  unrestricted: [
    boundaryLabels.unrestricted,
    'Agent 不再提供沙箱隔离，部分操作可能不经审批直接执行。',
  ],
};
export function allowedBoundaries(caps, preset) {
  if (!caps?.presets.includes(preset)) return [];
  return caps.boundaries.filter(
    (id) =>
      permissionBoundaries[id] &&
      (preset !== 'inherit' || id === 'inherit') &&
      !caps.unsupported?.some((p) => p.preset === preset && p.boundary === id),
  );
}
export function recommendNativeReview(caps, boundary) {
  return boundary !== 'unrestricted' && allowedBoundaries(caps, 'native-auto').includes(boundary);
}
export function permissionLabel(policy, fallback = '沿用已有设置') {
  if (!policy || !permissionModes[policy.preset] || !permissionBoundaries[policy.boundary])
    return fallback;
  if (policy.preset === 'inherit') return permissionModes.inherit[0];
  return permissionModes[policy.preset][0] + ' · ' + permissionBoundaries[policy.boundary][0];
}
export function permissionPreview(preset, boundary, paused = false, legacyMode = '') {
  if (preset === 'legacy') {
    const warning = ['never', 'bypassPermissions', 'dontAsk', 'auto-allow'].includes(legacyMode);
    return {
      warning,
      text: warning
        ? '原生策略可能不再询问你，或直接拒绝申请。'
        : '按原有审批设置处理。保存时不会额外指定执行范围。',
    };
  }
  if (!permissionBoundaries[boundary] || !permissionModes[preset])
    return { warning: false, text: '请选择当前 Agent 支持的审批方式和可写范围。' };
  const warning = preset === 'quiet' || boundary === 'unrestricted';
  const approval =
    paused && preset === 'risk'
      ? '自动批准已暂停，需在临时授权区恢复后才会自动处理。'
      : {
          risk: '目录外的修改如无本轮授权，收到申请时仍会询问你。',
          ask: '收到申请后由你确认。',
          'native-auto': '由 Agent 审查额外权限申请，不会自动扩大沙箱范围。启动后核验。',
          quiet: '不再请求常规审批，脚本和删除也可能直接执行。',
          inherit: '按 Agent 的配置决定是否询问。',
        }[preset];
  const range =
    boundary === 'workspace' && preset === 'quiet' ? '工作区之外的写入可能直接失败。' : '';
  return { warning, text: range + approval };
}
export function permissionReceipt(live) {
  if (!live) return '尚无本配置的原生回执，等待下一轮启动后核验。';
  if (live.verification === 'launch-configured') return '仅确认启动参数，Agent 未报告完整权限。';
  const sandbox = {
    workspaceWrite: boundaryLabels.workspace,
    readOnly: boundaryLabels['read-only'],
    dangerFullAccess: boundaryLabels.unrestricted,
  }[live.sandbox];
  const policyLabels = {
    never: presetLabels.quiet,
    bypassPermissions: presetLabels.quiet,
    dontAsk: '未授权则拒绝',
    auto: presetLabels['native-auto'],
    default: 'Agent 默认审批',
    acceptEdits: '自动批准编辑',
    untrusted: '不可信命令需确认',
    'on-request': '需要权限时提交申请',
  };
  const who = ['auto_review', 'guardian_subagent'].includes(live.reviewer)
    ? presetLabels['native-auto']
    : policyLabels[live.policy] || (live.policy ? '其他审批方式' : '审批方式未上报');
  return [
    who,
    sandbox || '可写范围未确认',
    live.networkAccess === undefined ? '网络未上报' : live.networkAccess ? '允许联网' : '网络受限',
  ].join(' · ');
}
export function approvalReason(rule) {
  return (
    {
      'sandbox-bypass': '绕过沙箱启动子 Agent',
      'remote-code-exec': '下载并直接执行脚本',
      'data-exfiltration': '疑似外发本地数据',
      'workspace-read-command': '工作区只读命令',
      'path-boundary': '目录外或受保护路径',
      'workspace-boundary': '执行目录超出工作区',
      'command-unresolved': '无法核验的命令',
      'external-or-destructive': '高影响操作',
      'additional-permissions': '额外权限',
      'workspace-edit': '修改工作区文件',
      'workspace-read': '读取工作区文件',
      'network-boundary': '网络权限',
      'protected-data': '受保护数据',
      'human-required': '原生指定人工处理',
      'missing-evidence': '操作信息不足',
      'missing-cwd': '无法核验执行目录',
      'unresolved-path': '无法核验路径',
      'mixed-context': '需核对执行环境',
      'literal-file-read': '固定命令读取文件',
      'literal-pwd': '查询工作目录',
      'executable-edit': '修改可执行文件',
      'trusted-project-test': '项目测试',
      'process-inspection': '查看进程',
      'isolated-test': '隔离测试',
      'loopback-inspection': '本地服务查询',
      'bounded-command-batch': '组合命令',
    }[rule] || '其他申请'
  );
}
