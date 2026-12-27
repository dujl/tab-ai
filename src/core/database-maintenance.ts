import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BlobStore } from './blob-store.js';

const oldTools = `type IN ('agent_tool','tool') AND at < ?
  AND session_id IN (SELECT id FROM sessions WHERE json_extract(data,'$.status')='closed')`;
const oldGrants = 'revoked=1 OR expires_at < ?';

// Maintenance connections never initialize schemas or recover interrupted runs.
export class DatabaseMaintenance {
  protected db: DatabaseSync;
  private file: string;
  readonly blobs: BlobStore;

  constructor(directory: string, options: { readOnly?: boolean; create?: boolean } = {}) {
    this.file = join(directory, 'state.sqlite');
    if (!options.create && !existsSync(this.file)) throw Error('数据库不存在：' + this.file);
    this.db = new DatabaseSync(this.file, { readOnly: options.readOnly ?? false });
    this.db.exec('PRAGMA busy_timeout=5000');
    this.blobs = new BlobStore(directory);
  }

  static sizes(directory: string) {
    const file = join(directory, 'state.sqlite');
    return {
      dbBytes: statSync(file, { throwIfNoEntry: false })?.size ?? 0,
      walBytes: statSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0,
      blobBytes: new BlobStore(directory).stats().bytes,
    };
  }

  dbStats() {
    const tables = this.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'events_fts_%' ORDER BY name",
      )
      .all();
    const tableRows = Object.fromEntries(
      tables.map(({ name }) => {
        const table = String(name).replaceAll('"', '""');
        // Without MATCH an external-content FTS table counts every event, including tools.
        const from =
          table === 'events_fts' ? "events WHERE type IN ('user','assistant')" : `"${table}"`;
        return [name, Number(this.db.prepare(`SELECT count(*) AS n FROM ${from}`).get()!.n)];
      }),
    );
    const events = this.db
      .prepare(
        `
      SELECT type, count(*) AS rows, sum(length(CAST(text AS BLOB))) AS bytes
      FROM events GROUP BY type ORDER BY bytes DESC
    `,
      )
      .all();
    return {
      dbBytes: statSync(this.file).size,
      walBytes: statSync(this.file + '-wal', { throwIfNoEntry: false })?.size ?? 0,
      pageCount: Number(this.db.prepare('PRAGMA page_count').get()!.page_count),
      freePages: Number(this.db.prepare('PRAGMA freelist_count').get()!.freelist_count),
      tableRows,
      events,
    };
  }

  prune({ olderThanDays = 30, dryRun = false }: { olderThanDays?: number; dryRun?: boolean } = {}) {
    if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 1)
      throw Error('清理天数必须是至少 1 天的整数');
    const cutoff = Date.now() - olderThanDays * 86400_000;
    const apply = (table: string, where: string, ...params: number[]) => {
      const target = `FROM ${table} WHERE ${where}`;
      if (dryRun)
        return Number(this.db.prepare('SELECT count(*) AS n ' + target).get(...params)!.n);
      return Number(this.db.prepare('DELETE ' + target).run(...params).changes);
    };
    this.db.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const taskJobs = apply('task_jobs', "state IN ('done','cancelled') AND at < ?", cutoff);
      const noiseEvents = apply(
        'events',
        "type IN ('usage','activity','turn_warning','delivery_error') AND at < ?",
        cutoff,
      );
      const toolEvents = apply('events', oldTools, cutoff);
      // Count scopes that will become orphans in the same way for preview and apply.
      const approvalScopes = apply(
        'approval_scopes',
        `NOT EXISTS (
        SELECT 1 FROM approval_grants WHERE id=grant_id AND NOT (${oldGrants})
      )`,
        cutoff,
      );
      const approvalGrants = apply('approval_grants', oldGrants, cutoff);
      this.db.exec('COMMIT');
      return { cutoff, dryRun, taskJobs, noiseEvents, toolEvents, approvalGrants, approvalScopes };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  pruneBlobs({ cutoff, dryRun }: { cutoff: number; dryRun: boolean }) {
    // A hash can be shared by multiple runs. Protect every retained reference.
    const keep = new Set<string>();
    const refs = this.db.prepare(`
      SELECT json_extract(text,'$.inputBlob.ref') AS input, json_extract(text,'$.outputBlob.ref') AS output
      FROM events WHERE type='agent_tool' AND instr(text,'Blob"') AND json_valid(text)
        AND (? = 0 OR NOT (${oldTools}))
    `);
    for (const { input, output } of refs.iterate(Number(dryRun), cutoff)) {
      if (typeof input === 'string') keep.add(input);
      if (typeof output === 'string') keep.add(output);
    }
    return this.blobs.prune(cutoff, dryRun, keep);
  }

  compact() {
    const checkpoint = () => {
      if (this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)
        throw Error('数据库忙，无法截断 WAL');
    };
    checkpoint();
    const beforeBytes = statSync(this.file).size;
    this.db.exec('VACUUM; PRAGMA optimize');
    checkpoint();
    return { beforeBytes, afterBytes: statSync(this.file).size };
  }

  backupTo(destFile: string) {
    const file = resolve(destFile);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // VACUUM INTO accepts a zero-length file. Reserve it exclusively before writing any data.
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    try {
      this.db.prepare('VACUUM INTO ?').run(file);
    } catch (error) {
      unlinkSync(file);
      throw error;
    }
    return { file, bytes: statSync(file).size };
  }

  close() {
    this.db.close();
  }
}
