// Typing in the page's own fields, such as its title and properties, which waits for a pause before it is sent. The
// queue asks for it before a page switch, an undo, or an exit, as it does for text blocks.
import type { EditBatch } from '../../../services/pages/types';
import { queueInternals, reportSendError } from './internals';
import type { SyncQueue } from './queue';

/** `waiting` says whether typing waits; `take` hands it over once, or gives null. Returns the undo. */
export function trackPageTyping(queue: SyncQueue, waiting: () => boolean, take: () => EditBatch | null): () => void {
  const internals = queueInternals(queue);
  return internals.track({
    // No block: the page's own fields hold back no block's edits.
    block: '',
    pending: waiting,
    async flush() {
      const batch = take();
      // Straight into the chain: send() would flush again first.
      if (batch) await internals.enqueue(() => batch, null).catch((error: unknown) => reportSendError(queue, error));
    },
    composing: () => false,
    compositionDone: () => Promise.resolve(),
  });
}
