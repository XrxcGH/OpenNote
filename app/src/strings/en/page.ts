// The page area (owner after WP0: WP3): the page view, blocks, objects, and page zoom. Every interface string is a
// full sentence here, never joined from pieces (ARCHITECTURE.md section 19).

export const page = {
  zoom: {
    in: 'Zoom page in',
    out: 'Zoom page out',
    reset: 'Actual page size',
    fitWidth: 'Fit page to width',
    keywords: 'zoom page magnify bigger smaller scale',
    announce: 'Page zoom {percent} percent.',
  },
  title: {
    label: 'Page title',
    placeholder: 'Untitled page',
    tooLong: 'A page title can be up to 1,000 characters. The rest was left out.',
  },
  block: {
    text: 'Text box',
    textEditor: 'Text',
    placeholder: 'Start writing',
    image: 'Image: {alt}',
    imageUnnamed: 'Image without a description',
    table: 'Table',
    unknown: 'A {type} block that this version can’t show yet',
    roleText: 'text box',
    floatingName: 'Text box {index} of {count}',
    flowName: 'Page text',
    flowPartName: 'Page text, part {index} of {count}',
  },
  commands: {
    newTextBox: 'New text box',
    newTextBoxKeywords: 'add insert text box note container',
    layout: 'Change page layout',
    layoutKeywords: 'freeform flow canvas column layout',
    readingView: 'Switch between reading view and canvas',
    readingViewKeywords: 'reading view canvas compact column',
    readingOrderPane: 'Reading order',
    readingOrderPaneKeywords: 'reading order screen reader accessibility tab order',
  },
  layout: {
    nowFlow: 'This page now flows in one column.',
    nowFreeform: 'This page is now freeform.',
  },
  reading: {
    toCanvas: 'Canvas',
    toReading: 'Reading view',
    nowReading: 'Reading view. Blocks show in reading order in one column.',
    nowCanvas: 'Canvas. Blocks show where they were placed.',
  },
  object: {
    bringToFront: 'Bring to front',
    sendToBack: 'Send to back',
    bringForward: 'Bring forward',
    sendBackward: 'Send backward',
    alreadyFront: 'Already in front',
    alreadyBack: 'Already at the back',
    arrangeKeywords: 'arrange order z-order front back layer',
    edit: 'Edit text',
    editKeywords: 'edit type text enter',
    delete: 'Delete',
    deleteKeywords: 'delete remove object block',
    deleted: '{count, plural, one {Deleted # object.} other {Deleted # objects.}}',
    undo: 'Undo',
    lock: 'Lock',
    lockPosition: 'Lock position',
    unlock: 'Unlock',
    lockKeywords: 'lock pin freeze position',
    locked: 'This text box is locked in place. Unlock it from its menu.',
    lockedNow: 'Locked.',
    lockedPositionNow: 'Position locked.',
    unlockedNow: 'Unlocked.',
    cutRefused: 'Only unlocked text boxes and images can be cut. Nothing was removed.',
    float: 'Float',
    putInFlow: 'Put in flow',
    floatKeywords: 'float flow column position',
    moved: 'Moved.',
    resized: 'Width {width}.',
    sizeAndPosition: 'Size and position',
    sizeKeywords: 'size position width height x y exact',
    x: 'X',
    y: 'Y',
    width: 'Width',
    height: 'Height',
    apply: 'Apply',
    grip: 'Move {name}',
    widthHandle: 'Change the width of {name}',
    nothingSelected: 'Select a block on the page first.',
    menuLabel: 'Object',
  },
  canvas: {
    menuLabel: 'Page',
  },
  selection: {
    count: '{count, plural, one {# item selected.} other {# items selected.}}',
    badge: '{count, plural, one {# selected} other {# selected}}',
    allBlocks: 'Selected every block on the page.',
  },
  order: {
    title: 'Reading order',
    list: 'Blocks in reading order',
    text: 'Text: {summary}',
    textEmpty: 'Text box',
    image: 'Image: {alt}',
    imageUnnamed: 'Image',
    table: '{columns, plural, one {Table: # column} other {Table: # columns}}',
    ink: 'Handwriting',
    other: 'Block',
    moveUp: 'Move up',
    moveDown: 'Move down',
    reset: 'Reset to default order',
    close: 'Close reading order',
    movedTo: 'Moved to {index} of {count}.',
    resetDone: 'Reading order reset to the default.',
  },
  openFailed: 'This page couldn’t be opened. Try again, or choose another page.',
  openDamaged:
    'This page’s file (page.json) is damaged, so the page couldn’t be opened. ' +
    'OpenNote can put back its last saved version and keep the damaged file in the page’s .damaged folder.',
  openNewer:
    'A newer version of OpenNote wrote this page, so this version can’t open it. ' +
    'The file is left unchanged. Update OpenNote to open the page.',
  recoverDamaged: 'Put back the last saved version',
  openFolderMissing:
    'The notes folder is gone, so this page couldn’t be opened. It may have been moved or deleted, ' +
    'or its drive may be unplugged. Put it back, or choose the folder where your notes are now.',
  pickFolder: 'Choose a notes folder',
  saveBlocked: {
    readOnlyFile:
      'This page isn’t saving: its file (page.json) is marked read-only. ' +
      'Clear Read-only in the file’s Properties, then choose Retry.',
    cloudPlaceholder:
      'This page isn’t saving: its file is a cloud file that isn’t downloaded. ' +
      'Download it with the cloud service, then choose Retry.',
    retry: 'Retry',
  },
  recoverNone: 'This page has no saved version to put back. Its file is left unchanged.',
  stillClosing:
    'OpenNote was still closing from last time, so this page opened read-only. ' +
    'Your newest ink is safe, and it shows after you restart OpenNote.',
  pendingJournal:
    'OpenNote couldn’t recover the latest changes from last time, so this page opened read-only. ' +
    'The changes are kept. Restart OpenNote to try again.',
} as const;
