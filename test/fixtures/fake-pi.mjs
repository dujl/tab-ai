#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const workspace = process.cwd();
const extension = option('--extension');
const config = extension
  ? JSON.parse(readFileSync(extension, 'utf8').match(/^const config = (.*);$/m)[1])
  : undefined;
let approval;
const notice = (payload) =>
  emit({
    type: 'extension_ui_request',
    method: 'notify',
    message: config.marker + JSON.stringify(payload),
  });
const sessionFile = option('--session') ?? join(workspace, 'pi-history.jsonl');
const model = { id: 'fixture/model', provider: 'local', name: 'Fixture', reasoning: true };
const usage = { input: 10, output: 3, cacheRead: 5, cacheWrite: 2, totalTokens: 20 };
const emit = (record) => process.stdout.write(JSON.stringify(record) + '\n');
const answer = ({ id, type }, data) =>
  emit({ type: 'response', id, command: type, success: true, data });
function complete(text) {
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: model.provider,
      model: model.id,
      stopReason: 'stop',
      usage,
      content: [{ type: 'text', text }],
    },
  });
  emit({ type: 'agent_end', willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
}

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  appendFileSync(join(workspace, 'rpc-commands.jsonl'), JSON.stringify(command) + '\n');
  switch (command.type) {
    case 'get_state':
      answer(command, {
        sessionFile: args.includes('--no-session') ? undefined : sessionFile,
        model,
        thinkingLevel: option('--thinking') ?? 'medium',
      });
      break;
    case 'get_available_models':
      answer(command, {
        models: [
          model,
          { ...model, provider: 'other', thinkingLevelMap: { minimal: null, max: 'max' } },
        ],
      });
      break;
    case 'get_commands':
      answer(command, { commands: config ? [{ name: config.command, source: 'extension' }] : [] });
      break;
    case 'prompt':
      if (config && command.message === '/' + config.command) {
        notice({ type: 'ready', tools: config.allowedTools, uid: process.geteuid?.() });
        answer(command, { disposition: 'handled' });
        break;
      }
      if (command.message === '/handled') {
        answer(command, { disposition: 'handled' });
        break;
      }
      writeFileSync(sessionFile, command.message);
      emit({ type: 'entry_appended' });
      answer(command, { disposition: 'started' });
      if (command.message === 'stop me') break;
      if (command.message === 'stream-fixture') {
        for (const type of ['toolcall_delta', 'thinking_delta'])
          emit({
            type: 'message_update',
            assistantMessageEvent: { type, delta: 'private thought' },
          });
        complete('Visible result');
        break;
      }
      if (['approve tool', 'deny tool', 'timeout tool'].includes(command.message)) {
        approval = {
          type: 'approval',
          requestId: randomUUID(),
          toolId: 'shell',
          tool: 'bash',
          cwd: workspace,
          nativeId: sessionFile,
          input: {
            command: command.message === 'deny tool' ? 'rm -rf output' : 'printf ok',
            token: 'TEST_SENSITIVE_VALUE',
          },
          expected: command.message === 'approve tool',
        };
        emit({
          type: 'tool_execution_start',
          toolCallId: 'shell',
          toolName: 'bash',
          args: approval.input,
        });
        emit({
          type: 'extension_ui_request',
          id: 'gate',
          method: 'input',
          title: config.marker,
          placeholder: JSON.stringify(approval),
        });
        break;
      }
      if (command.message === 'ask me') {
        emit({ type: 'agent_end', willRetry: true });
        emit({
          type: 'extension_ui_request',
          id: 'confirm-me',
          method: 'confirm',
          title: 'Confirm?',
          message: 'Confirm fixture operation',
        });
      } else {
        complete('第二轮');
      }
      break;
    case 'extension_ui_response':
      if (command.id === 'gate') {
        const allowed = command.value === approval.requestId;
        if (allowed !== approval.expected) process.exit(5);
        notice({ type: 'receipt', requestId: approval.requestId, allowed });
        if (allowed)
          emit({
            type: 'tool_execution_update',
            toolCallId: 'shell',
            toolName: 'bash',
            partialResult: { content: [{ type: 'text', text: 'TOKEN=TEST_SENSITIVE_VALUE' }] },
          });
        emit({
          type: 'tool_execution_end',
          toolCallId: 'shell',
          toolName: 'bash',
          result: allowed
            ? { content: [{ type: 'text', text: 'done' }], details: { exitCode: 0 } }
            : 'blocked',
          isError: !allowed,
          ...(allowed ? { durationMs: 2500 } : {}),
        });
        complete(allowed ? 'executed' : 'blocked');
        break;
      }
      if (command.id !== 'confirm-me' || command.confirmed !== true) process.exit(3);
      emit({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'read',
        args: { path: 'hello' },
      });
      emit({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'read',
        result: 'done',
        isError: false,
      });
      complete('第一\u2028轮');
      break;
    case 'get_session_stats':
      answer(command, {
        tokens: { ...usage, total: 20 },
        contextUsage: { tokens: 19, contextWindow: 1000 },
      });
      break;
    case 'compact':
      answer(command, { tokensBefore: 50, usage });
      break;
    case 'steer':
      answer(command, { disposition: 'queued' });
      break;
    case 'abort':
      answer(command);
      break;
    default:
      process.exit(4);
  }
}
