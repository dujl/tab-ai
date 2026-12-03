import { agentNames, type ToolRunView } from '../core/types.js';
import { toolStatus, toolTiming } from '../core/tool-progress.js';
import { toolRunAppearance } from './lark-card-status.js';
import { projectLink } from './lark-menu-layout.js';
const escape = (s: string) => s.replace(/[&<>*~\[\]()#_`]/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (s: string, n: number) =>
  Array.from(s).slice(0, n).join('') + (Array.from(s).length > n ? '…' : '');
export function larkToolCard(view: ToolRunView) {
  const appearance = toolRunAppearance(view),
    status = appearance.label;
  const latest =
    view.tools.filter((t) => t.status === 'running' || t.status === 'waiting').at(-1) ??
    view.tools.at(-1);
  let tools = view.tools.slice(-8);
  const build = () => ({
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      summary: { content: `${agentNames[view.agent]} · ${status} · ${view.total} 次工具调用` },
    },
    header: {
      template: appearance.color,
      title: { tag: 'plain_text', content: `${agentNames[view.agent]} · ${status}` },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `**${status}**${latest ? ' · ' + escape(short([latest.name, toolStatus[latest.status], view.summaryOnly ? toolTiming(latest) : latest.input].filter(Boolean).join(' · ').replace(/\s+/g, ' '), 110)) : ''}`,
        },
        {
          tag: 'collapsible_panel',
          expanded: false,
          header: {
            title: { tag: 'plain_text', content: `已调用 ${view.total} 次工具 · 点击展开` },
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          elements: tools.map((t) =>
            view.summaryOnly
              ? {
                  tag: 'markdown',
                  content: escape(
                    [toolStatus[t.status], t.name, toolTiming(t)].filter(Boolean).join(' · '),
                  ),
                }
              : {
                  tag: 'collapsible_panel',
                  expanded: false,
                  header: {
                    title: {
                      tag: 'plain_text',
                      content: [
                        toolStatus[t.status],
                        t.name,
                        toolTiming(t),
                        ...(!view.summaryOnly && t.input
                          ? [short(t.input.replace(/\s+/g, ' '), 70)]
                          : []),
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    },
                  },
                  elements: [
                    ...(!view.summaryOnly && t.input
                      ? [
                          {
                            tag: 'markdown',
                            content: `**调用内容**\n${escape(short(t.input, 400))}`,
                          },
                        ]
                      : []),
                    ...(!view.summaryOnly && t.output
                      ? [
                          {
                            tag: 'markdown',
                            content: `**执行结果**\n${escape(short(t.output, 800))}`,
                          },
                        ]
                      : []),
                  ],
                },
          ),
        },
        {
          tag: 'markdown',
          text_size: 'notation',
          content: `tab-ai 执行记录 · 展示最近 ${tools.length}/${view.total} 项${view.summaryOnly ? '，群聊仅显示摘要。' : '，详情可能截断；/tab tools 按序号查看。'}`,
        },
        projectLink(),
      ],
    },
  });
  let card = build();
  while (Buffer.byteLength(JSON.stringify(card)) > 24000 && tools.length > 1) {
    tools = tools.slice(1);
    card = build();
  }
  return card;
}
