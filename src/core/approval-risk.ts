import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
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
  version: '1' | '2';
  fingerprint: string;
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
    automatic: !!category && (level === 'low' || level === 'medium'),
    version: '2',
    fingerprint,
  });
  if (!evidence || evidence.agent !== session.agent || !evidence.nativeRequestId)
    return result('unknown', 'missing-evidence', '原生请求身份或完整操作参数不足，需要人工确认。');
  const data = object(evidence.input);
  const command = evidence.command;
  const paths = [...new Set(evidence.paths ?? [])];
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
  try {
    root = canonical(session.workspace);
    const absoluteFiles =
      ['read', 'edit'].includes(evidence.kind) && paths.length > 0 && paths.every(isAbsolute);
    if ((!evidence.cwd || !isAbsolute(evidence.cwd)) && !absoluteFiles)
      return result('unknown', 'missing-cwd', '原生未提供可核验的实际工作目录。');
    cwd = evidence.cwd ? canonical(evidence.cwd) : root;
    if (!statSync(cwd).isDirectory())
      return result('unknown', 'missing-cwd', '实际工作目录不是可核验的目录。');
    if (!inside(cwd, root))
      return result('high', 'workspace-boundary', '实际目录超出本会话工作区，需重新确认影响范围。');
    for (const path of paths) {
      const resolved = canonical(resolve(cwd, path));
      if (!inside(resolved, root) || protectedApprovalPath(resolved))
        return result('high', 'path-boundary', '目标路径越界或落入受保护目录，需要人工确认。');
    }
  } catch {
    return result('unknown', 'unresolved-path', '无法核验实际目录或目标路径。');
  }
  if (evidence.kind === 'command' && command) {
    const assessed = assessCommand(evidence, cwd, root);
    return {
      ...result(assessed.level, assessed.rule, assessed.reason, assessed.category),
      profile: assessed.profile,
    };
  }
  if (evidence.extraPermissions)
    return result(
      'unknown',
      'additional-permissions',
      '本次还申请了额外能力，不能只根据命令摘要自动允许。',
    );
  if (
    evidence.kind === 'read' &&
    paths.some((p) => {
      try {
        return statSync(resolve(cwd, p)).isDirectory();
      } catch {
        return false;
      }
    })
  )
    return result('unknown', 'directory-read', '目录读取范围未限定，需人工确认。');
  if (
    evidence.kind === 'read' &&
    !command &&
    paths.length &&
    !paths.some((p) => /[*?{}\0]/.test(p))
  )
    return result(
      'low',
      'workspace-read',
      '读取当前工作区内已核验的非敏感路径。',
      'workspace-read',
    );
  if (
    evidence.kind === 'edit' &&
    paths.length &&
    paths.length <= 20 &&
    !command &&
    (evidence.agent === 'codex' ||
      evidence.agent === 'traecli' ||
      ['Edit', 'Write', 'MultiEdit'].includes(evidence.tool ?? '') ||
      Object.keys(data).some((k) =>
        /^(?:Replacement|Contents|NewContent|content|new_string|diff|patch)$/i.test(k),
      )) &&
    // Human-readable description metadata contains "script", but is not executable input.
    !Object.keys(data).some(
      (k) => k.toLowerCase() !== 'description' && /command|script|exec/i.test(k),
    )
  )
    return result(
      'medium',
      'workspace-edit',
      '原生结构化文件修改仅涉及当前工作区内的非敏感路径。',
      'workspace-edit',
    );
  return result('unknown', 'unclassified', '当前规则不能可靠判断完整影响，需要人工确认。');
}
