# History, Trash, and storage

OpenNote keeps every notebook as an ordinary folder in your notes folder. This guide covers page history, Trash, where your notes live, locked entries, and how to check a notebook.

![The page history panel with earlier versions and the compare view of one of them](../screens/page-history-light.png)

## Contents

- [Page history](#page-history)
- [Trash](#trash)
- [Where your notes live](#where-your-notes-live)
- [Edits from other apps, and files in the cloud](#edits-from-other-apps-and-files-in-the-cloud)
- [Check a notebook](#check-a-notebook)
- [Lock an entry](#lock-an-entry)
- [Protect a section with a password](#protect-a-section-with-a-password)

## Page history

OpenNote saves versions of a page while you work. Open a page's History panel to compare two versions or restore part of one.

A page with more than a handful of versions shows a Filter versions field above the list. Type part of a date, a reason, a device, or a name to narrow the list; the current page always stays at the top.

### How long history is kept

Open Settings, then Editing, and choose how long history keeps versions: 30 days, 1 year, or forever. One year is the default. The choice applies at once. The time counts from when a newer version replaced the old one, so the version from before your last edit stays even if the page hadn't changed for years. Versions past the choice are removed page by page, each time a page is tidied after you close it. Named versions and the newest version of each page are always kept.

Each page's history also has a size limit of 50 MB, including files only older versions use. Past it, versions go until the rest fits: the oldest ones, or one too large to fit beside the newer ones. One replaced in the last 24 hours always stays. To keep a large file longer, name its version.

### Delete history

To clear old versions, open the page's History panel and choose Delete history. The same command is in a section's or a notebook's menu and in the command palette, where it acts on the open page's section or notebook. Choose whether to keep the versions you named. The page itself is not changed.

Deleting history doesn't remove the file of a photo or attachment you deleted. It disappears from the page, but its file stays in the page's folder. It goes along with backups, sync, shared notebook folders, and duplicated pages. Markdown, web page, Word, and PDF exports leave it out, and so does Share as a file, unless you include page history and an earlier version shows it.

## Trash

Deleted pages, sections, and notebooks wait in Trash until you restore them.

- To bring one back, choose Restore.
- To remove one for good, choose Delete forever on it, or Empty Trash to remove everything. Both ask first. Removing an item also removes its history, its search entries, and its recording transcripts. This cannot be undone.
- A notebook in Trash keeps its folder on disk. Choose Delete folder on it to remove the folder. The folder goes to the Windows Recycle Bin, so you can still get it back from there until the Recycle Bin is emptied.

## Where your notes live

Open Settings, then Storage, to see the notes folder. Choose Change notes folder to pick another one. You can move your notebooks there (OpenNote checks each copy before it removes the old one, and a cancel leaves everything where it was), or use the notebooks already in the folder you picked.

When you rename a notebook, its folder is renamed to match. Turn off Rename folders with notebooks in Settings, then Storage, to keep folder names as they are.

## Edits from other apps, and files in the cloud

If you edit a page's `page.md` in another program, OpenNote shows a notice on the page. Choose Bring in the text changes to see a preview and apply them as one change you can undo, or discard the copy. A page's menu has Open in another editor.

If your notes folder is in a cloud service that keeps some files online only, OpenNote tells you before opening a page whose files are not on this computer yet, and shows download progress or a warning.

## Check a notebook

Choose Check notebook in a notebook's menu, in the command palette, or in Settings, then Storage. It looks for damaged files, missing images and recordings, links that lead to a page or file that isn't there, and pages whose `page.md` doesn't match the page. Nothing changes until you repair:

- Restore from page history puts back a damaged page from the newest version in its history that reads.
- Restore from the newest backup puts back a damaged or missing file from your newest scheduled backup.
- Write page.md again writes the page's readable copy afresh. A copy that someone edited in another app is kept aside first.
- Open the page takes you to a page with a broken link, so you can fix the link.

A damaged page offers Put back the last saved version. It sets the damaged file aside and writes the newest version from history. A page from a newer OpenNote is left unchanged and says so. If a page can't save, for example because its file is read-only, a notice on the page says why and how to fix it. Fix the cause, then choose Retry. If another app changes a page file while it is open, OpenNote offers to reload it. If you also have unsaved edits, your edits stay. The other version is kept as a conflict copy.

A repair first copies the damaged file to the page's `.damaged` folder.

If the notes folder is gone, for example on a removed drive, a page says so. It offers to choose a folder. A missing image, attachment, or recording shows File missing and its name.

Each repair has Undo until you close OpenNote. If OpenNote closed unexpectedly, the next start shows a short note with a Check notebook button.

## Lock an entry

For lab notebooks and records, Lock entry makes a page read-only and stamps it with the date, the time from this PC's clock, and this PC's name in OpenNote. Choose Lock entry in the command palette, or on the page itself when it uses the Lab notebook layout. OpenNote asks first.

A locked page shows its stamp above the page. To change it again, choose Unlock entry, and say why. The reason becomes the name of the locked version in page history, and that version is never removed when history is thinned.

The lock only stops edits in OpenNote. Anyone with access to the files can change them, and the PC's clock can be wrong.

## Protect a section with a password

A protected section is encrypted in your notes folder. Its pages open only after you unlock it, with its password or with Windows Hello. To protect one, right-click the section and choose Protect with password. Pick a password of at least 8 characters. If you forget it, nobody can open the section, not even OpenNote.

A locked section shows a closed lock and its title, but none of its pages. Choose it and select Unlock section. You can also turn on Unlock with Windows Hello for a section while it is unlocked. Pages of a protected section stay out of search, recent pages, and readable copies (`page.md`). Their page history is kept, encrypted. Protecting a section deletes the history from before, named and kept versions included, and their recovery files on this PC. Other files you put in the section's folder are encrypted with it. If another program holds a file open, OpenNote says that it is still readable and tries again when you next unlock the section. The same goes for pages another device changed before it knew about the protection. The section names them. Lines of protected pages don't become flashcards or Upcoming items either.

Trash may still hold readable copies of the pages, such as pages you deleted before, or the originals of a section you moved from another notebook. After you protect a section, OpenNote says how many there are and offers to delete them for good. Otherwise they stay readable for up to 30 days.

If a page can't be saved when Windows locks or the PC sleeps, the section still locks. The next unlock brings the unsaved changes back if OpenNote stayed open in the meantime. A message names the notebook.

Protected sections lock again on their own:

- When Windows locks or the PC sleeps, and when OpenNote closes.
- After a time without use, which you set in Settings, then Storage, under Protected sections.
- When you leave the section, unless you turn that off there.

If a page can't be saved, for example because the disk is full, the section stays unlocked, and OpenNote tells you. This applies to Lock section, and to the lock after a time without use or when you leave.

While a section is unlocked, OpenNote keeps its newest changes in memory and seals them when the page saves. If OpenNote or the PC crashes first, those changes are lost without a warning, so lock the section when you finish.

Pages can't move into or out of a protected section, and they skip the Trash. Deleting one deletes it for good, after a warning. You can't record there yet. Remove protection writes the pages back as plain files. It asks whether to keep their history, which can hold text you deleted, as readable files or delete it.

Backups made after you protect a section hold it encrypted. Backups made before, and copies OpenNote made before upgrading a notebook, still hold its pages in plain text. The drive may also keep old copies of the removed plain files for a while.
