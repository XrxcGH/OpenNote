// Deleting a recording recovered after a crash, from its own button (walk 12 T4-E06-4). It asks as deleting any
// recording asks, then takes the block, its entry, and its partial files out of the page in one step. Undo in the
// message brings all three back; once nothing refers to the files, the page's clean-up deletes them.
import type { RecordingEntry } from '../../../core/audio';
import type { BlockJson } from '../../../services/pages/types';
import { t } from '../../../strings/t';
import { confirm, showToast } from '../../../ui';
import { shownQueue } from '../sync/shown';
import { removeBlock } from './blocks';
import { recordingDeletePrompt } from './deletePrompt';

export async function deleteRecovered(block: BlockJson, entry: RecordingEntry): Promise<void> {
  const prompt = recordingDeletePrompt([block]);
  if (prompt && !(await confirm({ ...prompt, danger: true }))) return;
  await removeBlock(block.id, entry.id);
  showToast({
    message: prompt?.done ?? t('page.object.deleted', { count: 1 }),
    action: { label: t('page.object.undo'), run: () => void shownQueue.get()?.undo() },
  });
}
