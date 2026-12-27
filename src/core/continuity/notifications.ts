import { randomUUID } from 'node:crypto';
import type { Incoming, Interaction } from '../types.js';
import { type Card, type Notice } from './types.js';
import { button, card, title, status, short } from './cards.js';
import type { ContinuityAccess } from './access.js';
import type { ContinuityStore } from './store.js';

type NoticeAccess = Pick<
  ContinuityAccess,
  'links' | 'grants' | 'tree' | 'eligible' | 'active' | 'covers' | 'visible'
>;

export class ContinuityNotifier {
  private draining = false;
  private stopped = false;

  constructor(
    private readonly store: ContinuityStore,
    private readonly access: NoticeAccess,
    private readonly interactions: () => Interaction[],
    private readonly deliver: (target: Incoming, card: Card) => Promise<void>,
  ) {
    // A crash after sending leaves the delivery uncertain. Never replay it.
    for (const n of this.store.list<Notice>('notice')) {
      if (n.state === 'sending') this.store.save('notice', n.id, { ...n, state: 'unconfirmed' });
    }
  }
  notice(sid: string, text: string, request?: string, only?: string, once?: string) {
    const grants = this.access
      .grants()
      .filter(
        (g) =>
          (g.notify || once === g.id) &&
          (!only || only === g.id) &&
          (!request || g.rights.includes('approve')),
      );
    if (!grants.length || this.stopped) return;
    const tree = this.access.tree(),
      n = tree.nodes.get(sid);
    if (!n || !this.access.eligible(n)) return;
    // Only interaction notices carry a stable event ID. Identical text from
    // different turns must still be delivered separately.
    const existing = request
      ? this.store.list<Notice>('notice').filter((a) => a.sid === sid && a.request === request)
      : [];
    for (const g of grants) {
      if (existing.some((a) => a.grant === g.id && a.version === g.version)) continue;
      if (!this.access.covers(tree, g, n) || !this.access.active(tree, g, n)) continue;
      const id = randomUUID();
      this.store.save('notice', id, {
        id,
        sid,
        grant: g.id,
        version: g.version,
        at: Date.now(),
        text,
        request,
        once: g.id === once,
        state: 'pending',
      } satisfies Notice);
    }
    this.kick();
  }
  private drainJob?: Promise<void>;
  kick() {
    if (this.draining || this.stopped) return;
    this.draining = true;
    this.drainJob = Promise.resolve()
      .then(async () => {
        for (;;) {
          if (this.stopped) return;
          const a = this.store
            .list<Notice>('notice')
            .reverse()
            .find((x) => x.state === 'pending');
          if (!a) return;
          const save = (state: Notice['state']) => this.store.save('notice', a.id, { ...a, state });
          const g = this.access
            .grants()
            .find((g) => g.id === a.grant && g.version === a.version && (g.notify || a.once));
          const link = g && this.access.links().find((l) => l.id === g.link);
          const tree = this.access.tree(),
            n = tree.nodes.get(a.sid);
          if (
            !g ||
            !link ||
            !n ||
            !this.access.eligible(n) ||
            !this.access.active(tree, g, n) ||
            !this.access.covers(tree, g, n) ||
            a.at < Date.now() - 86400_000 ||
            (a.request &&
              !this.interactions().some((r) => r.sessionId === a.sid && r.id === a.request))
          ) {
            save('cancelled');
            continue;
          }
          const to: Incoming = { route: link.route, id: a.id, direct: true, text: '' };
          const key = short(this.access.visible(tree, to), n);
          // One attempt per notice. Neither an offline channel nor an uncertain
          // transport result is safe to replay on the next kick.
          save('sending');
          try {
            await this.deliver(
              to,
              card(
                title(n) + ' · ' + status(n) + '\n' + a.text,
                button('打开任务', 'open ' + key),
                button('待我处理', 'pending'),
              ),
            );
            save('sent');
          } catch (e) {
            save(e instanceof Error && e.message === 'offline' ? 'offline' : 'unconfirmed');
          }
        }
      })
      .catch(() => console.error('聊天提醒投递异常，请检查投递记录。'))
      .finally(() => {
        this.draining = false;
      });
  }
  async close() {
    this.stopped = true;
    await this.drainJob;
  }
}
