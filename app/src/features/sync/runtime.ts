// The Sync page's state: the last view from the host, refreshed after every action, every 15 seconds while
// Settings > Sync shows, and every minute for the title bar notice. Nothing runs before either asks.

import { useEffect } from 'react';
import { commandContext } from '../../commands/registry';
import { createStore, useStore } from '../../state/store';
import { t } from '../../strings/t';
import { showToast } from '../../ui';
import type { SyncClient, SyncView } from './types';

export const syncStore = createStore<SyncView | null>(null, 'sync view');

/** Whether Settings > Sync shows the Change passphrase form; the palette command opens it. */
export const passphraseAsked = createStore<boolean>(false, 'sync passphrase form');

export function syncClient(): SyncClient {
  return commandContext('menu').platform.sync;
}

/** Keeps the view, and says so when pages came back since the last one. */
function keep(view: SyncView): void {
  const count = view.status.restored - (syncStore.get()?.status.restored ?? 0);
  syncStore.set(view);
  if (count > 0) showToast({ id: 'sync-restored', message: t('sync.restored', { count }), keepOnPageChange: true });
}

/** Reads the view again. A failure keeps the last one. */
export async function refreshSync(): Promise<SyncView | null> {
  try {
    const view = await syncClient().status();
    keep(view);
    return view;
  } catch {
    return syncStore.get();
  }
}

export function setView(view: SyncView): void {
  keep({ ...view, recoveryKey: undefined });
}

const same = <T>(value: T) => value;

export function useSyncView(): SyncView | null {
  return useStore(syncStore, same);
}

/** Refreshes now and every `every` milliseconds while mounted, unless `enabled` is false. */
export function useSyncPolling(every: number, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    void refreshSync();
    const timer = window.setInterval(() => void refreshSync(), every);
    return () => window.clearInterval(timer);
  }, [every, enabled]);
}
