//! One unlocked protected section: its key, header, and manifest, and how its files are read and sealed.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde_json::Value;
use zeroize::Zeroizing;

use super::crypto::{self, Key};
use super::manifest::{parent_rel, Entry, Manifest};
use super::{fs_error, MANIFEST, SEALED_DIR, UNLOCKED};
use crate::error::{FsError, FsErrorKind};
use crate::id::{PageId, RevisionId};
use crate::store::fs::{Committed, DirEntry, Durability, FileStamp, Fs};
use crate::store::layout::{CONFLICTS_DIR, PAGE_JSON, SECTION_JSON};

/// One unlocked section.
pub(super) struct Unlocked {
    pub(super) id: String,
    pub(super) dir: PathBuf,
    pub(super) key: Key,
    pub(super) state: Mutex<OpenState>,
}

pub(super) struct OpenState {
    pub(super) header: Value,
    pub(super) manifest: Manifest,
    /// The files a manifest from disk changed that haven't been read since. Writing over one keeps it too.
    pub(super) unseen: BTreeSet<String>,
}

impl Unlocked {
    pub(super) fn state(&self) -> std::sync::MutexGuard<'_, OpenState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn sealed_dir(&self) -> PathBuf {
        self.dir.join(SEALED_DIR)
    }

    pub(super) fn blob_path(&self, blob: &str) -> PathBuf {
        self.sealed_dir().join(blob)
    }

    pub(super) fn path_of(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .filter(|p| !p.is_empty())
            .fold(self.dir.clone(), |p, part| p.join(part))
    }

    pub(super) fn write_manifest(&self, inner: &dyn Fs, manifest: &Manifest) -> Result<Committed, FsError> {
        let path = self.sealed_dir().join(MANIFEST);
        let sealed = crypto::seal(&self.key, &crypto::aad(&self.id, MANIFEST), &manifest.to_json())
            .map_err(|_| fs_error(FsErrorKind::Io, &path))?;
        inner.replace_durable(&path, &sealed)
    }

    pub(super) fn read_blob(&self, inner: &dyn Fs, rel: &str, entry: &Entry) -> Result<Zeroizing<Vec<u8>>, FsError> {
        let path = self.blob_path(&entry.blob);
        let bytes = inner.read(&path, entry.len.saturating_add(64))?;
        crypto::open(&self.key, &crypto::aad(&self.id, &entry.blob), &bytes)
            .map_err(|_| fs_error(FsErrorKind::Io, &self.path_of(rel)))
    }

    /// Takes the manifest on disk, which a sync tool may have replaced with another device's since this section
    /// last read or wrote it. Writing over it unread would drop that device's files, so every change starts here.
    pub(super) fn refresh(&self, inner: &dyn Fs, st: &mut OpenState) -> Result<(), FsError> {
        let path = self.sealed_dir().join(MANIFEST);
        let sealed = match inner.read(&path, 256 * 1024 * 1024) {
            Ok(sealed) => sealed,
            // No file was written yet: the section is being protected.
            Err(e) if e.kind == FsErrorKind::NotFound && st.manifest.tick == 0 => return Ok(()),
            Err(e) => return Err(e),
        };
        let damaged = || fs_error(FsErrorKind::Io, &path);
        let plain = crypto::open(&self.key, &crypto::aad(&self.id, MANIFEST), &sealed).map_err(|_| damaged())?;
        let disk = Manifest::from_json(&plain).ok_or_else(damaged)?;
        if disk == st.manifest {
            return Ok(());
        }
        for (rel, entry) in &disk.files {
            if st.manifest.files.get(rel) == Some(entry) {
                continue;
            }
            st.unseen.insert(rel.clone());
            // Another device's password change or Hello slot: the next section.json write must not undo it.
            if rel == SECTION_JSON {
                let bytes = self.read_blob(inner, rel, entry).ok();
                if let Some(header) = bytes.and_then(|b| header_of(&b)) {
                    st.header = header;
                }
            }
        }
        st.unseen.retain(|rel| disk.files.contains_key(rel));
        st.manifest = disk;
        Ok(())
    }

    /// Keeps `theirs`, the version of `rel` that a write replaces without having read it, as another file: a
    /// page's in its `.conflicts/`, as other versions of pages are, and any other file beside itself.
    fn keep_other(&self, inner: &dyn Fs, next: &mut Manifest, rel: &str, theirs: &Entry, ours: &[u8]) {
        let bytes = self.read_blob(inner, rel, theirs).ok();
        if bytes.as_ref().is_some_and(|b| b.as_slice() == ours) {
            return;
        }
        let dir = parent_rel(rel);
        let name = rel.rsplit_once('/').map_or(rel, |(_, name)| name);
        let revision = bytes.filter(|_| name == PAGE_JSON).and_then(|b| revision_of(&b));
        let other = if let Some(revision) = revision {
            let conflicts = format!("{dir}/{CONFLICTS_DIR}");
            next.dirs.insert(conflicts.clone());
            format!("{conflicts}/{revision}.json")
        } else {
            conflicted_name(rel, theirs.blob.get(..8).unwrap_or(&theirs.blob))
        };
        next.files.entry(other).or_insert_with(|| theirs.clone());
    }

    pub(super) fn read(&self, inner: &dyn Fs, rel: &str) -> Result<Zeroizing<Vec<u8>>, FsError> {
        let entry = self
            .state()
            .manifest
            .files
            .get(rel)
            .cloned()
            .ok_or_else(|| fs_error(FsErrorKind::NotFound, &self.path_of(rel)))?;
        let bytes = self.read_blob(inner, rel, &entry)?;
        self.state().unseen.remove(rel);
        if rel == SECTION_JSON {
            let header = self.state().header.clone();
            return Ok(Zeroizing::new(with_encryption(&bytes, Some(unlocked_header(&header)))));
        }
        Ok(bytes)
    }

    /// Seals `bytes` as the file `rel`, then records it in the manifest. The old blob goes last, so a crash at
    /// any step leaves either file whole. A version of `rel` from another device that was never read stays, in the
    /// same manifest write.
    pub(super) fn write(
        &self,
        inner: &dyn Fs,
        rel: &str,
        bytes: &[u8],
        create_new: bool,
    ) -> Result<Committed, FsError> {
        self.write_with(inner, rel, bytes, create_new, None)
    }

    /// [`Unlocked::write`], and for `section.json` with `header` in place of the section's own. The section takes it
    /// only once both the sealed file and the public one hold it, so a write that fails changes no key in memory.
    pub(super) fn write_with(
        &self,
        inner: &dyn Fs,
        rel: &str,
        bytes: &[u8],
        create_new: bool,
        header: Option<Value>,
    ) -> Result<Committed, FsError> {
        let path = self.path_of(rel);
        let mut st = self.state();
        self.refresh(inner, &mut st)?;
        let header = header.unwrap_or_else(|| st.header.clone());
        if !st.manifest.dir_exists(parent_rel(rel)) {
            return Err(fs_error(FsErrorKind::NotFound, &path));
        }
        if st.manifest.dirs.contains(rel) {
            return Err(fs_error(FsErrorKind::AlreadyExists, &path));
        }
        let stored = if rel == SECTION_JSON {
            // The header in memory is the one that counts: the core's copy may predate a new key slot.
            Zeroizing::new(with_encryption(bytes, Some(header.clone())))
        } else {
            Zeroizing::new(bytes.to_vec())
        };
        if create_new {
            if let Some(entry) = st.manifest.files.get(rel).cloned() {
                drop(st);
                let same = self.read_blob(inner, rel, &entry)?.as_slice() == stored.as_slice();
                return if same {
                    Ok(Committed {
                        durability: Durability::Confirmed,
                        stamp: stamp(&entry),
                    })
                } else {
                    Err(fs_error(FsErrorKind::AlreadyExists, &path))
                };
            }
        }
        let blob = crypto::hex(&crypto::random::<16>().map_err(|_| fs_error(FsErrorKind::Io, &path))?);
        let sealed = crypto::seal(&self.key, &crypto::aad(&self.id, &blob), &stored)
            .map_err(|_| fs_error(FsErrorKind::Io, &path))?;
        let made = inner.create_durable(&self.blob_path(&blob), &sealed)?;
        let mut next = st.manifest.clone();
        next.tick = next.tick.saturating_add(1);
        let entry = Entry {
            blob,
            len: u64::try_from(stored.len()).unwrap_or(u64::MAX),
            modified: next.tick,
        };
        let old = next.files.insert(rel.to_owned(), entry.clone());
        if let Some(theirs) = old.as_ref().filter(|_| st.unseen.contains(rel)) {
            self.keep_other(inner, &mut next, rel, theirs, &stored);
        }
        // A kept version still names the old blob.
        let old = old.filter(|o| !next.files.values().any(|e| e.blob == o.blob));
        // A failed write may still have replaced the manifest, so the new blob stays; unnamed, it only costs space.
        self.write_manifest(inner, &next)?;
        st.manifest = next;
        st.unseen.remove(rel);
        if rel == SECTION_JSON {
            inner.replace_durable(&self.dir.join(SECTION_JSON), &public_section(&stored, &header))?;
            st.header = header;
        }
        drop(st);
        if let Some(old) = old {
            let _ = inner.remove_file(&self.blob_path(&old.blob));
        }
        Ok(Committed {
            durability: made.durability,
            stamp: stamp(&entry),
        })
    }

    /// Changes the manifest, seals it, then removes the blobs `edit` returns, which nothing names any more.
    pub(super) fn change(
        &self,
        inner: &dyn Fs,
        path: &Path,
        edit: impl FnOnce(&mut Manifest) -> Result<Vec<String>, FsErrorKind>,
    ) -> Result<Durability, FsError> {
        let mut st = self.state();
        self.refresh(inner, &mut st)?;
        let mut next = st.manifest.clone();
        let gone = edit(&mut next).map_err(|kind| fs_error(kind, path))?;
        let done = self.write_manifest(inner, &next)?;
        st.manifest = next;
        drop(st);
        for blob in gone {
            let _ = inner.remove_file(&self.blob_path(&blob));
        }
        Ok(done.durability)
    }

    pub(super) fn list(&self, rel: &str) -> Option<Vec<DirEntry>> {
        let st = self.state();
        if !st.manifest.dir_exists(rel) {
            return None;
        }
        let child = |path: &str| -> Option<String> {
            let rest = if rel.is_empty() {
                path
            } else {
                path.strip_prefix(rel)?.strip_prefix('/')?
            };
            (!rest.is_empty() && !rest.contains('/')).then(|| rest.to_owned())
        };
        let mut out: Vec<DirEntry> = st
            .manifest
            .dirs
            .iter()
            .filter_map(|d| child(d))
            .map(|name| DirEntry {
                name,
                is_dir: true,
                len: 0,
                modified: 0,
            })
            .collect();
        out.extend(st.manifest.files.iter().filter_map(|(path, e)| {
            child(path).map(|name| DirEntry {
                name,
                is_dir: false,
                len: e.len,
                modified: e.modified,
            })
        }));
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Some(out)
    }

    pub(super) fn pages(&self) -> Vec<PageId> {
        self.state()
            .manifest
            .dirs
            .iter()
            .filter(|d| !d.contains('/'))
            .filter_map(|d| PageId::parse(d).ok())
            .collect()
    }
}

/// Where the other version of a file goes: `notes (conflicted copy 1a2b3c4d).txt`.
pub(super) fn conflicted_name(rel: &str, short: &str) -> String {
    let (stem, ext) = rel
        .rsplit_once('.')
        .filter(|(stem, ext)| !stem.is_empty() && !stem.ends_with('/') && !ext.contains('/'))
        .map_or((rel, String::new()), |(stem, ext)| (stem, format!(".{ext}")));
    format!("{stem} (conflicted copy {short}){ext}")
}

/// The `encryption` header a sealed `section.json` holds.
fn header_of(section_json: &[u8]) -> Option<Value> {
    let value: Value = serde_json::from_slice(section_json).ok()?;
    value.get("encryption").filter(|e| e.is_object()).cloned()
}

/// The revision a `page.json` names.
fn revision_of(page_json: &[u8]) -> Option<RevisionId> {
    let value: Value = serde_json::from_slice(page_json).ok()?;
    RevisionId::parse(value.get("revision")?.get("id")?.as_str()?).ok()
}

pub(super) fn stamp(entry: &Entry) -> FileStamp {
    FileStamp {
        len: entry.len,
        modified: entry.modified,
        file_id: u128::from_str_radix(&entry.blob, 16).unwrap_or(0),
    }
}

pub(super) fn unlocked_header(header: &Value) -> Value {
    let mut out = header.clone();
    if let Some(map) = out.as_object_mut() {
        map.insert(UNLOCKED.into(), Value::Bool(true));
    }
    out
}

/// `section.json` with its `encryption` key replaced, or removed for `None`. Bytes that aren't a JSON object come
/// back unchanged, for the core's reader to refuse.
pub(super) fn with_encryption(bytes: &[u8], encryption: Option<Value>) -> Vec<u8> {
    let Ok(Value::Object(mut obj)) = serde_json::from_slice::<Value>(bytes) else {
        return bytes.to_vec();
    };
    match encryption {
        Some(e) => {
            obj.insert("encryption".into(), e);
        }
        None => {
            obj.remove("encryption");
        }
    }
    serde_json::to_vec_pretty(&Value::Object(obj)).unwrap_or_else(|_| bytes.to_vec())
}

/// The `section.json` a locked section shows: everything but its pages and defaults, with the header.
pub(super) fn public_section(inner_json: &[u8], header: &Value) -> Vec<u8> {
    let Ok(Value::Object(mut obj)) = serde_json::from_slice::<Value>(inner_json) else {
        return Vec::new();
    };
    obj.remove("pages");
    obj.remove("defaults");
    obj.insert("encryption".into(), header.clone());
    serde_json::to_vec_pretty(&Value::Object(obj)).unwrap_or_default()
}
