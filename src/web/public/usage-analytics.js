const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const formatFullTokens = (n) => number.format(n ?? 0);
export function formatTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return formatFullTokens(n);
}
export const formatPercent = (ratio) => (100 * ratio).toFixed(1) + '%';
export function formatDelta(current, previous) {
  if (!previous || previous === current) return { text: '—', tone: 'flat' };
  return {
    text: (current > previous ? '+' : '') + formatPercent((current - previous) / previous),
    tone: current > previous ? 'up' : 'down',
  };
}
export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
}

const filterNames = ['range', 'agent', 'model', 'workspace', 'status'];
export function buildAnalyticsQueryString(filters) {
  const query = new URLSearchParams();
  for (const name of filterNames) {
    const value = filters[name];
    if (value && (name === 'range' || value !== 'all')) query.set(name, value);
  }
  return query.toString();
}
export function sortSessionRows(sessions, sortKey, dir) {
  const sign = dir === 'asc' ? 1 : -1;
  return [...sessions].sort(
    (a, b) => sign * (a[sortKey] - b[sortKey]) || a.sessionId.localeCompare(b.sessionId, 'en'),
  );
}

const left = 60,
  baseline = 208,
  plotHeight = 190;
export function buildTrendChartModel(timeSeries, metric = 'totalTokens', agents = []) {
  // Older reports only break down totalTokens. Never infer other metrics from token shares.
  const aggregate = metric !== 'totalTokens' && timeSeries.some((b) => !b.agentMetrics);
  const agentOrder = aggregate
    ? ['合计']
    : [
        ...new Set([
          ...agents.map((a) => a.agent ?? a),
          ...timeSeries.flatMap((b) => Object.keys(b.byAgent ?? {})),
        ]),
      ];
  const width = Math.max(540, left + 16 + timeSeries.length * 14);
  const step = (width - left - 16) / Math.max(1, timeSeries.length);
  const barWidth = Math.min(52, step * 0.74);
  let maxValue = 0;
  const bars = timeSeries.map((bucket, i) => {
    const parts = aggregate ? { 合计: bucket[metric] } : bucket.byAgent;
    const segments = agentOrder
      .map((agent) => ({
        agent,
        value:
          aggregate || metric === 'totalTokens'
            ? (parts?.[agent] ?? 0)
            : (bucket.agentMetrics[agent]?.[metric] ?? 0),
      }))
      .filter((s) => s.value > 0);
    const value = segments.reduce((sum, s) => sum + s.value, 0);
    maxValue = Math.max(maxValue, value);
    return {
      label: bucket.label ?? bucket.bucket,
      compact: bucket.compact,
      value,
      x: left + (i + 0.5) * step - barWidth / 2,
      width: barWidth,
      segments,
    };
  });
  const tickStep = Math.max(1, Math.ceil(maxValue / 4));
  const count = Math.ceil(maxValue / tickStep);
  const scale = plotHeight / Math.max(1, count * tickStep);
  const yTicks = Array.from({ length: count + 1 }, (_, i) => ({
    value: i * tickStep,
    y: baseline - i * tickStep * scale,
  }));
  for (const bar of bars) {
    let y = baseline;
    for (const segment of bar.segments) {
      segment.height = segment.value * scale;
      y -= segment.height;
      segment.y = y;
    }
  }
  return { bars, maxValue, yTicks, agentOrder, width, step };
}

const $ = (id) => document.getElementById('analytics-' + id);
const selectField = (id) => /** @type {HTMLSelectElement} */ ($(id));
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}
function button(label, action, cls) {
  const node = el('button', label, cls);
  node.type = 'button';
  node.onclick = action;
  return node;
}
function tokens(value) {
  const node = el('span', formatTokens(value));
  node.title = formatFullTokens(value);
  return node;
}
function svg(tag, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text != null) node.textContent = text;
  return node;
}
const palette = new Map([
  ['codex', 'accent'],
  ['claude', 'caution'],
  ['traecli', 'success'],
  ['agy', 'danger'],
  ['opencode', 'info'],
  ['pi', 'review'],
  ['净新增输入', 'accent'],
  ['缓存读取', 'success'],
  ['缓存写入', 'info'],
  ['输出', 'caution'],
]);
const color = (agent) => 'var(--' + (palette.get(agent) ?? 'muted') + ')';
const empty = () => el('p', '当前筛选范围暂无运行记录。', 'usage-note');
function drawChart(container, legend, model, name) {
  const { bars, width, step, agentOrder, yTicks } = model;
  legend.replaceChildren();
  if (!bars.length) return container.replaceChildren(empty());
  for (const agent of agentOrder) {
    const item = el('span');
    const dot = svg('svg', { width: 10, height: 10, 'aria-hidden': true });
    dot.append(svg('circle', { cx: 5, cy: 5, r: 5, fill: color(agent) }));
    item.append(dot, el('span', agent));
    legend.append(item);
  }
  const chart = svg('svg', {
    viewBox: '0 0 ' + width + ' 240',
    role: 'img',
    'aria-label': name,
    class: 'usage-chart',
  });
  chart.style.minWidth = Math.max(320, width - 180) + 'px';
  for (const { value, y } of yTicks) {
    chart.append(
      svg('line', { x1: left, x2: width - 10, y1: y, y2: y, stroke: 'var(--line)' }),
      svg('text', { x: left - 8, y: y + 4, 'text-anchor': 'end' }, formatTokens(value)),
    );
  }
  const stride = Math.ceil(60 / step);
  const descriptions = [];
  bars.forEach(({ label, x, width, segments, value, compact }, i) => {
    const center = x + width / 2;
    const description = [
      compact ? label + ' 上下文压缩' : label,
      formatFullTokens(value),
      ...segments.map((s) => s.agent + ' ' + formatFullTokens(s.value)),
    ].join(' · ');
    descriptions.push(description);
    for (const segment of segments) {
      const rect = svg('rect', {
        x,
        y: segment.y,
        width,
        height: segment.height,
        fill: color(segment.agent),
      });
      rect.append(svg('title', {}, description));
      chart.append(rect);
    }
    if (compact) {
      chart.append(
        svg('line', {
          x1: center,
          x2: center,
          y1: 12,
          y2: baseline,
          stroke: 'var(--danger)',
          'stroke-dasharray': '3 3',
        }),
        svg('text', { x: center, y: 11, 'text-anchor': 'middle', class: 'usage-compact' }, '▼'),
      );
    }
    if (i % stride === 0) {
      const short =
        label.length === 16 ? label.slice(11) : label.length === 10 ? label.slice(5) : label;
      chart.append(
        svg(
          'text',
          { x: Math.min(center, model.width - 24), y: 229, 'text-anchor': 'middle' },
          short,
        ),
      );
    }
  });
  chart.append(svg('desc', {}, descriptions.join('\n')));
  const scroll = el('div', null, 'usage-scroll');
  scroll.append(chart);
  container.replaceChildren(scroll);
}

function shareBar(share, agent = 'codex') {
  const row = el('div', null, 'usage-share');
  const bar = svg('svg', {
    viewBox: '0 0 100 6',
    preserveAspectRatio: 'none',
    'aria-hidden': true,
  });
  bar.append(svg('rect', { width: 100 * share, height: 6, fill: color(agent) }));
  row.append(bar, el('span', formatPercent(share)));
  return row;
}

function renderKpis(container, s, previous, period = '全部时间') {
  const coverage = s.totalRuns ? formatPercent(s.completeRuns / s.totalRuns) : '—';
  const card = (label, value, note) => {
    const article = el('article');
    const main = el('strong');
    main.append(typeof value === 'string' ? el('span', value) : tokens(value));
    article.append(el('span', label), main, el('small', note));
    return article;
  };
  const total = card(
    '总消耗 Token',
    s.totalTokens,
    previous ? '上期 ' + formatTokens(previous.totalTokens) : period,
  );
  if (previous) {
    const { text, tone } = formatDelta(s.totalTokens, previous.totalTokens);
    total.append(el('span', text, 'usage-badge ' + tone));
  }
  const runs = card(
    '总轮次 · 覆盖率 ' + coverage,
    formatFullTokens(s.totalRuns),
    s.uniqueSessions + ' 个会话 · 平均 ' + formatDuration(s.avgDurationMs),
  );
  if (s.partialRuns) runs.append(el('small', s.partialRuns + ' 轮采集不完整', 'usage-warning'));
  container.replaceChildren(
    total,
    card('净新增输入', s.uncachedInputTokens, '缓存写入 ' + formatTokens(s.cacheWriteTokens)),
    card(
      '缓存命中率',
      formatPercent(s.cacheHitRate),
      '缓存读取 ' + formatTokens(s.cacheReadTokens),
    ),
    card(
      '输出 & 思考占比',
      s.outputTokens,
      '思考 ' + formatTokens(s.reasoningTokens) + ' · ' + formatPercent(s.reasoningRatio),
    ),
    card(
      '失败 / 中断浪费',
      s.wastedTokens,
      s.failedRuns + s.interruptedRuns + ' 轮 · ' + formatPercent(s.wasteRatio),
    ),
    runs,
  );
  return coverage;
}

function insightMetric({ type, metrics: m }) {
  switch (type) {
    case 'waste':
      return formatPercent(m.wasteRatio) + ' 浪费';
    case 'context_bloat':
      return '均输入 ' + formatTokens(m.avgInput);
    case 'low_cache':
      return formatPercent(m.cacheHitRate) + ' 命中';
    case 'reasoning':
      return formatPercent(m.reasoningRatio) + ' 思考';
    case 'agent_compare':
      return m.agents + ' 个 Agent';
  }
}
function renderInsights(container, insights, locate, filter) {
  if (!insights.length) {
    container.replaceChildren(
      el('p', '当前窗口内未发现明显的上下文膨胀、缓存失效或高浪费异常。', 'usage-positive'),
    );
    return;
  }
  container.replaceChildren(
    ...insights.map((item) => {
      const card = el('article', null, 'usage-insight ' + item.severity);
      card.append(el('strong', item.title), el('span', insightMetric(item), 'usage-badge'));
      // K1 combines the observation and the recommendation into one message.
      const split = item.message.indexOf('。') + 1;
      if (split) card.append(el('p', item.message.slice(0, split)));
      card.append(el('p', item.message.slice(split)));
      if (locate && item.sessionId)
        card.append(button('定位会话 ↗', () => locate(item.sessionId), 'usage-link'));
      else if (filter && (item.agent || item.workspace))
        card.append(button('按此筛选', () => filter(item), 'usage-link'));
      return card;
    }),
  );
}

function row(parent, cells, tag = 'td') {
  const tr = el('tr');
  for (const content of cells) {
    const cell = el(tag);
    if (typeof content === 'object') cell.append(content);
    else cell.textContent = String(content);
    tr.append(cell);
  }
  parent.append(tr);
  return tr;
}
function table(container, headers) {
  const grid = el('table');
  const head = el('thead'),
    body = el('tbody');
  row(head, headers, 'th');
  grid.append(head, body);
  container.replaceChildren(grid);
  return body;
}
function disclosure(label, rows) {
  const toggle = button(
    '▸ ' + label,
    () => {
      const expand = rows[0].hidden;
      for (const child of rows) child.hidden = !expand;
      toggle.setAttribute('aria-expanded', String(expand));
      toggle.textContent = (expand ? '▾ ' : '▸ ') + label;
    },
    'usage-link',
  );
  toggle.setAttribute('aria-expanded', 'false');
  return toggle;
}
function renderAgents(agents) {
  $('agent-bars').replaceChildren(
    ...agents.map((a) => {
      const line = el('div', null, 'usage-agent');
      line.append(el('strong', a.agent), shareBar(a.share, a.agent), tokens(a.totalTokens));
      return line;
    }),
  );
  const target = $('agent-table');
  if (!agents.length) return target.replaceChildren(empty());
  const body = table(target, [
    'Agent / 模型',
    '总 Token',
    '净新增输入',
    '缓存命中率',
    '输出（含思考）',
    '轮次',
    '均耗',
    '平均时长',
  ]);
  const values = (a) => [
    tokens(a.totalTokens),
    tokens(a.uncachedInputTokens),
    formatPercent(a.cacheHitRate),
    tokens(a.outputTokens),
    a.runs,
    tokens(a.avgTokensPerRun),
    formatDuration(a.avgDurationMs),
  ];
  for (const a of agents) {
    const children = [];
    row(body, [a.models.length ? disclosure(a.agent, children) : a.agent, ...values(a)]);
    for (const model of a.models) {
      const child = row(body, [model.model, ...values(model)]);
      child.hidden = true;
      child.className = 'usage-nested';
      children.push(child);
    }
  }
}

const sessionColumns = [
  ['totalTokens', '总 Token'],
  ['uncachedInputTokens', '净新增输入'],
  ['outputTokens', '输出'],
  ['cacheHitRate', '缓存命中率'],
  ['wastedTokens', '失败浪费'],
  ['runs', '轮次'],
  ['avgTokensPerRun', '均耗'],
];
const title = (item) => item.title + ' #' + item.shortId;
const sessionLink = (item, locate) =>
  button(title(item), () => locate(item.sessionId), 'usage-link usage-title');
function renderRoots(container, roots, locate, openSession) {
  const body = table(container, [
    '任务树',
    'Agent',
    '总 Token',
    '主任务自身 / 子任务合计',
    '缓存命中率',
    '失败浪费',
    '轮次',
  ]);
  for (const root of roots) {
    const label = el('div', null, 'usage-root');
    const children = [];
    if (root.children.length)
      label.append(disclosure(root.children.length + ' 个子任务', children));
    label.append(
      root.rootSessionId
        ? sessionLink({ ...root, sessionId: root.rootSessionId }, locate)
        : button(
            title(root),
            () => openSession(undefined, root.rootTaskId),
            'usage-link usage-title',
          ),
    );
    const split = el('span');
    split.append(tokens(root.ownTokens), el('span', ' / '), tokens(root.childrenTokens));
    row(body, [
      label,
      root.agents.join(' · '),
      tokens(root.totalTokens),
      split,
      formatPercent(root.cacheHitRate),
      tokens(root.wastedTokens),
      root.runs,
    ]);
    for (const child of root.children) {
      const tr = row(body, [
        sessionLink(child, locate),
        child.agent,
        tokens(child.totalTokens),
        shareBar(child.shareOfRoot, child.agent),
        formatPercent(child.cacheHitRate),
        tokens(child.wastedTokens),
        child.runs,
      ]);
      tr.hidden = true;
      tr.className = 'usage-nested';
      children.push(tr);
    }
  }
}
function renderSessions(container, sessions, sort, locate, openSession) {
  const headers = sessionColumns.map(([key, label]) => {
    const selected = sort.key === key;
    const toggle = button(
      label + (selected ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''),
      () => {
        sort.dir = selected && sort.dir === 'desc' ? 'asc' : 'desc';
        sort.key = key;
        renderSessions(container, sessions, sort, locate, openSession);
        container.querySelector?.('th[aria-sort] button')?.focus();
      },
      'usage-link',
    );
    toggle.setAttribute('aria-pressed', String(selected));
    return toggle;
  });
  const body = table(container, ['会话', ...headers, '操作']);
  const selectedHeader = headers[sessionColumns.findIndex(([key]) => key === sort.key)];
  selectedHeader.parentElement?.setAttribute(
    'aria-sort',
    sort.dir === 'asc' ? 'ascending' : 'descending',
  );
  for (const s of sortSessionRows(sessions, sort.key, sort.dir)) {
    const open = button('打开 ↗', () => openSession(s.sessionId, s.taskId));
    open.disabled = s.orphaned;
    if (s.orphaned) open.title = '仅保留历史用量';
    const tr = row(body, [
      sessionLink(s, locate),
      tokens(s.totalTokens),
      tokens(s.uncachedInputTokens),
      tokens(s.outputTokens),
      formatPercent(s.cacheHitRate),
      tokens(s.wastedTokens),
      s.runs,
      tokens(s.avgTokensPerRun),
      open,
    ]);
    tr.className = 'usage-clickable';
    tr.onclick = (e) => {
      if (!e.target.closest('button')) return locate(s.sessionId);
    };
  }
}
function renderWorkspaces(container, workspaces, filter) {
  const body = table(container, [
    '工作目录',
    '总 Token',
    '占比',
    '净新增输入',
    '缓存命中率',
    '失败浪费',
    '轮次',
    '会话',
    '主要 Agent',
  ]);
  for (const w of workspaces) {
    const name = button(w.name, () => filter({ workspace: w.workspace }), 'usage-link usage-title');
    name.title = w.workspace;
    const tr = row(body, [
      name,
      tokens(w.totalTokens),
      shareBar(w.share),
      tokens(w.uncachedInputTokens),
      formatPercent(w.cacheHitRate),
      tokens(w.wastedTokens),
      w.runs,
      w.sessions,
      w.topAgent,
    ]);
    tr.className = 'usage-clickable';
    tr.onclick = (e) => {
      if (!e.target.closest('button')) return name.onclick();
    };
  }
}
function renderOutliers(container, runs, locate) {
  const body = table(container, [
    '时间（UTC）',
    '会话',
    'Agent / 模型',
    '状态',
    '时长',
    '总 Token',
    '净新增输入',
    '缓存读取',
    '输出（思考）',
  ]);
  for (const r of runs) {
    const output = el('span');
    output.append(
      tokens(r.outputTokens),
      el('span', '（'),
      tokens(r.reasoningTokens),
      el('span', '）'),
    );
    row(body, [
      new Date(r.startedAt).toISOString().slice(0, 19).replace('T', ' '),
      sessionLink(r, locate),
      r.agent + ' / ' + r.model,
      el('span', r.status, 'usage-badge ' + r.status),
      formatDuration(r.durationMs),
      tokens(r.totalTokens),
      tokens(r.uncachedInputTokens),
      tokens(r.cacheReadTokens),
      output,
    ]);
  }
}

function renderDrilldown(data, range) {
  const stats = el('div', null, 'usage-kpis');
  renderKpis(stats, data.summary, null, '会话累计');
  const stages = el('div', null, 'usage-scroll');
  const body = table(stages, [
    '接力阶段',
    'Agent',
    '轮次',
    '总 Token',
    '净新增输入',
    '缓存读取',
    '输出',
    '思考',
  ]);
  for (const s of data.byStage) {
    row(body, [
      s.ordinal || '历史',
      s.agent,
      s.runs,
      tokens(s.totalTokens),
      tokens(s.uncachedInputTokens),
      tokens(s.cacheReadTokens),
      tokens(s.outputTokens),
      tokens(s.reasoningTokens),
    ]);
  }
  const chart = el('div'),
    legend = el('div', null, 'usage-legend');
  const series = data.runs.map((r, i) => ({
    label: '#' + (i + 1),
    compact: r.kind === 'compact',
    byAgent: {
      净新增输入: r.uncachedInputTokens,
      缓存读取: r.cacheReadTokens,
      缓存写入: r.cacheWriteTokens,
      输出: r.outputTokens,
    },
  }));
  drawChart(chart, legend, buildTrendChartModel(series), '逐轮输入、缓存与输出');
  const insights = el('div', null, 'usage-insights');
  renderInsights(insights, data.insights);
  $('drilldown-body').replaceChildren(
    el('p', range + ' · 会话在该时间范围内的全部轮次，包含所有 Agent、模型和状态。'),
    stats,
    el('h3', 'Agent 接力阶段'),
    stages,
    el('h3', '逐轮消耗 · ▼ 表示上下文压缩'),
    chart,
    legend,
    el('h3', '会话优化建议'),
    insights,
  );
}

function options(select, placeholder, values) {
  const selected = select.value;
  const entries = new Set(values);
  if (selected) entries.add(selected);
  select.replaceChildren(
    ...['', ...entries].map((value) => {
      const option = el('option', value || placeholder);
      option.value = value;
      return option;
    }),
  );
  select.value = selected;
}

export function createUsageAnalytics({
  api,
  apiBlob,
  triggerBlobDownload,
  openSession,
  showError,
}) {
  const base = '/analytics/usage';
  const dialog = /** @type {HTMLDialogElement} */ ($('drilldown')),
    open = /** @type {HTMLButtonElement} */ ($('drilldown-open')),
    status = $('status-bar');
  const sort = { key: 'totalTokens', dir: 'desc' };
  let active = false,
    report,
    request,
    detail,
    rank = 'rootTasks';
  const filters = () =>
    Object.fromEntries(filterNames.map((name) => [name, selectField(name).value]));

  function close() {
    detail?.abort();
    detail = undefined;
    if (dialog.open) dialog.close();
    open.onclick = null;
    $('drilldown-body').replaceChildren();
  }
  $('drilldown-close').onclick = close;
  dialog.oncancel = close;
  async function locate(sessionId) {
    detail?.abort();
    detail = new AbortController();
    const { signal } = detail;
    const range = selectField('range').value;
    open.disabled = true;
    $('drilldown-title').textContent = '会话用量';
    $('drilldown-body').textContent = '正在加载会话…';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api(
        base + '/sessions/' + encodeURIComponent(sessionId) + '?range=' + range,
        undefined,
        signal,
      );
      if (signal.aborted) return;
      $('drilldown-title').textContent = title(data);
      renderDrilldown(data, range);
      open.disabled = data.orphaned;
      open.onclick = () => {
        close();
        openSession(data.sessionId, data.taskId);
      };
    } catch (error) {
      if (signal.aborted) return;
      $('drilldown-body').textContent = '无法加载会话。' + error.message;
      showError(error);
    }
  }

  function filter({ agent, workspace }) {
    if (agent) selectField('agent').value = agent;
    if (workspace) selectField('workspace').value = workspace;
    return refresh();
  }
  function trend() {
    if (!report) return;
    const metric = selectField('trend-metric').value;
    drawChart(
      $('trend-chart'),
      $('trend-legend'),
      buildTrendChartModel(report.timeSeries, metric, report.byAgent),
      '按 Agent 展示' +
        (sessionColumns.find(([key]) => key === metric)?.[1] ?? metric) +
        '趋势（UTC）',
    );
  }
  function rankings() {
    if (!report) return;
    const target = $('rank-body');
    const rows = report[rank];
    if (!rows.length) return target.replaceChildren(empty());
    switch (rank) {
      case 'rootTasks':
        return renderRoots(target, rows, locate, openSession);
      case 'topSessions':
        return renderSessions(target, rows, sort, locate, openSession);
      case 'byWorkspace':
        return renderWorkspaces(target, rows, filter);
      case 'outlierRuns':
        return renderOutliers(target, rows, locate);
    }
  }
  const tabs = /** @type {HTMLCollectionOf<HTMLButtonElement>} */ ($('rank-tabs').children);
  for (const tab of tabs) {
    tab.onclick = () => {
      rank = tab.dataset.rank;
      for (const other of tabs) other.setAttribute('aria-pressed', String(other === tab));
      rankings();
    };
  }
  $('trend-metric').onchange = trend;

  async function refresh() {
    if (!active) return;
    close();
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    status.textContent = '正在加载用量…';
    $('report').hidden = true;
    try {
      const result = await api(
        base + '?' + buildAnalyticsQueryString(filters()),
        undefined,
        signal,
      );
      if (signal.aborted) return;
      report = result;
      const { summary, previousSummary, filters: choices, insights, byAgent } = report;
      options($('agent'), '全部 Agent', choices.availableAgents);
      options($('model'), '全部模型', choices.availableModels);
      options(
        $('workspace'),
        '全部目录',
        choices.availableWorkspaces.map((w) => w.path),
      );
      const coverage = renderKpis($('kpis'), summary, previousSummary);
      renderInsights($('insights'), insights, locate, filter);
      trend();
      renderAgents(byAgent);
      rankings();
      status.textContent =
        '完整采集 ' + summary.completeRuns + ' / ' + summary.totalRuns + ' 轮 · 覆盖率 ' + coverage;
      if (summary.partialRuns)
        status.append(
          el(
            'span',
            ' · ' + summary.partialRuns + ' 轮数据不完整，实际消耗可能更高。',
            'usage-warning',
          ),
        );
      $('report').hidden = false;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = '用量加载失败，请刷新重试。';
      showError(error);
    }
  }
  for (const name of filterNames) $(name).onchange = refresh;
  $('refresh').onclick = refresh;
  for (const format of ['csv', 'json']) {
    const control = /** @type {HTMLButtonElement} */ ($('export-' + format));
    control.onclick = async () => {
      const current = filters();
      control.disabled = true;
      try {
        const blob = await apiBlob(
          base + '/export?format=' + format + '&' + buildAnalyticsQueryString(current),
        );
        triggerBlobDownload(blob, 'tab-ai-token-usage-' + current.range + '.' + format);
      } catch (error) {
        showError(error);
      } finally {
        control.disabled = false;
      }
    };
  }
  return {
    activate() {
      if (active) return;
      active = true;
      return refresh();
    },
    deactivate() {
      if (!active) return;
      active = false;
      request?.abort();
      close();
      report = undefined;
    },
  };
}
