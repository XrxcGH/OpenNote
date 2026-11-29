// Back up now, from the palette and from Settings > Storage. With no backup folder chosen yet the shell refuses,
// so this asks for one and offers the setting, instead of "The backup could not run." (full walk A-A03-5).

import { navigate } from '../../app/location';
import { shellCall } from '../../platform/shellqol';
import { formatDate } from '../../strings/format';
import { t } from '../../strings/t';
import { showToast } from '../../ui';

/** The cause of a failed backup in words, from the error the shell records: it starts with the kind of file error,
 * as in "Offline at E:/Backups (os error 3)". The raw error, with its path and code, stays out of sight. */
function backupCause(error: string | null): string | null {
  const kind = /^[A-Za-z]+/.exec(error ?? '')?.[0];
  if (kind === 'Offline' || kind === 'NotFound') return t('qol.backup.causeMissing');
  if (kind === 'Blocked' || kind === 'ReadOnlyFile') return t('qol.backup.causeBlocked');
  if (kind === 'DiskFull') return t('qol.backup.causeFull');
  return null;
}

/** The line about a backup that did not finish, with its cause when it is known (walk 12, T2-E02-12). */
export function backupFailureText(at: string, error: string | null): string {
  const cause = backupCause(error);
  const when = t('qol.backup.lastFailed', { when: formatDate(at) });
  return cause ? `${when} ${cause}` : when;
}

/** Runs a backup now. Resolves true when it finished. */
export async function runBackupNow(): Promise<boolean> {
  const status = await shellCall<{ config?: { destination?: string } } | null>('backup.status').catch(() => null);
  if (!status?.config?.destination?.trim()) {
    showToast({
      message: t('qol.backup.needsFolder'),
      action: {
        label: t('qol.backup.choose'),
        run: () => navigate({ view: 'settings', section: 'storage' }),
      },
    });
    return false;
  }
  try {
    // The run resolves with its record even when a notebook failed to copy, so the record says how it went.
    const record = await shellCall<{ ok?: boolean; error?: string | null } | null>('backup.run');
    if (record?.ok === false) {
      const cause = backupCause(record.error ?? null) ?? t('qol.backup.failed');
      showToast({ message: cause, tone: 'danger' });
      return false;
    }
    showToast({ message: t('qol.backup.done') });
    return true;
  } catch {
    showToast({ message: t('qol.backup.failed'), tone: 'danger' });
    return false;
  }
}

/** How many copies each kind of backup keeps, as the shell clamps them (src-tauri/src/shellqol/backup.rs). */
export const COPY_RANGES = {
  daily: [1, 60],
  weekly: [0, 52],
  monthly: [0, 60],
} as const satisfies Record<string, readonly [number, number]>;

/** The whole number a copies box holds, or null when the text is not one in `range`. */
export function parseCopies(text: string, [min, max]: readonly [number, number]): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= min && value <= max ? value : null;
}
