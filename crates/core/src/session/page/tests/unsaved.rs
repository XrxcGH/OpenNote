//! A page closes, moves, or meets another version while it can't be saved. No edit and no version is lost.

use super::*;

/// An edit titled "Mine" on a page whose saves fail.
fn edit_that_cannot_save(s: &Setup, c: &crate::id::ClientId) -> PageHandle {
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    s.kit.backend.fail_saves(Some(FsErrorKind::Busy));
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), c, "Photosynthesis", "Mine"))
        .unwrap();
    handle
}

#[test]
fn a_page_that_could_not_save_at_close_reopens_with_its_edits() {
    let s = setup();
    let c = client("main-1");
    let handle = edit_that_cannot_save(&s, &c);
    assert!(handle.close(&c).is_err());
    assert!(s.kit.core.has_unsaved());

    let again = s.notebook.open_page(s.page, c.clone()).unwrap();
    assert_eq!(again.page_for_tests().title, "Mine");
    s.kit.backend.fail_saves(None);
    again
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Mine", "Mine too"))
        .unwrap();
    again.close(&c).unwrap();
    assert_eq!(on_disk(&s).title, "Mine too");
    assert!(s.notebook.inner.sessions().is_empty());
}

#[test]
fn a_page_left_unsaved_saves_later_and_then_closes() {
    let s = setup();
    let c = client("main-1");
    let handle = edit_that_cannot_save(&s, &c);
    assert!(handle.close(&c).is_err());
    s.kit.advance(secs(1));
    assert_eq!(s.notebook.inner.sessions().len(), 1);

    s.kit.backend.fail_saves(None);
    s.kit.advance(secs(60));
    assert_eq!(on_disk(&s).title, "Mine");
    assert!(!s.kit.core.has_unsaved());
    assert!(s.notebook.inner.sessions().is_empty());
}

#[test]
fn a_page_that_cannot_save_is_not_moved_or_deleted() {
    let s = setup();
    let c = client("main-1");
    let handle = edit_that_cannot_save(&s, &c);
    let other = s.kit.notebook("Chemistry").unwrap();
    let at = NodePlacement {
        parent: ParentRef::Notebook,
        before: None,
    };
    let section = other.create_section("Lab", at).unwrap();
    let to = NodePlacement {
        parent: ParentRef::Section(section),
        before: None,
    };
    assert!(s.notebook.move_to_notebook(s.page, &other, to).is_err());
    assert!(s.notebook.delete(&[NodeRef::Page(s.page)]).is_err());
    assert!(s.notebook.trash().unwrap().is_empty());

    s.kit.backend.fail_saves(None);
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Mine", "Still open"))
        .unwrap();
    handle.save_now().unwrap();
    assert_eq!(on_disk(&s).title, "Still open");
}

#[test]
fn another_version_is_not_replaced_until_its_copy_is_kept() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Mine"))
        .unwrap();
    let mut theirs = on_disk(&s);
    theirs.title = "Theirs".into();
    write_page_dir(&s.kit.fs, &s.kit.codec, &dir, &theirs).unwrap();

    s.kit.backend.fail_conflicts(Some(FsErrorKind::DiskFull));
    for _ in 0..2 {
        assert!(handle.save_now().is_err());
        assert_eq!(on_disk(&s).title, "Theirs");
        assert!(handle.has_unsaved());
    }

    s.kit.backend.fail_conflicts(None);
    handle.save_now().unwrap();
    assert_eq!(on_disk(&s).title, "Mine");
    let conflicts = handle.conflicts().unwrap();
    assert_eq!(conflicts.len(), 1);
    let path = NotebookLayout::conflict_path(&dir, conflicts[0].revision);
    let bytes = s.kit.fs.inner.read(&path, u64::MAX).unwrap();
    let kept = s.kit.codec.read_page(&bytes, &Limits::default()).unwrap().page;
    assert_eq!(kept.title, "Theirs");
}

#[test]
fn a_conflict_copy_whose_ink_has_not_arrived_is_not_resolved() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    let mut theirs = on_disk(&s);
    theirs.revision.id = crate::id::RevisionId(crate::id::Id::from_parts(1_700_000_000_000, 78));
    let copy = NotebookLayout::conflict_path(&dir, theirs.revision.id);
    s.kit.fs.inner.mkdir_all(&dir.join(crate::store::layout::CONFLICTS_DIR));
    s.kit
        .fs
        .replace_durable(&copy, &s.kit.codec.write_page(&theirs))
        .unwrap();
    for file in s.kit.fs.inner.files() {
        if file.starts_with(dir.join(crate::store::layout::INK_DIR)) {
            s.kit.fs.remove_file(&file).unwrap();
        }
    }

    for choice in [
        ConflictChoice::KeepMine,
        ConflictChoice::KeepBoth,
        ConflictChoice::KeepTheirs,
    ] {
        let refused = handle.resolve_conflict(theirs.revision.id, choice);
        assert!(matches!(
            refused,
            Err(CoreError::ReadOnly(ReadOnlyReason::WaitingForSync))
        ));
    }
    assert_eq!(handle.conflicts().unwrap().len(), 1);
}

#[test]
fn keep_theirs_replaces_nothing_when_history_cannot_be_written() {
    let s = setup();
    let c = client("main-1");
    let handle = s.notebook.open_page(s.page, c.clone()).unwrap();
    let dir = s.notebook.inner.tree().store.page_dir(s.page).unwrap();
    handle
        .commit_for_tests(&retitle(s.kit.clock.as_ref(), &c, "Photosynthesis", "Mine"))
        .unwrap();
    let mut theirs = on_disk(&s);
    theirs.title = "Theirs".into();
    write_page_dir(&s.kit.fs, &s.kit.codec, &dir, &theirs).unwrap();
    handle.save_now().unwrap();
    let conflict = handle.conflicts().unwrap()[0].revision;

    s.kit.backend.fail_versions(Some(FsErrorKind::DiskFull));
    assert!(handle.resolve_conflict(conflict, ConflictChoice::KeepTheirs).is_err());
    assert_eq!(on_disk(&s).title, "Mine");
    assert_eq!(handle.page_for_tests().title, "Mine");
    assert_eq!(handle.conflicts().unwrap().len(), 1);
}
