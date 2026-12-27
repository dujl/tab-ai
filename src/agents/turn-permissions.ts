import { isAbsolute, normalize, parse } from 'node:path';
import { z } from 'zod';
import type { AgentRun, Session } from '../core/types.js';
import { approvalEvidence } from './approval-evidence.js';

const path = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (v) => isAbsolute(v) && normalize(v) === v && v !== parse(v).root && !/[\x00-\x1f*?{}]/.test(v),
  );
const entry = z
  .object({
    access: z.enum(['read', 'write']),
    missingPathBehavior: z.literal('skip').nullish(),
    path: z.object({ type: z.literal('path'), path }).strict(),
  })
  .strict();
const proposal = z
  .object({
    threadId: z.string().min(1),
    turnId: z.string().min(1),
    itemId: z.string().min(1),
    cwd: path,
    reason: z.string().nullish(),
    environmentId: z.string().min(1).nullish(),
    startedAtMs: z.number().optional(),
    permissions: z
      .object({
        network: z.object({ enabled: z.boolean().nullish() }).strict().nullish(),
        fileSystem: z
          .object({
            read: z.array(path).nullish(),
            write: z.array(path).nullish(),
            entries: z.array(entry).nullish(),
            globScanMaxDepth: z.null().optional(),
          })
          .strict()
          .nullish(),
      })
      .strict(),
  })
  .strict();

// Native permissions apply together for the remainder of this turn.
export async function requestTurnPermissions(
  agent: Session['agent'],
  raw: unknown,
  rpcId: string,
  threadId: string | undefined,
  turnId: string | undefined,
  hooks: AgentRun['hooks'],
  signal: AbortSignal,
) {
  const parsed = proposal.safeParse(raw);
  if (!parsed.success) throw Error('本轮权限包含未支持的范围，请在原生终端核对。');
  const p = parsed.data;
  if (p.threadId !== threadId || p.turnId !== turnId) throw Error('权限请求不属于当前会话或轮次');
  const fs = p.permissions.fileSystem;
  if (agent !== 'traecli' && fs?.entries?.some((item) => 'missingPathBehavior' in item))
    throw Error('当前版本不支持该路径选项。');
  if (fs?.entries?.length && (fs.read?.length || fs.write?.length))
    throw Error('无法核对混合权限格式。');
  const parts: { label: string; apply: () => void }[] = [];
  const files: { read?: string[]; write?: string[]; entries?: z.infer<typeof entry>[] } = {};
  const permissions: { fileSystem?: typeof files; network?: { enabled: true } } = {};
  for (const key of ['read', 'write'] as const)
    for (const value of fs?.[key] ?? []) {
      parts.push({
        label: (key === 'read' ? '读取 ' : '写入 ') + value,
        apply: () => {
          (files[key] ??= []).push(value);
        },
      });
    }
  for (const item of fs?.entries ?? [])
    parts.push({
      label: (item.access === 'read' ? '读取 ' : '写入 ') + item.path.path,
      apply: () => {
        (files.entries ??= []).push(item);
      },
    });
  if (p.permissions.network?.enabled)
    parts.push({
      label: '通用网络访问（不限本机）',
      apply: () => {
        permissions.network = { enabled: true };
      },
    });
  if (parts.length > 12) throw Error('授权范围过大，请在原生终端核对');
  if (!parts.length) return { response: { permissions, scope: 'turn' as const }, ids: [] };
  const id = JSON.stringify(['turn-permissions', rpcId, 'all']);
  const single = parts.length === 1;
  const answer = await hooks.ask(
    {
      kind: 'approval',
      title: single ? '申请本轮权限' : `申请本轮权限（共 ${parts.length} 项）`,
      detail: JSON.stringify(p, null, 2),
      approvalSummary: {
        operation: single ? '申请本轮权限 · ' + parts[0]!.label : `申请本轮 ${parts.length} 项权限`,
        facts: [
          { label: '工作目录', value: p.cwd },
          { label: '申请项', value: parts.map((part, i) => `${i + 1}. ${part.label}`).join('\n') },
          ...(p.environmentId && p.environmentId !== 'local'
            ? [{ label: '环境', value: p.environmentId }]
            : []),
        ],
        caution: '批准后，所有列出的权限将对本轮后续操作生效。',
      },
      approvalOptions: [
        { id: 'allow', label: single ? '允许本轮此项' : '允许本轮全部' },
        { id: 'deny', label: '拒绝' },
      ],
      approvalEvidence: {
        ...approvalEvidence(agent, id, 'unknown', p, p.itemId),
        requireHuman: '本轮新增权限，需本人确认。',
      },
    },
    signal,
  );
  signal.throwIfAborted();
  if (
    'allow' in answer &&
    answer.allow &&
    !answer.cancel &&
    (!answer.scope || answer.scope === 'once')
  )
    for (const part of parts) part.apply();
  if (Object.keys(files).length) permissions.fileSystem = files;
  return { response: { permissions, scope: 'turn' as const }, ids: [id] };
}
