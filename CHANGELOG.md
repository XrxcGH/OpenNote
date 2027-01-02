# Changelog

All notable changes to OpenNote are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Contents

- [Unreleased](#unreleased)
- [0.1.0-beta.17](#010-beta17---2027-01-01)
- [0.1.0-beta.16](#010-beta16---2026-12-31)
- [0.1.0-beta.15](#010-beta15---2026-12-20)
- [0.1.0-beta.14](#010-beta14---2026-12-19)
- [0.1.0-beta.13](#010-beta13---2026-12-19)
- [0.1.0-beta.12](#010-beta12---2026-11-26)
- [0.1.0-beta.4](#010-beta4---2026-10-03)
- [0.1.0-beta.3](#010-beta3---2026-10-03)
- [0.1.0-beta.2](#010-beta2---2026-10-03)
- [0.1.0-beta.1](#010-beta1---2026-10-03)

## [Unreleased]

### Known problems

- **A photo or attachment you delete disappears from the page, but its file stays in the page's folder, even after you choose Delete history.** The file goes along with backups, sync, shared notebook folders, and duplicated pages. Markdown, web page, Word, and PDF exports leave it out, and so does Share as a file, unless you include page history and an earlier version shows it. We found this by reading the code, not with a test, and plan to fix it in beta 19.

### Fixed

- Typing that OpenNote couldn't save is no longer lost when you open another page. OpenNote keeps it, tries again every half minute, and shows it when you open the page again. If the text box changed in the meantime, what you typed goes into a text box of its own, so you have both. The message now says so, and you can copy the text from it.
- Page history no longer drops the version from before an edit right after you close the page. This happened when the page had last changed longer ago than the time you chose for history. That time now counts from when a version was replaced.
- A command that loads or turns on while the command palette is open can be chosen right away, such as Lab notebook.
- A password for a WebDAV server can end with a space.
- Signing in again while OpenNote renews a sign-in no longer risks storing the old token over the new one. Pen settings are not written when the account changes during a sync.
- Remove protection asks whether to keep the pages' history as readable files or delete it. History can hold text, attached files, and ink you deleted, and deleting it deletes those too.
- A protected section names pages that are not encrypted yet because another device changed them before it knew about the protection.
- After an update from beta 16 or earlier, the first task sync no longer deletes tasks at Google or Microsoft because they are missing from Upcoming. OpenNote asks whether to bring them back or delete them there too, and syncs nothing until you choose. If more tasks go missing before you answer, it asks again.
- Two schools in Canvas or Moodle that use the same number for a course no longer share one section. Before, the second school's assignments replaced the titles and due dates on the first school's pages. When the two courses have the same name too, the second section has the school's address in its name.
- Replacing or removing an attached file over 50 MB no longer drops the version from before right after you close the page. It stays for at least 24 hours, or for good if you name it. Older, smaller versions no longer go because of it.
- A tool window that opens on a busy PC no longer takes the focus back while you already type in it. Before, the next Escape could close the window.
- On a busy PC, the text further down a long page no longer waits for the PC to be idle before it shows.
- OpenNote now keeps a file that a page stopped using for 30 days from that moment, not from the day you attached it.

## 0.1.0-beta.17 - 2027-01-01

Beta 17 fixes most of the problems that beta 16 listed for it, in tables, sync, imports, and protected sections. Update every device you use OpenNote on.

Beta 13 and beta 14 don't find this update on their own. Open Settings, then **Updates**, and set **Update channel** to **Beta** once. Then choose **Check for updates**.

### Before you use it

- **Keep your own copy of your notes.** This is still a beta.
- **Check the tables you edited on a slow or busy PC.** In beta 16, your first click into a table could be lost. What you typed next then replaced the text in another cell, usually the first one.
- **Look at your task list before you update, if you sync tasks.** If it's empty or tasks are missing, open Settings, then **Connectors**, and choose **Disconnect** on the Google or Microsoft card first. Stay disconnected until you have copied the missing tasks from the service. Otherwise OpenNote can remove them there too: task sync runs by itself about a minute after OpenNote starts.
- **Deleting all your notes doesn't delete them from sync.** They come back, because sync takes an empty notes folder for a missing one.
- **If you update from beta 14 or earlier, read [what to know before beta 16](https://github.com/XrxcGH/OpenNote/blob/main/CHANGELOG.md#010-beta16---2026-12-31) too.** It covers deleted notes and tasks that come back once, sections you protected just before the update, and cloud copies that you need to send again.
- **Import a file again if something was missing from it.** Notes you already imported don't change.

### Not tested

- **By hand:** nobody has used most of OpenNote by hand yet, pen and touch included. Automated tests check it.
- **Updating with real or large notebooks.** Copy your notes folder before you update.
- **macOS:** automated tests only, and updating there isn't tested.
- **32-bit Windows and Windows on Arm:** these files are built and checked, but no test starts them.
- **Real accounts:** signing in to Google, Microsoft, Dropbox, or Box, and syncing with them.
- **Speed on a laptop.** Only GitHub's computers measured it.

### Known problems

- **If OpenNote says "That change couldn't be kept" or "that change wasn't kept", stay on the page.** Copy what you typed last somewhere else first. If you open another page, it can be lost. Go back and check what you typed last if the message appears while you change pages. We confirmed this in an automated test, not in the app itself, and plan to fix it in beta 18.
- If an ink file is missing or damaged, a page version you restore comes back without that ink, and OpenNote doesn't say so. The page from before is still in its history.
- Keep OpenNote open if a protected section locked before your last changes were saved, for example when the PC went to sleep. They come back when you unlock the section.
- If you remove a section's protection while another device changes that section, it stays protected. Its readable files stay on the device where you removed the protection until you unlock the section there again.
- Sorting, filters, and conditional formats still read a number you typed in a column that also holds text as text. Totals, formulas, and charts count it.
- If you close OpenNote while sync setup is stuck, the new recovery key can be lost.
- In a narrow window, the bar for formatting cells sometimes stays hidden after you select cells. Select them again.
- The first key you type in a very large table right after OpenNote starts, and very fast typing on a large page, can take slightly longer than one frame at 60 Hz to show.

### Changed

- You can't remove a section's protection while another version that sync kept still needs its password. OpenNote asks you to switch to that version or remove it first.
- While a filter hides rows that would change or move, OpenNote no longer merges, inserts, or deletes cells. Clear the filter first.
- When you update a copy on a cloud service and someone else changed it there, OpenNote asks before it replaces their changes. Automatic updates leave such a copy alone and tell you.
- A number you typed in a column that also holds text now counts as a number, as in Excel. A lookup for the text "5" no longer finds it.

### Fixed

#### Sync, tasks, and connected services

- A notebook whose folder you replaced with a link is no longer deleted on your other devices.
- A page you restore more than a week after you deleted it reaches your other devices.
- "Trust the storage as it is" no longer leaves out what other devices synced just before.
- Sharing to Slack or Teams, and handing in an assignment, send only the page you started from.
- A course or Readwise sync keeps what you typed in the blocks it made.
- Task sync keeps a ticked task's time, makes no duplicates after it stops halfway, and never removes tasks at the service because this device lost its list.
- Task sync makes no duplicates when you go back to an account or a main task list you used before. A task you deleted in the meantime comes back once from there.
- A task you delete at Google or Microsoft no longer comes back there until the next sync.
- Syncing pen settings with another account no longer removes the pens on this device. Both sets are kept.
- WebDAV accounts connect, also on a server with its own port or a local address.
- Sync with a WebDAV server works when the address has spaces, and makes the folder if it's missing.
- Large files have enough time to transfer on a slow connection.
- If you change accounts while OpenNote renews a sign-in, it no longer uses the old account.
- A damaged or locked connections file no longer makes OpenNote forget your accounts.
- If sync setup stops halfway, OpenNote still shows the new recovery key when you try again before you close the app.

#### Importing

- Word: equations, symbols, a picture at the start of a page, and rows in content controls come over. Numbered lists in tables count on.
- PowerPoint: text and tables with equations come over as text and math. The report counts the equations that can't.
- Lists, code, quotes, and tables inside table cells come over from Evernote, web pages, and Word. Cells after a merged cell stay in their column.
- Markdown: a note that starts with a line of three hyphens keeps its text. The report shows the properties that OpenNote has no place for.
- Email: every part of the text comes over once, and attachments keep their names.
- Notion: rows that a view hides and date ranges come over, and a large export in several ZIP files imports as one notebook.
- OneNote: pictures, files, and tables inside a table come over. A page that fails halfway leaves no half page behind.
- Anki: every field of a note comes over, not only the first two. A package with a % in a picture's name imports, and importing a deck again makes no duplicates.
- Spreadsheets: very small numbers no longer become 0, and times no longer become dates.
- OpenDocument: deleted text and comments no longer come in as ordinary text. Lists in tables and text boxes keep their numbers.
- Files in a ZIP file whose names differ only in capitals or special characters all come over.
- One file that is too big, or a folder that can't be read, no longer stops an import. The report names what was left out.
- Encrypted Evernote text no longer leaves unreadable characters in code blocks.

#### Protected sections

- A section opens again after OpenNote stopped while it was switching to the section's other version. Another device that opens the notebook during the switch changes nothing.
- A password or Windows Hello change that fails no longer takes effect later, so the old password keeps opening the section.
- A section whose section file is damaged stays protected and says so. Before, it could turn into an empty, readable section.
- A note that another program changes while you protect or unlock its section is kept and encrypted too, instead of being lost.
- Handwriting and attachments left readable without their page, and pages left by a copy or move that stopped halfway, are encrypted at the next unlock.
- Changes that can't be applied to a protected page after a crash are kept encrypted, not in a readable file.
- Switching to a section's other version removes the readable copies of attachments you opened.

#### Tables

- Deleting, typing, and filling no longer change rows that a filter hides.
- Totals, formulas, and charts count a number you typed in a column that also holds text.
- Dragging the fill handle from a date such as 12/31/2026 counts up the days, not the years.
- Ctrl+D and other table keys that you press while a table still loads run once it's ready.
- A click on a cell is no longer lost when the formula bar redraws the table at that moment.
- On a slow or busy PC, your first click into a table is no longer lost. What you typed next could replace the text in another cell, usually the first one. Check the tables you edited on a slow PC with an earlier beta.
- The first key you type in a very large table shows faster than before.

#### Typing and editing

- A page title or property that couldn't be saved is kept and sent again, also after you switch pages. OpenNote stays open until it's saved.
- A page title stops at 1,000 characters and says so. Before, a longer one was never saved.
- A text box that you cut or copy keeps its tags, paragraph formatting, lists, and comments.
- Closing OpenNote no longer loses the last half second you typed in a Code studio that has its own window.
- A click in text is no longer lost when the page redraws at that moment.
- The question about crash reports waits for a pause in your typing.
- A code block no longer stays without colors after a slow moment.

#### Exporting, sharing, and updates

- Updating a LaTeX copy no longer replaces the .tex file with a ZIP file once the page has pictures.
- "Update the copy" follows a copy that was saved under a new name.
- A web export no longer loses a page titled "index".
- When you share files to OpenNote, it names the ones it left out.
- Importing a canvas asks before it replaces yours, and says what doesn't fit.
- After the move to the Beta channel, OpenNote looks for updates soon, not up to six hours later.

## 0.1.0-beta.16 - 2026-12-31

Beta 16 fixes the serious problems in beta 14 and earlier that could lose or change notes. Update every device you use OpenNote on.

Beta 13 and beta 14 don't find this update on their own. Open Settings, then **Updates**, and set **Update channel** to **Beta** once. Then choose **Check for updates**. Beta 15 wasn't released, so its [changes](https://github.com/XrxcGH/OpenNote/blob/main/CHANGELOG.md#010-beta15---2026-12-20) come with this beta: the 64-bit Windows exe starts without the Visual C++ Redistributable, and Apple silicon Macs no longer call the app damaged.

### Before you use it

- **Keep your own copy of your notes.** This is still a beta.
- **Update OpenNote on every device before you protect a section.** Beta 14 can drop the key of a section that two devices protect. Without its key, nobody can open that version.
- **Some deleted notes and tasks come back once.** This happens to notes you deleted since the last sync, and to tasks deleted at Google or Microsoft since then. Delete them again. Later deletions stay deleted.
- **Unlock a section you protected just before this update once.** If you protected it after the last sync, readable copies of its pages can come back with the first sync. Unlock the section once after that sync, and OpenNote protects them again.
- **Deleting every note brings the notes back.** Sync takes an empty notes folder for a missing one.
- **Send your cloud copies again.** OpenNote no longer updates copies that an older version sent, because it doesn't know which account they went to.
- **Updating a cloud copy overwrites changes that other people made to it.**

### Known problems

These are planned for beta 17.

**Protected sections**

- If two devices each protected the same section before they synced, OpenNote can't open the version with the other key yet. It keeps that version in the section's folder. Don't remove it.
- If you remove a section's protection while another device changes the section, it stays protected. The readable files on the device where you removed it stay on disk until you next unlock the section there.
- Changes that couldn't be saved when Windows locked or the PC slept come back when you unlock the section, but only if OpenNote stayed open.

**Importing and exporting**

- **Keep the original files after an import.** Some content is left out or changed: equations and symbols in Word files, some pictures in OneNote and Word files, and lists, quotes, code, and tables inside table cells. Table cells that span rows can end up in the wrong column.
- Less common: of an Anki note, only the first two fields come over. A Markdown file that starts with a line of three hyphens can lose the text up to the next such line. An email attachment can lose its name or be left out. Notion date ranges become one date, and very small numbers in Excel files can become 0.
- Importing a canvas leaves out what goes past 500 cards, or 5,000 characters in a card. It also replaces the canvas that was there without asking.
- **Export a page to LaTeX again instead of updating the copy once it has pictures.** The update replaces the .tex file with a ZIP file.
- Rename a page called "index" before you export its section as web pages. The list of pages replaces it.

**Tables**

- SUM leaves out numbers you typed in a column that mixes numbers with text. Check totals that matter.
- Dragging the fill handle down from a date such as 12/31/2026 counts up the year, not the day. A date written as 2026-12-31 counts up the day.
- **Clear a table's filter before you merge cells, delete cells, or fill from the Data menu.** Rows that the filter hides can change too. If a table uses document keys, where Enter starts a new line, clear its filter before you type or delete too.

**Tasks and sharing**

- Microsoft To Do: after you tick a task that has a time, the next syncs remove its time in OpenNote too.
- A task sync that stops halfway, or going back to an account you used before, can make duplicate tasks.
- Sharing files to OpenNote leaves out files that are too large or too many, without saying so.
- A WebDAV account can't be connected yet, so pages can't be sent to a WebDAV folder. This doesn't affect syncing notes with a WebDAV server.

**Other**

- Restoring a page version leaves out ink whose file is missing or damaged, without saying so. The page as it was before stays in its history.
- Cutting or copying a whole text box keeps its text, place, and width, but not its tags or paragraph formatting, such as alignment. To move a box on the same page, drag it.
- If a page's title or properties can't be saved, OpenNote shows a message but doesn't keep the window open. Check them before you close.
- Closing OpenNote while Code studio is open in its own window can lose the last half second of typing there.
- Very fast typing on a large page can take slightly longer than one frame at 60 Hz to show.

### Fixed

#### Typing, saving, and editing

- Typing after some calculus lines, such as `d/dx(x!) =`, is no longer lost while OpenNote says Saved.
- Closing OpenNote or switching pages now waits for every edit to be saved.
- What you type in a code cell, a page's title and properties, or Code studio is saved even if you leave the page or close OpenNote right away.
- A page that can't be saved when it closes, for example because the disk is full, keeps its edits. Opening it again shows them, and OpenNote keeps trying to save. Before, it opened without them until the notebook was opened again, and saving it then could drop them for good.
- A page with edits that can't be saved is no longer moved to another notebook or deleted. OpenNote reports the problem instead of leaving the edits behind.
- When another program or device changed a page and its version can't be kept as a conflict copy, OpenNote no longer saves over it. It keeps your edits and tries again.
- Tags and paragraph formatting no longer move to another line after a blank line.
- Adding a line above a tagged line and leaving the page right away no longer moves the tag.
- In suggesting mode, text you cut or paste is now saved with its suggestion marks.
- In Quick capture, a first line longer than 200 characters is no longer cut off: the note's body keeps the whole line.
- Moving, resizing, or locking a mind map, code cell, table, or text box no longer brings back what it showed before your last changes.
- Replace in all notebooks no longer erases what you typed in a table on the open page.
- Cut no longer deletes tables, recordings, other blocks that can't be pasted back, or locked blocks. A text box you haven't clicked keeps its formatting when you copy or cut it.
- Ink drawn on typed text right after an Undo no longer disappears.
- A circle drawn around content is no longer lost when you leave the page, close OpenNote, or press Undo within a second.
- One Undo brings back one pass of the eraser, not every erasure made in a row.
- Rotate 90 degrees on a lassoed text box or picture keeps it in place and upright instead of moving it away.
- "Keep theirs" and restoring a version no longer replace your text when a copy of it can't be kept in page history.
- A move to another notebook that fails part way is undone. A page you edit after a failed move is no longer replaced by the older copy at the next start.

#### Sync, recovery, and backups

- Sync no longer deletes notes on your other devices when this device's notes folder is missing, emptied, or changed. A missing folder stops sync with an error. An empty or different one is filled from sync again, and OpenNote says how many pages came back. After this update, notes you deleted since the last sync come back once.
- Syncing with a WebDAV server over HTTPS no longer closes OpenNote.
- "Keep both" and "Keep the other version" no longer lose handwriting that hasn't arrived from sync yet. OpenNote says so and keeps both versions.
- Recovery no longer saves an old page over a newer one that another device made from it. The newer page stays, without a conflict copy.
- After a crash, a notebook whose journals can't be listed opens read-only, and the next open recovers it. Before, it opened for editing without the changes that waited in the journals.
- A scheduled backup goes on to the other notebooks when one fails, and a failed run is tried again within an hour instead of after a whole interval.
- A list of notebooks, a settings file for backups and other app choices, or a page's version list that can't be read for a moment is no longer replaced with an empty or rebuilt one.
- Settings and window state that can't be saved are tried again instead of being dropped.
- On Linux and macOS, a file deleted while its folder is being listed no longer makes the whole listing fail.
- Opening a notebook deletes the temporary files that a crash left in its journal and cache folders.
- Leaving the Beta update channel takes back a beta that was already offered or downloaded. Before, a downloaded beta was still installed when OpenNote closed.

#### Protected sections

- A protected section changed on two devices before they synced no longer loses pages. Syncing keeps its key, so it still opens with its password. Unlocking it seals the pages that the other device added or edited instead of deleting them, and no longer deletes encrypted files that are still arriving. If one device removes protection while the other changes the section, the section stays protected, and you can remove protection again. The readable files on the device that removed it stay on disk until you next unlock the section there. If two devices each protect the same section before they sync, one password opens it, and the other version is kept whole with its own key. OpenNote can't open that other version yet.
- When a sync tool brings another device's changes to a protected section that is unlocked here, saving no longer writes over them. If both devices changed the same page, the other version is kept as a conflict copy.
- Locking a protected section no longer loses edits that can't be saved. The section stays unlocked and OpenNote says so. When Windows locks or the PC sleeps, one notebook that fails no longer keeps the sections of other notebooks unlocked.
- When a protected section's page can't be saved as Windows locks or the PC sleeps, its changes come back when you unlock the section, if OpenNote stayed open. OpenNote also says which notebook had the problem.
- Protecting a section deletes the recovery files of its pages on this PC, and it is refused while changes to one of them still wait to be recovered. Recovery no longer writes readable pages into a protected section that isn't unlocked.
- Protecting a section keeps files you put in its folder, and damaged copies of pages, encrypted. Before, it deleted them. If a readable file can't be removed, OpenNote says so.
- After you protect a section, OpenNote says how many items in Trash still hold readable copies of its pages, and offers to delete them for good.
- The protection dialog says that page history, named and kept versions included, is deleted.
- Removing protection that fails part way no longer leaves readable files behind.
- A webhook no longer sends a page whose section was protected while the delivery waited.
- Copies of attachments opened from a protected section are removed from the temporary folder when the section locks, unless they hold changes that were not saved back. A copy another program still has open is removed when OpenNote next closes or starts.

#### Opened and imported files

- Opening a Markdown or text file no longer rewrites it when you type. A file that OpenNote can't write back exactly, such as one with front matter or tables, opens as a copy, and is never changed.
- A text file opened as a page keeps its lines and characters, and a saved file keeps its line endings and last newline.
- A change made to an opened file while OpenNote was closed is no longer overwritten. When the page and the file both changed, neither is written over.
- Typing on a page linked to a file is saved even if you leave the page or close OpenNote right away.
- Opening a file whose path has non-ASCII letters no longer closes the app.
- Opening a shared `.opennote` file brings in its notes, even when it holds more Word, Excel, or PowerPoint attachments than pages. Before, only the attachments could come in.
- Importing a folder of Evernote export files includes the ones in its subfolders, each as a section named for its folder and file.
- Importing a Word file now says when equations are left out, and when a document or page ends up empty. Before, they disappeared without a word.
- Editing an imported flashcard no longer deletes its pictures.

#### Cloud copies and tasks

- A page's PDF copy in Dropbox, Box, or a WebDAV folder is no longer replaced with whatever page is on screen. The copy waits until its page is open, and updating it by hand asks you to open the page first.
- A cloud copy is now only updated in the account it was sent from, so switching accounts no longer overwrites a file in the new one. Send copies made by older versions again.
- Copies of password-protected sections are no longer updated on their own, and OpenNote tells you the old copy can still be read. Updating one by hand asks first.
- Updating a cloud copy no longer replaces it with a file that's missing pages that couldn't be exported. Sending a notebook now says when its locked sections were left out.
- Sharing a PDF to Teams no longer replaces a file of the same name in the channel, and nothing is posted if the upload fails.
- After you change your Google or Microsoft account or its main task list, syncing no longer removes your tasks from Upcoming.
- Syncing with Google Tasks no longer removes the time of day from a task.
- A synced task that you set to repeat, or turn into an event, is no longer removed from Google Tasks or Microsoft To Do.

#### Tables

- Adding or deleting rows and columns no longer overwrites what you just typed in another table that reads this one.
- A table with formulas now saves cell formats, and Ctrl+B no longer removes bold saved earlier.
- Sorting a table with formulas now gives the right numbers. A formula that moves with its row has its references moved as far, as in Excel, in Sort and in saved views.
- In a filtered table, the Delete key, the fill keys, the fill handle, copy, cut, and paste leave the filtered-out rows alone.
- A click on a table cell is no longer lost when the table redraws at that moment. The next text could go into the cell that was selected before.

#### Math

- Simplify keeps the multiplied exponent of a power of a power, so (e^x)^2 is e^(2x), and the square root of x^2 is |x|.
- Simplify no longer takes a minus sign out of a square root or other even root, so the square root of -4 is not -2.
- Simplify no longer reads a letter written before a function as part of its name, such as a sin x as arcsin x.
- A definite integral across a point where the function is unbounded, such as 1/(x-3)^2 from 1 to 4, no longer gives a number.
- Solve on an equation that is always true says so instead of freezing the page, and it lists at most ten solutions.
- In math lines, sin(30 deg) is 0.5, and converting between rpm and rad/s includes the factor of 2 pi.
- In math lines, a number followed by a unit stays a unit when a variable of the same name has its own unit, so 5 m is 5 meters after m = 80 kg.
- The parallel RLC circuit tool shows its peak current again instead of 0 A.

#### Look and layout

- To-do items show their check box right away, not only after you click into the text, and screen readers can find it.
- In a narrow window, the title bar during setup keeps Maximize and Close in view.
- In a narrow window, the keyboard shortcuts dialog no longer breaks "None" into one letter per line.
- Borders, fields, the protected page bar, and its error message use the theme's colors. Before, some borders and backgrounds were missing or plain.
- With the dark theme and "Always paper white", the page title and other text on the page can be read again.
- With a Windows contrast theme, filled buttons such as Done, Import and Empty Trash, and the selected calendar day, show their labels.
- In a short window, search shows its results without scrolling the whole panel. The filters fold into one row until you open them.
- The command palette and the keyboard shortcuts dialog no longer show two scroll bars in a short window.
- A table's tools stay full size when the page is zoomed out, and no longer run past the edge of a landscape page.
- Text boxes in the tool kits grow with what you type, up to a limit, instead of scrolling after a few lines.
- With touch, small check boxes, tabs, sliders, and pickers in the kits, the Code studio, the graph block, and several dialogs are full size. The Translate dialog's two pickers look like the app's other pickers.
- Tabs and buttons in the tool kits, the Code studio, the graph view, and the periodic table have more space between them, so they are easier to hit.
- The controls in a table's formula bar have more space between them, so they are easier to hit by touch.
- In the design kit's Orthographic Views tool, the buttons of the cube grid no longer overlap at touch density.
- In the statistics kit, the Open a file button no longer crowds the data box.
- Equations in the worked steps of the tool kits have a little more room below them.
- The days in the daily calendar and the menus in the table format bar are 4 px apart.
- The print preview no longer cuts 2 px off the sheet, and two-line titles in the page gallery are no longer cut.
- Moving the pointer from one button to the next shows the next tooltip at once.
- Opening a page keeps keyboard focus on its title when another page was already open. Before, focus could be lost.

## 0.1.0-beta.15 - 2026-12-20

Copies of beta 13 and beta 14 check the Stable channel, which has no release, so they don't find this beta on their own. Open Settings, then **Updates**, and set **Update channel** to **Beta** once. After that, they update to beta 15 and to later betas.

### Changed

- Betas check the Beta update channel. A beta that saved the Stable channel moves to Beta once, and a new beta profile starts on Beta.
- Changing the update channel checks for an update again soon, without waiting for the next scheduled check.
- The download docs point to the [GitHub Releases page](https://github.com/XrxcGH/OpenNote/releases) and say that betas update themselves.

### Fixed

- The 64-bit Windows exe no longer needs the Visual C++ Redistributable, so it starts on a clean PC. The release now fails if an exe loads any DLL that doesn't ship with Windows.
- The macOS app is signed ad hoc, so Apple silicon Macs no longer call it damaged. Allow it once with Open Anyway in System Settings, then Privacy & Security.

## 0.1.0-beta.14 - 2026-12-19

### Changed

- This beta checks that automatic updates reach copies of beta 13. It has no other changes.

## 0.1.0-beta.13 - 2026-12-19

This is the first beta published on GitHub Releases, with installers for Windows (x64, ARM64, and 32-bit), macOS and Linux.

### Added

- Automatic updates from GitHub Releases. Every update is signed, and the app refuses one whose signature doesn't verify.

### Changed

- Betas are not yet code-signed. On first run, Windows SmartScreen may warn about an unknown app: choose More info, then Run anyway. On macOS, allow the app once in System Settings, then Privacy & Security.

### Fixed

- Fixes from the beta 12 test walks, including back-to-back attachments and images that overlapped, and the Windows x64 release build.

## 0.1.0-beta.12 - 2026-11-26

This is the beta 12 build. The beta branch is promoted into `main` with it. The block below lists the work since beta 7, which is the last version the changelog had a number for. Betas 5 to 7 have no section of their own here; the wiki's development updates say what they added.

### Added

- Format version 2 for text, tables, and code. A file is stamped 2 only when it holds version 2 data, and an older OpenNote refuses a file it cannot keep intact.
- Text formatting at Word and Google Docs level, behind the `text.v2Controls` flag. It covers font, size, weight, paragraph and list formats, footnotes and endnotes, the Symbol dialog, Alt+X, and formatting marks. Commands for each format are in the command catalog. The format painter, change case, repeat, and select similar are in the catalog too, and keys and buttons for them wait for the controls lane.
- Footnotes and endnotes: insert a note at the caret, edit it at the page foot or document end, and keep numbering in order.
- Copy writes formatting that Word and Google Docs keep, and paste keeps the source formatting, with Paste Options.
- Word import reads styles, themes, lists, notes, comments, and tracked changes. Word export writes every version 2 format, can embed bundled fonts, and can remove personal information.
- Carlito and Caladea load on demand as stand-ins for Calibri and Cambria, and the app lists the device's fonts with their metrics.
- A shared color palette for text and tables.
- Tables at Excel and Google Sheets level, behind the `tables.sheetWrites` flag: cell styles in `data.sheet`, number format codes, Excel-style formulas, names, LET and LAMBDA, dynamic arrays, and references across tables. The drawing layer is not wired into the table editor yet.
- The code studio's contracts, settings, flags, and strings. The code studio is off until the `code.studio` flag is on.
- Tab indents in the code editor, and Ctrl+Page Down and Ctrl+Page Up change tabs. Ctrl+Tab will accept a suggestion when code lane L01 lands.
- Calmer shell polish: Phosphor icons in the command bar, pens back on the bar at 1,280 px, and calm pressed and selected states.
- Beta 10 text controls: a styles gallery with Ctrl+Shift+S, font pickers backed by the device's fonts, the Home tab controls, HTML and PDF export that keep formatting, and Word import and export at version 2 fidelity.
- Beta 10 table work: Excel-style text, date, math, lookup, logic, and information functions, a formula bar, a table toolbar, spreadsheet keys, structure commands, and Word, HTML, and Markdown exports that keep cell styles. [Table function reference](docs/help/table-functions.md) lists every function.
- Beta 11 text work: find and replace by format and by special characters, a language and text direction menu with Do not check spelling, and an end-to-end check of the Find bar and the language menu.
- Beta 11 table work: merged cells, Format Cells (Ctrl+1) with number format codes, conditional formats, data validation, and the fill handle. Copy and paste keep formats and formulas for Excel and Google Sheets. There are 55 financial functions, the statistical and compatibility functions, and array and LAMBDA helpers. Large tables load rows as they scroll into view. Excel (.xlsx) export keeps formats, names, validation, and conditional rules.
- Beta 11 code studio work: the code editor on CodeMirror 6, code projects as a page block with save, export, and import, the run core with lockdown and limits, and runtime packs for Python, C and C++, and Ruby that download only after the person agrees. The studio stays off until the `code.studio` flag is on.
- Help pages for text formatting, table formatting, and the code studio, and an accessibility and performance end-to-end check for the text editor.
- Beta 12 code studio work: the studio window with a console, a Problems panel, and a Tests panel. Runtimes cover Python (quick and full), JavaScript and TypeScript, SQL, Lua, and C and C++.
- Beta 12 code help: live error checks, completion without a model, quick fixes with Ctrl+., and plain error explanations. Code cells now use the studio editor and support more languages.
- Beta 12 text work: page layout with breaks, headers and footers, columns, and line numbers. Comments, suggesting mode, and accept and reject also arrive.
- Beta 12 Word work: import reads theme colors, outline levels, and numbering links. Export embeds bundled fonts.
- Block-level merge on sync, with a merger and a conflict view per block type.
- ADRs 0056 to 0089 record these designs. Records 0056 to 0058, 0060, 0063, 0064, 0067, 0068, 0070, 0074, 0075, and 0079 to 0089 are Accepted. Record 0069 is Accepted, pending a hand test.

### Fixed

- Eleven walks of the real app by agents found and fixed about 190 bugs. They covered saving and recovery, with a notice and Retry when a page can't save. They covered ink, narrow layouts and large text, Excel and Word export, the code studio, and the math checker.
- Flaky tests are fixed at their causes, and the layout audit checks every screen for overlap and clipping.

### Changed

- Text keys follow Word, and Settings, Shortcuts offers a Google Docs set (Beta 10, ADR 0085). Some keys moved. Inline code is Ctrl+` and Ctrl+E now centers. Strikethrough is Ctrl+Shift+X, or Alt+Shift+5 in the Docs set. Ctrl+Shift+S applies a style once the styles gallery lands. Ctrl+Enter breaks the page on a paginated page, or toggles a task's check. Subscript is Ctrl+= and superscript is Ctrl++. The old keys stay until the new text controls are on.
- The dark theme's neutral colors are a charcoal gray, not brown.
- The save status in the title bar says Saving until an edit is written, and Saved only once it is. A closed page stays Saving until its last edit is saved.
- The custom title bar is recomputed, so the Windows title bar no longer stays above OpenNote's own.
- The feature list ([docs/FEATURE-LIST.md](docs/FEATURE-LIST.md)) is made from the app's registries, so it lists every command, title bar item, tool window, and kit tab by category.

- OpenNote uses American English by default, even when Windows uses another language. One language setting (Settings, Language) now sets spell check, the dictionary, hyphenation, the read-aloud voice, handwriting and math recognition, and text in pictures, and first-run setup has a Language and spelling step with English (United States) chosen. The interface text stays in American English for now. The spelling check in CHECKS also reads the text in string literals, so a British spelling in the app's text is caught.
- Quick capture no longer takes Ctrl+Alt+Q, which AltGr+Q also presses and which types @ on many keyboards. It is off until it is turned on in Settings, where the shortcut can be chosen and a clash with OpenNote's own keys is shown. A beta 4 profile that kept Ctrl+Alt+Q gets no shortcut until new keys are chosen, and its switch can still be turned off.
- Search by meaning and text in images keep nothing of a page in a protected section, and drop what they kept of a page whose section becomes protected.

### Foundation

- Set up the project structure for Windows development with Tauri 2
- Integrated TypeScript and React for the user interface
- Configured continuous integration with automated checks and tests
- Established the release workflow for signed, stable builds

### On-device intelligence

- The 64-bit build reads speech with whisper.cpp, translates with ONNX Runtime, and writes Ask answers and writing suggestions with a language model that runs on the computer
- Language models, a meaning model, and translation packs download only after the person sees the size and agrees, from addresses pinned to one commit and checked against a published checksum
- Without a downloaded model, Ask quotes the pages and the writing tools use rules, and the screen says which wrote the answer
- Translate, dictation, live captions, and handwriting to math have browser tests

### Releases

- Each release ships three Windows files: one for 64-bit PCs, one for 32-bit PCs, and one for Arm PCs
- Each release lists what OpenNote is made of, and publishes a checksum for every file
- The update notice shows the release notes for the new version
- A release is checked the way the app checks an update before anyone can download it
- Windows package manager (winget) files are made for every stable release

### Changed (may break scripts)

- The `opennote` command reads `--file` and writes `export` and `render` files only inside the current folder. Scripts that use other folders now need `--read-root FOLDER` or `--write-root FOLDER`; network folders and Windows device names are always refused
- An agent's `--author` label in page history drops the word "via", quotes, and unpaired brackets, so it can't read as another app's change

### Experiments

- Evaluated ink drawing performance with Surface Pen and Wacom tablets
- Tested placing text editors on a zoomable canvas alongside handwriting
- Prototyped PDF export to verify page layout fidelity
- Built audio recording support for microphone and system audio capture

## 0.1.0-beta.4 - 2026-10-03

Unsigned, for Windows, with no installer and no self-update. Agents only started it and opened each main screen. The hand test is [the beta 4 checklist](docs/testing/beta-4-checklist.md).

### Added

- Smart tables, charts, math, and the grapher, with calculated columns, board, calendar, gallery, and timeline views, Mermaid diagrams, and mind maps
- Search and links: the search panel, the quick switcher, page and paragraph links, backlinks, tags, daily notes, the graph view, and replace across notebooks
- Recording with stamped notes, flags, trim, system audio, transcript blocks, speakers, and meeting recaps
- Import and export for Markdown, Obsidian, Word, HTML, Excel, PowerPoint, email, Kindle, and Readwise files, with a review and undo
- On-device intelligence, all off until turned on: text in pictures, read aloud, summaries, handwriting to text, search by meaning, Ask your notes, and writing tools
- Hardening and privacy: crash reports with consent, a self-check, a feedback file, safe start, and Work offline
- Study tools: flashcards, Anki and CSV, study tape, Upcoming, timers, a calculator, a unit converter, and citations
- Quality-of-life features in eleven areas, 142 in all, such as pen gestures, insert space, page templates, find and replace, layout presets, tabs, focus mode, quick capture, and scheduled backups
- Settings > Connectors, with sign-in for six services and tokens for three more, kept in Windows Credential Manager
- Real screenshots of every screen, 34 redrawn wireframes, and a help page for each area of the app

### Changed

- A new page has its title and a gray "Changed" line only, with no date text box
- On lined, grid, and dot paper, text rests on the rules like handwriting, and text boxes snap from rule to rule
- The page area shrinks with a narrower window or pane, with no empty strip to scroll into
- The start-up bundle limit rose from 250 KB to 300 KB gzipped to fit the new features

### Fixed

- A stray box beside each to-do checkbox
- A sideways scroll bar under the page at 150 percent display scale

### Not built yet

- 26 features, including the pen library, PDF import, the local API, the web clipper, and the speech engine for transcripts. [FEATURES.md](docs/FEATURES.md) marks each one.
- 15 features wait on the owner's accounts, app registrations, or a decision about the note format.

## 0.1.0-beta.3 - 2026-10-03

### Added

- The typed notes editor: headings, lists, checklists, quotes, code, tables, images, and the formatting bar
- The "desk by the window" look, with new setup screens
- Ink: the Draw tab with pens, a highlighter, two erasers, the lasso, and ink to shape, with palm rejection while a pen is near
- Page views: infinite canvas and pages with breaks, paper and backgrounds, a gallery, slides, and reading aids
- Export as PDF, picture, HTML, or Markdown, and Print

### Fixed

- A page with handwriting no longer scrolls sideways
- The lasso's bar stays inside the page view
- Lassoed text boxes move together with their ink

## 0.1.0-beta.2 - 2026-10-03

### Added

- Trash with Restore for deleted pages, sections, section groups, and notebooks
- Opening a notes folder on another computer shows its notebooks
- Beta 1 notes move over by themselves on the first start, and a copy of the old files is kept

### Changed

- The notes folder holds all of your notes in OpenNote's open note format. Each notebook is a folder with its sections, pages, history, images, and Trash.
- The big heading on a page and its name in the list are one title
- New notebook opens the new notebook

### Fixed

- A horizontal scroll bar showed under the page when nothing was off to the side

## 0.1.0-beta.1 - 2026-10-03

The first beta build, for Windows, unsigned.

### Added

- First-run setup with a look, a notes folder, and a first notebook, and an offer to add OpenNote to the Start menu
- Notebooks, sections, and pages, with headings, bulleted lists, bold text, the slash menu for code blocks and tables, and undo and redo
- Pages that save as you type and come back after a restart

[Unreleased]: https://github.com/XrxcGH/OpenNote/compare/main...main
