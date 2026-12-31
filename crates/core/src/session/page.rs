//! An open page: edits, undo, saves, history, and conflicts (plan 9.2 and 9.4). Owned by WP5.
//!
//! A [`PageHandle`] is one client's view of a page session. Every client with the page open shares the
//! session, which holds the page, one undo stack per client, the save state, the journal, and the fingerprint
//! of `page.json`. The session lives while any client has the page open.

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, EditError};
use crate::id::{AssetId, BlockId, ClientId, PageId, RevisionId, StrokeId};
use crate::limits::Limits;
use crate::model::{Asset, BlockData, DeviceRef, Page, Rect, Revision, VersionEntry};
use crate::ops::resolve::{StrokeTxnMeta, TxnRequest};
use crate::ops::AppliedChanges;
use crate::order::OrderKey;
use crate::seams::{Codec, LinkResolver};
use crate::store::assets::AssetSource;
use crate::store::fs::Fs;
use crate::store::notebook_store::{next_revision, read_page_files, write_page_files};
use crate::store::page_store::{LoadError, LoadedPage};
use crate::store::PageFiles;
use crate::time::{SystemClock, Timestamp};
use crate::wire::envelope::Envelope;
use crate::wire::frames::AppliedFrame;

mod edits;
mod external;
pub(crate) mod save;
pub(crate) mod state;
mod versions;
pub(crate) mod view;

#[cfg(test)]
mod tests;

pub use external::EditedImport;
pub(crate) use state::{Opening, PageSession};
pub use view::StrokeRead;

/// The answer to an applied edit (plan 11.4).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TxnAck {
    /// The journal sequence number of the transaction.
    pub seq: u64,
    /// Whether the transaction is in the journal file, so an app crash no longer loses it. When false (the journal
    /// thread is slower than its wait, or the journal can't be written), the edit is safe only once a save through
    /// `seq` reports `core:saved`, and the interface must not say "Saved" before then.
    pub written: bool,
    /// The order keys the core made for new blocks.
    pub order_keys: BTreeMap<BlockId, OrderKey>,
    /// Whether the client can undo.
    pub can_undo: bool,
    /// Whether the client can redo.
    pub can_redo: bool,
}

/// Bytes of an asset for the asset protocol.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetBytes {
    /// The media type.
    pub mime: String,
    /// The asset's whole size.
    pub total: u64,
    /// The range returned, for range requests.
    pub range: Option<Range<u64>>,
    /// The bytes.
    pub bytes: Vec<u8>,
}

/// A saved revision, for the interface.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionInfo {
    /// The revision.
    pub revision: RevisionId,
    /// When it was saved.
    pub saved_at: Timestamp,
    /// Whether the save is confirmed on disk.
    pub confirmed: bool,
}

/// What restoring a version did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RestoreResult {
    /// The page now holds the version, as a new revision.
    Restored {
        /// The new revision.
        revision: RevisionInfo,
    },
    /// The version became a new page.
    Copied {
        /// The new page.
        page: PageId,
    },
}

/// An open conflict of a page (spec 14.1).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    /// The other version's revision.
    pub revision: RevisionId,
    /// The device that saved it.
    pub device: DeviceRef,
    /// When it was saved.
    pub saved_at: Timestamp,
}

/// How a conflict is resolved.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictChoice {
    /// Keep this device's version.
    KeepMine,
    /// Keep the other version.
    KeepTheirs,
    /// Keep both as separate pages.
    KeepBoth,
}

/// An open page, for one client. Cloning shares its session.
#[derive(Clone)]
pub struct PageHandle {
    pub(crate) session: Arc<PageSession>,
    pub(crate) client: ClientId,
}

impl std::fmt::Debug for PageHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PageHandle")
            .field("page", &self.session.id)
            .field("client", &self.client)
            .finish()
    }
}

impl PageHandle {
    /// The page's ID.
    pub fn id(&self) -> PageId {
        self.session.id
    }

    /// The client this handle was opened for.
    pub fn client(&self) -> &ClientId {
        &self.client
    }

    /// The page envelope (plan 11.3), with the strokes that meet `viewport` first.
    pub fn envelope(&self, viewport: Option<Rect>) -> Result<Envelope, CoreError> {
        self.session.envelope(&self.client, viewport)
    }

    /// The strokes that didn't fit in an envelope for `viewport`, as messages for the page's channel.
    pub fn remaining_ink(&self, viewport: Rect) -> Vec<Vec<u8>> {
        self.session.ink_chunks(viewport)
    }

    /// Reads strokes by ID, by area, or both, for pages whose far ink the interface doesn't hold: the live strokes
    /// named by `strokes` that meet `rect`. A missing filter lets every stroke through.
    pub fn read_strokes(&self, strokes: Option<&[StrokeId]>, rect: Option<Rect>) -> view::StrokeRead {
        self.session.read_strokes(strokes, rect)
    }

    /// Resolves, applies, and journals an edit request.
    pub fn apply(&self, req: TxnRequest) -> Result<TxnAck, EditError> {
        if req.page != self.session.id {
            return Err(EditError::NotFound(format!("page {}", req.page)));
        }
        self.session.apply(&req)
    }

    /// Adds strokes sent as binary records.
    pub fn add_strokes(&self, meta: StrokeTxnMeta, records: &[u8]) -> Result<TxnAck, EditError> {
        self.session.add_strokes(&meta, records)
    }

    /// Journals a progress record of a stroke still being drawn.
    pub fn ink_progress(&self, _client: &ClientId, record: &[u8]) -> Result<(), EditError> {
        self.session.ink_progress(record)
    }

    /// Undoes the client's last step.
    pub fn undo(&self, client: &ClientId) -> Result<Option<AppliedFrame>, EditError> {
        self.session.undo_redo(client, false)
    }

    /// Redoes the client's last undone step.
    pub fn redo(&self, client: &ClientId) -> Result<Option<AppliedFrame>, EditError> {
        self.session.undo_redo(client, true)
    }

    /// The frame that pushes changes another window made to this client (`core:txn-applied`).
    pub fn changes_frame(&self, changes: &AppliedChanges) -> Result<AppliedFrame, EditError> {
        let st = self.session.state();
        self.session.frame(&st, &self.client, (st.seq, changes, None))
    }

    /// Imports a file as an asset of the page.
    pub fn import_asset(&self, source: AssetSource) -> Result<Asset, CoreError> {
        self.session.import_asset(source)
    }

    /// Hands the page an asset whose file was written in its `assets` folder by something other than an import,
    /// such as the recorder. The `addAsset` edit then puts it in the table, and replaces an entry that is still
    /// marked as growing.
    pub fn adopt_asset(&self, asset: Asset) {
        self.session.adopt_asset(asset);
    }

    /// Reads an asset, or a byte range of it.
    pub fn asset_bytes(&self, asset: AssetId, range: Option<Range<u64>>) -> Result<AssetBytes, CoreError> {
        self.session.asset_bytes(asset, range)
    }

    /// Saves the page now.
    pub fn save_now(&self) -> Result<RevisionInfo, CoreError> {
        match self.session.save(save::Why::Now)? {
            Some(info) => Ok(info),
            None => Ok(self.session.current_revision()),
        }
    }

    /// Why the page is read-only, if it is.
    pub fn read_only(&self) -> Option<crate::model::ReadOnlyReason> {
        self.session.read_only()
    }

    /// Whether `bytes` are the `page.json` this session last read or wrote. Another program can change the text
    /// and keep the revision fields, so the revision alone can't tell (T2-D04-6).
    pub fn is_own_file(&self, bytes: &[u8]) -> bool {
        self.session.state().bytes[..] == bytes[..]
    }

    /// Whether the page has changes that aren't saved yet.
    pub fn has_unsaved(&self) -> bool {
        self.session.state().dirty.is_some()
    }

    /// The page's strokes as polylines in page coordinates, as `ink.svg` lays them out.
    pub fn ink_lines(&self) -> Vec<crate::format::readable::InkLine> {
        crate::format::readable::ink_lines(&self.session.state().page)
    }

    /// The page's saved versions, newest first.
    pub fn history(&self) -> Result<Vec<VersionEntry>, CoreError> {
        self.session.history()
    }

    /// The page's saved versions, newest first, with the page as it is now at the top (the History panel's list).
    pub fn history_with_current(&self) -> Result<Vec<VersionEntry>, CoreError> {
        self.session.history_with_current()
    }

    /// A saved version, read-only.
    pub fn open_version(&self, rev: RevisionId) -> Result<Envelope, CoreError> {
        self.session.open_version(rev)
    }

    /// Restores a version, or makes it a new page.
    pub fn restore_version(&self, rev: RevisionId, as_copy: bool) -> Result<RestoreResult, CoreError> {
        self.session.restore_version(rev, as_copy)
    }

    /// Brings blocks back from a saved version, with their strokes and assets, as one transaction. The client's
    /// next sequence number goes in `client_seq`, and one undo step reverses it.
    pub fn restore_blocks(&self, client_seq: u64, rev: RevisionId, blocks: &[BlockId]) -> Result<TxnAck, EditError> {
        self.session.restore_blocks((&self.client, client_seq), rev, blocks)
    }

    /// The readable copies of this page that a person edited in another program, which OpenNote kept aside
    /// instead of overwriting.
    pub fn edited_copies(&self) -> Result<Vec<crate::store::external::EditedCopy>, CoreError> {
        self.session.edited_copies()
    }

    /// The page's `page.md`, for "Open in another editor". `None` for a page of an encrypted section, which has
    /// no readable copy.
    pub fn page_md_path(&self) -> Option<PathBuf> {
        self.session.page_md_path()
    }

    /// Keeps aside a readable copy a person edited in another program since the last save, as the next save
    /// would, and returns the edited copies. The folder watcher calls it when `page.md` changes.
    pub fn collect_edited_copies(&self) -> Result<Vec<crate::store::external::EditedCopy>, CoreError> {
        self.session.collect_edited_copies()
    }

    /// Plans how the text of an edited `page.md` comes into the page. Nothing changes until the interface sends
    /// the plan's edits as a request.
    pub fn plan_edited_import(&self, copy: &Path) -> Result<EditedImport, CoreError> {
        self.session.plan_edited_import(copy)
    }

    /// Plans how the text of the page's `page.md` comes into the page, when another program edited it since
    /// OpenNote wrote it. Nothing changes until the interface sends the plan's edits as a request.
    pub fn plan_readable_import(&self) -> Result<Option<EditedImport>, CoreError> {
        self.session.plan_readable_import()
    }

    /// Deletes an edited copy, once its text is brought in or the person turns it down.
    pub fn discard_edited_copy(&self, copy: &Path) -> Result<(), CoreError> {
        self.session.discard_edited_copy(copy)
    }

    /// The files of this page that are only in the cloud, so the interface can ask for them before it shows
    /// the page.
    pub fn cloud_only_files(&self) -> Vec<PathBuf> {
        self.session.cloud_only_files()
    }

    /// Names a version, or marks it to keep forever.
    pub fn name_version(&self, rev: RevisionId, name: Option<String>, keep: bool) -> Result<(), CoreError> {
        self.session.name_version(rev, name, keep)
    }

    /// The page's open conflicts.
    pub fn conflicts(&self) -> Result<Vec<ConflictInfo>, CoreError> {
        self.session.conflicts()
    }

    /// The file blocks that show `asset`. The shell points them at a newer copy when an attachment edited in its own
    /// app is saved back while the page isn't open in the interface.
    pub fn file_blocks_of(&self, asset: AssetId) -> Vec<BlockId> {
        let st = self.session.state();
        st.page
            .blocks
            .iter()
            .filter(|block| matches!(&block.data, BlockData::File(file) if file.asset == asset))
            .map(|block| block.id)
            .collect()
    }

    /// The page as it is now, as plain text, for a side-by-side view of a conflict.
    pub fn text(&self) -> String {
        self.session.current_text()
    }

    /// The other version of a conflict as plain text.
    pub fn conflict_text(&self, rev: RevisionId) -> Result<String, CoreError> {
        self.session.conflict_page(rev).map(|(_, _, page, _)| page.plain_text())
    }

    /// The blocks that differ between the page now and the other version of a conflict, as JSON, so each block
    /// type can show its own compare view (ADR 0089).
    pub fn conflict_blocks(&self, rev: RevisionId) -> Result<Vec<serde_json::Value>, CoreError> {
        let (_, _, other, _) = self.session.conflict_page(rev)?;
        Ok(crate::merge::differing_blocks_json(&self.session.state().page, &other))
    }

    /// The other version of a conflict, read-only.
    pub fn open_conflict(&self, rev: RevisionId) -> Result<Envelope, CoreError> {
        self.session.open_conflict(rev)
    }

    /// Resolves a conflict.
    pub fn resolve_conflict(&self, rev: RevisionId, choice: ConflictChoice) -> Result<RevisionInfo, CoreError> {
        self.session.resolve_conflict(rev, choice)
    }

    /// Repairs damaged ink (spec 9.6).
    pub fn repair_ink(&self) -> Result<RevisionInfo, CoreError> {
        self.session.repair_ink()
    }

    /// Clears the read-only attribute of `page.json`.
    pub fn make_editable(&self) -> Result<(), CoreError> {
        self.session.make_editable()
    }

    /// Waits until the journal record `seq` is on disk.
    pub fn wait_durable(&self, seq: u64, timeout: Duration) -> Result<(), CoreError> {
        match self.session.journal().as_ref() {
            Some(journal) => Ok(journal.wait_durable(seq, timeout)?),
            None if seq == 0 => Ok(()),
            None => Err(CoreError::Journal(crate::error::JournalError::Closed)),
        }
    }

    /// Closes the page for a client, saving it when the last client leaves. If that save fails, the page keeps its
    /// edits in memory and tries again, and a client that opens it meanwhile finds them.
    pub fn close(self, client: &ClientId) -> Result<(), CoreError> {
        let last = {
            let mut st = self.session.state();
            if let Some(state) = st.clients.get_mut(client) {
                state.opens = state.opens.saturating_sub(1);
                if state.opens == 0 {
                    if let Some(stack) = st.clients.remove(client).and_then(|c| c.undo) {
                        let bytes = stack.bytes();
                        st.undo_bytes = st.undo_bytes.saturating_sub(bytes);
                        self.session.ctx.release_undo(bytes);
                    }
                }
            }
            st.clients.is_empty()
        };
        if last {
            self.session.leave()
        } else {
            Ok(())
        }
    }
}

/// Reads a page folder without a session, for importers, exporters, and tools.
pub fn read_page_dir(fs: &dyn Fs, codec: &dyn Codec, dir: &Path, limits: &Limits) -> Result<LoadedPage, LoadError> {
    read_page_files(fs, codec, dir, limits)
}

/// Writes a page folder without a session or a journal (spec 17.7, the writer without a journal).
///
/// The new revision's parent is the page's revision, unless the page has none yet. It keeps the device and
/// writer of the page's revision, so an importer sets those. Pending ink records become a new segment.
pub fn write_page_dir(fs: &dyn Fs, codec: &dyn Codec, dir: &Path, page: &Page) -> Result<Revision, CoreError> {
    let clock = SystemClock::new();
    let revision = next_revision(page, &clock, &page.revision.device, &page.revision.writer);
    let files = PageFiles { fs, codec, dir };
    Ok(write_page_files(&files, &clock, page, revision)?.revision)
}

/// Links in `page.md` (spec 11.1): relative paths to other pages of the notebook, and asset file names.
pub(crate) struct PageLinks {
    pub(crate) from: PathBuf,
    pub(crate) pages: HashMap<PageId, PathBuf>,
    pub(crate) assets: BTreeMap<AssetId, String>,
}

impl LinkResolver for PageLinks {
    fn page_md(&self, _from: PageId, to: PageId) -> Option<String> {
        let target = self.pages.get(&to)?;
        let page = target.file_name()?.to_string_lossy().into_owned();
        let section = target.parent()?.file_name()?.to_string_lossy().into_owned();
        let same_section = self.from.parent() == target.parent();
        Some(if same_section {
            format!("../{page}/page.md")
        } else {
            format!("../../{section}/{page}/page.md")
        })
    }

    fn asset_file(&self, asset: AssetId) -> Option<String> {
        self.assets.get(&asset).map(|file| format!("assets/{file}"))
    }
}
