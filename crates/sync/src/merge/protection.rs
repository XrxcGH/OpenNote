//! Whether a section stays protected after a merge (ADR 0042). That follows its sealed files, so a merged
//! `section.json` never has a key header whose sealed files are gone, and sealed files never lose their header.

use std::collections::BTreeSet;

use opennote_core::format::tree_json::{read_section, write_section};
use opennote_core::model::SectionFile;
use opennote_core::Limits;

use super::{kind, maximal, split, Contents, Kind};
use crate::error::Result;
use crate::manifest::{Entry, Manifest};

/// The version-vector entry that counts headers this rule put back or took away, as [`super::CASE_MOVE`] counts
/// its moves.
const SEALED_MOVE: &str = "~sealed";

fn read(entry: &Entry, contents: &dyn Contents) -> Result<Option<SectionFile>> {
    Ok(read_section(&contents.bytes(&entry.content)?, &Limits::default()).ok())
}

/// The newest version of `path`, among all inputs, with an `encryption` header (`protected`), or without one.
fn newest(path: &str, inputs: &[&Manifest], protected: bool, contents: &dyn Contents) -> Result<Option<SectionFile>> {
    let mut found = Vec::new();
    for entry in inputs.iter().filter_map(|m| m.get(path)).filter(|e| e.live()) {
        if read(entry, contents)?.is_some_and(|f| f.encryption.is_some() == protected) {
            found.push(entry.clone());
        }
    }
    match maximal(found).pop() {
        Some(entry) => read(&entry, contents),
        None => Ok(None),
    }
}

/// Removes the header from a merged file whose sealed files were removed, if some device had removed it.
fn remove_header(file: &mut SectionFile, path: &str, inputs: &[&Manifest], contents: &dyn Contents) -> Result<bool> {
    if file.encryption.is_none() {
        return Ok(false);
    }
    let Some(plain) = newest(path, inputs, false, contents)? else {
        return Ok(false);
    };
    file.encryption = None;
    file.defaults = file.defaults.take().or(plain.defaults);
    Ok(true)
}

/// Makes a merged file whose sealed files stay a protected one, with no pages listed. A missing header comes back
/// only when the sealed manifest itself was changed on two devices.
fn keep_header(
    file: &mut SectionFile,
    path: &str,
    inputs: &[&Manifest],
    both_changed: bool,
    contents: &dyn Contents,
) -> Result<bool> {
    if file.encryption.is_none() {
        let found = if both_changed {
            newest(path, inputs, true, contents)?
        } else {
            None
        };
        let Some(protected) = found else {
            return Ok(false);
        };
        file.encryption = protected.encryption;
    } else if file.pages.is_empty() && file.defaults.is_none() {
        return Ok(false);
    }
    file.pages.clear();
    file.defaults = None;
    Ok(true)
}

/// - Sealed files that stay keep their header. When one device removed protection while another changed the
///   section, the sealed manifest stays (an edit beats a delete), so the section stays protected, and the plain
///   files are sealed in again at the next unlock. Removing protection again then removes it.
/// - A protected `section.json` lists no pages, whichever copy they came from.
/// - A header whose sealed files were removed goes, as when one device removed protection while another only
///   changed the public file.
pub(super) fn settle_protection(
    entries: &mut Manifest,
    inputs: &[&Manifest],
    before: &Manifest,
    concurrent: &BTreeSet<String>,
    contents: &dyn Contents,
) -> Result<()> {
    let sections: Vec<(String, String)> = entries
        .iter()
        .filter(|(path, entry)| kind(path) == Kind::Section && entry.live())
        .map(|(path, _)| {
            let (dir, _) = split(path);
            let slash = if dir.is_empty() { "" } else { "/" };
            (path.clone(), format!("{dir}{slash}.sealed/manifest"))
        })
        .collect();
    for (path, manifest_path) in sections {
        let (Some(entry), Some(manifest)) = (entries.get(&path), entries.get(&manifest_path)) else {
            continue;
        };
        if before.get(&path) == Some(entry) && before.get(&manifest_path) == Some(manifest) {
            continue;
        }
        let (mut entry, removed) = (entry.clone(), manifest.deleted);
        let Some(mut file) = read(&entry, contents)? else {
            continue;
        };
        let changed = if removed {
            // Only a merge of two versions: a device part way through a change of its own is left alone.
            concurrent.contains(&path) && remove_header(&mut file, &path, inputs, contents)?
        } else {
            let both_changed = concurrent.contains(&manifest_path);
            keep_header(&mut file, &path, inputs, both_changed, contents)?
        };
        if !changed {
            continue;
        }
        let count = entry.vv.entry(SEALED_MOVE.to_owned()).or_insert(0);
        *count = count.saturating_add(1);
        entry.content = contents.make(write_section(&file));
        entries.insert(path, entry);
    }
    Ok(())
}
