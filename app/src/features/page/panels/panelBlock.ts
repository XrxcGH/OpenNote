// Panel blocks (Study tools and diagrams): blocks of a type of their own, such as flashcards, a diagram, or a mind
// map. Each draws a small interface of its feature into the block's wrapper. The data is the block's own, kept by
// the page like a table's: a change goes to the core as a patch and one undo takes it back. A reader without the
// feature still sees the block's fallback text, which is also what search and read aloud use.
import { applyMergePatch } from '../../../platform/mergePatch';
import type { BlockJson, EditBatch } from '../../../services/pages/types';
import blockStyles from '../blocks/blocks.module.css';
import { placeBlock } from '../blocks/textBlock';
import type { BlockRenderContext } from '../blocks/types';
import { queueInternals, reportSendError } from '../sync/queue';
import type { InnerView } from '../tables/lazyView';
import { forgetPanel, trackPanel } from './focused';
import type { PanelHandle, PanelKind, PanelProps } from './kinds';

export function createPanelInner(
  element: HTMLElement,
  block: BlockJson,
  ctx: BlockRenderContext,
  kind: PanelKind,
): InnerView {
  element.classList.add(blockStyles.block);
  const body = element.appendChild(document.createElement('div'));
  let latest = block;
  // The data the page last handed over. A move or a lock hands the same again, which lacks what was patched since.
  let given = block.data;
  let handle: PanelHandle | null = null;
  let gone = false;
  let held: (() => void) | null = null;
  let untrack: (() => void) | null = null;
  let flushing = false;
  let queued: Promise<unknown> = Promise.resolve();
  const flush = (): Promise<void> => {
    const save = held;
    if (!save) return Promise.resolve();
    held = null;
    flushing = true;
    try {
      save();
    } finally {
      flushing = false;
    }
    return queued.then(() => undefined);
  };
  const hold = (save: (() => void) | null): void => {
    held = save;
    if (!save || untrack) return;
    untrack = queueInternals(ctx.sync).track({
      block: latest.id,
      pending: () => held !== null,
      flush,
      composing: () => false,
      compositionDone: () => Promise.resolve(),
    });
  };
  const props = (): PanelProps => ({
    block: latest.id,
    data: latest.data,
    readOnly: ctx.page.readOnly !== null,
    patch: (data, fallback) => {
      const edit = { edit: 'patchBlock' as const, block: latest.id, data };
      // The page core keeps the data, but nothing tells this view: draw the change now, as the table does. The
      // core merges the patch at every level (RFC 7396), so a patch of one nested key keeps its siblings here too.
      latest = { ...latest, data: applyMergePatch(latest.data, data) } as BlockJson;
      handle?.update(props());
      const batch: EditBatch = {
        edits: [fallback === undefined ? edit : { ...edit, fallback: { markdown: fallback } }],
      };
      // During a flush the patch goes straight into the chain: send() would flush again first.
      const sending: Promise<unknown> = flushing
        ? queueInternals(ctx.sync).enqueue(() => batch, latest.id)
        : ctx.sync.send(batch);
      queued = sending.catch((error: unknown) => reportSendError(ctx.sync, error));
    },
    hold,
    announce: (text) => ctx.host.announce(text),
  });
  placeBlock(element, block);
  trackPanel(element, block.id, ctx.page.readOnly !== null);
  void kind.load().then(({ mount }) => {
    if (!gone) handle = mount(body, props());
  });
  return {
    element,
    editRoot: null,
    liveData: () => latest.data,
    update(next) {
      latest = next.data === given ? { ...next, data: latest.data } : next;
      given = next.data;
      placeBlock(element, next);
      trackPanel(element, next.id, ctx.page.readOnly !== null);
      handle?.update(props());
    },
    measure: () => ({ x: element.offsetLeft, y: element.offsetTop, w: element.offsetWidth, h: element.offsetHeight }),
    destroy() {
      gone = true;
      untrack?.();
      forgetPanel(latest.id);
      handle?.destroy();
      element.remove();
    },
  };
}
