import { statSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { Session } from './types.js';
import { assessCommand } from './approval-command.js';
import {
  canonicalApprovalPath as canonical,
  insideApprovalRoot as inside,
  protectedApprovalPath,
} from './approval-paths.js';

export interface ApprovalEvidence {
  agent: Session['agent'];
  nativeRequestId: string;
  toolId?: string;
  kind: 'command' | 'read' | 'edit' | 'network' | 'unknown';
  command?: string;
  cwd?: string;
  paths?: string[];
  deletes?: boolean;
  extraPermissions?: boolean;
  incomplete?: boolean;
  tool?: string;
  nativeGrantMatched?: boolean;
  requireHuman?: string;
  nativeChildId?: string;
  environmentId?: string;
  // Only set on the host-owned isolated test tool, never decoded from Agent input.
  isolatedRunner?: string;
  // Adapter-owned complete native proposal, never the truncated presentation.
  input?: unknown;
}
export interface ApprovalRisk {
  level: 'low' | 'medium' | 'high' | 'unknown';
  reason: string;
  automatic: boolean;
  category?:
    | 'workspace-read'
    | 'workspace-edit'
    | 'project-test'
    | 'process-inspection'
    | 'local-inspection'
    | 'bounded-commands';
  profile?: {
    id: 'trusted-project-test' | 'local-inspection';
    project?: string;
    permissionScope: 'native-request';
  };
  rule: string;
  version: '1' | '2' | '3';
  scope?: { key: string; label: string };
  targetDigest?: string;
  fingerprint: string;
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
// Only fields with known semantics can accompany a literal command. The
// native parsed actions are display hints, never evidence of a safe command.
const commandFields = new Set([
  'command',
  'cwd',
  'itemId',
  'threadId',
  'turnId',
  'kind',
  'approvalId',
  'commandActions',
  'reason',
  'startedAtMs',
  'availableDecisions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
]);
function hasUnverifiedCommandInput(data: Record<string, unknown>) {
  return (
    Object.entries(data).some(([key, value]) => value != null && !commandFields.has(key)) ||
    (data.kind != null && data.kind !== 'command')
  );
}
// Parse the original command, never a shell-normalized display string. Only a
// single literal operand is supported, with no options that can run other tools.
function literalFileRead(command: string) {
  const match =
    /^\/(?:usr\/)?bin\/(cat|wc -l|(?:head|tail) -n (?:[1-9]\d?|1\d\d|200)) ([a-zA-Z0-9_./][a-zA-Z0-9_./-]*)$/.exec(
      command,
    );
  if (!match || match[0] !== command) return;
  return { path: match[2]!, maxBytes: match[1] === 'cat' ? 65536 : 1048576 };
}

// A new classification is advisory until its exact operation is opted in here.
export function eligibleApproval(risk: ApprovalRisk) {
  if (risk.version !== '3') return false;
  if (risk.level === 'low' && risk.category === 'workspace-read')
    return (
      risk.rule === 'literal-pwd' ||
      risk.rule === 'literal-file-read' ||
      risk.rule === 'workspace-read'
    );
  return (
    risk.level === 'medium' &&
    ((risk.rule === 'workspace-edit' && risk.category === 'workspace-edit') ||
      (risk.rule === 'isolated-test' && risk.category === 'project-test' && !risk.automatic))
  );
}
export function assessApproval(session: Session, evidence?: ApprovalEvidence): ApprovalRisk {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(evidence ?? null))
    .digest('hex');
  const result = (
    level: ApprovalRisk['level'],
    rule: string,
    reason: string,
    category?: ApprovalRisk['category'],
  ): ApprovalRisk => ({
    level,
    rule,
    reason,
    category,
    automatic: false,
    version: '3',
    fingerprint,
  });
  if (!evidence || evidence.agent !== session.agent || !evidence.nativeRequestId)
    return result('unknown', 'missing-evidence', '原生请求身份或完整操作参数不足，需要人工确认。');
  const data = object(evidence.input);
  const scope = (key: unknown, label: string) => ({
    key: createHash('sha256')
      .update(
        JSON.stringify([
          3,
          evidence.agent,
          evidence.nativeChildId,
          evidence.environmentId,
          evidence.agent === 'opencode' ? evidence.tool : undefined,
          evidence.kind,
          key,
        ]),
      )
      .digest('hex'),
    label,
  });
  if (evidence.requireHuman && !evidence.paths?.length)
    return result('unknown', 'human-required', evidence.requireHuman);
  const command = evidence.command;
  const paths = [...new Set(evidence.paths ?? [])];
  const literal = evidence.kind === 'command' && command ? literalFileRead(command) : undefined;
  if (evidence.environmentId != null || (evidence.kind === 'command' && paths.length))
    return result('unknown', 'mixed-context', '目标环境或命令附带的操作需人工核验。');
  if (literal) paths.push(literal.path);
  if (paths.some(protectedApprovalPath))
    return result('high', 'protected-data', '涉及凭据、安全配置或受保护目录，需要人工确认。');
  if (
    evidence.deletes ||
    /(?:^|\b)(?:delete|remove|unlink|truncate)(?:\b|$)/i.test(evidence.tool ?? '')
  )
    return result(
      'high',
      'external-or-destructive',
      '涉及删除、发布、系统权限或其他高影响操作，需要人工确认。',
    );
  if (evidence.kind === 'network')
    return result('high', 'network-boundary', '网络权限或目的地需由用户确认，本次不扩大网络授权。');

  if (evidence.incomplete)
    return result(
      'unknown',
      'incomplete-proposal',
      '原生操作包含尚未适配的修改范围，需要人工确认。',
    );
  if (paths.some((p) => /[*?{}\0]/.test(p)))
    return result('unknown', 'nonliteral-path', '目标包含通配或不可核验的路径，需人工确认。');
  let root: string, cwd: string;
  const parents = new Set<string>();
  const identities: unknown[][] = [];
  try {
    root = canonical(session.workspace);
    const absoluteFiles =
      ['read', 'edit'].includes(evidence.kind) && paths.length > 0 && paths.every(isAbsolute);
    if ((!evidence.cwd || !isAbsolute(evidence.cwd)) && !absoluteFiles)
      return result('unknown', 'missing-cwd', '原生未提供可核验的实际工作目录。');
    if (evidence.cwd && (!isAbsolute(evidence.cwd) || evidence.cwd.split(/[/\\]/).includes('..')))
      return result('unknown', 'ambiguous-cwd', '实际工作目录含不可核验的分量。');
    cwd = evidence.cwd ? canonical(evidence.cwd) : root;
    if (!statSync(cwd).isDirectory())
      return result('unknown', 'missing-cwd', '实际工作目录不是可核验的目录。');
    if (!inside(cwd, root))
      return result('high', 'workspace-boundary', '实际目录超出本会话工作区，需重新确认影响范围。');
    for (const path of paths) {
      if (!path.trim() || /[\x00-\x1f]/.test(path) || path.split(/[/\\]/).includes('..'))
        return result('unknown', 'ambiguous-path', '路径含不可核验的分量。');
      const absolute = resolve(cwd, path);
      const resolved = canonical(absolute);
      if (!inside(resolved, root) || protectedApprovalPath(resolved))
        return result('high', 'path-boundary', '目标路径越界或落入受保护目录，需要人工确认。');
      if (resolved !== absolute || resolved === root)
        return result('unknown', 'indirect-path', '目标包含链接或目录范围，需核对实际对象。');
      const parent = dirname(resolved);
      const dir = statSync(parent);
      if (!dir.isDirectory()) throw Error('Not a directory');
      parents.add(parent);
      let file;
      try {
        file = lstatSync(resolved);
      } catch (error) {
        if (evidence.kind !== 'edit' || (error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw error;
      }
      if (file && (!file.isFile() || file.nlink !== 1))
        return result('unknown', 'nonregular-file', '仅支持已核验的单一常规文件。');
      if (file && evidence.kind === 'edit' && file.mode & 0o111)
        return result('high', 'executable-edit', '修改可执行文件需要人工确认。');
      if (literal && (!file || file.size > literal.maxBytes))
        return result('unknown', 'read-size', '文件超出自动读取的大小限制。');
      identities.push([
        resolved,
        dir.dev,
        dir.ino,
        file?.dev,
        file?.ino,
        file?.size,
        file?.ctimeMs,
      ]);
    }
  } catch {
    return result('unknown', 'unresolved-path', '无法核验实际目录或目标路径。');
  }
  if (evidence.requireHuman) return result('unknown', 'human-required', evidence.requireHuman);
  if (evidence.extraPermissions) {
    if (command && evidence.kind === 'command') {
      const assessed = assessCommand(evidence, cwd, root);
      if (assessed.level === 'high') return result('high', assessed.rule, assessed.reason);
    }
    return result('unknown', 'additional-permissions', '本次还申请了额外权限，需单独确认。');
  }
  const targetDigest = createHash('sha256').update(JSON.stringify(identities)).digest('hex');
  if (evidence.isolatedRunner && evidence.kind === 'command' && !command && cwd === root) {
    return {
      ...result(
        'medium',
        'isolated-test',
        '在禁网临时副本执行清单内的项目代码，测试结果将返回 Agent。',
        'project-test',
      ),
      automatic: false,
      scope: scope([root, evidence.isolatedRunner], '本项目清单内隔离测试，禁网且不写回宿主'),
    };
  }
  if ((literal || command === '/bin/pwd') && hasUnverifiedCommandInput(data))
    return result('unknown', 'mixed-command', '命令附带了无法核验的参数。');
  if (literal && command) {
    if (!['codex', 'traecli'].includes(evidence.agent))
      return result('unknown', 'unverified-tool', '此工具的读取范围尚未核验。');
    return {
      ...result(
        'low',
        'literal-file-read',
        '固定系统工具仅读取一个已核验的工作区普通文件。',
        'workspace-read',
      ),
      automatic: true,
      scope: scope([cwd, command, targetDigest], '仅在当前目录用相同命令读取同一未变更文件'),
      targetDigest,
    };
  }
  if (evidence.kind === 'command' && command) {
    const assessed = assessCommand(evidence, cwd, root);
    const risk = {
      ...result(assessed.level, assessed.rule, assessed.reason, assessed.category),
      profile: assessed.profile,
    };
    if (assessed.rule === 'literal-pwd' && command === '/bin/pwd' && eligibleApproval(risk))
      return { ...risk, automatic: true, scope: scope([cwd, command], '仅在当前目录查询工作路径') };
    if (!assessed.category) return risk;
    return { ...risk, reason: '未核验受限执行环境，需确认本次命令及实际权限。' };
  }
  const directory = [...parents][0];
  const fileScope =
    parents.size === 1 && directory
      ? scope(
          [directory, evidence.kind, identities[0]!.slice(1, 3)],
          (evidence.kind === 'read' ? '读取' : '编辑') +
            ' ' +
            (relative(root, directory) || '.') +
            ' 直属普通文件，不含子目录和受保护文件',
        )
      : undefined;
  if (
    evidence.kind === 'read' &&
    !command &&
    paths.length &&
    !paths.some((p) => /[*?{}\0]/.test(p))
  )
    return {
      targetDigest,
      scope: fileScope,
      ...result('low', 'workspace-read', '读取当前工作区内已核验的非敏感路径。', 'workspace-read'),
      automatic: true,
    };
  if (
    evidence.kind === 'edit' &&
    paths.length &&
    paths.length <= 20 &&
    !command &&
    (evidence.agent === 'codex' ||
      evidence.agent === 'traecli' ||
      ['Edit', 'Write', 'MultiEdit'].includes(evidence.tool ?? '') ||
      (Array.isArray(data.ReplacementChunks) &&
        data.ReplacementChunks.length > 0 &&
        data.ReplacementChunks.every(
          (item) =>
            typeof item?.ReplacementContent === 'string' &&
            Object.keys(item).every((k) =>
              [
                'TargetContent',
                'ReplacementContent',
                'StartLine',
                'EndLine',
                'AllowMultiple',
              ].includes(k),
            ),
        )) ||
      Object.keys(data).some((k) =>
        /^(?:Replacement|ReplacementContent|Contents|NewContent|content|new_string|diff|patch)$/i.test(
          k,
        ),
      )) &&
    // Human-readable description metadata contains "script", but is not executable input.
    !Object.keys(data).some(
      (k) => k.toLowerCase() !== 'description' && /command|script|exec/i.test(k),
    )
  )
    return {
      targetDigest,
      scope: fileScope,
      ...result(
        'medium',
        'workspace-edit',
        '原生结构化文件修改仅涉及当前工作区内的非敏感路径。',
        'workspace-edit',
      ),
      automatic: true,
    };
  return result('unknown', 'unclassified', '当前规则不能可靠判断完整影响，需要人工确认。');
}
