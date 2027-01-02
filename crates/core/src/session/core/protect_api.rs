//! Protected sections through the core (ADR 0042). Protecting, unlocking, locking, and removing protection each
//! close the notebook first, which saves and closes its pages and journals, and open it again afterwards, so the
//! tree reads the section as it now is. A wrong password is found before the notebook closes.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::Core;
use crate::error::{CoreError, FsErrorKind};
use crate::id::{Id, PageId, SectionId, TrashItemId};
use crate::model::TrashOrigin;
use crate::session::notebook::NotebookHandle;
use crate::store::fs::Fs;
use crate::store::sealed::crypto::SALT;
use crate::store::sealed::{
    at_rest, crypto, switch_version, ProtectError, Protection, Secret, SEALED_CONFLICT, SEALED_HEADER,
};

impl Core {
    fn sealed_fs(&self) -> Result<Arc<dyn Fs>, ProtectError> {
        let fs = self.ctx().fs.clone();
        if fs.sealed().is_none() {
            return Err(ProtectError::Core(CoreError::Fs(crate::error::FsError::new(
                crate::error::FsErrorKind::Unsupported,
                PathBuf::new(),
            ))));
        }
        Ok(fs)
    }

    /// The folder of a section of the open notebook at `notebook`.
    fn section_dir(&self, notebook: &Path, section: SectionId) -> Result<PathBuf, CoreError> {
        let open = self
            .find_open(notebook)
            .ok_or_else(|| CoreError::NotFound(format!("open notebook {}", notebook.display())))?;
        let tree = open.inner.tree();
        Ok(tree.store.section(section)?.dir.clone())
    }

    /// Whether a section is protected, and whether it is open.
    pub fn section_protection(&self, notebook: &Path, section: SectionId) -> Result<Protection, CoreError> {
        let dir = self.section_dir(notebook, section)?;
        Ok(self.ctx().fs.sealed().map_or(Protection::None, |s| s.protection(&dir)))
    }

    /// Closes the notebook, runs `op`, and opens it again, whatever `op` returned. Does nothing but fail if a page
    /// can't be saved.
    fn closed<T>(&self, notebook: &Path, op: impl FnOnce() -> Result<T, ProtectError>) -> Result<T, ProtectError> {
        let open = self.writable_open(notebook)?;
        save_and_close(&open)?;
        let result = op();
        self.open_notebook(notebook)?;
        result
    }

    /// Protects a plain section with a password, leaves it unlocked, and removes the recovery files of its pages
    /// on this PC. Returns the readable files that couldn't be removed. Refuses while changes to one of its pages
    /// still wait to be recovered.
    pub fn protect_section(
        &self,
        notebook: &Path,
        section: SectionId,
        password: &str,
    ) -> Result<Vec<PathBuf>, ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        if sealed.protection(&dir) != Protection::None {
            return Err(ProtectError::Already);
        }
        let id = section.to_string();
        let open = self.writable_open(notebook)?;
        // A damaged protected section lists as encrypted, and protecting it again would replace its sealed files.
        if open.inner.tree().store.section(section)?.encrypted() {
            return Err(ProtectError::Already);
        }
        let pages = section_pages(&open, section)?;
        if pages.iter().any(|p| open.inner.deferred().contains_key(p)) {
            return Err(ProtectError::Waiting);
        }
        let data = &self.ctx().data;
        let recovery = [data.journal_dir(&open.inner.key()), data.recovery_dir()];
        // The notebook closes, which locks its other protected sections; they open again after.
        let others = self.unlocked_in(notebook);
        self.closed(notebook, || {
            let mut left = sealed.protect(&dir, &id, password)?;
            // Every edit these hold is saved, and now sealed. A journal thread may still be closing one.
            let _ = self.ctx().backend.flush_journals(Duration::from_secs(2));
            left.extend(remove_readable(fs.as_ref(), &recovery, &pages));
            for prepared in others {
                sealed.install(prepared);
            }
            Ok(left)
        })
    }

    /// The prepared unlocks of the notebook's unlocked sections, to install again after a close.
    fn unlocked_in(&self, notebook: &Path) -> Vec<crate::store::sealed::Prepared> {
        self.ctx()
            .fs
            .sealed()
            .map(|s| s.keep_under(notebook))
            .unwrap_or_default()
    }

    /// Unlocks a protected section with its password or a Windows Hello signature.
    pub fn unlock_section(&self, notebook: &Path, section: SectionId, secret: Secret<'_>) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        match sealed.protection(&dir) {
            Protection::None => return Err(ProtectError::NotProtected),
            Protection::Unlocked => return Ok(()),
            Protection::Locked => {}
        }
        let prepared = sealed.prepare_unlock(&dir, &section.to_string(), secret)?;
        let others = self.unlocked_in(notebook);
        self.closed(notebook, || {
            sealed.install(prepared);
            for other in others {
                sealed.install(other);
            }
            Ok(())
        })?;
        // Journals that couldn't be removed when the section was protected go now, once recovery has saved what
        // they held. A notebook that opened read-only recovered nothing.
        if let Ok(open) = self.writable_open(notebook) {
            let mut pages = section_pages(&open, section)?;
            pages.retain(|p| !open.inner.deferred().contains_key(p));
            let journals = self.ctx().data.journal_dir(&open.inner.key());
            remove_readable(fs.as_ref(), &[journals], &pages);
        }
        Ok(())
    }

    /// Locks a section. Its open pages are saved and closed. Returns whether it was unlocked. If a page can't be
    /// saved, this fails, and the section stays unlocked with its pages open, so no edit is lost.
    pub fn lock_section(&self, notebook: &Path, section: SectionId) -> Result<bool, ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        if sealed.protection(&dir) != Protection::Unlocked {
            return Ok(false);
        }
        let others: Vec<_> = self
            .unlocked_in(notebook)
            .into_iter()
            .filter(|p| p.dir() != dir)
            .collect();
        let open = self
            .find_open(notebook)
            .ok_or_else(|| CoreError::NotFound(format!("open notebook {}", notebook.display())))?;
        save_and_close(&open)?;
        for other in others {
            sealed.install(other);
        }
        self.open_notebook(notebook)?;
        Ok(true)
    }

    /// Locks every protected section of every open notebook, as when Windows locks or sleeps. Returns the
    /// notebooks that closed and opened again. A notebook that fails doesn't stop the others: it goes into
    /// `failed`, and the first error is returned once every section is locked.
    pub fn lock_all_sections(&self, failed: &mut Vec<PathBuf>) -> Result<Vec<PathBuf>, CoreError> {
        let Some(sealed) = self.ctx().fs.sealed() else {
            return Ok(Vec::new());
        };
        let dirs = sealed.unlocked();
        let mut reopened = Vec::new();
        let mut first_error = None;
        for open in self.notebooks() {
            let root = open.path().to_path_buf();
            if !dirs.iter().any(|d| d.starts_with(&root)) {
                continue;
            }
            if let Err(error) = open.close() {
                failed.push(root.clone());
                first_error.get_or_insert(error);
            }
            match self.open_notebook(&root) {
                Ok(_) => reopened.push(root),
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        // Anything left, as of a notebook that closed some other way, goes too.
        sealed.lock_all();
        first_error.map_or(Ok(reopened), Err)
    }

    /// The Trash items, in every open notebook, that still hold readable copies of a section's pages: pages deleted
    /// from it, and the originals of moves. Protecting a section leaves them, so the person is asked about them.
    /// A deleted section group is listed whole.
    pub fn section_trash_copies(
        &self,
        notebook: &Path,
        section: SectionId,
    ) -> Result<Vec<(PathBuf, TrashItemId)>, CoreError> {
        let mut ids: Vec<Id> = vec![section.0];
        if let Some(open) = self.find_open(notebook) {
            let tree = open.inner.tree();
            ids.extend(tree.store.section(section)?.file.pages.iter().map(|e| e.id.0));
        }
        let mut found = Vec::new();
        for open in self.notebooks().into_iter().filter(|n| !n.is_backup()) {
            for item in open.trash()? {
                let from_it = matches!(&item.origin, TrashOrigin::Pages { section: s, .. } if *s == section);
                if from_it || item.contents.iter().any(|c| ids.contains(c)) {
                    found.push((open.path().to_path_buf(), item.id));
                }
            }
        }
        Ok(found)
    }

    /// Writes an unlocked section back as plain files and removes its protection. Refuses, before anything closes,
    /// while a version that sync kept needs the section's key. The pages' history holds text that was deleted since, so
    /// the person chooses whether it is written back too or deleted.
    pub fn unprotect_section(
        &self,
        notebook: &Path,
        section: SectionId,
        keep_history: bool,
    ) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        if sealed.protection(&dir) != Protection::Unlocked {
            return Err(ProtectError::Locked);
        }
        sealed.check_no_version_needs_key(&dir)?;
        let open = self.writable_open(notebook)?;
        // Changes that couldn't be saved are only in the section's journals, which end with its protection.
        let pages = section_pages(&open, section)?;
        if pages.iter().any(|p| open.inner.deferred().contains_key(p)) {
            return Err(ProtectError::Waiting);
        }
        drop(open);
        let mut all = self.unlocked_in(notebook);
        let index = all.iter().position(|p| p.dir() == dir).ok_or(ProtectError::Locked)?;
        let this = all.remove(index);
        self.closed(notebook, || {
            sealed.install(this);
            // What was deleted from a page stays in its own files too, for Undo and for its history.
            let deleted_in = if keep_history { &[][..] } else { &pages[..] };
            let done = deleted_in
                .iter()
                .try_for_each(|page| self.ctx().backend.drop_deleted(&dir.join(page.to_string())))
                .map_err(ProtectError::from)
                .and_then(|()| sealed.unprotect(&dir, keep_history));
            for other in all {
                sealed.install(other);
            }
            done
        })
    }

    /// Changes an unlocked section's password.
    pub fn change_section_password(
        &self,
        notebook: &Path,
        section: SectionId,
        password: &str,
    ) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        sealed.set_slot(&dir, Secret::Password(password), None)
    }

    /// A fresh challenge for Windows Hello to sign when it is set up for a section.
    pub fn new_hello_challenge() -> Result<[u8; SALT], ProtectError> {
        Ok(crypto::random::<SALT>()?)
    }

    /// Lets Windows Hello unlock an unlocked section: `signature` is Hello's signature over `challenge`.
    pub fn set_section_hello(
        &self,
        notebook: &Path,
        section: SectionId,
        challenge: [u8; SALT],
        signature: &[u8],
    ) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        sealed.set_slot(&dir, Secret::Hello(signature), Some(challenge))
    }

    /// Stops Windows Hello unlocking an unlocked section.
    pub fn remove_section_hello(&self, notebook: &Path, section: SectionId) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        let sealed = fs.sealed().ok_or(ProtectError::NotProtected)?;
        sealed.remove_slot(&dir, "hello")
    }

    /// The challenge Windows Hello signs to unlock a section, if Hello is set up for it.
    pub fn section_hello_challenge(&self, notebook: &Path, section: SectionId) -> Result<Option<Vec<u8>>, CoreError> {
        let dir = self.section_dir(notebook, section)?;
        Ok(self.ctx().fs.sealed().and_then(|s| s.hello_challenge(&dir)))
    }

    /// The other versions of a protected section's sealed files that sync kept when two devices changed the
    /// section before syncing (ADR 0049): its `.sealed-conflict-<hash>` folders, by name.
    pub fn sealed_conflicts(&self, notebook: &Path, section: SectionId) -> Result<Vec<String>, CoreError> {
        let dir = self.section_dir(notebook, section)?;
        let fs = self.ctx().fs.clone();
        let disk = at_rest(fs.as_ref());
        let mut names: Vec<String> = match disk.read_dir(&dir) {
            Ok(entries) => entries
                .into_iter()
                .filter(|e| e.is_dir && is_conflict_name(&e.name))
                .map(|e| e.name)
                .collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        Ok(names)
    }

    /// The titles of a protected section's pages that are still readable in its folder. The next unlock seals them.
    pub fn readable_pages(&self, notebook: &Path, section: SectionId) -> Result<Vec<String>, CoreError> {
        let dir = self.section_dir(notebook, section)?;
        let fs = self.ctx().fs.clone();
        Ok(match fs.sealed() {
            Some(sealed) if sealed.protection(&dir) != Protection::None => sealed.readable_pages(&dir),
            _ => Vec::new(),
        })
    }

    /// Makes a kept version the section's own. The section locks first; its current sealed files become a kept
    /// version in turn, so both stay and the person can switch back.
    /// shortcut: a version with another key is refused; switch the header too once people can type its password.
    pub fn switch_sealed_conflict(&self, notebook: &Path, section: SectionId, name: &str) -> Result<(), ProtectError> {
        let fs = self.sealed_fs()?;
        let dir = self.section_dir(notebook, section)?;
        if !self.sealed_conflicts(notebook, section)?.iter().any(|n| n == name) {
            return Err(ProtectError::NotProtected);
        }
        let files = at_rest(fs.as_ref()).read_dir(&dir.join(name))?;
        if files.iter().any(|f| f.name.starts_with(SEALED_HEADER)) {
            return Err(ProtectError::OtherKey);
        }
        self.lock_section(notebook, section)?;
        let device = self.ctx().device().id;
        self.closed(notebook, || switch_version(at_rest(fs.as_ref()), &dir, name, device))
    }

    /// Removes a kept version of a protected section's sealed files for good.
    pub fn discard_sealed_conflict(&self, notebook: &Path, section: SectionId, name: &str) -> Result<(), ProtectError> {
        let dir = self.section_dir(notebook, section)?;
        if !self.sealed_conflicts(notebook, section)?.iter().any(|n| n == name) {
            return Err(ProtectError::NotProtected);
        }
        let fs = self.ctx().fs.clone();
        at_rest(fs.as_ref()).remove_dir_all(&dir.join(name))?;
        Ok(())
    }
}

/// The pages a section lists.
fn section_pages(open: &NotebookHandle, section: SectionId) -> Result<Vec<PageId>, CoreError> {
    let tree = open.inner.tree();
    Ok(tree.store.section(section)?.file.pages.iter().map(|e| e.id).collect())
}

/// Removes from `dirs` the journals and recovery files of these pages, which are readable. Returns what couldn't
/// be removed. Only the disk is touched: journals in memory stay.
fn remove_readable(fs: &dyn Fs, dirs: &[PathBuf], pages: &[PageId]) -> Vec<PathBuf> {
    let disk = at_rest(fs);
    let owners: Vec<String> = pages.iter().map(|p| format!("{p}-")).collect();
    let mut left = Vec::new();
    for dir in dirs {
        let entries = match disk.read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind == FsErrorKind::NotFound => continue,
            Err(_) => {
                left.push(dir.clone());
                continue;
            }
        };
        for entry in entries.iter().filter(|e| !e.is_dir) {
            // A temporary file a crash left starts with `~`.
            let name = entry.name.trim_start_matches('~');
            if !owners.iter().any(|owner| name.starts_with(owner.as_str())) {
                continue;
            }
            let path = dir.join(&entry.name);
            if matches!(disk.remove_file(&path), Err(e) if e.kind != FsErrorKind::NotFound) {
                left.push(path);
            }
        }
    }
    left
}

/// Saves every open page of a notebook, then closes it. A page that can't be saved stops this before anything
/// closes, so its edits stay.
fn save_and_close(open: &NotebookHandle) -> Result<(), CoreError> {
    let pages: Vec<PageId> = open.inner.sessions().iter().map(|s| s.id).collect();
    open.close_pages(&pages)?;
    open.clone().close()
}

/// Whether a folder name is a kept version of sealed files: the prefix and then letters and digits only.
fn is_conflict_name(name: &str) -> bool {
    name.strip_prefix(SEALED_CONFLICT)
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric()))
}
