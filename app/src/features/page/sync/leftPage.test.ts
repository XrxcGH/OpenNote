// @vitest-environment jsdom
// A title the core refused outlives the switch to another page: the page stays open until the title is saved.
import { afterEach, expect, it, vi } from 'vitest';
import { beforeExit } from '../../../registries';
import { showToast } from '../../../ui/toast';
import { PageServiceError } from '../../../services/pages/types';
import type { EditBatch } from '../../../services/pages/types';
import { createMarkdownCache } from '../../../editor/markdown';
import { mountPage } from '../mount';
import { textPageFixture } from '../test/fixtures';
import { renderPage } from '../test/harness';
import { createSyncQueue, queueInternals } from './queue';
import { PAGE, syncPage, syncRig } from './testSync';
import type { SyncRig } from './testSync';

vi.mock('../../../ui/toast', () => ({ showToast: vi.fn() }));
afterEach(() => vi.useRealTimers());

const title = (text: string): EditBatch => ({ edits: [{ edit: 'setPage', title: text }] });
const held = () => beforeExit.list().filter((hook) => hook.id.startsWith('page.left.'));
const exit = async () => (await held()[0]!.run('close')).ok;

/** A page left with a title the core keeps refusing until `allow` runs. */
async function leftWithTitle() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const rig = await syncRig(syncPage(['One']));
  const send = rig.page.send.bind(rig.page);
  const refuse = vi.spyOn(rig.page, 'send').mockRejectedValue(new PageServiceError('coreBusy', 'Busy'));
  await expect(rig.queue.send(title('Kept'))).rejects.toThrow('Busy');
  await rig.queue.leave();
  return { rig, allow: () => refuse.mockImplementation(send) };
}

async function reopen(rig: SyncRig) {
  const page = await rig.service.open(PAGE, { viewport: null });
  return createSyncQueue({
    page,
    cache: createMarkdownCache(),
    frames: queueInternals(rig.queue).host.frames,
    announce: () => {},
  });
}

it('keeps OpenNote open while the title is unsaved, and sends it again on a timer', async () => {
  const { rig, allow } = await leftWithTitle();
  expect(await exit()).toBe(false);
  allow();
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await rig.held()).title).toBe('Kept');
  expect(held()).toHaveLength(0);
});

it('says once that the title is unsaved, and again only at exit', async () => {
  await leftWithTitle();
  vi.mocked(showToast).mockClear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(showToast).not.toHaveBeenCalled();
  expect(await exit()).toBe(false);
  expect(showToast).toHaveBeenCalled();
});

it('saves the title at exit once the core takes it', async () => {
  const { rig, allow } = await leftWithTitle();
  allow();
  expect(await exit()).toBe(true);
  expect((await rig.held()).title).toBe('Kept');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(held()).toHaveLength(0);
});

it('lets go of a title whose page was deleted meanwhile', async () => {
  const { rig } = await leftWithTitle();
  vi.spyOn(rig.page, 'send').mockRejectedValue(new PageServiceError('notFound', 'Gone'));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(held()).toHaveLength(0);
});

it('hands the title to the page when it opens again', async () => {
  const { rig } = await leftWithTitle();
  const again = await reopen(rig);
  expect(again.adopt()).toBe('Kept');
  expect(held()).toHaveLength(0);
  await again.flushAll('timer');
  expect((await rig.held()).title).toBe('Kept');
  expect(again.hasUnsent()).toBe(false);
});

it('does not write the old title over one that came from elsewhere meanwhile', async () => {
  const { rig, allow } = await leftWithTitle();
  const other = await rig.service.open(PAGE, { viewport: null });
  await other.send(title('From another window'));
  allow();
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await rig.held()).title).toBe('From another window');
  expect(held()).toHaveLength(0);
});

it('keeps a refused title through a page switch, and shows it when the page opens again', async () => {
  const shown = await renderPage({ fixture: textPageFixture('One') });
  const { page, service, mounted } = shown;
  const refused = () => Promise.reject(new PageServiceError('coreBusy', 'Busy'));
  page.send = refused;
  await expect(mounted.sync.send(title('Kept'))).rejects.toThrow('Busy');
  await mounted.destroy();
  expect(await exit()).toBe(false);

  const again = await service.open(page.id, { viewport: null });
  const container = document.body.appendChild(document.createElement('div'));
  const classNames = { viewport: 'v', world: 'w', underlay: 'u' };
  const next = mountPage(container, again, { classNames, title: { text: 'Before', changed: null } });
  expect(next.title?.textbox.textContent).toBe('Kept');
  // The page view passes the tree's name once the page is up.
  next.title?.setTitle('Before');
  expect(next.title?.textbox.textContent).toBe('Kept');
  await next.sync.flushAll('timer');
  expect(next.sync.hasUnsent()).toBe(false);
  expect(held()).toHaveLength(0);
  await next.destroy();
});
