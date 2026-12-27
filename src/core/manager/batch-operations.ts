import { z } from 'zod';
import { errorMessage } from '../types.js';
import type { Store } from '../store.js';
import type { Tasks } from '../tasks.js';

const batchSchema = z
  .object({
    action: z.enum(['archive', 'pause', 'resume', 'cancel']),
    targets: z
      .array(
        z
          .object({ sessionId: z.string().uuid().optional(), taskId: z.string().uuid().optional() })
          .strict()
          .refine((t) => Boolean(t.sessionId || t.taskId), '需要提供 sessionId 或 taskId'),
      )
      .min(1)
      .max(100),
  })
  .strict();

type Batch = z.infer<typeof batchSchema>;
interface TaskActions {
  store: Pick<Store, 'taskRecord' | 'get'>;
  tasks: Pick<Tasks, 'cancel' | 'pause' | 'resume'>;
  closeSession(id: string): void;
  openSession(id: string): void;
  stop(id: string): void;
}

export function applyTaskAction(
  host: TaskActions,
  active: (id: string) => boolean,
  action: Batch['action'],
  target: Batch['targets'][number],
): void {
  const specified = target.taskId ? host.store.taskRecord(target.taskId) : undefined;
  if (target.taskId && !specified) throw Error('任务不存在');
  if (specified && target.sessionId && specified.sessionId !== target.sessionId)
    throw Error('任务与会话不匹配');
  const id = target.sessionId ?? specified?.sessionId;
  const session = id ? host.store.get(id) : undefined;
  if (id && !session) throw Error('会话不存在');
  const record = specified ?? (session?.taskId ? host.store.taskRecord(session.taskId) : undefined);
  // Migrated interactive records are projections of plain sessions.
  const task = record?.executionMode === 'interactive' ? undefined : record;
  if (action === 'cancel' && task) return host.tasks.cancel(task.id);
  if (action === 'archive' || action === 'cancel') {
    if (!session) throw Error('任务尚未建立会话');
    if (session.status !== 'closed') host.closeSession(session.id);
  } else if (action === 'pause') {
    if (task) {
      if (task.state !== 'paused') host.tasks.pause(task.id);
    } else if (session && active(session.id)) host.stop(session.id);
  } else {
    if (
      session?.status === 'closed' ||
      (!task && session && (session.stopped || session.status === 'interrupted'))
    )
      host.openSession(session.id);
    if (task && (session?.stopped || ['paused', 'blocked', 'cancelled'].includes(task.state)))
      host.tasks.resume(task.id);
  }
}

export function applyTaskBatch(
  manager: { applyTaskAction(action: Batch['action'], target: Batch['targets'][number]): void },
  input: unknown,
) {
  const { action, targets } = batchSchema.parse(input);
  const results = targets.map((target) => {
    const entry = { id: target.sessionId ?? target.taskId!, ...target };
    try {
      manager.applyTaskAction(action, target);
      return { ...entry, ok: true };
    } catch (error) {
      return { ...entry, ok: false, error: errorMessage(error) };
    }
  });
  const succeeded = results.filter((result) => result.ok).length;
  return {
    action,
    results,
    summary: { total: results.length, succeeded, failed: results.length - succeeded },
  };
}
