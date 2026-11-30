import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, [new URL('./fake-opencode.mjs', import.meta.url).pathname], {
  stdio: ['inherit', 'pipe', 'inherit'],
  env: process.env,
});
writeFileSync(process.env.TEST_OPENCODE_NATIVE_PID, String(child.pid));
// Publish readiness only after the parent has recorded the owned process ID.
child.stdout.pipe(process.stdout);
