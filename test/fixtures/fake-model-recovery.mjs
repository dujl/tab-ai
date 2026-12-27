#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  appendFileSync(join(process.cwd(), 'trace.jsonl'), line + '\n');
  const none = existsSync(join(process.cwd(), 'no-default'));
  const cross = existsSync(join(process.cwd(), 'cross-provider'));
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  else if (m.method === 'config/read')
    send({
      id: m.id,
      result: {
        config: cross
          ? { model: 'shared-id', model_provider: 'provider-A' }
          : { model: 'bad-model' },
        origins: {
          model: { name: { type: 'user', file: '/native/config.toml' }, version: 'cfg-v1' },
        },
      },
    });
  else if (m.method === 'model/list')
    send({
      id: m.id,
      result: {
        data: none
          ? []
          : [
              {
                model: cross ? 'native-model' : 'good-model',
                ...(cross ? { configName: 'shared-id', modelProviderId: 'provider-B' } : {}),
                isDefault: true,
                displayName: 'Good model',
                supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
                defaultReasoningEffort: 'medium',
              },
            ],
        nextCursor: null,
      },
    });
  else if (m.method === 'thread/resume' && existsSync(join(process.cwd(), 'variant-rejected')))
    send({
      id: m.id,
      error: {
        code: -32602,
        message: 'error resuming thread: model `good-model` does not provide backend variant `max`',
      },
    });
  else if (m.method === 'thread/start' || m.method === 'thread/resume')
    send({ id: m.id, result: { thread: { id: 'native-child', cwd: process.cwd() } } });
  else if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'native-turn' } } });
    send({
      method: 'turn/completed',
      params: {
        threadId: 'native-child',
        turn: {
          id: 'native-turn',
          status: existsSync(join(process.cwd(), 'runtime-error')) ? 'failed' : 'completed',
          ...(existsSync(join(process.cwd(), 'runtime-error'))
            ? {
                error: {
                  message: JSON.stringify({
                    error: {
                      code: 'model_not_found',
                      message:
                        "The 'good-model' model is not supported when using Codex with a ChatGPT account.",
                    },
                  }),
                },
              }
            : {}),
        },
      },
    });
  }
});
