import { statSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, parse, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { Session } from './types.js';
import { assessCommand, detectHighRiskCommand } from './approval-command.js';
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
  nativeScopedRule?: boolean;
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
    | 'directory-read'
    | 'directory-edit'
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
  scope?: { key: string; label: string; directory?: string; ancestors?: string[] };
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
  'CommandLine',
  'cwd',
  'Cwd',
  'itemId',
  'threadId',
  'turnId',
  'kind',
  'environmentId',
  'approvalId',
  'commandActions',
  'description',
  'timeout',
  'reason',
  'startedAtMs',
  'availableDecisions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
]);
export function nonLocalEnvironment(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value !== 'local';
}
export function normalCommandKind(value: unknown): boolean {
  return value == null || value === 'command' || value === 'exec' || value === 'commandExecution';
}
function hasUnverifiedCommandInput(data: Record<string, unknown>) {
  return (
    Object.entries(data).some(([key, value]) => value != null && !commandFields.has(key)) ||
    !normalCommandKind(data.kind) ||
    (data.environmentId != null &&
      (typeof data.environmentId !== 'string' || nonLocalEnvironment(data.environmentId)))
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

export function hasVerifiedWorkspaceSandbox(session: Session): boolean {
  const state = session.nativeApprovalState;
  return (
    state?.verification === 'native-reported' &&
    (state.sandbox === 'workspaceWrite' || state.sandbox === 'readOnly') &&
    state.networkAccess === false
  );
}

// A new classification is advisory until its exact operation is opted in here.
export function eligibleApproval(risk: ApprovalRisk) {
  if (risk.version !== '3') return false;
  if (risk.level === 'low' && risk.category === 'workspace-read')
    return (
      risk.rule === 'literal-pwd' ||
      risk.rule === 'literal-file-read' ||
      risk.rule === 'workspace-read' ||
      risk.rule === 'workspace-read-command'
    );
  if (risk.level === 'low')
    return risk.category === 'process-inspection' && risk.rule === 'process-inspection';
  return (
    risk.level === 'medium' &&
    ((risk.rule === 'workspace-edit' && risk.category === 'workspace-edit') ||
      (['isolated-test', 'trusted-project-test'].includes(risk.rule) &&
        risk.category === 'project-test') ||
      (risk.rule === 'loopback-inspection' && risk.category === 'local-inspection') ||
      (risk.rule === 'bounded-command-batch' && risk.category === 'bounded-commands'))
  );
}
// Outside the workspace the normal rules stay closed. A directory offer is a
// separate, user-issued turn grant, scoped to verified files of one operation.
export function eligibleTurnGrant(risk: ApprovalRisk) {
  return (
    eligibleApproval(risk) ||
    (risk.version === '3' &&
      risk.rule === 'path-boundary' &&
      risk.level === 'high' &&
      !risk.automatic &&
      !!risk.scope?.directory &&
      !!risk.targetDigest &&
      (risk.category === 'directory-read' || risk.category === 'directory-edit'))
  );
}

const fileChangeFields = new Set([
  'threadId',
  'turnId',
  'itemId',
  'approvalId',
  'startedAtMs',
  'reason',
  'availableDecisions',
  'cwd',
  'changes',
]);
const fileReadFields = new Set([
  'file_path',
  'path',
  'Path',
  'TargetFile',
  'AbsolutePath',
  'locations',
  'description',
  'permission',
  'cwd',
  'Cwd',
  'offset',
  'limit',
]);
const fileEditFields = new Set([
  ...fileReadFields,
  'Edits',
  'CodeContent',
  'Target',
  'Append',
  'Content',
  'content',
  'Contents',
  'NewContent',
  'Overwrite',
  'Replacement',
  'ReplacementContent',
  'ReplacementChunks',
  'TargetContent',
  'StartLine',
  'EndLine',
  'AllowMultiple',
  'old_string',
  'new_string',
  'replace_all',
  'diff',
  'patch',
]);

function directoryProposal(evidence: ApprovalEvidence, paths: string[]) {
  const data = object(evidence.input);
  if (data.changes != null) {
    if (
      evidence.kind !== 'edit' ||
      !['codex', 'traecli'].includes(evidence.agent) ||
      Object.keys(data).some((key) => data[key] != null && !fileChangeFields.has(key))
    )
      return false;
    // The native change list is authoritative. Locations, extra roots and
    // incomplete or moved paths may not extend a directory grant.
    const changes = Array.isArray(data.changes)
      ? data.changes.map((item) => object(item).path)
      : Object.keys(object(data.changes));
    return changes.length === paths.length && changes.every((path, i) => path === paths[i]);
  }
  const fields = evidence.kind === 'read' ? fileReadFields : fileEditFields;
  if (
    Object.keys(data).some((key) => data[key] != null && !fields.has(key)) ||
    (data.permission != null && data.permission !== evidence.kind)
  )
    return false;
  const file = data.file_path ?? data.path ?? data.Path ?? data.TargetFile ?? data.AbsolutePath;
  if (paths.length !== 1 || file !== paths[0]) return false;
  return evidence.kind === 'read' || ['agy', 'opencode'].includes(evidence.agent);
}

export function assessApproval(session: Session, evidence?: ApprovalEvidence): ApprovalRisk {
  const risk = assessInWorkspace(session, evidence);
  if (
    risk.rule !== 'path-boundary' ||
    !evidence ||
    !['edit', 'read'].includes(evidence.kind) ||
    evidence.command ||
    evidence.extraPermissions ||
    evidence.requireHuman ||
    evidence.deletes ||
    evidence.incomplete ||
    evidence.isolatedRunner ||
    evidence.environmentId != null ||
    !['traecli', 'codex', 'agy', 'opencode'].includes(evidence.agent)
  )
    return risk;
  const paths = evidence.paths;
  if (!paths?.length || paths.length > 20 || !directoryProposal(evidence, paths)) return risk;
  const directory = dirname(paths[0]!);
  if (
    paths.some(
      (path) =>
        !isAbsolute(path) ||
        path !== resolve(path) ||
        dirname(path) !== directory ||
        /[\p{Cc}\p{Cf}\\]|(?:^|\/)\./u.test(path) ||
        protectedApprovalPath(path, evidence.kind === 'read' ? 'read' : 'write'),
    )
  )
    return risk;
  try {
    const workspace = canonical(session.workspace);
    // Do not offer whole volumes, shared roots, system trees, home roots,
    // ancestors of the workspace, or targets reached through links.
    if (
      inside(directory, workspace) ||
      inside(workspace, directory) ||
      directory === homedir() ||
      dirname(directory) === parse(directory).root ||
      /^\/(?:etc|boot|bin|sbin|lib\d*|usr|dev|proc|sys|run|var|System|Library)(?:\/|$)|^\/(?:Users|home)\/[^/]+$/i.test(
        directory,
      ) ||
      canonical(directory) !== directory
    )
      return risk;
    const parent = statSync(directory);
    if (!parent.isDirectory() || parent.mode & 0o002) return risk;
    // The first pass verified the real cwd. Targets here are all absolute.
    // Reuse the existing regular-file, link, executable and tool checks, and
    // bind the offer to the same parent identity as workspace grants.
    const checked = assessInWorkspace(
      { ...session, workspace: directory },
      { ...evidence, cwd: undefined },
    );
    if (
      !checked.scope ||
      !checked.automatic ||
      !eligibleApproval(checked) ||
      checked.rule !== 'workspace-' + evidence.kind
    )
      return risk;
    const read = evidence.kind === 'read';
    return {
      ...risk,
      reason: '目标在工作目录外。只有明确授予本轮目录权限后，才会复用相同范围的操作。',
      category: read ? 'directory-read' : 'directory-edit',
      targetDigest: checked.targetDigest,
      scope: {
        key: createHash('sha256')
          .update(
            JSON.stringify([
              'directory',
              checked.scope.key,
              parent.dev,
              parent.ino,
              parent.birthtimeMs,
            ]),
          )
          .digest('hex'),
        directory,
        label: (read ? '读取' : '新建或修改') + '「' + directory + '」下的直属普通文件',
      },
    };
  } catch {
    return risk;
  }
}

function assessInWorkspace(session: Session, evidence?: ApprovalEvidence): ApprovalRisk {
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
  const command = evidence.command;
  const paths = [...new Set(evidence.paths ?? [])];
  const literal = evidence.kind === 'command' && command ? literalFileRead(command) : undefined;
  const pathMode = evidence.kind === 'read' || literal ? 'read' : 'write';
  if (evidence.kind === 'command' && command) {
    const detected = detectHighRiskCommand(command);
    if (detected) return result('high', detected.rule, detected.reason);
  }
  if (literal) paths.push(literal.path);
  if (paths.some((path) => protectedApprovalPath(path, pathMode)))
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

  if (evidence.requireHuman && !evidence.paths?.length)
    return result('unknown', 'human-required', evidence.requireHuman);
  if (evidence.environmentId != null || (evidence.kind === 'command' && evidence.paths?.length))
    return result('unknown', 'mixed-context', '目标环境或命令附带的操作需人工核验。');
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
      if (!inside(resolved, root) || protectedApprovalPath(resolved, pathMode))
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
  if (command && hasUnverifiedCommandInput(data))
    return result('unknown', 'mixed-command', '命令附带了无法核验的参数。');
  if (literal && command) {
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
    if (!assessed.category || !eligibleApproval(risk)) return risk;
    if (assessed.level === 'low')
      return {
        ...risk,
        automatic: true,
        scope: scope([cwd, assessed.rule], '在当前工作区执行只读检查命令'),
      };
    const commandScope = scope(
      [root, assessed.rule, assessed.category, assessed.profile?.project ?? ''],
      assessed.category === 'project-test'
        ? '在工作区内运行本项目测试与检查命令'
        : '在工作区内执行受限只读检查命令',
    );
    if (hasVerifiedWorkspaceSandbox(session))
      return { ...risk, automatic: true, scope: commandScope };
    return {
      ...risk,
      scope: commandScope,
      reason: `${assessed.reason} 当前未核验受限沙箱，首次需确认（确认后可选择本会话复用同类操作）。`,
    };
  }
  let fileScope: ApprovalRisk['scope'];
  if (parents.size) {
    let commonDir = [...parents][0]!;
    for (const parent of parents) while (!inside(parent, commonDir)) commonDir = dirname(commonDir);
    const subtree = (dir: string) =>
      scope(
        [root, dir, evidence.kind, 'subtree'],
        (evidence.kind === 'read' ? '读取' : '编辑') +
          '工作区「' +
          (relative(root, dir) || '.') +
          '」及子目录下的普通文件（不含机密与受保护配置）',
      );
    const ancestors: string[] = [];
    for (let dir = commonDir; dir !== root;) {
      dir = dirname(dir);
      ancestors.push(subtree(dir).key);
    }
    fileScope = { ...subtree(commonDir), ancestors };
  }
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
      (evidence.agent === 'pi' && ['edit', 'write'].includes(evidence.tool ?? '')) ||
      (Array.isArray(data.Edits) &&
        data.Edits.length > 0 &&
        data.Edits.every((item) => {
          const edit = object(item);
          return (
            typeof edit.Target === 'string' &&
            typeof edit.Replacement === 'string' &&
            Object.keys(edit).every((key) => key === 'Target' || key === 'Replacement')
          );
        })) ||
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
        /^(?:Replacement|ReplacementContent|Contents|Content|CodeContent|NewContent|content|new_string|diff|patch)$/i.test(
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
