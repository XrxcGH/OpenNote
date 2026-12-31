// A page's PDF is drawn from the screen, so a copy is only sent again while its own page is the one shown.
import { describe, expect, it, vi } from 'vitest';
import { createMemoryNotesService } from '../../../services/notes/memory';
import { createFakeConnectors } from '../../connectors';
import { shownMounted } from '../../page';
import { createFakeAccountsHost } from '../fakeHost';
import { keepInStep } from './auto';
import { loadCopies } from './copies';

const platform = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../../commands/registry', async (original) => ({
  ...(await original<typeof import('../../../commands/registry')>()),
  commandContext: () => platform.current,
}));

vi.mock('../../pages', async (original) => ({
  ...(await original<typeof import('../../pages')>()),
  renderShownPage: () =>
    Promise.resolve({ name: 'Shown.pdf', mime: 'application/pdf', bytes: new Uint8Array([1]), title: 'Shown' }),
}));

describe('a PDF copy of a page', () => {
  it('waits, still due, while another page is shown', async () => {
    const notes = createMemoryNotesService({ seed: 'empty' });
    const book = await notes.create({ kind: 'notebook', placement: { parentId: null, beforeId: null }, title: 'B' });
    const section = await notes.create({
      kind: 'section',
      placement: { parentId: book.id, beforeId: null },
      title: 'S',
    });
    const make = (title: string) =>
      notes.create({ kind: 'page', placement: { parentId: section.id, beforeId: null }, title });
    const a = await make('A');
    const b = await make('B');
    const { client } = createFakeConnectors({ connected: { dropbox: 'sam@example.com' } });
    const host = createFakeAccountsHost(() => client);
    platform.current = { notes, platform: { connectors: client, accounts: host } };
    const copy = {
      service: 'dropbox',
      node: a.id,
      scope: 'page',
      format: 'pdf',
      remote: '/a.pdf',
      name: 'A.pdf',
      link: '',
      folder: '',
      sentAt: '2000-01-01T00:00:00Z',
      account: 'sam@example.com',
    };
    host.state.set('sendto-copies', { copies: [copy] });
    host.state.set('sendto-auto', { on: true });

    shownMounted.set({ page: { id: b.id } } as never);
    expect(await keepInStep()).toBe(0);
    expect(host.uploads).toHaveLength(0);
    expect((await loadCopies(host))[0]?.sentAt).toBe(copy.sentAt);

    shownMounted.set({ page: { id: a.id } } as never);
    expect(await keepInStep()).toBe(1);
    expect(host.uploads).toHaveLength(1);
    shownMounted.set(null);
  });
});
