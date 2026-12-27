import { under } from './tree.js';
import { createHash, randomBytes } from 'node:crypto';
import { routeKey, type Incoming, type Route, type ManagementButton } from '../types.js';
import { type Node, type Snapshot, type Ticket, lifetime } from './types.js';
import type { ContinuityStore } from './store.js';
import { button } from './cards.js';
export const code = () => randomBytes(8).toString('hex');
export const hash = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const endpoint = (r: Route) => routeKey({ ...r, thread: '' });
export function fingerprint(tree: Snapshot, n: Node, op: string) {
  const impact = [
    'pause',
    'resume',
    'cancel',
    'claim',
    'child',
    'send',
    'send-once',
    'draft',
    'once',
    'branch',
  ].includes(op);
  return hash([
    n.s.id,
    n.s.route,
    n.s.workspace,
    n.s.currentStageId,
    n.s.settingsRevision,
    n.s.executionRevision,
    n.title,
    n.t?.objective,
    n.owner?.personal?.version,
    n.invitation?.id,
    n.s.agent,
    n.grant?.id,
    n.grant?.version,
    n.grant?.active,
    n.t?.revision,
    n.t?.lastActionAt,
    n.t?.state,
    n.t?.deferred,
    n.t?.progress?.at,
    n.parent,
    impact
      ? [...tree.nodes.values()]
          .filter((k) => under(tree, k, n.s.id) || under(tree, n, k.s.id))
          .map((k) => [k.s.id, k.parent, k.t?.state, k.t?.revision, k.s.status])
          .sort()
      : null,
  ]);
}
export class ContinuityTickets {
  constructor(private readonly store: ContinuityStore) {}
  action(tree: Snapshot, msg: Incoming, n: Node, label: string, op: string, data = '') {
    const token = code(),
      a: Ticket = {
        sid: n.s.id,
        actor: routeKey(msg.route),
        op,
        data,
        expires: Date.now() + lifetime,
        fingerprint: fingerprint(tree, n, op),
      };
    this.store.save('ticket', token, a);
    return button(label, 'confirm ' + token);
  }
  form(
    tree: Snapshot,
    msg: Incoming,
    op: string,
    label: string,
    n?: Node,
    draft?: string,
  ): ManagementButton[] {
    if (msg.route.platform !== 'lark') return [];
    const token = code();
    this.store.save('form', token, {
      sid: n?.s.id ?? '',
      actor: routeKey(msg.route),
      op,
      data: '',
      expires: Date.now() + lifetime,
      fingerprint: n ? fingerprint(tree, n, op) : '',
    } satisfies Ticket);
    return [{ ...button(label, 'compose ' + token), ...(draft ? { draft } : {}) }];
  }
}
