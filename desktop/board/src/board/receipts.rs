//! A Project Collie created by itself, said once on this Desktop with an Undo.

use super::{Again, Tried, new_request};
use crate::App;
use crate::calls::CallError;
use collie_desktop_protocol::generated::{Project, SettingsSuccess};
use serde_json::{Value, json};

fn shown_key(project: &Project) -> String {
    format!("{}/{}", project.installation, project.id)
}

impl App {
    /// Says each Project Collie created that this Desktop's settings do not record as said,
    /// once they are read.
    pub(super) fn say_receipts(&mut self) {
        let created: Vec<Project> = self
            .machines
            .iter()
            .flat_map(|shown| &shown.projects)
            .filter(|p| !p.archived && p.origin.as_ref().is_some_and(|o| o.auto))
            .cloned()
            .collect();
        if created.is_empty() {
            return;
        }
        let Some(shown) = &self.board.receipts_shown else {
            self.read_receipts_shown();
            return;
        };
        let fresh: Vec<String> = created
            .iter()
            .map(shown_key)
            .filter(|key| !shown.contains(key) && !self.board.receipts_waiting.contains(key))
            .collect();
        self.board.receipts_waiting.extend(fresh);
        self.draw_receipts();
    }

    /// Draws waiting receipts while fewer than three are up; one counts as said once drawn.
    pub(crate) fn draw_receipts(&mut self) {
        let mut drawn = self.board.notices.iter().filter(|n| n.receipt).count();
        let mut said = false;
        while drawn < 3 {
            let Some(key) = self.board.receipts_waiting.pop_front() else {
                break;
            };
            let Some(project) = self
                .machines
                .iter()
                .flat_map(|shown| &shown.projects)
                .find(|p| !p.archived && shown_key(p) == key)
                .cloned()
            else {
                continue;
            };
            let undo = self.undo_of(&project);
            let (title, detail) = receipt_of(&project);
            self.push_notice(title, Some(detail), true, None, undo, true);
            self.board
                .receipts_shown
                .get_or_insert_default()
                .insert(key);
            drawn += 1;
            said = true;
        }
        if !said {
            return;
        }
        let shown = self.board.receipts_shown.get_or_insert_default();
        let mut kept: Vec<&String> = shown.iter().collect();
        kept.sort();
        if let Some(core) = &self.core {
            core.request(
                "setSettings",
                json!({ "projectsShown": kept }),
                |_: &mut App, _: Result<Value, CallError>| {},
            );
        }
    }

    fn read_receipts_shown(&mut self) {
        if self.board.receipts_read.is_some() {
            return;
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        self.board.receipts_read = Some(core.stream(
            "settings",
            (),
            |app: &mut App, read: Result<SettingsSuccess, CallError>| {
                let Ok(settings) = read else {
                    return;
                };
                app.board
                    .receipts_shown
                    .get_or_insert_default()
                    .extend(settings.projects_shown.unwrap_or_default());
                app.say_receipts();
            },
        ));
    }

    /// Files back to Unsorted each Task Collie moved in that is still there, then archives it.
    fn undo_of(&self, project: &Project) -> Vec<Again> {
        let moved = project.origin.as_ref().map_or(&[][..], |o| &o.moved[..]);
        let filings: Vec<Value> = self
            .machines
            .iter()
            .filter(|shown| shown.machine.installation == project.installation)
            .flat_map(|shown| &shown.cards)
            .filter(|card| moved.contains(&card.id))
            .filter(|card| {
                card.project_id
                    .as_ref()
                    .and_then(|p| p.as_ref())
                    .is_some_and(|p| p.installation == project.installation && p.id == project.id)
            })
            .map(|card| {
                let mut filing = json!({ "task": card.id });
                if let Some(expected) = card.membership_seq {
                    filing["expected"] = json!(expected);
                }
                filing
            })
            .collect();
        let again = |action: Value| Again {
            installation: project.installation.clone(),
            action,
            request: new_request(),
            unsent: None,
            tried: Tried::Plain,
            plan: None,
            undo: None,
        };
        let mut undo = Vec::new();
        if !filings.is_empty() {
            undo.push(again(json!({ "_tag": "TaskFile", "filings": filings })));
        }
        undo.push(again(
            json!({ "_tag": "ProjectArchive", "project": project.id }),
        ));
        undo
    }
}

fn receipt_of(project: &Project) -> (String, String) {
    let moved = project.origin.as_ref().map_or(0, |o| o.moved.len());
    let from = if project.repository.is_some() {
        "its repo"
    } else {
        "its Linear project"
    };
    let tasks = if moved == 1 { "Task" } else { "Tasks" };
    (
        format!("Project “{}” created", project.name),
        format!(
            "Suggested from {from}, and your setting says to create these. {moved} {tasks} moved in."
        ),
    )
}
