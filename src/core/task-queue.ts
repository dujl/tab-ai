import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isInitialJob, isUserMessageJob, type TaskJob } from './task-model.js';

const target = { jobId: z.string().uuid(), revision: z.number().int().nonnegative() };
export const queueActionSchema = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('read') }).strict(),
  z.object({ ...target, action: z.literal('edit'), text: z.string() }).strict(),
  z.object({ ...target, action: z.literal('cancel') }).strict(),
  z
    .object({
      ...target,
      action: z.literal('move'),
      direction: z.enum(['up', 'down']),
      neighborId: z.string().uuid(),
    })
    .strict(),
]);
export type QueueAction = z.infer<typeof queueActionSchema>;

// A launch created by a parent agent is internal work, not a user message.
export function isUserLaunch(job: TaskJob) {
  return job.origin === 'user' && isInitialJob(job);
}

export function isQueuedMessage(job: TaskJob) {
  return job.state === 'pending' && (isUserMessageJob(job) || isUserLaunch(job));
}

export const messageSeparator = '\n\n';
const separatorBytes = Buffer.byteLength(messageSeparator);

// Keep jobs individually editable until dispatch. The preview and scheduler
// partition the same ordered snapshot, with no delay to collect more input.
export function messageBatches(pending: TaskJob[]) {
  const batches = new Map<string, TaskJob[]>();
  const open = new Map<string, { jobs: TaskJob[]; bytes: number }>();
  for (const job of pending) {
    if (!isQueuedMessage(job) || job.priority || job.entry?.once) {
      open.delete(job.taskId);
      if (isQueuedMessage(job)) batches.set(job.id, [job]);
      continue;
    }
    const current = open.get(job.taskId);
    const bytes = Buffer.byteLength(job.text);
    if (
      current &&
      !isUserLaunch(job) &&
      job.userText === undefined &&
      !job.followUp &&
      isDeepStrictEqual(current.jobs[0]!.entry, job.entry) &&
      current.bytes + separatorBytes + bytes <= 256_000
    ) {
      current.jobs.push(job);
      current.bytes += separatorBytes + bytes;
    } else {
      const jobs = [job];
      batches.set(job.id, jobs);
      open.set(job.taskId, { jobs, bytes });
    }
  }
  return batches;
}

export function queueItem(job: TaskJob, text: string) {
  return {
    id: job.id,
    initial: isUserLaunch(job),
    text: text.length > 2000 ? text.slice(0, 2000) + '…' : text,
    truncated: text.length > 2000,
    at: job.at,
    priority: !!job.priority,
    revision: job.queueRevision ?? 0,
  };
}
