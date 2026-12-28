import { riskLabels } from './approval-labels.js';
import { approvalReason, supportedApprovalOptions } from './approval-policy-save.js';

export function appendElicitationLink(card, request, node) {
  if (request.elicitation?.url) {
    try {
      const url = new URL(request.elicitation.url);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
        const link = node('a', 'button-link', '打开授权页面 ↗');
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.append(link);
      }
    } catch {}
  }
}

// The server supplies the redacted preview. Keep native parameters in details only.
export function renderApprovalCardBody(
  card,
  request,
  {
    node,
    confirmApprovalScope,
    showApprovalReader,
    openApprovalPolicy,
    chooseFutureTurns,
    decide,
    origin,
    compact = false,
  },
) {
  card.classList.add('approval-card');
  const risk = request.approvalRisk;
  const level = risk?.level || 'unknown';
  const banner = node('div', 'approval-risk-banner risk-' + level);
  banner.append(
    node('strong', '', riskLabels[level]),
    node('span', '', risk?.reason || '请核对操作和参数。'),
  );
  card.append(banner);
  const summary = request.approvalSummary;
  const heading = node('div', 'approval-heading');
  heading.append(node('h3', 'approval-operation', summary?.operation || request.title));
  if (!compact) {
    const expand = node('button', 'approval-expand', '展开审批');
    expand.type = 'button';
    expand.onclick = () => showApprovalReader(card, request, expand);
    heading.append(expand);
  }
  card.append(heading);
  if (summary?.preview?.text)
    card.append(node('pre', 'approval-command-preview', summary.preview.text));
  if (!compact)
    card.append(
      node(
        'p',
        'approval-origin',
        `来自：${origin?.title || request.sessionId} · ${request.sessionId.slice(0, 8)}`,
      ),
    );

  appendElicitationLink(card, request, node);
  if (summary) {
    const facts = node('dl', 'approval-facts');
    const seen = new Set();
    for (const fact of summary.facts ?? []) {
      const key = JSON.stringify([fact.label, fact.value]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        summary.preview?.text &&
        ['命令预览', '变更行数', '文件概览'].includes(fact.label) &&
        fact.value === summary.preview.text
      )
        continue;
      facts.append(node('dt', '', fact.label), node('dd', '', fact.value));
    }
    if (facts.childElementCount) card.append(facts);
    if (summary.caution) card.append(node('p', 'approval-caution', summary.caution));
  }
  const options = supportedApprovalOptions(request);
  const rule = risk?.rule;
  const count = request.approvalRuleCount;
  const directory = ['path-boundary', 'workspace-boundary'].includes(rule);
  if (!compact && (directory || count > 1)) {
    const hint = node('div', 'approval-repeat');
    hint.append(
      node(
        'strong',
        '',
        (risk?.scope?.directory ? '文件在工作目录外' : approvalReason(rule)) +
          (count ? ' · 同类申请第 ' + count + ' 次' : ''),
      ),
    );
    if (options.some((o) => o.id === 'directory')) {
      hint.append(
        node('p', '', '工作目录为 ' + (origin?.workspace || '未上报') + '。本次目标在以下目录。'),
        node('code', 'directory-scope', risk.scope.directory),
        node(
          'p',
          '',
          risk.category === 'directory-edit'
            ? '如需连续编辑，可只授权本轮在此目录新建或修改直属普通文件。'
            : '如需连续读取，可只授权本轮读取此目录的直属普通文件。',
        ),
      );
    } else if (directory && origin)
      hint.append(
        node(
          'p',
          '',
          '当前工作目录为 ' +
            origin.workspace +
            '。若目标属于其他项目，可在本轮结束后切换目录。受保护路径仍需单独确认。',
        ),
      );
    else if (options.some((o) => o.id === 'class'))
      hint.append(
        node('p', '', '可选择「本轮允许此类」。符合授权范围的待审批和后续请求将自动通过。'),
      );
    const settings = node('button', '', count > 1 ? '太频繁？调整任务权限' : '查看任务权限');
    settings.type = 'button';
    settings.onclick = () => openApprovalPolicy(request.sessionId);
    hint.append(settings);
    card.append(hint);
  }
  const actions = node('div', 'answers');
  for (const option of options) {
    const style =
      option.id === 'allow' ? 'primary' : option.id === 'deny' && level === 'high' ? 'danger' : '';
    const b = node('button', style, option.label);
    b.type = 'button';
    b.dataset.approvalOption = option.id;
    b.title = option.description || '';
    const submit = ({ id }) =>
      decide(
        ['class', 'directory'].includes(id)
          ? { allow: true, scope: id, offerId: request.approvalOffer?.id }
          : id === 'session'
            ? { allow: true, scope: 'session' }
            : id === 'cancel'
              ? { allow: false, cancel: true }
              : { allow: id === 'allow' },
      );
    b.onclick = ['class', 'directory', 'session'].includes(option.id)
      ? () => confirmApprovalScope(card, request, option, submit)
      : () => submit(option);
    actions.append(b);
  }
  card.append(actions);
  if (!compact && request.futureTurnChoice) {
    const choose = node('button', 'future-turn-policy', '设置本会话后续轮次审批');
    choose.type = 'button';
    choose.onclick = () => chooseFutureTurns(card, request, origin);
    card.append(choose);
  }
  const detail = node('details', 'approval-detail');
  detail.open =
    !compact &&
    !summary?.preview?.text &&
    ['high', 'unknown'].includes(request.approvalRisk?.level);
  detail.append(
    node(
      'summary',
      '',
      !compact && summary?.preview?.truncated ? '展开完整命令与参数' : '查看完整参数',
    ),
    node('pre', '', request.detail),
  );
  const policy = request.approvalContext?.label
    ? ' · 策略：' + request.approvalContext.label.replace(/\s+/g, ' ')
    : '';
  const footer = node('p', 'approval-footer', '仅按所选范围生效 · 超时自动拒绝' + policy);
  footer.title = footer.textContent;
  card.append(detail, footer);

  return card;
}
