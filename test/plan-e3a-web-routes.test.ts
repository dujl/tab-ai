import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { handleRouteError, HttpError, serveStaticAsset } from '../src/web/http.js';
import { createDashboard } from '../src/web/server.js';
import { fixture } from './helpers.js';

const web = new URL('../src/web/', import.meta.url);

async function listen(t: TestContext, server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port;
}

function dashboard(t: TestContext) {
  const f = fixture();
  t.after(() => f.cleanup());
  return listen(t, createDashboard(f.manager, 'token'));
}

// Fetch decodes gzip automatically. Inspect the wire bytes before decompressing.
async function rawGet(url: string, headers: Record<string, string>) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { headers }, resolve).on('error', reject);
  });
  return { status: response.statusCode, headers: response.headers, bytes: await buffer(response) };
}

test('static assets revalidate with the same SHA-256 ETag across encodings', async (t) => {
  const url = (await dashboard(t)) + '/app.js';
  const first = await rawGet(url, { 'Accept-Encoding': 'gzip;q=0' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-encoding'], undefined);
  assert.equal(first.headers.vary, 'Accept-Encoding');
  assert.equal(first.headers['cache-control'], 'no-cache');
  const etag = first.headers.etag;
  assert.ok(etag);
  assert.equal(
    etag.replace(/^W\//, ''),
    '"' + createHash('sha256').update(first.bytes).digest('hex') + '"',
  );
  const second = await rawGet(url, { 'If-None-Match': etag, 'Accept-Encoding': 'gzip' });
  assert.equal(second.status, 304);
  assert.equal(second.headers.etag, etag);
  assert.equal(second.headers.vary, 'Accept-Encoding');
  assert.equal(second.headers['cache-control'], 'no-cache');
  assert.equal(second.bytes.length, 0);
});

test('gzip preserves text assets byte for byte and leaves PNGs uncompressed', async (t) => {
  const base = await dashboard(t);
  const headers = { 'Accept-Encoding': 'gzip' };
  for (const file of ['app.js', 'style.css', 'index.html']) {
    const result = await rawGet(base + (file === 'index.html' ? '/' : '/' + file), headers);
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(result.bytes), await readFile(new URL('public/' + file, web)));
  }
  const png = await rawGet(base + '/tab-ai.png', headers);
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-encoding'], undefined);
  assert.deepEqual(png.bytes, await readFile(new URL('public/tab-ai.png', web)));
});

test('static cache refreshes gzip and ETag on same-size edits and observes the 1024-byte cutoff', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tab-ai-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = pathToFileURL(dir + '/');
  const file = new URL('test.js', root);
  const types = new Map([['js', 'text/javascript']]);
  const url = await listen(
    t,
    createServer((req, res) => {
      void serveStaticAsset(req, res, root, 'test.js', types).catch((error) =>
        handleRouteError(res, error),
      );
    }),
  );
  const headers = { 'Accept-Encoding': 'gzip' };
  await writeFile(file, 'a'.repeat(1025));
  await utimes(file, 100, 100);
  const first = await rawGet(url, headers);
  assert.equal(gunzipSync(first.bytes).toString(), 'a'.repeat(1025));
  await writeFile(file, 'b'.repeat(1025));
  await utimes(file, 200, 200);
  const edited = await rawGet(url, { ...headers, 'If-None-Match': first.headers.etag! });
  assert.equal(edited.status, 200);
  assert.notEqual(edited.headers.etag, first.headers.etag);
  assert.equal(gunzipSync(edited.bytes).toString(), 'b'.repeat(1025));
  await writeFile(file, 'c'.repeat(1024));
  await utimes(file, 200, 200);
  const small = await rawGet(url, headers);
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.bytes.toString(), 'c'.repeat(1024));
});

test('dashboard rejects oversized and malformed JSON and returns 404 for unknown routes', async (t) => {
  const base = await dashboard(t);
  const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' };
  const post = (body: string) => fetch(base + '/api/sessions', { method: 'POST', headers, body });
  const oversized = await post(JSON.stringify({ text: '大'.repeat(150_000) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: '请求过大', code: 'payload_too_large' });
  const invalid = await post('{');
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: '请求体不是有效 JSON', code: 'invalid_json' });
  const missing = await fetch(base + '/api/unknown', { headers });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not found' });
});

test('handleRouteError preserves HttpError status and optional code', async (t) => {
  const base = await listen(
    t,
    createServer((req, res) => {
      handleRouteError(
        res,
        req.url === '/conflict'
          ? new HttpError(409, 'Conflict', 'conflict')
          : new HttpError(404, 'Missing'),
      );
    }),
  );
  const conflict = await fetch(base + '/conflict');
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'Conflict', code: 'conflict' });
  const missing = await fetch(base + '/missing');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Missing' });
});

test('dashboard server stays under 350 lines with six dedicated route modules', async () => {
  const server = await readFile(new URL('server.ts', web), 'utf8');
  assert.ok(server.trimEnd().split('\n').length < 350);
  for (const name of ['sse', 'setup', 'continuity', 'channels', 'tasks', 'sessions']) {
    assert.ok((await stat(new URL('routes/' + name + '.ts', web))).isFile());
  }
});
