// The files of a deleted recording (walk 13 T4-E06-4). Deleting a recording takes its block, its entry, and its
// tracks out of the page in one step. Undo brings them back, so the audio and timeline files stay while Undo can
// still need them. Once the page closes, or the app exits, Undo can't, and the files of every recording that is
// still deleted go from the page's assets folder. A crash before then leaves files that nothing refers to, which
// the core's clean-up removes.
import { commandContext } from '../../../commands/registry';
import { enhancedTracks } from '../../../core/audio';
import type { RecordingEntry } from '../../../core/audio';
import { beforeExit } from '../../../registries';
import type { AppliedFrame, Edit, OpenPage } from '../../../services/pages/types';
import { shownPage as shownOpenPage } from '../history/shown';
import { shownQueue } from '../sync/shown';
import { entryOf } from './entries';
import { recordingUi } from './state';

interface Held {
  page: OpenPage;
  entry: RecordingEntry;
  /** Undo, or another window, brought the recording back. */
  back: boolean;
  stop: () => void;
}

/** The deleted recordings whose files wait for the delete to be final, by recording ID. */
const held = new Map<string, Held>();

/**
 * Keeps a deleted recording's files until its page closes, and follows Undo and Redo: this window's steps come
 * through its sync queue, and other windows' through the page.
 */
export function holdDeletedFiles(page: OpenPage, entry: RecordingEntry): void {
  held.get(entry.id)?.stop();
  const tracks = new Set([...entry.tracks, ...enhancedTracks(entry)].map((track) => track.asset));
  const item: Held = { page, entry, back: false, stop: () => undefined };
  const follow = (frame: AppliedFrame) => {
    const recordings = (frame.page?.view as { recordings?: Record<string, unknown> } | undefined)?.recordings;
    if (recordings && Object.hasOwn(recordings, entry.id)) {
      item.back = recordings[entry.id] !== null && typeof recordings[entry.id] === 'object';
      return;
    }
    for (const [asset, value] of Object.entries(frame.assets)) {
      if (tracks.has(asset)) item.back = value !== null;
    }
  };
  const stopSteps = shownQueue.get()?.onStep(follow);
  const stopFrames = page.onFrame(follow);
  item.stop = () => {
    stopSteps?.();
    stopFrames();
  };
  held.set(entry.id, item);
  watch();
}

/** The recordings whose files wait, for tests. */
export const heldDeletedFiles = (): readonly string[] => [...held.keys()];

/** True when Undo brought the recording back, or a recording still writes the files. */
const inUse = (item: Held) => item.back || recordingUi.get().recording === item.entry.id;

/**
 * Deletes the files of the held recordings of pages other than `keep`, after their pages saved without them. A
 * recording that Undo brought back is let go and keeps its files.
 */
export async function sweepDeletedFiles(keep: OpenPage | null = null): Promise<void> {
  const due = [...held.values()].filter((item) => item.page !== keep);
  for (const item of due) {
    held.delete(item.entry.id);
    item.stop();
  }
  const audio = commandContext('commandBar').platform.audio;
  for (const item of due) {
    if (inUse(item)) continue;
    await item.page.saveNow().catch(() => undefined);
    try {
      const dir = await audio.assetsDir(item.page.id);
      await audio.deleteFiles(dir, item.entry);
      const copy = enhancedTracks(item.entry);
      if (copy.length > 0) await audio.deleteFiles(dir, { ...item.entry, tracks: copy });
    } catch (error) {
      const why = `The files of recording ${item.entry.id} stay: ${String(error)}`;
      commandContext('commandBar').platform.log('warn', why);
    }
  }
}

let watching = false;

/** Sweeps when the shown page changes and before the app exits. */
function watch(): void {
  if (watching) return;
  watching = true;
  shownOpenPage.subscribe(() => void sweepDeletedFiles(shownOpenPage.get()));
  beforeExit.register({
    id: 'audio.deletedFiles',
    order: 20,
    run: async () => {
      await sweepDeletedFiles();
      return { ok: true };
    },
  });
}

/**
 * The steps that take deleted recordings' entries and tracks out of the page, beside the step that deletes their
 * blocks, so one Undo brings all of it back. Their files stay until the delete is final (walk 13 T4-E06-4).
 */
export function forgetRecordings(recordings: readonly string[]): Edit[] {
  const page = shownOpenPage.get();
  const edits: Edit[] = [];
  for (const recording of recordings) {
    edits.push({ edit: 'setPage', view: { recordings: { [recording]: null } } });
    const entry = entryOf(recording);
    if (!entry) continue;
    if (page) holdDeletedFiles(page, entry);
    // Every track, and its enhanced copy: one the table doesn't list is already gone, which the core allows.
    for (const track of [...entry.tracks, ...enhancedTracks(entry)]) {
      edits.push({ edit: 'removeAsset', asset: track.asset });
    }
  }
  return edits;
}
