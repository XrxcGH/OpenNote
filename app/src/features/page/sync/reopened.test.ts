// @vitest-environment jsdom
// A block whose editor goes away and opens again while the core still holds, or refused, what was typed in it: the
// last typing always reaches the core, and no older text replaces what the person types meanwhile.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBlockEditor } from '../../../editor/extensions/kit';
import { createMarkdownCache, parseTextBlock, serializeTextBlock } from '../../../editor/markdown';
import { PageServiceError } from '../../../services/pages/types';
import { createEditorHost } from '../editorHost';
import { createSyncQueue, queueInternals } from './queue';
import type { SyncQueue } from './queue';
import { PAGE, blockId, caretAtEnd, syncPage, syncRig } from './testSync';
import type { SyncRig } from './testSync';
import { attachTextSync } from './textSync';

vi.mock('../../../ui/toast', () => ({ showToast: vi.fn() }));

const A = blockId(1);
const C = blockId(3);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const busy = () => new PageServiceError('coreBusy', 'Busy');
const stale = () => new PageServiceError('precondition', 'Out of date', true);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** Holds each send of the page until the test lets it go or refuses it. */
function holdSends(page: SyncRig['page']) {
  const send = page.send.bind(page);
  const held: { go(): void; refuse(error: unknown): void }[] = [];
  const spy = vi.spyOn(page, 'send').mockImplementation(
    (batch) =>
      new Promise((resolve, reject) => {
        held.push({ go: () => void send(batch).then(resolve, reject), refuse: reject });
      }),
  );
  return { held, release: () => spy.mockImplementation(send) };
}

/** Opens an editor on a block as its view does: with the text it shows, and the text it was told the core has. */
function open(rig: SyncRig, queue: SyncQueue, block: string, shown: string, told: string) {
  const root = document.body.appendChild(document.createElement('div'));
  const editor = createBlockEditor(root, parseTextBlock(shown), { kind: 'text', block, host: createEditorHost() });
  rig.editors.set(block, editor);
  rig.syncs.set(block, attachTextSync(editor, block, queue, createMarkdownCache(), told));
  caretAtEnd(editor);
}

const shownIn = (rig: SyncRig, block: string) =>
  serializeTextBlock(rig.editors.get(block)!.state.doc, createMarkdownCache());
const texts = async (rig: SyncRig) => (await rig.held()).blocks.map((block) => block.data.markdown);

it('saves the last typing when an earlier batch is refused after the editor went away', async () => {
  const rig = await syncRig(syncPage(['Hello']));
  const { held, release } = holdSends(rig.page);
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' one');
  await tick(150);
  expect(held).toHaveLength(1);
  rig.type(A, ' two');
  rig.syncs.get(A)!.detach();
  release();
  held[0].refuse(stale());
  await tick();
  await rig.queue.flushAll('timer');
  expect(await texts(rig)).toEqual(['Hello one two']);
});

it('counts from the core’s text in an editor opened before the last typing was sent', async () => {
  const rig = await syncRig(syncPage(['Hello']));
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' one');
  rig.syncs.get(A)!.detach();
  open(rig, rig.queue, A, 'Hello one', 'Hello');
  rig.type(A, ' two');
  await rig.queue.flushAll('timer');
  expect(await texts(rig)).toEqual(['Hello one two']);
});

it('keeps refused typing when the editor opened meanwhile types before it', async () => {
  const rig = await syncRig(syncPage(['Hello']));
  const { held, release } = holdSends(rig.page);
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' one');
  await tick(150);
  rig.syncs.get(A)!.detach();
  open(rig, rig.queue, A, 'Hello one', 'Hello one');
  release();
  held[0].refuse(busy());
  await tick();
  rig.editors.get(A)!.commands.setTextSelection(1);
  rig.type(A, 'Oh ');
  await rig.queue.flushAll('timer');
  expect(await texts(rig)).toEqual(['Oh Hello one']);
  expect(rig.queue.hasUnsent()).toBe(false);
});

it('leaves new typing alone when refused typing is saved under it', async () => {
  const rig = await syncRig(syncPage(['Hello']));
  const { held, release } = holdSends(rig.page);
  caretAtEnd(rig.editors.get(A)!);
  rig.type(A, ' one');
  rig.syncs.get(A)!.detach();
  await tick();
  held[0].refuse(busy());
  await tick();
  open(rig, rig.queue, A, 'Hello one', 'Hello');
  const saved = rig.queue.flushAll('timer');
  await tick();
  expect(held).toHaveLength(2);
  rig.type(A, ' two');
  release();
  held[1].go();
  await saved;
  expect(shownIn(rig, A)).toBe('Hello one two');
  await rig.queue.flushAll('timer');
  expect(await texts(rig)).toEqual(['Hello one two']);
});

it.each([0, 400])(
  'keeps typing of an earlier visit beside what is typed while it is sent, %i ms after',
  async (wait) => {
    const rig = await syncRig(syncPage(['One', 'Two']));
    vi.spyOn(rig.page, 'send').mockRejectedValue(busy());
    caretAtEnd(rig.editors.get(A)!);
    rig.type(A, ' more');
    await rig.queue.flushAll('pageSwitch');
    rig.syncs.forEach((sync) => sync.detach());
    await rig.queue.leave();

    const page = await rig.service.open(PAGE, { viewport: null });
    const { frames, cache } = queueInternals(rig.queue).host;
    const again = createSyncQueue({ page, cache, frames, announce: () => {} });
    again.adopt();
    open(rig, again, A, 'One', 'One');
    const { held, release } = holdSends(page);
    const saved = again.flushAll('timer');
    await tick();
    expect(held).toHaveLength(1);
    rig.type(A, ' new');
    // Long enough for the new typing to wait for its turn behind the earlier one.
    await tick(wait);
    release();
    held[0].go();
    await saved;
    expect(shownIn(rig, A)).toBe('One new');
    await again.flushAll('timer');
    expect(await texts(rig)).toEqual(['One new', 'One more', 'Two']);
    expect(again.hasUnsent()).toBe(false);
    await again.leave();
  },
);

it.each(['before', 'after'])(
  'saves a new text box whose first save was refused %s it was opened again',
  async (when) => {
    const rig = await syncRig(syncPage(['One']));
    const { held, release } = holdSends(rig.page);
    rig.mount(C, '', { block: { id: C, type: 'text', frame: { x: 40, y: 80, w: 300 } } });
    rig.type(C, 'Note');
    await tick(150);
    rig.syncs.get(C)!.detach();
    const refuse = async () => {
      held[0].refuse(busy());
      await tick();
    };
    if (when === 'before') await refuse();
    open(rig, rig.queue, C, 'Note', 'Note');
    rig.type(C, '!');
    if (when === 'after') await refuse();
    expect(rig.queue.hasUnsent()).toBe(true);
    release();
    await rig.queue.flushAll('timer');
    const box = (await rig.held()).blocks.find((block) => block.id === C);
    expect(box).toMatchObject({ frame: { x: 40, y: 80, w: 300 }, data: { markdown: 'Note!' } });
    expect(rig.queue.hasUnsent()).toBe(false);
  },
);
