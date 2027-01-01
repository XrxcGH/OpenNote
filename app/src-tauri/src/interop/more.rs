//! The extra interop operations behind one command, `interop_more`. The interface names an operation and sends its
//! arguments as JSON. One command keeps the list of Tauri commands, the permissions, and the handler list short.
//! The import and export area keeps growing: saving an import report, sending a copy to a folder, sharing as a
//! file, and the rest. Each adds a match arm and a function here.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::{grants, jobs};
use crate::ipc::{IpcError, IpcResult};

/// Runs the operation `op` with its arguments.
#[tauri::command]
pub async fn interop_more(app: AppHandle, op: String, args: Value) -> IpcResult<Value> {
    let data = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir());
    tauri::async_runtime::spawn_blocking(move || dispatch(&op, args, &data))
        .await
        .map_err(|e| IpcError::invalid("op", &e.to_string()))?
}

fn dispatch(op: &str, args: Value, data: &Path) -> IpcResult<Value> {
    match op {
        "save_report" => save_report(parse(args)?),
        "save_text" => save_text(parse(args)?),
        "send_state" => send::state(data, parse(args)?),
        "send_favorite" => send::favorite(data, parse(args)?),
        "send_record" => send::record(data, parse(args)?),
        "pdf_stage" => super::pdf_stage::stage(parse(args)?),
        "open_launch" => super::open_files::take_launch(data),
        "open_picked" => super::open_files::open_picked(parse(args)?),
        "open_read" => super::open_files::read(parse(args)?),
        "open_write" => super::open_files::write(parse(args)?),
        "open_stat" => super::open_files::stat(parse(args)?),
        "open_list" => super::open_files::list(data),
        "open_link" => super::open_files::link(data, parse(args)?),
        "open_default_apps" => super::open_files::default_apps(),
        "pdf_unstage" => super::pdf_stage::unstage(parse(args)?),
        other => Err(IpcError::invalid(
            "op",
            &format!("There is no operation called {other}."),
        )),
    }
}

/// Reads the arguments of an operation.
pub(super) fn parse<T: for<'de> Deserialize<'de>>(args: Value) -> IpcResult<T> {
    serde_json::from_value(args).map_err(|e| IpcError::invalid("args", &e.to_string()))
}

/// The first name like `Name.ext`, `Name (2).ext`, and so on that does not exist in `folder`.
pub(super) fn unique_path(folder: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut path = folder.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while path.exists() {
        path = folder.join(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    path
}

#[derive(Deserialize)]
struct SaveReport {
    job: String,
    folder: String,
}

/// Writes the Markdown report of a finished import into a folder the person chose.
fn save_report(args: SaveReport) -> IpcResult<Value> {
    let folder = grants::require(&args.folder)?;
    if !folder.is_dir() {
        return Err(IpcError::invalid("folder", "Choose a folder that exists."));
    }
    let markdown = jobs::report_for(&args.job)
        .ok_or_else(|| IpcError::invalid("job", "That import has no report to save any more."))?;
    let path = unique_path(&folder, "OpenNote import report", "md");
    std::fs::write(&path, markdown)
        .map_err(|e| IpcError::invalid("folder", &format!("The report could not be saved: {e}")))?;
    grants::grant(&path);
    Ok(json!({ "path": path.to_string_lossy() }))
}

/// The biggest Markdown file `save_text` writes.
const MAX_SAVED_TEXT: usize = 8 << 20;

#[derive(Deserialize)]
struct SaveText {
    folder: String,
    name: String,
    text: String,
}

/// A file name stem made safe: letters, digits, spaces, and a few marks, at most 80 characters.
fn safe_stem(name: &str) -> String {
    let kept: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '(' | ')' | ',' | '.'))
        .take(80)
        .collect();
    let trimmed = kept.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "OpenNote".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Writes Markdown, such as a PDF's highlights, as a new file in a folder the person chose. It never replaces a file.
fn save_text(args: SaveText) -> IpcResult<Value> {
    let folder = Path::new(&args.folder);
    if !folder.is_absolute() || !folder.is_dir() {
        return Err(IpcError::invalid("folder", "Choose a folder that exists."));
    }
    if args.text.len() > MAX_SAVED_TEXT {
        return Err(IpcError::invalid("text", "The text is too long to save."));
    }
    let path = unique_path(folder, &safe_stem(&args.name), "md");
    std::fs::write(&path, args.text)
        .map_err(|e| IpcError::invalid("folder", &format!("The file could not be saved: {e}")))?;
    Ok(json!({ "path": path.to_string_lossy() }))
}

/// The folders a person sends copies to, and the copies already sent, for "Update the copy".
mod send {
    use super::*;

    /// What is kept in `send_to.json`.
    #[derive(Default, Serialize, Deserialize)]
    struct Store {
        favorites: Vec<String>,
        copies: Vec<Copy>,
    }

    #[derive(Clone, Serialize, Deserialize)]
    pub struct Copy {
        /// The node of the interface's tree that was sent.
        node: String,
        format: String,
        path: String,
        /// The path of the copy an update replaced, when the new file has another one. It leaves the list.
        #[serde(default, skip_serializing)]
        replaces: Option<String>,
    }

    fn file(data: &Path) -> PathBuf {
        data.join("send_to.json")
    }

    fn load(data: &Path) -> Store {
        std::fs::read(file(data))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save(data: &Path, store: &Store) -> IpcResult<()> {
        std::fs::create_dir_all(data).map_err(|e| IpcError::invalid("folder", &e.to_string()))?;
        let bytes = serde_json::to_vec_pretty(store).map_err(|e| IpcError::invalid("store", &e.to_string()))?;
        std::fs::write(file(data), bytes).map_err(|e| IpcError::invalid("folder", &e.to_string()))
    }

    #[derive(Deserialize)]
    pub struct StateArgs {
        node: Option<String>,
    }

    /// The favorite folders that still exist, and the copies of a node whose files still exist.
    pub fn state(data: &Path, args: StateArgs) -> IpcResult<Value> {
        let store = load(data);
        let favorites: Vec<&String> = store.favorites.iter().filter(|f| Path::new(f).is_dir()).collect();
        let copies: Vec<&Copy> = store
            .copies
            .iter()
            .filter(|c| args.node.as_deref().is_none_or(|n| n == c.node) && Path::new(&c.path).is_file())
            .collect();
        Ok(json!({ "favorites": favorites, "copies": copies }))
    }

    #[derive(Deserialize)]
    pub struct FavoriteArgs {
        path: String,
        add: bool,
    }

    /// Adds a folder to the favorites or removes it.
    pub fn favorite(data: &Path, args: FavoriteArgs) -> IpcResult<Value> {
        let mut store = load(data);
        store.favorites.retain(|f| f != &args.path);
        if args.add {
            if !Path::new(&args.path).is_dir() {
                return Err(IpcError::invalid("path", "Choose a folder that exists."));
            }
            store.favorites.insert(0, args.path);
            store.favorites.truncate(12);
        }
        save(data, &store)?;
        Ok(json!({ "favorites": store.favorites }))
    }

    /// Remembers a copy that was sent, replacing an earlier record of the same file.
    pub fn record(data: &Path, copy: Copy) -> IpcResult<Value> {
        let mut store = load(data);
        store
            .copies
            .retain(|c| c.path != copy.path && Some(&c.path) != copy.replaces.as_ref());
        store.copies.insert(0, copy);
        store.copies.truncate(50);
        save(data, &store)?;
        Ok(json!({}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn favorite_folders_and_sent_copies_are_kept() {
        let dir = tempfile::tempdir().expect("a folder");
        let data = dir.path().join("data");
        let target = dir.path().join("OneDrive");
        std::fs::create_dir(&target).expect("a folder");
        let file = target.join("Notes.docx");
        std::fs::write(&file, b"x").expect("a file");
        let path = target.to_string_lossy();
        dispatch("send_favorite", json!({ "path": path, "add": true }), &data).expect("adds");
        let copy = json!({ "node": "n1", "format": "docx", "path": file.to_string_lossy() });
        dispatch("send_record", copy, &data).expect("records");
        let state = dispatch("send_state", json!({ "node": "n1" }), &data).expect("reads");
        assert_eq!(state["favorites"].as_array().map(Vec::len), Some(1));
        assert_eq!(state["copies"].as_array().map(Vec::len), Some(1));
        let other = dispatch("send_state", json!({ "node": "n2" }), &data).expect("reads");
        assert_eq!(other["copies"].as_array().map(Vec::len), Some(0));
        let moved = dir.path().join("Essay.zip");
        std::fs::write(&moved, "x").expect("a file");
        let copy = json!({
            "node": "n1", "format": "docx",
            "path": moved.to_string_lossy(), "replaces": file.to_string_lossy()
        });
        dispatch("send_record", copy, &data).expect("records");
        let state = dispatch("send_state", json!({ "node": "n1" }), &data).expect("reads");
        assert_eq!(state["copies"].as_array().map(Vec::len), Some(1));
        std::fs::remove_file(&moved).expect("removes");
        let gone = dispatch("send_state", json!({ "node": "n1" }), &data).expect("reads");
        assert_eq!(gone["copies"].as_array().map(Vec::len), Some(0));
        dispatch("send_favorite", json!({ "path": path, "add": false }), &data).expect("removes");
        let none = dispatch("send_state", json!({}), &data).expect("reads");
        assert_eq!(none["favorites"].as_array().map(Vec::len), Some(0));
    }

    #[test]
    fn a_saved_report_gets_a_new_name_each_time() {
        let dir = tempfile::tempdir().expect("a folder");
        grants::grant(dir.path());
        jobs::remember_report("import-1", "# Report".to_owned());
        let args = || json!({ "job": "import-1", "folder": dir.path().to_string_lossy() });
        let first = dispatch("save_report", args(), dir.path()).expect("saves");
        let second = dispatch("save_report", args(), dir.path()).expect("saves again");
        assert_ne!(first["path"], second["path"]);
        assert_eq!(
            std::fs::read_to_string(first["path"].as_str().expect("a path")).expect("reads"),
            "# Report"
        );
        assert!(dispatch(
            "save_report",
            json!({ "job": "gone", "folder": dir.path().to_string_lossy() }),
            dir.path()
        )
        .is_err());
        assert!(dispatch("nothing", json!({}), dir.path()).is_err());
    }

    #[test]
    fn saved_text_gets_a_safe_new_name_and_never_replaces_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().to_string_lossy().into_owned();
        let save = |name: &str| {
            let text = "# Highlights\n".to_owned();
            save_text(SaveText {
                folder: folder.clone(),
                name: name.into(),
                text,
            })
            .unwrap()
        };
        let first = save("..\\..\\Bio: notes?");
        let second = save("..\\..\\Bio: notes?");
        let first = first["path"].as_str().unwrap().to_owned();
        assert!(first.ends_with("Bio notes.md"), "{first}");
        assert_ne!(first, second["path"].as_str().unwrap());
        assert_eq!(safe_stem("..."), "OpenNote");
        let refused = save_text(SaveText {
            folder: "relative".into(),
            name: "x".into(),
            text: String::new(),
        });
        assert!(refused.is_err());
    }
}
