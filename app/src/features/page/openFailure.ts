// Why a page couldn't open, in words the person can act on (spec 14.5 and 5.7). A damaged page.json can be put back
// from the page's newest saved version, and a page from a newer OpenNote is left unchanged. When the notes folder
// itself is gone, as when it was deleted or its drive was removed, the page says so, and it offers to choose a folder
// (walk 12, T2-E02-10).
import type { FolderCheck } from '../../platform/bindings/FolderCheck';
import type { PageServiceError } from '../../services/pages/types';
import { t } from '../../strings/t';

export type OpenFailure = 'damaged' | 'newerFormat' | 'folderMissing' | 'other';

export function openFailureOf(error: unknown): OpenFailure {
  const code: string | undefined = (error as Partial<PageServiceError> | null)?.code;
  return code === 'damaged' || code === 'newerFormat' ? code : 'other';
}

/** Like `openFailureOf`, but a failure with no own message asks `folderGone` whether the notes folder is missing. */
export async function explainOpenFailure(error: unknown, folderGone: () => Promise<boolean>): Promise<OpenFailure> {
  const failure = openFailureOf(error);
  if (failure !== 'other') return failure;
  const gone = await folderGone().catch(() => false);
  return gone ? 'folderMissing' : 'other';
}

/** The part of the host that tells where the notes folder is and what it holds. */
export interface FolderProbe {
  status(): Promise<{ proposedNotesFolder: string }>;
  checkNotesFolder(path: string): Promise<FolderCheck>;
}

/** Whether the notes folder in use (the chosen one, else the default) is missing. A missing folder checks as
 * "will be created". */
export async function notesFolderGone(install: FolderProbe, chosen: string | null): Promise<boolean> {
  const folder = chosen || (await install.status()).proposedNotesFolder;
  if (!folder) return false;
  return (await install.checkNotesFolder(folder)).kind === 'willCreate';
}

export function openFailureText(failure: OpenFailure): string {
  if (failure === 'damaged') return t('page.openDamaged');
  if (failure === 'newerFormat') return t('page.openNewer');
  if (failure === 'folderMissing') return t('page.openFolderMissing');
  return t('page.openFailed');
}
