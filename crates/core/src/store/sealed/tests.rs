#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]

use std::path::PathBuf;
use std::sync::Arc;

use super::*;
use crate::format::page_json::write_page;
use crate::format::tree_json::{read_section, write_section};
use crate::id::{DeviceId, Id, RevisionId, SectionId, SegmentId};
use crate::limits::Limits;
use crate::model::{DeviceRef, Page, PageEntry, Revision, SectionFile, SegmentRef};
use crate::order::OrderKey;
use crate::testing::fault_fs::{CrashKind, DurabilityModel, FaultFs, FaultRule, FsCall, SyncAction};
use crate::testing::mem_fs::MemFs;
use crate::time::{SystemClock, Timestamp};
use serde_json::json;

const SECRET_TEXT: &[u8] = b"The combination is 42-17-8";

/// A passphrase made fresh for each run, so no passphrase is written into the tests.
fn pw() -> &'static str {
    static PW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PW.get_or_init(|| {
        let mut raw = [0u8; 12];
        getrandom::fill(&mut raw).expect("random");
        raw.iter().map(|b| format!("{b:02x}")).collect()
    })
}

fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

fn page_id() -> String {
    crate::id::PageId::generate(&crate::time::SystemClock::new()).to_string()
}

/// A notebook with one plain section holding one page, its readable copy, history, and an asset.
fn plain_section(mem: &MemFs, page: &str) -> PathBuf {
    let dir = p("/nb/S1");
    mem.mkdir_all(&dir.join(page).join("assets"));
    mem.mkdir_all(&dir.join(page).join(".history"));
    mem.put(
        &dir.join("section.json"),
        format!(r#"{{"kind":"section","id":"S1","title":"Diary","pages":[{{"id":"{page}","title":"Secret plans"}}]}}"#)
            .as_bytes(),
    );
    mem.put(&dir.join(page).join("page.json"), SECRET_TEXT);
    mem.put(&dir.join(page).join("page.md"), SECRET_TEXT);
    mem.put(&dir.join(page).join(".history").join("v1.json"), SECRET_TEXT);
    mem.put(
        &dir.join(page).join("assets").join("photo.png"),
        b"PNGDATA-secret-photo",
    );
    dir
}

fn sealed_on(mem: &MemFs) -> SealedFs {
    let inner: Arc<dyn Fs> = Arc::new(mem.clone());
    SealedFs::new(inner, p("/data/journal"))
}

/// No file on the real disk holds any of these bytes.
fn assert_no_plain(mem: &MemFs, needles: &[&[u8]]) {
    for file in mem.files() {
        let bytes = mem.get(&file).unwrap_or_default();
        for needle in needles {
            assert!(
                !bytes.windows(needle.len()).any(|w| w == *needle),
                "{} holds plain text",
                file.display()
            );
        }
    }
}

#[test]
fn protecting_seals_every_file_and_drops_readable_copies_and_history() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();

    assert_no_plain(&mem, &[SECRET_TEXT, b"PNGDATA", b"Secret plans"]);
    let on_disk: Vec<String> = mem.read_dir(&dir).unwrap().into_iter().map(|e| e.name).collect();
    assert_eq!(on_disk, vec![SEALED_DIR.to_owned(), "section.json".to_owned()]);
    let public: Value = serde_json::from_slice(&mem.get(&dir.join("section.json")).unwrap()).unwrap();
    assert_eq!(public["title"], "Diary", "the title stays readable (spec 5.7)");
    assert!(public.get("pages").is_none());
    assert_eq!(public["encryption"]["cipher"], "xchacha20poly1305");
    assert!(public["encryption"].get(UNLOCKED).is_none());

    // Unlocked, the section reads as it was, without page.md and history.
    assert_eq!(fs.protection(&dir), Protection::Unlocked);
    assert_eq!(
        fs.read(&dir.join(&page).join("page.json"), 1 << 20).unwrap(),
        SECRET_TEXT
    );
    assert_eq!(
        fs.read(&dir.join(&page).join("assets").join("photo.png"), 1 << 20)
            .unwrap(),
        b"PNGDATA-secret-photo"
    );
    assert!(fs.metadata(&dir.join(&page).join("page.md")).is_err());
    assert!(fs.metadata(&dir.join(&page).join(".history")).is_err());
    let inner: Value = serde_json::from_slice(&fs.read(&dir.join("section.json"), 1 << 20).unwrap()).unwrap();
    assert_eq!(inner["pages"][0]["title"], "Secret plans");
    assert_eq!(inner["encryption"][UNLOCKED], true);
    assert!(is_unlocked(inner.get("encryption")));
}

#[test]
fn a_locked_section_shows_only_its_public_file_and_opens_only_with_its_password() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    fs.lock(&dir);

    assert_eq!(fs.protection(&dir), Protection::Locked);
    assert!(fs.read(&dir.join(&page).join("page.json"), 1 << 20).is_err());
    let public: Value = serde_json::from_slice(&fs.read(&dir.join("section.json"), 1 << 20).unwrap()).unwrap();
    assert!(!is_unlocked(public.get("encryption")));

    assert!(matches!(
        fs.unlock(&dir, "S1", Secret::Password("battery staple")),
        Err(ProtectError::Wrong)
    ));
    assert!(
        fs.unlock(&dir, "S2", Secret::Password(pw())).is_err(),
        "bound to the section"
    );
    assert!(matches!(
        fs.unlock(&dir, "S1", Secret::Hello(b"sig")),
        Err(ProtectError::NoSlot)
    ));
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(
        fs.read(&dir.join(&page).join("page.json"), 1 << 20).unwrap(),
        SECRET_TEXT
    );
}

#[test]
fn changes_while_unlocked_are_sealed_and_survive_a_lock() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();

    let new_page = page_id();
    fs.create_dir_durable(&dir.join(format!("~moving-{new_page}"))).unwrap();
    fs.create_durable(
        &dir.join(format!("~moving-{new_page}")).join("page.json"),
        b"brand new secret",
    )
    .unwrap();
    fs.rename_dir(&dir.join(format!("~moving-{new_page}")), &dir.join(&new_page))
        .unwrap();
    fs.replace_durable(&dir.join(&page).join("page.json"), b"edited secret")
        .unwrap();
    fs.remove_dir_all(&dir.join(&page).join("assets")).unwrap();
    assert!(
        fs.create_durable(&dir.join("missing").join("x"), b"x").is_err(),
        "a parent must exist"
    );
    let listed: Vec<String> = fs.read_dir(&dir).unwrap().into_iter().map(|e| e.name).collect();
    assert!(listed.contains(&new_page) && listed.contains(&page));
    assert!(!listed.contains(&SEALED_DIR.to_owned()));
    assert_no_plain(&mem, &[b"brand new secret", b"edited secret"]);

    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(
        fs.read(&dir.join(&new_page).join("page.json"), 1 << 20).unwrap(),
        b"brand new secret"
    );
    assert_eq!(
        fs.read(&dir.join(&page).join("page.json"), 1 << 20).unwrap(),
        b"edited secret"
    );
    assert!(fs.metadata(&dir.join(&page).join("assets")).is_err());
    // Replaced and removed files leave no blobs behind.
    let blobs = mem.read_dir(&dir.join(SEALED_DIR)).unwrap().len();
    assert_eq!(blobs, 1 + 3, "the manifest, section.json, and the two page.json files");
}

#[test]
fn a_damaged_or_swapped_blob_never_reads_as_content() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let target = dir.join(&page).join("page.json");
    let blob = {
        let st = fs.find(&dir).unwrap();
        let st = st.state();
        st.manifest.files[&format!("{page}/page.json")].blob.clone()
    };
    let path = dir.join(SEALED_DIR).join(&blob);
    let mut bytes = mem.get(&path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    mem.put(&path, &bytes);
    assert!(fs.read(&target, 1 << 20).is_err());

    let manifest = dir.join(SEALED_DIR).join(MANIFEST);
    let mut bytes = mem.get(&manifest).unwrap();
    bytes[30] ^= 1;
    mem.put(&manifest, &bytes);
    fs.lock(&dir);
    assert!(matches!(
        fs.unlock(&dir, "S1", Secret::Password(pw())),
        Err(ProtectError::Damaged)
    ));
}

#[test]
fn journals_of_unlocked_pages_stay_in_memory_and_go_with_the_lock() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let journal_dir = p("/data/journal/NB-1");
    let journal = journal_dir.join(format!("{page}-0000000000000001.wal"));
    let mut file = fs.open_append(&journal, true).unwrap();
    file.append(SECRET_TEXT).unwrap();
    file.sync().unwrap();
    assert!(!mem.exists(&journal));
    assert_eq!(fs.read(&journal, 1 << 20).unwrap(), SECRET_TEXT);
    let names: Vec<String> = fs.read_dir(&journal_dir).unwrap().into_iter().map(|e| e.name).collect();
    assert_eq!(names, vec![format!("{page}-0000000000000001.wal")]);
    assert_eq!(fs.lock_under(&p("/nb")), 1);
    assert!(fs.read(&journal, 1 << 20).is_err());
    // A tree journal, or another page's, goes to disk as always.
    mem.mkdir_all(&journal_dir);
    let tree = journal_dir.join("tree-0000000000000001.wal");
    fs.open_append(&tree, true).unwrap().append(b"x").unwrap();
    assert!(mem.exists(&tree));
}

#[test]
fn removing_protection_writes_plain_files_back() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    fs.unprotect(&dir).unwrap();
    assert_eq!(fs.protection(&dir), Protection::None);
    assert_eq!(mem.get(&dir.join(&page).join("page.json")).unwrap(), SECRET_TEXT);
    assert!(!mem.exists(&dir.join(SEALED_DIR).join(MANIFEST)));
    let json: Value = serde_json::from_slice(&mem.get(&dir.join("section.json")).unwrap()).unwrap();
    assert!(json.get("encryption").is_none());
    assert_eq!(json["pages"][0]["title"], "Secret plans");
}

#[test]
fn windows_hello_unlocks_with_the_signature_over_its_challenge() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let challenge = [7u8; crypto::SALT];
    let signature = vec![9u8; 256];
    fs.set_slot(&dir, Secret::Hello(&signature), Some(challenge)).unwrap();
    assert_eq!(fs.hello_challenge(&dir).unwrap(), challenge.to_vec());
    fs.lock(&dir);
    assert_eq!(
        fs.hello_challenge(&dir).unwrap(),
        challenge.to_vec(),
        "readable while locked"
    );
    assert!(matches!(
        fs.unlock(&dir, "S1", Secret::Hello(&[8u8; 256])),
        Err(ProtectError::Wrong)
    ));
    fs.unlock(&dir, "S1", Secret::Hello(&signature)).unwrap();
    // The password still works, and the core's section.json writes keep the new slot.
    fs.replace_durable(
        &dir.join("section.json"),
        &fs.read(&dir.join("section.json"), 1 << 20).unwrap(),
    )
    .unwrap();
    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(fs.hello_challenge(&dir).is_some());
    fs.remove_slot(&dir, "hello").unwrap();
    assert!(fs.hello_challenge(&dir).is_none());
    assert!(fs.remove_slot(&dir, "password").is_err());
}

#[test]
fn leftovers_of_a_crash_while_protecting_are_removed_at_unlock() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    fs.lock(&dir);
    // As if the plain files' removal had not run.
    mem.mkdir_all(&dir.join(&page));
    mem.put(&dir.join(&page).join("page.json"), SECRET_TEXT);
    mem.put(&dir.join(&page).join("page.md"), SECRET_TEXT);
    // A blob the manifest doesn't name, as when a sync tool brings it before the manifest that does.
    let unnamed = dir.join(SEALED_DIR).join("0123456789abcdef0123456789abcdef");
    mem.put(&unnamed, b"arriving");
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!mem.exists(&dir.join(&page).join("page.json")));
    assert!(!mem.exists(&dir.join(&page).join("page.md")));
    assert_eq!(mem.get(&unnamed).unwrap(), b"arriving");
}

#[test]
fn a_hostile_header_cost_is_refused_before_any_work() {
    let content = crypto::new_key().unwrap();
    let mut header = crypto::new_header("S1", &content, pw()).unwrap();
    header["keys"][0]["m"] = json!(4 * 1024 * 1024);
    assert!(crypto::open_slot("S1", &header, Secret::Password(pw())).is_err());
}

#[test]
fn a_manifest_that_sync_brought_is_built_on_not_written_over() {
    let mem = MemFs::new();
    let (one, two) = (page_id(), page_id());
    let dir = plain_section(&mem, &one);
    mem.mkdir_all(&dir.join(&two));
    mem.put(&dir.join(&two).join("page.json"), b"two");
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    // Another device, on the same folder, as after a sync tool copied its files here.
    let other = sealed_on(&mem);
    other.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    let json = |revision: &crate::id::RevisionId, text: &str| {
        format!(r#"{{"revision":{{"id":"{revision}"}},"text":"{text}"}}"#).into_bytes()
    };
    let clock = crate::time::SystemClock::new();
    let (theirs, mine) = (
        crate::id::RevisionId::generate(&clock),
        crate::id::RevisionId::generate(&clock),
    );
    let first = dir.join(&one).join("page.json");
    other.replace_durable(&first, &json(&theirs, "theirs")).unwrap();

    fs.replace_durable(&dir.join(&two).join("page.json"), b"two, edited")
        .unwrap();
    assert_eq!(fs.read(&first, 1 << 20).unwrap(), json(&theirs, "theirs"));

    // Both change the same page before this device reads the other's version.
    other.replace_durable(&first, &json(&theirs, "theirs again")).unwrap();
    fs.replace_durable(&first, &json(&mine, "mine")).unwrap();
    let kept = dir.join(&one).join(".conflicts").join(format!("{theirs}.json"));
    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(fs.read(&first, 1 << 20).unwrap(), json(&mine, "mine"));
    assert_eq!(fs.read(&kept, 1 << 20).unwrap(), json(&theirs, "theirs again"));
}

#[test]
fn a_manifest_on_disk_that_cannot_be_read_stops_the_write() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let manifest = dir.join(SEALED_DIR).join(MANIFEST);
    mem.put(&manifest, b"half a file from a sync tool, long enough to look sealed");
    assert!(fs.replace_durable(&dir.join(&page).join("page.json"), b"x").is_err());
    assert_eq!(
        mem.get(&manifest).unwrap(),
        b"half a file from a sync tool, long enough to look sealed"
    );
}

#[test]
fn a_page_journal_left_at_a_lock_comes_back_at_the_unlock_and_never_reaches_the_disk() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let journal = p("/data/journal/K").join(format!("{page}-0000000000000001.wal"));
    fs.open_append(&journal, true).unwrap().append(SECRET_TEXT).unwrap();

    fs.lock(&dir);
    assert!(fs.read(&journal, 1 << 20).is_err(), "not readable while locked");
    assert_no_plain(&mem, &[SECRET_TEXT]);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(fs.read(&journal, 1 << 20).unwrap(), SECRET_TEXT);
    assert_no_plain(&mem, &[SECRET_TEXT]);
}

#[test]
fn protecting_seals_loose_files_and_damaged_copies() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let loose = dir.join("scan.pdf");
    let damaged = dir.join(&page).join(".damaged").join("page.json");
    mem.put(&loose, b"loose secret file");
    mem.mkdir_all(&dir.join(&page).join(".damaged"));
    mem.put(&damaged, b"damaged secret page");
    let fs = sealed_on(&mem);
    assert!(fs.protect(&dir, "S1", pw()).unwrap().is_empty());
    assert_no_plain(&mem, &[b"loose secret", b"damaged secret"]);
    assert_eq!(fs.read(&loose, 1 << 20).unwrap(), b"loose secret file");
    assert_eq!(fs.read(&damaged, 1 << 20).unwrap(), b"damaged secret page");
}

/// The plain section of [`plain_section`] on a file system that can fail.
fn faulty_section(page: &str) -> (FaultFs, PathBuf, SealedFs) {
    let mem = MemFs::new();
    let dir = plain_section(&mem, page);
    let faults = FaultFs::new(DurabilityModel::Ntfs);
    faults.mkdir_all(&dir.join(page).join("assets"));
    faults.mkdir_all(&dir.join(page).join(".history"));
    for file in mem.files() {
        faults.put(&file, &mem.get(&file).unwrap());
    }
    let fs = SealedFs::new(Arc::new(faults.clone()), p("/data/journal"));
    (faults, dir, fs)
}

#[test]
fn protecting_names_the_readable_files_it_could_not_remove() {
    let page = page_id();
    let (faults, dir, fs) = faulty_section(&page);
    let photo = dir.join(&page).join("assets").join("photo.png");
    faults.hold_open(&photo, false, 10_000);
    let left = fs.protect(&dir, "S1", pw()).unwrap();
    assert!(!left.is_empty());
    assert!(faults.exists(&photo));
    assert!(!faults.exists(&dir.join(&page).join("page.md")), "the rest is removed");
}

#[test]
fn removing_protection_that_fails_leaves_no_readable_file_it_wrote() {
    let page = page_id();
    let (faults, dir, fs) = faulty_section(&page);
    fs.protect(&dir, "S1", pw()).unwrap();
    faults.inject(FaultRule {
        pattern: "S1/section.json".into(),
        kind: FsErrorKind::DiskFull,
        times: Some(1),
    });
    assert!(fs.unprotect(&dir).is_err());
    assert!(!faults.exists(&dir.join(&page).join("page.json")));
    assert!(!faults.exists(&dir.join(&page).join("assets").join("photo.png")));
    fs.unprotect(&dir).unwrap();
    assert_eq!(faults.get(&dir.join(&page).join("page.json")).unwrap(), SECRET_TEXT);
}

#[test]
fn a_password_change_that_fails_keeps_the_old_password_after_a_later_save() {
    for file in ["S1/section.json", "S1/.sealed/manifest"] {
        let page = page_id();
        let (faults, dir, fs) = faulty_section(&page);
        fs.protect(&dir, "S1", pw()).unwrap();
        faults.inject(FaultRule {
            pattern: file.into(),
            kind: FsErrorKind::DiskFull,
            times: Some(1),
        });
        let other = format!("{}-other", pw());
        assert!(fs.set_slot(&dir, Secret::Password(&other), None).is_err(), "{file}");

        // Any later save of section.json, such as for a new page, writes the header in memory.
        let section_json = dir.join("section.json");
        let bytes = fs.read(&section_json, 1 << 20).unwrap();
        fs.replace_durable(&section_json, &bytes).unwrap();
        fs.lock(&dir);
        assert!(
            matches!(
                fs.unlock(&dir, "S1", Secret::Password(&other)),
                Err(ProtectError::Wrong)
            ),
            "{file}"
        );
        fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    }
}

fn revision() -> RevisionId {
    RevisionId::generate(&SystemClock::new())
}

/// A real `page.json`, listing an ink segment of four bytes if `ink` names one.
fn real_page(id: PageId, title: &str, rev: RevisionId, ancestors: &[RevisionId], ink: Option<SegmentId>) -> Vec<u8> {
    let at = Timestamp::from_unix_ms(1_760_000_000_000);
    let device = DeviceRef {
        id: DeviceId(Id::from_parts(1, 1)),
        label: "Test".into(),
    };
    let mut revision = Revision::new(rev, at, device, "test");
    revision.ancestors = ancestors.to_vec();
    let mut page = Page::new(id, at, revision);
    page.title = title.to_owned();
    let segments = ink.map(|id| SegmentRef {
        id,
        bytes: 4,
        records: 1,
        crc32: 0,
        extra: Default::default(),
    });
    page.ink.commit(0, segments.into_iter().collect(), 0);
    write_page(&page)
}

/// A protected, locked section with one real page, and that page's ID and revision.
fn locked_real_section(mem: &MemFs, fs: &SealedFs) -> (PathBuf, PageId, RevisionId) {
    let dir = p("/nb/S1");
    let (id, rev) = (PageId::generate(&SystemClock::new()), revision());
    let at = Timestamp::from_unix_ms(1_760_000_000_000);
    let section = SectionFile {
        id: SectionId::generate(&SystemClock::new()),
        title: "Diary".into(),
        color: None,
        group: None,
        order: OrderKey::between(None, None).unwrap(),
        created: at,
        changed: at,
        defaults: None,
        encryption: None,
        pages: vec![PageEntry {
            id,
            title: "First".into(),
            parent: None,
            order: OrderKey::between(None, None).unwrap(),
            pinned: false,
            color: None,
            changed: at,
            moving: None,
            extra: Default::default(),
        }],
        extra: Default::default(),
        format: Default::default(),
    };
    mem.mkdir_all(&dir.join(id.to_string()));
    mem.put(&dir.join("section.json"), &write_section(&section));
    mem.put(
        &dir.join(id.to_string()).join("page.json"),
        &real_page(id, "First", rev, &[], None),
    );
    fs.protect(&dir, "S1", pw()).unwrap();
    fs.lock(&dir);
    (dir, id, rev)
}

/// Puts a plain page folder into the section, as sync does with another device's plain files.
fn put_plain(mem: &MemFs, dir: &Path, id: PageId, page: &[u8]) -> PathBuf {
    let folder = dir.join(id.to_string());
    mem.mkdir_all(&folder);
    mem.put(&folder.join("page.json"), page);
    folder
}

fn listed(fs: &SealedFs, dir: &Path) -> Vec<PageId> {
    let bytes = fs.read(&dir.join("section.json"), 1 << 20).unwrap();
    let file = read_section(&bytes, &Limits::default()).unwrap();
    file.pages.iter().map(|e| e.id).collect()
}

#[test]
fn a_page_another_device_added_is_sealed_and_listed_at_unlock() {
    let mem = MemFs::new();
    let fs = sealed_on(&mem);
    let (dir, first, _) = locked_real_section(&mem, &fs);
    let (new, segment) = (
        PageId::generate(&SystemClock::new()),
        SegmentId::generate(&SystemClock::new()),
    );
    let page = real_page(new, "Added elsewhere", revision(), &[], Some(segment));
    let folder = put_plain(&mem, &dir, new, &page);
    mem.mkdir_all(&folder.join("ink"));
    let ink = folder.join("ink").join(format!("{segment}.onk"));
    mem.put(&ink, b"inky");

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!mem.exists(&folder.join("page.json")) && !mem.exists(&ink));
    assert_eq!(listed(&fs, &dir), vec![first, new]);
    assert_eq!(fs.read(&folder.join("page.json"), 1 << 20).unwrap(), page);
    assert_eq!(fs.read(&ink, 1 << 20).unwrap(), b"inky");
}

#[test]
fn a_page_another_device_edited_becomes_a_conflict_copy_and_an_older_one_goes() {
    let mem = MemFs::new();
    let fs = sealed_on(&mem);
    let (dir, id, base) = locked_real_section(&mem, &fs);
    let theirs = revision();
    let edited = real_page(id, "Edited elsewhere", theirs, &[base], None);
    let folder = put_plain(&mem, &dir, id, &edited);

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!mem.exists(&folder.join("page.json")));
    let kept = folder.join(".conflicts").join(format!("{theirs}.json"));
    assert_eq!(fs.read(&kept, 1 << 20).unwrap(), edited);
    let current = fs.read(&folder.join("page.json"), 1 << 20).unwrap();
    assert_eq!(current, real_page(id, "First", base, &[], None));

    // A plain copy of a save the sealed page was made from is only a leftover.
    let ours = real_page(id, "Edited here", revision(), &[base], None);
    fs.replace_durable(&folder.join("page.json"), &ours).unwrap();
    fs.remove_file(&kept).unwrap();
    fs.lock(&dir);
    put_plain(&mem, &dir, id, &real_page(id, "Old title", base, &[], None));
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!mem.exists(&folder.join("page.json")));
    assert_eq!(fs.read(&folder.join("page.json"), 1 << 20).unwrap(), ours);
    assert!(fs.metadata(&kept).is_err());
}

#[test]
fn a_plain_page_that_is_still_arriving_stays_until_it_is_whole() {
    let mem = MemFs::new();
    let fs = sealed_on(&mem);
    let (dir, first, _) = locked_real_section(&mem, &fs);
    let (new, segment) = (
        PageId::generate(&SystemClock::new()),
        SegmentId::generate(&SystemClock::new()),
    );
    let page = real_page(new, "Arriving", revision(), &[], Some(segment));
    let folder = put_plain(&mem, &dir, new, &page);

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(mem.get(&folder.join("page.json")).unwrap(), page);
    assert_eq!(listed(&fs, &dir), vec![first]);

    fs.lock(&dir);
    mem.mkdir_all(&folder.join("ink"));
    mem.put(&folder.join("ink").join(format!("{segment}.onk")), b"inky");
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!mem.exists(&folder.join("page.json")));
    assert_eq!(listed(&fs, &dir), vec![first, new]);
}

#[test]
fn ink_without_its_page_is_sealed_and_comes_back_with_the_page_that_lists_it() {
    let mem = MemFs::new();
    let fs = sealed_on(&mem);
    let (dir, id, base) = locked_real_section(&mem, &fs);
    let folder = dir.join(id.to_string());
    let segment = SegmentId::generate(&SystemClock::new());
    let ink = folder.join("ink").join(format!("{segment}.onk"));
    mem.mkdir_all(&folder.join("ink"));
    mem.put(&ink, b"inky");

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_no_plain(&mem, &[b"inky"]);
    assert!(!mem.exists(&folder), "the readable folder goes too");
    // Tidying the page deletes only old files named for a segment that nothing lists, and this isn't one.
    let names: Vec<String> = fs
        .read_dir(&folder.join("ink"))
        .unwrap()
        .into_iter()
        .map(|e| e.name)
        .collect();
    assert_eq!(names.len(), 1);
    assert_ne!(names[0], format!("{segment}.onk"));
    assert_eq!(fs.read(&folder.join("ink").join(&names[0]), 1 << 20).unwrap(), b"inky");

    // The page.json that lists the ink arrives later.
    fs.lock(&dir);
    let theirs = revision();
    let edited = real_page(id, "Edited elsewhere", theirs, &[base], Some(segment));
    put_plain(&mem, &dir, id, &edited);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    let kept = folder.join(".conflicts").join(format!("{theirs}.json"));
    assert_eq!(fs.read(&kept, 1 << 20).unwrap(), edited);
    assert_eq!(fs.read(&ink, 1 << 20).unwrap(), b"inky");
    assert!(!mem.exists(&folder.join("page.json")));
}

#[test]
fn a_page_that_cannot_be_sealed_stays_plain_and_is_taken_in_next_time() {
    let mem = MemFs::new();
    let (dir, first, _) = locked_real_section(&mem, &sealed_on(&mem));
    let faults = FaultFs::new(DurabilityModel::Ntfs);
    faults.mkdir_all(&dir.join(SEALED_DIR));
    for file in mem.files() {
        faults.put(&file, &mem.get(&file).unwrap());
    }
    let new = PageId::generate(&SystemClock::new());
    let folder = dir.join(new.to_string());
    let page = real_page(new, "Added elsewhere", revision(), &[], None);
    faults.mkdir_all(&folder);
    faults.put(&folder.join("page.json"), &page);
    let fs = SealedFs::new(Arc::new(faults.clone()), p("/data/journal"));
    faults.inject(FaultRule {
        pattern: "S1/.sealed/".into(),
        kind: FsErrorKind::DiskFull,
        times: Some(1),
    });

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(faults.get(&folder.join("page.json")).unwrap(), page);
    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!faults.exists(&folder.join("page.json")));
    assert_eq!(listed(&fs, &dir), vec![first, new]);
}

/// [`locked_real_section`] on a file system that can fail, with its folder and its page's ID.
fn faulty_real_section() -> (FaultFs, PathBuf, PageId) {
    let mem = MemFs::new();
    let (dir, id, _) = locked_real_section(&mem, &sealed_on(&mem));
    let faults = FaultFs::new(DurabilityModel::Ntfs);
    for file in mem.files() {
        faults.put(&file, &mem.get(&file).unwrap());
    }
    (faults, dir, id)
}

fn sealed_on_faults(faults: &FaultFs) -> SealedFs {
    SealedFs::new(Arc::new(faults.clone()), p("/data/journal"))
}

#[test]
fn a_plain_file_that_changes_while_it_is_taken_in_is_not_deleted() {
    let (faults, dir, _) = faulty_real_section();
    let list = dir.join("list.txt");
    faults.put(&list, b"first");
    // A run on a copy finds the call that removes the file, and the one before it.
    let copy = faults.fork();
    sealed_on_faults(&copy)
        .unlock(&dir, "S1", Secret::Password(pw()))
        .unwrap();
    let removes = |c: &&FsCall| c.op == "remove_file" && c.path == list;
    let removed = copy.log().iter().find(removes).unwrap().index;
    faults.sync_tool().before_call(
        removed - 1,
        SyncAction::Write {
            path: list.clone(),
            bytes: b"second".to_vec(),
        },
    );

    let fs = sealed_on_faults(&faults);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(
        faults.get(&list).unwrap(),
        b"second",
        "the change stays until it is sealed"
    );
    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert!(!faults.exists(&list));
    let texts: Vec<Vec<u8>> = fs
        .read_dir(&dir)
        .unwrap()
        .iter()
        .filter(|e| e.name.starts_with("list"))
        .map(|e| fs.read(&dir.join(&e.name), 1 << 20).unwrap())
        .collect();
    assert!(texts.contains(&b"first".to_vec()) && texts.contains(&b"second".to_vec()));
}

#[test]
fn removing_protection_keeps_a_plain_page_that_could_not_be_taken_in() {
    let mem = MemFs::new();
    let fs = sealed_on(&mem);
    let (dir, id, base) = locked_real_section(&mem, &fs);
    let (theirs, segment) = (revision(), SegmentId::generate(&SystemClock::new()));
    let edited = real_page(id, "Ink still arriving", theirs, &[base], Some(segment));
    let folder = put_plain(&mem, &dir, id, &edited);

    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    fs.unprotect(&dir).unwrap();
    assert_eq!(
        mem.get(&folder.join("page.json")).unwrap(),
        real_page(id, "First", base, &[], None)
    );
    let kept = folder.join(".conflicts").join(format!("{theirs}.json"));
    assert_eq!(mem.get(&kept).unwrap(), edited);
}

#[test]
fn a_switch_of_versions_that_stops_anywhere_leaves_a_section_that_opens() {
    let (faults, dir, id) = faulty_real_section();
    let target = format!("{SEALED_CONFLICT}1a2b3c4d");
    for file in faults.files() {
        if file.parent() == Some(dir.join(SEALED_DIR).as_path()) {
            let bytes = faults.get(&file).unwrap();
            faults.put(&dir.join(&target).join(file.file_name().unwrap()), &bytes);
        }
    }
    // A version that an earlier switch put away. What it switched to has another name now.
    faults.mkdir_all(&dir.join(format!("{SEALED_CONFLICT}00000000x00000000")));
    let (start, done) = (faults.calls(), faults.fork());
    switch_version(&done, &dir, &target).unwrap();
    let folders = |fs: &FaultFs| {
        let entries = fs.read_dir(&dir).unwrap();
        entries.iter().filter(|e| e.name.starts_with(".sealed")).count()
    };
    assert_eq!(folders(&done), 3);
    assert!(!undo_stopped_switch(&done, &dir).unwrap(), "a finished switch stays");

    let mut undone = 0;
    for call in start..done.calls() {
        for kind in [CrashKind::App, CrashKind::PowerCut { seed: call }] {
            let faults = faults.fork();
            faults.crash_at_call(call, kind);
            let _ = switch_version(&faults, &dir, &target);
            let after = faults.reboot();
            undone += u32::from(undo_stopped_switch(&after, &dir).unwrap());
            assert_eq!(folders(&after), 3, "no version is lost");
            assert!(after.exists(&dir.join(SEALED_DIR).join(MANIFEST)));
        }
    }
    assert!(undone > 0, "a stop between the renames was tried");

    // And one of them opens, after the switch was undone.
    let stopped = faults.fork();
    stopped.rename_dir(&dir.join(SEALED_DIR), &dir.join("moved")).unwrap();
    let put_away = {
        let entries = done.read_dir(&dir).unwrap();
        let mut names = entries
            .into_iter()
            .map(|e| e.name)
            .filter(|n| n.starts_with(SEALED_CONFLICT));
        names.find(|n| !n.ends_with("x00000000")).unwrap()
    };
    stopped.rename_dir(&dir.join("moved"), &dir.join(put_away)).unwrap();
    assert!(undo_stopped_switch(&stopped, &dir).unwrap());
    let fs = sealed_on_faults(&stopped);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(listed(&fs, &dir), vec![id]);
}

#[test]
fn protection_stays_while_a_kept_version_needs_its_key() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    let kept = dir.join(format!("{SEALED_CONFLICT}1a2b3c4d"));
    mem.mkdir_all(&kept);
    let manifest = mem.get(&dir.join(SEALED_DIR).join(MANIFEST)).unwrap();
    mem.put(&kept.join(MANIFEST), &manifest);
    assert!(matches!(fs.unprotect(&dir), Err(ProtectError::OtherVersion)));
    // Even beside another key's header, as sync writes when it doesn't know which key opens the version.
    mem.put(&kept.join(format!("{SEALED_HEADER}99aa")), b"{}");
    assert!(matches!(fs.unprotect(&dir), Err(ProtectError::OtherVersion)));
    assert_eq!(fs.protection(&dir), Protection::Unlocked);
    assert_no_plain(&mem, &[SECRET_TEXT]);

    // A version with a key of its own keeps that key beside it, so it doesn't hold protection back.
    mem.put(
        &kept.join(MANIFEST),
        b"sealed with the key of another device, and long enough",
    );
    fs.unprotect(&dir).unwrap();
    assert!(mem.exists(&kept.join(MANIFEST)));
}
