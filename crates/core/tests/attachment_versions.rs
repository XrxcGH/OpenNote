//! The version of a page, and the file an attachment had, from before an edit to a page that last changed a long time
//! ago. Both must stay for the whole time the history setting promises, in plain and protected sections.

mod real_core;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use opennote_core::format::CanonicalCodec;
use opennote_core::id::{AssetId, BlockId, ClientId, Id, PageId};
use opennote_core::ops::apply::OpsApplier;
use opennote_core::ops::resolve::{Edit, NewBlock, TxnRequest};
use opennote_core::session::core::{Core, CoreConfig, MemoryCaps};
use opennote_core::session::notebook::{NodePlacement, NotebookHandle, ParentRef};
use opennote_core::session::page::PageHandle;
use opennote_core::store::assets::AssetSource;
use opennote_core::store::fs::Fs;
use opennote_core::store::history::Retention;
use opennote_core::store::layout::DataLayout;
use opennote_core::store::sealed::SealedFs;
use opennote_core::store::std_fs::StdFs;
use opennote_core::testing::fakes::NullSink;
use opennote_core::testing::sample::test_clock;
use opennote_core::{Limits, TestClock, Timings};
use serde_json::json;

const DAY: Duration = Duration::from_secs(86_400);
const BEFORE: &[u8] = b"the version before 5501";
const AFTER: &[u8] = b"the version after 6602";

struct Fixture {
    _dir: tempfile::TempDir,
    core: Core,
    clock: Arc<TestClock>,
    fs: Arc<dyn Fs>,
    notebook: NotebookHandle,
    page: PageId,
    client: ClientId,
}

impl Fixture {
    /// A page with one attachment, in a protected section or a plain one.
    fn new(protected: bool, before: &[u8]) -> (Fixture, AssetId) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let timings = Timings::for_crash_tests();
        let fs: Arc<dyn Fs> = Arc::new(SealedFs::new(
            Arc::new(StdFs::new(&timings)),
            DataLayout::new(&data).journal_root(),
        ));
        let clock = Arc::new(test_clock());
        let config = CoreConfig {
            data_dir: data,
            device: real_core::device(),
            app_version: "opennote-test".into(),
            fs: fs.clone(),
            codec: Arc::new(CanonicalCodec),
            applier: Arc::new(OpsApplier),
            clock: clock.clone(),
            limits: Limits::default(),
            timings,
            caps: MemoryCaps::default(),
        };
        let core = Core::start(config, Arc::new(NullSink), None).unwrap();
        let notes = dir.path().join("notes");
        std::fs::create_dir_all(&notes).unwrap();
        let notebook = core.create_notebook(&notes, "Work").unwrap();
        let root = notebook.path().to_path_buf();
        let at = |parent| NodePlacement { parent, before: None };
        let section = notebook.create_section("Files", at(ParentRef::Notebook)).unwrap();
        let page = notebook.create_page(section, at(ParentRef::Section(section))).unwrap();
        if protected {
            let secret = Id::from_parts(1_800_000_000_000, 99).to_string();
            core.protect_section(&root, section, &secret).unwrap();
        }
        // Protecting a section closes the notebook and opens it again.
        let notebook = core.find_open(&root).unwrap();
        let f = Fixture {
            _dir: dir,
            core,
            clock,
            fs,
            notebook,
            page,
            client: ClientId::parse("main-1").unwrap(),
        };
        // The empty page and the page with the file must not have the same time, or history keeps either one.
        f.clock.advance(Duration::from_secs(60));
        let handle = f.open();
        let asset = f.import(&handle, before);
        let block = NewBlock {
            id: block(),
            type_name: "file".into(),
            frame: None,
            data: json!({ "asset": asset.to_string() }).as_object().cloned().unwrap(),
            fallback: None,
        };
        let insert = Edit::InsertBlock {
            block,
            after: None,
            before: None,
        };
        f.apply(&handle, vec![Edit::AddAsset { asset }, insert]);
        handle.save_now().unwrap();
        handle.close(&f.client).unwrap();
        (f, asset)
    }

    fn open(&self) -> PageHandle {
        self.notebook.open_page(self.page, self.client.clone()).unwrap()
    }

    fn import(&self, handle: &PageHandle, bytes: &[u8]) -> AssetId {
        let source = AssetSource::bytes("Budget.csv", "text/csv", bytes.to_vec());
        handle.import_asset(source).unwrap().id
    }

    fn apply(&self, handle: &PageHandle, edits: Vec<Edit>) {
        let request = TxnRequest {
            page: self.page,
            client: self.client.clone(),
            client_seq: 1,
            coalesce: None,
            ui: None,
            edits,
        };
        handle.apply(request).unwrap();
    }

    /// What the window does when another app saved the attachment (`savedBackEdits` in the interface).
    fn save_back(&self, handle: &PageHandle, old: AssetId) -> AssetId {
        let asset = self.import(handle, AFTER);
        let patch = Edit::PatchBlock {
            block: block(),
            lock: None,
            data: json!({ "asset": asset.to_string() }).as_object().cloned(),
            fallback: None,
        };
        self.apply(
            handle,
            vec![Edit::AddAsset { asset }, patch, Edit::RemoveAsset { asset: old }],
        );
        asset
    }

    /// Lets the work that waits for a closed page run: history thinning and the removal of unused files.
    fn tidy(&self) {
        for _ in 0..20 {
            self.clock.advance(Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Whether a file of the notebook holds just these bytes.
    fn on_disk(&self, bytes: &[u8]) -> bool {
        holds(self.fs.as_ref(), self.notebook.path(), bytes)
    }
}

fn block() -> BlockId {
    BlockId(Id::from_parts(1_800_000_000_000, 1))
}

fn holds(fs: &dyn Fs, dir: &Path, bytes: &[u8]) -> bool {
    fs.read_dir(dir).unwrap_or_default().iter().any(|entry| {
        let path = dir.join(&entry.name);
        if entry.is_dir {
            return holds(fs, &path, bytes);
        }
        fs.read(&path, 1 << 20).is_ok_and(|found| found == bytes)
    })
}

fn the_version_from_before_an_edit_stays(protected: bool) {
    let (f, old) = Fixture::new(protected, BEFORE);
    f.core.set_retention(Retention::Days30);
    f.clock.advance(DAY * 31);
    let handle = f.open();
    f.save_back(&handle, old);
    handle.save_now().unwrap();
    handle.close(&f.client).unwrap();
    f.tidy();
    assert!(f.on_disk(AFTER), "the new file is there");
    let handle = f.open();
    let versions = handle.history().unwrap();
    assert!(
        versions.iter().any(|version| version.assets == [old]),
        "the version from before the edit is listed: {versions:?}"
    );
    handle.close(&f.client).unwrap();
    assert!(f.on_disk(BEFORE), "its file is there");
    f.core.shutdown(Duration::from_secs(5));
}

#[test]
fn a_plain_page_keeps_the_version_from_before_an_edit() {
    the_version_from_before_an_edit_stays(false);
}

#[test]
fn a_protected_page_keeps_the_version_from_before_an_edit() {
    the_version_from_before_an_edit_stays(true);
}

#[test]
fn replacing_a_large_attachment_keeps_the_version_from_before() {
    let (f, old) = Fixture::new(false, &vec![7; 51 << 20]);
    // The version of the empty page is older than a day by now.
    f.clock.advance(Duration::from_secs(2 * 86_400));
    let handle = f.open();
    f.save_back(&handle, old);
    handle.save_now().unwrap();
    handle.close(&f.client).unwrap();
    f.tidy();
    let handle = f.open();
    let versions = handle.history().unwrap();
    assert!(
        versions.iter().any(|version| version.assets == [old]),
        "the version from before the edit is listed: {versions:?}"
    );
    assert!(
        versions.iter().any(|version| version.assets.is_empty()),
        "and so is the older one: {versions:?}"
    );
    handle.close(&f.client).unwrap();
    f.core.shutdown(Duration::from_secs(5));
}
