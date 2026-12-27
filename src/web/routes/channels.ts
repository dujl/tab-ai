import { z } from 'zod';
import { groupModeInput, groupModePermissionHint } from '../../core/group-mode.js';
import { APP_VERSION } from '../../version.js';
import { body, json, type RouteContext } from '../http.js';

export function handleHealthz({ manager, path, method, response }: RouteContext): boolean {
  if (method !== 'GET' || path !== '/healthz') return false;
  const closing = manager.isClosing();
  const channels = { total: manager.config.channels.length, ready: 0, error: 0 };
  for (const { id } of manager.config.channels) {
    const state = manager.channelStates.get(id)?.state;
    if (state === 'ready' || state === 'error') channels[state]++;
  }
  return json(response, closing ? 503 : 200, {
    ok: !closing,
    closing,
    version: APP_VERSION,
    uptimeSec: Math.floor(process.uptime()),
    activeRuns: manager.activeCount(),
    channels,
  });
}

export async function handleChannelRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response, setup } = ctx;
  const groupModeMatch = /^\/api\/channels\/([^/]+)\/group-mode$/.exec(path);
  if (path === '/api/management' && method === 'POST') {
    const result = await manager.executeManagement(
      await body(request),
      { kind: 'local' },
      setup ? (id, chat, mode) => setup.storage.setGroupMode(id, chat, mode) : undefined,
    );
    return json(response, 200, { ...result, hint: groupModePermissionHint });
  }
  if (groupModeMatch && method === 'POST') {
    if (!setup) throw new Error('未配置持久化接入服务');
    const data = groupModeInput.parse(await body(request));
    const result = await manager.executeManagement(
      {
        intent: 'group_mode.set',
        parameters: { botId: decodeURIComponent(groupModeMatch[1]!), ...data },
      },
      { kind: 'local' },
      (id, chat, mode) => setup.storage.setGroupMode(id, chat, mode),
    );
    return json(response, 200, { ...result, hint: groupModePermissionHint });
  }
  const roleMatch = /^\/api\/channels\/([^/]+)\/role$/.exec(path);
  if (roleMatch && method === 'POST') {
    if (!setup) throw new Error('未配置持久化接入服务');
    const data = z
      .object({ manager: z.boolean() })
      .strict()
      .parse(await body(request));
    const channel = manager.setBotRole(
      decodeURIComponent(roleMatch[1]!),
      data.manager,
      (id, role) => setup.storage.setManager(id, role),
    );
    return json(response, 200, { id: channel.id, manager: channel.manager });
  }
  const detailsMatch = /^\/api\/channels\/([^/]+)\/details$/.exec(path);
  if (detailsMatch && method === 'POST') {
    if (!setup) throw new Error('未配置持久化接入服务');
    const channel = manager.config.channels.find(
      (c) => c.id === decodeURIComponent(detailsMatch[1]!),
    );
    if (!channel) return json(response, 404, { error: '机器人不存在' });
    const details = setup.storage.setDetails(channel.id, await body(request));
    Object.assign(channel, details);
    return json(response, 200, { id: channel.id, ...details });
  }

  return false;
}
