//! Tasks archived off the board, read a page at a time from each Machine that holds them and
//! listed newest first under the scope's Finished.

use crate::App;
use crate::calls::CallError;
use collie_desktop_protocol::generated::{
    FinishedTask, FinishedTasksPayload, FinishedTasksSuccess, ProjectId,
};
use std::cmp::Ordering;
use std::collections::BTreeMap;

/// One Machine's archived Tasks, as far as they have been read.
#[derive(Debug, Default)]
pub struct Source {
    pub tasks: Vec<FinishedTask>,
    /// Its next page's cursor; none once its last page is in.
    pub next: Option<String>,
    pub reading: bool,
    pub failed: Option<String>,
}

#[derive(Debug, Default)]
pub struct Finished {
    pub open: bool,
    /// Each Machine's, by installation.
    pub sources: BTreeMap<String, Source>,
    /// Counts the fresh reads, so a late page for a scope since left is dropped.
    serial: u64,
}

/// Newest first, the same on every Machine.
fn newer(a: &FinishedTask, b: &FinishedTask) -> Ordering {
    b.archived_at
        .total_cmp(&a.archived_at)
        .then_with(|| b.task.cmp(&a.task))
        .then_with(|| b.installation.cmp(&a.installation))
}

impl Finished {
    /// The newest last Task of the Machines with a page unread: nothing older can be listed yet,
    /// as that page may hold Tasks newer than it.
    fn floor(&self) -> Option<&FinishedTask> {
        self.sources
            .values()
            .filter(|source| source.next.is_some())
            .filter_map(|source| source.tasks.last())
            .min_by(|a, b| newer(a, b))
    }

    /// Every Machine's Tasks read so far, newest first, down to the floor.
    pub fn shown(&self) -> Vec<&FinishedTask> {
        let floor = self.floor();
        let mut all: Vec<&FinishedTask> = self
            .sources
            .values()
            .flat_map(|source| &source.tasks)
            .filter(|task| floor.is_none_or(|floor| newer(task, floor) != Ordering::Greater))
            .collect();
        all.sort_by(|a, b| newer(a, b));
        all
    }

    pub fn more(&self) -> bool {
        self.sources.values().any(|source| source.next.is_some())
    }

    /// The Machines whose next page the floor waits on, and their cursors.
    fn waited_on(&self) -> Vec<(String, String)> {
        let Some(floor) = self.floor() else {
            return Vec::new();
        };
        self.sources
            .iter()
            .filter(|(_, source)| !source.reading)
            .filter(|(_, source)| {
                source
                    .tasks
                    .last()
                    .is_some_and(|last| newer(last, floor) == Ordering::Equal)
            })
            .filter_map(|(installation, source)| Some((installation.clone(), source.next.clone()?)))
            .collect()
    }
}

impl App {
    /// Opens or closes the scope's archived Tasks; opening reads them afresh.
    pub fn toggle_finished(&mut self) {
        self.board.finished.open ^= true;
        if self.board.finished.open {
            self.read_finished();
        }
    }

    /// Reads the first page of the scope's archived Tasks from every Machine.
    pub fn read_finished(&mut self) {
        let finished = &mut self.board.finished;
        finished.serial += 1;
        finished.sources = self
            .machines
            .iter()
            .map(|shown| (shown.machine.installation.clone(), Source::default()))
            .collect();
        let every: Vec<String> = finished.sources.keys().cloned().collect();
        for installation in every {
            self.finished_page(installation, None);
        }
    }

    /// The board moved to another scope: what was read was the last one's.
    pub fn finished_rescoped(&mut self) {
        if self.board.finished.open {
            self.read_finished();
        } else {
            self.board.finished.serial += 1;
            self.board.finished.sources.clear();
        }
    }

    /// The next page of each Machine the list waits on.
    pub fn older_finished(&mut self) {
        for (installation, next) in self.board.finished.waited_on() {
            self.finished_page(installation, Some(next));
        }
    }

    /// Reads again the page a Machine could not give, leaving the others as they are.
    pub fn retry_finished(&mut self, installation: &str) {
        let next = self
            .board
            .finished
            .sources
            .get(installation)
            .and_then(|source| source.next.clone());
        self.finished_page(installation.to_string(), next);
    }

    fn finished_page(&mut self, installation: String, before: Option<String>) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let serial = self.board.finished.serial;
        if let Some(source) = self.board.finished.sources.get_mut(&installation) {
            source.reading = true;
            source.failed = None;
        }
        let project = self.nav.scope.as_ref().map(|scope| ProjectId {
            installation: scope.installation.clone(),
            id: scope.id.clone(),
        });
        let payload = FinishedTasksPayload {
            installation: installation.clone(),
            project: project.map(Some),
            before: before.map(Some),
        };
        core.request(
            "finishedTasks",
            payload,
            move |app: &mut App, read: Result<FinishedTasksSuccess, CallError>| {
                app.finished_heard(serial, &installation, read)
            },
        );
    }

    fn finished_heard(
        &mut self,
        serial: u64,
        installation: &str,
        read: Result<FinishedTasksSuccess, CallError>,
    ) {
        let finished = &mut self.board.finished;
        if finished.serial != serial {
            return;
        }
        let Some(source) = finished.sources.get_mut(installation) else {
            return;
        };
        source.reading = false;
        match read {
            Ok(page) => {
                source.tasks.extend(page.tasks);
                source.next = page.next;
            }
            Err(failed) => source.failed = Some(failed.0),
        }
    }

    /// Opens an archived Task on its Overview, through its newest Run.
    pub fn open_finished(&mut self, installation: String, task: String, run: String) {
        let machine = self
            .machines
            .iter()
            .find(|shown| shown.machine.installation == installation)
            .map_or_else(|| installation.clone(), |shown| shown.machine.name.clone());
        // WARNING: no card placed it, so a card opened before must not close it.
        self.board.opened = None;
        self.open_placed(installation, run, machine, task);
    }
}
