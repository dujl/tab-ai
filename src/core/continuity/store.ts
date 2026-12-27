import type { DatabaseSync } from 'node:sqlite';
import { lifetime } from './types.js';

// Use the caller's connection so grants and task state commit or roll back together.
export class ContinuityStore {
  private readonly read;
  private readonly recent;
  private readonly remove;
  private readonly upsert;
  private readonly expire;
  constructor(
    db: DatabaseSync,
    private readonly changed: () => void = () => {},
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS continuity (
        kind TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL,
        at INTEGER NOT NULL, PRIMARY KEY(kind,key)
      );
      CREATE INDEX IF NOT EXISTS continuity_recent ON continuity(kind,at DESC);
    `);
    this.read = db.prepare('SELECT data FROM continuity WHERE kind=? AND key=?');
    this.recent = db.prepare(
      'SELECT data FROM continuity WHERE kind=? ORDER BY at DESC,rowid DESC LIMIT ?',
    );
    this.remove = db.prepare('DELETE FROM continuity WHERE kind=? AND key=?');
    this.upsert = db.prepare('INSERT OR REPLACE INTO continuity VALUES (?,?,?,?)');
    this.expire = db.prepare('DELETE FROM continuity WHERE kind=? AND at<?');
  }
  get<T>(kind: string, key: string): T | undefined {
    const row = this.read.get(kind, key);
    return row ? (JSON.parse(String(row.data)) as T) : undefined;
  }
  list<T>(kind: string, limit = -1): T[] {
    return this.recent.all(kind, limit).map((row) => JSON.parse(String(row.data)) as T);
  }
  save(kind: string, key: string, data: unknown): void {
    if (data === undefined) return this.delete(kind, key);
    this.upsert.run(kind, key, JSON.stringify(data), Date.now());
    this.changed();
  }
  delete(kind: string, key: string): void {
    this.remove.run(kind, key);
    this.changed();
  }
  prune(kind: string, before: number): void {
    this.expire.run(kind, before);
  }
  pruneExpired(now = Date.now()): void {
    for (const k of [
      'challenge',
      'ticket',
      'form',
      'offer',
      'verification',
      'review',
      'choosing',
      'group-review',
      'lark-creating',
      'lark-topic-menu',
      'lark-append',
    ])
      this.prune(k, now - lifetime);
    this.prune('invitation', now - 86400000);
    for (const k of ['activity', 'notice', 'receipt']) this.prune(k, now - 30 * 86400_000);
  }
}
