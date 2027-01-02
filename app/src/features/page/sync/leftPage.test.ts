// @vitest-environment jsdom
// Typing and a title the core refused outlive the switch to another page: the page stays open until they are saved.
import { afterEach, expect, it, vi } from 'vitest';
import { beforeExit } from '../../../registries';
import { showToast } from '../../../ui/toast';
import { PageServiceError } from '../../../services/pages/types';
import type { EditBatch } from '../../../services/pages/types';
import { createMarkdownCache } from '../../../editor/markdown';
import { t } from '../../../strings/t';
import { mountPage } from '../mount';
import { textPageFixture } from '../test/fixtures';
import { renderPage } from '../test/harness';
import { createSyncQueue, onResync, queueInternals } from './queue';
import { PAGE, blockId, caretAtEnd, syncPage, syncRig } from './testSync';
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

it('keeps text the core refuses during a page switch, and shows it when the page opens again', async () => {
  const shown = await renderPage({ fixture: textPageFixture('One') });
  const { page, service, mounted } = shown;
  const block = page.initial.blocks[0].id;
  const send = page.send.bind(page);
  page.send = () => Promise.reject(new PageServiceError('coreBusy', 'Busy'));
  const editor = mounted.pool.mount(block, { kind: 'end' }, 'target')!;
  editor.commands.focus('end');
  editor.commands.insertContent(' and more');
  await mounted.destroy();
  expect(showToast).toHaveBeenCalled();
  expect(await exit()).toBe(false);

  page.send = send;
  const again = await service.open(page.id, { viewport: null });
  const container = document.body.appendChild(document.createElement('div'));
  const next = mountPage(container, again, { classNames: { viewport: 'v', world: 'w', underlay: 'u' } });
  await next.sync.flushAll('timer');
  expect(shown.markdown(block)).toBe('One and more');
  expect(next.layer.view(block)?.element.textContent).toContain('One and more');
  expect(held()).toHaveLength(0);
  await next.destroy();
});

const A = blockId(1);

/** Types in a page, and leaves it while the core refuses every send with `error`. */
async function leftWithText(error = new PageServiceError('coreBusy', 'Busy'), before?: (rig: SyncRig) => void) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const rig = await syncRig(syncPage(['One', 'Two']));
  const send = rig.page.send.bind(rig.page);
  const refuse = vi.spyOn(rig.page, 'send').mockRejectedValue(error);
  before?.(rig);
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' more');
  await rig.queue.flushAll('pageSwitch');
  rig.syncs.forEach((sync) => sync.detach());
  await rig.queue.leave();
  return { rig, refuse, allow: () => refuse.mockImplementation(send) };
}

const texts = async (rig: SyncRig) => (await rig.held()).blocks.map((block) => block.data.markdown);

it('sends the text of a page that was left again, on a timer and at exit', async () => {
  const first = await leftWithText();
  expect(await exit()).toBe(false);
  first.allow();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await texts(first.rig)).toEqual(['One more', 'Two']);
  expect(held()).toHaveLength(0);

  const second = await leftWithText();
  second.allow();
  expect(await exit()).toBe(true);
  expect(await texts(second.rig)).toEqual(['One more', 'Two']);
});

it('says that the text is not saved yet, offers to copy it, and stays when the page changes', async () => {
  vi.mocked(showToast).mockClear();
  const { allow } = await leftWithText();
  const said = vi.mocked(showToast).mock.lastCall![0];
  expect(said).toMatchObject({ message: t('pageSync.unsaved.other'), keepOnPageChange: true });
  const writeText = vi.fn(() => Promise.resolve());
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  await said.action?.run();
  vi.unstubAllGlobals();
  expect(writeText).toHaveBeenCalledWith('One more');
  allow();
  expect(await exit()).toBe(true);
});

it('keeps the text when the page is left while its first try still waits', async () => {
  const rig = await syncRig(syncPage(['One']));
  const refusals: (() => void)[] = [];
  const send = rig.page.send.bind(rig.page);
  const busy = new PageServiceError('coreBusy', 'Busy');
  const waits = () => new Promise<never>((_, reject) => refusals.push(() => reject(busy)));
  const spy = vi.spyOn(rig.page, 'send').mockImplementation(waits);
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' more');
  const typed = rig.syncs.get(A)!.flush('timer');
  await vi.waitFor(() => expect(refusals).toHaveLength(1));
  const switched = rig.queue.flushAll('pageSwitch');
  refusals[0]();
  await Promise.all([typed, switched]);
  rig.syncs.get(A)!.detach();
  const left = rig.queue.leave();
  await vi.waitFor(() => expect(refusals).toHaveLength(2));
  refusals[1]();
  await left;
  spy.mockImplementation(send);
  expect(await exit()).toBe(true);
  expect(await texts(rig)).toEqual(['One more']);
});

it.each([false, true])(
  'keeps the text of a page that is out of date, with a page view that listens: %s',
  async (hears) => {
    const stale = new PageServiceError('precondition', 'Out of date', true);
    const { rig, allow } = await leftWithText(stale, (made) => hears && onResync(made.queue, () => {}));
    allow();
    expect(await exit()).toBe(true);
    expect(await texts(rig)).toEqual(['One more', 'Two']);
  },
);

it('keeps a new text box the core never took', async () => {
  const C = blockId(3);
  const { rig, allow } = await leftWithText(undefined, (made) => {
    made.mount(C, '', { block: { id: C, type: 'text', frame: { x: 40, y: 80, w: 300 } } });
    made.type(C, 'Note');
  });
  allow();
  expect(await exit()).toBe(true);
  expect(await texts(rig)).toEqual(['One more', 'Two', 'Note']);
});

it('keeps both texts when another window changed the block meanwhile', async () => {
  const { rig, allow } = await leftWithText();
  const other = await rig.service.open(PAGE, { viewport: null });
  await other.send({ edits: [{ edit: 'setText', block: A, markdown: 'From another window' }] });
  allow();
  expect(await exit()).toBe(true);
  expect(await texts(rig)).toEqual(['From another window', 'One more', 'Two']);
});

it('keeps the text when another window deleted its block meanwhile', async () => {
  const { rig, allow } = await leftWithText();
  const other = await rig.service.open(PAGE, { viewport: null });
  await other.send({ edits: [{ edit: 'deleteBlocks', blocks: [A] }] });
  allow();
  expect(await exit()).toBe(true);
  expect(await texts(rig)).toEqual(['Two', 'One more']);
});

it('keeps both texts when the block is typed in again before the earlier text is saved', async () => {
  const { rig } = await leftWithText();
  const page = await rig.service.open(PAGE, { viewport: null });
  const { frames, cache } = queueInternals(rig.queue).host;
  const again = createSyncQueue({ page, cache, frames, announce: () => {} });
  const send = page.send.bind(page);
  const refuse = vi.spyOn(page, 'send').mockRejectedValue(new PageServiceError('coreBusy', 'Busy'));
  again.adopt();
  await again.flushAll('timer');
  expect(again.hasUnsent()).toBe(true);
  refuse.mockImplementation(send);
  await queueInternals(again).enqueue(() => ({ edits: [{ edit: 'setText', block: A, markdown: 'One new' }] }), A);
  await again.flushAll('timer');
  expect(await texts(rig)).toEqual(['One new', 'One more', 'Two']);
  expect(again.hasUnsent()).toBe(false);
  await again.leave();
});

it('lets go of text whose page was deleted meanwhile', async () => {
  const { refuse } = await leftWithText();
  refuse.mockRejectedValue(new PageServiceError('notFound', 'Gone'));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(held()).toHaveLength(0);
});
