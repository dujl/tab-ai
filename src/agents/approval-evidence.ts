import type { ApprovalEvidence } from '../core/approval-risk.js';
import type { AgentKind } from '../core/types.js';
export function approvalEvidence(
  agent: AgentKind,
  nativeRequestId: string,
  kind: ApprovalEvidence['kind'],
  value: unknown,
  toolId?: string,
  tool?: string,
): ApprovalEvidence {
  const input =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const text = (...keys: string[]) =>
    keys.map((k) => input[k]).find((v): v is string => typeof v === 'string' && !!v);
  const changes =
    input.changes && typeof input.changes === 'object' && !Array.isArray(input.changes)
      ? (input.changes as Record<string, unknown>)
      : undefined;
  const path = text('file_path', 'path', 'Path', 'TargetFile');
  const paths = changes ? Object.keys(changes) : path ? [path] : [];
  const entries: Record<string, unknown>[] = [];
  const proposal = Array.isArray(input.changes) ? input.changes : Object.values(changes ?? {});
  for (const value of proposal) {
    if (!value || typeof value !== 'object') continue;
    const change = value as Record<string, unknown>;
    entries.push(change);
    if (Array.isArray(input.changes) && typeof change.path === 'string') paths.push(change.path);
    const kind =
      change.kind && typeof change.kind === 'object'
        ? (change.kind as Record<string, unknown>)
        : {};
    for (const target of [kind.movePath, kind.move_path, change.movePath, change.move_path])
      if (typeof target === 'string') paths.push(target);
  }
  if (Array.isArray(input.locations))
    for (const location of input.locations) {
      const path =
        location && typeof location === 'object'
          ? (location as Record<string, unknown>).path
          : undefined;
      if (typeof path === 'string') paths.push(path);
    }
  const deleting = entries.some((change) => {
    const kind =
      change.kind && typeof change.kind === 'object'
        ? (change.kind as Record<string, unknown>).type
        : change.kind;
    return /delete|remove/i.test(String(kind ?? change.type));
  });
  const incomplete =
    input.changes !== undefined &&
    ((!changes && !Array.isArray(input.changes)) ||
      proposal.length !== entries.length ||
      entries.some((change) => {
        const kind =
          change.kind && typeof change.kind === 'object'
            ? (change.kind as Record<string, unknown>).type
            : change.kind;
        return (
          !['add', 'update', 'delete', 'remove'].includes(String(kind ?? change.type)) ||
          (Array.isArray(input.changes) && typeof change.path !== 'string')
        );
      }));
  return {
    agent,
    nativeRequestId,
    toolId,
    tool,
    kind: input.networkApprovalContext ? 'network' : kind,
    command: text('command', 'CommandLine'),
    cwd: text('cwd', 'Cwd'),
    paths: [...new Set(paths)],
    deletes:
      !!deleting ||
      /delete|remove|unlink|truncate/i.test(String(input.action ?? input.operation ?? '')),
    extraPermissions: !!(input.additionalPermissions || input.grantRoot),
    incomplete,
    input,
  };
}
