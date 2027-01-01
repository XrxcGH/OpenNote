//! Switching a protected section to another version of its sealed files that sync kept (ADR 0049). It takes two folder
//! renames, and a stop between them leaves the section without `.sealed`. The name the first rename gives says which
//! switch it belongs to, and which device started it, so that device's next start can undo it. Another device may see
//! the first rename alone while sync still brings the second, and changes nothing.

use std::path::Path;

use sha2::{Digest, Sha256};

use super::{crypto, ProtectError, SEALED_CONFLICT, SEALED_DIR};
use crate::error::{FsError, FsErrorKind};
use crate::id::DeviceId;
use crate::store::fs::Fs;

/// How a folder's name ends that holds the version a switch to `name` on `device` put away.
fn mark(device: DeviceId, name: &str) -> String {
    let hash = Sha256::digest(format!("{device}/{name}").as_bytes());
    format!("x{}", crypto::hex(hash.get(..4).unwrap_or_default()))
}

/// Whether the section has a version in use.
fn in_use(disk: &dyn Fs, dir: &Path) -> Result<bool, FsError> {
    match disk.metadata(&dir.join(SEALED_DIR)) {
        Ok(_) => Ok(true),
        Err(e) if e.kind == FsErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Makes the kept version `name` the section's own, and keeps the one in use in turn. The section is locked, and
/// `disk` is the real file system. Without a version in use, as after a switch that an older OpenNote didn't finish,
/// only the second rename runs.
pub fn switch_version(disk: &dyn Fs, dir: &Path, name: &str, device: DeviceId) -> Result<(), ProtectError> {
    let current = dir.join(SEALED_DIR);
    let random = crypto::hex(&crypto::random::<4>()?);
    let kept = dir.join(format!("{SEALED_CONFLICT}{random}{}", mark(device, name)));
    let used = in_use(disk, dir)?;
    if used {
        disk.rename_dir(&current, &kept)?;
    }
    if let Err(error) = disk.rename_dir(&dir.join(name), &current) {
        if used {
            // If this fails too, opening the notebook again undoes it.
            let _ = disk.rename_dir(&kept, &current);
        }
        return Err(error.into());
    }
    Ok(())
}

/// Undoes a switch that `device` stopped between its renames: the version that was in use goes back. Does nothing
/// unless exactly one folder can be that version.
pub fn undo_stopped_switch(disk: &dyn Fs, dir: &Path, device: DeviceId) -> Result<bool, FsError> {
    if in_use(disk, dir)? {
        return Ok(false);
    }
    let versions: Vec<String> = disk
        .read_dir(dir)?
        .into_iter()
        .filter(|e| e.is_dir && e.name.starts_with(SEALED_CONFLICT))
        .map(|e| e.name)
        .collect();
    let put_away_for = |version: &String, target: &String| version.ends_with(&mark(device, target));
    // A version that a later switch was going to had been put away by an earlier one.
    let mut found = versions.iter().filter(|version| {
        versions.iter().any(|target| put_away_for(version, target))
            && !versions.iter().any(|later| put_away_for(later, version))
    });
    let (Some(version), None) = (found.next(), found.next()) else {
        return Ok(false);
    };
    disk.rename_dir(&dir.join(version), &dir.join(SEALED_DIR))?;
    Ok(true)
}
