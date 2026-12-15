import { test } from 'node:test';
import assert from 'node:assert/strict';
const module = () => import(new URL('../src/web/public/dashboard.js', import.meta.url).href);

test('tool JSON output is formatted without changing its values', async () => {
  const { readableToolOutput } = await module();
  const value = { tasks: [{ id: 'task-1', title: '视频去重', state: 'waiting' }] };
  const formatted = readableToolOutput(JSON.stringify(value));
  assert.ok(formatted.includes('\n'));
  assert.deepEqual(JSON.parse(formatted), value);
});

test('MCP text-block output displays the readable task data instead of escaped protocol strings', async () => {
  const { readableToolOutput } = await module();
  const value = {
    current: { id: 'task-1', objective: '保留完整目标' },
    tasks: [{ id: 'task-2', state: 'review' }],
  };
  const blocks = [{ type: 'text', text: JSON.stringify(value) }];
  assert.deepEqual(JSON.parse(readableToolOutput(JSON.stringify(blocks))), value);
  assert.deepEqual(
    JSON.parse(readableToolOutput(JSON.stringify({ content: blocks, isError: false }))),
    value,
  );
  assert.match(
    readableToolOutput(
      JSON.stringify({ content: [{ type: 'text', text: 'failed operation' }], isError: true }),
    ),
    /工具返回错误.*failed operation/s,
  );
});

test('tool output with non-text blocks or additional metadata retains all fields', async () => {
  const { readableToolOutput } = await module();
  for (const value of [
    { content: [{ type: 'resource', uri: 'local-resource' }], metadata: { source: 'task' } },
    { content: [{ type: 'text', text: 'plain' }], structuredContent: { tasks: ['a'] } },
    [{ id: 'task-1', title: '任务', state: 'waiting' }],
  ])
    assert.deepEqual(JSON.parse(readableToolOutput(JSON.stringify(value))), value);
});

test('ordinary output remains literal text and raw values remain available for copying', async () => {
  const { readableToolOutput, rawToolText } = await module();
  const literal = '  <script>keep this literal</script>\nline 2  ';
  assert.equal(readableToolOutput(literal), literal);
  assert.equal(rawToolText(literal), literal);
  assert.equal(rawToolText(undefined), '');
  assert.equal(rawToolText(0), '0');
});
