//! Protecting a section while a sync tool still changes its files.

use super::*;
use crate::format::page_json::read_page;

#[test]
fn a_page_that_changes_while_its_section_is_protected_is_sealed_and_not_lost() {
    let (faults, dir, id) = faulty_real_section();
    let fs = sealed_on_faults(&faults);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    fs.unprotect(&dir, true).unwrap();
    let page = dir.join(id.to_string()).join("page.json");
    let first = faults.get(&page).unwrap();
    let base = read_page(&first, &Limits::default()).unwrap().page.revision.id;

    // A run on a copy finds the write that makes the section protected. The changes come right after it.
    let copy = faults.fork();
    sealed_on_faults(&copy).protect(&dir, "S1", pw()).unwrap();
    let section_json = dir.join(SECTION_JSON);
    let commits = |c: &&FsCall| c.op == "replace_durable" && c.path == section_json;
    let commit = copy.log().iter().rev().find(commits).unwrap().index;
    let theirs = revision();
    let edited = real_page(id, "Edited elsewhere", theirs, &[base], None);
    let added = dir.join("list.txt");
    for (path, bytes) in [(&page, edited.clone()), (&added, b"added".to_vec())] {
        let path = path.clone();
        faults
            .sync_tool()
            .before_call(commit.saturating_add(1), SyncAction::Write { path, bytes });
    }

    assert!(fs.protect(&dir, "S1", pw()).unwrap().is_empty());
    for file in faults.files() {
        let sealed = file == section_json || file.starts_with(dir.join(SEALED_DIR));
        assert!(sealed, "{} is readable", file.display());
    }
    fs.lock(&dir);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    let kept = page.with_file_name(".conflicts").join(format!("{theirs}.json"));
    assert_eq!(fs.read(&kept, 1 << 20).unwrap(), edited);
    assert_eq!(fs.read(&page, 1 << 20).unwrap(), first);
    assert_eq!(fs.read(&added, 1 << 20).unwrap(), b"added");
}

#[test]
fn a_page_marked_read_only_does_not_stay_readable() {
    let page = page_id();
    let (faults, dir, fs) = faulty_section(&page);
    let page_json = dir.join(&page).join("page.json");
    faults.set_read_only(&page_json, true);
    assert!(fs.protect(&dir, "S1", pw()).unwrap().is_empty());
    assert!(!faults.exists(&page_json));
    assert_eq!(fs.read(&page_json, 1 << 20).unwrap(), SECRET_TEXT);
}

#[test]
fn half_finished_copies_and_moves_are_sealed_with_their_section() {
    let mem = MemFs::new();
    let page = page_id();
    let dir = plain_section(&mem, &page);
    let fs = sealed_on(&mem);
    let moving = dir.join(format!("~{}.moving", page_id()));
    let copying = dir.join(format!("~{}.copying", page_id()));
    let text: &[u8] = b"secret text of a half-finished move";
    mem.mkdir_all(&moving);
    mem.put(&moving.join("page.json"), text);
    mem.put(&moving.join("page.md"), text);
    assert!(fs.protect(&dir, "S1", pw()).unwrap().is_empty());
    assert_no_plain(&mem, &[text]);
    assert!(!mem.exists(&moving));

    // One that arrives later is sealed at the next unlock.
    fs.lock(&dir);
    mem.mkdir_all(&copying);
    mem.put(&copying.join("page.json"), text);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_no_plain(&mem, &[text]);
    assert!(!mem.exists(&copying));

    // Nothing is lost: each may be the only copy.
    assert_eq!(fs.read(&moving.join("page.json"), 1 << 20).unwrap(), text);
    fs.unprotect(&dir, true).unwrap();
    assert_eq!(mem.get(&moving.join("page.json")).unwrap(), text);
    assert_eq!(mem.get(&copying.join("page.json")).unwrap(), text);
}
