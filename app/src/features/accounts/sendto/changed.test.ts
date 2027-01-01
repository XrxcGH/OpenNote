// Updating a copy that someone changed at the service: their changes are never replaced without the person saying so.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockServer } from '../../../../../tests/mock-servers/server';
import { addBox, addDrive, addDropbox, addOneDrive, addWebdav } from '../../../../../tests/mock-servers/storage';
import type { StoredFile } from '../../../../../tests/mock-servers/storage';
import { createMemoryNotesService } from '../../../services/notes/memory';
import { createFakeConnectors, refreshConnectors } from '../../connectors';
import { createFakeAccountsHost } from '../fakeHost';
import { destinationFor, sendFile, updateCopy } from './commands';
import { loadCopies } from './copies';
import { accountOf, CONNECTOR } from './guard';
import type { LocalFile, SendService, SentCopy } from './types';

const platform = vi.hoisted(() => ({ current: null as unknown }));
const ui = vi.hoisted(() => ({ showToast: vi.fn(), confirm: vi.fn(() => Promise.resolve(false)) }));
const prepared = vi.hoisted(() => ({ during: undefined as (() => void) | undefined }));
const local: LocalFile = { file: 'P.pdf', name: 'P.pdf', mime: 'application/pdf' };

vi.mock('../../../commands/registry', async (original) => ({
  ...(await original<typeof import('../../../commands/registry')>()),
  commandContext: () => platform.current,
}));
vi.mock('../../../ui', async (original) => ({ ...(await original<typeof import('../../../ui')>()), ...ui }));
vi.mock('./render', async (original) => ({
  ...(await original<typeof import('./render')>()),
  prepare: async (host: { tempWrite(file: string, part: object): Promise<unknown> }) => {
    await host.tempWrite('P.pdf', { kind: 'text', text: 'FROM-NOTES' });
    prepared.during?.();
    return local;
  },
}));

const SERVERS: Record<SendService, (server: MockServer) => { files: Map<string, StoredFile> }> = {
  drive: (server) => addDrive(server, []),
  onedrive: (server) => addOneDrive(server, []),
  dropbox: (server) => addDropbox(server, []),
  box: (server) => addBox(server, []),
  webdav: (server) => addWebdav(server, []),
};
const SERVICES = Object.keys(SERVERS) as SendService[];

/** A page that was sent once. */
async function rig(service: SendService) {
  const server = new MockServer();
  const { files } = SERVERS[service](server);
  const connector = CONNECTOR[service];
  const { client } = createFakeConnectors({
    respond: server.respond,
    ...(service === 'webdav' ? {} : { connected: { [connector]: 'sam@example.com' } }),
  });
  if (service === 'webdav') {
    await client.connect('webdav', { token: 'sam:app-password', baseUrl: 'https://files.example.org/dav/' });
  }
  const notes = createMemoryNotesService({ seed: 'empty' });
  const book = await notes.create({ kind: 'notebook', placement: { parentId: null, beforeId: null }, title: 'B' });
  const host = createFakeAccountsHost(() => client);
  platform.current = { notes, platform: { connectors: client, accounts: host } };
  await refreshConnectors(client);
  await host.tempWrite('P.pdf', { kind: 'text', text: 'FIRST' });
  const copy = await sendFile(destinationFor(service, host), local, {
    node: book.id,
    scope: 'notebook',
    format: 'pdf',
    folder: null,
    folderName: '',
    host,
  });
  expect(copy.account).toBe(accountOf(connector));
  const file = [...files.values()][0] as StoredFile;
  const now = () => [...files.values()][0]?.content;
  const edit = (modified?: string) => Object.assign(file, { content: 'THEIRS', versions: file.versions + 1, modified });
  const saved = async () => (await loadCopies(host))[0] as SentCopy;
  return { files, host, copy, edit, now, saved };
}

afterEach(() => vi.clearAllMocks());

it('counts a change made while the file was being sent as one that was not sent', async () => {
  const { copy, saved } = await rig('dropbox');
  const before = Date.now();
  vi.useFakeTimers({ now: before, toFake: ['Date'] });
  prepared.during = () => vi.setSystemTime(before + 60_000);
  expect(await updateCopy(copy, true)).toBe(true);
  vi.useRealTimers();
  prepared.during = undefined;
  expect(Date.parse((await saved()).sentAt)).toBe(before);
});

describe.each(SERVICES)('a copy on %s', (service) => {
  it('is updated again and again while nobody else changes it', async () => {
    const { copy, now, saved } = await rig(service);
    expect(await updateCopy(copy, true)).toBe(true);
    expect(await updateCopy(await saved(), true)).toBe(true);
    expect(now()).toBe('FROM-NOTES');
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('keeps what someone wrote there, and asks before it is replaced', async () => {
    const { copy, edit, now, saved } = await rig(service);
    edit();
    expect(await updateCopy(copy, true)).toBe(false);
    expect(await updateCopy(await saved(), true)).toBe(false);
    // Said once, not every quarter of an hour.
    expect(ui.showToast).toHaveBeenCalledOnce();
    expect(now()).toBe('THEIRS');
    expect(ui.confirm).not.toHaveBeenCalled();
    expect(await updateCopy(copy)).toBe(false);
    expect(now()).toBe('THEIRS');
    ui.confirm.mockResolvedValueOnce(true);
    expect(await updateCopy(copy)).toBe(true);
    expect(now()).toBe('FROM-NOTES');
  });

  it('goes by the time when an older OpenNote sent it', async () => {
    const { copy, edit, now } = await rig(service);
    const older = { ...copy, version: undefined, sentAt: '2026-10-01T10:00:00.000Z' };
    edit('2026-10-02T10:00:00.000Z');
    expect(await updateCopy(older, true)).toBe(false);
    expect(now()).toBe('THEIRS');
    edit('2026-10-01T09:59:59.000Z');
    expect(await updateCopy(older, true)).toBe(true);
  });

  it('is not made again on its own after someone deleted it', async () => {
    const { copy, files } = await rig(service);
    files.clear();
    expect(await updateCopy(copy, true)).toBe(false);
    expect(files.size).toBe(0);
  });
});
