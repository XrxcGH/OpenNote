// The recording block's renderer (Phase 9): a React card inside the block's wrapper, loaded on first use. The
// wrapper comes from lazyBlockView, which gives it its role and name.
import { createRoot } from 'react-dom/client';
import type { BlockJson } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import { placeBlock } from '../blocks/textBlock';
import blockStyles from '../blocks/blocks.module.css';
import type { BlockRenderContext } from '../blocks/types';
import { assetTable } from '../images/assets';
import { assetFileMissing } from '../images/missingAsset';
import type { InnerView } from '../tables/lazyView';
import { activeNs, dataOf } from './blocks';
import { nameOf } from './entry';
import { adoptPage, recordingEntries } from './entries';
import styles from './block.module.css';
import { lengthClock } from './format';
import { RecordingBlockView } from './RecordingBlock';

function labelOf(block: BlockJson): string {
  const data = dataOf(block);
  if (!data || data.entry.state === 'recording') return t('audio.block.labelWhile');
  const time = lengthClock(activeNs(data.entry) / 1e6);
  const name = nameOf(data.entry);
  return name ? t('audio.block.labelNamed', { name, time }) : t('audio.block.label', { time });
}

export function createInner(wrapper: HTMLElement, block: BlockJson, ctx: BlockRenderContext): InnerView {
  wrapper.className = blockStyles.block;
  wrapper.dataset.appMenu = '';
  const host = wrapper.appendChild(document.createElement('div'));
  host.className = styles.card;
  const root = createRoot(host);
  let current = block;
  // The name of a track file that is gone from this PC, found when the card shows (walk 12 T2-E02-9).
  let missing: string | null = null;
  let probed = '';
  adoptPage(ctx.page);
  const draw = () => {
    wrapper.setAttribute(
      'aria-label',
      missing ? t('audio.block.missingLabel', { label: labelOf(current) }) : labelOf(current),
    );
    wrapper.toggleAttribute('data-missing', missing !== null);
    placeBlock(wrapper, current);
    root.render(<RecordingBlockView block={current} pageId={ctx.page.id} missing={missing} />);
    void probe();
  };
  const probe = async () => {
    const entry = dataOf(current)?.entry;
    if (!entry || entry.state === 'recording') return;
    const key = entry.tracks.map((track) => track.asset).join(' ');
    if (key === probed) return;
    probed = key;
    for (const track of entry.tracks) {
      if (!(await assetFileMissing(ctx.page, track.asset))) continue;
      if (probed !== key) return;
      const asset = assetTable(ctx.page).get(track.asset);
      missing = asset?.name || asset?.file || track.asset;
      return draw();
    }
    if (probed === key && missing !== null) {
      missing = null;
      draw();
    }
  };
  draw();
  // The entry changes as the recording runs, and with undo, so the card and its name follow the store.
  const stop = recordingEntries.subscribe(draw);
  return {
    element: wrapper,
    editRoot: null,
    update(next) {
      current = next;
      draw();
    },
    measure: () => ({ x: wrapper.offsetLeft, y: wrapper.offsetTop, w: wrapper.offsetWidth, h: wrapper.offsetHeight }),
    destroy() {
      stop();
      // The editor destroys a block while React may be mid-render, which it does not allow a root to unmount in.
      setTimeout(() => root.unmount(), 0);
    },
  };
}
