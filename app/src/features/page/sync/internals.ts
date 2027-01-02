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

/** Says that typing isn't saved yet, also once its page is left, with a way to copy it where it is text. */
export function reportUnsaved(error: unknown, text: string | null): void {
  const code = (error as Partial<PageServiceError>).code;
  const key = code === 'readOnly' || code === 'locked' ? code : 'other';
  const copy = () => navigator.clipboard.writeText(text ?? '').catch(() => undefined);
  showToast({
    id: 'page-sync-not-kept',
    message: t(`pageSync.unsaved.${key}`),
    tone: 'danger',
    keepOnPageChange: true,
    ...(text ? { action: { label: t('pageSync.unsaved.copy'), run: copy } } : {}),
  });
}

/** Reports a failed flush: a resync goes to the page view, and anything else is a toast. */
export function reportSendError(queue: SyncQueue, error: unknown): void {
  if (error instanceof PageServiceError && error.resync) {
    queueInternals(queue).resync(error);
    return;
  }
  showToast({ id: 'page-sync-not-kept', message: notKept(error), tone: 'danger' });
}
