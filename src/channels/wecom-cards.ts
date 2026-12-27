import { approvalRiskLine } from '../core/approvals.js';
import { primaryApprovalOptions } from '../core/approval-decisions.js';
import { z } from 'zod';
import { type TemplateCard } from '@wecom/aibot-node-sdk';
import {
  type CardPrompt,
  type CardRegistry,
  cardHint,
  approvalReference,
  approvalPreview,
} from './cards.js';

export function wecomCard(prompt: CardPrompt): TemplateCard {
  const common = {
    task_id: prompt.id,
    main_title: {
      title: prompt.request.title,
      desc: prompt.question
        ? `第 ${prompt.index + 1}/${prompt.count} 题 · ${prompt.question.multiSelect ? '多选' : '单选'}`
        : '仅允许本次操作',
    },
    sub_title_text: cardHint,
  };
  if (!prompt.question) {
    const { request } = prompt;
    const summary = request.approvalSummary;
    const facts = summary?.facts ?? [];
    const directoryLabels = ['本次执行目录', '会话默认目录', '工作目录'];
    const isDirectory = (f: { label: string }) => directoryLabels.includes(f.label);
    const rows = facts.filter(isDirectory);
    const dirs = rows.length ? rows : (request.approvalSections ?? []).filter(isDirectory);
    const directories =
      dirs.length === 2 && dirs[0]!.value === dirs[1]!.value
        ? [{ label: '工作目录', value: dirs[0]!.value }]
        : dirs.slice(0, 2);
    const previewFact =
      facts.find((f) => ['命令预览', '变更行数', '文件概览'].includes(f.label)) ??
      (!summary?.preview
        ? facts.find((f) => ['文件路径', '影响文件'].includes(f.label))
        : undefined);
    const preview = summary?.preview?.text ?? previewFact?.value;
    const choices = primaryApprovalOptions(request);
    const scope = request.approvalRisk?.scope;
    const scopeRow =
      scope && choices.some((o) => ['class', 'directory', 'session'].includes(o.id))
        ? [{ label: '授权范围', value: scope.label }]
        : [];
    const details = facts
      .filter((f) => !isDirectory(f) && f !== previewFact)
      .slice(0, Math.min(3, 5 - directories.length - scopeRow.length));
    const clip = (value: string, max: number) => {
      const chars = Array.from(value);
      return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : value;
    };
    return {
      task_id: prompt.id,
      source: { desc: 'tab-ai 系统' },
      card_type: prompt.status ? 'text_notice' : 'button_interaction',
      main_title: {
        title: prompt.status
          ? `${prompt.status} · ${approvalPreview(prompt, 36)}`
          : approvalPreview(prompt, 50),
        desc: request.approvalContext
          ? '策略：' + request.approvalContext.label
          : '仅按所选范围生效 · 超时不批准',
      },
      sub_title_text: clip(
        [approvalRiskLine(request), preview, summary?.caution].filter(Boolean).join('\n'),
        240,
      ),
      horizontal_content_list: [
        ...[...directories, ...scopeRow, ...details].map((f) => ({
          keyname:
            f.label === '本次执行目录'
              ? '执行目录'
              : f.label === '会话默认目录'
                ? '会话目录'
                : f.label,
          value: clip(f.value, 110),
        })),
        { keyname: '审批', value: approvalReference(prompt) },
      ],
      ...(!prompt.status
        ? {
            button_list: [
              ...choices.map((o) => ({
                text: o.label,
                key: o.id,
                style:
                  o.id === 'allow' ? (1 as const) : o.id === 'deny' ? (2 as const) : (3 as const),
              })),
              { text: '查看原文', key: 'details', style: 3 as const },
            ],
          }
        : {}),
    };
  }
  if (prompt.status)
    return {
      ...common,
      card_type: 'text_notice',
      main_title: { title: prompt.status, desc: '可在原会话继续查看任务进度。' },
    };
  return {
    ...common,
    card_type: 'vote_interaction',
    main_title: {
      title: prompt.question.question,
      desc: `${common.main_title.desc}；全部问题提交后继续。`,
    },
    checkbox: {
      question_key: 'answer',
      mode: prompt.question.multiSelect ? 1 : 0,
      option_list: (prompt.question.options ?? []).map((text, index) => ({
        id: String(index),
        text,
        is_checked: false,
      })),
    },
    submit_button: { text: '提交回答', key: 'submit' },
  };
}
const detail = z.object({
  task_id: z.string().uuid(),
  event_key: z.enum([
    'allow',
    'session',
    'auto',
    'class',
    'directory',
    'deny',
    'cancel',
    'submit',
    'details',
  ]),
  selected_items: z
    .object({
      selected_item: z.array(
        z.object({
          question_key: z.string(),
          option_ids: z.object({ option_id: z.array(z.string()) }),
        }),
      ),
    })
    .optional(),
});
const event = z.object({
  from: z.object({ userid: z.string().min(1) }),
  chatid: z.string().optional(),
  chattype: z.enum(['single', 'group']).optional(),
  event: z
    .object({ eventtype: z.literal('template_card_event'), template_card_event: detail.optional() })
    .passthrough(),
});
export function wecomCardAction(registry: CardRegistry, raw: unknown) {
  const parsed = event.safeParse(raw);
  if (!parsed.success) return;
  const body = parsed.data,
    action = detail.safeParse(body.event.template_card_event ?? body.event);
  if (!action.success || (body.chattype === 'group' && !body.chatid)) return;
  const selection = action.data.selected_items?.selected_item ?? [];
  if (selection.length > 1 || selection.some((item) => item.question_key !== 'answer')) return;
  const result = registry.submit(
    action.data.task_id,
    { sender: body.from.userid, conversation: body.chatid ?? body.from.userid },
    { action: action.data.event_key, selection: selection[0]?.option_ids.option_id ?? [] },
  );
  return {
    ...result,
    sender: body.from.userid,
    conversation: body.chatid ?? body.from.userid,
    action: action.data.event_key,
    taskId: action.data.task_id,
  };
}
