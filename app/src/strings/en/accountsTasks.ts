// Two-way sync of tasks with Microsoft To Do and Google Tasks.

export const accountsTasks = {
  commands: {
    microsoft: 'Sync tasks with Microsoft To Do',
    google: 'Sync tasks with Google Tasks',
    log: 'Show task sync changes made in both places',
    keywords: 'tasks sync to do todo google microsoft upcoming checkbox due reminder',
  },
  working: 'Syncing tasks with {service}…',
  upToDate: 'Your tasks and {service} already match.',
  done: 'Synced with {service}. {pulled} came here, {pushed} went there, {removed} removed.',
  conflicts:
    // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
    '{count, plural, one {# task was changed in both places. The newer change was kept, and the other is in the sync log.} other {# tasks were changed in both places. The newer change was kept, and the others are in the sync log.}}',
  missing: {
    held:
      // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
      '{count, plural, one {# task is} other {# tasks are}} in {service} but missing from Upcoming. OpenNote won’t sync until you choose what to do.',
    check: 'Choose',
    title: 'Some tasks are missing from Upcoming',
    description:
      // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
      '{count, plural, one {This task is} other {# tasks are}} in {service} but no longer here: {titles}. Nothing is deleted until you choose.',
    restore: 'Bring them back to Upcoming',
    remove: 'Delete them in {service} too',
    nothing: 'Nothing was synced with {service}.',
  },
  log: {
    title: 'Task sync log',
    description:
      'Tasks that were changed here and there between two syncs. The newer change was kept. This shows what the other copy said.',
    close: 'Close',
    none: 'Nothing has been changed in both places.',
    entry: '{service}, {when}. Kept the one {kept}. The other said: {other}',
    keptHere: 'here',
    keptThere: 'there',
    done: 'done',
  },
} as const;
