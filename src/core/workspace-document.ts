import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';

export const MAX_TEXT_DOCUMENT_BYTES = 1024 * 1024;
export const MAX_MEDIA_PREVIEW_BYTES = 64 * 1024 * 1024;
export const MAX_RAW_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export type SessionFileSource = 'workspace' | 'session-reference' | 'attachment';
export type SessionFileKind = 'text' | 'image' | 'video' | 'audio' | 'download';

export interface SessionFileDocument {
  kind: SessionFileKind;
  filename: string;
  path: string;
  size: number;
  mime: string;
  source: SessionFileSource;
  downloadable: boolean;
  content?: string;
  reason?: string;
}

export interface SessionFileOptions {
  workspace: string;
  path: string;
  basePath?: string;
  referencedLinks?: ReadonlySet<string>;
  attachmentPaths?: readonly string[];
  attachmentsRoot?: string;
}

export interface OpenedSessionFile {
  handle: FileHandle;
  filename: string;
  path: string;
  size: number;
  mime: string;
  inlineMime?: string;
  kind: SessionFileKind;
  source: SessionFileSource;
}

const SENSITIVE_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.tab-ai',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
]);
const SENSITIVE_BASENAME =
  /^\.env(?:$|[.-])|^(?:token|credentials\.json|state\.sqlite(?:-wal|-shm)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|\.npmrc|\.netrc|\.pypirc|\.git-credentials)$|\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const SENSITIVE_PREFIXES = ['/proc/', '/sys/', '/etc/shadow', '/etc/gshadow', '/etc/sudoers'];

const MEDIA_TYPES = new Map<string, { kind: 'image' | 'video' | 'audio'; mime: string }>([
  ['.png', { kind: 'image', mime: 'image/png' }],
  ['.jpg', { kind: 'image', mime: 'image/jpeg' }],
  ['.jpeg', { kind: 'image', mime: 'image/jpeg' }],
  ['.gif', { kind: 'image', mime: 'image/gif' }],
  ['.webp', { kind: 'image', mime: 'image/webp' }],
  ['.avif', { kind: 'image', mime: 'image/avif' }],
  ['.mp4', { kind: 'video', mime: 'video/mp4' }],
  ['.m4v', { kind: 'video', mime: 'video/mp4' }],
  ['.webm', { kind: 'video', mime: 'video/webm' }],
  ['.mov', { kind: 'video', mime: 'video/quicktime' }],
  ['.mp3', { kind: 'audio', mime: 'audio/mpeg' }],
  ['.wav', { kind: 'audio', mime: 'audio/wav' }],
  ['.ogg', { kind: 'audio', mime: 'audio/ogg' }],
  ['.m4a', { kind: 'audio', mime: 'audio/mp4' }],
  ['.flac', { kind: 'audio', mime: 'audio/flac' }],
]);

const TEXT_MIMES = new Map<string, string>([
  ['.md', 'text/markdown; charset=utf-8'],
  ['.markdown', 'text/markdown; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
]);

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function isSensitivePath(file: string, allowTabAi = false): boolean {
  const normalized = file.replaceAll('\\', '/');
  for (const prefix of SENSITIVE_PREFIXES) {
    if (
      normalized === prefix ||
      normalized.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
    )
      return true;
  }
  const segments = file.split(sep).filter(Boolean);
  if (segments.some((part) => SENSITIVE_SEGMENTS.has(part) && !(allowTabAi && part === '.tab-ai')))
    return true;
  if (SENSITIVE_BASENAME.test(basename(file))) return true;
  return false;
}

function textMime(filename: string): string {
  return TEXT_MIMES.get(extname(filename).toLowerCase()) ?? 'text/plain; charset=utf-8';
}

function mediaInfo(filename: string) {
  return MEDIA_TYPES.get(extname(filename).toLowerCase());
}

export function normalizeLocalLinkDestination(rawHref: string): string | undefined {
  let href = rawHref.trim();
  if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1).trim();
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return undefined;
  let localDestination = href;
  let schemeUri = false;
  try {
    const url = new URL(href);
    if (url.protocol === 'http:' || url.protocol === 'https:') return undefined;
    if (url.protocol === 'file:') {
      if (
        !/^file:\/\/(?:localhost)?\//i.test(href) ||
        /[\\?]/.test(href) ||
        !['', 'localhost'].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.port ||
        (href.includes('#') && !/^#L[1-9]\d*(?:-L?[1-9]\d*)?$/.test(url.hash))
      )
        return undefined;
      const colonLine = /:([1-9]\d*)$/.exec(url.pathname);
      if (url.hash && colonLine) return undefined;
      localDestination = colonLine ? url.pathname.slice(0, colonLine.index) : url.pathname;
      schemeUri = true;
    } else if (url.protocol === 'sandbox:') {
      if (
        !/^sandbox:(?:\/\/)?\/(?!\/)/i.test(href) ||
        /[\\?]/.test(href) ||
        url.hostname ||
        url.username ||
        url.password ||
        url.port ||
        (href.includes('#') && !/^#L[1-9]\d*(?:-L?[1-9]\d*)?$/.test(url.hash))
      )
        return undefined;
      const colonLine = /:([1-9]\d*)$/.exec(url.pathname);
      if (url.hash && colonLine) return undefined;
      localDestination = colonLine ? url.pathname.slice(0, colonLine.index) : url.pathname;
      schemeUri = true;
    }
  } catch {
    // Plain local paths do not parse as URLs.
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(localDestination);
  } catch {
    return undefined;
  }
  const lineMatch = schemeUri
    ? null
    : /(?::([1-9]\d*)|#L([1-9]\d*)(?:-L?([1-9]\d*))?)$/.exec(decoded);
  if (lineMatch) decoded = decoded.slice(0, lineMatch.index);
  if (schemeUri && !/^\/(?!\/)/.test(decoded)) return undefined;
  if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\u0000-\u001f\u007f]/i.test(decoded)) return undefined;
  if (/[?#]/.test(decoded)) return undefined;
  const pathWithDirectory = /^(?:\/(?!\/)|\.\.?\/|[^:/\s]+\/)/.test(decoded);
  const fileName = /^[^:/?#\\]+\.[a-z\d_-]{1,16}$/i.test(decoded);
  if (!pathWithDirectory && !fileName) return undefined;
  return decoded;
}

export function extractLocalFileLinks(text: string): Set<string> {
  const links = new Set<string>();
  const add = (candidate: string) => {
    const normalized = normalizeLocalLinkDestination(candidate);
    if (normalized) links.add(normalized);
  };
  // Scan inline markdown links [label](destination "optional title") linearly.
  for (let i = 0; i < text.length - 2; i++) {
    if (text[i] !== ']' || text[i + 1] !== '(') continue;
    let cursor = i + 2;
    while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t')) cursor++;
    if (cursor >= text.length) break;
    if (text[cursor] === '<') {
      const end = text.indexOf('>', cursor + 1);
      if (end > cursor + 1 && !/[\r\n]/.test(text.slice(cursor + 1, end))) {
        add(text.slice(cursor + 1, end));
        i = end;
      }
      continue;
    }
    let depth = 0;
    let end = cursor;
    while (end < text.length) {
      const ch = text[end]!;
      if (ch === '\\' && end + 1 < text.length) {
        end += 2;
        continue;
      }
      if (ch === '\r' || ch === '\n') break;
      if (ch === '(') depth++;
      else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      } else if ((ch === ' ' || ch === '\t') && depth === 0) break;
      end++;
    }
    if (end > cursor) {
      let closing = end;
      if (text[closing] !== ')') {
        while (closing < text.length && text[closing] !== ')' && text[closing] !== '\n') closing++;
      }
      if (text[closing] === ')') {
        add(text.slice(cursor, end));
        i = closing;
      }
    }
  }
  // Scan reference-style definitions: [id]: destination
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\r\n]+)>|([^\s]+))/.exec(line);
    if (match) add(match[1] ?? match[2] ?? '');
  }
  return links;
}

export function extractSessionEventLinks(event: { type: string; text: string }): Set<string> {
  const links = new Set<string>();
  if (event.type === 'attachment') {
    try {
      const parsed = JSON.parse(event.text) as { path?: unknown };
      if (typeof parsed.path === 'string' && parsed.path) links.add(parsed.path);
    } catch {
      // Ignore malformed attachment event.
    }
    return links;
  }
  if (event.type === 'agent_input') {
    try {
      const parsed = JSON.parse(event.text) as { userText?: unknown; text?: unknown };
      if (typeof parsed.userText === 'string') {
        for (const item of extractLocalFileLinks(parsed.userText)) links.add(item);
      }
      if (typeof parsed.text === 'string') {
        for (const item of extractLocalFileLinks(parsed.text)) links.add(item);
      }
    } catch {
      // Ignore malformed agent_input event.
    }
    return links;
  }
  if (['assistant', 'user', 'response', 'topic_summary_input'].includes(event.type)) {
    for (const item of extractLocalFileLinks(event.text)) links.add(item);
  }
  return links;
}

function normalizeRequestedPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.length > 4096) throw Error('文件路径无效。');
  if (/^(?:file|sandbox):/i.test(rawPath)) {
    const normalized = normalizeLocalLinkDestination(rawPath);
    if (!normalized) throw Error('文件路径无效。');
    return normalized;
  }
  return rawPath;
}

async function safeRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

async function resolveFileForSession(
  options: SessionFileOptions,
  allowNestedBase = true,
): Promise<{
  root: string;
  requested: string;
  file: string;
  source: SessionFileSource;
}> {
  const cleanPath = normalizeRequestedPath(options.path);
  const root = await realpath(options.workspace);
  let baseDir = root;
  let baseAuthorized: { file: string; source: SessionFileSource } | undefined;
  let extraLinks: Set<string> | undefined;

  if (options.basePath && allowNestedBase) {
    const resolvedBase = await resolveFileForSession(
      { ...options, path: options.basePath, basePath: undefined },
      false,
    );
    baseAuthorized = { file: resolvedBase.file, source: resolvedBase.source };
    baseDir = dirname(resolvedBase.file);
    if (resolvedBase.source !== 'workspace') {
      try {
        const handle = await open(
          resolvedBase.file,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const st = await handle.stat();
          if (st.isFile() && st.size <= MAX_TEXT_DOCUMENT_BYTES) {
            const bytes = await handle.readFile();
            if (bytes.length <= MAX_TEXT_DOCUMENT_BYTES && !bytes.includes(0)) {
              const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
              extraLinks = extractLocalFileLinks(text);
            }
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Ignore unreadable base documents when extracting nested links.
      }
    }
  }

  const requested = isAbsolute(cleanPath) ? cleanPath : resolve(baseDir, cleanPath);
  let file: string;
  try {
    file = await realpath(requested);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw Error('文件不存在或已被移除。');
    throw error;
  }

  let source: SessionFileSource | undefined;
  // Stored uploads remain session-scoped even when dataDir is inside the workspace.
  const attachmentsRoot = options.attachmentsRoot
    ? await safeRealpath(options.attachmentsRoot)
    : undefined;
  const storedAttachment = attachmentsRoot && isWithin(attachmentsRoot, file);
  if (!storedAttachment && isWithin(root, file)) {
    source = 'workspace';
  } else {
    for (const candidate of options.attachmentPaths ?? []) {
      const resolvedAttachment = await safeRealpath(candidate);
      if (
        resolvedAttachment &&
        resolvedAttachment === file &&
        (!attachmentsRoot || isWithin(attachmentsRoot, resolvedAttachment))
      ) {
        source = 'attachment';
        break;
      }
    }
    if (storedAttachment && !source) throw Error('附件不属于此会话。');
    // Check explicit links from the session event/report or an already-authorized parent document.
    if (!source) {
      const matchLink = async (link: string, relativeBase?: string): Promise<boolean> => {
        if (!isAbsolute(link)) {
          if (!relativeBase) return false;
          const resolvedLink = resolve(relativeBase, link);
          if (!isWithin(relativeBase, resolvedLink)) return false;
          const candidateReal = await safeRealpath(resolvedLink);
          return !!candidateReal && isWithin(relativeBase, candidateReal) && candidateReal === file;
        }
        if (resolve(link) === resolve(requested)) return true;
        if (basename(link) !== basename(requested) && basename(link) !== basename(file))
          return false;
        const candidateReal = await safeRealpath(link);
        return candidateReal === file;
      };
      for (const link of options.referencedLinks ?? []) {
        if (await matchLink(link)) {
          source = 'session-reference';
          break;
        }
      }
      if (!source && extraLinks && baseAuthorized) {
        const parentDir = dirname(baseAuthorized.file);
        for (const link of extraLinks) {
          if (await matchLink(link, parentDir)) {
            source = 'session-reference';
            break;
          }
        }
      }
    }
  }

  if (!source) throw Error('文件不在此任务的工作目录中。');
  if (isSensitivePath(file, source === 'attachment'))
    throw Error('此类配置文件不通过文档阅读入口展示。');

  return { root, requested, file, source };
}

async function openVerifiedHandle(resolved: {
  root: string;
  requested: string;
  file: string;
  source: SessionFileSource;
}): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle;
  try {
    handle = await open(resolved.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EISDIR')
      throw Error('该链接指向目录，暂不支持直接预览。');
    throw error;
  }
  try {
    const observed = await handle.stat();
    if (observed.isDirectory()) throw Error('该链接指向目录，暂不支持直接预览。');
    if (!observed.isFile()) throw Error('只支持读取普通文件。');
    const current = await realpath(resolved.requested);
    const info = await stat(current);
    if (
      current !== resolved.file ||
      (resolved.source === 'workspace' && !isWithin(resolved.root, current)) ||
      isSensitivePath(current, resolved.source === 'attachment') ||
      info.ino !== observed.ino ||
      info.dev !== observed.dev
    )
      throw Error('文件在读取期间发生变化，请重新打开。');
    return { handle, size: observed.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function inspectSessionFile(
  options: SessionFileOptions,
): Promise<SessionFileDocument> {
  const resolved = await resolveFileForSession(options);
  const { handle, size } = await openVerifiedHandle(resolved);
  const filename = basename(resolved.file);
  try {
    const media = mediaInfo(filename);
    if (media) {
      if (size <= MAX_MEDIA_PREVIEW_BYTES) {
        return {
          kind: media.kind,
          filename,
          path: resolved.file,
          size,
          mime: media.mime,
          source: resolved.source,
          downloadable: true,
        };
      }
      const downloadable = size <= MAX_RAW_DOWNLOAD_BYTES;
      return {
        kind: 'download',
        filename,
        path: resolved.file,
        size,
        mime: 'application/octet-stream',
        source: resolved.source,
        downloadable,
        reason: downloadable
          ? '该媒体文件超过 64 MB 在线预览上限，可下载后查看。'
          : '文件超过 200 MB 网页下载上限，请在本机或终端直接访问该路径。',
      };
    }
    if (size <= MAX_TEXT_DOCUMENT_BYTES) {
      const bytes = await handle.readFile();
      if (bytes.length <= MAX_TEXT_DOCUMENT_BYTES && !bytes.includes(0)) {
        try {
          const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          return {
            kind: 'text',
            filename,
            path: resolved.file,
            size,
            mime: textMime(filename),
            source: resolved.source,
            downloadable: true,
            content,
          };
        } catch {
          // Fall through to binary download card.
        }
      }
      return {
        kind: 'download',
        filename,
        path: resolved.file,
        size,
        mime: 'application/octet-stream',
        source: resolved.source,
        downloadable: true,
        reason: '该文件为二进制文件，不支持直接文本预览，可下载查看。',
      };
    }
    const downloadable = size <= MAX_RAW_DOWNLOAD_BYTES;
    return {
      kind: 'download',
      filename,
      path: resolved.file,
      size,
      mime: 'application/octet-stream',
      source: resolved.source,
      downloadable,
      reason: downloadable
        ? '该文件超过 1 MB 文本在线阅读上限，可下载后查看。'
        : '文件超过 200 MB 网页下载上限，请在本机或终端直接访问该路径。',
    };
  } finally {
    await handle.close();
  }
}

export async function openSessionFileStream(
  options: SessionFileOptions,
): Promise<OpenedSessionFile> {
  const resolved = await resolveFileForSession(options);
  const { handle, size } = await openVerifiedHandle(resolved);
  if (size > MAX_RAW_DOWNLOAD_BYTES) {
    await handle.close();
    throw Error('文件超过 200 MB 网页下载上限，请在本机或终端直接访问该路径。');
  }
  const filename = basename(resolved.file);
  const media = mediaInfo(filename);
  return {
    handle,
    filename,
    path: resolved.file,
    size,
    mime: media ? media.mime : 'application/octet-stream',
    inlineMime: media && size <= MAX_MEDIA_PREVIEW_BYTES ? media.mime : undefined,
    kind: media ? media.kind : 'download',
    source: resolved.source,
  };
}

export async function workspaceDocument(workspace: string, path: string) {
  if (!path || path.includes('\0') || path.length > 4096) throw Error('文件路径无效。');
  const root = await realpath(workspace);
  const requested = isAbsolute(path) ? path : resolve(root, path);
  const file = await realpath(requested);
  if (!isWithin(root, file)) throw Error('文件不在此任务的工作目录中。');
  if (isSensitivePath(file)) throw Error('此类配置文件不通过文档阅读入口展示。');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const observed = await handle.stat();
    if (!observed.isFile() || observed.size > MAX_TEXT_DOCUMENT_BYTES)
      throw Error('只支持读取 1 MB 以内的文本文件。');
    const current = await realpath(requested),
      info = await stat(current);
    if (!isWithin(root, current) || info.ino !== observed.ino || info.dev !== observed.dev)
      throw Error('文件在读取期间发生变化，请重新打开。');
    const bytes = await handle.readFile();
    if (bytes.length > MAX_TEXT_DOCUMENT_BYTES || bytes.includes(0))
      throw Error('该文件不适合以文本展示。');
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw Error('该文件不是 UTF-8 文本。');
    }
    return { filename: basename(file), path: file, content };
  } finally {
    await handle.close();
  }
}

export function isSensitiveWorkspacePath(file: string): boolean {
  return isSensitivePath(file, false);
}
