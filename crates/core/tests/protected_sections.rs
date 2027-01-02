//! Protected sections through a real core on a real disk (ADR 0042). Protecting seals the section. A locked
//! section shows no pages and opens none. An unlocked one edits as usual. No plain text of it reaches the disk, the
//! cache, the journals, or the search index.

mod real_core;

use std::path::Path;
use std::sync::Arc;

use opennote_core::format::gzip::gunzip;
use opennote_core::format::segment::encode_records;
use opennote_core::format::CanonicalCodec;
use opennote_core::id::{AssetId, BlockId, ClientId, Id, PageId, StrokeId};
use opennote_core::model::{InkRecord, ReadOnlyReason};
use opennote_core::ops::apply::OpsApplier;
use opennote_core::ops::resolve::{Edit, NewBlock, StrokeTxnMeta, TxnRequest};
use opennote_core::session::core::{Core, CoreConfig, MemoryCaps};
use opennote_core::session::events::CoreEvent;
use opennote_core::session::notebook::{NodePlacement, NotebookHandle, ParentRef};
use opennote_core::session::notes::{children_of, Protection};
use opennote_core::store::assets::AssetSource;
use opennote_core::store::fs::Fs;
use opennote_core::store::layout::DataLayout;
use opennote_core::store::sealed::{ProtectError, SealedFs, Secret};
use opennote_core::store::std_fs::StdFs;
use opennote_core::testing::fakes::{CollectingIndex, CollectingSink};
use opennote_core::testing::fault_fs::{CrashKind, DurabilityModel, FaultFs, FaultRule};
use opennote_core::testing::sample::{sample_stroke, test_clock};
use opennote_core::{CoreError, FsErrorKind, Limits, Timings};
use serde_json::json;

/// A passphrase made fresh for each run, so no passphrase is written into the tests.
fn pw() -> &'static str {
    static PW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PW.get_or_init(|| {
        let mut raw = [0u8; 12];
        getrandom::fill(&mut raw).expect("random");
        raw.iter().map(|b| format!("{b:02x}")).collect()
    })
}

const SECRET: &str = "Launch codes 7741";
const LATER: &str = "Second secret 9093";
/// Deleted from the page before and after protecting, so only its history holds it.
const GONE: &str = "Deleted secret 5512";
/// What an attachment held that was deleted from the page.
const GONE_FILE: &str = "Deleted file 6604";
/// What an attachment holds that is still on the page.
const KEPT_FILE: &str = "Kept file 8815";

fn text(n: u128, markdown: &str) -> Edit {
    Edit::InsertBlock {
        block: NewBlock {
            id: BlockId(Id::from_parts(1_800_000_000_000, n)),
            type_name: "text".into(),
            frame: None,
            data: json!({ "markdown": markdown }).as_object().cloned().unwrap(),
            fallback: None,
        },
        after: None,
        before: None,
    }
}

fn request(page: PageId, seq: u64, edits: Vec<Edit>) -> TxnRequest {
    TxnRequest {
        page,
        client: ClientId::parse("main-1").unwrap(),
        client_seq: seq,
        coalesce: None,
        ui: None,
        edits,
    }
}

/// Every file under `root` that holds `needle`, also packed with gzip as page history is.
fn holding(root: &Path, needle: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(bytes) = std::fs::read(&path) {
                let bytes = gunzip(&bytes, 1 << 24).unwrap_or(bytes);
                if bytes.windows(needle.len()).any(|w| w == needle.as_bytes()) {
                    found.push(path.display().to_string());
                }
            }
        }
    }
    found
}

/// A core on a sealing file system over a temporary folder, with a notebook of two sections and one page.
struct Fixture {
    dir: tempfile::TempDir,
    core: Core,
    fs: Arc<dyn Fs>,
    index: Arc<CollectingIndex>,
    root: std::path::PathBuf,
    section: opennote_core::id::SectionId,
    plain: opennote_core::id::SectionId,
    page: PageId,
    client: ClientId,
    events: CollectingSink,
}

fn start() -> (
    tempfile::TempDir,
    Core,
    Arc<dyn Fs>,
    Arc<CollectingIndex>,
    CollectingSink,
) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let timings = Timings::for_crash_tests();
    let fs: Arc<dyn Fs> = Arc::new(SealedFs::new(
        Arc::new(StdFs::new(&timings)),
        DataLayout::new(&data).journal_root(),
    ));
    let index = Arc::new(CollectingIndex::default());
    let config = CoreConfig {
        data_dir: data,
        device: real_core::device(),
        app_version: "opennote-test".into(),
        fs: fs.clone(),
        codec: Arc::new(CanonicalCodec),
        applier: Arc::new(OpsApplier),
        clock: Arc::new(test_clock()),
        limits: Limits::default(),
        timings,
        caps: MemoryCaps::default(),
    };
    let events = CollectingSink::default();
    let core = Core::start(config, Arc::new(events.clone()), Some(index.clone())).unwrap();
    (dir, core, fs, index, events)
}

/// A notebook "Personal" with a section "Diary" holding a page with the secret, and a section "Shopping".
fn fixture() -> Fixture {
    let (dir, core, fs, index, events) = start();
    let notes = dir.path().join("notes");
    std::fs::create_dir_all(&notes).unwrap();
    let notebook = core.create_notebook(&notes, "Personal").unwrap();
    let root = notebook.path().to_path_buf();
    let top = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let section = notebook.create_section("Diary", top).unwrap();
    let plain = notebook.create_section("Shopping", top).unwrap();
    let page = notebook
        .create_page_titled(section, inside(section), "Plans 3381")
        .unwrap();
    let client = ClientId::parse("main-1").unwrap();
    let handle = notebook.open_page(page, client.clone()).unwrap();
    handle.apply(request(page, 1, vec![text(1, SECRET)])).unwrap();
    handle.save_now().unwrap();
    handle.close(&client).unwrap();
    write_and_delete(&notebook, page, &client, 3);
    assert!(!holding(&root, GONE).is_empty(), "the history has the deleted text");
    Fixture {
        dir,
        core,
        fs,
        index,
        root,
        section,
        plain,
        page,
        client,
        events,
    }
}

fn inside(section: opennote_core::id::SectionId) -> NodePlacement {
    NodePlacement {
        parent: ParentRef::Section(section),
        before: None,
    }
}

/// Leaves [`GONE`] in the page's history and not on the page.
fn write_and_delete(notebook: &NotebookHandle, page: PageId, client: &ClientId, n: u128) {
    let id = BlockId(Id::from_parts(1_800_000_000_000, n));
    for edit in [text(n, GONE), Edit::DeleteBlocks { blocks: vec![id] }] {
        let handle = notebook.open_page(page, client.clone()).unwrap();
        handle.apply(request(page, 1, vec![edit])).unwrap();
        handle.save_now().unwrap();
        handle.close(client).unwrap();
    }
}

/// Unlocked, the section edits as usual, while nothing of it is in plain text and pages can't leave it.
fn edit_while_unlocked(f: &Fixture) {
    let notebook = f.core.find_open(&f.root).unwrap();
    let hints_before = f.index.hints().len();
    let handle = notebook.open_page(f.page, f.client.clone()).unwrap();
    handle.apply(request(f.page, 1, vec![text(2, LATER)])).unwrap();
    f.core.flush_journals(std::time::Duration::from_secs(5)).unwrap();
    let degraded: Vec<CoreEvent> = f
        .events
        .events()
        .into_iter()
        .filter(|e| matches!(e, CoreEvent::JournalDegraded { .. }))
        .collect();
    assert!(
        degraded.is_empty(),
        "the in-memory journal takes the edit: {degraded:?}"
    );
    handle.save_now().unwrap();
    for needle in [SECRET, LATER, GONE, "Plans 3381"] {
        assert_eq!(
            holding(f.dir.path(), needle),
            Vec::<String>::new(),
            "{needle} is in plain text"
        );
    }
    assert_eq!(
        f.index.hints().len(),
        hints_before,
        "the search index hears nothing of it"
    );
    assert!(handle.page_md_path().is_none(), "no page.md to open in another editor");
    let moved = notebook.move_pages(&[f.page], f.plain, 0, 0);
    assert!(
        matches!(moved, Err(CoreError::ReadOnly(ReadOnlyReason::Encrypted))),
        "{moved:?}"
    );
    let trashed = notebook.delete(&[opennote_core::session::notebook::NodeRef::Page(f.page)]);
    assert!(trashed.is_err());
    handle.close(&f.client).unwrap();
}

/// Locked, the section shows its title and no pages, and opens nothing.
fn check_locked(f: &Fixture) {
    let notebook = f.core.find_open(&f.root).unwrap();
    let tree = notebook.tree();
    let shown = children_of(&tree, notebook.id().0).unwrap();
    let diary = shown.iter().find(|n| n.id == f.section.to_string()).unwrap();
    assert_eq!(diary.protection, Protection::Locked);
    assert_eq!(diary.title, "Diary", "the title stays readable");
    assert_eq!(children_of(&tree, f.section.0).unwrap().len(), 0);
    assert!(matches!(
        notebook.open_page(f.page, f.client.clone()),
        Err(CoreError::ReadOnly(ReadOnlyReason::Encrypted)) | Err(CoreError::NotFound(_))
    ));
}

#[test]
fn a_protected_section_keeps_no_plain_text_anywhere_and_opens_only_with_its_password() {
    let f = fixture();
    f.core.protect_section(&f.root, f.section, pw()).unwrap();
    assert_eq!(
        f.core.section_protection(&f.root, f.section).unwrap(),
        Protection::Unlocked
    );
    edit_while_unlocked(&f);
    assert!(f.core.lock_section(&f.root, f.section).unwrap());
    check_locked(&f);
    let wrong = f
        .core
        .unlock_section(&f.root, f.section, Secret::Password("battery staple"));
    assert!(matches!(wrong, Err(ProtectError::Wrong)));
    f.core
        .unlock_section(&f.root, f.section, Secret::Password(pw()))
        .unwrap();
    let notebook = f.core.find_open(&f.root).unwrap();
    let handle = notebook.open_page(f.page, f.client.clone()).unwrap();
    let json = real_core::page_json(&handle).to_string();
    assert!(json.contains(SECRET) && json.contains(LATER), "{json}");
    handle.close(&f.client).unwrap();

    // Delete forever works inside it, and removing protection brings plain files back.
    let second = notebook.create_page(f.section, inside(f.section)).unwrap();
    assert_eq!(notebook.delete_sealed_pages(&[second]).unwrap(), vec![second]);
    drop(notebook);
    f.core.unprotect_section(&f.root, f.section, true).unwrap();
    assert_eq!(f.core.section_protection(&f.root, f.section).unwrap(), Protection::None);
    assert!(!holding(&f.root, SECRET).is_empty(), "plain again");
}

#[test]
fn removing_protection_writes_the_history_back_only_when_the_person_keeps_it() {
    for keep in [false, true] {
        let f = fixture();
        f.core.protect_section(&f.root, f.section, pw()).unwrap();
        let notebook = f.core.find_open(&f.root).unwrap();
        write_and_delete(&notebook, f.page, &f.client, 4);
        drop(notebook);
        assert_eq!(holding(f.dir.path(), GONE), Vec::<String>::new(), "sealed");
        f.core.unprotect_section(&f.root, f.section, keep).unwrap();
        assert!(!holding(&f.root, SECRET).is_empty(), "the page is plain again");
        assert_eq!(!holding(f.dir.path(), GONE).is_empty(), keep);
    }
}

/// Draws three strokes and attaches two files, one in a block of a kind the core doesn't know, as a recording's is.
/// Then deletes a stroke and the block of the other file, as the window does: the page still lists the file. Returns
/// the file that stays.
fn draw_attach_and_delete(notebook: &NotebookHandle, page: PageId, client: &ClientId) -> AssetId {
    let block = |n: u128| BlockId(Id::from_parts(1_800_000_000_000, n));
    let insert = |n: u128, type_name: &str, data: serde_json::Value| Edit::InsertBlock {
        block: NewBlock {
            id: block(n),
            type_name: type_name.into(),
            frame: None,
            data: data.as_object().cloned().unwrap(),
            fallback: type_name
                .starts_with("ext:")
                .then(|| json!({ "markdown": "A recording" })),
        },
        after: None,
        before: None,
    };
    let handle = notebook.open_page(page, client.clone()).unwrap();
    let import = |name: &str, text: &str| {
        let source = AssetSource::bytes(name, "text/csv", text.as_bytes().to_vec());
        handle.import_asset(source).unwrap().id
    };
    let (gone, kept) = (import("Codes.csv", GONE_FILE), import("Kept.csv", KEPT_FILE));
    let edits = vec![
        Edit::AddAsset { asset: gone },
        Edit::AddAsset { asset: kept },
        insert(20, "file", json!({ "asset": gone.to_string() })),
        insert(21, "ink", json!({ "role": "layer" })),
        insert(
            22,
            "ext:org.example/tracks",
            json!({ "tracks": [{ "asset": kept.to_string() }] }),
        ),
    ];
    handle.apply(request(page, 1, edits)).unwrap();
    let id = |n: u128| StrokeId(Id::from_parts(1_800_000_000_000, 100 + n));
    let strokes: Vec<InkRecord> = (0..3)
        .map(|n| {
            let mut stroke = sample_stroke();
            stroke.id = id(n);
            stroke.block = block(21);
            InkRecord::Stroke(Arc::new(stroke))
        })
        .collect();
    let meta = StrokeTxnMeta {
        page,
        client: client.clone(),
        client_seq: 2,
        coalesce: None,
        ui: None,
        edits: Vec::new(),
    };
    handle.add_strokes(meta, &encode_records(&strokes)).unwrap();
    handle.save_now().unwrap();
    handle.close(client).unwrap();
    let handle = notebook.open_page(page, client.clone()).unwrap();
    let deletes = vec![
        Edit::DeleteBlocks {
            blocks: vec![block(20)],
        },
        Edit::RemoveStrokes { strokes: vec![id(1)] },
    ];
    handle.apply(request(page, 1, deletes)).unwrap();
    handle.save_now().unwrap();
    handle.close(client).unwrap();
    kept
}

/// The files in the folders named `name` under `root`.
fn files_in(root: &Path, name: &str) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            if entry.path().is_dir() {
                stack.push(entry.path());
            } else if dir.ends_with(name) {
                found.push(entry.path());
            }
        }
    }
    found
}

#[test]
fn deleting_the_history_leaves_no_deleted_attachment_or_stroke_behind() {
    for keep in [false, true] {
        let f = fixture();
        f.core.protect_section(&f.root, f.section, pw()).unwrap();
        let notebook = f.core.find_open(&f.root).unwrap();
        draw_attach_and_delete(&notebook, f.page, &f.client);
        drop(notebook);
        f.core.unprotect_section(&f.root, f.section, keep).unwrap();
        assert_eq!(!holding(f.dir.path(), GONE_FILE).is_empty(), keep, "the attachment");
        let ink = if keep { 2 } else { 1 };
        assert_eq!(files_in(&f.root, "ink").len(), ink, "the file with the deleted stroke");
        assert!(!holding(&f.root, SECRET).is_empty(), "the page is plain again");
        assert_eq!(holding(&f.root, KEPT_FILE).len(), 1, "a file still in use stays");
        let notebook = f.core.find_open(&f.root).unwrap();
        let handle = notebook.open_page(f.page, f.client.clone()).unwrap();
        assert_eq!(
            handle.read_strokes(None, None).strokes,
            2,
            "and so do the other strokes"
        );
        handle.close(&f.client).unwrap();
    }
}

/// A core whose files are in `faults`, sealed where a section is protected.
fn core_on(faults: &FaultFs) -> Core {
    let data = DataLayout::new(Path::new("/data"));
    let config = CoreConfig {
        data_dir: "/data".into(),
        device: real_core::device(),
        app_version: "opennote-test".into(),
        fs: Arc::new(SealedFs::new(Arc::new(faults.clone()), data.journal_root())),
        codec: Arc::new(CanonicalCodec),
        applier: Arc::new(OpsApplier),
        clock: Arc::new(test_clock()),
        limits: Limits::default(),
        timings: Timings::for_crash_tests(),
        caps: MemoryCaps::default(),
    };
    Core::start(config, Arc::new(CollectingSink::default()), None).unwrap()
}

#[test]
fn a_stop_while_the_history_is_deleted_leaves_every_page_whole() {
    let faults = FaultFs::new(DurabilityModel::Ntfs);
    faults.mkdir_all(Path::new("/notes"));
    faults.mkdir_all(Path::new("/data"));
    let core = core_on(&faults);
    let top = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let notebook = core.create_notebook(Path::new("/notes"), "Personal").unwrap();
    let root = notebook.path().to_path_buf();
    let section = notebook.create_section("Diary", top).unwrap();
    let page = notebook.create_page(section, inside(section)).unwrap();
    drop(notebook);
    core.protect_section(&root, section, pw()).unwrap();
    let notebook = core.find_open(&root).unwrap();
    let client = ClientId::parse("main-1").unwrap();
    let kept = draw_attach_and_delete(&notebook, page, &client);
    drop(notebook);
    core.shutdown(std::time::Duration::from_secs(5));
    drop(core);

    // Opens the section on `disk` with a new core, and removes its protection, which stops at call `stop`.
    let remove = |disk: &FaultFs, stop: Option<u64>| {
        let core = core_on(disk);
        core.open_notebook(&root).unwrap();
        core.unlock_section(&root, section, Secret::Password(pw())).unwrap();
        let first = disk.calls();
        if let Some(stop) = stop {
            disk.crash_at_call(first + stop, CrashKind::PowerCut { seed: stop });
        }
        let done = core.unprotect_section(&root, section, false);
        (disk.calls() - first, done.is_ok())
    };
    let (calls, done) = remove(&faults.fork(), None);
    assert!(done);
    // The number of stops whose section was still protected after, and plain.
    let (mut sealed, mut plain) = (0, 0);
    for stop in (0..24).map(|n| n * calls / 24) {
        let disk = faults.fork();
        remove(&disk, Some(stop));
        assert!(disk.crashed(), "it stops at call {stop} of {calls}");
        let disk = disk.reboot();
        let core = core_on(&disk);
        let notebook = core.open_notebook(&root).unwrap();
        if core.section_protection(&root, section).unwrap() == Protection::Locked {
            sealed += 1;
            drop(notebook);
            core.unlock_section(&root, section, Secret::Password(pw())).unwrap();
        } else {
            plain += 1;
        }
        let notebook = core.find_open(&root).unwrap();
        let handle = notebook.open_page(page, client.clone()).unwrap();
        let asset = handle.asset_bytes(kept, None).unwrap();
        assert_eq!(asset.bytes, KEPT_FILE.as_bytes(), "the file, stopped at call {stop}");
        assert_eq!(
            handle.read_strokes(None, None).strokes,
            2,
            "the strokes, stopped at call {stop}"
        );
        handle.apply(request(page, 1, vec![text(40, LATER)])).unwrap();
        handle.save_now().unwrap();
        handle.close(&client).unwrap();
    }
    assert!(
        sealed > 0 && plain > 0,
        "stops before and after the change: {sealed}, {plain}"
    );
}

#[test]
fn deleting_the_history_keeps_what_a_conflict_or_an_unreadable_page_may_need() {
    // A page that sync kept beside this one still shows the file. One that can't be read may show it.
    for readable in [true, false] {
        let f = fixture();
        f.core.protect_section(&f.root, f.section, pw()).unwrap();
        let notebook = f.core.find_open(&f.root).unwrap();
        let handle = notebook.open_page(f.page, f.client.clone()).unwrap();
        let source = AssetSource::bytes("Codes.csv", "text/csv", GONE_FILE.as_bytes().to_vec());
        let asset = handle.import_asset(source).unwrap().id;
        handle
            .apply(request(f.page, 1, vec![Edit::AddAsset { asset }]))
            .unwrap();
        handle.save_now().unwrap();
        let dir = sealed_section_dir(&f.root).join(f.page.to_string());
        let with_file = f.fs.read(&dir.join("page.json"), u64::MAX).unwrap();
        handle
            .apply(request(f.page, 2, vec![Edit::RemoveAsset { asset }]))
            .unwrap();
        handle.save_now().unwrap();
        handle.close(&f.client).unwrap();
        drop(notebook);
        let copy = if readable { with_file } else { b"{".to_vec() };
        f.fs.replace_durable(&dir.join("page (conflicted copy).json"), &copy)
            .unwrap();
        f.core.unprotect_section(&f.root, f.section, false).unwrap();
        assert_eq!(holding(&f.root, GONE_FILE).len(), 1, "readable: {readable}");
    }
}

/// The folder of the one protected section under `root`.
fn sealed_section_dir(root: &Path) -> std::path::PathBuf {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if dir.join(".sealed").is_dir() {
            return dir;
        }
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            if entry.path().is_dir() {
                stack.push(entry.path());
            }
        }
    }
    panic!("no protected section under {}", root.display());
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
    }
}

#[test]
fn a_version_sync_kept_of_a_protected_section_can_be_switched_to_and_removed() {
    let f = fixture();
    f.core.protect_section(&f.root, f.section, pw()).unwrap();
    assert!(f.core.lock_section(&f.root, f.section).unwrap());
    // What sync does when two devices changed the section: the other version's sealed files go beside `.sealed`.
    let dir = sealed_section_dir(&f.root);
    copy_dir(&dir.join(".sealed"), &dir.join(".sealed-conflict-aa11"));
    f.core
        .unlock_section(&f.root, f.section, Secret::Password(pw()))
        .unwrap();
    edit_while_unlocked(&f);
    assert_eq!(
        f.core.sealed_conflicts(&f.root, f.section).unwrap(),
        vec![".sealed-conflict-aa11".to_owned()],
        "only the kept version's folder is listed"
    );
    assert!(f.core.switch_sealed_conflict(&f.root, f.section, "../escape").is_err());

    // A version that another device sealed with its own key is refused, and nothing moves.
    let header = dir.join(".sealed-conflict-aa11").join("header-1a2b3c4d");
    std::fs::write(&header, b"{}").unwrap();
    let refused = f
        .core
        .switch_sealed_conflict(&f.root, f.section, ".sealed-conflict-aa11");
    assert!(matches!(refused, Err(ProtectError::OtherKey)), "{refused:?}");
    std::fs::remove_file(&header).unwrap();

    // Switching locks the section, and the kept version, without the later edit, opens with the same password.
    f.core
        .switch_sealed_conflict(&f.root, f.section, ".sealed-conflict-aa11")
        .unwrap();
    assert_eq!(
        f.core.section_protection(&f.root, f.section).unwrap(),
        Protection::Locked
    );
    let kept = f.core.sealed_conflicts(&f.root, f.section).unwrap();
    assert_eq!(kept.len(), 1, "the version that was current is kept in turn: {kept:?}");
    assert_ne!(kept[0], ".sealed-conflict-aa11");
    f.core
        .unlock_section(&f.root, f.section, Secret::Password(pw()))
        .unwrap();
    let notebook = f.core.find_open(&f.root).unwrap();
    let handle = notebook.open_page(f.page, f.client.clone()).unwrap();
    let json = real_core::page_json(&handle).to_string();
    assert!(json.contains(SECRET) && !json.contains(LATER), "{json}");
    handle.close(&f.client).unwrap();
    drop(notebook);

    f.core.discard_sealed_conflict(&f.root, f.section, &kept[0]).unwrap();
    assert!(f.core.sealed_conflicts(&f.root, f.section).unwrap().is_empty());
    assert!(!dir.join(&kept[0]).exists());
}

#[test]
fn a_section_whose_page_cannot_save_is_not_locked_by_hand_and_holds_back_no_other_notebook() {
    let faults = FaultFs::new(DurabilityModel::Ntfs);
    faults.mkdir_all(Path::new("/notes"));
    faults.mkdir_all(Path::new("/data"));
    let data = DataLayout::new(Path::new("/data"));
    let fs: Arc<dyn Fs> = Arc::new(SealedFs::new(Arc::new(faults.clone()), data.journal_root()));
    let config = CoreConfig {
        data_dir: "/data".into(),
        device: real_core::device(),
        app_version: "opennote-test".into(),
        fs,
        codec: Arc::new(CanonicalCodec),
        applier: Arc::new(OpsApplier),
        clock: Arc::new(test_clock()),
        limits: Limits::default(),
        timings: Timings::for_crash_tests(),
        caps: MemoryCaps::default(),
    };
    let core = Core::start(config, Arc::new(CollectingSink::default()), None).unwrap();
    let top = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let mut made = Vec::new();
    for title in ["First", "Second"] {
        let notebook = core.create_notebook(Path::new("/notes"), title).unwrap();
        let root = notebook.path().to_path_buf();
        let section = notebook.create_section("Diary", top).unwrap();
        let page = notebook.create_page(section, inside(section)).unwrap();
        drop(notebook);
        core.protect_section(&root, section, pw()).unwrap();
        made.push((root, section, page));
    }
    let (root, section, page) = made[0].clone();
    let notebook = core.find_open(&root).unwrap();
    let client = ClientId::parse("main-1").unwrap();
    let handle = notebook.open_page(page, client).unwrap();
    faults.inject(FaultRule {
        pattern: "First/".into(),
        kind: FsErrorKind::DiskFull,
        times: None,
    });
    handle.apply(request(page, 1, vec![text(1, SECRET)])).unwrap();

    assert!(core.lock_section(&root, section).is_err());
    assert_eq!(core.section_protection(&root, section).unwrap(), Protection::Unlocked);
    assert!(handle.has_unsaved());

    let mut failed = Vec::new();
    assert!(core.lock_all_sections(&mut failed).is_err());
    assert_eq!(
        failed,
        vec![root.clone()],
        "the person is told which notebook had a problem"
    );
    let (other, other_section, _) = made[1].clone();
    assert_eq!(
        core.section_protection(&other, other_section).unwrap(),
        Protection::Locked
    );
}

#[test]
fn protecting_lists_the_trash_items_that_still_hold_the_sections_pages() {
    let f = fixture();
    let notebook = f.core.find_open(&f.root).unwrap();
    let deleted = notebook.create_page(f.section, inside(f.section)).unwrap();
    let unrelated = notebook.create_page(f.plain, inside(f.plain)).unwrap();
    let items = notebook
        .delete(&[
            opennote_core::session::notebook::NodeRef::Page(deleted),
            opennote_core::session::notebook::NodeRef::Page(unrelated),
        ])
        .unwrap();
    drop(notebook);
    f.core.protect_section(&f.root, f.section, pw()).unwrap();
    let found = f.core.section_trash_copies(&f.root, f.section).unwrap();
    assert_eq!(found, vec![(f.root.clone(), items[0])]);
}

#[test]
fn protecting_removes_the_recovery_files_of_the_sections_pages() {
    let f = fixture();
    let recovery = f.dir.path().join("data").join("recovery");
    std::fs::create_dir_all(&recovery).unwrap();
    let file = recovery.join(format!("{}-20260101T000000Z.json", f.page));
    std::fs::write(&file, SECRET).unwrap();
    assert!(f.core.protect_section(&f.root, f.section, pw()).unwrap().is_empty());
    assert!(!file.exists());
}
