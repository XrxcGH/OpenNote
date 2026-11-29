// Storage and protection (beta 5): what other features import.
export { NotesFolderSettings, changeNotesFolder } from './NotesFolder';
export { LockedSectionPane, ProtectedSectionsSettings, SealedVersionsNotice } from './sections';
export { pointToCheck } from './crashPointer';
export { entryLockState, isLab, lockEntry, readLock, stampText, unlockEntry } from './entryLock';
export type { EntryLock } from './entryLock';
