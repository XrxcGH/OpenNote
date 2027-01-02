//! Takes into a protected section's sealed files what is plain in its folder and not in them yet, such as a page
//! another device added or edited before it learned that the section was protected. A plain file goes only once
//! the sealed files hold it, so what can't be taken in stays where it is.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::manifest::plain_rel;
use super::section::{conflicted_name, Unlocked};
use super::{crypto, fs_error, SealedFs, SEALED_CONFLICT, SEALED_DIR};
use crate::error::{FsError, FsErrorKind};
use crate::format::page_json::read_page;
use crate::format::tree_json::{read_section, write_section};
use crate::id::PageId;
use crate::limits::Limits;
use crate::model::{JsonMap, Page, PageEntry, SectionFile};
use crate::order::OrderKey;
use crate::store::layout::{
    PartialFolder, ASSETS_DIR, CONFLICTS_DIR, HISTORY_DIR, INK_DIR, INK_SVG, PAGE_JSON, PAGE_MD, SECTION_JSON,
};

fn damaged(path: &Path) -> FsError {
    fs_error(FsErrorKind::Io, path)
}

fn parse_page(bytes: &[u8]) -> Option<Page> {
    read_page(bytes, &Limits::default()).ok().map(|read| read.page)
}

/// The digest of each plain file as it was when the sealed files were found to hold it or took it in.
type Taken = BTreeMap<String, [u8; 32]>;

fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

/// A name for another version of `rel`, the same for the same bytes, so that trying again adds nothing.
fn other_name(rel: &str, bytes: &[u8]) -> String {
    conflicted_name(rel, &crypto::hex(digest(bytes).get(..4).unwrap_or_default()))
}

impl SealedFs {
    /// Takes in and removes the plain entries of an unlocked section's folder. An entry that fails stays as it
    /// is, and the next unlock tries again.
    pub(super) fn take_in(&self, open: &Unlocked) {
        // A rename another device made to the public file, which sync merged, is kept.
        let _ = self.adopt_public(open);
        let Ok(entries) = self.inner.read_dir(&open.dir) else {
            return;
        };
        for entry in entries {
            let name = entry.name.as_str();
            let temporary = name.starts_with('~');
            let sealed = name == SEALED_DIR || (entry.is_dir && name.starts_with(SEALED_CONFLICT));
            // A half-finished copy or move holds a page's text, and may be its only copy, so it is sealed like a page
            // folder, under its own name. Any other `~` folder stays.
            let partial = matches!(
                PartialFolder::parse(name),
                Some(PartialFolder::Copying(_) | PartialFolder::Moving(_))
            );
            if name == SECTION_JSON || sealed || (temporary && entry.is_dir && !partial) {
                continue;
            }
            if temporary && !entry.is_dir {
                let _ = self.inner.remove_file(&open.dir.join(name));
                continue;
            }
            let _ = self.take_entry(open, name, entry.is_dir);
        }
    }

    fn take_entry(&self, open: &Unlocked, name: &str, is_dir: bool) -> Result<(), FsError> {
        if !plain_rel(name) {
            return Err(fs_error(FsErrorKind::Unsupported, &open.dir.join(name)));
        }
        let (mut files, mut dirs) = (Vec::new(), BTreeSet::new());
        if is_dir {
            dirs.insert(name.to_owned());
            self.collect(&open.dir, name, &mut files, &mut dirs)?;
        } else {
            files.push(name.to_owned());
        }
        // Files that are all sealed as they are, such as leftovers of protecting, only need removing.
        let mut taken = Taken::new();
        let leftover = files.iter().all(|rel| {
            let plain = self.inner.read(&open.path_of(rel), u64::MAX);
            plain.is_ok_and(|bytes| {
                taken.insert(rel.clone(), digest(&bytes));
                self.holds(open, rel, &bytes)
            })
        });
        if !leftover {
            match PageId::parse(name) {
                Ok(page) if is_dir => self.take_page(open, page, name, &files, &dirs, &mut taken)?,
                _ => self.seal_files(open, &files, &dirs, None, &mut taken)?,
            }
        }
        self.clear(open, name, is_dir, &taken, &dirs);
        Ok(())
    }

    /// Seals one page folder. A new page is listed before its `page.json` is sealed, so a failure in between
    /// leaves it to be taken in again. Another revision of a sealed page becomes its conflict copy.
    fn take_page(
        &self,
        open: &Unlocked,
        id: PageId,
        name: &str,
        files: &[String],
        dirs: &BTreeSet<String>,
        taken: &mut Taken,
    ) -> Result<(), FsError> {
        let page_rel = format!("{name}/{PAGE_JSON}");
        if !files.contains(&page_rel) {
            return self.take_loose(open, name, files, dirs, taken);
        }
        let path = open.path_of(&page_rel);
        let bytes = self.inner.read(&path, u64::MAX)?;
        taken.insert(page_rel.clone(), digest(&bytes));
        let page = parse_page(&bytes).ok_or_else(|| damaged(&path))?;
        let sealed = if self.has(open, &page_rel) {
            let theirs = open.read(self.inner.as_ref(), &page_rel)?;
            Some(parse_page(&theirs).ok_or_else(|| damaged(&path))?.revision)
        } else {
            None
        };
        let revision = page.revision.id;
        // The sealed page is this save or a later one, so what this one lists no longer matters.
        let older = sealed
            .as_ref()
            .is_some_and(|s| s.id == revision || s.ancestors.contains(&revision));
        if !older {
            self.complete(open, name, &page)?;
        }
        self.seal_files(open, files, dirs, Some(&page_rel), taken)?;
        match sealed {
            None => {
                self.list_page(open, id, &page)?;
                self.put(open, &page_rel, &bytes)
            }
            Some(_) if older => Ok(()),
            Some(_) => {
                let conflicts = format!("{name}/{CONFLICTS_DIR}");
                self.make_dirs(open, &BTreeSet::from([conflicts.clone()]))?;
                self.put(open, &format!("{conflicts}/{revision}.json"), &bytes)
            }
        }
    }

    /// Seals the ink and assets of a page folder that has no `page.json`: what the page no longer lists, or a page
    /// still on its way. Beside a sealed page, each file it doesn't have gets another name, which tidying the page
    /// never deletes, and [`Self::own_name`] gives it its own name back once a `page.json` that lists it arrives.
    fn take_loose(
        &self,
        open: &Unlocked,
        name: &str,
        files: &[String],
        dirs: &BTreeSet<String>,
        taken: &mut Taken,
    ) -> Result<(), FsError> {
        let folders = [INK_DIR, ASSETS_DIR].map(|dir| format!("{name}/{dir}/"));
        if !files.iter().all(|rel| folders.iter().any(|f| rel.starts_with(f))) {
            return Err(fs_error(FsErrorKind::NotFound, &open.path_of(name)));
        }
        let page = self.has(open, &format!("{name}/{PAGE_JSON}"));
        self.make_dirs(open, dirs)?;
        for rel in files {
            let bytes = self.inner.read(&open.path_of(rel), u64::MAX)?;
            if page && !self.has(open, rel) {
                self.put(open, &other_name(rel, &bytes), &bytes)?;
            } else {
                self.put(open, rel, &bytes)?;
            }
            taken.insert(rel.clone(), digest(&bytes));
        }
        Ok(())
    }

    /// Seals under its own name a file that [`Self::take_loose`] sealed under another. Returns its length.
    fn own_name(&self, open: &Unlocked, rel: &str, len: u64) -> Result<usize, FsError> {
        let name = conflicted_name(rel, "*");
        let (start, end) = name.split_once('*').unwrap_or((rel, ""));
        let other = open
            .state()
            .manifest
            .files
            .iter()
            .find(|(path, e)| e.len == len && path.starts_with(start) && path.ends_with(end))
            .map(|(path, _)| path.clone())
            .ok_or_else(|| fs_error(FsErrorKind::NotFound, &open.path_of(rel)))?;
        let bytes = open.read(self.inner.as_ref(), &other)?;
        self.put(open, rel, &bytes)?;
        Ok(bytes.len())
    }

    /// Fails unless every ink segment and asset the page lists is whole. It may be sealed already.
    fn complete(&self, open: &Unlocked, name: &str, page: &Page) -> Result<(), FsError> {
        let ink = page.ink.segments().iter();
        let ink = ink.map(|s| (format!("{name}/{INK_DIR}/{}.onk", s.id), s.bytes));
        let assets = page.assets.values();
        let assets = assets.map(|a| (format!("{name}/{ASSETS_DIR}/{}", a.file), a.bytes));
        for (rel, len) in ink.chain(assets) {
            let path = open.path_of(&rel);
            let found = match self.inner.read(&path, u64::MAX) {
                Ok(bytes) => bytes.len(),
                Err(e) if e.kind == FsErrorKind::NotFound && self.has(open, &rel) => {
                    open.read(self.inner.as_ref(), &rel)?.len()
                }
                Err(e) if e.kind == FsErrorKind::NotFound => self.own_name(open, &rel, len)?,
                Err(e) => return Err(e),
            };
            if u64::try_from(found).ok() != Some(len) {
                return Err(damaged(&path));
            }
        }
        Ok(())
    }

    fn has(&self, open: &Unlocked, rel: &str) -> bool {
        open.state().manifest.files.contains_key(rel)
    }

    /// Whether the sealed file `rel` can be read and is exactly `bytes`.
    fn holds(&self, open: &Unlocked, rel: &str, bytes: &[u8]) -> bool {
        self.has(open, rel)
            && open
                .read(self.inner.as_ref(), rel)
                .is_ok_and(|sealed| sealed.as_slice() == bytes)
    }

    fn make_dirs(&self, open: &Unlocked, dirs: &BTreeSet<String>) -> Result<(), FsError> {
        if open.state().manifest.dirs.is_superset(dirs) {
            return Ok(());
        }
        let added = open.change(self.inner.as_ref(), &open.dir, |m| {
            m.dirs.extend(dirs.iter().cloned());
            Ok(Vec::new())
        });
        added.map(|_| ())
    }

    fn seal_files(
        &self,
        open: &Unlocked,
        files: &[String],
        dirs: &BTreeSet<String>,
        except: Option<&str>,
        taken: &mut Taken,
    ) -> Result<(), FsError> {
        self.make_dirs(open, dirs)?;
        for rel in files.iter().filter(|r| Some(r.as_str()) != except) {
            let bytes = self.inner.read(&open.path_of(rel), u64::MAX)?;
            self.put(open, rel, &bytes)?;
            taken.insert(rel.clone(), digest(&bytes));
        }
        Ok(())
    }

    /// Seals `bytes` as `rel`, or under another name when a different file is there. A sealed file that can't
    /// be read, such as one still arriving, is an error and is never written over.
    fn put(&self, open: &Unlocked, rel: &str, bytes: &[u8]) -> Result<(), FsError> {
        let mut rel = rel.to_owned();
        if self.has(open, &rel) {
            if open.read(self.inner.as_ref(), &rel)?.as_slice() == bytes {
                return Ok(());
            }
            rel = other_name(&rel, bytes);
            if self.holds(open, &rel, bytes) {
                return Ok(());
            }
        }
        open.write(self.inner.as_ref(), &rel, bytes, false).map(|_| ())
    }

    fn sealed_section(&self, open: &Unlocked) -> Result<SectionFile, FsError> {
        let bytes = open.read(self.inner.as_ref(), SECTION_JSON)?;
        read_section(&bytes, &Limits::default()).map_err(|_| damaged(&open.path_of(SECTION_JSON)))
    }

    fn write_sealed_section(&self, open: &Unlocked, file: &SectionFile) -> Result<(), FsError> {
        let bytes = write_section(file);
        open.write(self.inner.as_ref(), SECTION_JSON, &bytes, false).map(|_| ())
    }

    /// Adds a page to the sealed page list, last.
    fn list_page(&self, open: &Unlocked, id: PageId, page: &Page) -> Result<(), FsError> {
        let mut file = self.sealed_section(open)?;
        if file.pages.iter().any(|e| e.id == id) {
            return Ok(());
        }
        let last = file.pages.iter().map(|e| &e.order).max();
        let order = OrderKey::between(last, None)
            .or_else(|_| OrderKey::parse("a0"))
            .map_err(|_| damaged(&open.path_of(SECTION_JSON)))?;
        file.pages.push(PageEntry {
            id,
            title: page.title.clone(),
            parent: None,
            order,
            pinned: false,
            color: None,
            changed: page.modified,
            moving: None,
            extra: JsonMap::new(),
        });
        self.write_sealed_section(open, &file)
    }

    /// Takes the section's own fields from the public `section.json` when they changed later than the sealed ones.
    fn adopt_public(&self, open: &Unlocked) -> Result<(), FsError> {
        let path = open.dir.join(SECTION_JSON);
        let bytes = self.inner.read(&path, 4 * 1024 * 1024)?;
        let public = read_section(&bytes, &Limits::default()).map_err(|_| damaged(&path))?;
        let mut sealed = self.sealed_section(open)?;
        if public.changed <= sealed.changed {
            return Ok(());
        }
        sealed.title = public.title;
        sealed.color = public.color;
        sealed.group = public.group;
        sealed.order = public.order;
        sealed.changed = public.changed;
        self.write_sealed_section(open, &sealed)
    }

    /// Removes what was taken in, file by file, so that a file that arrived or changed meanwhile stays. `page.json`
    /// goes last and only if none changed, so that what stays behind is still taken as a page next time. One that is
    /// only held open is sealed already, and doesn't keep the page readable.
    fn clear(&self, open: &Unlocked, name: &str, is_dir: bool, taken: &Taken, dirs: &BTreeSet<String>) {
        let page_rel = format!("{name}/{PAGE_JSON}");
        let mut unchanged = true;
        for (rel, sealed) in taken.iter().filter(|(r, _)| **r != page_rel) {
            unchanged &= self.remove_taken(&open.path_of(rel), sealed);
        }
        if is_dir {
            // Readable copies and history, which a protected section keeps none of (spec 5.7).
            let page = open.dir.join(name);
            self.remove_tree(&page.join(PAGE_MD), false);
            self.remove_tree(&page.join(INK_SVG), false);
            self.remove_tree(&page.join(HISTORY_DIR), true);
        }
        if let Some(sealed) = taken.get(&page_rel).filter(|_| unchanged) {
            self.remove_taken(&open.path_of(&page_rel), sealed);
        }
        for dir in dirs.iter().rev() {
            self.remove_if_empty(&open.path_of(dir));
        }
    }

    /// Removes a plain file only while it is still what was taken in: a sync tool may have replaced it since. Returns
    /// whether it was.
    fn remove_taken(&self, path: &Path, sealed: &[u8; 32]) -> bool {
        match self.inner.read(path, u64::MAX) {
            Ok(bytes) if digest(&bytes) == *sealed => {
                self.remove_tree(path, false);
                true
            }
            read => read.is_err_and(|e| e.kind == FsErrorKind::NotFound),
        }
    }

    pub(super) fn remove_if_empty(&self, dir: &Path) {
        let empty = self
            .inner
            .read_dir(dir)
            .is_ok_and(|e| e.iter().all(|e| !e.is_dir && e.name.starts_with('~')));
        if empty {
            let _ = self.inner.remove_dir_all(dir);
        }
    }

    /// Keeps a plain file that removing protection is about to write over: a page's in its `.conflicts/`, and
    /// any other beside itself.
    pub(super) fn keep_plain(&self, open: &Unlocked, rel: &str, bytes: &[u8]) -> Result<(), FsError> {
        let page = rel
            .strip_suffix(PAGE_JSON)
            .and_then(|dir| Some((dir, parse_page(bytes)?)));
        let mut path: PathBuf = match &page {
            Some((dir, page)) => {
                let conflicts = open.path_of(&format!("{dir}{CONFLICTS_DIR}"));
                match self.inner.create_dir_durable(&conflicts) {
                    Err(e) if e.kind != FsErrorKind::AlreadyExists => return Err(e),
                    _ => conflicts.join(format!("{}.json", page.revision.id)),
                }
            }
            None => open.path_of(&other_name(rel, bytes)),
        };
        if self.inner.read(&path, u64::MAX).is_ok_and(|there| there != bytes) {
            path = open.path_of(&other_name(rel, bytes));
        }
        self.inner.replace_durable(&path, bytes).map(|_| ())
    }
}
