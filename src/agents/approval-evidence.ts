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
  const path = text('file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath');
  const aliasesConflict = (keys: string[]) =>
    new Set(keys.map((key) => input[key]).filter((value) => value != null)).size > 1;
  let moved = false;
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
      if (target != null) {
        moved = true;
        if (typeof target === 'string') paths.push(target);
      }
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
    extraPermissions: !!(
      input.additionalPermissions ||
      input.grantRoot ||
      input.additional_permissions ||
      input.grant_root ||
      input.networkAccess ||
      input.network_access ||
      input.extra_permissions ||
      input.additionalCapabilities ||
      input.network ||
      input.fileSystem ||
      input.file_system ||
      input.sandbox_permissions ||
      input.sandboxPermissions ||
      input.extraPermissions ||
      input.permissions
    ),
    ...(typeof input.environmentId === 'string' ? { environmentId: input.environmentId } : {}),
    incomplete:
      incomplete ||
      (input.changes !== undefined && !!path && !paths.includes(path)) ||
      (input.locations != null && !Array.isArray(input.locations)) ||
      input.environmentId != null ||
      (kind === 'command' && paths.length > 0) ||
      (kind !== 'command' &&
        [
          'argv',
          'args',
          'shell',
          'env',
          'environment',
          'hooks',
          'postAction',
          'destination',
          'movePath',
          'move_path',
          'rename',
          'paths',
          'files',
        ].some((key) => input[key] != null)) ||
      (kind === 'edit' &&
        entries.some((change) => {
          const detail = typeof change.kind === 'object' && change.kind ? change.kind : {};
          return (
            Object.keys(detail).some((key) => !['type', 'movePath', 'move_path'].includes(key)) ||
            Object.keys(change).some(
              (key) =>
                ![
                  'type',
                  'kind',
                  'path',
                  'diff',
                  'content',
                  'unified_diff',
                  'movePath',
                  'move_path',
                ].includes(key),
            ) ||
            (change.path != null && !Array.isArray(input.changes)) ||
            (change.kind != null && change.type != null)
          );
        })) ||
      (kind !== 'command' &&
        Object.keys(input).some(
          (key) =>
            key.toLowerCase() !== 'description' &&
            /command|script|exec/i.test(key) &&
            input[key] != null,
        )) ||
      (kind === 'edit' && agent === 'agy' && new Set(paths).size !== 1) ||
      aliasesConflict(['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath']) ||
      aliasesConflict(['command', 'CommandLine']) ||
      aliasesConflict(['cwd', 'Cwd']) ||
      !!input.IsDaemon ||
      !!input.run_in_background ||
      !!input.dangerouslyDisableSandbox ||
      (Array.isArray(input.locations) &&
        input.locations.some((l) => !l || typeof l.path !== 'string')) ||
      (input.changes !== undefined && !proposal.length),
    ...(moved ? { requireHuman: '移动或重命名需要确认来源和去向。' } : {}),
    input,
  };
}
