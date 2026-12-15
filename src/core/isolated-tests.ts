import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { protectedApprovalPath } from './approval-paths.js';
import { redactToolText } from './tool-privacy.js';

const file = z
  .string()
  .max(300)
  .regex(/^(?:[A-Za-z0-9_][A-Za-z0-9_-]*\/)*[A-Za-z0-9_][A-Za-z0-9_-]*\.py$/)
  .refine((name) => !protectedApprovalPath(name));
export const isolatedTestsSchema = z
  .object({
    workspace: z.string().refine(isAbsolute),
    image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    files: z.array(file).min(1).max(500),
    framework: z.enum(['pytest', 'unittest']).default('pytest'),
  })
  .strict();
export type IsolatedTests = z.infer<typeof isolatedTestsSchema>;
export const testSelection = z
  .object({ target: file.optional(), verbose: z.boolean().optional() })
  .strict();
export type TestSelection = z.infer<typeof testSelection>;
const docker = '/usr/bin/docker';
const local = ['--host', 'unix:///var/run/docker.sock'];
const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent' };
const exec = promisify(execFile);

// Only an administrator's exact manifest is copied. No mounts, inherited
// environment, project startup scripts, free-form flags, or caller-selected images.
export async function testSnapshot(config: IsolatedTests, input: TestSelection, workspace: string) {
  const root = await realpath(workspace);
  if (root !== config.workspace || root === '/') throw Error('隔离测试未授权此项目');
  if (input.target && !config.files.includes(input.target)) throw Error('目标不在隔离测试清单');
  if (process.platform !== 'linux') throw Error('隔离测试仅支持 Linux。');
  const files: Record<string, string> = {};
  let size = 0;
  for (const name of config.files) {
    const path = join(root, name);
    if ((await realpath(path)) !== path) throw Error('隔离测试不接受链接');
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024 ||
        (size += stat.size) > 8 * 1024 * 1024 ||
        (await realpath('/proc/self/fd/' + handle.fd)) !== path
      )
        throw Error('测试文件身份或大小不符合要求');
      const content = Buffer.alloc(stat.size + 1);
      if ((await handle.read(content)).bytesRead !== stat.size) throw Error('测试文件已变化');
      files[name] = content.subarray(0, stat.size).toString('base64');
    } finally {
      await handle.close();
    }
  }
  const digest = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const snapshot = JSON.stringify({ files, input, framework: config.framework });
  return { digest, snapshot, hash: createHash('sha256').update(snapshot).digest('hex') };
}

const bootstrap = `import json,sys,base64,pathlib,os,runpy
payload=json.load(sys.stdin)
for name,content in payload["files"].items():
 path=pathlib.Path(name)
 path.parent.mkdir(parents=True,exist_ok=True)
 path.write_bytes(base64.b64decode(content))
opts=payload["input"]
sys.path.insert(0,os.getcwd())
sys.argv=[payload["framework"],"-v" if opts.get("verbose") else "-q"]
if opts.get("target"): sys.argv.append(opts["target"])
runpy.run_module(payload["framework"],run_name="__main__")`;

export async function executeIsolatedTests(
  config: IsolatedTests,
  snapshot: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { stdout } = await exec(
    docker,
    [...local, 'image', 'inspect', '--format', '{{.Id}} {{json .Config.Volumes}}', config.image],
    { env, signal, timeout: 5000 },
  );
  if (stdout.trim() !== config.image + ' null')
    throw Error('本地镜像未核验或声明额外数据卷，已停止');
  const name = 'tab-ai-test-' + randomUUID();
  const args = [
    ...local,
    'run',
    '--name',
    name,
    '--rm',
    '-i',
    '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--cpus=1',
    '--memory=512m',
    '--user=1000:1000',
    '--tmpfs=/work:rw,nosuid,nodev,noexec,size=96m,mode=1777',
    '--workdir=/work',
    '--env=HOME=/work',
    '--env=TMPDIR=/work',
    '--entrypoint=python',
    config.image,
    '-I',
    '-c',
    bootstrap,
  ];
  try {
    return await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      const child = execFile(
        docker,
        args,
        { env, timeout: 120000, signal, maxBuffer: 128 * 1024 },
        (error, out, err) => {
          if (error && (typeof error.code !== 'number' || error.killed || error.code >= 125))
            return reject(Error('隔离测试启动失败、超时或输出超限，未切换宿主执行。'));
          resolve({
            exitCode: Number(error?.code ?? 0),
            output: redactToolText((out + '\n' + err).slice(-12000)),
          });
        },
      );
      child.stdin?.on('error', () => {}).end(snapshot);
    });
  } finally {
    // A disconnected client does not imply the daemon stopped the container.
    await exec(docker, [...local, 'container', 'rm', '-f', name], { env, timeout: 5000 }).catch(
      () => {},
    );
  }
}
