//! The checks after each kill of a core writer (plan 13.6, step 3). A fresh core recovers the notebook, and
//! `verify_notebook` must find nothing wrong. Every page must equal the replayed script at a step no lower than
//! its last acknowledgment, nothing may be lost or duplicated, and a second recovery must change nothing.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use opennote_core::format::CanonicalCodec;
use opennote_core::id::{ClientId, PageId};
use opennote_core::model::Page;
use opennote_core::session::core::Core;
use opennote_core::session::events::RecoveryOutcome;
use opennote_core::session::notebook::NotebookHandle;
use opennote_core::session::page::read_page_dir;
use opennote_core::store::layout::NotebookLayout;
use opennote_core::store::std_fs::StdFs;
use opennote_core::store::verify::verify_notebook;
use opennote_core::testing::oracle::Oracle;
use opennote_core::{Limits, Timings};

use super::core::start_core;
use super::core_script::{self as script, Action, Manifest, Model, CLIENT, STEP};
use super::{Paths, Verified};
use crate::markers::Markers;

/// What the verifier remembers between iterations.
pub struct VerifyState {
    paths: Paths,
    seed: u64,
    /// The edited pages as the last check left them, which is where the next writer starts.
    start: Vec<Page>,
    /// Scratch pages that must exist: `None` in the tree, or the Trash item they were deleted into and the
    /// iteration that deleted them.
    expected: BTreeMap<String, Option<(String, u64)>>,
}

impl VerifyState {
    /// Loads the pages the setup made.
    pub fn new(paths: &Paths, seed: u64) -> Result<VerifyState, String> {
        let manifest = Manifest::load(&paths.data)?;
        Ok(VerifyState {
            paths: paths.clone(),
            seed,
            start: load_pages(&manifest)?,
            expected: BTreeMap::new(),
        })
    }

    /// Checks the notebook after iteration `iteration`.
    pub fn verify(&mut self, iteration: u64, markers: &Markers) -> Result<Verified, String> {
        let manifest = Manifest::load(&self.paths.data)?;
        let (core, notebook) = recover(&self.paths.data, &manifest, iteration)?;
        notebook.close().map_err(|e| format!("close: {e}"))?;
        drop(core);
        let fs = StdFs::new(&Timings::for_crash_tests());
        let report = verify_notebook(&fs, &CanonicalCodec, &manifest.notebook, &Limits::default())
            .map_err(|e| format!("verify_notebook: {e}"))?;
        // A page.md that lags its page is only the readable copy, which Check notebook writes again; recovery
        // leaves it, so a kill between a save and the copy leaves it stale. Anything else is a real problem.
        let problems: Vec<_> = report
            .problems
            .iter()
            .filter(|(_, warning)| !(warning.code == "page.mdMismatch" && warning.detail == "stale"))
            .collect();
        if !problems.is_empty() {
            return Err(format!("verify_notebook found problems (I1): {problems:?}"));
        }
        let pages = load_pages(&manifest)?;
        self.check_pages(iteration, markers, &pages)?;
        let before = snapshot(&manifest.notebook);
        let (core, notebook) = recover(&self.paths.data, &manifest, iteration)?;
        self.check_tree(&notebook, &manifest, (iteration, markers))?;
        notebook.close().map_err(|e| format!("close: {e}"))?;
        drop(core);
        if snapshot(&manifest.notebook) != before {
            return Err("a second recovery changed the notebook".into());
        }
        self.start = pages;
        Ok(Verified {
            pages: u32::try_from(self.start.len()).unwrap_or(0),
            ..Verified::default()
        })
    }

    /// Every edited page equals the script's page at some step from its last acknowledgment on (I2).
    fn check_pages(&self, iteration: u64, markers: &Markers, pages: &[Page]) -> Result<(), String> {
        let models = replay(
            crate::harness::writer_seed(self.seed, iteration),
            iteration,
            &self.start,
        )?;
        for (index, (model, page)) in models.into_iter().zip(pages).enumerate() {
            let start = self.start.get(index).cloned().ok_or("no start page")?;
            let mut oracle = Oracle::new(start);
            for txn in &model.steps {
                oracle
                    .push(txn)
                    .map_err(|e| format!("p{index}: the oracle refused a step: {e:?}"))?;
            }
            let acked = markers.acks.get(&format!("p{index}")).copied().unwrap_or(0);
            let from = usize::try_from(acked).unwrap_or(usize::MAX);
            if oracle.matches_some_step(page, from).is_none() {
                return Err(format!(
                    "p{index}: the page matches no step from acknowledged step {acked} on (I2)"
                ));
            }
        }
        Ok(())
    }

    /// Scratch pages are neither lost nor duplicated, whether a tree change was cut short or not.
    /// A page in a Trash item old enough to expire may be gone too, because each writer's Trash expiry purges it.
    fn check_tree(
        &mut self,
        notebook: &NotebookHandle,
        manifest: &Manifest,
        (iteration, markers): (u64, &Markers),
    ) -> Result<(), String> {
        for words in &markers.tree {
            match words.as_slice() {
                [op, page] if op == "create" || op == "restore" => {
                    self.expected.insert(page.clone(), None);
                }
                [op, page, item] if op == "delete" => {
                    self.expected.insert(page.clone(), Some((item.clone(), iteration)));
                }
                [op, item] if op == "purge" => self
                    .expected
                    .retain(|_, trash| trash.as_ref().is_none_or(|(i, _)| i != item)),
                _ => return Err(format!("an unknown tree marker: {words:?}")),
            }
        }
        let tree = notebook.tree();
        let mut counts: BTreeMap<String, u32> = BTreeMap::new();
        for page in tree.sections.iter().flat_map(|s| &s.pages) {
            *counts.entry(page.id.to_string()).or_default() += 1;
        }
        if let Some((page, _)) = counts.iter().find(|(_, &n)| n > 1) {
            return Err(format!("page {page} is in the tree twice"));
        }
        let trash = notebook.trash().map_err(|e| format!("trash: {e}"))?;
        let trashed: BTreeMap<String, String> = trash
            .iter()
            .flat_map(|item| item.contents.iter().map(|id| (id.to_string(), item.id.to_string())))
            .collect();
        let edited = manifest.pages.iter().map(|page| (page, true, None));
        let scratch = self.expected.iter().map(|(page, trash)| (page, false, trash.as_ref()));
        for (page, must_be_in_tree, trash) in edited.chain(scratch) {
            let in_tree = counts.contains_key(page);
            let expired = trash.is_some_and(|(_, deleted)| may_have_expired(*deleted, iteration));
            if !in_tree && (must_be_in_tree || !(trashed.contains_key(page) || expired)) {
                return Err(format!("page {page} is lost: it is in neither the tree nor Trash"));
            }
        }
        self.follow_unannounced(&counts, &trashed, iteration);
        Ok(())
    }

    /// A tree change that finished may be killed before the writer could say so, or finish in recovery. The
    /// next checks hold each scratch page to where this one found it. A page found in a Trash item no marker
    /// named went there in this iteration, so its item may expire 30 days of iterations from now and no sooner.
    fn follow_unannounced(&mut self, counts: &BTreeMap<String, u32>, trashed: &BTreeMap<String, String>, now: u64) {
        for (page, place) in &mut self.expected {
            if counts.contains_key(page) {
                *place = None;
            } else if let Some(item) = trashed.get(page) {
                if place.as_ref().is_none_or(|(known, _)| known != item) {
                    *place = Some((item.clone(), now));
                }
            }
        }
    }
}

/// Whether a Trash item made in iteration `deleted` may have expired by the end of iteration `now` (spec 12.4).
/// Each iteration's clock starts an hour after the one before, so a long run passes the Trash's 30 days.
fn may_have_expired(deleted: u64, now: u64) -> bool {
    let start = |iteration| opennote_core::Clock::now(&script::clock_for(iteration)).unix_ms();
    let script = STEP.saturating_mul(u32::try_from(script::STEPS).unwrap_or(u32::MAX));
    let script_ms = i64::try_from(script.as_millis()).unwrap_or(i64::MAX);
    let keep_ms = i64::from(Timings::for_crash_tests().trash_days).saturating_mul(86_400_000);
    start(now).saturating_add(script_ms) >= start(deleted).saturating_add(keep_ms)
}

/// Starts a core, recovers the notebook, and opens it.
/// The core runs on the iteration's own clock, as the writers do: on the real one, the Trash would be long past its
/// 30 days once the real date left the script's, and recovery would purge what the check expects to find.
/// The scan and Trash expiry that opening queues run before the notebook is handed back. Left to the maintenance
/// thread, they raced the close, and a second recovery purged what the first had closed too soon to purge.
fn recover(data: &Path, manifest: &Manifest, iteration: u64) -> Result<(Core, NotebookHandle), String> {
    let core = start_core(data, Arc::new(script::clock_for(iteration)))?;
    let report = core
        .recover_pending(Some(&manifest.notebook))
        .map_err(|e| format!("recover_pending: {e}"))?;
    let notebook = core
        .open_notebook(&manifest.notebook)
        .map_err(|e| format!("open_notebook: {e}"))?;
    // The writer is dead, so nothing may keep recovery waiting. Without this check, a skipped recovery shows only
    // as lost edits, which says nothing about why.
    let tree = notebook.tree();
    if tree.access.is_read_only() {
        return Err(format!(
            "recovery opened the notebook read-only: {:?}, notices {:?}",
            tree.access, tree.notices
        ));
    }
    let waits = |o: &RecoveryOutcome| matches!(o, RecoveryOutcome::Deferred { .. } | RecoveryOutcome::OwnerAlive);
    if let Some((page, outcome)) = report.pages.iter().find(|(_, outcome)| waits(outcome)) {
        return Err(format!("recovery of page {page} has to wait: {outcome:?}"));
    }
    notebook
        .run_open_work()
        .map_err(|e| format!("the scan and Trash expiry after opening: {e}"))?;
    Ok((core, notebook))
}

/// The edited pages as they are on disk.
fn load_pages(manifest: &Manifest) -> Result<Vec<Page>, String> {
    let fs = StdFs::new(&Timings::for_crash_tests());
    let section = manifest.section_id()?;
    let mut pages = Vec::new();
    for page in manifest.page_ids()? {
        let dir = page_dir(manifest, section, page);
        let loaded = read_page_dir(&fs, &CanonicalCodec, &dir, &Limits::default())
            .map_err(|e| format!("page {page} can't be read (I1): {e:?}"))?;
        pages.push(loaded.page);
    }
    Ok(pages)
}

fn page_dir(manifest: &Manifest, section: opennote_core::id::SectionId, page: PageId) -> PathBuf {
    NotebookLayout::new(&manifest.notebook).page_dir(section, page)
}

/// Replays an iteration's script on the model, as the writer did.
fn replay(seed: u64, iteration: u64, start: &[Page]) -> Result<Vec<Model>, String> {
    let clock = script::clock_for(iteration);
    let client = ClientId::parse(CLIENT).map_err(|e| format!("{e:?}"))?;
    let mut models: Vec<Model> = start.iter().cloned().map(Model::new).collect();
    for action in script::script(seed, iteration)? {
        clock.advance(STEP);
        match action {
            Action::Edit(page, edit) => {
                let model = models.get_mut(page).ok_or("no such page")?;
                if let Some(request) = model.request(&edit, &client) {
                    model.apply(&request, &clock)?;
                }
            }
            Action::Undo(page) | Action::Redo(page) => {
                let model = models.get_mut(page).ok_or("no such page")?;
                model.undo_or_redo(matches!(action, Action::Redo(_)), &clock, &client)?;
            }
            Action::Save(_) | Action::Tree(_) => {}
        }
    }
    Ok(models)
}

/// The tree files and segments of a notebook, and their bytes.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    crate::hostile::list_files(root)
        .into_iter()
        .filter(|path| path.extension().is_some_and(|ext| ext == "json" || ext == "onk"))
        .filter_map(|path| Some((path.clone(), std::fs::read(&path).ok()?)))
        .collect()
}

#[cfg(test)]
mod tests {
    use opennote_core::session::notebook::{NodePlacement, NodeRef, ParentRef};
    use opennote_core::store::layout::NotebookLayout;

    use super::{may_have_expired, recover, snapshot, Manifest, Markers, Paths, VerifyState};

    #[test]
    fn trash_items_may_expire_after_thirty_days_of_iterations() {
        assert!(!may_have_expired(5, 5 + 719));
        assert!(may_have_expired(5, 5 + 720));
    }

    /// The nightly run failed at iteration 965 with "page … is lost". A writer deleted a scratch page and was
    /// killed before it said so, so the check kept expecting the page in the tree. It accepted the page in Trash,
    /// but 720 iterations later the Trash expiry purged it, and the check didn't know the item could expire.
    #[test]
    fn a_page_deleted_without_a_marker_may_expire_from_the_iteration_the_check_found_it_in_trash() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            notebook: dir.path().join("notebooks").join("Kill"),
            data: dir.path().join("data"),
        };
        super::super::core::setup(&paths).unwrap();
        let manifest = Manifest::load(&paths.data).unwrap();
        let section = manifest.section_id().unwrap();
        let at_end = NodePlacement {
            parent: ParentRef::Section(section),
            before: None,
        };
        let mut state = VerifyState::new(&paths, 7).unwrap();
        let (core, notebook) = recover(&paths.data, &manifest, 0).unwrap();
        let page = notebook.create_page(section, at_end).unwrap();
        notebook.delete(&[NodeRef::Page(page)]).unwrap();
        // The writer said it made the page, and was killed before it could say it deleted it.
        let mut markers = Markers::default();
        markers.tree.push(vec!["create".into(), page.to_string()]);
        state.check_tree(&notebook, &manifest, (0, &markers)).unwrap();
        notebook.close().unwrap();
        drop(core);

        let quiet = Markers::default();
        for iteration in [1, 719, 721] {
            let (core, notebook) = recover(&paths.data, &manifest, iteration).unwrap();
            let in_trash = notebook
                .trash()
                .unwrap()
                .iter()
                .any(|item| item.contents.iter().any(|id| id.to_string() == page.to_string()));
            assert_eq!(in_trash, iteration < 720, "iteration {iteration}");
            state.check_tree(&notebook, &manifest, (iteration, &quiet)).unwrap();
            notebook.close().unwrap();
            drop(core);
        }

        // A page that is gone before its Trash item could expire is still lost.
        let mut lost = Markers::default();
        lost.tree
            .push(vec!["create".into(), "01m3s9twr0pwe2r1dv68abp9q9".into()]);
        let (core, notebook) = recover(&paths.data, &manifest, 722).unwrap();
        let error = state.check_tree(&notebook, &manifest, (722, &lost)).unwrap_err();
        assert!(error.contains("is lost"), "{error}");
        notebook.close().unwrap();
        drop(core);
    }

    /// The nightly run failed at iteration 750 with "a second recovery changed the notebook". Opening queues the
    /// Trash expiry for the maintenance thread. The first recovery closed the notebook before the thread got to
    /// it. The second read the tree before it closed, which gave the thread the time to purge.
    #[test]
    fn a_recovery_expires_trash_before_it_closes_so_a_second_one_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            notebook: dir.path().join("notebooks").join("Kill"),
            data: dir.path().join("data"),
        };
        super::super::core::setup(&paths).unwrap();
        let manifest = Manifest::load(&paths.data).unwrap();
        let layout = NotebookLayout::new(&manifest.notebook);
        let section = manifest.section_id().unwrap();
        let at_end = NodePlacement {
            parent: ParentRef::Section(section),
            before: None,
        };
        let (core, notebook) = recover(&paths.data, &manifest, 0).unwrap();
        let mut items = Vec::new();
        for _ in 0..3 {
            let page = notebook.create_page(section, at_end).unwrap();
            items.extend(notebook.delete(&[NodeRef::Page(page)]).unwrap());
        }
        notebook.close().unwrap();
        drop(core);
        assert!(items.iter().all(|item| layout.trash_item_dir(*item).exists()));
        // Thirty days on, every item has expired. Each round deletes nothing new, so a recovery that skips the
        // expiry leaves the items for the next one.
        for iteration in [721, 722, 723] {
            let (core, notebook) = recover(&paths.data, &manifest, iteration).unwrap();
            notebook.close().unwrap();
            drop(core);
            let left: Vec<_> = items
                .iter()
                .filter(|item| layout.trash_item_dir(**item).exists())
                .collect();
            assert!(
                left.is_empty(),
                "iteration {iteration}: the recovery left expired Trash items {left:?}"
            );
            let before = snapshot(&manifest.notebook);
            let (core, notebook) = recover(&paths.data, &manifest, iteration).unwrap();
            assert!(notebook.trash().unwrap().is_empty());
            notebook.close().unwrap();
            drop(core);
            assert!(
                snapshot(&manifest.notebook) == before,
                "a second recovery changed the notebook"
            );
        }
    }
}
