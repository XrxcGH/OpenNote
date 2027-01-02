// Two-way sync of tasks with Microsoft To Do and Google Tasks: the fields that are kept in step, in one shape for both
// services and for the Upcoming list.

/** What is kept in step: the title, the box, the due date, and the time of day (To Do's reminder). */
export interface TaskFields {
  title: string;
  done: boolean;
  /** The due date as YYYY-MM-DD, or null. */
  date: string | null;
  /** The time of day as HH:MM in the viewer's zone, or null. On To Do this is the reminder. */
  time: string | null;
}

export interface LocalTask extends TaskFields {
  id: string;
}

export interface RemoteTask extends TaskFields {
  id: string;
  /** When the service last changed it, as an ISO time. */
  updated: string;
}

export interface TasksApi {
  service: 'microsoft' | 'google';
  label: string;
  /** Whether the service stores a time of day. When it doesn't, the time stays on this device. */
  keepsTime: boolean;
  /** The ID of the default list, which differs for every account. */
  listId(): Promise<string>;
  /** Every task of the default list, finished ones too. */
  list(): Promise<RemoteTask[]>;
  create(fields: TaskFields): Promise<RemoteTask>;
  update(id: string, fields: TaskFields): Promise<RemoteTask>;
  remove(id: string): Promise<void>;
}

/** The person's own tasks on this device. */
export interface LocalTasks {
  read(): LocalTask[];
  /** Adds or replaces tasks by ID, and removes the others named. */
  write(put: readonly LocalTask[], remove: readonly string[]): void;
  /** When the task was last changed here, if the list knows. */
  modifiedAt?(id: string): number | null;
  /** Whether the item is still here but is no longer a task that syncs (it repeats now, or is an event). */
  has?(id: string): boolean;
  /** Whether nothing at all is stored here, as after the app's data was cleared. A list the person emptied is not lost. */
  isLost?(): boolean;
  /**
   * The random mark the list keeps once it has synced, or null. A list that was lost and then written again has none,
   * which is how the sync tells it from the list its links belong to.
   */
  mark?(): string | null;
  setMark?(mark: string): void;
}

/** What to do with tasks that are at the service but no longer here. */
export type MissingAnswer = 'restore' | 'remove';

/** A task changed in both places between two syncs. The newer change was kept. */
export interface Conflict {
  at: string;
  title: string;
  kept: 'here' | 'there';
  /** What the other copy said, so nothing is lost without a record. */
  other: TaskFields;
}

export interface Link {
  remote: string;
  /** What both sides held after the last sync. */
  base: TaskFields;
}

export interface TasksState {
  links: Record<string, Link>;
  /** The list the links belong to. Absent before the first sync, and in a state saved by an older version. */
  list?: string;
  /** The mark of the list on this device that the links belong to. Absent in a state saved by an older version. */
  mark?: string;
  /** The links of the lists synced earlier, by list, for when the person goes back to one of those accounts. */
  others?: Record<string, Record<string, Link>>;
  conflicts: Conflict[];
  lastSync: string | null;
  /** When this device's change was first noticed, for a task that has not synced yet. */
  seen: Record<string, number>;
}

export const EMPTY_STATE: TasksState = { links: {}, conflicts: [], lastSync: null, seen: {} };

export interface SyncResult {
  pulled: number;
  pushed: number;
  removed: number;
  conflicts: number;
  /** Tasks missing here that only the person can explain. Nothing was synced until they choose. */
  held?: number;
}
