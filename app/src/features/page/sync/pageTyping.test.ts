// @vitest-environment jsdom
// Typing in the page's own fields reaches the page before a page switch or an exit that comes sooner than its pause.
import { expect, it, vi } from 'vitest';
import type { EditBatch } from '../../../services/pages/types';
import { trackPageTyping } from './pageTyping';
import { syncPage, syncRig } from './testSync';

vi.mock('../../../ui/toast', () => ({ showToast: vi.fn() }));

it('sends a waiting title with the flush before a page switch or an exit, once', async () => {
  const rig = await syncRig(syncPage(['One']));
  let waiting: EditBatch | null = { edits: [{ edit: 'setPage', title: 'Typed just now' }] };
  const stop = trackPageTyping(
    rig.queue,
    () => waiting !== null,
    () => {
      const batch = waiting;
      waiting = null;
      return batch;
    },
  );
  expect(rig.queue.hasUnsent()).toBe(true);
  await rig.queue.flushAll('exit');
  expect((await rig.held()).title).toBe('Typed just now');
  expect(rig.queue.hasUnsent()).toBe(false);
  const sent = rig.sent().length;
  await rig.queue.flushAll('pageSwitch');
  expect(rig.sent().length).toBe(sent);
  stop();
});
