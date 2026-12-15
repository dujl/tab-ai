import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

export async function workspaceDocument(workspace: string, path: string) {
  if (!path || path.includes('\0') || path.length > 4096) throw Error('文件路径无效。');
  const root = await realpath(workspace);
  const requested = isAbsolute(path) ? path : resolve(root, path);
  const file = await realpath(requested);
  const within = relative(root, file);
  if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within))
    throw Error('文件不在此任务的工作目录中。');
  if (
    within.split(sep).some((part) => ['.git', '.ssh', '.tab-ai'].includes(part)) ||
    /^\.env(?:$|[.-])|^(?:token|credentials\.json)$|\.(?:pem|key)$/i.test(basename(file))
  )
    throw Error('此类配置文件不通过文档阅读入口展示。');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const observed = await handle.stat();
    if (!observed.isFile() || observed.size > 1024 * 1024)
      throw Error('只支持读取 1 MB 以内的文本文件。');
    const current = await realpath(requested),
      info = await stat(current);
    const currentWithin = relative(root, current);
    if (
      currentWithin === '..' ||
      currentWithin.startsWith('..' + sep) ||
      isAbsolute(currentWithin) ||
      info.ino !== observed.ino ||
      info.dev !== observed.dev
    )
      throw Error('文件在读取期间发生变化，请重新打开。');
    const bytes = await handle.readFile();
    if (bytes.length > 1024 * 1024 || bytes.includes(0)) throw Error('该文件不适合以文本展示。');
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
