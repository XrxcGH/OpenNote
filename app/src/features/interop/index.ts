// The interop feature's public face for other features: what an export covers, and the tree the host needs for it, and
// opening Import notes on a file that is already on this PC.
import { lazy } from 'react';
import { isEnabled } from '../../app/flags';
import { commandContext } from '../../commands/registry';
import type { Platform } from '../../platform/types';
import type { NotesService } from '../../services/notes/types';
import { showOverlay } from '../../shell/commandbar/overlays';

export { collectRequest, pageCount, resolveTarget } from './exportTarget';
export type { ExportChoice, ExportTarget } from './exportTarget';

const LazyImport = lazy(() => import('./ImportDialog'));

/** Opens Import notes on a file that is already on this PC, at the review step. Nothing is added until Import. */
export function importFile(path: string): void {
  const context = commandContext('palette');
  showOverlay('interop-import', LazyImport, {
    interop: context.platform.interop,
    notes: context.notes,
    initialPath: path,
  });
}

/** Loads openFiles.ts and starts it, outside the start-up code. A file from a second launch waits until it runs. */
export function installOpenFiles(platform: Platform, notes: NotesService): () => void {
  if (!isEnabled('interop.openFiles')) return () => undefined;
  const loading = import('./openFiles');
  let stopped = false;
  let stop = () => {
    stopped = true;
  };
  void loading.then((files) => {
    if (!stopped) stop = files.installOpenFiles(platform, notes);
  });
  const stopArgs = platform.window.onForwardedArgs((args) => {
    void loading.then(({ openForwarded }) => openForwarded(args));
  });
  return () => {
    stopArgs();
    stop();
  };
}
