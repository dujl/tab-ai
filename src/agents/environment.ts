import { allAgentDescriptors, collectStrippedEnvRules } from './registry.js';

const { keys, prefixes } = collectStrippedEnvRules();
const nativeConfig = new Set(allAgentDescriptors().flatMap((d) => d.envKeysToPreserve ?? []));

export function agentEnvironment(secretKeys: string[] = []): NodeJS.ProcessEnv {
  const result = { ...process.env };
  for (const key of Object.keys(result)) {
    if (
      key === 'TAB_AI' ||
      key.startsWith('TAB_AI_') ||
      keys.has(key) ||
      (!nativeConfig.has(key) && prefixes.some((prefix) => key.startsWith(prefix))) ||
      secretKeys.includes(key)
    )
      delete result[key];
  }
  return result;
}
