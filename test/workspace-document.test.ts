import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceDocument } from '../src/core/workspace-document.js';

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
