import { z } from 'zod';
import { credentialKeys } from '../../config.js';
import {
  discoverProjectScripts,
  ProjectScriptNotFound,
  runProjectScript,
} from '../../core/project-scripts.js';
import { HttpError, json, optionalBody, type RouteContext } from '../http.js';

const runSchema = z.strictObject({ scriptId: z.string().min(1).max(120) });

export async function handleScriptRoutes(ctx: RouteContext): Promise<boolean> {
  const { path, method, manager, request, response } = ctx;
  const match = /^\/api\/sessions\/([^/]+)\/scripts(\/run)?$/.exec(path);
  if (!match || method !== (match[2] ? 'POST' : 'GET')) return false;
  const input = method === 'POST' ? await optionalBody(request) : undefined;
  const session = manager.store.get(match[1]!);
  if (!session) throw new HttpError(404, '会话不存在');
  if (method === 'GET') return json(response, 200, await discoverProjectScripts(session.workspace));
  if (session.status === 'closed' || session.status === 'detached')
    throw new HttpError(400, '请先打开会话或从终端交回。');
  const { scriptId } = runSchema.parse(input);
  // The runner resolves the ID against a fresh discovery, even for direct callers.
  const result = await runProjectScript(session.workspace, scriptId, {
    credentialKeys: credentialKeys(manager.config),
  }).catch((error) => {
    if (error instanceof ProjectScriptNotFound) throw new HttpError(error.status, error.message);
    throw error;
  });
  manager.store.event(
    session.id,
    'system',
    `工作区脚本 ${result.id} ${result.ok ? '执行成功' : '执行失败'}（${result.signal ?? result.exitCode ?? '未启动'}，${result.durationMs} ms）`,
  );
  return json(response, 200, result);
}
