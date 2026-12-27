import { type Node, type Snapshot, type Right } from './types.js';
export function under(tree: Snapshot, n: Node, anchor: string) {
  const seen = new Set<string>();
  for (
    let p: Node | undefined = n;
    p && !seen.has(p.s.id);
    p = p.parent ? tree.nodes.get(p.parent) : undefined
  ) {
    if (p.s.id === anchor) return true;
    seen.add(p.s.id);
  }
  return false;
}
export function permits(n: Node, right: Right) {
  return !!n.original || !!(n.grant?.active && n.grant.rights.includes(right));
}
export function requireRight(n: Node, right: Right) {
  if (!permits(n, right)) throw Error('此入口未获该操作权限，请在工作台核对。');
}
export function affectedNodes(tree: Snapshot, n: Node, rows: Node[], children = false) {
  const affected = [...tree.nodes.values()].filter((k) =>
    children
      ? under(tree, k, n.s.id)
      : under(tree, n, k.s.id) && k.t && ['completed', 'review'].includes(k.t.state),
  );
  if (
    affected.some(
      (k) => !rows.some((r) => r.s.id === k.s.id && permits(r, children ? 'control' : 'send')),
    )
  )
    throw Error('操作会影响当前入口范围外的任务，请到工作台核对。');
  return affected;
}
export function find(rows: Node[], key: string) {
  const matches = rows.filter((r) => /^[a-f0-9-]{6,36}$/.test(key) && r.s.id.startsWith(key));
  if (matches.length !== 1) throw Error('找不到唯一的可用节点，请用 /tab work 重新选择。');
  return matches[0]!;
}
