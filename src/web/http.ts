import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import type { Manager } from '../core/manager.js';
import { errorMessage } from '../core/types.js';
import type { SetupService } from '../setup/service.js';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface StateCache {
  key: string;
  expires: number;
  body: string;
  etag: string;
  gzip?: Buffer;
}

export interface RouteContext {
  manager: Manager;
  setup?: SetupService;
  hosts: string[];
  url: URL;
  path: string;
  method: string;
  request: IncomingMessage;
  response: ServerResponse;
  getStateCache(): StateCache | undefined;
  setStateCache(cache: StateCache | undefined): void;
  invalidateStateCache(): void;
}

export type RouteHandler = (ctx: RouteContext) => Promise<boolean> | boolean;

export async function body(request: IncomingMessage, maxBytes = 300_000): Promise<unknown> {
  return readJson(request, maxBytes, false);
}

export async function optionalBody(request: IncomingMessage, maxBytes = 300_000): Promise<unknown> {
  return readJson(request, maxBytes, true);
}

export function rawBody(request: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
  return readBytes(request, maxBytes, '附件过大（上限 10 MB）');
}

async function readBytes(
  request: IncomingMessage,
  maxBytes: number,
  message: string,
): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  // Keep the socket open for the 413 response even if the upload is still in progress.
  for await (const data of request.iterator({ destroyOnReturn: false })) {
    size += data.length;
    if (size > maxBytes) break;
    chunks.push(data);
  }
  if (size > maxBytes) {
    // Drain after the iterator removes its readable listener so keep-alive can continue.
    request.resume();
    throw new HttpError(413, message, 'payload_too_large');
  }
  return Buffer.concat(chunks);
}

async function readJson(
  request: IncomingMessage,
  maxBytes: number,
  optional: boolean,
): Promise<unknown> {
  const text = (await readBytes(request, maxBytes, '请求过大')).toString('utf8');
  if (optional && text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, '请求体不是有效 JSON', 'invalid_json');
  }
}

export function acceptsGzip(request: IncomingMessage): boolean {
  return (
    request.headers['accept-encoding']?.split(',').some((encoding) => {
      const [name, quality] = encoding.trim().split(/\s*;\s*q\s*=\s*/i);
      return name?.toLowerCase() === 'gzip' && (quality === undefined || Number(quality) > 0);
    }) ?? false
  );
}

function notModified(request: IncomingMessage, response: ServerResponse, etag: string): boolean {
  response.setHeader('ETag', etag);
  response.setHeader('Vary', 'Accept-Encoding');
  if (request.headers['if-none-match'] !== etag) return false;
  response.writeHead(304);
  response.end();
  return true;
}

// Returning true lets a route finish with `return json(...)`.
export function json(
  response: ServerResponse,
  status: number,
  data: unknown,
  cached?: StateCache,
): true {
  if (cached && notModified(response.req, response, cached.etag)) return true;
  const body = cached?.body ?? JSON.stringify(data);
  let payload: string | Buffer = body;
  if (acceptsGzip(response.req) && body && Buffer.byteLength(body) > 1024) {
    response.setHeader('Vary', 'Accept-Encoding');
    response.setHeader('Content-Encoding', 'gzip');
    payload = cached ? (cached.gzip ??= gzipSync(body)) : gzipSync(body);
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(payload);
  return true;
}

interface StaticAsset {
  mtimeMs: number;
  content: Buffer;
  etag: string;
  gzip?: Buffer;
}

const staticAssets = new Map<string, StaticAsset>();

export async function serveStaticAsset(
  request: IncomingMessage,
  response: ServerResponse,
  publicDirUrl: URL,
  file: string,
  contentTypes: ReadonlyMap<string, string>,
  cache = staticAssets,
): Promise<void> {
  const url = new URL(file, publicDirUrl);
  const { mtimeMs, size } = await stat(url);
  let asset = cache.get(url.href);
  if (!asset || asset.mtimeMs !== mtimeMs || asset.content.length !== size) {
    const content = await readFile(url);
    // Identity and gzip share a weak validator for the same source bytes.
    const etag = 'W/"' + createHash('sha256').update(content).digest('hex') + '"';
    asset = { mtimeMs, content, etag };
    cache.set(url.href, asset);
  }
  const extension = file.slice(file.lastIndexOf('.') + 1);
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('Content-Type', contentTypes.get(extension) ?? 'application/octet-stream');
  if (notModified(request, response, asset.etag)) return;
  if (
    asset.content.length > 1024 &&
    ['html', 'js', 'css'].includes(extension) &&
    acceptsGzip(request)
  ) {
    response.setHeader('Content-Encoding', 'gzip');
    asset.gzip ??= gzipSync(asset.content);
    response.end(asset.gzip);
  } else {
    response.end(asset.content);
  }
}

export function handleRouteError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    if (!response.writableEnded && !response.destroyed) response.end();
    return;
  }
  if (error instanceof HttpError) {
    json(response, error.status, {
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
    return;
  }
  const message =
    error instanceof z.ZodError
      ? (error.issues[0]?.message ?? '请求参数无效')
      : errorMessage(error);
  json(response, 400, { error: message });
}
