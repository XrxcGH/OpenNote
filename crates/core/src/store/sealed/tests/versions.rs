//! Kept versions of a protected section's sealed files, and a section whose `section.json` is damaged.

use super::*;
use crate::testing::fault_fs::CrashKind;

fn device(n: u8) -> DeviceId {
    DeviceId(Id::from_parts(1, n.into()))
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
    switch_version(&done, &dir, &target, device(1)).unwrap();
    let folders = |fs: &FaultFs| {
        let entries = fs.read_dir(&dir).unwrap();
        entries.iter().filter(|e| e.name.starts_with(".sealed")).count()
    };
    assert_eq!(folders(&done), 3);
    assert!(
        !undo_stopped_switch(&done, &dir, device(1)).unwrap(),
        "a finished switch stays"
    );

    let mut undone = false;
    for call in start..done.calls() {
        for kind in [CrashKind::App, CrashKind::PowerCut { seed: call }] {
            let faults = faults.fork();
            faults.crash_at_call(call, kind);
            let _ = switch_version(&faults, &dir, &target, device(1));
            let after = faults.reboot();
            undone |= undo_stopped_switch(&after, &dir, device(1)).unwrap();
            assert_eq!(folders(&after), 3, "no version is lost");
            assert!(after.exists(&dir.join(SEALED_DIR).join(MANIFEST)));
        }
    }
    assert!(undone, "a stop between the renames was tried");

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
    assert!(undo_stopped_switch(&stopped, &dir, device(1)).unwrap());
    let fs = sealed_on_faults(&stopped);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(listed(&fs, &dir), vec![id]);
}

#[test]
fn only_the_device_that_started_a_switch_undoes_it() {
    let (faults, dir, id) = faulty_real_section();
    let target = format!("{SEALED_CONFLICT}1a2b3c4d");
    for file in faults.files() {
        if file.parent() == Some(dir.join(SEALED_DIR).as_path()) {
            let bytes = faults.get(&file).unwrap();
            faults.put(&dir.join(&target).join(file.file_name().unwrap()), &bytes);
        }
    }
    let done = faults.fork();
    switch_version(&done, &dir, &target, device(1)).unwrap();
    let entries = done.read_dir(&dir).unwrap();
    let put_away = entries
        .into_iter()
        .find(|e| e.name.starts_with(SEALED_CONFLICT))
        .unwrap();
    // Sync has brought the first rename alone.
    faults
        .rename_dir(&dir.join(SEALED_DIR), &dir.join(put_away.name))
        .unwrap();

    let second = sealed_on_faults(&faults);
    assert!(!undo_stopped_switch(&faults, &dir, device(2)).unwrap());
    assert!(
        !faults.exists(&dir.join(SEALED_DIR)),
        "the other device changes nothing"
    );
    assert_eq!(second.protection(&dir), Protection::Locked);
    assert!(second.unlock(&dir, "S1", Secret::Password(pw())).is_err());

    let first = faults.fork();
    assert!(undo_stopped_switch(&first, &dir, device(1)).unwrap());

    // The second rename arrives.
    faults.rename_dir(&dir.join(&target), &dir.join(SEALED_DIR)).unwrap();
    assert!(!undo_stopped_switch(&faults, &dir, device(2)).unwrap());
    second.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
    assert_eq!(listed(&second, &dir), vec![id]);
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
    assert!(matches!(fs.unprotect(&dir, true), Err(ProtectError::OtherVersion)));
    // Even beside another key's header, as sync writes when it doesn't know which key opens the version.
    mem.put(&kept.join(format!("{SEALED_HEADER}99aa")), b"{}");
    assert!(matches!(fs.unprotect(&dir, true), Err(ProtectError::OtherVersion)));
    assert_eq!(fs.protection(&dir), Protection::Unlocked);
    assert_no_plain(&mem, &[SECRET_TEXT]);

    // A version with a key of its own keeps that key beside it, so it doesn't hold protection back.
    mem.put(
        &kept.join(MANIFEST),
        b"sealed with the key of another device, and long enough",
    );
    fs.unprotect(&dir, true).unwrap();
    assert!(mem.exists(&kept.join(MANIFEST)));
}

#[test]
fn a_section_with_a_damaged_section_json_stays_protected_and_says_so() {
    let mem = MemFs::new();
    let dir = plain_section(&mem, &page_id());
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    fs.lock(&dir);
    let good = mem.get(&dir.join("section.json")).unwrap();
    mem.put(&dir.join("section.json"), &good[..good.len() / 2]);
    assert_eq!(fs.protection(&dir), Protection::Locked);
    assert!(matches!(
        fs.unlock(&dir, "S1", Secret::Password(pw())),
        Err(ProtectError::Damaged)
    ));
    // The file from a backup makes it open again.
    mem.put(&dir.join("section.json"), &good);
    fs.unlock(&dir, "S1", Secret::Password(pw())).unwrap();
}

#[test]
fn a_kept_version_with_its_own_key_does_not_make_a_plain_section_protected() {
    let mem = MemFs::new();
    let dir = plain_section(&mem, &page_id());
    let fs = sealed_on(&mem);
    fs.protect(&dir, "S1", pw()).unwrap();
    // A switch that is half done leaves only kept versions, without a key of their own.
    let away = dir.join(format!("{SEALED_CONFLICT}1a2b3c4d"));
    mem.rename_dir(&dir.join(SEALED_DIR), &away).unwrap();
    assert!(has_sealed_files(&mem, &dir));
    mem.rename_dir(&away, &dir.join(SEALED_DIR)).unwrap();

    let kept = dir.join(format!("{SEALED_CONFLICT}99aa99aa"));
    mem.mkdir_all(&kept);
    mem.put(
        &kept.join(MANIFEST),
        b"sealed with the key of another device, and long enough",
    );
    mem.put(&kept.join(format!("{SEALED_HEADER}99aa")), b"{}");
    assert!(has_sealed_files(&mem, &dir), "the files in use are sealed");
    fs.unprotect(&dir, true).unwrap();
    assert!(!has_sealed_files(&mem, &dir));
    mem.put(&dir.join("section.json"), b"{");
    assert_eq!(fs.protection(&dir), Protection::None);
}
