import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appServerApprovalModes } from '../src/agents/approval-capabilities.js';

test('native capability discovery only exposes observed supported modes and strips configured secrets', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tab-ai-schema-test-'));
  const command = join(directory, 'native');
  const previous = process.env.TAB_SCHEMA_TEST_SECRET;
  process.env.TAB_SCHEMA_TEST_SECRET = 'not-for-the-native-probe';
  try {
    writeFileSync(
      command,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.env.TAB_SCHEMA_TEST_SECRET) process.exit(17);
if (process.argv.slice(2, 5).join(' ') !== 'app-server generate-json-schema --out') process.exit(18);
const output = process.argv[5];
fs.mkdirSync(path.join(output, 'v2'));
fs.writeFileSync(path.join(output, 'v2', 'ThreadStartResponse.json'), JSON.stringify({definitions:{
 AskForApproval:{oneOf:[{enum:['on-request','never','unsupported-mode']},{type:'object'}]},
 ApprovalsReviewer:{enum:['user','auto_review']}
}}));
`,
      { mode: 0o700 },
    );
    assert.deepEqual(
      await appServerApprovalModes(command, AbortSignal.timeout(5000), ['TAB_SCHEMA_TEST_SECRET']),
      ['on-request', 'never', 'on-request-auto-review'],
    );
    writeFileSync(command, '#!/usr/bin/env node\nprocess.exit(2)\n', { mode: 0o700 });
    await assert.rejects(appServerApprovalModes(command, AbortSignal.timeout(5000)));
  } finally {
    if (previous === undefined) delete process.env.TAB_SCHEMA_TEST_SECRET;
    else process.env.TAB_SCHEMA_TEST_SECRET = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
