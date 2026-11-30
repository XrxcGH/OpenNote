//! The feature set of ONNX Runtime (`ort`) in every build of the workspace.
//!
//! Bug N-RELBUILD: the `copy-dylibs` feature, on by default, makes the ort-sys build script copy DirectML.dll into the
//! third parent of its OUT_DIR and that folder's `examples` and `deps`. With cargo's newer build folder layout that
//! parent is `build`, `build/examples` does not exist, and the build script panics. So the Windows x64 release build
//! failed. The released app is one exe that loads DirectML.dll from Windows, so nothing needs the copied DLLs.

use std::path::Path;
use std::process::Command;

/// The features cargo turns on for `package` when it builds the whole workspace with every feature.
fn features_of(package: &str) -> Vec<String> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new(env!("CARGO"))
        .current_dir(&workspace)
        .args([
            "tree",
            "--locked",
            "--workspace",
            "--all-features",
            "-e",
            "normal",
            "--prefix",
            "none",
        ])
        .args(["-f", "{p} [{f}]"])
        .output()
        .expect("cargo tree should run");
    assert!(
        output.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text
        .lines()
        .find(|line| line.starts_with(&format!("{package} v")))
        .unwrap_or_else(|| panic!("{package} is not in the workspace tree"));
    let list = line
        .rsplit_once('[')
        .map(|(_, rest)| rest.trim_end_matches(']'))
        .unwrap_or("");
    list.split(',')
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

#[test]
fn ort_sys_does_not_copy_dylibs() {
    let features = features_of("ort-sys");
    assert!(
        !features.iter().any(|name| name == "copy-dylibs"),
        "ort-sys has copy-dylibs on: {features:?}"
    );
}

#[test]
fn ort_keeps_the_features_the_engines_use() {
    let features = features_of("ort");
    for needed in [
        "std",
        "ndarray",
        "download-binaries",
        "tls-native",
        "api-24",
        "directml",
    ] {
        assert!(
            features.iter().any(|name| name == needed),
            "ort lacks {needed}: {features:?}"
        );
    }
}
