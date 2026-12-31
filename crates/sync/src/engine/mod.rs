//! The sync engine: one round reads this device's notes folder and the other devices' heads, merges them, and
//! makes both sides match (ADR 0049).
//!
//! A round runs in a fixed order, so a crash at any point loses nothing:
//!
//! 1. Plan: scan the folder, read the new heads, merge, and list what will change. Nothing is written, so a plan is
//!    also the preview.
//! 2. Stage every download in a temporary file beside its target, checking each chunk. If a chunk hasn't arrived
//!    yet, the round stops here.
//! 3. Upload the chunks of changed files, skipping chunks storage already has, so an interrupted upload resumes.
//! 4. Write a new head: a new file, never a change to an old one.
//! 5. Move the staged files into place, each only if the file there still has the bytes the plan saw. A file that
//!    changed meanwhile waits for the next round.
//! 6. Save this device's state, whole, then remove its older heads.
//!
//! Only one round may run at a time for a notes folder; the shell keeps it that way.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::backend::Backend;
use crate::crypto::{self, hex, mac, open, pad, seal, unpad};
use crate::error::{Result, SyncError};
use crate::local::{self, Fingerprint};
use crate::manifest::{self, Content, Entry, Head, Manifest};
use crate::merge::{Conflict, Contents};
use crate::vault::VaultKeys;

mod apply;
mod plan;
mod upkeep;

pub use upkeep::CHECK_MS;

/// How long a chunk that nothing refers to waits before it is removed: a week.
pub const GC_GRACE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// The biggest file the merge rules read whole: the core's own limit on a `page.json` (`Limits.page_json_bytes`),
/// as no larger page opens. Large files (assets, recordings) never reach the rules; they stream in chunks.
const MAX_RULE_FILE: u64 = 64 * 1024 * 1024;

/// What this device remembers between rounds. It lives in the app's local data, never in the notes folder.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LocalState {
    /// The format version, 1.
    pub v: u32,
    /// This device's tag.
    pub device: String,
    /// The generation of this device's newest head.
    pub generation: u64,
    /// The newest generation of each other device that this one merged, to notice a rollback.
    pub seen: BTreeMap<String, u64>,
    /// What is on disk here: each path's version, with the fingerprint it had.
    pub files: BTreeMap<String, Known>,
    /// Versions merged and published but not yet on disk here, because the local file changed meanwhile.
    pub deferred: Manifest,
    /// A hash of the newest head's paths, to skip writing an unchanged head.
    pub published: String,
    /// Chunks that nothing referred to, waiting out the grace period.
    pub gc: Option<GcMark>,
    /// The highest vault header generation this device saw, to notice an older header put back.
    #[serde(default)]
    pub vault: u64,
    /// When this device last checked that storage still holds the chunks of its own files, in Unix milliseconds.
    #[serde(default)]
    pub checked: i64,
    /// Tombstones this device dropped, with their version, so an older head that still names one doesn't bring it
    /// back. An entry goes once no head names the path.
    #[serde(default)]
    pub pruned: BTreeMap<String, crate::manifest::Vv>,
    /// Heads that another device's head says it merged but that storage doesn't list yet: for each device, the
    /// newest generation promised, and when this device first found it missing, in Unix milliseconds. A sync
    /// tool may copy one device's head before another's, so only one missing past [`WITHHELD_MS`] is a rollback.
    #[serde(default)]
    pub promised: BTreeMap<String, (u64, i64)>,
    /// The notes folder that `files` describes. Empty in a state from an older version.
    #[serde(default)]
    pub folder: String,
}

impl LocalState {
    /// Forgets what was in the folder, as a fresh device would, so nothing missing from it counts as deleted. What
    /// must not go backwards stays: the generation, `pruned`, and the rollback memory (`seen`, `promised`, `vault`).
    fn start_over(&mut self) {
        self.files.clear();
        self.deferred.clear();
        self.gc = None;
    }
}

/// How long a head that another device merged may stay out of storage's listing before it counts as withheld:
/// a day, far longer than a sync tool takes to copy it.
pub const WITHHELD_MS: i64 = 24 * 60 * 60 * 1000;

/// A path as this device last knew it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Known {
    /// Its version.
    pub entry: Entry,
    /// The file's fingerprint when it matched the version, if it is on disk.
    pub print: Option<Fingerprint>,
}

/// Chunks found unused, and when.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct GcMark {
    /// When, in Unix milliseconds.
    pub at: i64,
    /// Each device's newest generation then.
    pub generations: BTreeMap<String, u64>,
    /// The chunk names.
    pub chunks: BTreeSet<String>,
    /// The paths this device held as tombstones then.
    #[serde(default)]
    pub tombstones: BTreeSet<String>,
    /// This device's own generation then: its head from then on held those tombstones.
    #[serde(default)]
    pub own: u64,
}

/// A change to this device's notes folder.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Action {
    Write {
        path: String,
        content: Content,
        expect: Option<String>,
    },
    Delete {
        path: String,
        expect: String,
    },
}

impl Action {
    fn path(&self) -> &str {
        match self {
            Action::Write { path, .. } | Action::Delete { path, .. } => path,
        }
    }
}

/// What a round will do, for the preview.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// Files to send, by path.
    pub upload: Vec<String>,
    /// Files to bring in or update here.
    pub download: Vec<String>,
    /// Files to remove here, because they were deleted elsewhere.
    pub delete: Vec<String>,
    /// Versions kept side by side.
    pub conflicts: Vec<Conflict>,
    /// How many pages of `download` were here before and come back, because the folder is not the one sync knew.
    pub restored: usize,
    /// Bytes to send, before encryption.
    pub bytes_up: u64,
    /// Bytes to bring in.
    pub bytes_down: u64,
}

impl Summary {
    /// Whether nothing changes.
    pub fn is_empty(&self) -> bool {
        self.upload.is_empty() && self.download.is_empty() && self.delete.is_empty() && self.conflicts.is_empty()
    }
}

/// A planned round. [`Engine::apply`] carries it out.
pub struct Plan {
    /// What it does.
    pub summary: Summary,
    local: Manifest,
    prints: BTreeMap<String, Fingerprint>,
    merged: Manifest,
    seen: BTreeMap<String, u64>,
    promised: BTreeMap<String, (u64, i64)>,
    own_max: u64,
    vault: u64,
    pending: HashMap<String, Vec<u8>>,
    uploads: Vec<String>,
    actions: Vec<Action>,
    publish: bool,
    /// Whether the folder stopped matching the state, so this round starts over.
    start_over: bool,
}

/// What a round did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// What it planned.
    pub summary: Summary,
    /// Chunks sent.
    pub chunks_sent: usize,
    /// Paths left for the next round, because they changed here during this one.
    pub deferred: Vec<String>,
    /// The head written, if any.
    pub generation: Option<u64>,
}

/// Syncs one notes folder through one storage.
pub struct Engine {
    root: PathBuf,
    backend: Arc<dyn Backend>,
    keys: VaultKeys,
    device: String,
    state_path: PathBuf,
    /// Chunks a read found missing, to ask the devices that have them to send them again.
    missing: std::sync::Mutex<BTreeSet<String>>,
    #[cfg(feature = "testing")]
    faults: std::sync::Mutex<Option<usize>>,
    /// How far this device's clock is set ahead (or behind) in tests.
    #[cfg(feature = "testing")]
    clock_offset: std::sync::atomic::AtomicI64,
}

/// Now, in Unix milliseconds.
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Whether a content has exactly the chunks its size needs: OpenNote cuts every file into full
/// [`local::CHUNK`] pieces and one shorter last piece (none for an empty file). A list longer than that would
/// make every other device fetch pieces it can't use; one shorter can't hold the size.
fn fits_chunks(content: &manifest::Content) -> bool {
    content.chunks.len() as u64 == content.size.div_ceil(local::CHUNK as u64)
}

/// The error for pieces that hold more, or other, bytes than their file says.
fn pieces_dont_add_up() -> SyncError {
    SyncError::Tampered("A file's pieces don't add up.".into())
}

fn head_name(device: &str, generation: u64) -> String {
    format!("h/{device}/{generation}")
}

fn chunk_name(id: &str) -> String {
    format!("c/{}/{id}", id.get(..2).unwrap_or(""))
}

/// A request that the devices holding this chunk send it again.
fn request_name(id: &str) -> String {
    format!("m/{id}")
}

struct Store<'a> {
    engine: &'a Engine,
    local_paths: HashMap<String, String>,
    pending: RefCell<HashMap<String, Vec<u8>>>,
}

impl Contents for Store<'_> {
    fn bytes(&self, content: &Content) -> Result<Vec<u8>> {
        if content.size > MAX_RULE_FILE {
            return Err(SyncError::Local("a file is too large to merge".into()));
        }
        if let Some(bytes) = self.pending.borrow().get(&content.id) {
            return Ok(bytes.clone());
        }
        if let Some(rel) = self.local_paths.get(&content.id) {
            if let Ok(bytes) = fs::read(local::join(&self.engine.root, rel)) {
                if self.engine.hash(&bytes).id == content.id {
                    return Ok(bytes);
                }
            }
        }
        let mut out = Vec::with_capacity(content.size as usize);
        for id in &content.chunks {
            out.extend_from_slice(&self.engine.fetch_chunk(id)?);
            // Stop as soon as the pieces outgrow the size, so a file costs at most its size and one piece.
            if out.len() as u64 > content.size {
                return Err(pieces_dont_add_up());
            }
        }
        if self.engine.hash(&out) != *content {
            return Err(pieces_dont_add_up());
        }
        Ok(out)
    }

    fn make(&self, bytes: Vec<u8>) -> Content {
        let content = self.engine.hash(&bytes);
        self.pending.borrow_mut().insert(content.id.clone(), bytes);
        content
    }
}

impl Engine {
    /// An engine for `root`, the notes folder. `state_path` is this device's state file in local app data.
    pub fn new(
        root: impl Into<PathBuf>,
        backend: Arc<dyn Backend>,
        keys: VaultKeys,
        device: impl Into<String>,
        state_path: impl Into<PathBuf>,
    ) -> Engine {
        Engine {
            root: root.into(),
            backend,
            keys,
            device: device.into(),
            state_path: state_path.into(),
            missing: std::sync::Mutex::new(BTreeSet::new()),
            #[cfg(feature = "testing")]
            faults: std::sync::Mutex::new(None),
            #[cfg(feature = "testing")]
            clock_offset: std::sync::atomic::AtomicI64::new(0),
        }
    }

    /// The notes folder, as the state records it.
    fn folder(&self) -> String {
        self.root.to_string_lossy().into_owned()
    }

    /// The vault's keys.
    pub fn keys(&self) -> &VaultKeys {
        &self.keys
    }

    /// This device's tag.
    pub fn device(&self) -> &str {
        &self.device
    }

    /// Lets this many local write points pass, then stops at the next one, as a crash would.
    #[cfg(feature = "testing")]
    pub fn fail_after(&self, points: Option<usize>) {
        *self.faults.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = points;
    }

    /// Sets this device's clock `ms` ahead of the real one (behind when negative), as a wrong system clock would.
    #[cfg(feature = "testing")]
    pub fn set_clock_offset(&self, ms: i64) {
        self.clock_offset.store(ms, std::sync::atomic::Ordering::Relaxed);
    }

    /// Now by this device's clock, in Unix milliseconds: the time its heads carry.
    fn now(&self) -> i64 {
        #[cfg(feature = "testing")]
        {
            now_ms().saturating_add(self.clock_offset.load(std::sync::atomic::Ordering::Relaxed))
        }
        #[cfg(not(feature = "testing"))]
        {
            now_ms()
        }
    }

    fn point(&self) -> Result<()> {
        #[cfg(feature = "testing")]
        {
            let mut faults = self.faults.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            match faults.as_mut() {
                Some(0) => return Err(SyncError::Interrupted),
                Some(left) => *left -= 1,
                None => {}
            }
        }
        Ok(())
    }

    fn hash(&self, bytes: &[u8]) -> Content {
        local::hash_bytes(bytes, &self.keys.chunk, &self.keys.content)
    }

    /// This device's state, or a fresh one.
    pub fn state(&self) -> Result<LocalState> {
        match fs::read(&self.state_path) {
            Ok(bytes) => {
                let mut state: LocalState = serde_json::from_slice(&bytes)
                    .map_err(|_| SyncError::Local("this device's sync state doesn't read".into()))?;
                if state.v != 1 {
                    return Err(SyncError::Newer);
                }
                if state.device != self.device {
                    return Err(SyncError::Local(
                        "this device's sync state belongs to another device".into(),
                    ));
                }
                // A path no device may write (from an older version, or a state put back) would wait forever.
                state.files.retain(|path, _| local::valid_path(path));
                state.deferred.retain(|path, _| local::valid_path(path));
                Ok(state)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(LocalState {
                v: 1,
                device: self.device.clone(),
                ..LocalState::default()
            }),
            Err(error) => Err(SyncError::local(error)),
        }
    }

    fn save_state(&self, state: &LocalState) -> Result<()> {
        self.point()?;
        let bytes =
            serde_json::to_vec(state).map_err(|_| SyncError::Local("the sync state could not be written".into()))?;
        local::write_atomic(&self.state_path, &bytes)
    }

    /// A chunk's bytes. A chunk that is gone, too long, unopenable, or not matching its name counts as missing, not
    /// as tampering. A bad disk or a half-copied file in a synced folder can damage one. The device that has the
    /// file then sends it again when asked (see `repair`). Its bytes are never used either way.
    fn fetch_chunk(&self, id: &str) -> Result<Vec<u8>> {
        let name = chunk_name(id);
        let found = match self.backend.get(&name) {
            Err(SyncError::Tampered(_)) => None,
            other => other?,
        };
        let bytes = found
            .and_then(|sealed| open(&self.keys.seal, &self.keys.id, "chunk", &name, &sealed))
            .and_then(|plain| unpad(&plain).map(<[u8]>::to_vec))
            .filter(|bytes| hex(&mac(self.keys.chunk.as_ref(), &[bytes])) == id);
        let Some(bytes) = bytes else {
            self.missing
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(id.to_owned());
            return Err(SyncError::Incomplete);
        };
        Ok(bytes)
    }

    /// Seals and stores a chunk unless storage already has one under its name. Whether it sent it.
    fn put_chunk(&self, id: &str, bytes: &[u8]) -> Result<bool> {
        if self.backend.exists(&chunk_name(id))? {
            return Ok(false);
        }
        self.replace_chunk(id, bytes)?;
        Ok(true)
    }

    /// Seals and stores a chunk, replacing one under its name that another device found damaged.
    fn replace_chunk(&self, id: &str, bytes: &[u8]) -> Result<()> {
        let name = chunk_name(id);
        let sealed = seal(&self.keys.seal, &self.keys.id, "chunk", &name, &pad(bytes))?;
        self.backend.put(&name, &sealed)
    }

    /// A head, without the paths no device may write: an older or hostile device's `../x` or `CON.txt` would
    /// otherwise be skipped on disk, wait as deferred, and be published again by every device every round.
    /// Entries whose chunk list doesn't match their size are dropped too: only a damaged or hostile head has them,
    /// and they would otherwise make every device fetch pieces it can't use, or reach the totals a preview adds up.
    fn read_usable_head(&self, device: &str, generation: u64) -> Result<Head> {
        let mut head = self.read_head(device, generation)?;
        head.entries
            .retain(|path, entry| local::valid_path(path) && fits_chunks(&entry.content));
        Ok(head)
    }

    fn read_head(&self, device: &str, generation: u64) -> Result<Head> {
        read_head(self.backend.as_ref(), &self.keys, device, generation)
    }

    /// The newest generation of every device's heads, and every generation of this device's.
    fn heads(&self) -> Result<(BTreeMap<String, u64>, Vec<u64>)> {
        let (newest, mut own) = list_heads(self.backend.as_ref(), &self.device)?;
        own.sort_unstable();
        Ok((newest, own))
    }
}

/// The highest head generation this app ever writes. A device writes one head a round, so even a round every
/// millisecond would take 285,000 years to get here; a higher number in a listing was put there by hand, and
/// counting on from it could overflow.
pub(crate) const MAX_GENERATION: u64 = 1 << 53;

/// The error for a head name whose generation no device wrote: zero, or past [`MAX_GENERATION`].
pub(crate) fn impossible_generation() -> SyncError {
    SyncError::Tampered("A device's list of changes has an impossible number.".into())
}

/// The generation `step` after `generation`, or [`impossible_generation`] past [`MAX_GENERATION`].
pub(crate) fn later(generation: u64, step: u64) -> Result<u64> {
    generation
        .checked_add(step)
        .filter(|next| *next <= MAX_GENERATION)
        .ok_or_else(impossible_generation)
}

/// The device and generation of a head name. A generation of zero or past [`MAX_GENERATION`] is an error: the
/// name is in the head folder but no device wrote it.
fn parse_head_name(name: &str) -> Result<Option<(&str, u64)>> {
    let mut parts = name.split('/');
    let (Some("h"), Some(device), Some(generation), None) = (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Ok(None);
    };
    if generation.is_empty() || !generation.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }
    match generation.parse::<u64>() {
        Ok(number @ 1..=MAX_GENERATION) => Ok(Some((device, number))),
        _ => Err(impossible_generation()),
    }
}

/// The newest generation of every device's heads, and every generation of `own`'s, from one listing.
fn list_heads(backend: &dyn Backend, own: &str) -> Result<(BTreeMap<String, u64>, Vec<u64>)> {
    let mut newest: BTreeMap<String, u64> = BTreeMap::new();
    let mut mine = Vec::new();
    for name in backend.list("h/")? {
        if let Some((device, generation)) = parse_head_name(&name)? {
            if device == own {
                mine.push(generation);
            }
            let slot = newest.entry(device.to_owned()).or_insert(0);
            *slot = (*slot).max(generation);
        }
    }
    Ok((newest, mine))
}

fn read_head(backend: &dyn Backend, keys: &VaultKeys, device: &str, generation: u64) -> Result<Head> {
    let name = head_name(device, generation);
    let sealed = backend.get(&name)?.ok_or(SyncError::Incomplete)?;
    let plain = open(&keys.seal, &keys.id, "head", &name, &sealed)
        .ok_or_else(|| SyncError::Tampered("A device's list of changes doesn't open.".into()))?;
    let head = unpad(&plain)
        .and_then(manifest::decode)
        .ok_or_else(|| SyncError::Tampered("A device's list of changes doesn't read.".into()))?;
    if head.device != device || head.generation != generation {
        return Err(SyncError::Tampered(
            "A device's list of changes is under the wrong name.".into(),
        ));
    }
    Ok(head)
}

/// When each device last wrote a head, in Unix milliseconds, for the device list: 0 when its newest head is
/// older than this was kept. A device with no head yet isn't listed.
pub fn last_published(backend: &dyn Backend, keys: &VaultKeys) -> Result<BTreeMap<String, i64>> {
    let mut out = BTreeMap::new();
    for (device, generation) in list_heads(backend, "")?.0 {
        match read_head(backend, keys, &device, generation) {
            Ok(head) => {
                out.insert(device, head.at);
            }
            // Pruned between the listing and the read: the device just wrote a newer one.
            Err(SyncError::Incomplete) => {
                out.insert(device, now_ms());
            }
            Err(error) => return Err(error),
        }
    }
    Ok(out)
}

/// A hash of a manifest's paths and versions.
fn digest(entries: &Manifest) -> String {
    let json = serde_json::to_vec(entries).unwrap_or_default();
    hex(&crypto::digest(&[b"opennote-sync manifest digest", &json]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::MemoryBackend;
    use crate::crypto::QUICK;
    use crate::vault;

    /// An engine for device `d0` in a vault where device `ev` wrote one head with `entries`.
    fn engine_after_head(entries: Manifest) -> (tempfile::TempDir, Engine) {
        engine_after_head_on(Arc::new(MemoryBackend::new()), entries)
    }

    /// Storage that counts the chunks it hands out.
    struct Counting {
        inner: MemoryBackend,
        chunk_gets: std::sync::atomic::AtomicUsize,
    }

    impl Counting {
        fn chunk_gets(&self) -> usize {
            self.chunk_gets.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl Backend for Counting {
        fn get(&self, name: &str) -> Result<Option<Vec<u8>>> {
            if name.starts_with("c/") {
                self.chunk_gets.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            self.inner.get(name)
        }
        fn put(&self, name: &str, bytes: &[u8]) -> Result<()> {
            self.inner.put(name, bytes)
        }
        fn exists(&self, name: &str) -> Result<bool> {
            self.inner.exists(name)
        }
        fn list(&self, prefix: &str) -> Result<Vec<String>> {
            self.inner.list(prefix)
        }
        fn delete(&self, name: &str) -> Result<()> {
            self.inner.delete(name)
        }
    }

    fn counting() -> Arc<Counting> {
        Arc::new(Counting {
            inner: MemoryBackend::new(),
            chunk_gets: 0.into(),
        })
    }

    fn engine_after_head_on(store: Arc<dyn Backend>, entries: Manifest) -> (tempfile::TempDir, Engine) {
        let (keys, _) = vault::create_with(store.as_ref(), "correct horse battery", QUICK).expect("creates");
        for tag in ["d0", "ev"] {
            let (_, secret) = vault::new_device().expect("device");
            vault::add_device(store.as_ref(), &keys, tag, &secret, tag, 0).expect("adds");
        }
        put_head(store.as_ref(), &keys, entries);
        let dir = tempfile::tempdir().expect("temp");
        fs::create_dir_all(dir.path().join("notes")).expect("notes");
        let engine = Engine::new(
            dir.path().join("notes"),
            store,
            keys,
            "d0",
            dir.path().join("state.json"),
        );
        (dir, engine)
    }

    /// Writes device `ev`'s first head with `entries`, replacing any.
    fn put_head(store: &dyn Backend, keys: &VaultKeys, entries: Manifest) {
        let head = Head {
            v: 1,
            device: "ev".into(),
            generation: 1,
            seen: BTreeMap::new(),
            at: 0,
            entries,
        };
        let name = head_name("ev", 1);
        let sealed = seal(
            &keys.seal,
            &keys.id,
            "head",
            &name,
            &pad(&manifest::encode(&head).expect("encodes")),
        )
        .expect("seals");
        store.put(&name, &sealed).expect("puts");
    }

    #[test]
    fn an_entry_larger_than_its_chunks_can_hold_is_dropped_and_totals_never_overflow() {
        let entry = |size: u64, chunks: usize, n: u64| Entry {
            vv: [("ev".to_owned(), n)].into(),
            content: Content {
                id: format!("{n:02}").repeat(32),
                size,
                chunks: vec!["cd".repeat(32); chunks],
            },
            deleted: false,
        };
        let (_dir, engine) = engine_after_head(
            [
                ("Bio/huge.bin".to_owned(), entry(u64::MAX, 1, 1)),
                ("Bio/also.bin".to_owned(), entry(u64::MAX / 2 + 1, 2, 2)),
                ("Bio/over.bin".to_owned(), entry(2 * local::CHUNK as u64 + 1, 2, 3)),
                ("Bio/full.bin".to_owned(), entry(2 * local::CHUNK as u64, 2, 4)),
                ("Bio/note.txt".to_owned(), entry(3, 1, 5)),
            ]
            .into(),
        );
        let plan = engine.plan().expect("plans without overflowing");
        assert_eq!(plan.summary.download, ["Bio/full.bin", "Bio/note.txt"]);
        assert_eq!(plan.summary.bytes_down, 2 * 1024 * 1024 + 3);
    }

    #[test]
    fn an_entry_with_more_chunks_than_its_size_needs_is_dropped_before_any_fetch() {
        let store = counting();
        let wasteful = Entry {
            vv: [("ev".to_owned(), 1)].into(),
            content: Content {
                id: "ab".repeat(32),
                size: 10,
                chunks: (0..40).map(|n| format!("{n:064x}")).collect(),
            },
            deleted: false,
        };
        let (_dir, engine) = engine_after_head_on(store.clone(), [("Bio/note.txt".to_owned(), wasteful)].into());
        let plan = engine.plan().expect("plans");
        assert!(plan.summary.download.is_empty(), "{:?}", plan.summary);
        assert_eq!(plan.summary.bytes_down, 0);
        engine.apply(plan).expect("applies");
        assert!(
            store.chunk_gets() <= 1,
            "{} chunk gets for a 10 byte file",
            store.chunk_gets()
        );
        assert!(!engine.root.join("Bio/note.txt").exists());
    }

    #[test]
    fn pieces_that_outgrow_their_size_stop_after_one_fetch_on_both_paths() {
        let store = counting();
        // An authentic but oversized first piece: a device holding the key wrote 1 MiB + 1000 bytes where the
        // size leaves room for 1 MiB + 1. Real storage limits allow it, since pieces are padded to 64 KiB.
        let first = vec![7u8; local::CHUNK + 1000];
        let size = local::CHUNK as u64 + 1;
        let content = |engine: &Engine| Content {
            id: "ab".repeat(32),
            size,
            chunks: vec![hex(&mac(engine.keys.chunk.as_ref(), &[&first])), "cd".repeat(32)],
        };
        let (_dir, engine) = engine_after_head_on(store.clone(), Manifest::new());
        engine
            .replace_chunk(&content(&engine).chunks[0], &first)
            .expect("stores the piece");

        let merged = Store {
            engine: &engine,
            local_paths: HashMap::new(),
            pending: RefCell::new(HashMap::new()),
        }
        .bytes(&content(&engine));
        assert!(matches!(merged, Err(SyncError::Tampered(_))), "{merged:?}");
        assert_eq!(store.chunk_gets(), 1, "the merge path stops at the first piece");

        let entry = Entry {
            vv: [("ev".to_owned(), 2)].into(),
            content: content(&engine),
            deleted: false,
        };
        put_head(
            engine.backend.as_ref(),
            &engine.keys,
            [("Bio/big.bin".to_owned(), entry)].into(),
        );
        let plan = engine.plan().expect("plans");
        assert_eq!(plan.summary.download, ["Bio/big.bin"]);
        let applied = engine.apply(plan);
        assert_eq!(
            store.chunk_gets(),
            2,
            "the disk path stops at the first piece too: {applied:?}"
        );
        assert!(!engine.root.join("Bio/big.bin").exists());
    }

    #[test]
    fn paths_no_device_may_write_are_dropped_from_heads_and_never_wait() {
        let content = Content {
            id: "ab".repeat(32),
            size: 3,
            chunks: vec!["cd".repeat(32)],
        };
        let live = |n: u64| Entry {
            vv: [("ev".to_owned(), n)].into(),
            content: content.clone(),
            deleted: false,
        };
        // A head from an older or hostile device that names paths Windows can't hold, or that climb out.
        let (_dir, engine) = engine_after_head(
            [
                ("Bio/CON.txt".to_owned(), live(1)),
                ("../escape.txt".to_owned(), live(2)),
                ("Bio/a:b.txt".to_owned(), live(3)),
            ]
            .into(),
        );
        let plan = engine.plan().expect("plans");
        assert!(plan.summary.download.is_empty(), "{:?}", plan.summary);
        assert!(plan.merged.is_empty(), "{:?}", plan.merged.keys().collect::<Vec<_>>());
        engine.apply(plan).expect("applies");
        let state = engine.state().expect("state");
        assert!(
            state.deferred.is_empty() && state.files.is_empty(),
            "nothing waits: {state:?}"
        );
        let own = engine.read_head("d0", state.generation).expect("own head");
        assert!(own.entries.is_empty(), "nothing is published again");
    }
}
