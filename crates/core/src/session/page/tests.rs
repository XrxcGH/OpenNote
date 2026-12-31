use std::time::Duration;

use super::*;
use crate::error::FsErrorKind;
use crate::model::{ReadOnlyReason, VersionReason};
use crate::session::events::{CoreEvent, ExternalAction};
use crate::session::kit::{add_strokes, client, retitle, stroke, CoreKit};
use crate::session::notebook::{NodePlacement, NodeRef, NotebookHandle, ParentRef};
use crate::store::layout::NotebookLayout;
use crate::wire::envelope;

mod outside;
mod unreadable;
mod unsaved;

fn secs(s: u64) -> Duration {
    Duration::from_secs(s)
}

struct Setup {
    kit: CoreKit,
    notebook: NotebookHandle,
    section: SectionIdAlias,
    page: PageId,
}

type SectionIdAlias = crate::id::SectionId;

fn setup() -> Setup {
    let kit = CoreKit::new();
    let notebook = kit.notebook("Biology").unwrap();
    let at = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let section = notebook.create_section("Lab", at).unwrap();
    let (page, _) = kit.inked_page(&notebook, section).unwrap();
    Setup {
        kit,
        notebook,
        section,
        page,
    }
}

fn saved_revisions(kit: &CoreKit) -> usize {
    kit.events
        .events()
        .iter()
        .filter(|e| matches!(e, CoreEvent::Saved { .. }))
        .count()
}

fn on_disk(s: &Setup) -> Page {
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    read_page_dir(&s.kit.fs, &s.kit.codec, &dir, &Limits::default())
        .unwrap()
        .page
}

#[test]
fn the_envelope_holds_the_page_and_its_strokes() {
    let s = setup();
    let handle = s.notebook.open_page(s.page, client("main-1")).unwrap();
    let env = handle.envelope(None).unwrap();
    let decoded = envelope::decode(&env.bytes).unwrap();
    assert_eq!(decoded.strokes, 1);
    assert_eq!(decoded.flags, 0);
    let info: serde_json::Value = serde_json::from_slice(decoded.session).unwrap();
    assert_eq!(info["clientSeq"], 0);
    assert_eq!(info["saved"], true);
    assert_eq!(info["strokesTotal"], 1);
    assert!(!decoded.page_json.is_empty());
    let far = crate::model::Rect {
        x: 10_000.0,
        y: 10_000.0,
        w: 10.0,
        h: 10.0,
    };
    let env = handle.envelope(Some(far)).unwrap();
    assert!(!env.more_ink);
    assert_eq!(handle.remaining_ink(far).len(), 1);
}

#[test]
fn an_edit_is_journaled_and_saved_after_a_second_of_quiet() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let seq = handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Light"))
        .unwrap();
    assert_eq!(seq, 1);
    assert!(handle.has_unsaved());
    assert!(s.kit.core.has_unsaved());
    s.kit.advance(Duration::from_millis(900));
    assert!(handle.has_unsaved());
    s.kit.advance(Duration::from_millis(100));
    assert!(!handle.has_unsaved());
    assert_eq!(saved_revisions(&s.kit), 1);
    assert_eq!(on_disk(&s).title, "Light");
    let log = s.kit.backend.journal_log();
    assert_eq!(log.txns.len(), 1);
    assert_eq!(log.saves, vec![(s.page, 1)]);
    let hints = s.kit.index.hints();
    assert!(hints.last().is_some_and(|h| h.title_changed && h.page == s.page));
}

#[test]
fn continuous_editing_saves_after_ten_seconds() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let mut title = "Photosynthesis".to_owned();
    for n in 0..20 {
        let next = format!("T{n}");
        handle
            .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, &title, &next))
            .unwrap();
        title = next;
        s.kit.advance(Duration::from_millis(600));
    }
    // Twelve seconds of typing without a second of quiet saved at the ten-second cap.
    assert_eq!(saved_revisions(&s.kit), 1);
}

#[test]
fn a_degraded_journal_saves_a_second_after_every_change() {
    let s = setup();
    s.kit.backend.degrade_journal(true);
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let mut title = "Photosynthesis".to_owned();
    for n in 0..5 {
        let next = format!("T{n}");
        handle
            .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, &title, &next))
            .unwrap();
        title = next;
        s.kit.advance(Duration::from_millis(600));
    }
    assert!(saved_revisions(&s.kit) >= 2);
}

#[test]
fn a_failed_save_backs_off_and_a_read_only_file_stops_saving() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    s.kit.backend.fail_saves(Some(FsErrorKind::Busy));
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "A"))
        .unwrap();
    s.kit.advance(secs(1));
    let failed: Vec<_> = s
        .kit
        .events
        .events()
        .into_iter()
        .filter_map(|e| match e {
            CoreEvent::SaveFailed { kind, retry_in, .. } => Some((kind, retry_in)),
            _ => None,
        })
        .collect();
    assert_eq!(failed, vec![(FsErrorKind::Busy, Some(secs(1)))]);
    assert_eq!(s.kit.core.save_status(), crate::session::notes::SaveStatus::Error);
    s.kit.backend.fail_saves(None);
    s.kit.advance(secs(1));
    assert!(!handle.has_unsaved());
    assert_eq!(s.kit.core.save_status(), crate::session::notes::SaveStatus::Saved);
    s.kit.backend.fail_saves(Some(FsErrorKind::ReadOnlyFile));
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "A", "B"))
        .unwrap();
    s.kit.advance(secs(1));
    assert_eq!(handle.read_only(), Some(ReadOnlyReason::ReadOnlyFile));
    assert!(handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "B", "C"))
        .is_err());
    s.kit.backend.fail_saves(None);
    handle.make_editable().unwrap();
    assert_eq!(handle.read_only(), None);
    s.kit.advance(secs(1));
    assert!(!handle.has_unsaved());
}

/// N1-N03-4: the person clears the file's read-only attribute outside the app and presses Retry. The save looks at
/// the file again, instead of failing on what it found the first time, and later edits are taken and saved.
#[test]
fn saving_now_after_the_read_only_attribute_is_cleared_saves_the_page() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let json = NotebookLayout::page_json(&dir);
    s.kit.fs.inner.set_read_only(&json, true);
    s.kit.backend.fail_saves(Some(FsErrorKind::ReadOnlyFile));
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "A"))
        .unwrap();
    s.kit.advance(secs(1));
    assert_eq!(handle.read_only(), Some(ReadOnlyReason::ReadOnlyFile));
    // Saving now fails again while the file is still read-only. The page stays read-only.
    assert!(handle.save_now().is_err());
    assert_eq!(handle.read_only(), Some(ReadOnlyReason::ReadOnlyFile));
    s.kit.fs.inner.set_read_only(&json, false);
    s.kit.backend.fail_saves(None);
    handle.save_now().unwrap();
    assert_eq!(handle.read_only(), None);
    assert!(!handle.has_unsaved());
    assert_eq!(on_disk(&s).title, "A");
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "A", "B"))
        .unwrap();
    s.kit.advance(secs(1));
    assert!(!handle.has_unsaved());
    assert_eq!(on_disk(&s).title, "B");
}

#[test]
fn strokes_become_a_segment_and_survive_a_reopen() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&add_strokes(s.kit.clock.as_ref(), &c, vec![stroke(1), stroke(2)]))
        .unwrap();
    handle.save_now().unwrap();
    handle.close(&c).unwrap();
    let log = s.kit.backend.journal_log();
    assert_eq!(log.closed.len(), 1);
    assert!(log.closed[0].1.is_some());
    assert_eq!(on_disk(&s).ink.len(), 3);
    let again = s.notebook.open_page(s.page, c.clone()).unwrap();
    assert_eq!(again.page_for_tests().ink.len(), 3);
}

#[test]
fn two_clients_share_a_session_and_hear_about_each_other() {
    let s = setup();
    let (a, b) = (client("main-1"), client("main-2"));
    let first = s.notebook.open_page(s.page, a.clone()).unwrap();
    let second = s.notebook.open_page(s.page, b.clone()).unwrap();
    first
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &a, "Photosynthesis", "Shared"))
        .unwrap();
    assert_eq!(second.page_for_tests().title, "Shared");
    let told = s
        .kit
        .events
        .events()
        .into_iter()
        .any(|e| matches!(e, CoreEvent::TxnApplied { page, source, .. } if page == s.page && source == a));
    assert!(told);
    first.close(&a).unwrap();
    assert!(second.has_unsaved());
    second.close(&b).unwrap();
    assert_eq!(on_disk(&s).title, "Shared");
}

/// A conflict copy whose revision the page already lists among its ancestors was merged into it on another
/// device (ADR 0089): it is not offered as a conflict, while a copy the page never saw still is.
#[test]
fn a_conflict_copy_the_page_already_includes_is_not_shown() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let older = on_disk(&s);
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Mine"))
        .unwrap();
    handle.save_now().unwrap();
    assert!(handle.page_for_tests().revision.ancestors.contains(&older.revision.id));
    s.kit.fs.inner.mkdir_all(&dir.join(crate::store::layout::CONFLICTS_DIR));
    let copy = NotebookLayout::conflict_path(&dir, older.revision.id);
    s.kit
        .fs
        .replace_durable(&copy, &s.kit.codec.write_page(&older))
        .unwrap();
    assert!(handle.conflicts().unwrap().is_empty());

    let mut unseen = older.clone();
    unseen.revision.id = RevisionId(crate::id::Id::from_parts(1_700_000_000_000, 77));
    unseen.title = "Theirs".into();
    let other = NotebookLayout::conflict_path(&dir, unseen.revision.id);
    s.kit
        .fs
        .replace_durable(&other, &s.kit.codec.write_page(&unseen))
        .unwrap();
    let shown = handle.conflicts().unwrap();
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].revision, unseen.revision.id);
}

#[test]
fn a_change_made_elsewhere_is_kept_as_a_conflict() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let mut theirs = on_disk(&s);
    theirs.title = "Theirs".into();
    theirs.revision.device.label = "Mac device 7Q2M".into();
    write_page_dir(&s.kit.fs, &s.kit.codec, &dir, &theirs).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Mine"))
        .unwrap();
    handle.save_now().unwrap();
    assert_eq!(on_disk(&s).title, "Mine");
    let conflicts = handle.conflicts().unwrap();
    assert_eq!(conflicts.len(), 1);
    let told = s.kit.events.events().into_iter().any(|e| {
        matches!(e, CoreEvent::ExternalChange { action: ExternalAction::Conflict { other_device }, .. }
            if other_device == "Mac device 7Q2M")
    });
    assert!(told);
    assert!(handle.open_conflict(conflicts[0].revision).is_ok());
    handle
        .resolve_conflict(conflicts[0].revision, ConflictChoice::KeepMine)
        .unwrap();
    assert!(handle.conflicts().unwrap().is_empty());
    let history = handle.history().unwrap();
    assert!(history
        .iter()
        .any(|v| v.reason == crate::model::Named::Known(VersionReason::Conflict)));
}

#[test]
fn closing_after_edits_keeps_a_version_and_restoring_as_a_copy_adds_a_page() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Edited"))
        .unwrap();
    handle.clone().close(&c).unwrap();
    let again = s.notebook.open_page(s.page, c.clone()).unwrap();
    let history = again.history().unwrap();
    assert_eq!(
        history.len(),
        2,
        "the first edit keeps the page as it was, and the close keeps the result"
    );
    assert_eq!(history[0].reason, crate::model::Named::Known(VersionReason::Closed));
    again
        .name_version(history[0].revision, Some("Final".into()), true)
        .unwrap();
    let named = again.history().unwrap();
    assert_eq!((named[0].name.as_deref(), named[0].keep), (Some("Final"), true));
    assert!(again.open_version(history[0].revision).is_ok());
    let copied = again.restore_version(history[0].revision, true).unwrap();
    let RestoreResult::Copied { page } = copied else {
        panic!("expected a copy")
    };
    let tree = s.notebook.tree();
    let pages = &tree.section(s.section).unwrap().pages;
    assert_eq!(pages.iter().map(|p| p.id).collect::<Vec<_>>(), vec![s.page, page]);
}

#[test]
fn restoring_a_version_in_place_saves_the_current_state_first() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let first = handle.save_now().unwrap().revision;
    handle.name_version(first, Some("Start".into()), false).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Later"))
        .unwrap();
    let result = handle.restore_version(first, false).unwrap();
    assert!(matches!(result, RestoreResult::Restored { .. }));
    assert_eq!(on_disk(&s).title, "Photosynthesis");
    let reasons: Vec<_> = handle.history().unwrap().into_iter().map(|v| v.reason).collect();
    assert!(reasons.contains(&crate::model::Named::Known(VersionReason::BeforeRestore)));
}

#[test]
fn a_locked_entry_refuses_a_version_restored_in_place_but_not_a_copy() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let first = handle.save_now().unwrap().revision;
    let lock = TxnRequest {
        page: s.page,
        client: c.clone(),
        client_seq: 1,
        coalesce: None,
        ui: None,
        edits: vec![crate::ops::resolve::Edit::SetPage {
            title: None,
            tags: None,
            view: Some(
                serde_json::json!({"entryLock": {"lockedAt": "2026-10-01T10:00:00Z", "by": "Ada", "hash": "sha256:00"}}),
            ),
        }],
    };
    handle.apply(lock).unwrap();
    handle.save_now().unwrap();
    let refused = handle.restore_version(first, false);
    assert!(
        matches!(
            refused,
            Err(CoreError::Edit(EditError::ReadOnly(ReadOnlyReason::LockedEntry)))
        ),
        "{refused:?}"
    );
    assert!(
        crate::ops::resolve::entry_lock::is_locked(&on_disk(&s)),
        "the lock stays"
    );
    assert!(matches!(
        handle.restore_version(first, true).unwrap(),
        RestoreResult::Copied { .. }
    ));
}

#[test]
fn assets_import_and_read_back_by_range() {
    let s = setup();
    let handle = s.notebook.open_page(s.page, client("main-1")).unwrap();
    let source =
        crate::store::assets::AssetSource::bytes("leaf.png", "image/png", b"\x89PNG\r\n\x1a\n0123456789".to_vec());
    let asset = handle.import_asset(source.clone()).unwrap();
    assert_eq!(handle.import_asset(source).unwrap().id, asset.id);
    let part = handle.asset_bytes(asset.id, Some(10..13)).unwrap();
    assert_eq!((part.bytes.as_slice(), part.total), (&b"234"[..], 18));
    // A video's first request is `Range: bytes=0-`, an open end. The range returned ends at the file's end, so the
    // media element can play it (Beta 8 walk A1-A07-16).
    let open_end = handle.asset_bytes(asset.id, Some(4..u64::MAX)).unwrap();
    assert_eq!((open_end.range, open_end.bytes.len()), (Some(4..18), 14));
    let past_end = handle.asset_bytes(asset.id, Some(16..40)).unwrap();
    assert_eq!(past_end.range, Some(16..18));
    let fake = crate::store::assets::AssetSource::bytes("fake.png", "image/png", b"not a picture".to_vec());
    let refused = handle.import_asset(fake).unwrap_err();
    assert!(
        matches!(&refused, CoreError::Edit(EditError::Invalid(m)) if m.starts_with("assetType")),
        "{refused:?}"
    );
    assert!(handle.asset_bytes(crate::id::AssetId::ZERO, None).is_err());
}

#[test]
fn a_closed_page_reopens_from_memory_unless_its_file_changed() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle.close(&c).unwrap();
    assert!(s.kit.core.memory().closed_pages > 0);
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let mut theirs = on_disk(&s);
    theirs.title = "Changed elsewhere".into();
    write_page_dir(&s.kit.fs, &s.kit.codec, &dir, &theirs).unwrap();
    let again = s.notebook.open_page(s.page, c).unwrap();
    assert_eq!(again.page_for_tests().title, "Changed elsewhere");
    assert_eq!(s.kit.core.memory().closed_pages, 0);
}

#[test]
fn deleting_an_open_page_saves_and_closes_it() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Last words"))
        .unwrap();
    s.notebook.delete(&[NodeRef::Page(s.page)]).unwrap();
    assert!(handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Last words", "x"))
        .is_err());
    let item = s.notebook.trash().unwrap()[0].id;
    let dir = s
        .notebook
        .path()
        .join(".opennote/trash")
        .join(item.to_string())
        .join(s.page.to_string());
    let page = read_page_dir(&s.kit.fs, &s.kit.codec, &dir, &Limits::default())
        .unwrap()
        .page;
    assert_eq!(page.title, "Last words");
}

#[test]
fn an_open_page_follows_its_folder_to_another_section() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let at = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let other = s.notebook.create_section("Other", at).unwrap();
    let to = NodePlacement {
        parent: ParentRef::Section(other),
        before: None,
    };
    s.notebook.move_node(NodeRef::Page(s.page), to).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Moved"))
        .unwrap();
    handle.save_now().unwrap();
    let dir = s.notebook.path().join(other.to_string()).join(s.page.to_string());
    assert_eq!(handle.session.state().dir, dir);
    let page = read_page_dir(&s.kit.fs, &s.kit.codec, &dir, &Limits::default())
        .unwrap()
        .page;
    assert_eq!(page.title, "Moved");
}

#[test]
fn renaming_a_page_edits_its_page_json_and_its_title_copy() {
    let s = setup();
    s.notebook.rename(NodeRef::Page(s.page), "Renamed").unwrap();
    assert_eq!(on_disk(&s).title, "Renamed");
    assert_eq!(s.notebook.tree().find_page(s.page).unwrap().1.title, "Renamed");
    assert!(s.notebook.tree_undo().unwrap());
    assert_eq!(on_disk(&s).title, "Photosynthesis");
    assert!(s.notebook.tree_redo().unwrap());
    assert_eq!(s.notebook.tree().find_page(s.page).unwrap().1.title, "Renamed");
}

#[test]
fn readable_copies_follow_saves_on_the_maintenance_queue() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Readable"))
        .unwrap();
    s.kit.advance(secs(1));
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let md = s.kit.fs.inner.get(&dir.join(crate::store::layout::PAGE_MD)).unwrap();
    assert!(String::from_utf8_lossy(&md).contains("Readable"));
    assert_eq!(s.notebook.tree().find_page(s.page).unwrap().1.title, "Readable");
}

#[test]
fn flush_all_saves_every_dirty_page_and_closes_journals() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Exit"))
        .unwrap();
    let report = s.kit.core.flush_all(secs(5)).unwrap();
    assert_eq!((report.saved, report.failed.len(), report.timed_out), (1, 0, false));
    assert_eq!(s.kit.backend.journal_log().closed.len(), 1);
    assert!(!s.kit.core.has_unsaved());
    let history = handle.history().unwrap();
    assert_eq!(history[0].reason, crate::model::Named::Known(VersionReason::Exit));
    // Editing after a flush opens a new journal.
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Exit", "Again"))
        .unwrap();
    assert_eq!(s.kit.backend.journal_log().txns.len(), 2);
}

#[test]
fn pages_without_a_journal_still_save() {
    let s = setup();
    s.kit.backend.refuse_journals(true);
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Unjournaled"))
        .unwrap();
    let degraded = s
        .kit
        .events
        .events()
        .into_iter()
        .any(|e| matches!(e, CoreEvent::JournalDegraded { .. }));
    assert!(degraded);
    s.kit.advance(secs(1));
    assert_eq!(on_disk(&s).title, "Unjournaled");
}

#[test]
fn write_and_read_page_dir_round_trip() {
    let kit = CoreKit::new();
    let dir = std::path::Path::new("/export/page");
    kit.fs.inner.mkdir_all(dir);
    let mut page = crate::testing::sample::sample_page();
    page.assets.clear();
    let revision = write_page_dir(&kit.fs, &kit.codec, dir, &page).unwrap();
    assert_eq!(revision.parents, vec![page.revision.id]);
    let loaded = read_page_dir(&kit.fs, &kit.codec, dir, &Limits::default()).unwrap();
    assert_eq!(loaded.page.revision.id, revision.id);
    assert_eq!(loaded.page.ink.len(), 1);
    assert!(kit.fs.inner.exists(&NotebookLayout::page_json(dir)));
}

#[test]
fn out_of_order_edits_are_refused() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let req = TxnRequest {
        page: s.page,
        client: c,
        client_seq: 5,
        coalesce: None,
        ui: None,
        edits: Vec::new(),
    };
    assert_eq!(handle.apply(req).unwrap_err(), EditError::OutOfOrder { expected: 1 });
}

#[test]
fn requests_resolve_apply_and_undo() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let req = TxnRequest {
        page: s.page,
        client: c.clone(),
        client_seq: 1,
        coalesce: None,
        ui: None,
        edits: vec![crate::ops::resolve::Edit::SetPage {
            title: Some("Resolved".into()),
            tags: None,
            view: None,
        }],
    };
    let ack = handle.apply(req).unwrap();
    assert!(ack.can_undo && !ack.can_redo);
    let frame = handle.undo(&c).unwrap().unwrap();
    let (json, _) = crate::wire::frames::decode(&frame.bytes).unwrap();
    assert_eq!(json["title"], "Photosynthesis");
    assert!(handle.redo(&c).unwrap().is_some());
    assert_eq!(handle.page_for_tests().title, "Resolved");
}

/// Bring to front and the other arrange commands move a block among its siblings; the answer carries the moved
/// block's new order key so the interface can restack it without waiting for a reload.
#[test]
fn a_move_answers_with_the_moved_block_order_key() {
    let page = crate::testing::sample::sample_page();
    let ids: Vec<BlockId> = page.blocks.iter().map(|b| b.id).collect();
    let [first, second, ..] = ids[..] else {
        panic!("the sample page has two blocks")
    };
    let clock = crate::testing::sample::test_clock();
    let limits = crate::Limits::default();
    let ctx = crate::ops::resolve::ResolveCtx {
        clock: &clock,
        limits: &limits,
        imported: &|_| None,
    };
    let req = TxnRequest {
        page: page.id,
        client: client("main-1"),
        client_seq: 1,
        coalesce: None,
        ui: None,
        edits: vec![crate::ops::resolve::Edit::MoveBlock {
            block: second,
            frame: None,
            after: None,
            before: Some(first),
        }],
    };
    let txn = crate::ops::resolve::resolve(&page, &req, &ctx).unwrap();
    let mut moved = page.clone();
    moved.apply(&txn).unwrap();
    let key = moved.blocks.get(second).unwrap().order.clone();
    assert_eq!(PageSession::new_order_keys(&txn).get(&second), Some(&key));
}

/// An edit's answer says whether the edit is in the journal file. While it isn't (here, a journal that can't be
/// written), the interface keeps saying "Saving" until a `core:saved` whose `through` covers the edit.
#[test]
fn an_answer_says_whether_the_edit_is_written_and_the_save_says_which_it_holds() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let rename = |n: u64, title: &str| TxnRequest {
        page: s.page,
        client: c.clone(),
        client_seq: n,
        coalesce: None,
        ui: None,
        edits: vec![crate::ops::resolve::Edit::SetPage {
            title: Some(title.into()),
            tags: None,
            view: None,
        }],
    };
    assert!(handle.apply(rename(1, "Journaled")).unwrap().written);
    s.kit.backend.degrade_journal(true);
    let ack = handle.apply(rename(2, "Unjournaled")).unwrap();
    assert!(
        !ack.written,
        "an edit the journal couldn't take was answered as written"
    );
    s.kit.advance(secs(2));
    let through = s.kit.events.events().iter().find_map(|e| match e {
        CoreEvent::Saved { through, .. } => Some(*through),
        _ => None,
    });
    assert_eq!(through, Some(ack.seq), "the save names the last edit it holds");
}

/// An undo is journaled like an edit, so its frame says whether it is written too. Undoing an erase brings a
/// stroke back: while the journal can't take that, the interface must keep saying "Saving", not "Saved".
#[test]
fn an_undo_frame_says_whether_the_undo_is_written() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let req = TxnRequest {
        page: s.page,
        client: c.clone(),
        client_seq: 1,
        coalesce: None,
        ui: None,
        edits: vec![crate::ops::resolve::Edit::SetPage {
            title: Some("Renamed".into()),
            tags: None,
            view: None,
        }],
    };
    assert!(handle.apply(req).unwrap().written);
    s.kit.backend.degrade_journal(true);
    let frame = handle.undo(&c).unwrap().unwrap();
    let (json, _) = crate::wire::frames::decode(&frame.bytes).unwrap();
    assert_eq!(
        json["written"], false,
        "an undo the journal couldn't take was answered as written"
    );
    let seq = json["seq"].as_u64().unwrap();
    s.kit.advance(secs(2));
    let through = s.kit.events.events().iter().find_map(|e| match e {
        CoreEvent::Saved { through, .. } => Some(*through),
        _ => None,
    });
    assert_eq!(through, Some(seq), "the save names the undo it holds");
}

#[test]
fn binary_strokes_resolve_into_one_transaction() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let records = s
        .kit
        .codec
        .encode_records(&[crate::model::InkRecord::Stroke(stroke(9))]);
    let meta = StrokeTxnMeta {
        page: s.page,
        client: c,
        client_seq: 1,
        coalesce: None,
        ui: None,
        edits: Vec::new(),
    };
    let ack = handle.add_strokes(meta, &records).unwrap();
    assert_eq!(ack.seq, 1);
    assert_eq!(handle.page_for_tests().ink.len(), 2);
}

#[test]
fn strokes_are_read_by_id_and_by_area() {
    let s = setup();
    let handle = s.notebook.open_page(s.page, client("main-1")).unwrap();
    let stroke = handle.page_for_tests().ink.strokes().next().cloned().unwrap();
    let near = super::view::stroke_rect(&stroke);
    let far = crate::model::Rect {
        x: 10_000.0,
        y: 10_000.0,
        w: 10.0,
        h: 10.0,
    };
    let unknown = crate::id::StrokeId(crate::id::Id::from_parts(1, 1));
    let read = |ids: Option<&[crate::id::StrokeId]>, rect| handle.read_strokes(ids, rect);
    let everything = read(None, None);
    assert_eq!(everything.strokes, 1);
    let decoded = s
        .kit
        .codec
        .decode_records(&everything.records, &Limits::default())
        .unwrap();
    assert!(matches!(&decoded[..], [crate::model::InkRecord::Stroke(read)] if read.id == stroke.id));
    assert_eq!(read(None, Some(near)).strokes, 1);
    assert_eq!(read(None, Some(far)).strokes, 0);
    assert!(read(None, Some(far)).records.is_empty());
    assert_eq!(
        read(Some(&[stroke.id, stroke.id]), None).strokes,
        1,
        "an ID counts once"
    );
    assert_eq!(read(Some(&[unknown]), None).strokes, 0, "a missing stroke is skipped");
    assert_eq!(read(Some(&[stroke.id]), Some(far)).strokes, 0, "both filters apply");
    assert_eq!(read(Some(&[stroke.id, unknown]), Some(near)).strokes, 1);
}
