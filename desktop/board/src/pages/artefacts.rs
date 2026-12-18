//! The Artefacts page: retained material across the Flock's Runs and Machines, each result
//! opened on its owning Run's record.

use super::clock::{ago, human_bytes};
use super::common::{code, heading, muted, page, request_id};
use crate::App;
use crate::board::model;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::shell::Page;
use base64::Engine;
use collie_desktop_protocol::generated::{
    Artefact, ArtefactReadPayload, ArtefactSearchPayload, ArtefactSeenPayload, Capabilities,
    Encoding, FlockArtefacts, FoundArtefact, MachineSearched, MachineSearchedState, RunFile,
};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Kit, SegmentedControl, Select, SelectAppearance, TextInput,
};
use serde_json::json;
use std::collections::{BTreeSet, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};

const PEEK_BYTES: usize = 2048;
const PEEK_LINES: usize = 14;
const ROLES: [&str; 6] = [
    "evidence",
    "handoff",
    "plan",
    "report",
    "context",
    "deliverable",
];
const ANY_ROLE: &str = "Any role";
const OTHER_ROLE: &str = "Other role…";
pub const STUCK: &str = "A host sent the same page again. Collie stopped loading more.";
const TOO_MANY_PAGES: &str = "A host kept sending more pages. Collie stopped loading more.";
pub const MAX_PAGES: usize = 100;
pub const TASK_SEARCH_AT_ONCE: usize = 4;
pub const TASK_SEARCH_MAX: usize = 24;

pub struct Found {
    pub found: FoundArtefact,
    /// Kept from an earlier search because its Machine could not be searched this time.
    pub stale: bool,
    search_serial: u64,
}

#[derive(Default)]
pub struct Artefacts {
    pub query: TextEdit,
    pub run: TextEdit,
    pub kind: TextEdit,
    pub role: Option<String>,
    pub other_role: Option<TextEdit>,
    pub choosing_role: bool,
    /// A Project, by its name or as machine:project.
    pub project: TextEdit,
    pub unseen: bool,
    /// Whether some Machine keeps a Project's artefacts, so a search includes them.
    pub projects: bool,
    pub found: Vec<Found>,
    pub machines: Vec<MachineSearched>,
    pub next: Option<String>,
    pub searching: bool,
    pub failed: Option<String>,
    /// The filters the shown results answer.
    shown: Option<ArtefactSearchPayload>,
    task_runs: HashSet<String>,
    task_queue: VecDeque<(ArtefactSearchPayload, String)>,
    task_searches: usize,
    task_active: usize,
    task_notes: BTreeSet<String>,
    /// Installations whose host last said it keeps Project artefacts.
    capable: HashSet<String>,
    asks: u64,
    openings: u64,
    search_serial: u64,
    /// The previewed result, as its installation, owning Run or Project, id and revision.
    pub selected: Option<(String, String, String, i64)>,
    pub peek: Peek,
    looked: AtomicBool,
}

/// The start of the previewed result, read from its host.
#[derive(Default)]
pub enum Peek {
    #[default]
    None,
    Reading,
    Text(String),
    Failed(String),
}

impl Artefacts {
    pub fn opened(app: &mut App) {
        app.pages.artefacts.projects = app.keeps_project_artefacts();
        let state = &mut app.pages.artefacts;
        state.next = None;
        state.openings += 1;
        let opening = state.openings;
        app.search_artefacts();
        let Some(core) = app.core.clone() else { return };
        for shown in &app.machines {
            let installation = shown.machine.installation.clone();
            core.request(
                "capabilities",
                json!({ "installation": installation }),
                move |app: &mut App, read: Result<Capabilities, CallError>| {
                    let capable = &mut app.pages.artefacts.capable;
                    match read {
                        Ok(caps) if caps.project_artefacts == Some(true) => {
                            capable.insert(installation);
                        }
                        Ok(_) => {
                            capable.remove(&installation);
                        }
                        Err(_) => {}
                    }
                    let keeps = app.keeps_project_artefacts();
                    let state = &mut app.pages.artefacts;
                    if state.openings == opening && keeps != state.projects {
                        state.projects = keeps;
                        app.search_artefacts();
                    }
                },
            );
        }
    }

    fn keep_found(&mut self, found: FoundArtefact) {
        self.search_serial += 1;
        let prior = self.found.iter_mut().find(|row| same(&row.found, &found));
        let current = Found {
            found,
            stale: false,
            search_serial: self.search_serial,
        };
        match prior {
            Some(row) => *row = current,
            None => self.found.push(current),
        }
    }

    fn visible(&self, item: &Artefact) -> bool {
        self.shown.as_ref().is_none_or(|filters| {
            filters
                .role
                .as_ref()
                .and_then(Option::as_deref)
                .is_none_or(|role| role == item.role)
                && filters
                    .kind
                    .as_ref()
                    .and_then(Option::as_deref)
                    .is_none_or(|kind| kind == item.kind)
                && (filters.unseen != Some(Some(true)) || status_of(item) != "Seen")
        })
    }
}

fn given(edit: &TextEdit) -> Option<Option<String>> {
    let said = edit.text.trim();
    (!said.is_empty()).then(|| Some(said.to_string()))
}

fn same(a: &FoundArtefact, b: &FoundArtefact) -> bool {
    a.installation == b.installation
        && a.item.run == b.item.run
        && a.item.owner == b.item.owner
        && a.item.id == b.item.id
}

/// The Run that owns `item`, or its Project when no Run does.
fn held_by(item: &Artefact) -> &str {
    item.run
        .as_deref()
        .or(item.owner.as_deref())
        .unwrap_or_default()
}

/// The Project that owns `found`, when no Run does, as its id and name.
fn project_of(app: &App, found: &FoundArtefact) -> Option<(String, String)> {
    let owner = found
        .item
        .owner
        .as_deref()
        .filter(|_| found.item.run.is_none())?;
    let name = app
        .machines
        .iter()
        .filter(|shown| shown.machine.installation == found.installation)
        .flat_map(|shown| &shown.projects)
        .find(|project| project.id == owner)
        .map_or(owner, |project| project.name.as_str());
    Some((owner.to_string(), name.to_string()))
}

fn named(query: &str, task: &str) -> bool {
    !query.is_empty() && task.to_lowercase().contains(&query.to_lowercase())
}

fn runs_of(run: &str, runs: &[String]) -> Vec<String> {
    let mut all = vec![run.to_string()];
    all.extend(runs.iter().filter(|r| *r != run).cloned());
    all
}

fn matches_run(
    asked: &ArtefactSearchPayload,
    installation: &str,
    machine: &str,
    run: &str,
) -> bool {
    match asked.run.as_ref().and_then(Option::as_deref) {
        None => true,
        Some(wanted) => match wanted.split_once(':') {
            Some((qualifier, id)) => {
                id == run && (qualifier == installation || qualifier == machine)
            }
            None => wanted == run,
        },
    }
}

/// The Machine `found` came from, when this search could not reach it.
fn away<'a>(machines: &'a [MachineSearched], found: &FoundArtefact) -> Option<&'a MachineSearched> {
    machines.iter().find(|one| {
        one.state != MachineSearchedState::Searched
            && (one.installation.as_deref() == Some(found.installation.as_str())
                || one.machine == found.machine)
    })
}

impl App {
    fn keeps_project_artefacts(&self) -> bool {
        let capable = &self.pages.artefacts.capable;
        self.machines
            .iter()
            .any(|shown| capable.contains(&shown.machine.installation))
    }

    fn artefacts_asked(&self) -> ArtefactSearchPayload {
        let state = &self.pages.artefacts;
        ArtefactSearchPayload {
            query: given(&state.query),
            run: given(&state.run),
            project: given(&state.project)
                .filter(|_| state.projects)
                .map(|named| named.map(|named| self.project_named(&named))),
            projects: state.projects.then_some(Some(true)),
            kind: given(&state.kind),
            role: match &state.other_role {
                Some(typed) => given(typed),
                None => state.role.clone().map(Some),
            },
            unseen: state.unseen.then_some(Some(true)),
            cursor: None,
            limit: None,
        }
    }

    /// A Project named as the board names it, as its installation:id; anything else as said.
    fn project_named(&self, named: &str) -> String {
        self.machines
            .iter()
            .find_map(|shown| {
                let project = shown
                    .projects
                    .iter()
                    .find(|p| p.name.eq_ignore_ascii_case(named))?;
                Some(format!("{}:{}", shown.machine.installation, project.id))
            })
            .unwrap_or_else(|| named.to_string())
    }

    pub fn search_artefacts(&mut self) {
        let asked = self.artefacts_asked();
        self.ask_artefacts(asked, false);
    }

    pub fn more_artefacts(&mut self) {
        let state = &self.pages.artefacts;
        if state.searching {
            return;
        }
        let (Some(shown), Some(next)) = (&state.shown, &state.next) else {
            return;
        };
        let asked = ArtefactSearchPayload {
            cursor: Some(Some(next.clone())),
            ..shown.clone()
        };
        self.ask_artefacts(asked, true);
    }

    pub fn toggle_unseen_artefacts(&mut self) {
        self.pages.artefacts.unseen = !self.pages.artefacts.unseen;
        self.search_artefacts();
    }

    pub fn clear_artefact_filters(&mut self) {
        let state = &mut self.pages.artefacts;
        state.role = None;
        state.other_role = None;
        for edit in [
            &mut state.query,
            &mut state.run,
            &mut state.kind,
            &mut state.project,
        ] {
            *edit = TextEdit::default();
        }
        state.unseen = false;
        self.search_artefacts();
    }

    /// Previews the `index`th result; a text artefact's start is read, and marks that revision
    /// seen once it shows.
    pub fn select_found(&mut self, index: usize) {
        let Some(one) = self.pages.artefacts.found.get(index) else {
            return;
        };
        let found = one.found.clone();
        let stale = one.stale;
        let item = &found.item;
        let key = (
            found.installation.clone(),
            held_by(item).to_string(),
            item.id.clone(),
            item.revision,
        );
        let state = &mut self.pages.artefacts;
        state.selected = Some(key.clone());
        state.peek = Peek::None;
        state.looked.store(false, Ordering::Release);
        if stale || !textual(item) {
            return;
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        self.pages.artefacts.peek = Peek::Reading;
        core.request(
            "artefactRead",
            ArtefactReadPayload {
                installation: found.installation.clone(),
                run_id: item.run.clone().map(Some),
                project: project_owner(item),
                id: item.id.clone(),
                revision: item.revision,
                offset: 0,
            },
            move |app: &mut App, answer: Result<RunFile, _>| {
                let state = &mut app.pages.artefacts;
                if state.selected.as_ref() != Some(&key) {
                    return;
                }
                state.peek = match answer {
                    Ok(part) if part.encoding == Encoding::Base64 => {
                        match base64::engine::general_purpose::STANDARD.decode(part.content) {
                            Ok(bytes) => Peek::Text(opening(&bytes)),
                            Err(why) => Peek::Failed(why.to_string()),
                        }
                    }
                    Ok(_) => Peek::Failed("Its host sent it in an unknown encoding".into()),
                    Err(why) => Peek::Failed(why.to_string()),
                };
            },
        );
    }

    /// Marks every unseen artefact of `runs` on `installation` seen, as the shown filters
    /// find them, page by page; the query is left out when it matched the group's Task name.
    fn mark_all_seen(&self, installation: &str, machine: &str, runs: &[String]) {
        let state = &self.pages.artefacts;
        let Some(shown) = &state.shown else {
            return;
        };
        for run in runs
            .iter()
            .filter(|run| matches_run(shown, installation, machine, run))
        {
            let run = format!("{installation}:{run}");
            let query = if state.task_runs.contains(&run) {
                None
            } else {
                shown.query.clone()
            };
            self.seen_pages(
                ArtefactSearchPayload {
                    query,
                    run: Some(Some(run)),
                    unseen: Some(Some(true)),
                    cursor: None,
                    ..shown.clone()
                },
                machine.to_string(),
            );
        }
    }

    /// Marks every unseen artefact `project` keeps on `installation` seen, as the shown filters find them.
    fn mark_project_seen(&self, installation: &str, machine: &str, project: &str) {
        let Some(shown) = &self.pages.artefacts.shown else {
            return;
        };
        self.seen_pages(
            ArtefactSearchPayload {
                run: None,
                project: Some(Some(format!("{installation}:{project}"))),
                projects: Some(Some(true)),
                unseen: Some(Some(true)),
                cursor: None,
                ..shown.clone()
            },
            machine.to_string(),
        );
    }

    fn seen_pages(&self, asked: ArtefactSearchPayload, machine: String) {
        self.seen_page(asked, machine, HashSet::new(), 1);
    }

    fn seen_page(
        &self,
        asked: ArtefactSearchPayload,
        machine: String,
        mut visited: HashSet<String>,
        pages: usize,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        core.request(
            "artefactSearch",
            asked.clone(),
            move |app: &mut App, answer: Result<FlockArtefacts, _>| {
                let page = match answer {
                    Ok(page) => page,
                    Err(why) => {
                        app.pages.artefacts.failed =
                            Some(format!("Mark all seen is incomplete. {why}"));
                        return;
                    }
                };
                let coverage = run_note(&page, &asked, &machine);
                let next_cursor = page.next;
                for one in page.items {
                    let revision = one.item.revision;
                    app.send_seen(one, Some(revision));
                }
                let failed_before = app.pages.artefacts.failed.clone();
                let next = app.onward_page(&asked, next_cursor, &mut visited, pages);
                let stopped = app.pages.artefacts.failed != failed_before;
                if let Some(next) = next {
                    app.seen_page(next, machine.clone(), visited, pages + 1);
                }
                if let Some(why) = coverage
                    && !stopped
                {
                    app.pages.artefacts.failed =
                        Some(format!("Mark all seen is incomplete. {why}"));
                }
            },
        );
    }

    fn onward(
        &mut self,
        asked: &ArtefactSearchPayload,
        next: Option<String>,
    ) -> Option<ArtefactSearchPayload> {
        let next = next?;
        if asked.cursor.as_ref().and_then(Option::as_ref) == Some(&next) {
            self.pages.artefacts.failed = Some(STUCK.into());
            return None;
        }
        Some(ArtefactSearchPayload {
            cursor: Some(Some(next)),
            ..asked.clone()
        })
    }

    fn onward_page(
        &mut self,
        asked: &ArtefactSearchPayload,
        next: Option<String>,
        visited: &mut HashSet<String>,
        pages: usize,
    ) -> Option<ArtefactSearchPayload> {
        let next = next?;
        if asked.cursor.as_ref().and_then(Option::as_ref) == Some(&next) || visited.contains(&next)
        {
            self.pages.artefacts.failed = Some(STUCK.into());
            return None;
        }
        if pages >= MAX_PAGES {
            self.pages.artefacts.failed = Some(TOO_MANY_PAGES.into());
            return None;
        }
        visited.insert(next.clone());
        Some(ArtefactSearchPayload {
            cursor: Some(Some(next)),
            ..asked.clone()
        })
    }

    fn ask_by_task(&self, asked: ArtefactSearchPayload, machine: String, ask: u64) {
        self.ask_by_task_page(asked, machine, ask, HashSet::new(), 1);
    }

    fn ask_by_task_page(
        &self,
        asked: ArtefactSearchPayload,
        machine: String,
        ask: u64,
        mut visited: HashSet<String>,
        pages: usize,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        core.request(
            "artefactSearch",
            asked.clone(),
            move |app: &mut App, answer: Result<FlockArtefacts, _>| {
                if app.pages.artefacts.asks != ask {
                    return;
                }
                let page = match answer {
                    Ok(page) => page,
                    Err(why) => {
                        app.pages
                            .artefacts
                            .task_notes
                            .insert(format!("Search on {machine} failed. {why}"));
                        app.finish_task_search(ask);
                        return;
                    }
                };
                let note = run_note(&page, &asked, &machine);
                let next_cursor = page.next;
                {
                    let state = &mut app.pages.artefacts;
                    if let Some(why) = note {
                        state.task_notes.insert(why);
                    }
                    for one in page.items {
                        state.keep_found(one);
                    }
                }
                app.reselect();
                match app.onward_page(&asked, next_cursor, &mut visited, pages) {
                    Some(next) => app.ask_by_task_page(next, machine, ask, visited, pages + 1),
                    None => app.finish_task_search(ask),
                }
            },
        );
    }

    fn finish_task_search(&mut self, ask: u64) {
        {
            let state = &mut self.pages.artefacts;
            if state.asks != ask {
                return;
            }
            state.task_searches = state.task_searches.saturating_sub(1);
            state.task_active = state.task_active.saturating_sub(1);
        }
        self.start_queued_tasks(ask);
    }

    fn start_queued_tasks(&mut self, ask: u64) {
        loop {
            if self.pages.artefacts.asks != ask {
                return;
            }
            if self.core.is_none() {
                let state = &mut self.pages.artefacts;
                state.task_searches = 0;
                state.task_active = 0;
                state.task_queue.clear();
                return;
            }
            if self.pages.artefacts.task_active >= TASK_SEARCH_AT_ONCE {
                return;
            }
            let Some((asked, machine)) = self.pages.artefacts.task_queue.pop_front() else {
                return;
            };
            self.pages.artefacts.task_active += 1;
            self.ask_by_task(asked, machine, ask);
        }
    }

    fn search_task_names(&mut self, filters: &ArtefactSearchPayload, ask: u64) {
        let state = &mut self.pages.artefacts;
        state.task_runs.clear();
        state.task_notes.clear();
        state.task_queue.clear();
        state.task_active = 0;
        let Some(query) = filters.query.as_ref().and_then(Option::as_deref) else {
            return;
        };
        let mut queued = 0;
        'placed: for placed in model::placed(&self.machines)
            .into_iter()
            .filter(|p| named(query, &p.task.name))
        {
            let machine = self
                .machines
                .iter()
                .find(|shown| shown.machine.installation == placed.installation)
                .map_or("", |shown| shown.machine.name.as_str());
            for run in runs_of(&placed.task.run, &placed.task.runs)
                .into_iter()
                .filter(|run| matches_run(filters, placed.installation, machine, run))
            {
                if queued >= TASK_SEARCH_MAX {
                    break 'placed;
                }
                let run = format!("{}:{run}", placed.installation);
                if !self.pages.artefacts.task_runs.insert(run.clone()) {
                    continue;
                }
                queued += 1;
                self.pages.artefacts.task_searches += 1;
                self.pages.artefacts.task_queue.push_back((
                    ArtefactSearchPayload {
                        query: None,
                        run: Some(Some(run)),
                        ..filters.clone()
                    },
                    machine.to_string(),
                ));
            }
        }
        self.start_queued_tasks(ask);
    }

    fn ask_artefacts(&mut self, asked: ArtefactSearchPayload, more: bool) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let state = &mut self.pages.artefacts;
        if !more {
            state.asks += 1;
            state.task_searches = 0;
            state.task_active = 0;
            state.task_queue.clear();
        }
        state.searching = true;
        state.failed = None;
        let ask = state.asks;
        let filters = ArtefactSearchPayload {
            cursor: None,
            ..asked.clone()
        };
        core.request(
            "artefactSearch",
            asked.clone(),
            move |app: &mut App, answer: Result<FlockArtefacts, _>| {
                let state = &mut app.pages.artefacts;
                if state.asks != ask {
                    return;
                }
                state.searching = false;
                let page = match answer {
                    Ok(page) => page,
                    Err(why) => {
                        state.failed = Some(why.to_string());
                        return;
                    }
                };
                let next = app
                    .onward(&asked, page.next)
                    .and_then(|next| next.cursor.flatten());
                let state = &mut app.pages.artefacts;
                let prior = if more {
                    Vec::new()
                } else {
                    std::mem::take(&mut state.found)
                };
                for one in page.items {
                    state.keep_found(one);
                }
                if !more && state.shown.as_ref() == Some(&filters) {
                    for kept in prior {
                        if away(&page.machines, &kept.found).is_some()
                            && !state.found.iter().any(|one| same(&one.found, &kept.found))
                        {
                            state.found.push(Found {
                                stale: true,
                                ..kept
                            });
                        }
                    }
                }
                state.machines = page.machines;
                state.next = next;
                state.shown = Some(filters.clone());
                if !more {
                    app.search_task_names(&filters, ask);
                }
                app.reselect();
            },
        );
    }

    fn reselect(&mut self) {
        let state = &self.pages.artefacts;
        let moved = state
            .selected
            .as_ref()
            .and_then(|(installation, run, id, revision)| {
                state.found.iter().position(|one| {
                    one.found.installation == *installation
                        && held_by(&one.found.item) == run
                        && one.found.item.id == *id
                        && one.found.item.revision != *revision
                })
            });
        if let Some(index) = moved {
            self.select_found(index);
        }
    }

    /// Opens the `index`th result where it is owned: its Project's About or its Run's record.
    pub fn open_found_at(&mut self, index: usize, tx: &mut Tx) {
        let Some(one) = self.pages.artefacts.found.get(index) else {
            return;
        };
        let Some((project, _)) = project_of(self, &one.found) else {
            return self.open_found(index);
        };
        let (scope, id) = (
            Scope {
                installation: one.found.installation.clone(),
                id: project,
            },
            one.found.item.id.clone(),
        );
        self.open_scope(Some(scope), tx);
        self.open_page(Page::About);
        self.pages.about.wanted = Some(id);
    }

    /// Opens the `index`th result on its owning Run's record, at its artefact; Back returns here.
    pub fn open_found(&mut self, index: usize) {
        let Some(one) = self.pages.artefacts.found.get(index) else {
            return;
        };
        let found = one.found.clone();
        self.board.opened = None;
        self.open_record(
            found.installation,
            found.item.run.unwrap_or_default(),
            found.machine,
            Some("artefacts"),
        );
        if let Some(record) = &mut self.record.open {
            record.artefacts.selected = Some((found.item.id, found.item.revision));
        }
        self.nav.page = Page::Board;
        self.nav.returns_to = Some(Page::Artefacts);
    }

    /// Marks the `index`th result seen or unseen on its host; a saved result takes no mark.
    pub fn mark_found(&mut self, index: usize, seen: bool) {
        let Some(one) = self
            .pages
            .artefacts
            .found
            .get(index)
            .filter(|one| !one.stale)
        else {
            return;
        };
        let found = one.found.clone();
        let revision = seen.then_some(found.item.revision);
        self.send_seen(found, revision);
    }

    /// Records `revision` of `found` seen on its host, or clears its receipt with none.
    fn send_seen(&self, found: FoundArtefact, revision: Option<i64>) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let sent_after = self.pages.artefacts.search_serial;
        core.request(
            "artefactSeen",
            ArtefactSeenPayload {
                installation: found.installation.clone(),
                run_id: found.item.run.clone().map(Some),
                project: project_owner(&found.item),
                id: found.item.id.clone(),
                revision,
                request: request_id(),
            },
            move |app: &mut App, answer: Result<Artefact, _>| {
                let state = &mut app.pages.artefacts;
                match answer {
                    Ok(item) => {
                        if let Some(row) = state.found.iter_mut().find(|one| {
                            same(&one.found, &found)
                                && one.search_serial <= sent_after
                                && one.found.item.revision <= item.revision
                        }) {
                            row.found.item = item;
                        }
                        app.reselect();
                    }
                    Err(why) => state.failed = Some(why.to_string()),
                }
            },
        );
    }
}

fn query_of(app: &mut App) -> &mut TextEdit {
    &mut app.pages.artefacts.query
}
fn run_of(app: &mut App) -> &mut TextEdit {
    &mut app.pages.artefacts.run
}
fn kind_of(app: &mut App) -> &mut TextEdit {
    &mut app.pages.artefacts.kind
}
fn project_field(app: &mut App) -> &mut TextEdit {
    &mut app.pages.artefacts.project
}
fn other_role_of(app: &mut App) -> &mut TextEdit {
    app.pages
        .artefacts
        .other_role
        .get_or_insert_with(TextEdit::default)
}

fn field(
    k: &Kit,
    edit: &TextEdit,
    (label, named): (&str, &str),
    placeholder: &str,
    lens: fn(&mut App) -> &mut TextEdit,
    key: &str,
) -> El {
    let input = TextInput::new(edit)
        .width(None)
        .placeholder(placeholder)
        .label(named)
        .on_edit(lens)
        .on_submit(|app: &mut App, _: &mut Tx| app.search_artefacts())
        .build(k)
        .key(key.to_string())
        .w_full();
    labelled(k, label, input).grow(1.0).min_w(120.0)
}

fn labelled(k: &Kit, label: &str, control: El) -> El {
    col()
        .gap(6.0)
        .child(
            text(label.to_string())
                .font(k.ty.text_small_medium)
                .color(k.c.text_base)
                .a11y_hidden(),
        )
        .child(control)
}

fn project_owner(item: &Artefact) -> Option<Option<String>> {
    item.owner.clone().filter(|_| item.run.is_none()).map(Some)
}

fn status_of(item: &Artefact) -> &'static str {
    match &item.seen {
        Some(seen) if seen.revision == item.revision => "Seen",
        Some(_) => "Updated",
        None => "Unseen",
    }
}

fn textual(item: &Artefact) -> bool {
    !item.digest.is_empty()
        && (item.media_type.starts_with("text/")
            || item.title.to_ascii_lowercase().ends_with(".md")
            || matches!(
                item.media_type.as_str(),
                "application/json" | "application/xml" | "application/javascript"
            ))
}

fn opening(bytes: &[u8]) -> String {
    let start = String::from_utf8_lossy(&bytes[..bytes.len().min(PEEK_BYTES)]).into_owned();
    start
        .lines()
        .take(PEEK_LINES)
        .collect::<Vec<_>>()
        .join("\n")
}

struct Group<'a> {
    key: String,
    task: Option<model::Placed<'a>>,
    run: String,
    /// The owning Project's name, when a Project and not a Run owns the group.
    project: Option<String>,
    machine: String,
    indices: Vec<usize>,
}

fn groups<'a>(app: &'a App) -> Vec<Group<'a>> {
    let placed = model::placed(&app.machines);
    let state = &app.pages.artefacts;
    let mut groups: Vec<Group<'a>> = Vec::new();
    for (index, one) in state.found.iter().enumerate() {
        if !state.visible(&one.found.item) {
            continue;
        }
        let run = held_by(&one.found.item).to_string();
        let project = project_of(app, &one.found).map(|(_, name)| name);
        let task = placed.iter().filter(|_| project.is_none()).find(|p| {
            p.installation == one.found.installation
                && (p.task.run == run || p.task.runs.contains(&run))
        });
        let key = match (task, &project) {
            (Some(task), _) => format!("artefacts-task-{}", task.key),
            (None, Some(_)) => format!("artefacts-project-{}-{run}", one.found.installation),
            (None, None) => format!("artefacts-run-{}-{run}", one.found.installation),
        };
        match groups.iter_mut().find(|g| g.key == key) {
            Some(group) => group.indices.push(index),
            None => groups.push(Group {
                key,
                task: task.map(|p| model::Placed {
                    key: p.key.clone(),
                    installation: p.installation,
                    machine: p.machine.clone(),
                    task: p.task,
                    place: p.place.clone(),
                    as_of: p.as_of,
                }),
                run,
                project,
                machine: one.found.machine.clone(),
                indices: vec![index],
            }),
        }
    }
    groups
}

fn named_group(group: &Group) -> String {
    match &group.project {
        Some(name) => format!("Project {name}"),
        None => format!("Run {}", group.run),
    }
}

fn task_of(app: &App, installation: &str, run: &str) -> Option<String> {
    model::placed(&app.machines)
        .into_iter()
        .find(|p| {
            p.installation == installation
                && (p.task.run == run || p.task.runs.iter().any(|one| one == run))
        })
        .map(|p| p.task.name.clone())
}

fn dot(k: &Kit, seen: bool) -> El {
    let dot = el().size(7.0, 7.0).radius(3.5);
    if seen {
        dot.border(1.5, k.c.icon_faint)
    } else {
        dot.fill(k.c.info.icon)
    }
}

fn result(app: &App, k: &Kit, index: usize, one: &Found) -> El {
    let state = &app.pages.artefacts;
    let item = &one.found.item;
    let seen = status_of(item) == "Seen";
    let chosen = state
        .selected
        .as_ref()
        .is_some_and(|(installation, run, id, _)| {
            *installation == one.found.installation && run == held_by(item) && *id == item.id
        });
    let mut line = row()
        .w_full()
        .flex_wrap()
        .gap(10.0)
        .center_y()
        .child(dot(k, seen).a11y_hidden())
        .child(
            text(item.title.clone())
                .font(if seen {
                    k.ty.text_small
                } else {
                    k.ty.text_small_medium
                })
                .color(k.c.text_strong)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(120.0),
        )
        .child(
            row()
                .flex_wrap()
                .shrink()
                .min_w(0.0)
                .gap(10.0)
                .child(muted(k, item.role.clone()).w(90.0))
                .child(muted(k, human_bytes(item.size as f64)).w(70.0))
                .child(muted(k, ago(&item.observed_at, app.board.now())).w(110.0)),
        );
    if one.stale {
        let why = match away(&state.machines, &one.found).map(|m| &m.state) {
            Some(MachineSearchedState::Unsupported) => "cannot search Artefacts on its build",
            _ => "is unreachable",
        };
        line = col().w_full().gap(2.0).child(line).child(
            text(format!(
                "Saved from an earlier search; {} {why}",
                one.found.machine
            ))
            .font(k.ty.text_small)
            .color(k.c.warning.fg)
            .wrap()
            .w_full(),
        );
    }
    let mut pressed = row()
        .key("pick")
        .role("button")
        .label(format!("{}, {}", item.title, status_of(item)))
        .checked(chosen)
        .focusable(true)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .pl(12.0)
        .py(7.0)
        .on_press(move |app: &mut App| app.select_found(index))
        .child(line);
    if chosen {
        pressed = pressed.fill(k.c.pressed);
    }
    row()
        .key(format!(
            "found-{}-{}-{}",
            one.found.installation,
            held_by(item),
            item.id
        ))
        .w_full()
        .gap(4.0)
        .pr(8.0)
        .center_y()
        .hover(k.c.hover)
        .child(pressed)
        .child(
            Button::new("Open")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press_tx(move |app: &mut App, tx: &mut Tx| app.open_found_at(index, tx))
                .build(k)
                .key("open")
                .label(format!("Open {}", item.title)),
        )
}

fn group(app: &App, k: &Kit, group: &Group) -> El {
    let found = &app.pages.artefacts.found;
    let count = group.indices.len();
    let unseen = group
        .indices
        .iter()
        .any(|&i| status_of(&found[i].found.item) != "Seen" && !found[i].stale);
    let sub = format!(
        "Run {} · {} · {count} artefact{}",
        group.run,
        group.machine,
        if count == 1 { "" } else { "s" }
    );
    let title = match &group.task {
        Some(task) => {
            let key = task.key.clone();
            let scope = task
                .task
                .project_id
                .clone()
                .flatten()
                .map(|at| model::Scope {
                    installation: at.installation.clone(),
                    id: at.id.clone(),
                });
            let name = task.task.name.clone();
            let shown = name.clone();
            Button::new(name)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .label_with(move |font, ink| {
                    text(shown.clone())
                        .font(font)
                        .color(ink)
                        .truncate()
                        .min_w(0.0)
                })
                .on_press_tx(move |app: &mut App, tx: &mut Tx| {
                    app.open_scope(scope.clone(), tx);
                    app.click_card(&key, false);
                })
                .build(k)
                .key("artefacts-open-task")
                .shrink()
                .min_w(0.0)
        }
        None => text(named_group(group))
            .font(k.ty.text_small_medium)
            .color(k.c.text_strong),
    };
    let installation = found[group.indices[0]].found.installation.clone();
    let machine = group.machine.clone();
    let runs = match &group.task {
        Some(task) => runs_of(&task.task.run, &task.task.runs),
        None => vec![group.run.clone()],
    };
    let project = group.project.as_ref().map(|_| group.run.clone());
    let header = row()
        .w_full()
        .gap(8.0)
        .px(12.0)
        .py(6.0)
        .center_y()
        .fill(k.c.layer_02)
        .child(title)
        .child(
            text(if group.task.is_some() {
                sub
            } else {
                sub.split_once(" · ")
                    .map_or(sub.clone(), |(_, rest)| rest.to_string())
            })
            .font(k.ty.text_small)
            .color(k.c.text_faint)
            .wrap()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
        )
        .child(
            Button::new("Mark all seen")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .disabled(!unseen && app.pages.artefacts.next.is_none())
                .on_press(move |app: &mut App| match &project {
                    Some(project) => app.mark_project_seen(&installation, &machine, project),
                    None => app.mark_all_seen(&installation, &machine, &runs),
                })
                .build(k)
                .key("artefacts-seen-all"),
        );
    col()
        .key(group.key.clone())
        .role("group")
        .label(match &group.task {
            Some(task) => task.task.name.clone(),
            None => named_group(group),
        })
        .w_full()
        .child(header)
        .children(
            group
                .indices
                .iter()
                .map(|&index| result(app, k, index, &found[index])),
        )
}

fn fact(k: &Kit, label: &str, value: El) -> El {
    row()
        .w_full()
        .gap(12.0)
        .child(
            text(label.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_faint)
                .w(72.0),
        )
        .child(value.grow(1.0).shrink().min_w(0.0))
}

fn preview(app: &App, k: &Kit) -> El {
    let state = &app.pages.artefacts;
    let chosen = state
        .selected
        .as_ref()
        .and_then(|(installation, run, id, revision)| {
            state.found.iter().position(|one| {
                one.found.installation == *installation
                    && held_by(&one.found.item) == run
                    && one.found.item.id == *id
                    && one.found.item.revision == *revision
            })
        });
    let aside = col()
        .key("artefacts-preview")
        .role("region")
        .label("Preview")
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(k.radius.md)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_muted);
    let Some(index) = chosen else {
        return aside
            .child(
                text("Pick an artefact to preview it")
                    .font(k.ty.text_small_medium)
                    .color(k.c.text_strong),
            )
            .child(muted(
                k,
                "A text artefact is marked seen once its start shows here. Open shows any artefact in full.",
            ));
    };
    let one = &state.found[index];
    let item = &one.found.item;
    let seen = status_of(item) == "Seen";
    let project = project_of(app, &one.found);
    let task = item
        .run
        .as_deref()
        .and_then(|run| task_of(app, &one.found.installation, run))
        .unwrap_or_else(|| "On no Task".to_string());
    let where_ = item.url.clone().unwrap_or_else(|| item.source.clone());
    let peek = match &state.peek {
        Peek::None => None,
        Peek::Reading => Some(muted(k, "Reading its start…")),
        Peek::Text(said) => Some(
            el().w_full()
                .padding(10.0)
                .radius(k.radius.sm)
                .fill(k.c.layer_02)
                .child(code(k, said.clone()).key("artefacts-peek").w_full()),
        ),
        Peek::Failed(why) => Some(muted(k, format!("Its start could not be read: {why}"))),
    };
    aside
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    text(item.title.clone())
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_strong)
                        .truncate()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    Button::new("Close")
                        .variant(ButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .on_press(|app: &mut App| {
                            let state = &mut app.pages.artefacts;
                            state.selected = None;
                            state.peek = Peek::None;
                        })
                        .build(k)
                        .key("artefacts-preview-close")
                        .label("Close the preview"),
                ),
        )
        .child(fact(k, "Task", muted(k, task)))
        .child(match project {
            Some((_, name)) => fact(k, "Project", muted(k, name)),
            None => fact(k, "Run", muted(k, held_by(item).to_string())),
        })
        .child(fact(
            k,
            "Role",
            muted(
                k,
                format!("{} · {} · {}", item.role, item.kind, status_of(item)),
            ),
        ))
        .child(fact(
            k,
            "Observed",
            muted(
                k,
                format!(
                    "{} · {}",
                    ago(&item.observed_at, app.board.now()),
                    item.observed_at
                ),
            ),
        ))
        .child(fact(
            k,
            "Where",
            col()
                .gap(2.0)
                .child(muted(k, one.found.machine.clone()))
                .child(code(k, where_).font(k.ty.text_small)),
        ))
        .children(peek)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .child(
                    Button::new("Open")
                        .control_size(ControlSize::Small)
                        .on_press_tx(move |app: &mut App, tx: &mut Tx| app.open_found_at(index, tx))
                        .build(k)
                        .key("found-open"),
                )
                .child(
                    Button::new(if seen { "Mark unseen" } else { "Mark seen" })
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(one.stale)
                        .on_press(move |app: &mut App| app.mark_found(index, !seen))
                        .build(k)
                        .key("found-seen"),
                ),
        )
}

fn machine_note(one: &MachineSearched) -> Option<String> {
    match one.state {
        MachineSearchedState::Searched if one.indexed < one.runs => Some(format!(
            "{} has indexed {} of its {} retained Runs so far",
            one.machine, one.indexed, one.runs
        )),
        MachineSearchedState::Searched => None,
        _ => Some(format!(
            "{} was not searched: {}",
            one.machine,
            one.reason.as_deref().unwrap_or("its host did not answer")
        )),
    }
}

fn run_note(page: &FlockArtefacts, asked: &ArtefactSearchPayload, machine: &str) -> Option<String> {
    let (installation, _) = asked.run.as_ref()?.as_deref()?.split_once(':')?;
    let covered = page.machines.iter().find(|one| {
        one.installation.as_deref() == Some(installation)
            || (one.installation.is_none() && one.machine == machine)
    });
    match covered {
        Some(one) => machine_note(one),
        None => Some(format!(
            "{machine} was not searched. Its host did not answer for this Run."
        )),
    }
}

fn role_select(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.artefacts;
    let mut roles: Vec<String> = [ANY_ROLE, OTHER_ROLE]
        .into_iter()
        .chain(ROLES)
        .map(str::to_string)
        .collect();
    for one in &state.found {
        if !roles.contains(&one.found.item.role) {
            roles.push(one.found.item.role.clone());
        }
    }
    if let Some(role) = &state.role
        && !roles.contains(role)
    {
        roles.push(role.clone());
    }
    let current = match (&state.other_role, &state.role) {
        (Some(_), _) => OTHER_ROLE,
        (None, Some(role)) => role.as_str(),
        (None, None) => ANY_ROLE,
    };
    let select = Select::new("artefacts-role", &roles)
        .label("Role")
        .current(Some(current))
        .appearance(SelectAppearance::Field)
        .width(150.0)
        .open(state.choosing_role)
        .on_toggle(|app: &mut App| {
            app.pages.artefacts.choosing_role = !app.pages.artefacts.choosing_role;
        })
        .on_close(|app: &mut App| app.pages.artefacts.choosing_role = false)
        .on_choose(|app: &mut App, role: &str, _: &mut Tx| {
            let state = &mut app.pages.artefacts;
            state.choosing_role = false;
            if role == OTHER_ROLE {
                state.role = None;
                state.other_role = Some(TextEdit::default());
                return;
            }
            state.other_role = None;
            state.role = (role != ANY_ROLE).then(|| role.to_string());
            app.search_artefacts();
        })
        .build(k, layer);
    let typed = state.other_role.as_ref().map(|typed| {
        TextInput::new(typed)
            .width(None)
            .placeholder("Role name")
            .label("Other role")
            .on_edit(other_role_of)
            .on_submit(|app: &mut App, _: &mut Tx| app.search_artefacts())
            .build(k)
            .key("artefacts-role-other")
            .w(140.0)
    });
    // Its field is keyed `artefacts-role-trigger`, which its list is anchored to.
    labelled(
        k,
        "Role",
        row()
            .gap(6.0)
            .child(el().key("artefacts-role").child(select))
            .children(typed),
    )
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.artefacts;
    let unseen = state
        .found
        .iter()
        .filter(|one| {
            !one.stale && state.visible(&one.found.item) && status_of(&one.found.item) != "Seen"
        })
        .count();
    let filters = row()
        .w_full()
        .flex_wrap()
        .gap(8.0)
        .items_end()
        .child(
            field(
                k,
                &state.query,
                ("Search", "Search names, descriptions, URLs and paths"),
                "Name, description, URL or path",
                query_of,
                "artefacts-query",
            )
            .grow(2.0)
            .min_w(200.0),
        )
        .child(field(
            k,
            &state.run,
            ("Run", "Run, as its id or machine:run"),
            "Id or machine:run",
            run_of,
            "artefacts-run",
        ))
        .child(field(
            k,
            &state.kind,
            ("Kind", "Kind"),
            "Any kind",
            kind_of,
            "artefacts-kind",
        ))
        .child(role_select(app, k, layer))
        .children(state.projects.then(|| {
            field(
                k,
                &state.project,
                ("Project", "Project, by its name or as machine:project"),
                "Name or machine:project",
                project_field,
                "artefacts-project",
            )
        }))
        .child(labelled(
            k,
            "Show",
            SegmentedControl::new(
                &["All".to_string(), format!("Unseen {unseen}")],
                Some(usize::from(state.unseen)),
            )
            .label("Show")
            .fit()
            .on_pick(|app: &mut App, picked: usize, _: &mut Tx| {
                if app.pages.artefacts.unseen != (picked == 1) {
                    app.toggle_unseen_artefacts();
                }
            })
            .build(k)
            .key("artefacts-unseen"),
        ))
        .child(
            Button::new("Search")
                .on_press(App::search_artefacts)
                .build(k)
                .key("artefacts-search"),
        );
    let mut children = vec![
        col()
            .w_full()
            .gap(4.0)
            .child(
                text("Artefacts")
                    .role("heading")
                    .font(k.ty.body_medium)
                    .color(k.c.text_strong),
            )
            .child(muted(
                k,
                format!(
                    "Files and reports your Runs produced or were given: evidence logs, handoffs, plans and reports. {unseen} shown you have not seen."
                ),
            )),
        filters,
    ];
    let searching = state.searching || state.task_searches != 0;
    if searching {
        children.push(muted(k, "Searching each Machine…").role("status"));
    }
    if let Some(why) = &state.failed {
        children.push(muted(k, why.clone()).role("alert"));
    }
    let notes: Vec<El> = state
        .machines
        .iter()
        .filter_map(machine_note)
        .chain(state.task_notes.iter().cloned())
        .map(|note| muted(k, note).role("status"))
        .collect();
    let covered = notes.is_empty();
    if !covered {
        children.push(
            col()
                .w_full()
                .gap(4.0)
                .child(heading(k, "Coverage"))
                .children(notes),
        );
    }
    let shown = groups(app);
    if state.shown.is_some()
        && shown.is_empty()
        && !searching
        && state.next.is_none()
        && covered
        && state.failed.is_none()
    {
        children.push(
            col()
                .key("artefacts-empty")
                .w_full()
                .padding(24.0)
                .gap(8.0)
                .items_start()
                .radius(k.radius.md)
                .border(1.0, k.c.border_muted)
                .child(
                    text("Nothing matches")
                        .font(k.ty.text_small_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    text("No artefact matches these filters.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(
                    Button::new("Clear the filters")
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(App::clear_artefact_filters)
                        .build(k)
                        .key("artefacts-clear"),
                ),
        );
    }
    let list = col()
        .key("artefacts-list")
        .w_full()
        .radius(k.radius.md)
        .border(1.0, k.c.border_muted)
        .children(shown.iter().map(|one| group(app, k, one)));
    if !shown.is_empty() || state.selected.is_some() {
        let preview = preview(app, k);
        let (body, list, preview) = if app.nav.page_width.is_some_and(|w| w < 836.0) {
            (col(), list, preview)
        } else {
            (row(), list.grow(1.0).min_w(0.0), preview.w(340.0))
        };
        children.push(
            body.key("artefacts-body")
                .w_full()
                .items_start()
                .gap(16.0)
                .child(list)
                .child(preview),
        );
    }
    if state.next.is_some() {
        children.push(
            Button::new("Load more")
                .disabled(state.searching)
                .on_press(App::more_artefacts)
                .build(k)
                .key("artefacts-more"),
        );
    }
    page("artefacts-page", "Artefacts", children)
}

pub fn frame_drawn(runtime: &rune::Runtime<App>) {
    let app = &runtime.state;
    let state = &app.pages.artefacts;
    if app.nav.page != Page::Artefacts
        || !matches!(state.peek, Peek::Text(_))
        || state.looked.load(Ordering::Acquire)
    {
        return;
    }
    let Some(([x, y, w, h], opacity)) = runtime.presented("artefacts-peek") else {
        return;
    };
    let Some(([left, top, width, height], _)) = runtime.presented("artefacts-page") else {
        return;
    };
    if opacity <= 0.0
        || x.max(left).max(0.0) >= (x + w).min(left + width).min(runtime.viewport.0)
        || y.max(top).max(0.0) >= (y + h).min(top + height).min(runtime.viewport.1)
    {
        return;
    }
    let Some(one) = state
        .selected
        .as_ref()
        .and_then(|(installation, run, id, revision)| {
            state.found.iter().find(|one| {
                one.found.installation == *installation
                    && held_by(&one.found.item) == run
                    && one.found.item.id == *id
                    && one.found.item.revision == *revision
            })
        })
    else {
        return;
    };
    let item = &one.found.item;
    // An export's start is not an inspection of the hosted page it stands beside.
    if one.stale || item.url.is_some() || item.provider.is_some() || status_of(item) == "Seen" {
        return;
    }
    if !state.looked.swap(true, Ordering::AcqRel) {
        app.send_seen(one.found.clone(), Some(item.revision));
    }
}
