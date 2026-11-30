#!/usr/bin/env node
import readline from 'node:readline';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: message.request_id,
        response: { commands: [], agents: [], models: [] },
      },
    });
  } else if (message.type === 'user') {
    const content = message.message.content;
    const text =
      typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n');
    const approval = text.includes('approval');
    send({ type: 'system', subtype: 'init', session_id: 'native-claude-interaction' });
    send({
      type: 'control_request',
      request_id: 'interaction-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: approval ? 'Bash' : 'AskUserQuestion',
        tool_use_id: 'tool-1',
        input: approval ? { command: 'pwd' } : { questions: [{ question: 'Which scope?' }] },
      },
    });
  } else if (
    message.type === 'control_response' &&
    message.response.request_id === 'interaction-1'
  ) {
    // The native error need not preserve the host callback's type or wording.
    send({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['Native interaction failed'],
      session_id: 'native-claude-interaction',
      num_turns: 1,
    });
  }
}
