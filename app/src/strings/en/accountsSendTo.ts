// Send to Google Drive and OneDrive, and Update the copy.

export const accountsSendTo = {
  commands: {
    drive: 'Send to Google Drive',
    onedrive: 'Send to OneDrive',
    dropbox: 'Send to Dropbox',
    box: 'Send to Box',
    webdav: 'Send to a WebDAV server',
    update: 'Update the copy that was sent to the cloud',
    sync: 'Sync Dropbox, Box, and WebDAV copies',
    autoOn: 'Keep Dropbox, Box, and WebDAV copies up to date automatically',
    autoOff: 'Stop keeping Dropbox, Box, and WebDAV copies up to date automatically',
    keywords:
      'send drive google onedrive microsoft dropbox box webdav nextcloud upload copy export docs word pdf update cloud',
  },
  nothing: 'Open a page first.',
  untitled: 'Untitled',
  empty: 'There was nothing to send.',
  openFirst: 'Open “{name}” first, then try again.',
  noCopy: 'This page, its section, and its notebook have not been sent to a cloud service.',
  working: 'Sending to {service}…',
  updating: 'Updating {name}…',
  done: 'Sent “{name}” to {service}, in the folder {folder}.',
  updated: 'Updated “{name}” on {service}.',
  sync: {
    nothing: 'Every Dropbox, Box, and WebDAV copy is up to date.',
    done: '{count, plural, one {Updated # copy.} other {Updated # copies.}}',
    otherAccount:
      // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
      '{count, plural, one {# copy wasn’t updated because it may belong to another account. Send it again to make a new copy.} other {# copies weren’t updated because they may belong to another account. Send them again to make new copies.}}',
  },
  otherAccount:
    // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
    '“{name}” wasn’t updated because OpenNote can’t tell that it was sent from the account that’s connected now. Send it again to make a new copy.',
  protected: {
    stopped:
      // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
      '“{name}” is protected now, so OpenNote stopped updating its copy in {service}. Anyone who can open the old copy there can still read it.',
    locked: '“{name}” has locked pages, so the copy in {service} was left as it was. Unlock them first.',
    title: 'Update without the password?',
    body: 'This is protected, but the copy in {service} will be readable without the password.',
    confirm: 'Update the copy',
  },
  changedThere: {
    stopped:
      // checks-disable-next-line length: one message with its placeholders, kept whole so the key types read it
      'Someone changed the copy of “{name}” in {service}, so OpenNote stopped updating it. Update the copy yourself to replace their changes.',
    title: 'Replace the changes to “{name}”?',
    body: 'Someone changed the copy in {service} after you sent it. Updating it replaces those changes with your notes.',
    confirm: 'Replace the copy',
  },
  leftOut: {
    kept: 'Some pages couldn’t be exported, including {names}, so the copy of “{name}” was left as it was.',
    sent: 'Some pages couldn’t be exported, including {names}.',
    locked: 'Locked sections were left out. Unlock them first to send their pages.',
    more: '{count} more',
  },
  auto: {
    on: 'Dropbox, Box, and WebDAV copies will be kept up to date while OpenNote is open.',
    off: 'Copies are no longer sent again on their own. Sync Dropbox, Box, and WebDAV copies still works.',
  },
  offer: 'This page has changed since you sent it to {service}.',
  offerAction: 'Update the {service} copy',
  scope: {
    title: 'Send to {service}',
    description: 'Choose what to send. Nothing is sent until you choose the folder and press Send.',
    confirm: 'Next',
    selection: 'What I selected',
    page: 'This page',
    section: 'This section',
    notebook: 'This notebook',
  },
  format: {
    title: 'Send it as',
    confirm: 'Next',
    pdf: 'A PDF',
    docx: 'A Word file',
    xlsx: 'An Excel file (the tables)',
    pptx: 'A PowerPoint file (a slide for each page)',
    gdoc: 'A Google Doc',
    gsheet: 'A Google Sheet (the tables)',
    gslides: 'Google Slides (a slide for each page)',
    png: 'A picture',
  },
  folder: {
    title: 'Choose a folder',
    description: 'You are in {name}.',
    confirm: 'Send',
    top: 'the top folder',
    use: 'Send to {name}',
    open: 'Open this folder',
    up: 'Go back up',
  },
  update: {
    title: 'Which copy?',
    confirm: 'Update',
    detail: '{service}, in {folder}',
  },
} as const;
