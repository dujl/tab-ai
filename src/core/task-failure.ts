import { createHash, randomUUID } from 'node:crypto';
import { AgentPreflightError, errorMessage, type Session } from './types.js';

export interface TaskFailure {
  id: string;
  episodeId: string;
  kind: 'model' | 'auth' | 'transient' | 'interrupted' | 'unknown';
  message: string;
  code?: string;
  model?: string;
  phase: 'preflight' | 'execution';
  effects: 'none' | 'unknown';
  reconciliationRequired?: boolean;
  settingsRevision?: number;
  executionKey: string;
  fingerprint: string;
  stageId?: string;
  nativeId?: string;
  at: number;
  attempts: number;
  nativeTurnId?: string;
  nativeRetries?: number;
}
export interface TaskRecoveryAttempt {
  id: string;
  key: string;
  failureId: string;
  episodeId?: string;
  requestDigest?: string;
  action: 'default-model' | 'model' | 'retry' | 'reconcile';
  state: 'queued' | 'running' | 'succeeded' | 'failed';
  actor: string;
  message: string;
  at: number;
  source?: 'explicit' | 'automatic';
}
export function isModelVariantError(message: string) {
  return /^(?:error resuming thread: )?model `[^`\r\n]+` does not provide backend variant `[^`\r\n]+`$/.test(
    message,
  );
}

export function taskExecutionKey(session: Session): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        session.agent,
        session.workspace,
        session.currentStageId,
        session.settings ?? null,
        session.executionConfig ?? null,
      ]),
    )
    .digest('hex');
}
export function taskFailure(
  session: Session,
  error: unknown,
  hasTools = false,
  previous?: TaskFailure,
): TaskFailure {
  const raw = errorMessage(error);
  let detail: { code?: string; subreason?: string; message?: string } = {};
  try {
    const data = JSON.parse(raw);
    detail = data.error ?? data;
  } catch {
    /* Native non-JSON errors remain available as text. */
  }
  const metadata = error as { code?: string; model?: string; retryCount?: number } | undefined;
  const code = detail.code ?? metadata?.code;
  const message = (detail.message ?? raw).slice(0, 4000);
  const kind =
    code === 'model_not_found' ||
    code === 'unsupported_model_variant' ||
    detail.subreason === 'model_not_in_accessible_catalog' ||
    /model.*(?:not supported|not found|not available)|模型.*(?:不可用|不在)|显式指定的模型/i.test(
      message,
    )
      ? 'model'
      : /auth|unauthorized|permission denied|登录|凭据/i.test(message)
        ? 'auth'
        : /429|rate.?limit|503|ECONNRESET|ETIMEDOUT|temporar|网络|连接超时/i.test(message)
          ? 'transient'
          : /服务正在关闭|已暂停|已取消|已中断|停止|abort/i.test(message)
            ? 'interrupted'
            : 'unknown';
  const model =
    detail.message?.match(/['"]([^'"]+)['"] model/i)?.[1] ??
    metadata?.model ??
    session.settings?.model ??
    session.executionConfig?.model;
  const executionKey = taskExecutionKey(session);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([kind, code, model, message]))
    .digest('hex');
  const same = previous?.fingerprint === fingerprint && previous.executionKey === executionKey;
  return {
    id: same ? previous.id : randomUUID(),
    episodeId: previous?.episodeId ?? randomUUID(),
    kind,
    message,
    ...(code ? { code } : {}),
    ...(model ? { model } : {}),
    phase: error instanceof AgentPreflightError ? 'preflight' : 'execution',
    reconciliationRequired:
      hasTools || (kind === 'unknown' && !(error instanceof AgentPreflightError)),
    effects:
      !hasTools && (error instanceof AgentPreflightError || kind === 'model' || kind === 'auth')
        ? 'none'
        : 'unknown',
    ...(kind === 'model' ? { settingsRevision: session.settingsRevision ?? 0 } : {}),
    executionKey,
    fingerprint,
    stageId: session.currentStageId,
    nativeId: session.nativeId,
    at: Date.now(),
    attempts: same ? previous.attempts + 1 : 1,
    ...(typeof metadata?.retryCount === 'number' ? { nativeRetries: metadata.retryCount } : {}),
  };
}
