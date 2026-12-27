import { z } from 'zod';
import {
  AgentPreflightError,
  type AgentExecutionConfig,
  type AgentModel,
  type Session,
} from '../core/types.js';
import type { RpcProcess } from './rpc.js';

// TRAE resolves the backend variant before turn/start. A model selected
// here must not inherit a variant belonging to the global default model.
export function traeModelOverrides(session: Session) {
  if (session.agent !== 'traecli' || !session.settings) return undefined;
  return {
    model_backend_variant: '',
    model_reasoning_effort: session.settings.effort ?? 'none',
  };
}

export async function appServerModelConfig(
  rpc: RpcProcess,
  session: Session,
): Promise<AgentExecutionConfig> {
  const value = z
    .object({
      config: z
        .object({ model: z.string().nullish(), model_provider: z.string().nullish() })
        .passthrough(),
      origins: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(await rpc.request('config/read', { cwd: session.workspace, includeLayers: false }));
  const origin = z
    .object({
      name: z.object({ type: z.string(), file: z.string().optional() }),
      version: z.string().optional(),
    })
    .safeParse(value.origins?.model);
  return {
    ...(value.config.model ? { model: value.config.model } : {}),
    ...(value.config.model_provider ? { provider: value.config.model_provider } : {}),
    ...(origin.success
      ? { source: origin.data.name.file ?? origin.data.name.type, version: origin.data.version }
      : {}),
  };
}

export async function appServerModels(
  rpc: RpcProcess,
  provider: string,
  signal: AbortSignal,
): Promise<AgentModel[]> {
  const page = z.object({
    data: z.array(
      z.object({
        model: z.string(),
        configName: z.string().nullish(),
        modelProviderId: z.string().nullish(),
        displayName: z.string(),
        hidden: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        defaultReasoningEffort: z.string().optional(),
        supportedReasoningEfforts: z.array(
          z.object({ reasoningEffort: z.string(), description: z.string() }),
        ),
      }),
    ),
    nextCursor: z.string().nullable().optional(),
  });
  const models: AgentModel[] = [],
    seen = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const result = page.parse(
      await rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }),
    );
    models.push(
      ...result.data
        .filter((m) => !m.hidden)
        .map((m) => ({
          id: provider === 'traecli' ? (m.configName ?? m.model) : m.model,
          ...(provider === 'traecli' && m.modelProviderId ? { provider: m.modelProviderId } : {}),
          label: m.displayName,
          defaultEffort: m.defaultReasoningEffort,
          ...(m.isDefault !== undefined ? { isDefault: m.isDefault } : {}),
          efforts: m.supportedReasoningEfforts.map((e) => ({
            id: e.reasoningEffort,
            label: e.description,
          })),
        })),
    );
    cursor = result.nextCursor ?? undefined;
    if (cursor && (seen.has(cursor) || models.length > 500)) throw Error('模型列表分页异常');
    if (cursor) seen.add(cursor);
  } while (cursor);
  signal.throwIfAborted();
  return models;
}

export function defaultModelSettings(models: AgentModel[], config: AgentExecutionConfig) {
  const model = models.find(
    (m) => m.isDefault && (!config.provider || !m.provider || m.provider === config.provider),
  );
  if (!model)
    throw Object.assign(
      new AgentPreflightError('当前账号没有可用的原生默认模型，请修正模型或登录配置。'),
      { code: 'model_not_found', model: config.model },
    );
  return {
    model: model.id,
    ...(model.provider ? { provider: model.provider } : {}),
    ...(model.defaultEffort && model.efforts.some((e) => e.id === model.defaultEffort)
      ? { effort: model.defaultEffort }
      : model.efforts.length
        ? { effort: model.efforts[0]!.id }
        : {}),
  };
}

export async function preflightAppServerModel(
  rpc: RpcProcess,
  session: Session,
  provider: string,
  signal: AbortSignal,
) {
  const config = await appServerModelConfig(rpc, session);
  signal.throwIfAborted();
  session.executionConfig = config;
  const selected = session.settings?.model ?? config.model;
  if (!selected) return;
  const models = await appServerModels(rpc, provider, signal);
  signal.throwIfAborted();
  if (
    models.some(
      (m) =>
        m.id === selected &&
        (!(session.settings?.provider ?? config.provider) ||
          !m.provider ||
          m.provider === (session.settings?.provider ?? config.provider)),
    )
  )
    return;
  if (session.settings)
    throw Object.assign(
      new AgentPreflightError(
        `显式指定的模型 ${selected} 不在当前账号可用模型目录中，请修正模型后继续。`,
      ),
      { code: 'model_not_found', model: selected },
    );
  const settings = defaultModelSettings(models, config);
  session.settings = settings;
  session.settingsRevision = (session.settingsRevision ?? 0) + 1;
  session.modelFallback = { from: selected, model: settings.model, at: Date.now() };
}
