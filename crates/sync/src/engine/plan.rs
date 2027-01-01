//! Step 1 of a round: the plan, which is also the preview. It reads this device's folder and the new heads, merges
//! them, and lists what will change. It writes nothing.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use opennote_core::format::gzip::gzip;
use opennote_core::format::page_json::read_page;
use opennote_core::Limits;

use super::{digest, Action, Engine, LocalState, Plan, Store, Summary};
use crate::error::{Result, SyncError};
use crate::local::{self, Fingerprint, Scan};
use crate::manifest::{self, Entry, Manifest, Vv};
use crate::merge::{self, Contents, Merged};
use crate::vault;

/// The new heads to merge, and what this device will have seen after merging them.
struct Incoming {
    heads: Vec<Manifest>,
    seen: BTreeMap<String, u64>,
    promised: BTreeMap<String, (u64, i64)>,
    own_max: u64,
}

impl Engine {
    /// Plans a round without changing anything: the preview.
    pub fn plan(&self) -> Result<Plan> {
        let mut state = self.state()?;
        let vault = vault::status(self.backend.as_ref(), &self.keys)?;
        // An older header than this device saw was put back: an old passphrase, or a removed device, may work again.
        if vault.generation < state.vault {
            return Err(SyncError::Rollback);
        }
        if !vault.devices.contains(&self.device) || vault::is_removed(self.backend.as_ref(), &self.keys, &self.device)?
        {
            return Err(SyncError::Removed);
        }
        // A missing or unmounted folder is not one the person emptied: nothing is planned, and nothing is made.
        if !self.root.is_dir() && state.files.values().any(|k| k.entry.live()) {
            return Err(SyncError::Local("the notes folder is missing".into()));
        }
        let scanned = local::scan(&self.root)?;
        let start_over = self.must_start_over(&state, &scanned);
        let mut lacked: HashSet<String> = HashSet::new();
        if start_over {
            let live = state.files.iter().filter(|(_, k)| k.entry.live());
            lacked = live.map(|(path, _)| path.clone()).collect();
            state.start_over();
        }
        let incoming = self.incoming(&state, start_over)?;
        let floor = self.floor(&state, &incoming.heads);
        let (local_manifest, prints) =
            self.scan_local(&state, &floor, scanned, start_over.then_some(incoming.own_max + 1))?;

        let mut local_paths = HashMap::new();
        for (path, entry) in local_manifest.iter().filter(|(_, e)| e.live()) {
            local_paths
                .entry(entry.content.id.clone())
                .or_insert_with(|| path.clone());
        }
        let store = Store {
            engine: self,
            local_paths,
            pending: RefCell::new(HashMap::new()),
        };
        let snapshots = self.page_snapshots(&state, &incoming.heads, &local_manifest, &floor, &store)?;
        let mut inputs: Vec<&Manifest> = vec![&local_manifest, &state.deferred, &snapshots];
        inputs.extend(incoming.heads.iter());
        let merged = merge::merge(&inputs, &local_manifest, &store)?;
        let pending = store.pending.into_inner();

        let mut summary = Summary {
            conflicts: merged.conflicts.clone(),
            ..Summary::default()
        };
        let uploads = uploads(&state, &incoming.heads, &local_manifest, &pending, &mut summary);
        let actions = actions(&merged, &local_manifest, &mut summary);
        let back = summary.download.iter().filter(|path| path.ends_with("/page.json"));
        summary.restored = back.filter(|path| lacked.contains(*path)).count();
        let publish = digest(&merged.entries) != state.published || incoming.own_max > state.generation;
        Ok(Plan {
            summary,
            local: local_manifest,
            prints,
            merged: merged.entries,
            seen: incoming.seen,
            promised: incoming.promised,
            own_max: incoming.own_max,
            vault: vault.generation,
            pending,
            uploads,
            actions,
            publish,
            start_over,
        })
    }

    /// Whether the folder is no longer the one the state describes, so what it lacks was not deleted: files are missing
    /// and none that is there is unchanged, even under a new name, or the person chose another folder. A state from a
    /// version that didn't record the folder may describe another one, so it counts as moved. The worst a wrong answer
    /// here does is bring deleted files back; a wrong "no" would delete notes on every device.
    fn must_start_over(&self, state: &LocalState, scanned: &Scan) -> bool {
        let known: Vec<&String> = state
            .files
            .iter()
            .filter(|(path, k)| k.entry.live() && !local::hides(&scanned.hidden, path))
            .map(|(path, _)| path)
            .collect();
        let found = &scanned.files;
        if known
            .iter()
            .all(|path| found.binary_search_by(|(p, _)| p.cmp(path)).is_ok())
        {
            return false;
        }
        // Paths alone don't tell: a new notebook in an emptied folder can have an old one's name, and renaming the
        // only notebook moves every path. The files the person didn't touch keep their size and time.
        let untouched = || {
            let prints: HashSet<(u64, i128)> = found.iter().map(|(_, p)| (p.size, p.mtime)).collect();
            let mut live = state.files.values().filter(|k| k.entry.live());
            live.any(|k| k.print.is_some_and(|p| prints.contains(&(p.size, p.mtime))))
        };
        !same_folder(&state.folder, &self.folder()) || !untouched()
    }

    /// The highest count of this device's own changes that anything it will merge already used, per path.
    ///
    /// Say a round published a head and stopped before saving its state, or the state came back from a backup. The
    /// state then knows a lower count than the head. Counting up from there would give a new edit the version
    /// vector the head already used for other bytes. A later version from another device would then hide it.
    fn floor(&self, state: &LocalState, heads: &[Manifest]) -> HashMap<String, u64> {
        let mut floor: HashMap<String, u64> = HashMap::new();
        for manifest in heads.iter().chain(std::iter::once(&state.deferred)) {
            for (path, entry) in manifest {
                if let Some(count) = entry.vv.get(&self.device) {
                    let slot = floor.entry(path.clone()).or_insert(0);
                    *slot = (*slot).max(*count);
                }
            }
        }
        floor
    }

    /// A version vector for a change this device made to `path`, from the version it was made on.
    fn fresh(&self, from: &Vv, path: &str, floor: &HashMap<String, u64>) -> Vv {
        let mut vv = from.clone();
        let used = floor.get(path).copied().unwrap_or(0);
        let slot = vv.entry(self.device.clone()).or_insert(0);
        *slot = (*slot).max(used) + 1;
        vv
    }

    /// This device's folder as a manifest: unchanged files keep their version, and changed ones count up.
    fn scan_local(
        &self,
        state: &LocalState,
        floor: &HashMap<String, u64>,
        scanned: Scan,
        restart: Option<u64>,
        // checks-disable-next-line modifiability: one pass over the folder's files; split it when it grows again
    ) -> Result<(Manifest, BTreeMap<String, Fingerprint>)> {
        let mut manifest = Manifest::new();
        let mut prints = BTreeMap::new();
        let Scan { files, hidden } = scanned;
        for (path, print) in files {
            let known = state.files.get(&path);
            let entry = match known {
                Some(k) if k.entry.live() && k.print == Some(print) => k.entry.clone(),
                _ => {
                    let file = local::join(&self.root, &path);
                    let content = local::hash_file(&file, &self.keys.chunk, &self.keys.content)?;
                    match known {
                        Some(k) if k.entry.live() && k.entry.content.id == content.id => k.entry.clone(),
                        Some(k) => Entry {
                            vv: self.fresh(&k.entry.vv, &path, floor),
                            content,
                            deleted: false,
                        },
                        None => Entry {
                            vv: match restart {
                                // Another folder's file may share a path with one this device published. Counting
                                // up would replace that one everywhere, so it gets a count of its own instead,
                                // and the two merge as a conflict.
                                Some(round) if floor.contains_key(&path) => {
                                    Vv::from([(format!("{}~{round}", self.device), 1)])
                                }
                                // A file put back after its delete was forgotten here counts on from that delete:
                                // another device may still keep the delete, and it would win over a count from zero.
                                _ => self.fresh(state.pruned.get(&path).unwrap_or(&Vv::new()), &path, floor),
                            },
                            content,
                            deleted: false,
                        },
                    }
                }
            };
            prints.insert(path.clone(), print);
            manifest.insert(path, entry);
        }
        for (path, known) in &state.files {
            if manifest.contains_key(path) {
                continue;
            }
            // What can't be seen from here was not deleted, so it keeps its version.
            let entry = if known.entry.live() && !local::hides(&hidden, path) {
                let vv = self.fresh(&known.entry.vv, path, floor);
                Entry {
                    vv,
                    content: known.entry.content.clone(),
                    deleted: true,
                }
            } else {
                known.entry.clone()
            };
            manifest.insert(path.clone(), entry);
        }
        Ok((manifest, prints))
    }

    /// A `.history` snapshot of each `page.json` revision this device is about to upload that has none yet, so the
    /// other devices hold the base a later block merge of the page needs (ADR 0089). The app keeps a version only
    /// now and then, while every autosave is a new revision, so without this the newest shared revision of a page
    /// that synced while open would rarely have one. The snapshot is the gzip of the exact bytes, as the app writes
    /// versions, and lands in this folder like any merged file.
    fn page_snapshots(
        &self,
        state: &LocalState,
        heads: &[Manifest],
        local_manifest: &Manifest,
        floor: &HashMap<String, u64>,
        store: &Store,
    ) -> Result<Manifest> {
        let mut out = Manifest::new();
        let held = |path: &str| {
            std::iter::once(local_manifest)
                .chain(std::iter::once(&state.deferred))
                .chain(heads)
                .any(|m| m.get(path).is_some_and(Entry::live))
        };
        for (path, entry) in local_manifest {
            let known = state
                .files
                .get(path)
                .is_some_and(|k| k.entry.content.id == entry.content.id);
            if known || !entry.live() || merge::kind(path) != merge::Kind::Page {
                continue;
            }
            let Ok(bytes) = std::fs::read(local::join(&self.root, path)) else {
                continue;
            };
            let Ok(read) = read_page(&bytes, &Limits::default()) else {
                continue;
            };
            let dir = path.strip_suffix("page.json").unwrap_or_default();
            let at = format!("{dir}.history/{}.json.gz", read.page.revision.id);
            // The file changed since the scan: the next round snapshots what is there then.
            if self.hash(&bytes).id != entry.content.id || held(&at) {
                continue;
            }
            let entry = Entry {
                vv: self.fresh(&Vv::new(), &at, floor),
                content: store.make(gzip(&bytes)),
                deleted: false,
            };
            out.insert(at, entry);
        }
        Ok(out)
    }

    /// A head's entries without the tombstones this device already dropped (see `prune_tombstones`).
    fn unpruned(&self, state: &LocalState, mut entries: Manifest) -> Manifest {
        entries.retain(|path, entry| {
            !(entry.deleted
                && state
                    .pruned
                    .get(path)
                    .is_some_and(|vv| manifest::dominates(vv, &entry.vv)))
        });
        entries
    }

    /// The other devices' new heads. A device that shows less than this one already saw was rolled back.
    fn incoming(&self, state: &LocalState, start_over: bool) -> Result<Incoming> {
        let (newest, own) = self.heads()?;
        let own_max = own.last().copied().unwrap_or(0);
        if state.generation > 0 && own_max < state.generation {
            return Err(SyncError::Rollback);
        }
        if state
            .seen
            .iter()
            .any(|(device, seen)| newest.get(device).copied().unwrap_or(0) < *seen)
        {
            return Err(SyncError::Rollback);
        }
        let listed = |device: &str| newest.get(device).copied().unwrap_or(0);
        let now = self.now();
        let mut incoming = Incoming {
            heads: Vec::new(),
            seen: state.seen.clone(),
            // Promises from earlier rounds that storage still doesn't keep.
            promised: state
                .promised
                .iter()
                .filter(|(device, (generation, _))| listed(device) < *generation)
                .map(|(device, promise)| (device.clone(), *promise))
                .collect(),
            own_max,
        };
        for (device, generation) in &newest {
            // Starting over merges every head again, this device's own too: it may be the only one naming a file.
            let read = start_over
                || if *device == self.device {
                    // A head of this device's own that its state doesn't know: a round stopped after writing it.
                    *generation > state.generation
                } else {
                    *generation > state.seen.get(device).copied().unwrap_or(0)
                };
            if !read {
                continue;
            }
            let head = self.read_usable_head(device, *generation)?;
            // A head names the newest generation it merged from every other device. Storage that lists less for
            // one of them is withholding it, unless a sync tool hasn't copied it yet.
            for (other, merged) in &head.seen {
                if *other != self.device && listed(other) < *merged {
                    let promise = incoming.promised.entry(other.clone()).or_insert((*merged, now));
                    promise.0 = promise.0.max(*merged);
                }
            }
            if *device != self.device {
                incoming.seen.insert(device.clone(), *generation);
            }
            incoming.heads.push(self.unpruned(state, head.entries));
        }
        if incoming
            .promised
            .values()
            .any(|(_, since)| now.saturating_sub(*since) > super::WITHHELD_MS)
        {
            return Err(SyncError::Rollback);
        }
        Ok(incoming)
    }
}

/// Whether two notes folder paths name the same folder. Windows ignores case and the slash's direction.
fn same_folder(a: &str, b: &str) -> bool {
    let plain = |path: &str| {
        let path = if cfg!(windows) {
            path.replace('\\', "/").to_lowercase()
        } else {
            path.to_owned()
        };
        path.trim_end_matches('/').to_owned()
    };
    plain(a) == plain(b)
}

/// The local files whose contents storage doesn't have yet. Storage has everything this device knew, and everything
/// in the heads it read, because a head is written only after its chunks.
fn uploads(
    state: &LocalState,
    heads: &[Manifest],
    local_manifest: &Manifest,
    pending: &HashMap<String, Vec<u8>>,
    summary: &mut Summary,
) -> Vec<String> {
    let mut known: BTreeSet<&str> = state.files.values().map(|k| k.entry.content.id.as_str()).collect();
    for manifest in heads.iter().chain(std::iter::once(&state.deferred)) {
        known.extend(manifest.values().map(|e| e.content.id.as_str()));
    }
    let mut out = Vec::new();
    for (path, entry) in local_manifest {
        if entry.live() && known.insert(entry.content.id.as_str()) {
            summary.bytes_up = summary.bytes_up.saturating_add(entry.content.size);
            summary.upload.push(path.clone());
            out.push(path.clone());
        }
    }
    for (id, bytes) in pending {
        if !known.contains(id.as_str()) {
            summary.bytes_up = summary.bytes_up.saturating_add(bytes.len() as u64);
        }
    }
    out
}

/// What changes in this device's folder.
fn actions(merged: &Merged, local_manifest: &Manifest, summary: &mut Summary) -> Vec<Action> {
    let mut actions = Vec::new();
    let mut taken: BTreeSet<String> = BTreeSet::new();
    for (path, entry) in &merged.entries {
        let here = local_manifest.get(path).filter(|e| e.live());
        if entry.deleted {
            if let Some(here) = here {
                summary.delete.push(path.clone());
                actions.push(Action::Delete {
                    path: path.clone(),
                    expect: here.content.id.clone(),
                });
            }
            continue;
        }
        // The merge already moved paths that differ only in case apart; this guards the disk if one slips by.
        if !local::valid_path(path) || !taken.insert(path.to_lowercase()) {
            continue;
        }
        if here.is_none_or(|h| h.content.id != entry.content.id) {
            summary.bytes_down = summary.bytes_down.saturating_add(entry.content.size);
            summary.download.push(path.clone());
            let expect = here.map(|h| h.content.id.clone());
            actions.push(Action::Write {
                path: path.clone(),
                content: entry.content.clone(),
                expect,
            });
        }
    }
    // Deletes first: on a folder that ignores case, a path that goes must be gone before one differing only in
    // case is written.
    actions.sort_by_key(|action| !matches!(action, Action::Delete { .. }));
    actions
}
