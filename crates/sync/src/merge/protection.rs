//! Whether a section stays protected after a merge (ADR 0042). That follows its sealed files, so a merged
//! `section.json` never has a key header whose sealed files are gone, and sealed files never lose their header.
//! Two devices that each protect a section make two keys, so the header also follows its own sealed files.

use std::collections::BTreeSet;

use opennote_core::format::tree_json::{read_section, write_section};
use opennote_core::model::SectionFile;
use opennote_core::store::sealed::{key_id, SEALED_CONFLICT, SEALED_HEADER};
use opennote_core::Limits;
use serde_json::Value;

use super::{kind, maximal, short, split, Contents, Kind};
use crate::error::Result;
use crate::manifest::{dominates, Content, Entry, Manifest};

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

/// A protected section as one of the inputs has it.
struct Version {
    section: Entry,
    manifest: Entry,
    header: Value,
}

fn versions(path: &str, manifest_path: &str, inputs: &[&Manifest], contents: &dyn Contents) -> Result<Vec<Version>> {
    let mut found = Vec::new();
    for input in inputs {
        let (Some(section), Some(manifest)) = (input.get(path), input.get(manifest_path)) else {
            continue;
        };
        if !section.live() || !manifest.live() {
            continue;
        }
        if let Some(header) = read(section, contents)?.and_then(|f| f.encryption) {
            found.push(Version {
                section: section.clone(),
                manifest: manifest.clone(),
                header,
            });
        }
    }
    Ok(found)
}

/// The versions that hold this manifest and saw the least of other devices: the ones whose header opens it. A later
/// version may have it beside the wrong header, from a merge that an older OpenNote made.
fn written_with<'a>(versions: &'a [Version], manifest: &Content) -> Vec<&'a Version> {
    let holders = || versions.iter().filter(|v| v.manifest.content == *manifest);
    holders()
        .filter(|v| !holders().any(|o| o.manifest.vv != v.manifest.vv && dominates(&v.manifest.vv, &o.manifest.vv)))
        .collect()
}

/// Gives the merged file the header that opens the sealed files that stayed, when it has another key's. A header
/// with the same key ID stays as merged, so a password change isn't undone. So does one of two headers without an
/// ID, which older versions wrote.
fn match_key(file: &mut SectionFile, versions: &[Version], manifest: &Content) -> bool {
    let Some(header) = &file.encryption else {
        return false;
    };
    let mut right = written_with(versions, manifest);
    if right.iter().any(|v| key_id(&v.header) == key_id(header)) {
        return false;
    }
    right.sort_by(|a, b| a.section.content.cmp(&b.section.content));
    let Some(version) = right.pop() else {
        return false;
    };
    file.encryption = Some(version.header.clone());
    true
}

/// Keeps the headers of other keys in the folders of the sealed versions they open, so that no version loses its
/// key. A folder whose own header isn't known gets every other one.
fn keep_other_keys(
    entries: &mut Manifest,
    section_dir: &str,
    header: &Value,
    versions: &[Version],
    contents: &dyn Contents,
) {
    let slash = if section_dir.is_empty() { "" } else { "/" };
    let prefix = format!("{section_dir}{slash}{SEALED_CONFLICT}");
    let copies: Vec<(String, Entry)> = entries
        .range(prefix.clone()..)
        .take_while(|(p, _)| p.starts_with(&prefix))
        .filter(|(p, e)| e.live() && kind(p) == Kind::SealedManifest)
        .map(|(p, e)| (p.clone(), e.clone()))
        .collect();
    for (at, copy) in copies {
        let mut from = written_with(versions, &copy.content);
        if from.is_empty() {
            from = versions.iter().collect();
        }
        for version in from.iter().filter(|v| key_id(&v.header) != key_id(header)) {
            let content = contents.make(version.header.to_string().into_bytes());
            let (folder, _) = split(&at);
            let path = format!("{folder}/{SEALED_HEADER}{}", short(&content));
            entries.entry(path).or_insert_with(|| Entry {
                vv: copy.vv.clone(),
                content,
                deleted: false,
            });
        }
    }
}

/// - Sealed files that stay keep their header. When one device removed protection while another changed the
///   section, the sealed manifest stays (an edit beats a delete), so the section stays protected. The plain files
///   are sealed in again at the next unlock. Removing protection again then removes it.
///
/// - A protected `section.json` lists no pages, whichever copy they came from.
/// - A header whose sealed files were removed goes, as when one device removed protection while another only
///   changed the public file.
/// - Of two keys, the one that opens the sealed files that stay is used. The other stays with its own sealed files.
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
        let (mut entry, manifest) = (entry.clone(), manifest.clone());
        let Some(mut file) = read(&entry, contents)? else {
            continue;
        };
        let changed = if manifest.deleted {
            // Only a merge of two versions: a device part way through a change of its own is left alone.
            concurrent.contains(&path) && remove_header(&mut file, &path, inputs, contents)?
        } else {
            let both_changed = concurrent.contains(&manifest_path);
            let kept = keep_header(&mut file, &path, inputs, both_changed, contents)?;
            let versions = versions(&path, &manifest_path, inputs, contents)?;
            let matched = match_key(&mut file, &versions, &manifest.content);
            if let Some(header) = &file.encryption {
                keep_other_keys(entries, split(&path).0, header, &versions, contents);
            }
            kept || matched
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
