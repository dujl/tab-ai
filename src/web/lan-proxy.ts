import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';
export function startLanProxy(host: string, port = 4317) {
  const local = Object.values(networkInterfaces())
    .flat()
    .some((a) => a && a.family === 'IPv4' && !a.internal && a.address === host);
  const privateAddress = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host || '');
  if (!local || !privateAddress || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请指定本机私有局域网 IPv4 地址及有效端口（1–65535）。');
  }
  const authority = `${host}:${port}`;
  const upstream = `127.0.0.1:${port}`;
  const server = createServer((req, res) => {
    if (
      req.headersDistinct.host?.length !== 1 ||
      req.headers.host !== authority ||
      (req.headers.origin !== undefined && req.headers.origin !== `http://${authority}`)
    ) {
      res.writeHead(403);
      res.end('Invalid host or origin');
      return;
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(400);
      res.end('Invalid path');
      return;
    }
    const headers: import('node:http').OutgoingHttpHeaders = { ...req.headers, host: upstream };
    if (headers.origin) headers.origin = `http://${upstream}`;
    for (const key of Object.keys(headers))
      if (key === 'forwarded' || key.startsWith('x-forwarded-')) delete headers[key];
    const proxy = request(
      { hostname: '127.0.0.1', port, method: req.method, path: req.url, headers },
      (response) => {
        res.writeHead(response.statusCode || 502, response.headers);
        response.on('error', () => res.destroy());
        response.pipe(res);
      },
    );
    proxy.setTimeout(30_000, () => proxy.destroy(new Error('Upstream timeout')));
    proxy.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502);
      res.end('Dashboard unavailable');
    });
    req.on('error', () => proxy.destroy());
    req.on('aborted', () => proxy.destroy());
    res.on('close', () => {
      if (!res.writableEnded) proxy.destroy();
    });
    req.pipe(proxy);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server.listen(port, host);
}
