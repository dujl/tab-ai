import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiAdapter } from '../../src/agents/pi.js';
import { NativeTopicRouter } from '../../src/agents/topic-router.js';
import { taskBridge } from '../../src/core/task-bridge.js';
import type { AgentHooks, AgentUsage, ToolActivity } from '../../src/core/types.js';
import { fixture } from '../helpers.js';

const model = 'pi-ci-model';
const providerId = 'tab-ai-test';
const reportTool = 'mcp__tab_ai_tasks__task_report_read';

interface ModelRequest {
  model: string;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}
type Reply = string | { tool: string; args: object };

function mockModel() {
  const replies: ((request: ModelRequest) => Reply)[] = [];
  let calls = 0;
  let failure: unknown;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const input: ModelRequest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(input.model, model);
      const next = replies.shift();
      assert(next, 'Unexpected model request');
      const id = String(++calls);
      const reply = next(input);
      const delta =
        typeof reply === 'string'
          ? { content: reply }
          : {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_' + id,
                  type: 'function',
                  function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
                },
              ],
            };
      const envelope = { id, object: 'chat.completion.chunk', created: 1, model };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(
        'data: ' +
          JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] }) +
          '\n\n',
      );
      response.end(
        'data: ' +
          JSON.stringify({
            ...envelope,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: typeof reply === 'string' ? 'stop' : 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    } catch (error) {
      failure ??= error;
      response.writeHead(400).end('Unexpected mock model request');
    }
  });
  return { replies, server, calls: () => calls, failure: () => failure };
}

const hasContent = (request: ModelRequest, role: string, text: string) =>
  request.messages.some(
    (message) => message.role === role && JSON.stringify(message.content)?.includes(text),
  );

test(
  'native Pi RPC resumes a session, gates tools, and verifies MCP discovery',
  { timeout: 60_000 },
  async (t) => {
    const f = fixture();
    const mock = mockModel();
    try {
      const profile = join(f.dir, 'pi-profile');
      const sessions = join(f.dir, 'pi-sessions');
      await mkdir(profile);
      await mkdir(sessions);
      process.env.PI_CODING_AGENT_DIR = profile;
      process.env.PI_CODING_AGENT_SESSION_DIR = sessions;
      process.env.PI_OFFLINE = '1';
      process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost';

      await new Promise<void>((resolve, reject) => {
        mock.server.once('error', reject);
        mock.server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = mock.server.address() as AddressInfo;
      await writeFile(
        join(profile, 'models.json'),
        JSON.stringify({
          providers: {
            [providerId]: {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: 'openai-completions',
              apiKey: 'test-key',
              models: [{ id: model }],
            },
          },
        }),
      );

      const session = f.store.create(
        { platform: 'local', account: 'test', conversation: 'test', thread: '', sender: 'test' },
        'pi',
        f.dir,
        'Pi CI session instructions',
      );
      session.settings = { model: `${providerId}/${model}`, provider: providerId };
      const reportId = randomUUID();
      let reports = 0;
      const bridge = await taskBridge(
        f.manager.tasks,
        session.id,
        t.signal,
        undefined,
        () => assert.fail('Unexpected topic report'),
        undefined,
        (id) => {
          assert.equal(id, reportId);
          reports++;
          return { summary: 'Pi CI MCP report body' };
        },
      );
      try {
        const command = process.env.PI_CI_COMMAND ?? 'pi';
        const adapter = new PiAdapter(command);
        const tools: ToolActivity[] = [];
        const usage: AgentUsage[] = [];
        const replies: string[] = [];
        const receipts: string[] = [];
        const asked: string[] = [];
        const allowPath = join(f.dir, 'approved.txt');
        const denyPath = join(f.dir, 'denied.txt');
        const allowCommand = 'printf approved > approved.txt';
        const denyCommand = 'printf denied > denied.txt';
        const hooks: AgentHooks = {
          nativeId: (id) => {
            session.nativeId = id;
          },
          text: (value) => replies.push(value),
          activity() {},
          tool: (value) => tools.push(value),
          usage: (value) => usage.push(value),
          approvalResult: (_id, state) => receipts.push(state),
          async ask(request) {
            assert.equal(request.kind, 'approval');
            const command = request.approvalEvidence?.command;
            assert(command === allowCommand || command === denyCommand);
            assert.equal(request.approvalEvidence?.cwd, f.dir);
            await assert.rejects(readFile(command === allowCommand ? allowPath : denyPath), {
              code: 'ENOENT',
            });
            asked.push(command);
            return { allow: command === allowCommand };
          },
        };
        const signal = () => AbortSignal.any([t.signal, AbortSignal.timeout(20_000)]);
        const run = async (text: string) => {
          try {
            await adapter.run({ session, text, hooks, signal: signal(), taskBridge: bridge });
          } catch (error) {
            throw mock.failure() ?? error;
          }
          assert.ifError(mock.failure());
          assert.equal(mock.replies.length, 0, 'All expected model requests occurred');
        };

        assert(
          (await adapter.models(session, signal())).some(
            ({ id }) => id === session.settings?.model,
          ),
        );
        mock.replies.push(
          (request) => {
            assert(request.tools?.some((tool) => tool.function.name === reportTool));
            assert(hasContent(request, 'system', 'Pi CI session instructions'));
            return { tool: reportTool, args: { reportId } };
          },
          (request) => {
            assert(hasContent(request, 'tool', 'Pi CI MCP report body'));
            return 'MCP report received';
          },
        );
        await run('Read the fixture report');
        const nativeId = session.nativeId;
        assert(nativeId);
        assert.equal(reports, 1);
        assert.deepEqual(asked, []);
        assert(tools.some((tool) => tool.name === reportTool && tool.status === 'completed'));
        assert(usage.some((sample) => sample.source === 'pi' && sample.total?.outputTokens));

        mock.replies.push(
          (request) => {
            assert(hasContent(request, 'assistant', 'MCP report received'));
            return { tool: 'bash', args: { command: allowCommand } };
          },
          () => 'Allowed command finished',
        );
        await run('Run the approved fixture command');
        assert.equal(session.nativeId, nativeId);
        assert.equal(await readFile(allowPath, 'utf8'), 'approved');

        mock.replies.push(
          () => ({ tool: 'bash', args: { command: denyCommand } }),
          () => 'Denied command handled',
        );
        await run('Try the denied fixture command');
        await assert.rejects(readFile(denyPath), { code: 'ENOENT' });
        assert.deepEqual(asked, [allowCommand, denyCommand]);
        assert.deepEqual(receipts, [
          'native_submitted',
          'native_accepted',
          'native_submitted',
          'native_accepted',
        ]);
        assert.deepEqual(replies, [
          'MCP report received',
          'Allowed command finished',
          'Denied command handled',
        ]);
        assert(tools.some((tool) => tool.name === 'bash' && tool.status === 'blocked'));

        const calls = mock.calls();
        await writeFile(
          join(profile, 'mcp.json'),
          JSON.stringify({ mcpServers: { tab_ai_tasks: { url: bridge.url, enabled: false } } }),
        );
        await assert.rejects(run('Do not submit after MCP discovery fails'), /MCP 任务工具/);
        assert.equal(mock.calls(), calls);
        assert.doesNotMatch(
          await readFile(nativeId, 'utf8'),
          /Do not submit after MCP discovery fails/,
        );

        const router = new NativeTopicRouter('pi', command, [], { model: session.settings.model });
        try {
          mock.replies.push((request) => {
            assert(!request.tools?.length);
            assert(hasContent(request, 'system', 'JSON Schema'));
            return '{"ok":true}';
          });
          assert.deepEqual(
            await router.generate({}, 'Classify the fixture', { type: 'object' }, signal()),
            { ok: true },
          );
          assert.equal(mock.replies.length, 0);
          assert.ifError(mock.failure());
        } finally {
          await router.close();
        }
      } finally {
        await bridge.close();
      }
    } finally {
      mock.server.closeAllConnections();
      await new Promise<void>((resolve) => mock.server.close(() => resolve()));
      await f.cleanup();
    }
  },
);
