import { z } from 'zod';
import { revertToCheckpoint, type TurnCheckpointRecord } from '../../core/git-checkpoint.js';
import {
  commitGitChanges,
  getGitDiff,
  getGitStatus,
  removeTaskWorktree,
} from '../../core/git-workspace.js';
import { HttpError, json, optionalBody, type RouteContext } from '../http.js';

function checkpoints(ctx: RouteContext, id: string, runId?: string) {
  const results: TurnCheckpointRecord[] = [];
  let beforeId: number | undefined;
  do {
    const events = ctx.manager.store.eventsByTypes(id, ['turn_checkpoint'], {
      beforeId,
      limit: 50,
    });
    beforeId = events[0]?.id;
    for (const event of events.reverse()) {
      try {
        const cp = JSON.parse(event.text) as TurnCheckpointRecord;
        if (
          typeof cp.runId !== 'string' ||
          typeof cp.preRef !== 'string' ||
          typeof cp.postRef !== 'string'
        )
          continue;
        if (runId === undefined) results.push(cp);
        else if (cp.runId === runId) return [cp];
      } catch {
        /* Ignore corrupted history entries. */
      }
    }
    if (events.length < 50) break;
  } while (runId !== undefined);
  return results;
}

export async function handleGitRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response, url } = ctx;
  const match =
    /^\/api\/sessions\/([^/]+)\/git\/(status|diff|commit|revert|worktree\/remove)$/.exec(path);
  if (!match) return false;
  const id = match[1]!,
    action = match[2]!;
  const writing = ['commit', 'revert', 'worktree/remove'].includes(action);
  if (method !== (writing ? 'POST' : 'GET')) return false;
  const input = writing ? await optionalBody(request) : undefined;
  const session = manager.store.get(id);
  if (!session) throw new HttpError(404, '会话不存在');
  if (writing && (session.status === 'running' || manager.activeRun(id)))
    throw new HttpError(409, '会话运行中，请等待运行结束');
  const checkpoint = (runId: string) => {
    const cp = checkpoints(ctx, id, runId)[0];
    if (!cp) throw new HttpError(404, '该轮运行没有快照');
    return cp;
  };
  const dir = session.workspace;
  switch (action) {
    case 'status':
      return json(response, 200, {
        ...(await getGitStatus(dir)),
        checkpoints: checkpoints(ctx, id),
        worktree: session.worktree ?? null,
      });
    case 'diff': {
      const query = url.searchParams;
      const scope = z.enum(['working', 'turn']).parse(query.get('scope') ?? 'working');
      const cp = scope === 'turn' ? checkpoint(query.get('runId') ?? '') : undefined;
      return json(
        response,
        200,
        await getGitDiff(dir, {
          baseRef: cp?.preRef,
          targetRef: cp?.postRef,
          path: query.get('path') ?? undefined,
        }),
      );
    }
    case 'commit': {
      const options = z
        .strictObject({ message: z.string(), paths: z.array(z.string()) })
        .parse(input);
      return json(response, 200, await commitGitChanges(dir, options));
    }
    case 'revert': {
      const { runId, paths } = z
        .strictObject({ runId: z.string().min(1), paths: z.array(z.string()).min(1).optional() })
        .parse(input);
      const result = await revertToCheckpoint(dir, checkpoint(runId).preRef, { paths });
      manager.store.event(
        id,
        'system',
        `已将工作区回滚至运行 ${runId.slice(0, 8)} 之前的快照（安全备份：${result.safetyRef}）`,
      );
      return json(response, 200, result);
    }
    case 'worktree/remove': {
      if (!session.worktree) throw new HttpError(400, '会话没有独立工作树');
      const { force } = z.strictObject({ force: z.boolean().optional() }).parse(input);
      const { repoRoot, path: worktreePath } = session.worktree;
      await removeTaskWorktree({ repoRoot, worktreePath, force });
      manager.store.atomic(() => {
        const current = manager.store.get(id)!;
        delete current.worktree;
        manager.store.save(current);
        const task = manager.tasks.forSession(id);
        if (task) {
          delete task.worktree;
          manager.store.saveTask(task);
        }
      });
      return json(response, 200, { ok: true });
    }
    default:
      return false;
  }
}
