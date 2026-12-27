import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  extractLocalFileLinks,
  inspectSessionFile,
  workspaceDocument,
} from '../src/core/workspace-document.js';
import { createDashboard } from '../src/web/server.js';
import { fixture } from './helpers.js';

test('workspace document reader returns the complete UTF-8 source without changing it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tab-ai-document-'));
  try {
    writeFileSync(join(root, 'README.md'), '# 标题\n\n**验证** [链接](https://example.com)');
    const doc = await workspaceDocument(root, 'README.md');
    assert.equal(doc.filename, 'README.md');
    assert.equal(doc.content, '# 标题\n\n**验证** [链接](https://example.com)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('workspace document reader rejects traversal and symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tab-ai-document-'));
  try {
    mkdirSync(join(root, 'project'));
    writeFileSync(join(root, 'private.txt'), 'private');
    symlinkSync(join(root, 'private.txt'), join(root, 'project', 'escape.txt'));
    await assert.rejects(workspaceDocument(join(root, 'project'), '../private.txt'), /工作目录/);
    await assert.rejects(workspaceDocument(join(root, 'project'), 'escape.txt'), /工作目录/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('workspace document reader rejects binary, oversize and credential files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tab-ai-document-'));
  try {
    writeFileSync(join(root, 'binary.bin'), Buffer.from([1, 0, 2]));
    writeFileSync(join(root, 'large.txt'), 'x'.repeat(1024 * 1024 + 1));
    writeFileSync(join(root, '.env'), 'SECRET=not-for-reader');
    await assert.rejects(workspaceDocument(root, 'binary.bin'), /文本/);
    await assert.rejects(workspaceDocument(root, 'large.txt'), /1 MB/);
    await assert.rejects(workspaceDocument(root, '.env'), /配置文件/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('session file inspector resolves external referenced deliverables, relative nested links, attachments and rejects sensitive files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tab-ai-session-file-'));
  try {
    const workspace = join(root, 'workspace');
    const docsDir = join(workspace, 'docs');
    const external = join(root, 'mnt-data');
    const tabAiDir = join(root, '.tab-ai', 'data');
    const attachmentsRoot = join(tabAiDir, 'attachments');
    const attachmentDir = join(attachmentsRoot, 'scope-1', 'message-1');
    const sshDir = join(root, '.ssh');
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(external, { recursive: true });
    mkdirSync(attachmentDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });

    writeFileSync(join(workspace, 'README.md'), '# Root README');
    writeFileSync(join(docsDir, 'guide.md'), '[Root](../README.md)');
    writeFileSync(join(external, 'samples.csv'), 'id,score\n1,0.99\n');
    writeFileSync(join(external, 'report.md'), '[detail](./detail.json)');
    writeFileSync(join(external, 'detail.json'), '{"ok":true}');
    writeFileSync(join(external, 'unlinked.txt'), 'not referenced');
    writeFileSync(join(external, 'clip.mp4'), Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
    writeFileSync(join(external, 'bundle.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
    writeFileSync(join(external, 'large.log'), 'a'.repeat(1024 * 1024 + 10));
    writeFileSync(join(attachmentDir, '1-attachment-spec.md'), '# Uploaded Spec');
    writeFileSync(join(tabAiDir, 'state.sqlite'), 'SQLite format 3\0');
    writeFileSync(join(sshDir, 'id_rsa'), 'PRIVATE KEY');
    symlinkSync(join(external, 'unlinked.txt'), join(workspace, 'escape.txt'));

    const links = extractLocalFileLinks(
      [
        `[csv](${join(external, 'samples.csv')})`,
        `[report](file://${join(external, 'report.md')}#L1-L2)`,
        `[video](sandbox:${join(external, 'clip.mp4')})`,
        `[zip](${join(external, 'bundle.zip')})`,
        `[log](${join(external, 'large.log')})`,
        `[ssh](${join(sshDir, 'id_rsa')})`,
        `[db](${join(tabAiDir, 'state.sqlite')})`,
        `[escape](escape.txt)`,
      ].join('\n'),
    );

    // External CSV text preview
    const csv = await inspectSessionFile({
      workspace,
      path: join(external, 'samples.csv'),
      referencedLinks: links,
    });
    assert.equal(csv.kind, 'text');
    assert.equal(csv.source, 'session-reference');
    assert.equal(csv.content, 'id,score\n1,0.99\n');

    // External MP4 video preview
    const video = await inspectSessionFile({
      workspace,
      path: join(external, 'clip.mp4'),
      referencedLinks: links,
    });
    assert.equal(video.kind, 'video');
    assert.equal(video.mime, 'video/mp4');
    assert.equal(video.downloadable, true);
    assert.equal(video.content, undefined);

    // External ZIP download-only card
    const zip = await inspectSessionFile({
      workspace,
      path: join(external, 'bundle.zip'),
      referencedLinks: links,
    });
    assert.equal(zip.kind, 'download');
    assert.equal(zip.downloadable, true);

    // Oversize text (> 1 MB) degrades cleanly to downloadable card
    const large = await inspectSessionFile({
      workspace,
      path: join(external, 'large.log'),
      referencedLinks: links,
    });
    assert.equal(large.kind, 'download');
    assert.equal(large.downloadable, true);
    assert.match(large.reason ?? '', /1 MB/);

    // Relative link from opened workspace doc resolves against doc's directory
    const nestedWorkspace = await inspectSessionFile({
      workspace,
      path: '../README.md',
      basePath: join(docsDir, 'guide.md'),
    });
    assert.equal(nestedWorkspace.kind, 'text');
    assert.equal(nestedWorkspace.source, 'workspace');
    assert.equal(nestedWorkspace.content, '# Root README');

    // Relative link inside opened external markdown doc works for linked siblings
    const nestedExternal = await inspectSessionFile({
      workspace,
      path: './detail.json',
      basePath: join(external, 'report.md'),
      referencedLinks: links,
    });
    assert.equal(nestedExternal.kind, 'text');
    assert.equal(nestedExternal.source, 'session-reference');
    assert.equal(nestedExternal.content, '{"ok":true}');

    // Unlinked external sibling is rejected
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: join(external, 'unlinked.txt'),
        referencedLinks: links,
      }),
      /工作目录/,
    );
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: './unlinked.txt',
        basePath: join(external, 'report.md'),
        referencedLinks: links,
      }),
      /工作目录/,
    );

    // Relative symlink inside workspace cannot escape even if mentioned in links
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: 'escape.txt',
        referencedLinks: links,
      }),
      /工作目录/,
    );

    // Recorded session attachment inside .tab-ai/data/attachments is allowed
    const attachment = await inspectSessionFile({
      workspace,
      path: join(attachmentDir, '1-attachment-spec.md'),
      attachmentPaths: [join(attachmentDir, '1-attachment-spec.md')],
      attachmentsRoot,
    });
    assert.equal(attachment.kind, 'text');
    assert.equal(attachment.source, 'attachment');
    assert.equal(attachment.content, '# Uploaded Spec');

    // Sensitive files are ALWAYS rejected even if linked in message
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: join(sshDir, 'id_rsa'),
        referencedLinks: links,
      }),
      /配置文件/,
    );
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: join(tabAiDir, 'state.sqlite'),
        referencedLinks: links,
        attachmentsRoot,
      }),
      /配置文件/,
    );

    // Directories return a clear message
    await assert.rejects(
      inspectSessionFile({
        workspace,
        path: 'docs',
      }),
      /目录/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dashboard document endpoints serve external session-referenced media/downloads safely with Range and CSP', async () => {
  const f = fixture();
  const external = mkdtempSync(join(tmpdir(), 'tab-ai-external-'));
  let server: ReturnType<typeof createDashboard> | undefined;
  try {
    const mp4Path = join(external, '01-comparison.mp4');
    const htmlPath = join(external, 'review.html');
    const secretPath = join(external, '.env');
    const unlinkedPath = join(external, 'secret-unlinked.txt');
    const mp4Bytes = Buffer.from('0123456789abcdef');
    writeFileSync(mp4Path, mp4Bytes);
    writeFileSync(htmlPath, '<h1>hello</h1><script>alert(1)</script>');
    writeFileSync(secretPath, 'API_KEY=123');
    writeFileSync(unlinkedPath, 'nope');

    const created = await f.manager.createDashboardTask({
      key: 'video-dedup',
      title: '实现视频去重功能',
    });
    const other = await f.manager.createDashboardTask({
      key: 'other-task',
      title: '其他任务',
    });
    const sessionId = created.sessionId!;
    const event = f.store.event(
      sessionId,
      'assistant',
      `[01 · 对照视频](${mp4Path}) · [HTML 报告](sandbox:${htmlPath}) · [env](${secretPath})`,
    );

    server = createDashboard(f.manager, 'doc-token');
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: 'Bearer doc-token' };

    // Dashboard page allows blob: for img-src and media-src only
    const pageRes = await fetch(`${base}/work`);
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /img-src 'self' data: blob:/);
    assert.match(csp, /media-src 'self' blob:/);

    // External video metadata succeeds with eventId
    const metaRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document?${new URLSearchParams({
        path: mp4Path,
        eventId: String(event.id),
      })}`,
      { headers },
    );
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { kind: string; mime: string; source: string };
    assert.equal(meta.kind, 'video');
    assert.equal(meta.mime, 'video/mp4');
    assert.equal(meta.source, 'session-reference');

    // Without eventId, external file is still blocked
    const blockedRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document?${new URLSearchParams({
        path: mp4Path,
      })}`,
      { headers },
    );
    assert.equal(blockedRes.status, 400);
    assert.match(((await blockedRes.json()) as { error: string }).error, /工作目录/);

    // Cross-session eventId is blocked
    const crossRes = await fetch(
      `${base}/api/sessions/${other.sessionId}/workspace-document?${new URLSearchParams({
        path: mp4Path,
        eventId: String(event.id),
      })}`,
      { headers },
    );
    assert.equal(crossRes.status, 404);

    // Unlinked external file is blocked even with valid eventId
    const unlinkedRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document?${new URLSearchParams({
        path: unlinkedPath,
        eventId: String(event.id),
      })}`,
      { headers },
    );
    assert.equal(unlinkedRes.status, 400);

    // Sensitive file is blocked even when linked in eventId
    const secretRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document?${new URLSearchParams({
        path: secretPath,
        eventId: String(event.id),
      })}`,
      { headers },
    );
    assert.equal(secretRes.status, 400);
    assert.match(((await secretRes.json()) as { error: string }).error, /配置文件/);

    // Raw video endpoint serves inline video/mp4 and supports HTTP Range requests
    const rangeRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document/raw?${new URLSearchParams({
        path: mp4Path,
        eventId: String(event.id),
      })}`,
      { headers: { ...headers, Range: 'bytes=2-5' } },
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-type'), 'video/mp4');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 2-5/${mp4Bytes.length}`);
    assert.match(rangeRes.headers.get('content-disposition') ?? '', /^inline;/);
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8'), '2345');

    // Explicit download=1 forces attachment + octet-stream
    const dlRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document/raw?${new URLSearchParams({
        path: mp4Path,
        eventId: String(event.id),
        download: '1',
      })}`,
      { headers },
    );
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(
      Buffer.from(await dlRes.arrayBuffer()).toString('utf8'),
      mp4Bytes.toString('utf8'),
    );

    // HTML files are never served inline as text/html
    const htmlRawRes = await fetch(
      `${base}/api/sessions/${sessionId}/workspace-document/raw?${new URLSearchParams({
        path: htmlPath,
        eventId: String(event.id),
      })}`,
      { headers },
    );
    assert.equal(htmlRawRes.status, 200);
    assert.equal(htmlRawRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(htmlRawRes.headers.get('content-disposition') ?? '', /^attachment;/);
    assert.equal(htmlRawRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(htmlRawRes.headers.get('content-security-policy') ?? '', /sandbox/);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(external, { recursive: true, force: true });
    await f.cleanup();
  }
});
