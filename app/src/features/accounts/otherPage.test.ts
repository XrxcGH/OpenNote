// The page that is posted, handed in, or sent is the one the command was run on, also when the person opens another page
// while the channels or courses load. The other page may be one that nobody else should read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockServer } from '../../../../tests/mock-servers/server';
import { addCanvas } from '../../../../tests/mock-servers/lms';
import { addSlack, addTeams } from '../../../../tests/mock-servers/chat';
import { createMemoryNotesService } from '../../services/notes/memory';
import { createFakeConnectors, refreshConnectors } from '../connectors';
import { shownMounted } from '../page';
import { createFakeAccountsHost } from './fakeHost';
import { submitPage } from './lms/commands';
import { prepare } from './sendto/render';
import { shareSlack, shareTeams } from './share/commands';

const platform = vi.hoisted(() => ({ current: null as unknown }));
const ui = vi.hoisted(() => ({ showToast: vi.fn() }));
const person = vi.hoisted(() => ({ during: undefined as (() => void) | undefined, kind: 'pdf' }));

vi.mock('../../commands/registry', async (original) => ({
  ...(await original<typeof import('../../commands/registry')>()),
  commandContext: () => platform.current,
}));
vi.mock('../../ui', async (original) => ({ ...(await original<typeof import('../../ui')>()), ...ui }));
vi.mock('../pages', async (original) => ({
  ...(await original<typeof import('../pages')>()),
  renderShownPage: () => {
    const title = (shownMounted.get()?.page.id as string | undefined) ?? '';
    return Promise.resolve({ name: `${title}.pdf`, mime: 'application/pdf', bytes: new Uint8Array([1]), title });
  },
}));
vi.mock('./ui/prompts', async (original) => ({
  ...(await original<typeof import('./ui/prompts')>()),
  pickOne: (options: { choices: { id: string; value: unknown }[] }) => {
    person.during?.();
    const wanted = options.choices.find((one) => one.id === person.kind) ?? options.choices[0];
    return Promise.resolve(wanted?.value ?? null);
  },
}));

const show = (id: string) => shownMounted.set({ page: { id } } as never);

async function rig() {
  const server = new MockServer();
  addSlack(server, [{ id: 'C1', name: 'biology', is_member: true }]);
  addTeams(server, [{ id: 't1', displayName: 'Biology', channels: [{ id: 'c1', displayName: 'General' }] }]);
  addCanvas(server, 'canvas.example.edu', [{ id: 1, name: 'Biology', assignments: [{ id: 2, name: 'Lab' }] }]);
  const { client } = createFakeConnectors({
    connected: { slack: 'sam', microsoft: 'sam@example.com' },
    respond: server.respond,
  });
  await client.connect('canvas', { token: 'canvas-token-1234', baseUrl: 'https://canvas.example.edu' });
  const notes = createMemoryNotesService({ seed: 'empty' });
  const host = createFakeAccountsHost(() => client);
  platform.current = { notes, platform: { connectors: client, accounts: host } };
  await refreshConnectors(client);
  return { server, host };
}

beforeEach(() => show('lab-report'));
afterEach(() => {
  shownMounted.set(null);
  person.during = undefined;
  person.kind = 'pdf';
  vi.clearAllMocks();
});

describe.each([
  ['Slack', shareSlack],
  ['Teams', shareTeams],
  ['the school', submitPage],
] as const)('a page for %s', (_name, run) => {
  it.each(['pdf', 'link'])('goes out as a %s while it is the page shown', async (kind) => {
    const { server, host } = await rig();
    person.kind = kind;
    await run();
    const sent = host.uploads.length + server.requests.filter((one) => one.body?.includes('lab-report')).length;
    expect(sent).toBeGreaterThan(0);
  });

  it.each(['pdf', 'link'])('stays here as a %s when another page was opened meanwhile', async (kind) => {
    const { server, host } = await rig();
    person.kind = kind;
    person.during = () => show('diary');
    await run();
    expect(host.uploads).toHaveLength(0);
    expect(server.requests.filter((one) => one.body?.includes('diary'))).toEqual([]);
    expect(ui.showToast).toHaveBeenCalledOnce();
  });
});

it('sends no selection from another page', async () => {
  const { host } = await rig();
  show('diary');
  expect(await prepare(host, 'selection', 'png', 'lab-report' as never, 'Lab report')).toBe('notShown');
});
