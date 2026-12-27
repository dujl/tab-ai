import { z } from 'zod';
import type { RuntimeConfig } from '../../config.js';
import { GUIDES } from '../../setup/providers.js';
import { body, json, type RouteContext } from '../http.js';

export async function handleSetupRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response, setup } = ctx;
  if (method === 'POST' && path === '/api/config/runtime') {
    if (!setup)
      return json(response, 503, { error: '未启用持久化配置，请使用 tab-ai serve 启动。' });
    const patch = (await body(request)) as Partial<RuntimeConfig>;
    if (manager.isClosing()) return json(response, 503, { error: '服务正在关闭' });
    const { channelDefaults, ...fields } = setup.storage.updateRuntimeConfig(patch);
    manager.applyRuntimeConfig(fields, channelDefaults);
    ctx.invalidateStateCache();
    return json(response, 200, fields);
  }
  if (path.startsWith('/api/setup')) {
    if (!setup)
      return json(response, 503, { error: '此实例未启用接入向导，请使用 tab-ai serve 启动。' });
    if (path === '/api/setup' && method === 'GET')
      return json(response, 200, {
        guides: GUIDES,
        workspace: manager.config.defaultWorkspace,
        current: setup.current(),
        drafts: setup.storage.drafts(),
      });
    if (path === '/api/setup/start' && method === 'POST')
      return json(response, 202, setup.start(await body(request)));
    const setupMatch = /^\/api\/setup\/([0-9a-f-]{36})(?:\/(confirm|cancel|verify))?$/.exec(path);
    if (setupMatch && method === 'GET' && !setupMatch[2])
      return json(response, 200, setup.status(setupMatch[1]!));
    if (setupMatch && method === 'POST' && setupMatch[2] === 'verify')
      return json(response, 200, setup.verify(setupMatch[1]!, await body(request)));
    if (setupMatch && method === 'POST' && setupMatch[2] === 'confirm') {
      const input = z
        .object({
          personal: z
            .object({ sender: z.string(), conversation: z.string(), workspace: z.string() })
            .strict()
            .optional(),
        })
        .strict()
        .parse(
          Number(request.headers['content-length']) || request.headers['transfer-encoding']
            ? await body(request)
            : {},
        );
      const id = setupMatch[1]!,
        prior = setup.status(id),
        p = input.personal;
      if (
        p &&
        (p.workspace !== manager.config.defaultWorkspace ||
          p.sender !== prior.candidate?.sender ||
          p.conversation !== prior.candidate?.conversation)
      )
        throw Error('请核对已配对的私聊及工作区。');
      const done = await setup.confirm(id);
      if (p && prior.phase === 'paired' && done.phase === 'complete' && done.channelId) {
        manager.continuity.enroll(
          {
            platform: done.type,
            account: done.channelId,
            sender: p.sender,
            conversation: p.conversation,
            thread: '',
          },
          p.workspace,
        );
      }
      return json(response, 200, done);
    }
    if (setupMatch && method === 'POST' && setupMatch[2] === 'cancel')
      return json(response, 200, await setup.cancel(setupMatch[1]!));
    return json(response, 404, { error: 'Not found' });
  }

  return false;
}
