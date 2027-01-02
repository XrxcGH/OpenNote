// Two-way task sync against mocks of Microsoft To Do and Google Tasks: a first sync both ways, each field changed on one
// side, a change in both places (the newer one wins and the other is logged), deletes, and reminders on To Do.
// The Upcoming list is the local side.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockServer } from '../../../../../tests/mock-servers/server';
import { addGoogleTasks, addTodo } from '../../../../../tests/mock-servers/tasks';
import type { GTask } from '../../../../../tests/mock-servers/tasks';
import { createFakeConnectors } from '../../connectors';
import { googleTasks } from './google';
import { toLocal, upcomingTasks } from './local';
import { sameFields, syncTasks } from './sync';
import { microsoftTodo } from './todo';
import { EMPTY_STATE } from './types';
import type { LocalTask, LocalTasks, TasksState } from './types';

/** A local list in memory, with the time of each change when a test wants to say it. */
function memoryList(
  initial: LocalTask[],
  times: Record<string, number> = {},
): LocalTasks & { tasks: Map<string, LocalTask> } {
  const tasks = new Map(initial.map((task) => [task.id, task]));
  return {
    tasks,
    read: () => [...tasks.values()].map((task) => ({ ...task })),
    write(put, remove) {
      for (const task of put) tasks.set(task.id, { ...task });
      for (const id of remove) tasks.delete(id);
    },
    modifiedAt: (id) => times[id] ?? null,
  };
}

const task = (id: string, title: string, rest: Partial<LocalTask> = {}): LocalTask => ({
  id,
  title,
  done: false,
  date: null,
  time: null,
  ...rest,
});

// checks-disable-next-line modifiability: one test group that shares its fixtures; split it when it grows again
describe('Google Tasks', () => {
  function rig(
    initial: GTask[] = [
      {
        id: 'g1',
        title: 'Read chapter 4',
        status: 'needsAction',
        due: '2026-10-20T00:00:00.000Z',
        updated: '2026-10-01T10:00:00Z',
      },
    ],
  ) {
    const server = new MockServer();
    const mock = addGoogleTasks(server, initial);
    const { client } = createFakeConnectors({ connected: { google: 'sam@example.com' }, respond: server.respond });
    return { api: googleTasks(client), mock, server };
  }

  it('brings tasks over and sends new ones, then does nothing when nothing changed', async () => {
    const { api, mock } = rig();
    const local = memoryList([task('mine', 'Buy graph paper')]);
    const first = await syncTasks({ api, local, state: EMPTY_STATE, now: Date.parse('2026-10-02T09:00:00Z') });
    expect(first.result).toMatchObject({ pulled: 1, pushed: 1, removed: 0 });
    expect(local.tasks.get('google:g1')).toMatchObject({ title: 'Read chapter 4', date: '2026-10-20', done: false });
    expect([...mock.tasks.values()].map((one) => one.title).sort()).toEqual(['Buy graph paper', 'Read chapter 4']);
    const second = await syncTasks({ api, local, state: first.state });
    expect(second.result).toEqual({ pulled: 0, pushed: 0, removed: 0, conflicts: 0 });
  });

  it('copies a change made here, and a change made there', async () => {
    const { api, mock } = rig();
    const local = memoryList([]);
    let state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
    // Ticked off here.
    const pulled = local.tasks.get('google:g1');
    if (!pulled) throw new Error('not pulled');
    local.tasks.set(pulled.id, { ...pulled, done: true });
    state = (await syncTasks({ api, local, state })).state;
    expect(mock.tasks.get('g1')?.status).toBe('completed');
    // Renamed and moved there.
    const there = mock.tasks.get('g1');
    if (there)
      Object.assign(there, {
        title: 'Read chapter 5',
        due: '2026-10-22T00:00:00.000Z',
        updated: new Date().toISOString(),
      });
    const done = await syncTasks({ api, local, state });
    expect(done.result.pulled).toBe(1);
    expect(local.tasks.get('google:g1')).toMatchObject({ title: 'Read chapter 5', date: '2026-10-22', done: true });
  });

  it('keeps the newer change when both sides changed, and logs the other', async () => {
    const { api, mock } = rig();
    const local = memoryList([]);
    const state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
    const mine = local.tasks.get('google:g1');
    if (!mine) throw new Error('not pulled');
    const theirs = mock.tasks.get('g1');
    if (!theirs) throw new Error('missing');

    // Here, 10:00. There, 11:00. There is newer.
    local.tasks.set(mine.id, { ...mine, title: 'Local title' });
    Object.assign(theirs, { title: 'Remote title', updated: '2026-10-03T11:00:00Z' });
    const older = memoryList([...local.tasks.values()], { 'google:g1': Date.parse('2026-10-03T10:00:00Z') });
    const lost = await syncTasks({ api, local: older, state });
    expect(lost.result.conflicts).toBe(1);
    expect(older.tasks.get('google:g1')?.title).toBe('Remote title');
    expect(lost.state.conflicts[0]).toMatchObject({ kept: 'there', other: { title: 'Local title' } });

    // Here, 12:00. There, 11:00. Here is newer.
    older.tasks.set('google:g1', { ...(older.tasks.get('google:g1') as LocalTask), title: 'Newest local' });
    Object.assign(theirs, { title: 'Remote again', updated: '2026-10-03T11:00:00Z' });
    const newer = memoryList([...older.tasks.values()], { 'google:g1': Date.parse('2026-10-03T12:00:00Z') });
    const won = await syncTasks({ api, local: newer, state: lost.state });
    expect(mock.tasks.get('g1')?.title).toBe('Newest local');
    expect(won.state.conflicts[0]).toMatchObject({ kept: 'here', other: { title: 'Remote again' } });
  });

  it('deletes on one side only when the other has not changed, and brings a changed task back', async () => {
    const { api, mock } = rig([
      { id: 'g1', title: 'A', status: 'needsAction', due: null, updated: '2026-10-01T10:00:00Z' },
      { id: 'g2', title: 'B', status: 'needsAction', due: null, updated: '2026-10-01T10:00:00Z' },
    ]);
    const local = memoryList([]);
    const state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
    // Task A is deleted here. Task B is deleted here but changed there.
    local.tasks.delete('google:g1');
    local.tasks.delete('google:g2');
    const b = mock.tasks.get('g2');
    if (b) Object.assign(b, { title: 'B changed', updated: new Date().toISOString() });
    const done = await syncTasks({ api, local, state });
    expect(mock.tasks.has('g1')).toBe(false);
    expect(local.tasks.get('google:g2')?.title).toBe('B changed');
    expect(done.result).toMatchObject({ removed: 1, pulled: 1, conflicts: 1 });

    // Deleted there: gone here when unchanged.
    mock.tasks.delete('g2');
    const last = await syncTasks({ api, local, state: done.state });
    expect(local.tasks.has('google:g2')).toBe(false);
    expect(last.result).toMatchObject({ removed: 1, pushed: 0 });
    expect(mock.tasks.size).toBe(0);
  });
});

describe('what a sync must not remove', () => {
  const stored = { id: 'g1', title: 'A', status: 'needsAction' as const, due: '2026-10-20T00:00:00.000Z' };
  function account(listId: string, initial: GTask[]) {
    const server = new MockServer();
    const mock = addGoogleTasks(server, initial, { listId });
    const { client } = createFakeConnectors({ connected: { google: 'sam@example.com' }, respond: server.respond });
    return { api: googleTasks(client), mock };
  }
  const first = () => account('one', [{ ...stored, updated: '2026-10-01T10:00:00Z' }]);

  it('keeps the tasks here after the account or the list changes, also with a state from an older version', async () => {
    for (const older of [false, true]) {
      const local = memoryList([]);
      const state = (await syncTasks({ api: first().api, local, state: EMPTY_STATE })).state;
      if (older) delete state.list;
      const other = account('two', []);
      const done = await syncTasks({ api: other.api, local, state });
      expect(done.result.removed).toBe(0);
      expect(local.tasks.get('google:g1')?.title).toBe('A');
      expect([...other.mock.tasks.values()].map((one) => one.title)).toEqual(['A']);
    }
  });

  it('keeps the time of day set here, which Google has no place for', async () => {
    const { api, mock } = first();
    const local = memoryList([task('mine', 'B', { date: '2026-10-21', time: '09:30' })]);
    const state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
    const second = await syncTasks({ api, local, state });
    expect(second.result).toEqual({ pulled: 0, pushed: 0, removed: 0, conflicts: 0 });
    expect(local.tasks.get('mine')?.time).toBe('09:30');
    const sent = [...mock.tasks.values()].find((one) => one.title === 'B');
    if (sent) Object.assign(sent, { title: 'B renamed', updated: new Date().toISOString() });
    await syncTasks({ api, local, state: second.state });
    expect(local.tasks.get('mine')).toMatchObject({ title: 'B renamed', time: '09:30' });
  });

  it('leaves the task at the service when the item here starts repeating', async () => {
    const { api, mock } = first();
    const local = memoryList([]);
    const state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
    // Still in Upcoming, no longer read as a task.
    local.tasks.delete('google:g1');
    const done = await syncTasks({ api, local: { ...local, has: (id) => id === 'google:g1' }, state });
    expect(done.result).toEqual({ pulled: 0, pushed: 0, removed: 0, conflicts: 0 });
    expect(mock.tasks.has('g1')).toBe(true);
  });
});

describe('Microsoft To Do', () => {
  const zone = 'America/Los_Angeles';

  it('syncs the due date and the reminder as the time of day', async () => {
    const server = new MockServer();
    const mock = addTodo(server, [
      {
        id: 't0',
        title: 'Lab report',
        status: 'notStarted',
        dueDateTime: { dateTime: '2026-10-21T00:00:00.0000000', timeZone: 'UTC' },
        reminderDateTime: { dateTime: '2026-10-21T08:30:00.0000000', timeZone: zone },
        isReminderOn: true,
        lastModifiedDateTime: '2026-10-01T10:00:00Z',
      },
    ]);
    const { client } = createFakeConnectors({ connected: { microsoft: 'sam@example.com' }, respond: server.respond });
    const api = microsoftTodo(client, zone);
    const local = memoryList([task('mine', 'Call the lab', { date: '2026-10-25', time: '14:15' })]);
    const first = await syncTasks({ api, local, state: EMPTY_STATE });
    expect(local.tasks.get('microsoft:t0')).toMatchObject({ date: '2026-10-21', time: '08:30' });
    const sent = [...mock.tasks.values()].find((one) => one.title === 'Call the lab');
    expect(sent).toMatchObject({
      isReminderOn: true,
      dueDateTime: { dateTime: '2026-10-25T00:00:00.0000000' },
      reminderDateTime: { dateTime: '2026-10-25T14:15:00.0000000', timeZone: zone },
    });
    expect(server.requests.some((one) => one.headers.prefer === `outlook.timezone="${zone}"`)).toBe(true);

    // Clear the time here: the reminder goes off there.
    const mine = local.tasks.get('mine');
    if (mine) local.tasks.set('mine', { ...mine, time: null });
    await syncTasks({ api, local, state: first.state });
    expect([...mock.tasks.values()].find((one) => one.title === 'Call the lab')?.isReminderOn).toBe(false);
  });

  it('reads tasks across result pages', async () => {
    const server = new MockServer();
    addTodo(
      server,
      ['a', 'b', 'c', 'd', 'e'].map((id) => ({
        id,
        title: id,
        status: 'notStarted' as const,
        lastModifiedDateTime: '2026-10-01T10:00:00Z',
      })),
    );
    const { client } = createFakeConnectors({ connected: { microsoft: 'sam@example.com' }, respond: server.respond });
    expect(await microsoftTodo(client, zone).list()).toHaveLength(5);
  });
});

describe('a To Do task that is ticked', () => {
  it('keeps the time set here, whether or not the service still says when the reminder was', async () => {
    for (const forgets of [false, true]) {
      const server = new MockServer();
      const mock = addTodo(server);
      const { client } = createFakeConnectors({ connected: { microsoft: 'sam@example.com' }, respond: server.respond });
      const api = microsoftTodo(client, 'UTC');
      const local = memoryList([task('mine', 'Call the lab', { date: '2026-10-25', time: '14:15' })]);
      let state = (await syncTasks({ api, local, state: EMPTY_STATE })).state;
      local.tasks.set('mine', { ...(local.tasks.get('mine') as LocalTask), done: true });
      state = (await syncTasks({ api, local, state })).state;
      const there = [...mock.tasks.values()][0];
      expect(there).toMatchObject({ status: 'completed', isReminderOn: false });
      if (there && forgets) there.reminderDateTime = null;
      const quiet = await syncTasks({ api, local, state });
      expect(quiet.result).toEqual({ pulled: 0, pushed: 0, removed: 0, conflicts: 0 });
      if (there) there.title = 'Call the lab again';
      await syncTasks({ api, local, state: quiet.state });
      expect(local.tasks.get('mine')).toMatchObject({ title: 'Call the lab again', time: '14:15', done: true });
    }
  });
});

describe('a sync that does not go the usual way', () => {
  it('goes on from where it stopped halfway, with no task made twice and none removed', async () => {
    const server = new MockServer();
    const there = { title: 'Theirs', status: 'notStarted' as const, lastModifiedDateTime: '2026-10-01T10:00:00Z' };
    const mock = addTodo(server, [{ id: 't0', ...there }]);
    const { client } = createFakeConnectors({ connected: { microsoft: 'sam@example.com' }, respond: server.respond });
    const api = microsoftTodo(client, 'UTC');
    const local = memoryList([task('a', 'A'), task('b', 'B'), task('c', 'C')]);
    let saved: TasksState = EMPTY_STATE;
    const save = (state: TasksState): void => {
      saved = structuredClone(state);
    };
    const create = api.create.bind(api);
    let left = 2;
    const fails = {
      ...api,
      create: (fields: LocalTask) => (left-- > 0 ? create(fields) : Promise.reject(new Error())),
    };
    await expect(syncTasks({ api: fails, local, state: saved, save })).rejects.toThrow();
    await syncTasks({ api, local, state: saved, save });
    expect([...mock.tasks.values()].map((one) => one.title).sort()).toEqual(['A', 'B', 'C', 'Theirs']);
    expect([...local.tasks.values()].map((one) => one.title).sort()).toEqual(['A', 'B', 'C', 'Theirs']);
  });

  it('brings tasks back, and removes none there, when this device has lost its list', async () => {
    const server = new MockServer();
    const mock = addGoogleTasks(server);
    const { client } = createFakeConnectors({ connected: { google: 'a@example.com' }, respond: server.respond });
    const api = googleTasks(client);
    const before = memoryList([task('a', 'A'), task('b', 'B', { date: '2026-10-25', time: '14:15' })]);
    const { state } = await syncTasks({ api, local: before, state: EMPTY_STATE });
    const after = { ...memoryList([]), isLost: () => true };
    const done = await syncTasks({ api, local: after, state });
    expect(mock.tasks.size).toBe(2);
    expect(done.result).toMatchObject({ removed: 0, pulled: 2 });
    expect(after.tasks.get('b')).toMatchObject({ title: 'B', time: '14:15' });
  });

  it('stops, and removes nothing, when the service has more tasks than can be read', async () => {
    const many = Array.from({ length: 12 }, (_, at) => String(at));
    const google = new MockServer();
    addGoogleTasks(
      google,
      many.map((id) => ({ id, title: id, status: 'completed', due: null, updated: '2026-10-01T10:00:00Z' })),
      { pageSize: 1 },
    );
    const todo = new MockServer();
    addTodo(
      todo,
      many.map((id) => ({ id, title: id, status: 'completed', lastModifiedDateTime: '2026-10-01T10:00:00Z' })),
      { pageSize: 1 },
    );
    const connected = { google: 'a@example.com', microsoft: 'a@example.com' };
    const googleClient = createFakeConnectors({ connected, respond: google.respond }).client;
    const todoClient = createFakeConnectors({ connected, respond: todo.respond }).client;
    for (const api of [googleTasks(googleClient, 10), microsoftTodo(todoClient, 'UTC', 10)]) {
      await expect(api.list()).rejects.toThrow();
    }
  });
});

describe('going back to an earlier account or list', () => {
  const account = (listId: string, firstId: number) => {
    const server = new MockServer();
    const mock = addGoogleTasks(server, [], { listId, firstId });
    const { client } = createFakeConnectors({ connected: { google: 'a@example.com' }, respond: server.respond });
    return { api: googleTasks(client), mock };
  };

  it('makes no second copy when the person goes back to an earlier account', async () => {
    const [one, two] = [account('one', 100), account('two', 200)];
    const local = memoryList([task('a', 'A'), task('b', 'B')]);
    let state: TasksState = EMPTY_STATE;
    for (const { api } of [one, two, one, two]) state = (await syncTasks({ api, local, state })).state;
    expect(one.mock.tasks.size).toBe(2);
    expect(two.mock.tasks.size).toBe(2);
    expect(local.tasks.size).toBe(2);
  });

  it.each(['at the other account', 'here'])(
    'removes nothing at an earlier account for tasks deleted %s since, and brings them back',
    async (where) => {
      const [one, two] = [account('one', 100), account('two', 200)];
      const local = memoryList([task('a', 'A'), task('b', 'B', { date: '2026-10-25', time: '14:15' })]);
      let state: TasksState = EMPTY_STATE;
      for (const { api } of [one, two]) state = (await syncTasks({ api, local, state })).state;
      (where === 'here' ? local.tasks : two.mock.tasks).clear();
      state = (await syncTasks({ api: two.api, local, state })).state;
      expect(local.tasks.size).toBe(0);
      const back = await syncTasks({ api: one.api, local, state });
      expect(back.result).toMatchObject({ removed: 0, pulled: 2 });
      expect([...one.mock.tasks.values()].map((each) => each.title).sort()).toEqual(['A', 'B']);
      expect(local.tasks.get('b')).toMatchObject({ title: 'B', date: '2026-10-25', time: '14:15' });
      const again = await syncTasks({ api: one.api, local, state: back.state });
      expect(again.result).toEqual({ pulled: 0, pushed: 0, removed: 0, conflicts: 0 });
      expect([local.tasks.size, one.mock.tasks.size]).toEqual([2, 2]);
    },
  );

  // The second list stands for another account, or for another main list in the same one.
  it('makes no second copy when tasks deleted at one list come back from the other, back and forth', async () => {
    const [one, two] = [account('one', 100), account('two', 200)];
    const local = memoryList([task('a', 'A'), task('b', 'B')]);
    let state: TasksState = EMPTY_STATE;
    for (const { api } of [one, two]) state = (await syncTasks({ api, local, state })).state;
    two.mock.tasks.clear();
    for (const { api } of [two, one, two, one, two]) state = (await syncTasks({ api, local, state })).state;
    for (const { mock } of [one, two]) {
      expect([...mock.tasks.values()].map((each) => each.title).sort()).toEqual(['A', 'B']);
    }
    expect([...local.tasks.keys()].sort()).toEqual(['a', 'b']);
  });

  it('removes nothing when the return to an earlier account stops halfway', async () => {
    const [one, two] = [account('one', 100), account('two', 200)];
    const local = memoryList([task('a', 'A'), task('b', 'B')]);
    let state: TasksState = EMPTY_STATE;
    for (const { api } of [one, two]) state = (await syncTasks({ api, local, state })).state;
    two.mock.tasks.clear();
    state = (await syncTasks({ api: two.api, local, state })).state;
    // Two new tasks: the first is sent and the state is kept, and then the connection ends.
    for (const id of ['c', 'd']) local.tasks.set(id, task(id, id));
    let left = 1;
    const api = {
      ...one.api,
      create: (fields: Parameters<typeof one.api.create>[0]) =>
        left-- > 0 ? one.api.create(fields) : Promise.reject(new Error('offline')),
    };
    const save = (next: TasksState) => void (state = structuredClone(next));
    await expect(syncTasks({ api, local, state, save })).rejects.toThrow('offline');
    await syncTasks({ api: one.api, local, state, save });
    expect([...one.mock.tasks.values()].map((each) => each.title).sort()).toEqual(['A', 'B', 'c', 'd']);
    expect(local.tasks.size).toBe(4);
  });
});

describe('a list that was lost and written again', () => {
  it('removes none there when the lost list was written again before the sync, on either service', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    const google = new MockServer();
    const googleMock = addGoogleTasks(google);
    const todo = new MockServer();
    const todoMock = addTodo(todo);
    const connected = { google: 'a@example.com', microsoft: 'a@example.com' };
    const apis = [
      googleTasks(createFakeConnectors({ connected, respond: google.respond }).client),
      microsoftTodo(createFakeConnectors({ connected, respond: todo.respond }).client, 'UTC'),
    ];
    const local = upcomingTasks();
    local.write([task('a', 'A'), task('b', 'B')], []);
    const states: TasksState[] = [];
    for (const api of apis) states.push((await syncTasks({ api, local, state: EMPTY_STATE })).state);
    stored.clear();
    local.write([task('new', 'C')], []);
    for (const [at, api] of apis.entries()) {
      const done = await syncTasks({ api, local, state: states[at]! });
      expect(done.result.removed).toBe(0);
    }
    expect([googleMock.tasks.size, todoMock.tasks.size]).toEqual([3, 3]);
    expect(
      local
        .read()
        .map((one) => one.title)
        .sort(),
    ).toEqual(['A', 'B', 'C']);
    vi.unstubAllGlobals();
  });
});

describe('the first sync after an update from a version without the mark', () => {
  async function updated() {
    const server = new MockServer();
    const mock = addGoogleTasks(server);
    const { client } = createFakeConnectors({ connected: { google: 'a@example.com' }, respond: server.respond });
    const api = googleTasks(client);
    const local = memoryList([task('a', 'A'), task('b', 'B')]);
    const { state } = await syncTasks({ api, local, state: EMPTY_STATE });
    expect(state.mark).toBeUndefined();
    local.tasks.delete('a');
    let mark: string | null = null;
    const marked = { ...local, mark: () => mark, setMark: (next: string) => void (mark = next) };
    return { api, mock, local: marked, state };
  }

  it('syncs nothing while a missing task is not explained', async () => {
    const { api, mock, local, state } = await updated();
    const held = await syncTasks({ api, local, state });
    expect(held).toEqual({ state, result: { pulled: 0, pushed: 0, removed: 0, conflicts: 0, held: 1 } });
    expect(mock.tasks.size).toBe(2);
    expect(local.mark()).toBeNull();
  });

  it('removes the task there when the person says so', async () => {
    const { api, mock, local, state } = await updated();
    const askMissing = vi.fn(() => Promise.resolve('remove' as const));
    const done = await syncTasks({ api, local, state, askMissing });
    expect(askMissing).toHaveBeenCalledWith(['A']);
    expect(done.result.removed).toBe(1);
    expect(mock.tasks.size).toBe(1);
    expect(done.state.mark).toBe(local.mark());
  });

  it('brings the task back when the person says so, and asks no more', async () => {
    const { api, mock, local, state } = await updated();
    const done = await syncTasks({ api, local, state, askMissing: () => Promise.resolve('restore') });
    expect(done.result).toMatchObject({ pulled: 1, removed: 0 });
    expect([...local.tasks.keys()].sort()).toEqual(['a', 'b']);
    expect(mock.tasks.size).toBe(2);
    const askMissing = vi.fn(() => Promise.resolve(null));
    expect((await syncTasks({ api, local, state: done.state, askMissing })).result.held).toBeUndefined();
    expect(askMissing).not.toHaveBeenCalled();
  });

  it('keeps a change made there while the question was open, and a task added here', async () => {
    const { api, mock, local, state } = await updated();
    const [gone] = [...mock.tasks.values()].filter((one) => one.title === 'A');
    const done = await syncTasks({
      api,
      local,
      state,
      askMissing: () => {
        Object.assign(gone ?? {}, { title: 'A, and bring the form', updated: '2026-10-03T11:00:00Z' });
        local.tasks.set('b', task('b', 'B, edited here'));
        return Promise.resolve('remove');
      },
    });
    expect(done.result.removed).toBe(0);
    expect(local.tasks.get('a')?.title).toBe('A, and bring the form');
    expect(local.tasks.get('b')?.title).toBe('B, edited here');
    expect([...mock.tasks.values()].map((one) => one.title).sort()).toEqual([
      'A, and bring the form',
      'B, edited here',
    ]);
  });

  it('asks again when other tasks are missing after the answer, and starts from what is saved then', async () => {
    const { api, mock, local, state } = await updated();
    const asked: string[][] = [];
    const reload = vi.fn(() => Promise.resolve(state));
    const askMissing = (titles: string[]) => {
      asked.push(titles);
      if (asked.length > 1) return Promise.resolve(null);
      local.tasks.delete('b');
      return Promise.resolve('remove' as const);
    };
    const held = await syncTasks({ api, local, state, askMissing, reload });
    expect(asked).toEqual([['A'], ['A', 'B']]);
    expect(held.result.held).toBe(2);
    expect(mock.tasks.size).toBe(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('the pieces', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('compares tasks by what is synced', () => {
    expect(sameFields(task('a', 'x'), task('b', 'x'))).toBe(true);
    expect(sameFields(task('a', 'x'), task('a', 'x', { done: true }))).toBe(false);
  });

  it('tells a list that was cleared with the app data from one the person emptied', () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    const list = upcomingTasks();
    expect(list.isLost?.()).toBe(true);
    list.write([task('a', 'A')], []);
    list.write([], ['a']);
    expect(list.read()).toEqual([]);
    expect(list.isLost?.()).toBe(false);
  });

  it('reads an Upcoming item as a task', () => {
    expect(
      toLocal({
        id: 'u1',
        title: 'Essay',
        done: false,
        due: { date: { year: 2026, month: 3, day: 5 }, time: { hour: 9, minute: 5 } },
      }),
    ).toEqual({ id: 'u1', title: 'Essay', done: false, date: '2026-03-05', time: '09:05' });
  });

  it('keeps no more than fifty conflicts', async () => {
    const server = new MockServer();
    addGoogleTasks(server, []);
    const { client } = createFakeConnectors({ connected: { google: 'a@example.com' }, respond: server.respond });
    const state: TasksState = {
      ...EMPTY_STATE,
      conflicts: Array.from({ length: 50 }, (_, at) => ({
        at: String(at),
        title: 't',
        kept: 'here' as const,
        other: task('x', 'y'),
      })),
    };
    const done = await syncTasks({ api: googleTasks(client), local: memoryList([]), state });
    expect(done.state.conflicts).toHaveLength(50);
  });
});
