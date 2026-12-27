import { z } from 'zod';
import type { Session, Route, ManagementButton } from '../types.js';
import type { TaskPresentation } from '../task-status.js';
import type { TaskRecord } from '../task-model.js';
import type { RootPolicy, Invitation, Link, Offer as SavedOffer } from '../chat-takeover.js';
export type {
  RootPolicy,
  Invitation,
  Link,
  Focus,
  Verification,
  Personal,
} from '../chat-takeover.js';
export type { LarkBinding } from '../lark-task-bindings.js';
export type { GroupTarget } from '../lark-group-takeover.js';

export const lifetime = 10 * 60_000;
export const rights = z.enum(['send', 'child', 'approve', 'report', 'settings', 'control']);
export type Right = z.infer<typeof rights>;

export type Challenge = { id: string; account: string; expires: number; proof?: Route };
export const entrySchema = z
  .object({
    link: z.string(),
    scope: z.enum(['node', 'branch', 'tree']),
    future: z.boolean(),
    rights: z.array(rights).max(6),
    discover: z.boolean(),
    notify: z.boolean(),
  })
  .strict();
export type Grant = z.infer<typeof entrySchema> & {
  id: string;
  anchor: string;
  members: string[];
  excluded: string[];
  active: boolean;
  activeRoots?: string[];
  version: number;
  workspace: string;
  origin: string;
  since: number;
  personal?: string;
  requested?: boolean;
};
export type Node = {
  presentation?: () => TaskPresentation | undefined;
  s: Session;
  t?: TaskRecord;
  parent?: string;
  title: string;
  grant?: Grant;
  original?: boolean;
  policy?: RootPolicy;
  owner?: Link;
  invitation?: Invitation;
};
export type Snapshot = { nodes: Map<string, Node>; byTask: Map<string, Node> };
export type Card = { text: string; buttons: ManagementButton[] };
export type Ticket = {
  sid: string;
  actor: string;
  op: string;
  data: string;
  expires: number;
  fingerprint: string;
};
// Only a Feishu private conversation can opt into direct, numbered selection.
// Legacy slash commands and other channels keep their explicit preview.
export type Offer = SavedOffer & { flow?: 'find' | 'list' | 'web' | 'children' };
export type Choice = {
  expires: number;
  id?: string;
  positions?: number[];
  closedUntil?: number;
  more?: boolean;
  previous?: boolean;
};
export type Activity = { id: string; at: number; sid: string; actor: string; summary: string };
export type Notice = {
  id: string;
  sid: string;
  grant: string;
  version: number;
  at: number;
  text: string;
  request?: string;
  once?: boolean;
  state: 'pending' | 'sending' | 'sent' | 'unconfirmed' | 'cancelled' | 'offline';
};

export type Pairing = Challenge;
export type Entry = z.infer<typeof entrySchema>;
export type EntryDraft = {
  expires: number;
  sid: string;
  nodeKey: string;
  entry: Entry;
  signature: string;
};
export const grantSchema = z.object({ token: z.string() }).strict();
export const answersSchema = z.record(z.string(), z.array(z.string()));
export const pairSchema = z.object({ account: z.string().min(1) }).strict();
export const confirmationSchema = z
  .object({ sender: z.string(), conversation: z.string() })
  .strict();
export const revokeSchema = z
  .object({ version: z.number().int(), exclude: z.string().uuid().optional() })
  .strict();
export const policySchema = z
  .object({
    workspace: z.string().min(1).nullable(),
    approve: z.boolean().default(false),
    version: z.string().nullable(),
  })
  .strict();
export const invitationSchema = z
  .object({ route: z.string().length(64), key: z.string(), revision: z.string().length(64) })
  .strict();
export const decisionSchema = z
  .object({
    sender: z.string(),
    conversation: z.string(),
    phrase: z.string(),
    key: z.string().optional(),
  })
  .strict();
