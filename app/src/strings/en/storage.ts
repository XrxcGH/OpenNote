// Storage and protection (beta 5): text edited in other apps, files only in the cloud, opening page.md in another
// editor, renaming notebook folders, changing the notes folder, checking a notebook, locked entries, and protected
// sections. Every interface string is a full sentence here, never joined from pieces (ARCHITECTURE.md section 19).

export const storage = {
  edits: {
    notice: 'The text of this page was edited in another app.',
    bringIn: 'Bring in the text changes',
    dismiss: 'Not now',
    title: 'Bring in the text changes?',
    intro: 'These changes from page.md come into the page as one step, which Undo takes back.',
    loading: 'Reading the changes…',
    newTitle: 'New title: {title}',
    newTags: 'New tags: {tags}',
    replace: 'Changed: {text}',
    insert: 'Added: {text}',
    remove: 'Removed a paragraph.',
    more: '{count, plural, one {And # more change.} other {And # more changes.}}',
    nothing: 'The edited file has no text changes to bring in.',
    conflicts:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      '{count, plural, one {# paragraph changed here and in the other app. It keeps the text it has here.} other {# paragraphs changed here and in the other app. They keep the text they have here.}}',
    skipped:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      '{count, plural, one {# change to a picture, table, or drawing stays as it is here.} other {# changes to pictures, tables, or drawings stay as they are here.}}',
    tooDifferent: 'The file is too different from the page to compare paragraph by paragraph.',
    baseUnknown: 'OpenNote compared the file with the page as it is now, so recent edits here may be undone.',
    apply: 'Bring in',
    discard: 'Discard the edited file',
    cancel: 'Not now',
    done: 'Brought in the text changes.',
    discarded: 'The edited file is discarded.',
    failed: "Couldn't bring in the changes. The page hasn't changed.",
    notShown: 'Open the page first, then bring in the changes.',
  },
  cloud: {
    downloading:
      '{total, plural, one {Downloading # file of this page from the cloud…} other {Downloading # files of this page from the cloud…}}',
    progress: '{done} of {total} downloaded',
    done: 'The files of this page are on this device.',
    failed:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      "{count, plural, one {# file of this page is only in the cloud and didn't download.} other {# files of this page are only in the cloud and didn't download.}} Connect to the internet, then open the page again.",
    dismiss: 'Close',
  },
  source: {
    openExternal: 'Open in another editor',
    keywords: 'page.md Markdown source external editor VS Code Notepad Obsidian',
    opened: 'page.md is open in your editor. Save it there, and OpenNote offers to bring the changes in.',
    failed: "Couldn't open page.md. Windows may have no app for Markdown files.",
    noPage: 'Open a page first.',
  },
  folders: {
    rename: 'Rename folders with notebooks',
    renameHelp:
      'When you rename a notebook, its folder takes the new name too. Other apps that point at the old folder need the new one.',
    renameFailed:
      'The notebook has its new name, but its folder kept the old one because another app is using a file in it.',
  },
  notesFolder: {
    title: 'Notes folder',
    current: 'Your notebooks are in {path}.',
    none: 'No notes folder is chosen yet.',
    change: 'Change notes folder',
    notWritable: "OpenNote can't save in that folder. Choose another one.",
    insideApp: 'That folder belongs to the OpenNote program. Choose another one.',
    notAbsolute: 'Choose a whole folder path, such as one on this PC.',
    same: 'That is already your notes folder.',
    inside: 'Choose a folder outside your notes folder, and not one that holds it.',
    askTitle: 'Use {path} for your notes?',
    askEmpty: 'Move your notebooks there, or keep them where they are and put new notebooks there.',
    askHas:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      '{count, plural, one {It already has # notebook.} other {It already has # notebooks.}} Move your notebooks there too, or use the notebooks that are there.',
    move: 'Move my notebooks',
    use: 'Use the notebooks there',
    useEmpty: 'Only new notebooks',
    cancel: 'Cancel',
    moving: 'Moving notebook {notebook} of {notebooks}…',
    progress: '{done} of {total} files copied and checked',
    stop: 'Stop moving',
    moved:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      '{count, plural, one {Moved # notebook to {path}. Its old folder is in the Recycle Bin.} other {Moved # notebooks to {path}. Their old folders are in the Recycle Bin.}}',
    stopped:
      'Stopped. Notebooks already moved are in the new folder, and the rest stay where they were. The notes folder is unchanged.',
    failed:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      "{count, plural, one {# notebook couldn't move and stays where it was.} other {# notebooks couldn't move and stay where they were.}} The notes folder is unchanged.",
    switched: 'New notebooks now go to {path}.',
    busy: 'The notebooks are already moving.',
  },
  lock: {
    lockEntry: 'Lock entry',
    unlockEntry: 'Unlock entry…',
    lockKeywords: 'lock entry stamp read only lab notebook record seal',
    unlockKeywords: 'unlock entry stamp reason edit lab notebook record',
    confirmTitle: 'Lock this entry?',
    confirmBody:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      "The page becomes read-only and is stamped with the date, the time from this PC's clock, and this PC's name. Unlocking it later asks for a reason, which goes into page history. The lock only stops edits in OpenNote; it isn't tamper-proof.",
    lock: 'Lock entry',
    locked: 'The entry is locked.',
    failed: "Couldn't lock the entry. The page hasn't changed.",
    stamp: 'Locked entry, {date} at {time}',
    stampBy: 'Locked entry, {date} at {time}, on {by}',
    notSealed: "Read-only in OpenNote. It isn't tamper-proof.",
    regionLabel: 'Entry lock',
    unlockTitle: 'Unlock this entry?',
    unlockBody: 'Say why it is being unlocked. The reason is kept in page history with the locked version.',
    reason: 'Reason',
    reasonNeeded: 'Write a reason to unlock the entry.',
    unlock: 'Unlock',
    cancel: 'Cancel',
    unlocked: 'The entry is unlocked.',
    unlockFailed: "Couldn't unlock the entry. It stays locked.",
    versionName: 'Locked entry, {date}. Unlocked: {reason}',
    refused: 'This entry is locked. Unlock it to make changes.',
  },
  check: {
    links: 'A link leads to a page, section, or file that is not in this notebook.',
    readable: "The page's readable copy, page.md, doesn't match the page.",
    writeAgain: 'Write page.md again',
    fromHistory: 'Restore from page history',
    fromBackup: 'Restore from the newest backup',
    openPage: 'Open the page',
    repaired: 'Repaired {path}.',
    undo: 'Undo',
    undoLabel: 'Undo the repair of {path}',
    undone: 'The repair of {path} is undone.',
    failed: "Couldn't repair {path}. Nothing changed.",
    undoFailed: "Couldn't undo the repair of {path}.",
    afterCrash: 'OpenNote closed unexpectedly last time. Check notebook can look for damaged files.',
    afterCrashAction: 'Check notebook',
  },
  sections: {
    protect: 'Protect with password…',
    unlock: 'Unlock section…',
    lock: 'Lock section',
    lockAll: 'Lock all protected sections',
    unprotect: 'Remove protection…',
    changePassword: 'Change section password…',
    helloOn: 'Unlock with Windows Hello',
    helloOff: 'Stop unlocking with Windows Hello',
    keywords: 'protect password encrypt lock unlock private secret section windows hello',
    protectTitle: 'Protect “{title}” with a password?',
    protectBody:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      'The section is encrypted on this PC and in your notes folder. Its pages open only after you unlock it, and they stay out of search, recent pages, and backups in plain text. If you forget the password, nobody can open the section, not even OpenNote. Protecting also deletes, for good, the readable copies of its pages (page.md and ink.svg), their page history with every named and kept version, and their recovery files on this PC. If you use this notebook on other devices too, update OpenNote on all of them first.',
    password: 'Password',
    confirm: 'Type the password again',
    tooShort: 'Use at least 8 characters.',
    weak: 'This password is easy to guess. A longer one, or a few words together, is safer.',
    mismatch: 'The passwords are different.',
    protectAction: 'Protect',
    protecting: 'Protecting the section…',
    protected: '“{title}” is protected.',
    protectFailed: "Couldn't protect “{title}”. It hasn't changed.",
    protectWaiting:
      // checks-disable-next-line length: one message kept whole
      "Couldn't protect “{title}”. Changes to one of its pages still wait to be recovered. Restart OpenNote, then try again.",
    unprotectWaiting:
      // checks-disable-next-line length: one message kept whole
      "Couldn't remove the protection from “{title}”. Changes to one of its pages still wait to be recovered. Restart OpenNote, then try again.",
    leftReadable:
      // checks-disable-next-line length: one message kept whole, because t() reads its parameters from the literal
      '“{title}” still has {count, plural, one {# readable file or folder} other {# readable files or folders}}, perhaps because another program has one open. Close that program, then lock the section and unlock it again.',
    unlockTitle: 'Unlock “{title}”',
    unlockBody: 'Type the password of this section.',
    unlockAction: 'Unlock',
    unlockHello: 'Use Windows Hello',
    unlocking: 'Unlocking…',
    wrongPassword: "The password isn't right.",
    unlocked: '“{title}” is unlocked.',
    unlockFailed: "Couldn't unlock “{title}”.",
    unlockDamaged:
      // checks-disable-next-line length: one message kept whole, because t() reads its parameters from the literal
      "“{title}” is damaged, so OpenNote can't unlock it. Nothing was deleted: its encrypted files are still in its folder. If you have a backup of this notebook, you can get the section back from it.",
    helloFailed: "Windows Hello didn't unlock the section. Type the password instead.",
    locked: '“{title}” is locked.',
    lockedAll: 'Protected sections are locked.',
    lockFailed: "Couldn't lock “{title}”. It stays unlocked, so that no change is lost.",
    lockAllFailed: 'Something went wrong while locking. Unlock the sections and check your latest edits.',
    lockProblem:
      // checks-disable-next-line length: one message kept whole
      "OpenNote had a problem saving “{notebook}” when protected sections locked, so check your latest edits there. Changes that weren't saved come back when you unlock their section, only if OpenNote stayed open.",
    copiesTitle: 'Readable copies of “{title}” are in Trash',
    copiesBody:
      // checks-disable-next-line length: one message kept whole, because t() reads its parameters from the literal
      '{count, plural, one {# item in Trash holds} other {# items in Trash hold}} pages of this section in plain text. Trash keeps them for up to 30 days. A deleted section group goes with everything in it. Deleting for good is permanent.',
    copiesDelete: 'Delete them for good',
    copiesKeep: 'Keep them',
    copiesDeleted: 'The copies in Trash are deleted.',
    copiesUnchecked: "Couldn't check Trash for copies of “{title}”. Readable copies may stay there for up to 30 days.",
    lockedWindows: 'Protected sections locked when Windows locked.',
    lockedSlept: 'Protected sections locked while the PC slept.',
    lockedIdle: '“{title}” locked after a while without use.',
    lockedPane: 'This section is locked.',
    lockedPaneHelp: 'Unlock it to see its pages.',
    twoVersions: 'This protected section was changed on two devices.',
    twoVersionsHelp:
      // checks-disable-next-line length: one notice kept whole
      'Sync kept both versions and deleted nothing. The other one is beside this one in the section’s folder. Switch to look at it, and you can switch back. If your password isn’t accepted, try the one set on the other device.',
    readable: 'Not encrypted yet: {pages}',
    readableLocked:
      'Another device changed these pages before it knew about the protection. Unlock the section to encrypt them.',
    readableOpen:
      // checks-disable-next-line length: one notice kept whole
      'Another device changed these pages before it knew about the protection. Lock the section and unlock it again to encrypt them.',
    switchVersion: 'Switch to the other version',
    removeVersion: 'Remove the other version',
    removeVersionTitle: 'Remove the other version of “{title}”?',
    removeVersionBody:
      "The version you aren't using is deleted here and on the devices this one syncs with. It can hold pages that this one doesn't have.",
    versionSwitched: '“{title}” now has the other version. Unlock it to see its pages.',
    versionRemoved: 'The other version of “{title}” was removed.',
    versionFailed: "Couldn't change the versions of “{title}”.",
    versionOtherKey:
      // checks-disable-next-line length: one message kept whole, because t() reads its parameters from the literal
      'The other version of “{title}” has a key of its own, so OpenNote can’t switch to it yet. A later version can. Nothing was deleted: it stays in the section’s folder, in {name}.',
    unprotectTitle: 'Remove protection from “{title}”?',
    unprotectBody:
      // checks-disable-next-line length: one sentence kept whole, because t() reads its parameters from the literal
      'Its pages are written to your notes folder in plain text again, and come back into search. Anyone who can open the folder can read them. Page history also holds older text, including text you deleted. Do you want to keep the history as readable files, or delete it for good?',
    unprotectKeep: 'Keep it, readable',
    unprotectDelete: 'Delete the history',
    unprotectOtherVersion:
      // checks-disable-next-line length: one message kept whole, because t() reads its parameters from the literal
      'Sync kept another version of “{title}” that opens only with this section’s password. Switch to it to see what it holds, and remove the version you don’t need. Then remove protection.',
    unprotected: "“{title}” isn't protected anymore.",
    changeTitle: 'Change the password of “{title}”',
    changeAction: 'Change password',
    changed: 'The password of “{title}” is changed.',
    helloSet: 'Windows Hello can unlock “{title}”.',
    helloRemoved: 'Windows Hello no longer unlocks “{title}”.',
    helloUnavailable: "Windows Hello isn't set up on this PC.",
    describeLocked: 'protected, locked',
    describeUnlocked: 'protected, unlocked',
    deleteTitle: 'Delete “{title}” for good?',
    deleteBody: "Pages in a protected section skip the Trash, so this page and its subpages can't be restored.",
    deleteAction: 'Delete for good',
    deleted: '“{title}” is deleted.',
    cantMove: "Pages can't move into or out of a protected section. Remove its protection first.",
    recording: "Recordings aren't available in protected sections yet.",
    settingsTitle: 'Protected sections',
    idle: 'Lock after',
    idleNever: 'Only when I lock it',
    idleMinutes: '{count, plural, one {# minute without use} other {# minutes without use}}',
    lockOnLeave: 'Lock a protected section when I leave it',
    settingsHelp: 'Protected sections always lock when Windows locks or the PC sleeps, and when OpenNote closes.',
  },
} as const;
