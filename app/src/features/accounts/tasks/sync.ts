// The two-way sync of tasks. It remembers, for each linked task, what both sides held after the last sync (the base). A
// side that differs from the base has changed. A change on one side only is copied to the other. When both changed, the
// newer change wins, and the other copy is written to the conflict log so nothing is lost silently. A task deleted on
// one side is deleted on the other only if the other has not changed since; otherwise the change brings it back.
//
// A task that is still here but stops being one that syncs (it repeats now, or is an event) is left alone on both sides.
//
// The function does the work against a service's API and the local list, both passed in, and returns the new state for
// the caller to save, so the whole thing is tested without a service or a screen.
import type {
  Conflict,
  Link,
  LocalTask,
  LocalTasks,
  MissingAnswer,
  RemoteTask,
  SyncResult,
  TaskFields,
  TasksApi,
  TasksState,
} from './types';

const MAX_CONFLICTS = 50;

export const fieldsOf = (task: TaskFields): TaskFields => ({
  title: task.title,
  done: task.done,
  date: task.date,
  time: task.time,
});

export const sameFields = (a: TaskFields, b: TaskFields): boolean =>
  a.title === b.title && a.done === b.done && a.date === b.date && a.time === b.time;

/** To Do turns the reminder of a finished task off, and may forget when it was. The time it had still stands. */
const withTime = (theirs: RemoteTask | undefined, base: TaskFields): RemoteTask | undefined =>
  theirs?.done && theirs.time === null && theirs.date === base.date ? { ...theirs, time: base.time } : theirs;

/** The local ID of a task that came from the service. */
export const localIdFor = (service: string, remote: string): string => `${service}:${remote}`;

export interface SyncOptions {
  api: TasksApi;
  local: LocalTasks;
  state: TasksState;
  now?: number;
  /** Keeps the state. It is called after every change at the service, so a sync that stops halfway can go on later. */
  save?: (state: TasksState) => void | Promise<void>;
  /**
   * Asks about tasks missing here on the first sync after an update from a version without the mark: deleted, or lost
   * with the list? Without an answer, nothing is synced.
   */
  askMissing?: (titles: string[]) => Promise<MissingAnswer | null>;
  /** The state as it is saved now. Another sync may have run while the question was open. */
  reload?: () => Promise<TasksState>;
}

export async function syncTasks(options: SyncOptions): Promise<{ state: TasksState; result: SyncResult }> {
  const { api, local } = options;
  const now = options.now ?? Date.now();
  const stamp = new Date(now).toISOString();
  const result: SyncResult = { pulled: 0, pushed: 0, removed: 0, conflicts: 0 };
  const read = async (from: TasksState) => {
    const state: TasksState = structuredClone(from);
    const list = await api.listId();
    const remote = new Map((await api.list()).map((task) => [task.id, task]));
    // Lost: nothing is stored, or what is stored is not the list these links belong to, such as a list that was lost
    // and then written again. A state from an older version has no mark, and its list counts as the same one.
    const lost = (local.isLost?.() ?? false) || (state.mark !== undefined && local.mark?.() !== state.mark);
    const here = new Map(local.read().map((task) => [task.id, task]));
    const unmarked = !lost && local.setMark && state.mark === undefined && state.list === list;
    const missing = Object.entries(unmarked ? state.links : {}).flatMap(([id, entry]) => {
      const theirs = here.has(id) || local.has?.(id) ? undefined : remote.get(entry.remote);
      return theirs ? [{ id, title: theirs.title }] : [];
    });
    return { state, list, remote, lost, here, missing, ids: missing.map((one) => one.id).join('\n') };
  };
  let found = await read(options.state);
  let answer: MissingAnswer | null = null;
  for (let asked = ''; found.ids !== '' && found.ids !== asked;) {
    answer = (await options.askMissing?.(found.missing.map((one) => one.title))) ?? null;
    if (!answer) return { state: options.state, result: { ...result, held: found.missing.length } };
    asked = found.ids;
    // The question may have stayed open for hours. The answer counts only for the tasks it was about.
    found = await read((await options.reload?.()) ?? options.state);
  }
  const { state, list, remote, here } = found;
  const lost = found.lost || (found.ids !== '' && answer === 'restore');
  const tie = (): void => {
    if (!local.setMark) return;
    const mark = local.mark?.() ?? crypto.randomUUID();
    local.setMark(mark);
    state.mark = mark;
  };
  // Before any link is made. A lost list is tied only at the end, so a sync that stops halfway still counts as lost.
  if (!lost) tie();
  let put: LocalTask[] = [];
  let drop: string[] = [];

  const modified = (id: string): number => {
    const known = local.modifiedAt?.(id);
    if (typeof known === 'number') return known;
    state.seen[id] ??= now;
    return state.seen[id] ?? now;
  };
  const conflict = (entry: Conflict) => {
    state.conflicts = [entry, ...state.conflicts].slice(0, MAX_CONFLICTS);
    result.conflicts += 1;
  };
  // A service with no time of day is not compared on it, and a change from there keeps the time set here.
  const shared = (task: TaskFields): TaskFields => (api.keepsTime ? task : { ...task, time: null });
  const same = (a: TaskFields, b: TaskFields): boolean => sameFields(shared(a), shared(b));
  const pull = (id: string, theirs: RemoteTask, time: string | null): LocalTask => {
    const task = { id, ...fieldsOf(theirs), ...(api.keepsTime ? {} : { time }) };
    put.push(task);
    result.pulled += 1;
    return task;
  };
  const link = (id: string, remoteId: string, base: TaskFields) => {
    state.links[id] = { remote: remoteId, base: fieldsOf(base) } satisfies Link;
    delete state.seen[id];
  };

  /** Keeps what was done so far: the tasks here first, because a link with no task here reads as a task deleted here. */
  const keep = async (): Promise<void> => {
    if (put.length > 0 || drop.length > 0) local.write(put, drop);
    put = [];
    drop = [];
    await options.save?.(state);
  };

  // Another account or list, or a state from before the list was kept: a task that isn't there was not deleted there,
  // so its link is forgotten and nothing is removed. The links of the list from before are kept for a return to it.
  if (state.list !== list) {
    if (state.list !== undefined) {
      state.others = { ...state.others, [state.list]: state.links };
      state.links = state.others[list] ?? {};
      delete state.others[list];
    }
    for (const [id, entry] of Object.entries(state.links)) {
      const theirs = withTime(remote.get(entry.remote), entry.base);
      if (!theirs) delete state.links[id];
      // Gone here while another account was connected, which is not a delete at this one: the task comes back.
      else if (!here.has(id) && !local.has?.(id)) {
        const task = pull(id, theirs, entry.base.time);
        here.set(id, task);
        link(id, theirs.id, task);
      }
    }
    state.list = list;
  }
  // The other accounts' tasks went with the list too. Their links would read as tasks deleted here on a return.
  if (lost) delete state.others;

  const linkedRemote = new Set(Object.values(state.links).map((one) => one.remote));

  for (const [id, entry] of Object.entries(state.links)) {
    const mine = here.get(id);
    const base = entry.base;
    const theirs = withTime(remote.get(entry.remote), base);
    if (!mine && !theirs) {
      delete state.links[id];
      continue;
    }
    if (!mine && local.has?.(id)) continue;
    if (!mine && theirs) {
      // Deleted here. Gone there too, unless it changed there since.
      if (lost) {
        link(id, theirs.id, pull(id, theirs, base.time));
      } else if (same(theirs, base)) {
        await api.remove(theirs.id);
        delete state.links[id];
        result.removed += 1;
        await keep();
      } else {
        link(id, theirs.id, pull(id, theirs, base.time));
        conflict({ at: stamp, title: theirs.title, kept: 'there', other: fieldsOf(base) });
      }
      continue;
    }
    if (mine && !theirs) {
      // Deleted there. Gone here too, unless it changed here since.
      if (same(mine, base)) {
        drop.push(id);
        here.delete(id);
        delete state.links[id];
        result.removed += 1;
      } else {
        const made = await api.create(fieldsOf(mine));
        link(id, made.id, mine);
        linkedRemote.add(made.id);
        result.pushed += 1;
        conflict({ at: stamp, title: mine.title, kept: 'here', other: fieldsOf(base) });
        await keep();
      }
      continue;
    }
    if (!mine || !theirs) continue;
    const changedHere = !same(mine, base);
    const changedThere = !same(theirs, base);
    if (!changedHere && !changedThere) continue;
    if (changedHere && changedThere && same(mine, theirs)) {
      link(id, theirs.id, theirs);
      continue;
    }
    let pushHere = changedHere;
    if (changedHere && changedThere) {
      pushHere = modified(id) >= Date.parse(theirs.updated);
      conflict({
        at: stamp,
        title: pushHere ? mine.title : theirs.title,
        kept: pushHere ? 'here' : 'there',
        other: fieldsOf(pushHere ? theirs : mine),
      });
    }
    if (pushHere) {
      const updated = await api.update(theirs.id, fieldsOf(mine));
      link(id, updated.id, mine);
      result.pushed += 1;
      await keep();
    } else {
      link(id, theirs.id, pull(id, theirs, mine.time));
    }
  }

  // New there: bring it here.
  for (const task of remote.values()) {
    if (linkedRemote.has(task.id)) continue;
    const id = localIdFor(api.service, task.id);
    link(id, task.id, pull(id, task, here.get(id)?.time ?? null));
  }

  // New here: send it there.
  for (const task of here.values()) {
    if (state.links[task.id]) continue;
    const made = await api.create(fieldsOf(task));
    link(task.id, made.id, task);
    result.pushed += 1;
    await keep();
  }

  state.lastSync = stamp;
  if (lost) {
    // The tasks first, then the mark that says they are here.
    if (put.length > 0) local.write(put, drop);
    put = [];
    tie();
  }
  await keep();
  return { state, result };
}
