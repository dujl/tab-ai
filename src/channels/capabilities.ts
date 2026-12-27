import type { Channel, ChannelCapabilities } from '../core/types.js';

// Older channels may install handlers after construction. Inspect them on each call.
// Topic support means creation. Linking, renaming, Lark lookups and message
// bookkeeping are independent hooks. Live cards need both send and update.
export function channelCapabilities(channel: Channel): ChannelCapabilities {
  return (
    channel.capabilities ?? {
      acknowledgeMessage: typeof channel.acknowledgeMessage === 'function',
      sendDocument: typeof channel.sendDocument === 'function',
      checkGroupPermission: typeof channel.checkGroupPermission === 'function',
      managementCards: typeof channel.sendManagement === 'function',
      managementFallback: typeof channel.sendManagementFallback === 'function',
      managementActions: typeof channel.onManagementAction === 'function',
      downloadAttachments: typeof channel.downloadAttachments === 'function',
      recentAttachments: typeof channel.recentAttachments === 'function',
      referencedAttachments: typeof channel.referencedAttachments === 'function',
      groupReferences: typeof channel.groupReferences === 'function',
      sessionCloseNotice: typeof channel.sendSessionClosed === 'function',
      interactions: typeof channel.sendInteraction === 'function',
      topicEntries: typeof channel.createTopic === 'function',
      sessionCards:
        typeof channel.sendSessionCard === 'function' &&
        typeof channel.updateSessionCard === 'function',
      toolCards:
        typeof channel.sendToolProgress === 'function' &&
        typeof channel.updateToolProgress === 'function',
    }
  );
}
