import { MAX_INLINE_TOOL_CHARS, type BlobRef, type BlobStore } from './blob-store.js';
import type { ToolActivity } from './types.js';

const secretKey =
  /(?:api.?key|access.?key(?:.?id)?|token|secret|password|passwd|authorization|cookie|credentials?|private.?key)(?:$|[-_])/i;
const hidden = '[已脱敏]';

function redact(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      hidden,
    )
    .replace(
      /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/:_.=-]+/gi,
      (match) => match.split(/\s/, 1)[0] + ' ' + hidden,
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已脱敏]@')
    .replace(
      /(^|[^\w-])(["']?[\w-]{1,128}["']?)(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}]+)/g,
      (full, prefix: string, key: string, separator: string) =>
        secretKey.test(key.replace(/["']/g, '')) ? prefix + key + separator + hidden : full,
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|(?:ghp|gho|github_pat|xox[baprs])[_-][A-Za-z0-9_-]{10,}|AKIA[A-Z0-9]{16})\b/g,
      hidden,
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, hidden);
}

export function redactToolText(value: unknown, max = 8000): string {
  const text =
    typeof value === 'string'
      ? value
      : (JSON.stringify(
          value,
          (key, entry) => {
            if (secretKey.test(key)) return hidden;
            if (entry && typeof entry === 'object' && ['image', 'audio'].includes(entry.type))
              return { type: entry.type, content: '二进制内容省略' };
            if (typeof entry === 'string')
              return entry.startsWith('data:') ? '[内嵌二进制内容省略]' : redact(entry);
            return entry;
          },
          2,
        ) ?? '');
  const sanitized = typeof value === 'string' ? redact(text) : text;
  return sanitized.length > max ? sanitized.slice(0, max) + '\n…内容已截断' : sanitized;
}

export function sanitizeToolActivity(tool: ToolActivity, max = 8000): ToolActivity {
  return {
    ...tool,
    name: redactToolText(tool.name, 100),
    ...(tool.executionCommand === undefined
      ? {}
      : { executionCommand: redactToolText(tool.executionCommand, max) }),
    ...(tool.input === undefined ? {} : { input: redactToolText(tool.input, max) }),
    ...(tool.output === undefined ? {} : { output: redactToolText(tool.output, max) }),
  };
}

export function toolSummary({
  executionCommand: _executionCommand,
  input: _input,
  output: _output,
  ...summary
}: ToolActivity): ToolActivity {
  return summary;
}

type StoredTool = ToolActivity & { inputBlob?: BlobRef; outputBlob?: BlobRef; runId?: string };

// Native completion messages can omit the input sent with the running event.
export function storedToolActivity(
  event: ToolActivity,
  blobs: BlobStore,
  prior?: StoredTool,
): StoredTool {
  const { input, output, ...metadata } = event;
  const tool: StoredTool = { ...prior, ...sanitizeToolActivity(metadata, MAX_INLINE_TOOL_CHARS) };
  delete tool.runId;
  for (const [key, value] of [
    ['input', input],
    ['output', output],
  ] as const) {
    if (value === undefined) continue;
    const text = redact(value);
    const blobKey = `${key}Blob` as const;
    if (text.length > MAX_INLINE_TOOL_CHARS) {
      tool[blobKey] = blobs.put(text);
      tool[key] = text.slice(0, MAX_INLINE_TOOL_CHARS) + '\n…内容已截断（完整输出已外置）';
    } else {
      delete tool[blobKey];
      tool[key] = text;
    }
  }
  return tool;
}

// Restore only at consumers that need the original content, e.g. JSON change evidence.
export function restoreToolPayload(tool: StoredTool, blobs: BlobStore, maxBytes = Infinity): void {
  for (const key of ['input', 'output'] as const) {
    const blob = tool[`${key}Blob`];
    if (blob?.ref && (blob.bytes ?? Infinity) <= maxBytes)
      tool[key] = blobs.get(blob.ref, maxBytes) ?? tool[key];
  }
}
