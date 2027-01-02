//! Two or three devices syncing real note files through shared storage.
// checks-disable-file modifiability: one set of device tests on shared helpers; split it when it grows again

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::sync::Arc;

use common::*;
use opennote_core::format::tree_json::{read_section, write_section};
use opennote_core::id::{PageId, SectionId};
use opennote_core::store::fs::Fs;
use opennote_core::store::sealed::{SealedFs, Secret};
use opennote_core::store::std_fs::StdFs;
use opennote_core::{Limits, Timestamp, Timings};
use opennote_sync::{Backend, Engine, FolderBackend, MemoryBackend, SyncError};

fn pair() -> (MemoryBackend, Vec<Device>) {
    let store = MemoryBackend::new();
    let devices = devices(Arc::new(store.clone()), 2);
    (store, devices)
}

#[test]
fn files_reach_the_other_device_and_deletes_follow() {
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "Mitosis", 1, &[], 1_000, &[]));
    d[0].write(&format!("{p}/assets/01-photo.png"), &vec![9u8; 3 * 1024 * 1024 + 5]);
    d[0].write("Bio/todo.txt", b"buy a microscope");
    let report = d[0].engine.sync().expect("syncs");
    assert_eq!(report.summary.upload.len(), 3);
    assert_eq!(report.generation, Some(1));
    let report = d[1].engine.sync().expect("syncs");
    // The three files, and the `.history` snapshot of the page revision the first device uploaded (ADR 0089).
    assert_eq!(report.summary.download.len(), 4);
    assert!(d[0].read(&format!("{p}/.history/{}.json.gz", rev(1))).is_some());
    assert_eq!(d[1].files(), d[0].files());

    // Nothing changed: no head is written and nothing moves.
    let quiet = d[0].engine.sync().expect("syncs");
    assert!(quiet.summary.is_empty() && quiet.generation.is_none(), "{quiet:?}");

    d[1].remove("Bio/todo.txt");
    settle(&d, 3);
    assert_eq!(d[0].read("Bio/todo.txt"), None);
    assert_eq!(d[1].files(), d[0].files());
}

#[test]
fn storage_sees_no_names_titles_or_text() {
    let (store, d) = pair();
    d[0].write("Biology/notes.txt", b"The mitochondria is the powerhouse of the cell");
    d[0].write(
        &format!("{}/page.json", page_dir(1)),
        &page(1, "Secret plans", 1, &[], 1_000, &[]),
    );
    d[0].engine.sync().expect("syncs");
    for (name, bytes) in store.snapshot() {
        for needle in ["Biology", "notes", "Bio", "page"] {
            assert!(!name.contains(&needle.to_lowercase()), "{name} names {needle}");
        }
        for needle in [&b"mitochondria"[..], b"Secret plans", b"Biology", b"page.json"] {
            assert!(
                !bytes.windows(needle.len()).any(|w| w == needle),
                "{name} holds {needle:?}"
            );
        }
        if name.starts_with("c/") || name.starts_with("h/") {
            assert!(
                bytes.len() >= 512 && (bytes.len() - 40).is_power_of_two(),
                "{name} is padded: {}",
                bytes.len()
            );
        }
    }
}

#[test]
fn equal_chunks_are_stored_once() {
    let (store, d) = pair();
    let big = vec![5u8; 2 * 1024 * 1024];
    d[0].write("a/one.bin", &big);
    d[0].write("b/two.bin", &big);
    d[0].engine.sync().expect("syncs");
    let chunks = store.snapshot().keys().filter(|n| n.starts_with("c/")).count();
    assert_eq!(chunks, 1, "two files of two equal chunks are one chunk");
}

#[test]
fn concurrent_page_edits_keep_both_versions_as_a_conflict() {
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "Base", 1, &[], 1_000, &[]));
    settle(&d, 2);
    d[0].write(
        &format!("{p}/page.json"),
        &page(1, "Edited on the laptop", 2, &[1], 2_000, &[]),
    );
    d[1].write(
        &format!("{p}/page.json"),
        &page(1, "Edited on the desktop", 3, &[1], 3_000, &[]),
    );
    d[0].engine.sync().expect("syncs");
    let report = d[1].engine.sync().expect("syncs");
    assert_eq!(report.summary.conflicts.len(), 1, "{:?}", report.summary);
    settle(&d, 3);
    assert_eq!(d[0].files(), d[1].files());
    let kept = String::from_utf8(d[0].read(&format!("{p}/page.json")).expect("page")).expect("utf8");
    assert!(
        kept.contains("Edited on the desktop"),
        "the later save stays as page.json"
    );
    let other = d[0]
        .read(&format!("{p}/.conflicts/{}.json", rev(2)))
        .expect("the other version is kept");
    assert!(String::from_utf8(other).expect("utf8").contains("Edited on the laptop"));
}

#[test]
fn a_later_save_of_the_same_page_is_not_a_conflict() {
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "One", 1, &[], 1_000, &[]));
    d[1].write(&format!("{p}/page.json"), &page(1, "Two", 2, &[1], 2_000, &[]));
    d[0].engine.sync().expect("syncs");
    let report = d[1].engine.sync().expect("syncs");
    assert!(
        report.summary.conflicts.is_empty(),
        "revision 2 lists 1 among its ancestors"
    );
    settle(&d, 3);
    assert!(String::from_utf8(d[0].read(&format!("{p}/page.json")).expect("page"))
        .expect("utf8")
        .contains("Two"));
    assert!(!d[0].files().keys().any(|k| k.contains(".conflicts")));
}

#[test]
fn two_saves_that_name_each_other_as_ancestors_are_both_kept() {
    // Only a damaged or hostile page.json can do this. It used to mark both older and stop the round.
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "Laptop text", 2, &[3], 2_000, &[]));
    d[1].write(&format!("{p}/page.json"), &page(1, "Desktop text", 3, &[2], 3_000, &[]));
    d[0].engine.sync().expect("syncs");
    let report = d[1].engine.sync().expect("syncs");
    assert_eq!(report.summary.conflicts.len(), 1, "{:?}", report.summary);
    settle(&d, 3);
    assert_eq!(d[0].files(), d[1].files());
    let text: String = d[0]
        .files()
        .iter()
        .filter(|(k, _)| k.starts_with(&p))
        .map(|(_, v)| String::from_utf8_lossy(v).into_owned())
        .collect();
    assert!(text.contains("Laptop text") && text.contains("Desktop text"));
}

#[test]
fn section_lists_merge_by_the_cores_own_rule() {
    let (_, d) = pair();
    d[0].write(&section_path(), &section(&[(1, "Mitosis", 1_000)], 1_000));
    settle(&d, 2);
    d[0].write(
        &section_path(),
        &section(&[(1, "Mitosis", 1_000), (2, "Meiosis", 2_000)], 2_000),
    );
    d[1].write(
        &section_path(),
        &section(&[(1, "Mitosis and the cell cycle", 3_000)], 3_000),
    );
    settle(&d, 3);
    assert_eq!(d[0].files(), d[1].files());
    let merged = read_section(&d[0].read(&section_path()).expect("section"), &Limits::default()).expect("reads");
    let titles: Vec<_> = merged.pages.iter().map(|p| p.title.as_str()).collect();
    assert_eq!(titles.len(), 2, "both pages are listed: {titles:?}");
    assert!(titles.contains(&"Meiosis"));
    assert!(
        titles.contains(&"Mitosis and the cell cycle"),
        "the later change to an entry wins"
    );
    assert!(!d[0].files().keys().any(|k| k.contains("conflicted copy")));
}

#[test]
fn ordinary_files_changed_on_both_devices_keep_a_conflicted_copy() {
    let (_, d) = pair();
    d[0].write("Bio/todo.txt", b"base");
    settle(&d, 2);
    d[0].write("Bio/todo.txt", b"laptop");
    d[1].write("Bio/todo.txt", b"desktop");
    settle(&d, 3);
    let files = d[0].files();
    assert_eq!(files, d[1].files());
    let mut texts: Vec<_> = files
        .iter()
        .filter(|(k, _)| k.starts_with("Bio/todo"))
        .map(|(_, v)| v.clone())
        .collect();
    texts.sort();
    assert_eq!(texts, [b"desktop".to_vec(), b"laptop".to_vec()]);
    assert!(files
        .keys()
        .any(|k| k.starts_with("Bio/todo (conflicted copy ") && k.ends_with(").txt")));
}

#[test]
fn an_edit_beats_a_delete_made_without_seeing_it() {
    let (_, d) = pair();
    d[0].write("Bio/todo.txt", b"base");
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].remove("Bio/todo.txt");
    d[1].write("Bio/todo.txt", b"still needed");
    settle(&d, 3);
    assert_eq!(d[0].read("Bio/todo.txt").as_deref(), Some(&b"still needed"[..]));
    assert_eq!(d[0].files(), d[1].files());
}

#[test]
fn ink_a_page_still_points_at_comes_back_after_a_concurrent_delete() {
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "Sketch", 1, &[], 1_000, &[1]));
    d[0].write(&format!("{p}/{}", segment_name(1)), b"strokes one");
    settle(&d, 2);
    // The laptop rewrites the page into a new segment and drops the old one; the desktop adds ink meanwhile.
    d[0].write(&format!("{p}/page.json"), &page(1, "Sketch", 2, &[1], 2_000, &[2]));
    d[0].write(&format!("{p}/{}", segment_name(2)), b"strokes compacted");
    d[0].remove(&format!("{p}/{}", segment_name(1)));
    d[1].write(&format!("{p}/page.json"), &page(1, "Sketch", 3, &[1], 3_000, &[1, 3]));
    d[1].write(&format!("{p}/{}", segment_name(3)), b"strokes three");
    settle(&d, 4);
    assert_eq!(d[0].files(), d[1].files());
    for s in [1, 2, 3] {
        assert!(
            d[0].read(&format!("{p}/{}", segment_name(s))).is_some(),
            "segment {s} is there"
        );
    }
    assert!(d[0].read(&format!("{p}/.conflicts/{}.json", rev(2))).is_some());
}

#[test]
fn the_preview_changes_nothing() {
    let (store, d) = pair();
    d[0].write("Bio/todo.txt", b"x");
    let before = store.snapshot();
    let plan = d[0].engine.plan().expect("plans");
    assert_eq!(plan.summary.upload, ["Bio/todo.txt"]);
    assert_eq!(plan.summary.bytes_up, 1);
    assert_eq!(store.snapshot(), before, "a plan writes nothing to storage");
    assert!(
        !d[0].dir.path().join("state.json").exists(),
        "nor to the device's state"
    );
}

#[test]
fn a_file_changed_during_a_round_waits_and_nothing_is_lost() {
    let (_, d) = pair();
    d[0].write("Bio/todo.txt", b"base");
    settle(&d, 2);
    d[0].write("Bio/todo.txt", b"from the laptop");
    d[0].engine.sync().expect("syncs");
    let plan = d[1].engine.plan().expect("plans");
    assert_eq!(plan.summary.download, ["Bio/todo.txt"]);
    // The person types on the desktop between the plan and the write.
    d[1].write("Bio/todo.txt", b"typed meanwhile");
    let report = d[1].engine.apply(plan).expect("applies");
    assert_eq!(report.deferred, ["Bio/todo.txt"]);
    assert_eq!(d[1].read("Bio/todo.txt").as_deref(), Some(&b"typed meanwhile"[..]));
    settle(&d, 4);
    let mut texts: Vec<_> = d[0].files().into_values().collect();
    texts.sort();
    assert_eq!(texts, [b"from the laptop".to_vec(), b"typed meanwhile".to_vec()]);
    assert_eq!(d[0].files(), d[1].files());
}

#[test]
fn a_third_device_joins_by_pairing_code_and_catches_up() {
    let store = MemoryBackend::new();
    let backend: Arc<dyn Backend> = Arc::new(store.clone());
    let d = devices(backend.clone(), 1);
    d[0].write("Bio/todo.txt", b"x");
    d[0].engine.sync().expect("syncs");
    // The code is made at the time on the newest head: older than a day by it, a code no longer works.
    let now = opennote_sync::last_published(backend.as_ref(), d[0].engine.keys()).expect("lists")[&d[0].tag];
    let code = opennote_sync::vault::create_pairing(backend.as_ref(), d[0].engine.keys(), now).expect("pairs");
    let keys = opennote_sync::vault::join_with_code(backend.as_ref(), code.text(), now + 1).expect("joins");
    assert_eq!(keys.fingerprint(), d[0].engine.keys().fingerprint());
    let late = join(backend.clone(), "d9");
    late.engine.sync().expect("syncs");
    assert_eq!(late.files(), d[0].files());
}

#[test]
fn a_removed_device_stops_syncing_and_keeps_its_notes() {
    let (store, d) = pair();
    d[1].write("Bio/todo.txt", b"mine");
    d[1].engine.sync().expect("syncs");
    opennote_sync::vault::remove_device(&store, d[0].engine.keys(), "d1", 5).expect("removes");
    assert_eq!(d[1].engine.sync().unwrap_err(), SyncError::Removed);
    assert_eq!(d[1].read("Bio/todo.txt").as_deref(), Some(&b"mine"[..]));
    d[0].engine.sync().expect("the other device still syncs");
    assert_eq!(d[0].read("Bio/todo.txt").as_deref(), Some(&b"mine"[..]));
}

#[test]
fn a_rolled_back_head_is_noticed_and_can_be_trusted_on_purpose() {
    let (store, d) = pair();
    d[0].write("Bio/todo.txt", b"one");
    d[0].engine.sync().expect("syncs");
    let old = store.snapshot();
    d[0].write("Bio/todo.txt", b"two");
    d[0].engine.sync().expect("syncs");
    d[1].engine.sync().expect("syncs");
    // The storage goes back to an older copy, as a restore from a backup or a hostile server would.
    for name in store.snapshot().keys() {
        store.remove_raw(name);
    }
    for (name, bytes) in old {
        store.set_raw(&name, bytes);
    }
    assert_eq!(d[1].engine.sync().unwrap_err(), SyncError::Rollback);
    assert_eq!(
        d[1].read("Bio/todo.txt").as_deref(),
        Some(&b"two"[..]),
        "nothing changed here"
    );
    d[1].engine.trust_storage().expect("trusts");
    d[1].engine.sync().expect("syncs after trusting");
    assert_eq!(
        d[1].read("Bio/todo.txt").as_deref(),
        Some(&b"two"[..]),
        "and keeps its newer file"
    );
}

#[test]
fn an_older_vault_header_put_back_is_a_rollback_on_every_device_that_saw_the_newer() {
    let (store, d) = pair();
    d[0].write("Bio/todo.txt", b"one");
    settle(&d, 2);
    let old_header = store.get("vault").expect("get").expect("vault");
    assert_eq!(
        d[0].engine.state().expect("state").vault,
        3,
        "made, then d0 and d1 added"
    );
    // A third device joins and is removed again: two more header changes that everyone sees.
    let late = join(Arc::new(store.clone()), "d2");
    opennote_sync::vault::remove_device(&store, late.engine.keys(), "d2", 1).expect("removes");
    settle(&d, 2);
    assert_eq!(d[1].engine.state().expect("state").vault, 5);
    // Storage puts the old header back, as an old copy of the folder or a hostile server would.
    store.set_raw("vault", old_header);
    for device in &d {
        assert_eq!(device.engine.sync().unwrap_err(), SyncError::Rollback, "{}", device.tag);
    }
    d[0].engine.trust_storage().expect("trusts on purpose");
    d[0].engine.sync().expect("syncs after trusting");
}

#[test]
fn unused_chunks_go_only_after_the_grace_period_and_every_device_moved_on() {
    let (store, d) = pair();
    d[0].write("Bio/big.bin", &[1u8; 10]);
    settle(&d, 2);
    d[0].write("Bio/big.bin", &[2u8; 10]);
    settle(&d, 2);
    let chunks = || store.snapshot().keys().filter(|n| n.starts_with("c/")).count();
    assert_eq!(chunks(), 2);
    let day = 24 * 60 * 60 * 1000;
    // The path is live with new bytes, so the old chunk is unused.
    assert_eq!(d[0].engine.collect_garbage(0).expect("marks"), 0, "first only marked");
    assert_eq!(
        d[0].engine.collect_garbage(8 * day).expect("waits"),
        0,
        "no device wrote a newer head yet"
    );
    d[1].write("Bio/other.txt", b"x");
    settle(&d, 2);
    assert_eq!(
        d[0].engine.collect_garbage(8 * day).expect("waits"),
        0,
        "one newer head isn't enough: a round may have been under way at the mark"
    );
    d[1].write("Bio/third.txt", b"y");
    settle(&d, 2);
    assert_eq!(d[0].engine.collect_garbage(8 * day).expect("collects"), 1);
    assert_eq!(chunks(), 3, "the old chunk went, and the two new files' chunks came");
    settle(&d, 2);
    assert_eq!(d[1].read("Bio/big.bin"), Some(vec![2u8; 10]));
}

#[test]
fn deleted_files_keep_their_chunks_for_a_concurrent_edit() {
    let (store, d) = pair();
    d[0].write("Bio/a.txt", b"keep me");
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].remove("Bio/a.txt");
    settle(&d, 2);
    let day = 24 * 60 * 60 * 1000;
    d[0].engine.collect_garbage(0).expect("marks");
    d[0].write("Bio/x.txt", b"x");
    d[1].write("Bio/y.txt", b"y");
    settle(&d, 2);
    assert_eq!(
        d[0].engine.collect_garbage(8 * day).expect("collects"),
        0,
        "a tombstone still refers to it"
    );
    assert!(store.snapshot().keys().filter(|n| n.starts_with("c/")).count() >= 3);
}

const SEALED: &str = "Bio/s1/.sealed";

/// The sealed folders of the section on a device: each folder's manifest bytes and the blob names beside it.
fn sealed_sets(d: &Device) -> Vec<(Vec<u8>, std::collections::BTreeSet<String>)> {
    let mut sets: std::collections::BTreeMap<String, (Vec<u8>, std::collections::BTreeSet<String>)> =
        Default::default();
    for (path, bytes) in d.files() {
        let Some(rest) = path.strip_prefix("Bio/s1/") else {
            continue;
        };
        let Some((folder, name)) = rest.split_once('/') else {
            continue;
        };
        if !folder.starts_with(".sealed") {
            continue;
        }
        let set = sets.entry(folder.to_owned()).or_default();
        if name == "manifest" {
            set.0 = bytes;
        } else {
            set.1.insert(name.to_owned());
        }
    }
    sets.into_values().collect()
}

fn names(list: &[&str]) -> std::collections::BTreeSet<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn sealed_blobs_deleted_by_a_second_reseal_do_not_come_back() {
    let (_, d) = pair();
    // As in every notebook: a file the re-seals don't touch shows that the folder was not emptied.
    d[0].write("Bio/notebook.json", b"{}");
    d[0].write(&format!("{SEALED}/manifest"), b"sealed manifest one");
    d[0].write(&format!("{SEALED}/aaaa"), b"blob a");
    settle(&d, 2);
    // Each re-seal writes a new blob, a new manifest, and deletes the old blob, as the core does.
    for (round, (manifest, new, old)) in [
        (&b"sealed manifest two"[..], "bbbb", "aaaa"),
        (b"sealed manifest three", "cccc", "bbbb"),
        (b"sealed manifest four", "dddd", "cccc"),
    ]
    .into_iter()
    .enumerate()
    {
        d[0].write(&format!("{SEALED}/{new}"), format!("blob {round}").as_bytes());
        d[0].write(&format!("{SEALED}/manifest"), manifest);
        d[0].remove(&format!("{SEALED}/{old}"));
        settle(&d, 3);
    }
    for device in &d {
        assert_eq!(
            sealed_sets(device),
            vec![(b"sealed manifest four".to_vec(), names(&["dddd"]))],
            "{}: only the newest blob stays",
            device.tag
        );
    }
}

#[test]
fn a_protected_section_changed_on_two_devices_keeps_both_whole() {
    let (_, d) = pair();
    d[0].write("Bio/notebook.json", b"{}");
    d[0].write(&format!("{SEALED}/manifest"), b"base manifest");
    d[0].write(&format!("{SEALED}/aaaa"), b"blob a");
    settle(&d, 2);
    // The laptop re-seals the one file: a new blob, and the old one goes. The desktop adds a file and keeps it.
    d[0].write(&format!("{SEALED}/bbbb"), b"blob b");
    d[0].write(&format!("{SEALED}/manifest"), b"laptop manifest: bbbb");
    d[0].remove(&format!("{SEALED}/aaaa"));
    d[1].write(&format!("{SEALED}/cccc"), b"blob c");
    d[1].write(&format!("{SEALED}/manifest"), b"desktop manifest: aaaa cccc");
    d[0].engine.sync().expect("syncs");
    let report = d[1].engine.sync().expect("syncs");
    assert_eq!(report.summary.conflicts.len(), 1, "{:?}", report.summary);
    let conflict = &report.summary.conflicts[0];
    assert_eq!(conflict.path, format!("{SEALED}/manifest"));
    assert!(
        conflict.kept_as.starts_with("Bio/s1/.sealed-conflict-") && conflict.kept_as.ends_with("/manifest"),
        "{conflict:?}"
    );
    settle(&d, 4);
    assert_eq!(d[0].files(), d[1].files(), "the devices agree");
    let needs = [
        (b"laptop manifest: bbbb".to_vec(), names(&["bbbb"])),
        (b"desktop manifest: aaaa cccc".to_vec(), names(&["aaaa", "cccc"])),
    ];
    let sets = sealed_sets(&d[0]);
    assert_eq!(
        sets.len(),
        2,
        "the section's sealed files and the other version: {sets:?}"
    );
    for (manifest, blobs) in &needs {
        let (_, has) = sets
            .iter()
            .find(|(m, _)| m == manifest)
            .expect("both versions are kept");
        assert!(has.is_superset(blobs), "{}: {has:?}", String::from_utf8_lossy(manifest));
    }
    assert!(!d[0].files().keys().any(|k| k.contains(".opennote/conflicts")));
    let quiet = d[0].engine.sync().expect("syncs");
    assert!(
        quiet.summary.is_empty() && quiet.generation.is_none(),
        "{:?}",
        quiet.summary
    );
}

/// The protected section of the tests below, in a device's `Bio` notebook.
fn section_folder(d: &Device) -> std::path::PathBuf {
    d.root().join(section_path()).parent().expect("folder").to_path_buf()
}

/// The app's file system on a device, which seals protected sections.
fn sealed_fs(d: &Device) -> SealedFs {
    let inner = Arc::new(StdFs::new(&Timings::default()));
    SealedFs::new(inner, d.dir.path().join("journal"))
}

fn passphrase() -> Secret<'static> {
    Secret::Password(PASS)
}

/// Two devices that share a file these tests leave alone, as a real notebook has. Without one, protecting its only
/// section changes every file, and sync takes the folder for another one.
fn pair_with_a_file() -> Vec<Device> {
    let (_, d) = pair();
    d[0].write("Bio/notebook.json", b"{}");
    d
}

/// Two devices with one section of one page, which the first has just protected and not yet synced.
fn protected_on_the_first() -> (Vec<Device>, SealedFs) {
    let d = pair_with_a_file();
    d[0].write(&section_path(), &section(&[(1, "One", 1_000)], 1_000));
    d[0].write(
        &format!("{}/page.json", page_dir(1)),
        &page(1, "One", 1, &[], 1_000, &[]),
    );
    settle(&d, 2);
    let fs = sealed_fs(&d[0]);
    let id = SectionId(id(1)).to_string();
    fs.protect(&section_folder(&d[0]), &id, PASS).expect("protects");
    (d, fs)
}

/// The public `section.json` of a device, which must be a protected one.
fn assert_protected(d: &Device) {
    let bytes = d.read(&section_path()).expect("section.json");
    let file = read_section(&bytes, &Limits::default()).expect("reads");
    assert!(file.encryption.is_some(), "{}: the key header is there", d.tag);
    assert!(file.pages.is_empty(), "{}: no page is listed in the open", d.tag);
}

/// Locks and unlocks the section on a device, and returns its title and the pages it lists and can open.
fn open_section(d: &Device) -> (String, BTreeSet<PageId>) {
    let (fs, dir) = (sealed_fs(d), section_folder(d));
    let id = SectionId(id(1)).to_string();
    fs.unlock(&dir, &id, passphrase()).expect("unlocks");
    let bytes = fs.read(&dir.join("section.json"), 1 << 20).expect("sealed section");
    let file = read_section(&bytes, &Limits::default()).expect("reads");
    for entry in &file.pages {
        fs.read(&dir.join(entry.id.to_string()).join("page.json"), 1 << 20)
            .expect("the page opens");
    }
    (file.title, file.pages.iter().map(|e| e.id).collect())
}

/// Syncs both devices until they agree, with `first` going first.
fn settle_from(d: &[Device], first: usize) {
    for i in [first, 1 - first, first, 1 - first, first] {
        d[i].engine.sync().expect("syncs");
    }
    assert_eq!(d[0].files(), d[1].files(), "the devices agree");
}

fn renamed(bytes: &[u8]) -> Vec<u8> {
    let mut file = read_section(bytes, &Limits::default()).expect("reads");
    file.title = "Renamed".into();
    file.changed = Timestamp::from_unix_ms(5_000);
    write_section(&file)
}

#[test]
fn protecting_on_one_device_and_renaming_on_another_keeps_the_key_and_every_page() {
    for first in [0, 1] {
        let (d, _) = protected_on_the_first();
        let bytes = d[1].read(&section_path()).expect("section.json");
        d[1].write(&section_path(), &renamed(&bytes));
        settle_from(&d, first);
        for device in &d {
            assert_protected(device);
        }
        let (title, pages) = open_section(&d[1]);
        assert_eq!(title, "Renamed");
        assert_eq!(pages, BTreeSet::from([PageId(id(1))]));
    }
}

#[test]
fn pages_added_and_edited_while_another_device_protected_the_section_are_all_kept() {
    let edited = page(1, "Edited", 3, &[1], 3_000, &[]);
    for first in [0, 1] {
        let (d, _) = protected_on_the_first();
        let two_pages = section(&[(1, "One", 1_000), (2, "Two", 2_000)], 2_000);
        d[1].write(&section_path(), &renamed(&two_pages));
        d[1].write(
            &format!("{}/page.json", page_dir(2)),
            &page(2, "Two", 2, &[], 2_000, &[]),
        );
        d[1].write(&format!("{}/page.json", page_dir(1)), &edited);
        settle_from(&d, first);
        for device in &d {
            assert_protected(device);
        }
        let (title, pages) = open_section(&d[0]);
        assert_eq!(title, "Renamed");
        assert_eq!(pages, BTreeSet::from([PageId(id(1)), PageId(id(2))]));
        for n in [1, 2] {
            let plain = d[0].read(&format!("{}/page.json", page_dir(n)));
            assert_eq!(plain, None, "no plain copy of page {n} stays");
        }
        // The other device gets the sealed pages, and the edit is there as the page's other version.
        settle_from(&d, 0);
        let (_, pages) = open_section(&d[1]);
        assert_eq!(pages, BTreeSet::from([PageId(id(1)), PageId(id(2))]));
        let (fs, dir) = (sealed_fs(&d[1]), section_folder(&d[1]));
        fs.unlock(&dir, &SectionId(id(1)).to_string(), passphrase())
            .expect("unlocks");
        let conflicts = dir.join(PageId(id(1)).to_string()).join(".conflicts");
        let kept = fs.read_dir(&conflicts).expect("the other version is kept");
        assert_eq!(kept.len(), 1);
        assert_eq!(fs.read(&conflicts.join(&kept[0].name), 1 << 20).expect("reads"), edited);
    }
}

/// The second device unlocks the section, changes it, and the first removes protection before seeing that.
fn removal_against(change: impl Fn(&SealedFs, &std::path::Path), first: usize) -> Vec<Device> {
    let (d, fs) = protected_on_the_first();
    settle(&d, 3);
    let theirs = sealed_fs(&d[1]);
    let dir = section_folder(&d[1]);
    theirs
        .unlock(&dir, &SectionId(id(1)).to_string(), passphrase())
        .expect("unlocks");
    change(&theirs, &dir);
    fs.unprotect(&section_folder(&d[0]), true).expect("removes protection");
    settle_from(&d, first);
    d
}

#[test]
fn removing_protection_while_another_device_renames_the_section_keeps_it_protected_and_whole() {
    for first in [0, 1] {
        let d = removal_against(
            |fs, dir| {
                let path = dir.join("section.json");
                let bytes = fs.read(&path, 1 << 20).expect("reads");
                fs.replace_durable(&path, &renamed(&bytes)).expect("renames");
            },
            first,
        );
        for device in &d {
            assert_protected(device);
            let (title, pages) = open_section(device);
            assert_eq!(title, "Renamed");
            assert_eq!(pages, BTreeSet::from([PageId(id(1))]));
        }
    }
}

#[test]
fn removing_protection_while_another_device_edits_a_page_keeps_the_edit_openable() {
    let edited = page(1, "Edited", 2, &[1], 2_000, &[]);
    for first in [0, 1] {
        let d = removal_against(
            |fs, dir| {
                let path = dir.join(PageId(id(1)).to_string()).join("page.json");
                fs.replace_durable(&path, &edited).expect("edits");
            },
            first,
        );
        assert_protected(&d[0]);
        let (_, pages) = open_section(&d[0]);
        assert_eq!(pages, BTreeSet::from([PageId(id(1))]));
        let fs = sealed_fs(&d[0]);
        let dir = section_folder(&d[0]);
        fs.unlock(&dir, &SectionId(id(1)).to_string(), passphrase())
            .expect("unlocks");
        let path = dir.join(PageId(id(1)).to_string()).join("page.json");
        assert_eq!(fs.read(&path, 1 << 20).expect("reads"), edited);
        // Removing protection again now brings every file back.
        fs.unprotect(&dir, true).expect("removes protection");
        assert_eq!(d[0].read(&format!("{}/page.json", page_dir(1))), Some(edited.clone()));
    }
}

const OTHER_PASS: &str = "staple battery horse correct";

/// Writes `section.json` with its key header changed.
fn write_header(d: &Device, bytes: &[u8], change: impl Fn(&mut serde_json::Value)) {
    let mut file = read_section(bytes, &Limits::default()).expect("reads");
    change(file.encryption.as_mut().expect("a key header"));
    d.write(&section_path(), &write_section(&file));
}

/// Makes the key header one from a version before key IDs.
fn remove_key_id(d: &Device) {
    let bytes = d.read(&section_path()).expect("section.json");
    write_header(d, &bytes, |header| {
        header.as_object_mut().expect("an object").remove("key_id");
    });
}

/// Both devices protect the section before they sync, the second with this password. `old` is one that runs a
/// version from before key IDs.
fn protected_on_both(password: &str, old: Option<usize>) -> Vec<Device> {
    let (d, _) = protected_on_the_first();
    d[1].write(
        &format!("{}/page.json", page_dir(1)),
        &page(1, "Edited", 2, &[1], 2_000, &[]),
    );
    sealed_fs(&d[1])
        .protect(&section_folder(&d[1]), &SectionId(id(1)).to_string(), password)
        .expect("protects");
    if let Some(old) = old {
        remove_key_id(&d[old]);
    }
    d
}

fn opens(d: &Device, password: &str) -> bool {
    let id = SectionId(id(1)).to_string();
    sealed_fs(d)
        .prepare_unlock(&section_folder(d), &id, Secret::Password(password))
        .is_ok()
}

/// Which device's password opens the section, on both devices.
fn winner(d: &[Device]) -> usize {
    let found: Vec<usize> = [PASS, OTHER_PASS]
        .into_iter()
        .enumerate()
        .filter(|(_, password)| d.iter().all(|device| opens(device, password)))
        .map(|(i, _)| i)
        .collect();
    assert_eq!(found.len(), 1, "one password opens the section on both devices");
    found[0]
}

/// Puts the kept version in the section's place with the header kept beside it, and opens it.
fn assert_kept_version_opens(d: &Device, password: &str) {
    let dir = section_folder(d);
    let names = |at: &std::path::Path, start: &str| -> Vec<std::path::PathBuf> {
        let entries = std::fs::read_dir(at).expect("lists");
        let paths = entries.map(|e| e.expect("an entry").path());
        paths
            .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(start)))
            .collect()
    };
    let kept = names(&dir, ".sealed-conflict-");
    assert_eq!(kept.len(), 1, "{kept:?}");
    let headers = names(&kept[0], "header-");
    assert_eq!(headers.len(), 1, "{headers:?}");
    let header: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&headers[0]).expect("reads")).expect("a header");
    let bytes = d.read(&section_path()).expect("section.json");
    write_header(d, &bytes, |current| *current = header.clone());
    std::fs::rename(dir.join(".sealed"), dir.join("set-aside")).expect("moves");
    std::fs::rename(&kept[0], dir.join(".sealed")).expect("moves");
    assert!(opens(d, password), "the other version opens with its own password");
}

#[test]
fn a_section_both_devices_protected_opens_with_one_password_and_keeps_the_other_version() {
    for (first, old) in [(0, None), (1, None), (0, Some(0)), (1, Some(0))] {
        let d = protected_on_both(OTHER_PASS, old);
        settle_from(&d, first);
        for device in &d {
            assert_protected(device);
        }
        let won = winner(&d);
        assert_kept_version_opens(&d[0], [OTHER_PASS, PASS][won]);
    }
}

#[test]
fn a_section_both_devices_protected_with_the_same_password_keeps_the_other_version_too() {
    let d = protected_on_both(PASS, None);
    settle_from(&d, 0);
    assert!(d.iter().all(|device| opens(device, PASS)));
    assert_kept_version_opens(&d[1], PASS);
}

#[test]
fn protecting_again_while_another_device_edits_keeps_each_key_with_its_version() {
    let edited = page(1, "Edited", 2, &[1], 2_000, &[]);
    for (first, old) in [(0, false), (1, false), (0, true), (1, true)] {
        let (d, fs) = protected_on_the_first();
        if old {
            remove_key_id(&d[0]);
        }
        settle(&d, 3);
        let (dir, section) = (section_folder(&d[1]), SectionId(id(1)).to_string());
        let theirs = sealed_fs(&d[1]);
        theirs.unlock(&dir, &section, passphrase()).expect("unlocks");
        let path = dir.join(PageId(id(1)).to_string()).join("page.json");
        theirs.replace_durable(&path, &edited).expect("edits");
        let own = section_folder(&d[0]);
        fs.unprotect(&own, true).expect("removes protection");
        fs.protect(&own, &section, OTHER_PASS).expect("protects again");
        settle_from(&d, first);
        let won = winner(&d);
        assert_kept_version_opens(&d[0], [OTHER_PASS, PASS][won]);
    }
}

#[test]
fn a_header_an_older_version_put_beside_the_wrong_sealed_files_is_put_right() {
    // Which device's sealed files stay depends on their random bytes. This needs the first one's.
    let mut tries = std::iter::repeat_with(|| {
        let d = protected_on_both(OTHER_PASS, None);
        let own = d[1].read(&section_path()).expect("section.json");
        d[0].engine.sync().expect("syncs");
        d[1].engine.sync().expect("syncs");
        (opens(&d[1], PASS), d, own)
    });
    let (_, d, own) = tries.by_ref().take(30).find(|(first, ..)| *first).expect("a try");
    // The second device's merge keeps its own header, as an older version's could, and the first one hasn't seen it.
    d[1].write(&section_path(), &own);
    d[1].engine.sync().expect("syncs");
    assert!(!opens(&d[1], PASS) && !opens(&d[1], OTHER_PASS), "neither opens now");
    settle_from(&d, 0);
    assert_eq!(winner(&d), 0);
    assert_kept_version_opens(&d[1], OTHER_PASS);
}

#[test]
fn a_key_header_goes_with_sealed_files_that_were_removed() {
    let d = pair_with_a_file();
    let protected = |title: &str, changed| {
        let mut file = read_section(&section(&[], changed), &Limits::default()).expect("reads");
        file.title = title.into();
        file.encryption = Some(serde_json::json!({"v": 1}));
        write_section(&file)
    };
    d[0].write(&section_path(), &protected("Cells", 1_000));
    let manifest = format!("{}/.sealed/manifest", section_path().trim_end_matches("/section.json"));
    d[0].write(&manifest, b"sealed");
    settle(&d, 2);
    d[0].remove(&manifest);
    d[0].write(&section_path(), &section(&[(1, "One", 1_000)], 1_000));
    d[1].write(&section_path(), &protected("Renamed", 5_000));
    settle_from(&d, 0);
    let bytes = d[0].read(&section_path()).expect("section.json");
    let file = read_section(&bytes, &Limits::default()).expect("reads");
    assert_eq!((file.encryption, file.title.as_str()), (None, "Renamed"));
    assert_eq!(file.pages.len(), 1);
}

/// Storage where another device's garbage collection removes `victim` just before this device writes its head.
struct CollectedMeanwhile {
    inner: MemoryBackend,
    victim: std::sync::Mutex<Option<String>>,
}

impl Backend for CollectedMeanwhile {
    fn get(&self, name: &str) -> opennote_sync::Result<Option<Vec<u8>>> {
        self.inner.get(name)
    }
    fn put(&self, name: &str, bytes: &[u8]) -> opennote_sync::Result<()> {
        if name.starts_with("h/") {
            if let Some(victim) = self.victim.lock().expect("lock").take() {
                self.inner.delete(&victim)?;
            }
        }
        self.inner.put(name, bytes)
    }
    fn exists(&self, name: &str) -> opennote_sync::Result<bool> {
        self.inner.exists(name)
    }
    fn list(&self, prefix: &str) -> opennote_sync::Result<Vec<String>> {
        self.inner.list(prefix)
    }
    fn delete(&self, name: &str) -> opennote_sync::Result<()> {
        self.inner.delete(name)
    }
}

#[test]
fn a_chunk_collected_while_a_round_reused_it_is_sent_again() {
    let store = MemoryBackend::new();
    let shared = Arc::new(CollectedMeanwhile {
        inner: store.clone(),
        victim: std::sync::Mutex::new(None),
    });
    let mut d = devices(shared.clone(), 2);
    d[0].write("Bio/old.txt", b"bytes that come back");
    settle(&d, 2);
    let chunk = store
        .snapshot()
        .keys()
        .find(|n| n.starts_with("c/"))
        .expect("the old file's chunk")
        .clone();
    // Changed, so no head refers to the first bytes any more, and garbage collection may take their chunk.
    d[0].write("Bio/old.txt", b"something else");
    settle(&d, 2);
    // The same bytes come back under a new name: storage still has the chunk, so the round reuses it, and then
    // another device collects it just before this round writes its head.
    d[0].write("Bio/new.txt", b"bytes that come back");
    *shared.victim.lock().expect("lock") = Some(chunk.clone());
    d[0].engine.sync().expect("syncs");
    assert!(store.exists(&chunk).expect("exists"), "the round sent the chunk again");
    d[1].restart(Arc::new(store.clone()));
    d[1].engine.sync().expect("the other device finds everything");
    assert_eq!(d[1].read("Bio/new.txt").as_deref(), Some(&b"bytes that come back"[..]));
}

#[test]
fn a_moved_file_is_copied_from_its_old_place_without_storage() {
    let (store, mut d) = pair();
    let big = vec![9u8; 3 * 1024 * 1024 + 11];
    d[0].write("Bio/assets/recording.webm", &big);
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].write("Bio/moved/recording.webm", &big);
    d[0].remove("Bio/assets/recording.webm");
    d[0].engine.sync().expect("syncs");
    // Without the chunks in storage, the only way to the moved file is the copy already on this device.
    for name in store.snapshot().keys().filter(|n| n.starts_with("c/")) {
        store.remove_raw(name);
    }
    d[1].restart(Arc::new(store.clone()));
    d[1].engine.sync().expect("syncs from the local copy");
    assert_eq!(d[1].read("Bio/moved/recording.webm"), Some(big));
    assert_eq!(d[1].read("Bio/assets/recording.webm"), None);
}

#[test]
fn paths_that_differ_only_in_case_end_up_the_same_on_every_device() {
    let (_, d) = pair();
    d[0].write("Bio/Todo.txt", b"upper");
    d[1].write("Bio/todo.txt", b"lower");
    d[0].engine.sync().expect("syncs");
    let report = d[1].engine.sync().expect("syncs");
    assert_eq!(report.summary.conflicts.len(), 1, "{:?}", report.summary);
    assert_eq!(report.summary.conflicts[0].path, "Bio/Todo.txt");
    settle(&d, 4);
    let files = d[0].files();
    assert_eq!(files, d[1].files(), "both devices hold the same files");
    let mut kept: Vec<_> = files.values().map(|b| b.as_slice()).collect();
    kept.sort();
    assert_eq!(kept, [&b"lower"[..], &b"upper"[..]], "neither text was lost");
    assert_eq!(files.get("Bio/Todo.txt").map(Vec::as_slice), Some(&b"upper"[..]));
    assert!(files
        .keys()
        .any(|p| p.starts_with("Bio/todo (conflicted copy ") && p.ends_with(").txt")));
}

#[test]
fn a_tombstone_every_device_took_in_leaves_the_heads_after_the_grace_period() {
    let (store, d) = pair();
    d[0].write("Bio/a.txt", b"gone soon");
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].remove("Bio/a.txt");
    settle(&d, 2);
    let has = |dev: &Device| dev.engine.state().expect("state").files.contains_key("Bio/a.txt");
    assert!(has(&d[0]) && has(&d[1]), "both keep the delete");
    let day = 24 * 60 * 60 * 1000;
    for dev in &d {
        dev.engine.collect_garbage(0).expect("marks");
    }
    for n in 0..2 {
        d[0].write(&format!("Bio/x{n}.txt"), b"x");
        d[1].write(&format!("Bio/y{n}.txt"), b"y");
        settle(&d, 2);
    }
    for dev in &d {
        dev.engine.collect_garbage(8 * day).expect("collects");
    }
    settle(&d, 3);
    assert!(!has(&d[0]) && !has(&d[1]), "the delete left both devices");
    // No head names the path any more: a device joining now never hears of it.
    let late = join(Arc::new(store.clone()), "d2");
    late.engine.sync().expect("syncs");
    assert!(!has(&late));
    assert_eq!(late.files().len(), 5);
}

#[test]
fn a_tombstone_stays_while_a_device_has_not_taken_it_in() {
    let (_, d) = pair();
    d[0].write("Bio/a.txt", b"x");
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].remove("Bio/a.txt");
    d[0].engine.sync().expect("syncs");
    let day = 24 * 60 * 60 * 1000;
    d[0].engine.collect_garbage(0).expect("marks");
    // The other device is away: it still has the file and hasn't seen the delete.
    for n in 0..3 {
        d[0].write(&format!("Bio/x{n}.txt"), b"x");
        d[0].engine.sync().expect("syncs");
    }
    d[0].engine.collect_garbage(8 * day).expect("collects");
    assert!(d[0].engine.state().expect("state").files.contains_key("Bio/a.txt"));
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt"), None, "the delete still reaches it");
    assert_eq!(d[0].read("Bio/a.txt"), None, "and the file doesn't come back");
}

const NOTES: [&str; 3] = ["Bio/a.txt", "Bio/b.txt", "Bio/c.txt"];

/// Two devices that both hold [`NOTES`].
fn synced_pair() -> (MemoryBackend, Vec<Device>) {
    let (store, d) = pair();
    for path in NOTES {
        d[0].write(path, path.as_bytes());
    }
    settle(&d, 2);
    (store, d)
}

#[test]
fn switching_to_an_empty_notes_folder_deletes_nothing_and_fills_it() {
    let (store, mut d) = synced_pair();
    let before = d[1].files();
    d[0].folder = "other".into();
    fs::create_dir_all(d[0].root()).expect("folder");
    d[0].restart(Arc::new(store.clone()));
    let preview = d[0].engine.plan().expect("plans");
    assert!(preview.summary.delete.is_empty(), "{:?}", preview.summary);
    assert_eq!(preview.summary.download, NOTES);
    d[0].engine.sync().expect("syncs");
    d[1].engine.sync().expect("syncs");
    assert_eq!(d[0].files(), before);
    assert_eq!(d[1].files(), before);
}

#[test]
fn a_missing_notes_folder_stops_the_round_and_deletes_nothing() {
    let (_, d) = synced_pair();
    let before = d[1].files();
    fs::remove_dir_all(d[0].root()).expect("removes");
    assert!(matches!(d[0].engine.sync(), Err(SyncError::Local(_))));
    assert!(!d[0].root().exists(), "the folder isn't made again");
    d[1].engine.sync().expect("syncs");
    assert_eq!(d[1].files(), before);
}

#[test]
fn a_moved_notes_folder_keeps_syncing_edits_and_deletes() {
    let (store, mut d) = synced_pair();
    let old = d[0].root();
    d[0].folder = "moved".into();
    fs::rename(old, d[0].root()).expect("moves");
    d[0].restart(Arc::new(store.clone()));
    // The first round after the move records the new folder; a delete before it would come back.
    settle(&d, 1);
    d[0].write("Bio/a.txt", b"edited after the move");
    d[0].remove("Bio/b.txt");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt").as_deref(), Some(&b"edited after the move"[..]));
    assert_eq!(d[1].read("Bio/b.txt"), None);
    assert_eq!(d[1].files(), d[0].files());
}

#[test]
fn deleting_some_files_deletes_them_but_an_emptied_folder_fills_again() {
    let (_, d) = synced_pair();
    d[0].remove("Bio/a.txt");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt"), None);
    let before = d[1].files();
    d[0].remove("Bio/b.txt");
    d[0].remove("Bio/c.txt");
    settle(&d, 3);
    assert_eq!(d[0].files(), before);
    assert_eq!(d[1].files(), before);
}

#[test]
fn a_crash_while_an_emptied_folder_fills_again_deletes_nothing() {
    for points in 0.. {
        assert!(points < 100, "the round ends");
        let (store, mut d) = synced_pair();
        let before = d[1].files();
        for path in NOTES {
            d[0].remove(path);
        }
        d[0].engine.fail_after(Some(points));
        let crashed = d[0].engine.sync();
        d[0].restart(Arc::new(store.clone()));
        settle(&d, 4);
        assert_eq!(d[0].files(), before, "after {points} points");
        assert_eq!(d[1].files(), before, "after {points} points");
        if crashed.is_ok() {
            break;
        }
    }
}

#[test]
fn a_state_from_before_the_folder_was_recorded_still_loads() {
    let (_, d) = synced_pair();
    let path = d[0].dir.path().join("state.json");
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).expect("state")).expect("json");
    json.as_object_mut().expect("object").remove("folder");
    fs::write(&path, serde_json::to_vec(&json).expect("json")).expect("writes");
    assert!(d[0].engine.state().expect("loads").folder.is_empty());
    // The folder may be another one, so the first round deletes nothing. After it, deletes work again.
    d[0].remove("Bio/a.txt");
    settle(&d, 3);
    assert!(d[1].read("Bio/a.txt").is_some());
    assert_eq!(d[0].files(), d[1].files());
    assert!(!d[0].engine.state().expect("state").folder.is_empty(), "recorded now");
    d[0].remove("Bio/a.txt");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt"), None);
}

#[test]
fn another_folder_chosen_before_the_folder_was_recorded_deletes_nothing() {
    let (store, mut d) = synced_pair();
    let before = d[1].files();
    let path = d[0].dir.path().join("state.json");
    let mut json: serde_json::Value = serde_json::from_slice(&fs::read(&path).expect("state")).expect("json");
    json.as_object_mut().expect("object").remove("folder");
    fs::write(&path, serde_json::to_vec(&json).expect("json")).expect("writes");
    // The new folder holds one of the known paths, unchanged.
    let old = d[0].root().join("Bio/a.txt");
    d[0].folder = "other".into();
    fs::create_dir_all(d[0].root().join("Bio")).expect("makes");
    fs::rename(old, d[0].root().join("Bio/a.txt")).expect("moves");
    d[0].restart(Arc::new(store.clone()));
    settle(&d, 3);
    assert_eq!(d[1].files(), before);
    assert_eq!(d[0].files(), before);
}

#[test]
fn a_new_notebook_with_an_old_name_in_an_emptied_folder_deletes_nothing() {
    let (_, d) = synced_pair();
    for path in NOTES {
        d[0].remove(path);
    }
    d[0].write("Bio/a.txt", b"a new notebook");
    settle(&d, 3);
    for path in ["Bio/b.txt", "Bio/c.txt"] {
        assert_eq!(d[1].read(path).as_deref(), Some(path.as_bytes()));
    }
    assert_eq!(d[0].files(), d[1].files());
}

#[test]
fn a_round_says_how_many_pages_came_back() {
    let (_, d) = pair();
    let p = page_dir(1);
    d[0].write(&format!("{p}/page.json"), &page(1, "One", 1, &[], 1_000, &[]));
    settle(&d, 2);
    // The page's history too: any known file left would mean the folder was not emptied.
    for path in d[0].files().keys() {
        d[0].remove(path);
    }
    assert_eq!(d[0].engine.sync().expect("syncs").summary.restored, 1);
    assert_eq!(d[0].engine.sync().expect("syncs").summary.restored, 0);
}

#[test]
fn renaming_the_only_notebook_moves_it_on_the_other_device() {
    let (_, d) = synced_pair();
    fs::rename(d[0].root().join("Bio"), d[0].root().join("Biology")).expect("renames");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt"), None);
    assert_eq!(d[1].read("Biology/a.txt").as_deref(), Some(&b"Bio/a.txt"[..]));
    assert_eq!(d[1].files(), d[0].files());
}

#[test]
fn another_folders_file_at_the_same_path_replaces_nothing() {
    let (store, mut d) = synced_pair();
    d[0].folder = "other".into();
    d[0].write("Bio/a.txt", b"another note");
    d[0].restart(Arc::new(store.clone()));
    settle(&d, 3);
    assert_eq!(d[1].files(), d[0].files());
    let files = d[1].files();
    assert!(files.values().any(|t| t == b"Bio/a.txt"), "the old note is kept");
    assert!(files.values().any(|t| t == b"another note"), "and so is the new one");
}

#[test]
fn a_file_restored_after_its_delete_was_forgotten_reaches_the_other_device() {
    let (_, d) = pair();
    d[0].write("Bio/a.txt", b"one");
    d[0].write("Bio/keep.txt", b"stays");
    settle(&d, 2);
    d[0].remove("Bio/a.txt");
    settle(&d, 2);
    let day = 24 * 60 * 60 * 1000;
    d[0].engine.collect_garbage(0).expect("marks");
    for n in 0..2 {
        d[0].write(&format!("Bio/x{n}.txt"), b"x");
        d[1].write(&format!("Bio/y{n}.txt"), b"y");
        settle(&d, 2);
    }
    // Only this device forgets the delete; the other one still keeps it.
    d[0].engine.collect_garbage(8 * day).expect("collects");
    assert!(!d[0].engine.state().expect("state").files.contains_key("Bio/a.txt"));
    assert!(d[1].engine.state().expect("state").files.contains_key("Bio/a.txt"));
    d[0].write("Bio/a.txt", b"back from the trash");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt").as_deref(), Some(&b"back from the trash"[..]));
    assert_eq!(d[0].files(), d[1].files());
}

#[cfg(unix)]
#[test]
fn a_notebook_that_became_a_link_is_not_deleted_on_the_other_devices() {
    let (_, d) = pair();
    d[0].write("Bio/a.txt", b"one");
    d[0].write("Bio/Cells/b.txt", b"two");
    d[0].write("Art/keep.txt", b"stays");
    settle(&d, 2);
    // The person moves the notebook to a bigger drive and leaves a link in its place.
    let moved = d[0].root().with_file_name("moved");
    fs::rename(d[0].root().join("Bio"), &moved).expect("moves");
    std::os::unix::fs::symlink(&moved, d[0].root().join("Bio")).expect("links");
    settle(&d, 3);
    assert_eq!(d[1].read("Bio/a.txt").as_deref(), Some(&b"one"[..]));
    assert_eq!(d[1].read("Bio/Cells/b.txt").as_deref(), Some(&b"two"[..]));
    // A change from the other device waits, and the rest still syncs.
    d[1].write("Bio/a.txt", b"edited");
    d[1].write("Art/new.txt", b"new");
    d[1].remove("Bio/Cells/b.txt");
    settle(&d, 3);
    assert_eq!(fs::read(moved.join("Cells/b.txt")).expect("untouched"), b"two");
    assert_eq!(d[0].read("Art/new.txt").as_deref(), Some(&b"new"[..]));
    assert_eq!(d[1].read("Bio/a.txt").as_deref(), Some(&b"edited"[..]));
    // With the folder back in place, the edit arrives.
    fs::remove_file(d[0].root().join("Bio")).expect("unlinks");
    fs::rename(&moved, d[0].root().join("Bio")).expect("moves back");
    settle(&d, 3);
    assert_eq!(d[0].read("Bio/a.txt").as_deref(), Some(&b"edited"[..]));
    assert_eq!(d[0].files(), d[1].files());
}

#[test]
fn trusting_storage_still_takes_in_what_other_devices_changed_meanwhile() {
    let store = MemoryBackend::new();
    let d = devices(Arc::new(store.clone()), 3);
    d[0].write("Bio/a.txt", b"one");
    settle(&d, 2);
    let old = store.snapshot();
    d[0].write("Bio/a.txt", b"two");
    d[0].engine.sync().expect("syncs");
    d[1].engine.sync().expect("syncs");
    for name in store.snapshot().keys() {
        store.remove_raw(name);
    }
    for (name, bytes) in old {
        store.set_raw(&name, bytes);
    }
    // The third device writes a note that the second has not read when it accepts the storage.
    d[2].write("Bio/third.txt", b"from the third");
    d[2].engine.sync().expect("syncs");
    assert_eq!(d[1].engine.sync().unwrap_err(), SyncError::Rollback);
    d[1].engine.trust_storage().expect("trusts");
    d[1].engine.sync().expect("syncs");
    assert_eq!(d[1].read("Bio/third.txt").as_deref(), Some(&b"from the third"[..]));
}

#[test]
fn sync_storage_inside_the_notes_folder_is_not_synced_as_notes() {
    for place in ["Sync", ""] {
        let dir = tempfile::tempdir().expect("temp");
        let notes = dir.path().join("notes");
        let store: Arc<dyn Backend> = Arc::new(FolderBackend::new(notes.join(place)).expect("folder"));
        let d = devices(store.clone(), 1);
        let (_, secret) = opennote_sync::vault::new_device().expect("device");
        let keys = keys_for(store.as_ref());
        opennote_sync::vault::add_device(store.as_ref(), &keys, "here", &secret, "here", 0).expect("adds");
        let here = Engine::new(&notes, store, keys, "here", dir.path().join("state.json"));
        fs::create_dir_all(notes.join("Bio")).expect("dirs");
        fs::write(notes.join("Bio/todo.txt"), b"buy a microscope").expect("write");
        for _ in 0..3 {
            here.sync().expect("syncs");
            d[0].engine.sync().expect("syncs");
        }
        let files: Vec<String> = d[0].files().into_keys().collect();
        assert_eq!(files, ["Bio/todo.txt"], "{place:?}");
    }
}
