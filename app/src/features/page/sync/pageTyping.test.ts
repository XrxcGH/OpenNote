// @vitest-environment jsdom
// Typing in the page's own fields reaches the page before a page switch or an exit that comes sooner than its pause.
import { expect, it, vi } from 'vitest';
import { PageServiceError } from '../../../services/pages/types';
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

it('holds a refused title and properties, and sends them again with the next flush', async () => {
  const rig = await syncRig(syncPage(['One']));
  const send = rig.page.send.bind(rig.page);
  const refuse = vi.spyOn(rig.page, 'send').mockRejectedValue(new PageServiceError('io', 'Disk full', false));
  const title: EditBatch = { edits: [{ edit: 'setPage', title: 'Kept' }] };
  const properties: EditBatch = { edits: [{ edit: 'setPage', view: { properties: { fields: [] } } }] };
  await expect(rig.queue.send(title)).rejects.toThrow('Disk full');
  await expect(rig.queue.send(properties)).rejects.toThrow('Disk full');
  await rig.queue.flushAll('exit');
  expect(rig.queue.hasUnsent()).toBe(true);
  refuse.mockImplementation(send);
  await rig.queue.flushAll('exit');
  expect(rig.queue.hasUnsent()).toBe(false);
  expect((await rig.held()).title).toBe('Kept');
  expect((await rig.held()).view).toMatchObject({ properties: { fields: [] } });
});

it('drops a refused title when a newer one is sent', async () => {
  const rig = await syncRig(syncPage(['One']));
  const refuse = vi.spyOn(rig.page, 'send');
  refuse.mockRejectedValueOnce(new PageServiceError('io', 'Disk full', false));
  await expect(rig.queue.send({ edits: [{ edit: 'setPage', title: 'Old' }] })).rejects.toThrow();
  refuse.mockRejectedValueOnce(new PageServiceError('io', 'Disk full', false));
  await rig.queue.send({ edits: [{ edit: 'setPage', title: 'New' }] });
  await rig.queue.flushAll('exit');
  expect((await rig.held()).title).toBe('New');
  expect(rig.queue.hasUnsent()).toBe(false);
});
