import { config } from '../../shared/config.js';
import { QUEUE_NAMES, addUniqueJob } from '../../shared/queue.js';

export const ARI_JOB = 'process-ari-message';

/** The job id is the inbound message id, so a message is never queued twice at once. */
export function enqueueMessage(inboundMessageId) {
  return addUniqueJob(QUEUE_NAMES.ari, ARI_JOB, { inboundMessageId }, inboundMessageId, {
    attempts: config.ari.processAttempts,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { age: 3600, count: 10_000 },
    removeOnFail: { age: 7 * 24 * 3600 },
  });
}
