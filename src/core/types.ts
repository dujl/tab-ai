export { getAdapterState, setAdapterState, clearAdapterState } from './adapter-state.js';
import {
  AGENT_DESCRIPTORS,
  allAgentDescriptors,
  resolveAgentAlias,
  type AgentKind,
} from '../agents/registry.js';
export type { AgentKind };
import type { ChannelState } from '../channels/lifecycle.js';
import type { GroupPermission } from './group-mode.js';
export type Platform = 'lark' | 'dingtalk' | 'wecom' | 'wechat' | 'local';
export const agentNames = Object.fromEntries(
  allAgentDescriptors().map(({ id, displayName }) => [id, displayName]),
) as { readonly [K in AgentKind]: (typeof AGENT_DESCRIPTORS)[K]['displayName'] };
export const agentKinds = Object.keys(AGENT_DESCRIPTORS) as [AgentKind, ...AgentKind[]];
export function agentKind(name: string): AgentKind {
  const id = resolveAgentAlias(name);
  if (id) return id;
  throw new Error(
    `不支持指定的 Agent「${name}」。可选 ${agentKinds.join(' / ')}；未创建会话，也不会改用默认 Agent。`,
  );
}
export interface Route {
  platform: Platform;
  account: string;
  conversation: string;
  thread: string;
  sender: string;
}
export interface Incoming {
  id: string;
  route: Route;
  text: string;
  receivedAt?: number;
  // Server-issued navigation context; never accepted from transport payloads.
  managementOrigin?: string;
  taskCoordination?: {
    kind: 'review' | 'advance' | 'failure' | 'question';
    title: string;
    taskId?: string;
    revision?: number;
    reportId?: string;
  };
  notifyEntry?: string;
  // Metadata for a historical resource, relative to this request's history snapshot.
  attachmentContext?: { sentAt: number; messagesBefore: number };
  // Transport metadata is used for routing, not automatically injected.
  groupMessage?: { mentioned: boolean };
  replyTo?: string;
  direct?: boolean;
  unresolvedQuote?: boolean;
  quoted?: boolean;
  // Direct reply to a native Lark thread root. Does not clear quoted.
  topicReply?: boolean;
  sessionAnchor?: boolean;
  topicUpdateId?: string;
  topicReportRequested?: boolean;
  ownedTopicRoot?: string;
  attachments?: AttachmentRef[];
  requiresExistingSession?: boolean;
}
export interface AttachmentRef {
  key: string;
  name: string;
  type: 'file' | 'image';
  sourceId?: string;
}
export interface LocalAttachment {
  mime?: string;
  name: string;
  path: string;
  size: number;
  messageId: string;
  key?: string;
}
export interface TaskTemplate {
  id: string;
  name: string;
  workspace?: string;
  agent?: AgentKind;
  settings?: AgentSettings;
  executionPolicy?: import('./execution-policy.js').ExecutionPolicy;
  instructions?: string;
  criteria?: string;
  createdAt: number;
  updatedAt: number;
}

export interface Session {
  worktree?: import('./git-workspace.js').WorktreeMetadata;
  id: string;
  currentStageId?: string;
  executionRevision?: number;
  routeKey: string;
  route: Route;
  agent: AgentKind;
  workspace: string;
  nativeId?: string;
  ownedTopicRoot?: string;
  title?: string;
  titleRevision?: number;
  // Per-session additions, editable only before the first task; never user text.
  instructions?: string;
  channelContext?: {
    conversationType?: 'direct' | 'group';
    botName?: string;
    domain?: 'feishu' | 'lark';
  };
  pendingInitialTask?: string;
  taskId?: string;
  topicReportsPaused?: boolean;
  // Immediate logical parent; platform threads themselves may remain flat.
  parentSessionId?: string;
  creationKey?: string;
  // Group-topic parent used when parentSessionId is absent.
  topicParentId?: string;
  topicObjective?: string;
  topicCriteria?: string;
  topicReport?: {
    revision: number;
    at: number;
    result: import('./topic-control.js').TopicReport;
    reason?: import('./topic-control.js').TopicReportReason;
  };
  topicProgress?: {
    revision: number;
    at: number;
    result: import('./topic-control.js').TopicReport;
  };
  topicCompleted?: boolean;
  pendingAttachments?: LocalAttachment[];
  pendingAttachmentRequest?: {
    text: string;
    at: number;
    options: { messageId: string; key?: string; sourceId?: string; name: string }[];
  };
  adapterState?: Record<string, Record<string, unknown>>;
  /** @deprecated Use getAdapterState and setAdapterState. */
  codexDeveloperInstructions?: string;
  /** @deprecated Use getAdapterState and setAdapterState. */
  codexTaskTools?: 'dynamic' | 'mcp';
  /** @deprecated Use getAdapterState and setAdapterState. */
  traecliDeveloperInstructions?: string;
  /** @deprecated Use getAdapterState and setAdapterState. */
  traecliTaskTools?: 'dynamic' | 'mcp';
  taskToolsEnabled?: boolean;
  taskToolsSchema?: string;
  imEntry?: { state: 'pending' | 'unknown'; detail: string };
  executionPolicy?: import('./execution-policy.js').ExecutionPolicy;
  previousWriteMode?: {
    executionPolicy?: import('./execution-policy.js').ExecutionPolicy;
    approvalPolicy?: string;
  };
  pendingExecutionPolicy?: {
    id: string;
    policy: import('./execution-policy.js').ExecutionPolicy;
    executionKey: string;
    routeKey: string;
  };
  executionPolicyQueueResult?: {
    id: string;
    state: 'applied' | 'failed' | 'superseded';
    message: string;
  };
  approvalPolicy?: string;
  approvalControl?: import('./approval-control.js').ApprovalControl;
  nativeApprovalState?: import('./approval-control.js').NativeApprovalState;
  settings?: AgentSettings;
  settingsRevision?: number;
  pendingSettings?: { id: string; settings: AgentSettings; at: number };
  settingsQueueResult?: { id: string; state: 'applied' | 'failed'; message: string; at: number };
  modelFallback?: { from: string; model: string; at: number };
  executionConfig?: AgentExecutionConfig;
  stopped?: boolean;
  status: 'idle' | 'running' | 'waiting' | 'interrupted' | 'error' | 'detached' | 'closed';
  operation?: 'compact';
  tokenUsage?: NativeUsageSnapshot;
  tokenLedger?: import('./usage-ledger.js').UsageSummary;
  archivedTokenUsage?: import('./usage-ledger.js').ArchivedUsageSummary;
  contextUsageInvalidated?: boolean;
  lastCompactionTokens?: { nativeId: string; before?: number; after?: number; at: number };
  createdAt: number;
  updatedAt: number;
}
export interface Question {
  id: string;
  question: string;
  options?: string[];
  descriptions?: string[];
  multiSelect?: boolean;
  allowOther?: boolean;
  optional?: boolean;
  inputSchema?: import('./mcp-elicitation.js').ElicitationField;
}
export interface Interaction {
  id: string;
  sessionId: string;
  kind: 'approval' | 'question';
  // Set only by the trusted adapter for native command/file approval callbacks.
  approvalRunId?: string;
  approvalOffer?: {
    id: string;
    epoch: number;
    sessionOption?: { id: 'session'; label: string; description: string };
  };
  futureTurnChoice?: { boundary: 'read-only' | 'workspace'; epoch: number };
  approvalEvidence?: import('./approval-risk.js').ApprovalEvidence;
  approvalRisk?: import('./approval-risk.js').ApprovalRisk;
  approvalRuleCount?: number;
  approvalBoundary?: string;
  approvalAutomation?: Extract<
    (typeof AGENT_DESCRIPTORS)[AgentKind],
    { approvalAutomationTag: string }
  >['approvalAutomationTag'];
  title: string;
  detail: string;
  approvalOptions?: {
    id: import('./approval-decisions.js').ApprovalAction;
    label: string;
    description?: string;
  }[];
  approvalContext?: { label: string; description: string };
  approvalSections?: { label: string; value: string }[];
  approvalSummary?: {
    operation: string;
    preview?: { kind: 'command' | 'diff' | 'files'; text: string; truncated?: boolean };
    facts: { label: string; value: string }[];
    caution?: string;
  };
  questions?: Question[];
  elicitation?: { serverName: string; mode: 'form' | 'url'; url?: string };
  mode?: 'async';
  humanOnly?: boolean;
  createdAt: number;
  expiresAt?: number;
}
export interface InteractionDelivery {
  close(status: string): Promise<void>;
}
export type Answer =
  | {
      allow: boolean;
      scope?: 'once' | 'session' | 'auto' | 'class' | 'directory';
      offerId?: string;
      cancel?: boolean;
    }
  | { answers: Record<string, string[]>; action?: 'accept' | 'decline' | 'cancel' };
export interface ToolActivity {
  id: string;
  name: string;
  /** Native command without presentation metadata such as the working directory. */
  executionCommand?: string;
  status:
    | 'running'
    | 'waiting'
    | 'waiting_answer'
    | 'blocked'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'unknown';
  input?: string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
  parentToolId?: string;
}
export interface ToolRunView {
  id: string;
  agent: AgentKind;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  tools: ToolActivity[];
  total: number;
  summaryOnly?: boolean;
}
export interface LiveStreamDelta {
  kind: 'text' | 'reasoning';
  /** Incremental appended chunk. */
  delta?: string;
  /** Cumulative full text snapshot from protocols such as OpenCode. */
  snapshot?: string;
  /** Native message or part ID separating streamed segments. */
  itemId?: string;
}
export interface AgentHooks {
  // A live process does not prove the turn is advancing.
  observeProcess?(alive: () => boolean): void;
  executionConfig?(value: AgentExecutionConfig): void;
  // The input is about to be sent. This is not evidence of native acceptance.
  input?(value: {
    text: string;
    instructions?: string;
    nativeId?: string;
    instructionMode?:
      | 'traecli-developer'
      | 'codex-developer'
      | 'claude-append'
      | 'opencode-system'
      | 'agy-append'
      | 'pi-append';
  }): void;
  inputAccepted?(value: { nativeId?: string; nativeTurnId?: string; evidence: string }): void;
  nativeId(id: string): void;
  streamDelta?(chunk: LiveStreamDelta): void;
  text(text: string): void;
  activity(text: string): void;
  // Content-bearing native output, including buffered text/thought deltas.
  // Does not persist private reasoning or count transport keepalives as work.
  outputActivity?(): void;
  approvalState?(
    state: Omit<import('./approval-control.js').NativeApprovalState, 'at' | 'stageId'>,
  ): void;
  approvalResult?(
    nativeRequestId: string,
    state: 'native_submitted' | 'native_accepted' | 'native_unconfirmed',
  ): void;
  usage?(value: AgentUsage): void;
  tool?(event: ToolActivity): void;
  plan?(value: AgentPlan): void;
  capabilities?(value: { plans: boolean }): void;
  ask(
    request: Omit<Interaction, 'id' | 'sessionId' | 'createdAt'>,
    signal: AbortSignal,
  ): Promise<Answer>;
  askAsync?(request: Omit<Interaction, 'id' | 'sessionId' | 'createdAt'>): void;
}
export interface AgentPlan {
  source: AgentKind;
  nativeTurnId?: string;
  explanation?: string;
  steps: {
    id?: string;
    text: string;
    status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  }[];
}
export interface AgentRun {
  session: Session;
  text: string;
  signal: AbortSignal;
  hooks: AgentHooks;
  taskBridge?: {
    url: string;
    token: string;
    discoveryProbe?: () => { id: string; seen(): boolean; close(): void };
  };
  priorPlan?: AgentPlan;
}
export class AgentPreflightError extends Error {}
export interface AgentAdapter {
  historicalUsage?(session: Session): NativeUsageSnapshot | undefined;
  supportsPlans?: boolean;
  requiresPlanDiscovery?: boolean;
  release?(sessionId: string): Promise<void>;
  close?(): Promise<void>;
  supportsWorkspaceSwitch?: boolean;
  run(input: AgentRun): Promise<void>;
  resumeCommand(session: Session): string[];
  approvalModes?(session: Session, signal: AbortSignal): Promise<string[]>;
  executionCapabilities?(
    session: Session,
    signal: AbortSignal,
  ): Promise<import('./execution-policy.js').ExecutionCapabilities>;
  models?(session: Session, signal: AbortSignal): Promise<AgentModel[]>;
  executionConfig?(session: Session, signal: AbortSignal): Promise<AgentExecutionConfig>;
  // Return false only when not delivered. Throw if delivery is uncertain.
  steer?(session: Session, text: string, signal: AbortSignal): Promise<boolean>;
  compact?(session: Session, signal: AbortSignal): Promise<CompactionResult>;
  loops?(session: Session, signal: AbortSignal): Promise<NativeLoop[]>;
  stopLoop?(session: Session, id: string, signal: AbortSignal): Promise<{ wasActive: boolean }>;
}
export interface NativeUsageSnapshot {
  nativeId: string;
  at: number;
  value: AgentUsage;
  origin?: 'native-history';
  compactedAt?: number;
  contextInvalidated?: boolean;
  contextAt?: number;
  totalAt?: number;
  lastAt?: number;
}
export interface TokenBreakdown {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  totalTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
}
export interface AgentUsage {
  source: AgentKind;
  last?: TokenBreakdown;
  total?: TokenBreakdown;
  totalScope?: 'session' | 'query' | 'pipeline';
  sampleId?: string;
  complete?: boolean;
  actualModel?: string;
  contextTokens?: number;
  modelContextWindow?: number;
  contextKind?: 'native' | 'last-call';
}
export interface CompactionResult {
  compacted: boolean;
  detail?: string;
  usage?: AgentUsage;
  contextBefore?: number;
}
export interface NativeLoop {
  id: string;
  label: string;
  status: string;
  detail: string;
}
export interface AgentSettings {
  model: string;
  provider?: string;
  effort?: string;
}
export interface AgentModel {
  id: string;
  provider?: string;
  label: string;
  efforts: { id: string; label: string }[];
  defaultEffort?: string;
  isDefault?: boolean;
}
export interface AgentExecutionConfig {
  model?: string;
  provider?: string;
  source?: string;
  version?: string;
}
export interface SettingsView {
  state: 'unloaded' | 'loading' | 'ready' | 'error';
  models: AgentModel[];
  error?: string;
}
export type SessionAction =
  | 'close'
  | 'open'
  | 'status'
  | 'history'
  | 'settings'
  | 'model'
  | 'effort'
  | 'save_settings'
  | 'cancel_settings'
  | 'save_instructions'
  | 'save_initial'
  | 'start_initial';
export interface SessionCardRecord {
  id: string;
  sessionId: string;
  messageId?: string;
  delivery: 'new' | 'sending' | 'sent' | 'unknown';
  revision: number;
  view: 'status' | 'history' | 'settings';
  draftSettings?: AgentSettings;
  draftSettingsRevision?: number;
}
export interface SessionCardView {
  information?: SessionInformation;
  card: SessionCardRecord;
  session: Session;
  active: boolean;
  current: boolean;
  events: { type: string; text: string; at: number }[];
  settings?: SettingsView;
  instructionsEditable?: boolean;
  pendingCount?: number;
  taskBoard?: import('./task-model.js').TaskBoard;
  workspaces?: { alias: string; path: string }[];
}
export interface SessionCardClick {
  id: string;
  revision: number;
  action: SessionAction;
  sender: string;
  conversation: string;
  messageId: string;
  selection?: string;
  instructions?: string;
  workspace?: string;
  workspacePath?: string;
}
export interface GroupReference {
  sender: string;
  text: string;
  at: number;
}
export interface ManagementButton {
  label: string;
  /** Server-resolved Lark thread link, never taken from user-supplied text. */
  topicUrl?: string;
  draft?: string;
  command: string;
  mutation?: boolean;
  group?: 'urgent' | 'secondary';
  disabledReason?: string;
}
export interface SessionInformation {
  name: string;
  status: string;
  fields: { label: string; value: string; shortValue?: string }[];
  details: { label: string; value: string }[];
}
export interface ManagementView {
  action?: string;
  tone?: 'blue' | 'green' | 'orange' | 'red' | 'grey';
  information?: SessionInformation;
  workspaceEditor?: { current: string };
  renameEditor?: { current: string };
  title: string;
  text: string;
  buttons: ManagementButton[];
  // Compact native-card overview; text remains the complete, unabridged detail.
  authorization?: GroupPermission;
  overview?: { summary: string; facts: { label: string; value: string }[]; detailLabel?: string };
  scope?: 'session' | 'admin';
  navigation?: ManagementButton;
  session?: { id: string; updatedAt: number; version: string };
}
export type ManagementHandler = (
  message: Incoming,
  expected: ManagementView['session'],
  mutation: boolean,
  scope?: ManagementView['scope'],
) => Promise<void>;
export interface ChannelCapabilities {
  readonly acknowledgeMessage: boolean;
  readonly sendDocument: boolean;
  readonly checkGroupPermission: boolean;
  readonly managementCards: boolean;
  readonly managementFallback: boolean;
  readonly managementActions: boolean;
  readonly downloadAttachments: boolean;
  readonly recentAttachments: boolean;
  readonly referencedAttachments: boolean;
  readonly groupReferences: boolean;
  readonly sessionCloseNotice: boolean;
  readonly interactions: boolean;
  readonly topicEntries: boolean;
  readonly sessionCards: boolean;
  readonly toolCards: boolean;
}
export interface Channel {
  readonly capabilities?: ChannelCapabilities;
  id: string;
  platform: Platform;
  start(
    onMessage: (message: Incoming) => Promise<void>,
    onStateChange?: (state: ChannelState) => void,
  ): Promise<void>;
  // Optional transport receipt; does not imply model submission or task completion.
  acknowledgeMessage?(message: Incoming): Promise<void>;
  send(message: Incoming, text: string, signal?: AbortSignal): Promise<void>;
  sendDocument?(
    message: Incoming,
    document: { filename: string; content: string },
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ): Promise<void>;
  checkGroupPermission?(chatId: string): Promise<GroupPermission>;
  sendManagement?(
    message: Incoming,
    view: ManagementView,
    signal?: AbortSignal,
    assertCurrent?: () => void,
  ): Promise<void>;
  sendManagementFallback?(message: Incoming, text: string): Promise<void>;
  onManagementAction?(
    handler: ManagementHandler,
    authorize?: (message: Incoming, scope?: ManagementView['scope']) => boolean,
  ): void;
  downloadAttachments?(message: Incoming, session: Session): Promise<LocalAttachment[]>;
  recentAttachments?(session: Session): Promise<Incoming[]>;
  referencedAttachments?(message: Incoming, signal: AbortSignal): Promise<Incoming[]>;
  groupReferences?(message: Incoming, signal: AbortSignal): Promise<GroupReference[]>;
  sendSessionClosed?(
    session: Session,
    notice: { id: string; at: number; recovery: string },
  ): Promise<void>;
  recordSessionMessage?(message: Incoming, session: Session): void;
  createTopic?(message: Incoming, title?: string): Promise<Incoming>;
  renameTopic?(session: Session, title: string): Promise<void>;
  topicLink?(session: Session): Promise<string | undefined>;
  larkTopicUrl?(route: Route): Promise<string | undefined>;
  larkChat?(conversation: string): Promise<{
    name?: string;
    members?: { id: string; name: string }[];
  }>;
  sendInteraction?(
    message: Incoming,
    request: Interaction,
    answer: (sender: string, answer: Answer) => void,
    navigation?: InteractionNavigation,
  ): Promise<InteractionDelivery | undefined>;
  sendToolProgress?(message: Incoming, view: ToolRunView): Promise<string>;
  updateToolProgress?(messageId: string, view: ToolRunView): Promise<void>;
  stop(): Promise<void>;
  onSessionAction?(handler: (click: SessionCardClick) => SessionCardView): void;
  sendSessionCard?(view: SessionCardView): Promise<string>;
  updateSessionCard?(view: SessionCardView): Promise<void>;
}
export interface InteractionNavigation {
  openExecutionPolicy(sender: string): Promise<void>;
}
export function routeKey(route: Route): string {
  return JSON.stringify([
    route.platform,
    route.account,
    route.conversation,
    route.thread,
    route.sender,
  ]);
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
