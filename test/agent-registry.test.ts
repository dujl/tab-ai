import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { agentEnvironment } from '../src/agents/environment.js';
import { OpenCodeAdapter } from '../src/agents/opencode.js';
import { PiRunExtension } from '../src/agents/pi-extension.js';
import {
  AGENT_DESCRIPTORS,
  agentDescriptor,
  allAgentDescriptors,
  collectStrippedEnvRules,
  resolveAgentAlias,
  type AgentDescriptor,
} from '../src/agents/registry.js';
import { TASK_MCP_SERVER } from '../src/brand.js';
import { approvalModes, manualApprovalPolicy } from '../src/core/approval-policy.js';
import { defaultExecutionPolicyFor } from '../src/core/execution-policy.js';
import { sessionIdentity } from '../src/core/session-identity.js';
import {
  isTaskBridgeToolName,
  taskBridge,
  TASK_BRIDGE_REQUIRED_TOOLS,
  TASK_BRIDGE_TOOL_NAMES,
} from '../src/core/task-bridge.js';
import {
  agentKind,
  agentKinds,
  agentNames,
  clearAdapterState,
  getAdapterState,
  setAdapterState,
  type AgentKind,
  type Session,
} from '../src/core/types.js';
import { fixture, incoming } from './helpers.js';

function localSession(agent: AgentKind): Session {
  return {
    id: 'local',
    agent,
    nativeId: 'native-1',
    workspace: '/work dir',
    routeKey: 'local',
    route: { ...incoming('').route, platform: 'local' },
    createdAt: 0,
    updatedAt: 0,
    status: 'idle',
  };
}

test('each registered adapter supplies its identity, modes, capabilities and resume hints', () => {
  const commands: Record<AgentKind, string> = {
    codex: "codex resume native-1 --cd '/work dir'",
    traecli: "traecli resume native-1 --cd '/work dir'",
    claude: 'claude --resume native-1',
    opencode: 'opencode --session native-1',
    agy: 'agy --resume native-1',
    pi: 'tab-ai native local',
  };
  assert.deepEqual(Object.keys(AGENT_DESCRIPTORS), agentKinds);
  assert.deepEqual(
    allAgentDescriptors().map((d) => d.id),
    agentKinds,
  );
  for (const id of agentKinds) {
    const d = agentDescriptor(id);
    assert.equal(d.id, id);
    assert.equal(d.displayName, agentNames[id]);
    assert.ok(d.aliases.length);
    for (const name of [id, d.displayName, ...d.aliases]) {
      assert.ok(name.trim());
      assert.equal(agentKind(name.toUpperCase()), id);
    }
    assert.ok(d.approvalModes().length);
    assert.deepEqual(approvalModes(id), d.approvalModes());
    assert.equal(manualApprovalPolicy(id), d.manualApprovalPolicy);
    assert.deepEqual(defaultExecutionPolicyFor(id), d.defaultExecutionPolicy);
    assert.equal(Object.keys(d.supports).length, 7);
    assert.ok(Object.values(d.supports).every((flag) => typeof flag === 'boolean'));
    const session = localSession(id);
    assert.equal(d.resumeIdentityLines(session)[0], `本机原生恢复：${commands[id]}`);
    assert.ok(sessionIdentity(session).endsWith(d.resumeIdentityLines(session).join('\n')));
    assert.deepEqual(d.resumeIdentityLines({ ...session, nativeId: undefined }), []);
  }
  assert.equal(agentKind('Trae-X_CLI'), 'traecli');
  assert.equal(agentKind('Pi Coding Agent'), 'pi');
  assert.throws(() => agentKind('not-registered'));
});

test('a seventh descriptor contributes aliases, environment rules, policies and resume formatting', () => {
  const extra: AgentDescriptor<'seventh'> = {
    ...agentDescriptor('opencode'),
    id: 'seventh',
    displayName: 'Seventh',
    aliases: ['demo-cli'],
    envKeysToStrip: ['DEMO_ID'],
    envPrefixesToStrip: ['DEMO_RPC_'],
    mapExecutionNativePolicy: (policy) => (policy?.preset === 'risk' ? 'custom' : undefined),
    mapExecutionSandbox: () => 'read-only',
    mapExecutionReviewer: () => 'user',
    resumeIdentityLines: (s) => [`demo open ${s.nativeId}`],
  };
  const descriptors = [...allAgentDescriptors(), extra];
  const id = resolveAgentAlias('DEMO_cli', descriptors);
  const registered = descriptors.find((d) => d.id === id)!;
  assert.equal(registered, extra);
  assert.equal(resolveAgentAlias('demo-cli'), undefined);
  const { keys, prefixes } = collectStrippedEnvRules(descriptors);
  assert.ok(keys.has('DEMO_ID') && prefixes.includes('DEMO_RPC_'));
  const policy = { version: 1, preset: 'risk', boundary: 'read-only' } as const;
  assert.equal(registered.mapExecutionNativePolicy(policy), 'custom');
  assert.equal(registered.mapExecutionSandbox(policy), 'read-only');
  assert.equal(registered.mapExecutionReviewer(policy), 'user');
  assert.deepEqual(registered.resumeIdentityLines(localSession('codex')), ['demo open native-1']);
});

test('capabilities documentation names every registered agent', () => {
  const doc = readFileSync(new URL('../docs/capabilities.md', import.meta.url), 'utf8');
  for (const { displayName, id } of allAgentDescriptors()) {
    assert.ok(doc.includes(displayName), `Missing ${id} (${displayName}) in docs/capabilities.md`);
  }
});

test('live MCP discovery matches the required and full bridge catalogs exactly', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  for (const full of [false, true]) {
    const bridge = await taskBridge(
      f.manager.tasks,
      'session',
      t.signal,
      undefined,
      () => {},
      undefined,
      undefined,
      full ? async () => {} : undefined,
      full ? f.manager.questions : undefined,
    );
    const client = new Client({ name: 'registry-test', version: '1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(bridge.url), {
          requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
        }),
      );
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      const expected = full ? TASK_BRIDGE_TOOL_NAMES : TASK_BRIDGE_REQUIRED_TOOLS;
      assert.deepEqual(names.sort(), [...expected].sort());
      for (const name of names) {
        assert.ok(isTaskBridgeToolName(`mcp__${TASK_MCP_SERVER}__${name}`));
        assert.ok(isTaskBridgeToolName(name, ''));
        assert.ok(isTaskBridgeToolName('custom:' + name, 'custom:'));
        assert.ok(!isTaskBridgeToolName(name));
        assert.ok(!isTaskBridgeToolName('mcp__foreign__' + name));
        assert.ok(!isTaskBridgeToolName(`mcp__${TASK_MCP_SERVER}__${name}_extra`));
      }
    } finally {
      await client.close();
      await bridge.close();
    }
  }
});

test('Pi requires core discovery and allows the full catalog only with a bridge', () => {
  for (const bridge of [undefined, { url: 'http://127.0.0.1:1234', token: 'test' }]) {
    const source = new PiRunExtension(bridge).source();
    const config = JSON.parse(source.match(/^const config = (.*);$/m)![1]!);
    const { taskToolName } = agentDescriptor('pi');
    assert.deepEqual(
      config.requiredTools,
      bridge ? TASK_BRIDGE_REQUIRED_TOOLS.map(taskToolName) : [],
    );
    assert.deepEqual(config.allowedTools, bridge ? TASK_BRIDGE_TOOL_NAMES.map(taskToolName) : []);
  }
});

test('OpenCode managed bridge permissions match the catalog without a wildcard', async () => {
  const stop = new Error('configuration captured');
  let permissions: Record<string, string> = {};
  const adapter = new OpenCodeAdapter(
    'unused',
    ['OPENCODE_CONFIG_CONTENT'],
    async (_cwd, _signal, env) => {
      permissions = JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission;
      throw stop;
    },
  );
  const session = localSession('opencode');
  session.executionPolicy = { version: 1, preset: 'ask', boundary: 'inherit' };
  await assert.rejects(
    adapter.run({
      session,
      signal: AbortSignal.timeout(2000),
      text: 'test',
      taskBridge: { url: 'http://127.0.0.1:1234', token: 'test' },
      hooks: {
        nativeId() {},
        text() {},
        activity() {},
        async ask() {
          return { allow: false };
        },
      },
    }),
    stop,
  );
  const prefix = `mcp__${TASK_MCP_SERVER}__`;
  assert.deepEqual(
    Object.keys(permissions)
      .filter((key) => key.startsWith(prefix))
      .sort(),
    TASK_BRIDGE_TOOL_NAMES.map((name) => prefix + name).sort(),
  );
  for (const name of TASK_BRIDGE_TOOL_NAMES) assert.equal(permissions[prefix + name], 'allow');
});

test('agent environment removes inherited routing, session and RPC values but keeps native profiles', () => {
  const { keys, prefixes } = collectStrippedEnvRules();
  const removed = [
    ...keys,
    ...prefixes.map((p) => p + 'EXAMPLE'),
    'TAB_AI',
    'TAB_AI_TEST',
    'OPENCODE_SESSION_ID',
    'OPENCODE_SERVER_PASSWORD',
    'OPENCODE_PORT',
    'OPENCODE_PERMISSION',
    'PI_CODING_AGENT_SESSION',
    'PI_SESSION_ID',
    'PI_RPC_SOCKET',
    'TEST_SECRET',
  ];
  const kept = [
    'HOME',
    'PATH',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'PI_CODING_AGENT_SESSION_DIR',
    'CODEX_HOME',
  ];
  const previous = process.env;
  try {
    process.env = Object.fromEntries([...removed, ...kept].map((key) => [key, key]));
    const env = agentEnvironment(['TEST_SECRET']);
    for (const key of removed) assert.equal(env[key], undefined, key);
    for (const key of kept) assert.equal(env[key], key);
    assert.equal(agentEnvironment(['OPENCODE_CONFIG_CONTENT']).OPENCODE_CONFIG_CONTENT, undefined);
    assert.equal(process.env.PI_SESSION_ID, 'PI_SESSION_ID');
  } finally {
    process.env = previous;
  }
});

test('legacy SQLite snapshots migrate per key, with new values taking precedence and clears surviving reload', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  Object.assign(s, {
    codexDeveloperInstructions: 'old',
    codexTaskTools: 'dynamic',
    traecliDeveloperInstructions: 'other',
    traecliTaskTools: 'mcp',
  });
  f.store.save(s);
  const row = f.store.get(s.id)!;
  assert.equal(getAdapterState(row, 'codex', 'developerInstructions'), 'old');
  assert.equal(getAdapterState(row, 'codex', 'taskTools'), 'dynamic');
  assert.equal(getAdapterState(row, 'traecli', 'developerInstructions'), 'other');
  assert.equal(getAdapterState(row, 'traecli', 'taskTools'), 'mcp');
  row.adapterState = { codex: { developerInstructions: 'preferred' } };
  assert.equal(getAdapterState(row, 'codex', 'developerInstructions'), 'preferred');
  setAdapterState(row, 'codex', 'developerInstructions', 'new');
  setAdapterState(row, 'codex', 'taskTools', 'mcp');
  setAdapterState(row, 'pi', 'cursor', { offset: 3 });
  clearAdapterState(row, 'traecli');
  clearAdapterState(row, 'codex', 'taskTools');
  f.store.save(row);
  const db = new DatabaseSync(join(f.config.dataDir, 'state.sqlite'), { readOnly: true });
  try {
    const data = JSON.parse(
      String(db.prepare('SELECT data FROM sessions WHERE id=?').get(s.id)!.data),
    );
    assert.deepEqual(data.adapterState, {
      codex: { developerInstructions: 'new' },
      pi: { cursor: { offset: 3 } },
    });
    for (const key of [
      'codexDeveloperInstructions',
      'codexTaskTools',
      'traecliDeveloperInstructions',
      'traecliTaskTools',
    ])
      assert.ok(!Object.hasOwn(data, key));
  } finally {
    db.close();
  }
  const restored = f.store.get(s.id)!;
  assert.equal(restored.codexDeveloperInstructions, 'new');
  assert.equal(getAdapterState(restored, 'codex', 'taskTools'), undefined);
  clearAdapterState(restored, 'codex');
  clearAdapterState(restored, 'pi', 'cursor');
  assert.equal(restored.adapterState, undefined);
  assert.equal(restored.codexDeveloperInstructions, undefined);
});

test('manager preserves concurrent adapter edits and clears when saving a live turn', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const message = incoming('run');
  const s = f.store.create(message.route, 'codex', f.dir);
  s.adapterState = { codex: { version: 1, old: true, local: true } };
  f.store.save(s);
  f.agent.handler = async ({ session, hooks }) => {
    const concurrent = f.store.get(session.id)!;
    setAdapterState(concurrent, 'codex', 'version', 2);
    setAdapterState(concurrent, 'pi', 'cursor', 10);
    clearAdapterState(concurrent, 'codex', 'old');
    f.store.save(concurrent);
    setAdapterState(session, 'codex', 'taskTools', 'dynamic');
    clearAdapterState(session, 'codex', 'local');
    hooks.nativeId('native');
    hooks.text('done');
  };
  await f.manager.receive(message);
  await f.manager.idle();
  assert.deepEqual(f.store.get(s.id)!.adapterState, {
    codex: { version: 2, taskTools: 'dynamic' },
    pi: { cursor: 10 },
  });
});
