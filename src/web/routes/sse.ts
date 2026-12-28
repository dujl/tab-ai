import type { Manager } from '../../core/manager.js';
import { json, type RouteContext } from '../http.js';

// One flush can contain 160,000 UTF-16 units, each up to six bytes when JSON-escaped.
const maxQueuedBytes = 1024 * 1024;

export interface DashboardOptions {
  heartbeatMs?: number;
}

export function createSseHub(manager: Manager, { heartbeatMs = 20_000 }: DashboardOptions = {}) {
  const clients = new Set<() => void>();
  function handle({ method, path, request, response: res }: RouteContext): boolean {
    if (method !== 'GET' || path !== '/api/events/stream') return false;
    if (manager.isClosing()) return json(res, 503, { error: '服务正在关闭' });
    if (clients.size >= 64) return json(res, 503, { error: '实时连接数已达上限' });

    let flush: NodeJS.Timeout | undefined;
    let version = manager.streamStateVersion();
    function close() {
      if (!clients.delete(close)) return;
      unsubscribe();
      clearTimeout(flush);
      clearInterval(heartbeat);
      if (!res.destroyed && !res.writableEnded) res.end();
    }
    function send(type: string, data: object) {
      if (res.destroyed || res.writableEnded) return close();
      const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      // A single valid frame can exceed Node's high-water mark. Bound the queue instead.
      if (res.writableLength + Buffer.byteLength(frame) > maxQueuedBytes) {
        res.destroy();
        return close();
      }
      res.write(frame);
    }
    const unsubscribe = manager.subscribe((event) => {
      if (manager.isClosing()) return close();
      const { type, ...data } = event;
      if (event.type !== 'state_version') return send(type, data);
      version = event.version;
      flush ??= setTimeout(() => {
        flush = undefined;
        send('state_version', { version });
      }, 40).unref();
    });
    const heartbeat = setInterval(() => send('heartbeat', { at: Date.now() }), heartbeatMs).unref();
    clients.add(close);
    request.once('close', close);
    res.once('close', close);
    res.once('error', close);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    send('state_version', { version });
    return true;
  }
  return {
    handle,
    closeAll() {
      for (const close of clients) close();
    },
  };
}
