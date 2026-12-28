import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Session } from './types.js';

function canonical(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
export function detectServerWorkspaceConflicts(sessions: Session[]) {
  const writers = sessions
    .filter((s) => s.status === 'running' && s.executionPolicy?.boundary !== 'read-only')
    .map((s) => {
      const path = canonical(s.workspace);
      return { id: s.id, path: path.endsWith(sep) ? path : path + sep };
    });
  const conflicts: Record<
    string,
    { count: number; sessionIds: string[]; overlap: 'same' | 'nested' }
  > = {};
  for (const writer of writers) {
    const group = writers.filter(
      (other) => other.path.startsWith(writer.path) || writer.path.startsWith(other.path),
    );
    if (group.length > 1)
      conflicts[writer.id] = {
        count: group.length,
        sessionIds: group.map((s) => s.id),
        overlap: group.some((s) => s.path !== writer.path) ? 'nested' : 'same',
      };
  }
  return conflicts;
}
