// A copy is only sent again to the account it came from, and protected notes don't go out on their own.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotesService } from '../../../services/notes/memory';
import { fakeProtection } from '../../../services/notes/memory/protection';
import { createFakeConnectors, refreshConnectors } from '../../connectors';
import { createFakeAccountsHost } from '../fakeHost';
import { syncCopies, updateCopy } from './commands';
import { loadCopies } from './copies';
import { missingFrom, protectionOf } from './guard';
import { leftOutPages } from './render';
import type { SentCopy } from './types';

const platform = vi.hoisted(() => ({ current: null as unknown }));
const ui = vi.hoisted(() => ({ showToast: vi.fn(), confirm: vi.fn(() => Promise.resolve(false)) }));

vi.mock('../../../commands/registry', async (original) => ({
  ...(await original<typeof import('../../../commands/registry')>()),
  commandContext: () => platform.current,
}));

vi.mock('../../../ui', async (original) => ({ ...(await original<typeof import('../../../ui')>()), ...ui }));

vi.mock('../../pages', async (original) => ({
  ...(await original<typeof import('../../pages')>()),
  renderShownPage: () => Promise.resolve(null),
}));

async function rig(account: string | undefined) {
  const notes = createMemoryNotesService({ seed: 'empty' });
  const book = await notes.create({ kind: 'notebook', placement: { parentId: null, beforeId: null }, title: 'B' });
  const section = await notes.create({ kind: 'section', placement: { parentId: book.id, beforeId: null }, title: 'S' });
  const page = await notes.create({ kind: 'page', placement: { parentId: section.id, beforeId: null }, title: 'P' });
  const { client } = createFakeConnectors({ connected: { dropbox: 'b@example.com' } });
  const host = createFakeAccountsHost(() => client);
  platform.current = { notes, platform: { connectors: client, accounts: host } };
  await refreshConnectors(client);
  const copy: SentCopy = {
    service: 'dropbox',
    node: page.id,
    scope: 'page',
    format: 'pdf',
    remote: '/p.pdf',
    name: 'P.pdf',
    link: '',
    folder: '',
    sentAt: '2000-01-01T00:00:00Z',
    ...(account === undefined ? {} : { account }),
  };
  host.state.set('sendto-copies', { copies: [copy] });
  return { notes, book, section, page, host, copy };
}

const messages = () => ui.showToast.mock.calls.map(([toast]) => (toast as { message: string }).message);

afterEach(() => {
  fakeProtection.clear();
  vi.clearAllMocks();
});

describe('a copy from another account', () => {
  it.each(['a@example.com', '', undefined])('is not sent again (account %s)', async (account) => {
    const { host, copy } = await rig(account);
    expect(await updateCopy(copy, true)).toBe(false);
    expect(messages()).toEqual([]);
    expect(await updateCopy(copy)).toBe(false);
    expect(messages()).toEqual([expect.stringContaining('Send it again')]);
    expect(host.uploads).toHaveLength(0);
  });

  it('is counted once by a sync, which claims nothing', async () => {
    const { host } = await rig('a@example.com');
    expect(await syncCopies()).toBe(0);
    expect(messages()).toEqual([expect.stringContaining('1 copy wasn’t updated')]);
    expect(host.uploads).toHaveLength(0);
  });
});

describe('a copy of protected notes', () => {
  const protect = (id: string, state: 'locked' | 'unlocked' = 'unlocked') =>
    fakeProtection.set(id, { state, password: 'password', hello: false });

  it('is skipped quietly while the section is unlocked, and says so only once', async () => {
    const { host, section, copy } = await rig('b@example.com');
    protect(section.id);
    expect(await updateCopy(copy, true)).toBe(false);
    const saved = (await loadCopies(host))[0] as SentCopy;
    expect(saved.warnedProtected).toBe(true);
    expect(await updateCopy(saved, true)).toBe(false);
    expect(messages()).toEqual([expect.stringContaining('can still read it')]);
    expect(host.uploads).toHaveLength(0);
  });

  it('asks before a manual update, and Cancel sends nothing', async () => {
    const { host, section, copy } = await rig('b@example.com');
    protect(section.id);
    expect(await updateCopy(copy)).toBe(false);
    expect(ui.confirm).toHaveBeenCalledOnce();
    expect(host.uploads).toHaveLength(0);
  });

  it('counts a notebook that holds a protected section', async () => {
    const { notes, book, section } = await rig('b@example.com');
    expect(await protectionOf(notes, book.id)).toBeNull();
    protect(section.id, 'locked');
    expect(await protectionOf(notes, book.id)).toBe('locked');
  });

  it('is named when a sent notebook has a locked section', async () => {
    const { notes, book, section } = await rig('b@example.com');
    const file = { file: 'f', name: 'B.docx', mime: 'm' };
    expect(await missingFrom(file, notes, book.id)).toEqual([]);
    protect(section.id, 'locked');
    expect(await missingFrom(file, notes, book.id)).toEqual([expect.stringContaining('Locked sections were left out')]);
  });
});

describe('an export that skipped pages', () => {
  const loss = (examples: string[]) => ({ outcome: 'skipped' as const, why: 'w', examples, pages: 0 });

  it('names the pages and counts the rest', () => {
    const result = { pages: 1, losses: [loss(['page "A"', 'page "Say \\"hi\\""', 'page "C"'])] };
    expect(leftOutPages(result, 6)).toBe('“A”, “Say "hi"”, “C”, and 2 more');
  });

  it('ignores a skipped part of a page', () => {
    expect(leftOutPages({ pages: 1, losses: [loss(['a block of type audio', 'the image x'])] }, 1)).toBeUndefined();
  });
});
