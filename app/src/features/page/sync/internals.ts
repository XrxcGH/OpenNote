// What features outside the page use of the send queue, in a module light enough for start-up: the queue itself loads
// the editor. The page's index exports these.
import { PageServiceError } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import { showToast } from '../../../ui/toast';
import type { QueueInternals, SyncQueue } from './queue';

export const internals = new WeakMap<SyncQueue, QueueInternals>();

export function queueInternals(queue: SyncQueue): QueueInternals {
  const found = internals.get(queue);
  if (!found) throw new Error('This sync queue was not made by createSyncQueue.');
  return found;
}

export function notKept(error: unknown): string {
  const code = (error as Partial<PageServiceError>).code;
  if (code === 'readOnly') return t('pageSync.notKept.readOnly');
  if (code === 'locked') return t('pageSync.notKept.locked');
  return t('pageSync.notKept.other');
}

/** Reports a failed flush: a resync goes to the page view, and anything else is a toast. */
export function reportSendError(queue: SyncQueue, error: unknown): void {
  if (error instanceof PageServiceError && error.resync) {
    queueInternals(queue).resync(error);
    return;
  }
  showToast({ id: 'page-sync-not-kept', message: notKept(error), tone: 'danger' });
}
