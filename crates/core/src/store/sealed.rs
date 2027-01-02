//! Protected sections (ADR 0042): a section whose files are sealed on disk, and opened only in memory.
//!
//! A protected section's folder holds two things on disk: a public `section.json` that keeps only what the tree
//! shows of a locked section (its title, color, and place) with the `encryption` header of spec 5.7, and a hidden
//! `.sealed` folder. In `.sealed`, `manifest` lists the section's files and folders, and each file is one blob
//! with a random name. The manifest and every blob are sealed under the section's content key (see [`crypto`]).
//!
//! [`SealedFs`] wraps the real file system. While a section is unlocked, every call for a path inside its folder
//! is served from the manifest and the blobs, so the core reads and writes the section as if it were plain, while
//! nothing but sealed bytes reaches the disk. Its `section.json` reads with `"unlocked": true` in the header,
//! which lets the core edit the section while it still keeps every other rule of spec 5.7: no `page.md`, no
//! `ink.svg`, no cache entries, and nothing for the search index. Page history is kept, sealed like every other
//! file; only the history from before protecting is dropped. Journals of its pages stay in memory, and what they
//! still hold when the section locks stays there, sealed, until the next unlock. While a section is locked, its
//! folder reads as it is on disk: a section with no pages, read-only.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError, RwLock};

use serde_json::Value;
use zeroize::Zeroizing;

use crate::error::{FsError, FsErrorKind};
use crate::format::CanonicalCodec;
use crate::id::PageId;
use crate::limits::Limits;
use crate::store::fs::Fs;
use crate::store::layout::{HISTORY_DIR, PAGE_JSON, SECTION_JSON};
use crate::store::{gc, PageFiles};

pub mod crypto;
mod error;
mod fs_impl;
mod manifest;
mod section;
mod switch;
mod take_in;
#[cfg(test)]
mod tests;

pub use crypto::{SealError, Secret};
pub use error::ProtectError;
use fs_impl::MemFile;
use manifest::{plain_rel, Manifest};
use section::{with_encryption, OpenState, Unlocked};
pub use switch::{switch_version, undo_stopped_switch};

/// The hidden folder of a protected section's sealed files.
pub const SEALED_DIR: &str = ".sealed";
/// The start of a folder's name beside [`SEALED_DIR`] that keeps another version of the section's sealed files,
/// which sync wrote when two devices changed the section before syncing (ADR 0049).
pub const SEALED_CONFLICT: &str = ".sealed-conflict-";

/// The start of a file's name in a kept version's folder that holds the `encryption` header of another key, which
/// opens that version. Sync writes it when two devices each protected the section.
pub const SEALED_HEADER: &str = "header-";

/// The ID of the content key that a section's `encryption` header holds. A header from before beta 16 has none.
pub fn key_id(header: &Value) -> Option<&str> {
    header.get("key_id").and_then(Value::as_str)
}
pub(crate) const MANIFEST: &str = "manifest";
/// The key in `section.json`'s `encryption` header that says the section is open in memory. It is never written.
pub const UNLOCKED: &str = "unlocked";

/// The file system as it is on disk, where protected sections are only ever sealed. Backups copy from it.
pub fn at_rest(fs: &dyn Fs) -> &dyn Fs {
    fs.sealed().map_or(fs, SealedFs::inner)
}

/// Whether a section's folder holds sealed files, also under a name that sync or a stopped switch gave them. A kept
/// version with a key of its own doesn't count: removing protection leaves it beside the plain files. A folder that
/// can't be listed counts as one that does.
pub fn has_sealed_files(fs: &dyn Fs, dir: &Path) -> bool {
    let disk = at_rest(fs);
    let own_key = |name: &str| {
        name.starts_with(SEALED_CONFLICT)
            && disk
                .read_dir(&dir.join(name))
                .is_ok_and(|files| files.iter().any(|f| f.name.starts_with(SEALED_HEADER)))
    };
    disk.read_dir(dir).map_or(true, |all| {
        all.iter()
            .any(|e| e.is_dir && e.name.starts_with(SEALED_DIR) && !own_key(&e.name))
    })
}

/// Whether a section's `encryption` header says it is unlocked in memory.
pub fn is_unlocked(encryption: Option<&Value>) -> bool {
    encryption.is_some_and(|e| e.get(UNLOCKED) == Some(&Value::Bool(true)))
}

pub(super) fn fs_error(kind: FsErrorKind, path: &Path) -> FsError {
    FsError::new(kind, path)
}

/// The unlocked sections and the journals of their pages.
#[derive(Default)]
pub struct Keyring {
    open: RwLock<Vec<Arc<Unlocked>>>,
    journals: Mutex<HashMap<PathBuf, MemFile>>,
    /// The journals of locked sections' pages, by path: the section's folder, and the sealed bytes.
    held: Mutex<HashMap<PathBuf, (PathBuf, Vec<u8>)>>,
}

/// The file system that seals protected sections. Every other path goes straight to the inner file system.
pub struct SealedFs {
    inner: Arc<dyn Fs>,
    keys: Keyring,
    journal_root: PathBuf,
}

/// Whether a section is protected, and whether it is open.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Protection {
    /// A plain section.
    None,
    /// Protected and locked.
    Locked,
    /// Protected and open in memory.
    Unlocked,
}

impl SealedFs {
    /// Wraps `inner`. `journal_root` is the data folder's `journal` folder, where page journals live.
    pub fn new(inner: Arc<dyn Fs>, journal_root: PathBuf) -> SealedFs {
        SealedFs {
            inner,
            keys: Keyring::default(),
            journal_root,
        }
    }

    /// The real file system, which only ever holds sealed bytes of protected sections. Backups copy from it.
    pub fn inner(&self) -> &dyn Fs {
        self.inner.as_ref()
    }

    fn open_list(&self) -> Vec<Arc<Unlocked>> {
        self.keys.open.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn find(&self, dir: &Path) -> Option<Arc<Unlocked>> {
        self.open_list().into_iter().find(|u| u.dir == dir)
    }

    fn journals(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, MemFile>> {
        self.keys.journals.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether the section in `dir` is protected, and open.
    pub fn protection(&self, dir: &Path) -> Protection {
        if self.find(dir).is_some() {
            return Protection::Unlocked;
        }
        match self.public_header(dir) {
            Ok(Some(_)) => Protection::Locked,
            // A `section.json` that can't be read doesn't make the sealed files beside it plain.
            Err(e) if e.kind != FsErrorKind::NotFound && has_sealed_files(self.inner.as_ref(), dir) => {
                Protection::Locked
            }
            _ => Protection::None,
        }
    }

    fn public_header(&self, dir: &Path) -> Result<Option<Value>, FsError> {
        let path = dir.join(SECTION_JSON);
        let bytes = self.inner.read(&path, 4 * 1024 * 1024)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| fs_error(FsErrorKind::Io, &path))?;
        Ok(value.get("encryption").filter(|e| e.is_object()).cloned())
    }

    /// Protects the plain section in `dir` with a password, and leaves it unlocked. The notebook is closed.
    ///
    /// Each file is sealed into `.sealed`, then the public `section.json` is written, which is the moment the
    /// section becomes protected, then the plain files are removed as at an unlock (see `take_in`): one that changed
    /// or arrived since it was read is sealed first. Readable copies (`page.md`, `ink.svg`) and history are dropped,
    /// as spec 5.7 keeps none for encrypted sections. A crash before that moment leaves the section plain; after it,
    /// the plain leftovers are taken in at the next unlock and never read meanwhile. Blobs left behind stay: they are
    /// sealed, and only cost space.
    /// Returns the plain files and folders that are still there, such as a file another program holds open.
    pub fn protect(&self, dir: &Path, section: &str, password: &str) -> Result<Vec<PathBuf>, ProtectError> {
        if self.public_header(dir)?.is_some() {
            return Err(ProtectError::Already);
        }
        let content = crypto::new_key()?;
        let header = crypto::new_header(section, &content, password)?;
        let sealed = dir.join(SEALED_DIR);
        if self.inner.metadata(&sealed).is_ok() {
            self.inner.remove_dir_all(&sealed)?;
        }
        self.inner.create_dir_durable(&sealed)?;
        let unlocked = Arc::new(Unlocked {
            id: section.to_owned(),
            dir: dir.to_path_buf(),
            key: content,
            state: Mutex::new(OpenState {
                header: header.clone(),
                manifest: Manifest::default(),
                unseen: BTreeSet::new(),
            }),
        });
        let mut files = Vec::new();
        self.collect(dir, "", &mut files, &mut unlocked.state().manifest.dirs)?;
        for rel in files {
            let bytes = Zeroizing::new(self.inner.read(&unlocked.path_of(&rel), u64::MAX)?);
            unlocked.write(self.inner.as_ref(), &rel, &bytes, false)?;
        }
        let section_json = self.inner.read(&dir.join(SECTION_JSON), 64 * 1024 * 1024)?;
        // Writing section.json seals the full file and then writes the public one: the commit point.
        unlocked.write(self.inner.as_ref(), SECTION_JSON, &section_json, false)?;
        self.keys
            .open
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .push(unlocked.clone());
        self.take_in(&unlocked);
        let mut left = Vec::new();
        self.readable(dir, true, &mut left);
        Ok(left)
    }

    /// Lists the files to seal, and records the folders.
    fn collect(
        &self,
        dir: &Path,
        rel: &str,
        files: &mut Vec<String>,
        dirs: &mut BTreeSet<String>,
    ) -> Result<(), FsError> {
        for entry in self.inner.read_dir(&if rel.is_empty() {
            dir.to_path_buf()
        } else {
            dir.join(rel)
        })? {
            let name = entry.name.as_str();
            let top = rel.is_empty();
            let page_level = !top && !rel.contains('/');
            let skipped = name.starts_with('~')
                || (top && (name == SEALED_DIR || name == SECTION_JSON))
                || (page_level && matches!(name, "page.md" | "ink.svg" | ".history"));
            if skipped {
                continue;
            }
            let path = if top { name.to_owned() } else { format!("{rel}/{name}") };
            // A name the manifest can't hold stops protecting, rather than losing the file.
            if !plain_rel(&path) {
                return Err(fs_error(FsErrorKind::Unsupported, &dir.join(name)));
            }
            if entry.is_dir {
                dirs.insert(path.clone());
                self.collect(dir, &path, files, dirs)?;
            } else {
                files.push(path);
            }
        }
        Ok(())
    }

    /// Adds the files in a protected section's folder that are still readable to `left`, and the folders that can't
    /// be listed.
    fn readable(&self, path: &Path, top: bool, left: &mut Vec<PathBuf>) {
        let entries = match self.inner.read_dir(path) {
            Ok(entries) => entries,
            Err(e) if e.kind == FsErrorKind::NotFound => return,
            Err(_) => return left.push(path.to_path_buf()),
        };
        for entry in entries {
            let name = entry.name.as_str();
            let sealed = name == SEALED_DIR || (entry.is_dir && name.starts_with(SEALED_CONFLICT));
            if top && (name == SECTION_JSON || sealed) {
                continue;
            }
            let path = path.join(name);
            if entry.is_dir {
                self.readable(&path, false, left);
            } else {
                left.push(path);
            }
        }
    }

    /// The titles of the pages in a protected section's folder that are still readable, such as one another device
    /// changed before it knew about the protection. A page whose title can't be read is listed by its folder's name.
    pub fn readable_pages(&self, dir: &Path) -> Vec<String> {
        let mut left = Vec::new();
        self.readable(dir, true, &mut left);
        let folders: BTreeSet<PathBuf> = left
            .iter()
            .filter_map(|path| path.strip_prefix(dir).ok()?.components().next())
            .map(|first| dir.join(first))
            .collect();
        folders
            .iter()
            .map(|folder| {
                let bytes = self
                    .inner
                    .read(&folder.join(PAGE_JSON), Limits::default().page_json_bytes);
                let title = bytes.ok().and_then(|b| take_in::parse_page(&b)).map(|page| page.title);
                let name = || folder.file_name().unwrap_or_default().to_string_lossy().into_owned();
                title.filter(|t| !t.is_empty()).unwrap_or_else(name)
            })
            .collect()
    }

    fn remove_tree(&self, path: &Path, is_dir: bool) {
        if !is_dir {
            // `remove_dir_all` takes files marked read-only too, and one left here would stay readable.
            let marked = matches!(self.inner.remove_file(path), Err(e) if e.kind == FsErrorKind::ReadOnlyFile);
            if marked && self.inner.clear_read_only(path).is_ok() {
                let _ = self.inner.remove_file(path);
            }
            return;
        }
        if self.inner.remove_dir_all(path).is_ok() {
            return;
        }
        // One file that is held open mustn't keep the others readable.
        for entry in self.inner.read_dir(path).unwrap_or_default() {
            self.remove_tree(&path.join(&entry.name), entry.is_dir);
        }
        let _ = self.inner.remove_dir_all(path);
    }

    /// Opens the protected section in `dir` with a secret, without changing anything: the costly key derivation
    /// and the manifest's check happen here, so a wrong password is known before the notebook closes.
    pub fn prepare_unlock(&self, dir: &Path, section: &str, secret: Secret<'_>) -> Result<Prepared, ProtectError> {
        let header = match self.public_header(dir) {
            Err(e) if e.kind == FsErrorKind::Io => return Err(ProtectError::Damaged),
            header => header?.ok_or(ProtectError::NotProtected)?,
        };
        let key = crypto::open_slot(section, &header, secret)?;
        let path = dir.join(SEALED_DIR).join(MANIFEST);
        let bytes = self.inner.read(&path, 256 * 1024 * 1024)?;
        let plain = crypto::open(&key, &crypto::aad(section, MANIFEST), &bytes).map_err(|_| ProtectError::Damaged)?;
        let manifest = Manifest::from_json(&plain).ok_or(ProtectError::Damaged)?;
        Ok(Prepared(Arc::new(Unlocked {
            id: section.to_owned(),
            dir: dir.to_path_buf(),
            key,
            state: Mutex::new(OpenState {
                header,
                manifest,
                unseen: BTreeSet::new(),
            }),
        })))
    }

    /// Unlocks a prepared section, once its notebook is closed. What is plain in its folder is taken in and
    /// removed first (see `take_in`). If the manifest on disk can't be read, the folder stays as it is. Blobs
    /// the manifest doesn't name stay too: a sync tool may bring a newer manifest that names them.
    pub fn install(&self, prepared: Prepared) {
        let unlocked = prepared.0;
        if self.find(&unlocked.dir).is_some() {
            return;
        }
        if unlocked.refresh(self.inner.as_ref(), &mut unlocked.state()).is_ok() {
            self.take_in(&unlocked);
        }
        self.take_back(&unlocked);
        self.keys
            .open
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .push(unlocked);
    }

    /// Unlocks the protected section in `dir`. The notebook is closed.
    pub fn unlock(&self, dir: &Path, section: &str, secret: Secret<'_>) -> Result<(), ProtectError> {
        if self.find(dir).is_none() {
            let prepared = self.prepare_unlock(dir, section, secret)?;
            self.install(prepared);
        }
        Ok(())
    }

    /// Locks the section in `dir`: its key leaves memory, and its pages' journals are sealed.
    pub fn lock(&self, dir: &Path) {
        let gone: Vec<Arc<Unlocked>> = {
            let mut open = self.keys.open.write().unwrap_or_else(PoisonError::into_inner);
            let (gone, kept) = open.drain(..).partition(|u| u.dir == dir);
            *open = kept;
            gone
        };
        self.put_away(&gone);
    }

    /// Locks every section inside `root`, as when its notebook closes. Returns how many were open.
    pub fn lock_under(&self, root: &Path) -> usize {
        let gone: Vec<Arc<Unlocked>> = {
            let mut open = self.keys.open.write().unwrap_or_else(PoisonError::into_inner);
            let (gone, kept) = open.drain(..).partition(|u| u.dir.starts_with(root));
            *open = kept;
            gone
        };
        self.put_away(&gone);
        gone.len()
    }

    /// Locks every section.
    pub fn lock_all(&self) -> usize {
        let gone: Vec<Arc<Unlocked>> = self
            .keys
            .open
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .drain(..)
            .collect();
        self.put_away(&gone);
        gone.len()
    }

    /// The unlocked sections inside `root`, to unlock again after their notebook closes and opens.
    pub fn keep_under(&self, root: &Path) -> Vec<Prepared> {
        self.open_list()
            .into_iter()
            .filter(|u| u.dir.starts_with(root))
            .map(Prepared)
            .collect()
    }

    /// The folders of the unlocked sections.
    pub fn unlocked(&self) -> Vec<PathBuf> {
        self.open_list().iter().map(|u| u.dir.clone()).collect()
    }

    fn held(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, (PathBuf, Vec<u8>)>> {
        self.keys.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes the journals of locked sections' pages out of the journal map. What they still hold, such as edits
    /// that couldn't be saved, stays in memory sealed under the section's key, and never reaches the disk.
    fn put_away(&self, gone: &[Arc<Unlocked>]) {
        for section in gone {
            let pages: Vec<String> = section.pages().iter().map(ToString::to_string).collect();
            let mut held = self.held();
            self.journals().retain(|path, file| {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                if !pages.iter().any(|p| name.starts_with(p.as_str())) {
                    return true;
                }
                if let Ok(sealed) = crypto::seal(&section.key, &crypto::aad(&section.id, name), &file.bytes()) {
                    held.insert(path.clone(), (section.dir.clone(), sealed));
                }
                false
            });
        }
    }

    /// Opens the journals that locking the section put away, for recovery to read.
    fn take_back(&self, section: &Unlocked) {
        self.held().retain(|path, (dir, sealed)| {
            if *dir != section.dir {
                return true;
            }
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let Ok(plain) = crypto::open(&section.key, &crypto::aad(&section.id, name), sealed) else {
                return true;
            };
            self.journals()
                .insert(path.clone(), MemFile(Arc::new(Mutex::new(plain))));
            false
        });
    }

    /// Fails when a version of the unlocked section that sync kept opens only with its key, which is in no other file:
    /// one without a header of its own, or one that the key opens.
    pub fn check_no_version_needs_key(&self, dir: &Path) -> Result<(), ProtectError> {
        let open = self.find(dir).ok_or(ProtectError::Locked)?;
        let versions = self.inner.read_dir(dir)?;
        for version in versions
            .iter()
            .filter(|e| e.is_dir && e.name.starts_with(SEALED_CONFLICT))
        {
            let version = dir.join(&version.name);
            let files = self.inner.read_dir(&version)?;
            let opens = || {
                let sealed = self.inner.read(&version.join(MANIFEST), 256 * 1024 * 1024);
                // One that can't be read now may need the key too.
                sealed.map_or(true, |bytes| {
                    crypto::open(&open.key, &crypto::aad(&open.id, MANIFEST), &bytes).is_ok()
                })
            };
            if !files.iter().any(|f| f.name.starts_with(SEALED_HEADER)) || opens() {
                return Err(ProtectError::OtherVersion);
            }
        }
        Ok(())
    }

    /// The files of the unlocked section that only its pages' history uses: the versions, and the ink and assets that
    /// nothing else refers to.
    fn history_files(&self, open: &Unlocked, files: &[String]) -> Result<BTreeSet<String>, ProtectError> {
        let mut found: BTreeSet<String> = files
            .iter()
            .filter(|rel| rel.split('/').nth(1) == Some(HISTORY_DIR))
            .cloned()
            .collect();
        let pages: BTreeSet<&str> = files
            .iter()
            .filter_map(|rel| rel.split_once('/'))
            .map(|(page, _)| page)
            .collect();
        for page in pages {
            let page_files = PageFiles {
                fs: self,
                codec: &CanonicalCodec,
                dir: &open.path_of(page),
            };
            let unused = gc::without_history(&page_files)?;
            found.extend(unused.into_iter().map(|name| format!("{page}/{name}")));
        }
        Ok(found)
    }

    /// Writes the unlocked section in `dir` back as plain files and forgets its key. The notebook is closed. Without
    /// `keep_history`, the pages' history, with the ink and assets that only it uses, is never written and goes with
    /// the sealed files.
    pub fn unprotect(&self, dir: &Path, keep_history: bool) -> Result<(), ProtectError> {
        let open = self.find(dir).ok_or(ProtectError::Locked)?;
        self.check_no_version_needs_key(dir)?;
        let before = {
            let mut st = open.state();
            open.refresh(self.inner.as_ref(), &mut st)?;
            st.manifest.clone()
        };
        let mut dirs: Vec<String> = before.dirs.iter().cloned().collect();
        let mut files: Vec<String> = before.files.keys().cloned().collect();
        if !keep_history {
            let left_out = self.history_files(&open, &files)?;
            dirs.retain(|rel| rel.split('/').nth(1) != Some(HISTORY_DIR));
            files.retain(|rel| !left_out.contains(rel));
        }
        let mut made = Vec::new();
        if let Err(error) = self.write_plain(&open, &before, (&dirs, &files), &mut made) {
            // Still protected, so what this wrote mustn't stay readable.
            if matches!(self.public_header(dir), Ok(Some(_))) {
                for (path, is_dir) in made.iter().rev() {
                    // A folder goes only once empty: it may hold the copy `keep_plain` made.
                    if *is_dir {
                        self.remove_if_empty(path);
                    } else {
                        let _ = self.inner.remove_file(path);
                    }
                }
            }
            return Err(error);
        }
        self.lock(dir);
        let _ = self.inner.remove_dir_all(&dir.join(SEALED_DIR));
        Ok(())
    }

    /// Writes the section's files back as plain ones and reads each back, `section.json` last, which ends the
    /// protection. Fails before that when sync changed the sealed files since `before`, which would go unseen with
    /// them. Records in `made` each file and folder that wasn't there before, and whether it is a folder.
    fn write_plain(
        &self,
        open: &Unlocked,
        before: &Manifest,
        (dirs, files): (&[String], &[String]),
        made: &mut Vec<(PathBuf, bool)>,
    ) -> Result<(), ProtectError> {
        for rel in dirs {
            let path = open.path_of(rel);
            match self.inner.create_dir_durable(&path) {
                Ok(_) => made.push((path, true)),
                Err(e) if e.kind == FsErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
        }
        for rel in files.iter().filter(|r| r.as_str() != SECTION_JSON) {
            let bytes = open.read(self.inner.as_ref(), rel)?;
            let path = open.path_of(rel);
            match self.inner.read(&path, u64::MAX) {
                Err(e) if e.kind == FsErrorKind::NotFound => made.push((path.clone(), false)),
                Err(e) => return Err(e.into()),
                // A plain file that wasn't taken in, such as a page still arriving, is kept beside this one.
                Ok(theirs) if theirs != *bytes.as_slice() => self.keep_plain(open, rel, &theirs)?,
                Ok(_) => {}
            }
            self.inner.replace_durable(&path, &bytes)?;
            if self.inner.read(&path, u64::MAX)? != *bytes.as_slice() {
                return Err(fs_error(FsErrorKind::Io, &path).into());
            }
        }
        let stored = open.read(self.inner.as_ref(), SECTION_JSON)?;
        let mut st = open.state();
        open.refresh(self.inner.as_ref(), &mut st)?;
        if st.manifest != *before {
            return Err(fs_error(FsErrorKind::Io, &open.sealed_dir()).into());
        }
        drop(st);
        self.inner
            .replace_durable(&open.path_of(SECTION_JSON), &with_encryption(&stored, None))?;
        Ok(())
    }

    /// Adds or replaces the unlocked section's slot of the secret's kind. `salt` is the Hello challenge.
    pub fn set_slot(
        &self,
        dir: &Path,
        secret: Secret<'_>,
        salt: Option<[u8; crypto::SALT]>,
    ) -> Result<(), ProtectError> {
        let open = self.find(dir).ok_or(ProtectError::Locked)?;
        let slot = crypto::make_slot(&open.id, &open.key, secret, salt)?;
        self.rewrite_header(&open, |header| crypto::with_slot(header, slot))
    }

    /// Removes the unlocked section's slot of `kind`. The password slot always stays.
    pub fn remove_slot(&self, dir: &Path, kind: &str) -> Result<(), ProtectError> {
        if kind == "password" {
            return Err(ProtectError::NoSlot);
        }
        let open = self.find(dir).ok_or(ProtectError::Locked)?;
        self.rewrite_header(&open, |header| crypto::without_slot(header, kind))
    }

    fn rewrite_header(&self, open: &Arc<Unlocked>, edit: impl FnOnce(&Value) -> Value) -> Result<(), ProtectError> {
        // Before the edit, so that it starts from a header another device may have brought.
        open.refresh(self.inner.as_ref(), &mut open.state())?;
        let before = open.state().header.clone();
        let done = self.put_header(open, edit(&before));
        if done.is_err() {
            // The write may have reached one of the two files, and the person is told that nothing changed.
            let _ = self.put_header(open, before.clone());
            open.state().header = before;
        }
        done.map_err(Into::into)
    }

    fn put_header(&self, open: &Unlocked, header: Value) -> Result<(), FsError> {
        let inner = self.inner.as_ref();
        open.refresh(inner, &mut open.state())?;
        let stored = open.read(inner, SECTION_JSON)?;
        open.write_with(inner, SECTION_JSON, &stored, false, Some(header))
            .map(|_| ())
    }

    /// The challenge of the section's Hello slot, if it has one.
    pub fn hello_challenge(&self, dir: &Path) -> Option<Vec<u8>> {
        if let Some(open) = self.find(dir) {
            return crypto::hello_challenge(&open.state().header);
        }
        crypto::hello_challenge(&self.public_header(dir).ok()??)
    }

    /// The pages of unlocked sections.
    pub fn unlocked_pages(&self) -> Vec<PageId> {
        self.open_list().iter().flat_map(|u| u.pages()).collect()
    }
}

/// A section whose secret was right, ready to unlock once its notebook closes.
pub struct Prepared(Arc<Unlocked>);

impl Prepared {
    /// The section's folder.
    pub fn dir(&self) -> &Path {
        &self.0.dir
    }
}
