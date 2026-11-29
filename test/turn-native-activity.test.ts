import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyAdapter } from '../src/agents/agy.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { fixture, incoming } from './helpers.js';

for (const agent of ['agy', 'codex'] as const) {
  test(`${agent} output activity counts current nonempty deltas without exposing thought content`, async () => {
    const f = fixture();
    const path = join(f.dir, `fake-${agent}.mjs`);
    copyFileSync(new URL(`./fixtures/fake-${agent}.mjs`, import.meta.url), path);
    chmodSync(path, 0o755);
    const adapter = agent === 'agy' ? new AgyAdapter(path) : new CodexAdapter(path);
    try {
      const session = f.store.create({ ...incoming('').route, platform: 'local' }, agent, f.dir);
      let activity = 0;
      const texts: string[] = [];
      await adapter.run({
        session,
        text: 'output-activity-fixture',
        signal: AbortSignal.timeout(5000),
        hooks: {
          nativeId(id) {
            session.nativeId = id;
          },
          text(text) {
            texts.push(text);
          },
          activity() {},
          outputActivity() {
            activity++;
          },
          async ask() {
            throw Error('Unexpected approval');
          },
        },
      });
      assert.equal(activity, agent === 'agy' ? 2 : 1);
      assert.deepEqual(texts, ['Visible result']);
    } finally {
      await adapter.close();
      await f.cleanup();
    }
  });
}
