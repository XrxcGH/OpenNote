// What keeps a copy from being sent again over its file: another account is connected now, or the notes have been
// protected with a password since. Both would put notes where the person didn't send them.
import { commandContext } from '../../../commands/registry';
import type { NodeId, NotesService } from '../../../services/notes/types';
import { t } from '../../../strings/t';
import { confirm, showToast } from '../../../ui';
import { connectorsStore, refreshConnectors } from '../../connectors';
import { isConnected, tellNotConnected } from '../run';
import { changedThere, rememberCopy } from './copies';
import type { Destination, LocalFile, SentCopy } from './types';

export const NAMES = {
  drive: 'Google Drive',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  box: 'Box',
  webdav: 'WebDAV',
} as const;
export const CONNECTOR = {
  drive: 'google',
  onedrive: 'microsoft',
  dropbox: 'dropbox',
  box: 'box',
  webdav: 'webdav',
} as const;

/** The account that is connected, or '' when none is or it has no name. */
export function accountOf(connector: string): string {
  const item = connectorsStore.get().items.find((one) => one.id === connector);
  if (item?.state.kind !== 'connected') return '';
  // A WebDAV sign-in has no name, so the server and the time of signing in stand for it.
  return item.state.account || (item.baseUrl ? `${item.baseUrl} ${item.state.connectedUnix}` : '');
}

/** Whether the copy can't be shown to belong to the account that is connected. */
export async function isOtherAccount(copy: SentCopy): Promise<boolean> {
  if (!copy.account) return true;
  const connector = CONNECTOR[copy.service];
  return (await isConnected(connector)) && accountOf(connector) !== copy.account;
}

/**
 * Whether the node is protected: itself, anything it sits in, or a section inside it. 'locked' wins, because locked
 * pages can't be exported.
 */
export async function protectionOf(notes: NotesService, node: NodeId): Promise<'locked' | 'unlocked' | null> {
  const start = await notes.get(node);
  const found = new Set<string>();
  for (let at = start; at; at = at.parentId ? await notes.get(at.parentId) : null) {
    if (at.protected) found.add(at.protected);
  }
  const inside = start ? [start] : [];
  for (let next = inside.pop(); next; next = inside.pop()) {
    if (next.protected) found.add(next.protected);
    else if (next.kind === 'notebook' || next.kind === 'sectionGroup')
      inside.push(...(await notes.listChildren(next.id)));
  }
  if (found.has('locked')) return 'locked';
  return found.has('unlocked') ? 'unlocked' : null;
}

/** What the file that was sent is missing, as sentences for the message about it. */
export async function missingFrom(local: LocalFile, notes: NotesService, node: NodeId): Promise<string[]> {
  const missing = local.leftOut ? [t('accounts.sendTo.leftOut.sent', { names: local.leftOut })] : [];
  if ((await protectionOf(notes, node)) === 'locked') missing.push(t('accounts.sendTo.leftOut.locked'));
  return missing;
}

/** Says, once for a copy, that it is no longer updated and that the old file can still be read. */
export async function warnProtected(copy: SentCopy): Promise<void> {
  if (copy.warnedProtected) return;
  showToast({ message: t('accounts.sendTo.protected.stopped', { name: copy.name, service: NAMES[copy.service] }) });
  // A later send writes a new record without the flag.
  await rememberCopy({ ...copy, warnedProtected: true });
}

/**
 * Whether the copy may be sent again now. A quiet pass says nothing but the one notice about protection; a person who
 * asked is told why not, or asked before protected notes go out.
 */
export async function mayUpdate(copy: SentCopy, quiet: boolean): Promise<boolean> {
  const service = NAMES[copy.service];
  // The account may have changed since the list was read.
  await refreshConnectors();
  if (!(await isConnected(CONNECTOR[copy.service]))) {
    if (!quiet) tellNotConnected(service);
    return false;
  }
  if (await isOtherAccount(copy)) {
    if (!quiet) showToast({ message: t('accounts.sendTo.otherAccount', { name: copy.name }) });
    return false;
  }
  const protection = await protectionOf(commandContext('palette').notes, copy.node as NodeId);
  if (!protection) return true;
  if (quiet) {
    await warnProtected(copy);
    return false;
  }
  if (protection === 'locked') {
    showToast({ message: t('accounts.sendTo.protected.locked', { name: copy.name, service }), tone: 'danger' });
    return false;
  }
  return confirm({
    title: t('accounts.sendTo.protected.title'),
    body: t('accounts.sendTo.protected.body', { service }),
    confirmLabel: t('accounts.sendTo.protected.confirm'),
    danger: true,
  });
}

/**
 * Whether the file at the service may be replaced: nobody changed it there since it was sent, or the person says their
 * notes go over those changes. A quiet pass leaves a changed file, and one that was deleted there, as it is.
 */
export async function mayReplace(copy: SentCopy, destination: Destination, quiet: boolean): Promise<boolean> {
  const now = await destination.stateOf(copy.remote);
  if (!now) return !quiet;
  if (!changedThere(copy, now)) return true;
  const service = NAMES[copy.service];
  if (quiet) {
    if (copy.warnedChanged) return false;
    showToast({ message: t('accounts.sendTo.changedThere.stopped', { name: copy.name, service }) });
    await rememberCopy({ ...copy, warnedChanged: true });
    return false;
  }
  return confirm({
    title: t('accounts.sendTo.changedThere.title', { name: copy.name }),
    body: t('accounts.sendTo.changedThere.body', { service }),
    confirmLabel: t('accounts.sendTo.changedThere.confirm'),
    danger: true,
  });
}
