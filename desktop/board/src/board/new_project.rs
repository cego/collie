//! New Project: the top suggestion of this computer as one sentence and Create Project, with
//! Name, Repository, Linear project and Description behind "Change, or make a different Project…".

use super::Dialog;
use super::model;
use crate::App;
use crate::calls::{CallError, Failure};
use crate::pages::common::{Tone, muted, prefilled_as, toned};
use collie_desktop_protocol::generated::{
    DescriptionSourceKind, DescriptionSources, ProjectRepositoriesSuccessItem, Suggestion,
};
use rune::{El, TextEdit, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Dialog as Modal, Field, Kit, Select, TextArea, TextInput};
use serde_json::{Value, json};

const CHOOSE_LATER: &str = "Choose later";

#[derive(Debug, Clone, Default)]
pub struct NewProject {
    installation: String,
    suggestion: Option<Suggestion>,
    changing: bool,
    name: TextEdit,
    /// The name Desktop put in, followed while the human has not typed their own.
    named: String,
    repositories: Option<Result<Vec<ProjectRepositoriesSuccessItem>, String>>,
    repository: Option<String>,
    choosing: bool,
    linear: TextEdit,
    description: TextEdit,
    /// The README text and its source last put in Description.
    readme: Option<(String, String)>,
    reading: u64,
    refused: Option<String>,
    busy: bool,
    /// Sent again by each Create until the host answers, so its `once` keeps one Project.
    request: Option<String>,
}

/// A repository's name as a suggestion names it: its last path segment, first letter upper-cased.
fn name_of(repository: &str) -> String {
    let last = repository.rsplit('/').next().unwrap_or(repository);
    let mut chars = last.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

fn tasks_move(n: usize) -> String {
    if n == 1 {
        "1 unsorted Task moves in.".into()
    } else {
        format!("{n} unsorted Tasks move in.")
    }
}

fn open(app: &mut App) -> Option<&mut NewProject> {
    match &mut app.board.dialog {
        Some(Dialog::NewProject(new)) => Some(new),
        _ => None,
    }
}

fn edits(app: &mut App) -> &mut NewProject {
    open(app).expect("New Project is open")
}

impl NewProject {
    /// The sentence over Create Project, following the fields once they are changed.
    fn summary(&self) -> Option<String> {
        let suggestion = self.suggestion.as_ref()?;
        let keeps = self.repository == suggestion.repository;
        let mut said = format!("Create {}", self.name.text.trim());
        if let Some(repository) = &self.repository {
            let path = repository
                .split_once('/')
                .map_or(repository.as_str(), |(_, p)| p);
            said.push_str(&format!(" for the repo {path}"));
        }
        let linear = self.linear.text.trim();
        let suggested = suggestion
            .linear
            .as_ref()
            .filter(|l| keeps && l.url == linear);
        match (suggested, linear.is_empty(), &self.repository) {
            (Some(linear), _, _) => {
                said.push_str(&format!(", its backlog the Linear project {}", linear.name))
            }
            (None, false, _) => said.push_str(", its backlog that Linear project"),
            (None, true, Some(_)) => said.push_str(", its backlog its issues"),
            (None, true, None) => {}
        }
        said.push('.');
        if keeps {
            said.push_str(&format!(" {}", tasks_move(suggestion.tasks.len())));
        }
        if self.description_is_readme() {
            said.push_str(" Its description starts from README.md.");
        }
        Some(said)
    }

    fn description_is_readme(&self) -> bool {
        self.readme
            .as_ref()
            .is_some_and(|(text, _)| *text == self.description.text)
    }

    /// The suggestion's key goes only while the Repository is still the suggestion's.
    fn action(&self) -> Value {
        let mut action = json!({"_tag": "ProjectCreate", "name": self.name.text.trim()});
        if let Some(suggestion) = &self.suggestion
            && self.repository == suggestion.repository
        {
            action["suggestion"] = json!(suggestion.key);
        } else if let Some(repository) = &self.repository {
            action["repository"] = json!(repository);
        }
        let linear = self.linear.text.trim();
        let suggested = self.suggestion.as_ref().and_then(|s| s.linear.as_ref());
        let keyed = action.get("suggestion").is_some();
        if !linear.is_empty() && !(keyed && suggested.is_some_and(|l| l.url == linear)) {
            action["linear"] = json!(linear);
        } else if linear.is_empty() && keyed && suggested.is_some() {
            action["linear"] = Value::Null;
        }
        if !self.description.text.trim().is_empty() {
            action["description"] = json!(self.description.text);
            if let Some((_, source)) = self
                .readme
                .as_ref()
                .filter(|_| self.description_is_readme())
            {
                action["source"] = json!(source);
            }
        }
        action
    }
}

impl App {
    /// Opens New Project on this computer, prefilled from its top suggestion.
    pub fn new_project(&mut self) {
        let Some(installation) = self.local_installation().map(str::to_string) else {
            self.warn("No Machine of this Flock is this computer".into());
            return;
        };
        let suggestion = model::suggestions(&self.machines)
            .into_iter()
            .find(|(at, _)| *at == installation)
            .map(|(_, one)| one.clone());
        let mut new = NewProject {
            installation,
            changing: suggestion.is_none(),
            ..NewProject::default()
        };
        if let Some(suggestion) = &suggestion {
            new.name = TextEdit::new(suggestion.name.clone());
            new.named = suggestion.name.clone();
            new.repository = suggestion.repository.clone();
            new.linear = TextEdit::new(
                suggestion
                    .linear
                    .as_ref()
                    .map_or_else(String::new, |l| l.url.clone()),
            );
        } else {
            new.name.focused = true;
        }
        new.suggestion = suggestion;
        let (changing, repository) = (new.changing, new.repository.clone());
        self.board.dialog = Some(Dialog::NewProject(Box::new(new)));
        if changing {
            self.read_new_project_repositories();
        }
        if let Some(repository) = repository {
            self.read_readme(repository);
        }
    }

    fn read_new_project_repositories(&mut self) {
        let Some(new) = open(self) else { return };
        if new.repositories.is_some() {
            return;
        }
        let installation = new.installation.clone();
        let Some(core) = &self.core else { return };
        core.request(
            "projectRepositories",
            json!({ "installation": installation }),
            move |app: &mut App, read: Result<Vec<ProjectRepositoriesSuccessItem>, CallError>| {
                if let Some(new) = open(app) {
                    new.repositories = Some(read.map_err(|why| why.0));
                }
            },
        );
    }

    fn read_readme(&mut self, repository: String) {
        let Some(new) = open(self) else { return };
        new.reading += 1;
        let (reading, installation) = (new.reading, new.installation.clone());
        let Some(core) = &self.core else { return };
        core.request(
            "projectDescriptionSources",
            json!({ "installation": installation, "repository": repository }),
            move |app: &mut App, read: Result<DescriptionSources, CallError>| {
                let Some(new) = open(app).filter(|new| new.reading == reading) else {
                    return;
                };
                let readme = read.ok().and_then(|read| {
                    read.sources.into_iter().find_map(|one| {
                        (one.kind == DescriptionSourceKind::Readme)
                            .then_some(())
                            .and(one.text.map(|text| (text, one.source)))
                    })
                });
                new.prefill_description(readme);
            },
        );
    }

    pub fn toggle_new_project(&mut self) {
        let Some(new) = open(self) else { return };
        new.changing = !new.changing;
        if new.changing {
            self.read_new_project_repositories();
        }
    }

    pub fn choose_new_project_repository(&mut self, repository: Option<String>) {
        let Some(new) = open(self) else { return };
        new.choosing = false;
        if new.repository == repository {
            return;
        }
        new.repository = repository.clone();
        if new.name.text == new.named {
            new.named = match (&repository, &new.suggestion) {
                (Some(repository), _) => name_of(repository),
                (None, Some(suggestion)) => suggestion.name.clone(),
                (None, None) => String::new(),
            };
            new.name = TextEdit::new(new.named.clone());
        }
        match repository {
            Some(repository) => self.read_readme(repository),
            None => {
                new.reading += 1;
                new.prefill_description(None);
            }
        }
    }

    pub fn create_project(&mut self) {
        let Some(new) = open(self) else { return };
        if new.busy || new.name.text.trim().is_empty() {
            return;
        }
        new.busy = true;
        new.refused = None;
        let request = new.request.get_or_insert_with(super::new_request).clone();
        let (installation, action) = (new.installation.clone(), new.action());
        self.act(&installation, action, Some(request));
    }

    /// What came of New Project's create: once made it closes and opens the new Project; a
    /// failure stays in the dialog. False when `request` is not New Project's.
    pub(crate) fn new_project_answered(
        &mut self,
        request: &str,
        answer: Result<&str, &Failure>,
    ) -> bool {
        let Some(new) = open(self).filter(|new| new.request.as_deref() == Some(request)) else {
            return false;
        };
        match answer {
            Ok(said) => {
                let installation = new.installation.clone();
                self.board.dialog = None;
                if let Some(project) = said.split_whitespace().next() {
                    self.enter_scope(Some(model::Scope {
                        installation,
                        id: project.into(),
                    }));
                }
            }
            Err(failed) => {
                new.busy = false;
                new.refused = Some(failed.said.clone());
                if failed.refused {
                    new.request = None;
                }
            }
        }
        true
    }
}

impl NewProject {
    /// Puts a README in Description, unless the human has written their own there.
    fn prefill_description(&mut self, readme: Option<(String, String)>) {
        let untouched = self.description.text.trim().is_empty() || self.description_is_readme();
        if !untouched {
            return;
        }
        self.description = TextEdit::new(
            readme
                .as_ref()
                .map_or_else(String::new, |(text, _)| text.clone()),
        );
        self.readme = readme;
    }
}

fn repository_field(new: &NewProject, k: &Kit, above: &mut Vec<El>) -> El {
    let listed: Vec<String> = match &new.repositories {
        Some(Ok(checkouts)) => checkouts.iter().map(|c| c.repository.clone()).collect(),
        _ => Vec::new(),
    };
    let mut names = vec![CHOOSE_LATER.to_string()];
    for repository in new.repository.iter().chain(listed.iter()) {
        if !names.contains(repository) {
            names.push(repository.clone());
        }
    }
    let chosen = names.clone();
    let select = Select::new("new-project-repository", &names)
        .label("Repository")
        .current(Some(new.repository.as_deref().unwrap_or(CHOOSE_LATER)))
        .open(new.choosing)
        .on_toggle(|app: &mut App| edits(app).choosing ^= true)
        .on_close(|app: &mut App| edits(app).choosing = false)
        .on_choose(move |app: &mut App, name: &str, _| {
            let repository = chosen
                .iter()
                .find(|one| *one == name && *one != CHOOSE_LATER)
                .cloned();
            app.choose_new_project_repository(repository);
        })
        .build(k, above);
    let hint = match &new.repositories {
        None => muted(
            k,
            "Reading the checkouts under this computer's Projects root…",
        ),
        Some(Err(why)) => toned(k, why.clone(), Tone::Bad).key("new-project-repositories-refused"),
        Some(Ok(_)) => muted(k, "Its backlog, suggestions and README come from it."),
    };
    Field::new()
        .label("Repository")
        .control(
            col()
                .w_full()
                .gap(4.0)
                .child(el().key("new-project-repository").child(select))
                .child(hint),
        )
        .build(k)
}

fn description_field(new: &NewProject, k: &Kit) -> El {
    let from_readme = new.description_is_readme();
    let mut label = row().gap(8.0).center_y().child(
        text("Description")
            .font(k.ty.small_medium)
            .color(k.c.text_base),
    );
    if from_readme {
        label = label.child(
            row()
                .key("new-project-readme")
                .role("note")
                .label("from README.md")
                .gap(4.0)
                .center_y()
                .px(6.0)
                .py(1.0)
                .radius(4.0)
                .fill(k.alpha(k.c.info.bg, 0.6))
                .child(
                    icon(&crate::icons::FILE, 12.0)
                        .color(k.c.info.fg)
                        .a11y_hidden(),
                )
                .child(
                    text("from README.md")
                        .font(k.ty.small_medium)
                        .color(k.c.info.fg)
                        .a11y_hidden(),
                ),
        );
    }
    let hint = if from_readme {
        "This Project's Runs read it. You can edit it later under About."
    } else {
        "Optional. This Project's Runs read it. You can edit it later under About."
    };
    col()
        .w_full()
        .gap(6.0)
        .child(label)
        .child(
            TextArea::new(&new.description)
                .width(None)
                .auto_grow(4, 12)
                .label("Description")
                .placeholder(
                    "What this Project is: goals, links, decisions and constraints. Markdown.",
                )
                .on_edit(|app: &mut App| &mut edits(app).description)
                .on_submit(|app: &mut App, _: &mut Tx| edits(app).description.insert("\n"))
                .build(k)
                .key("new-project-description")
                .w_full(),
        )
        .child(muted(k, hint))
}

fn fields(new: &NewProject, k: &Kit, above: &mut Vec<El>) -> El {
    let input = |label: &str,
                 key: &str,
                 placeholder: &str,
                 edit: &TextEdit,
                 field: fn(&mut App) -> &mut TextEdit| {
        TextInput::new(edit)
            .width(None)
            .label(label.to_string())
            .placeholder(placeholder.to_string())
            .on_edit(field)
            .on_submit(|app: &mut App, _: &mut Tx| app.create_project())
            .build(k)
            .key(key.to_string())
    };
    col()
        .w_full()
        .gap(12.0)
        .child(
            Field::new()
                .label("Name")
                .control(input("Name", "new-project-name", "e.g. Content", &new.name, |app| {
                    &mut edits(app).name
                }))
                .build(k),
        )
        .child(repository_field(new, k, above))
        .child(
            Field::new()
                .label("Linear project")
                .control(
                    col()
                        .w_full()
                        .gap(4.0)
                        .child(input(
                            "Linear project",
                            "new-project-linear",
                            "Paste its URL",
                            &new.linear,
                            |app| &mut edits(app).linear,
                        ))
                        .child(muted(
                            k,
                            "Optional. Its open issues become the backlog instead of the repository's.",
                        )),
                )
                .build(k),
        )
        .child(description_field(new, k))
}

pub fn dialog(new: &NewProject, k: &Kit, layer: &mut Vec<El>) {
    let mut above = Vec::new();
    let form = match new.summary() {
        Some(summary) => {
            let from = match new.suggestion.as_ref().map(|s| (&s.repository, &s.linear)) {
                Some((Some(_), _)) => {
                    "Suggested because its Tasks work in this repository under your Projects root."
                }
                _ => "Suggested because its Tasks' Linear issues share this Linear project.",
            };
            prefilled_as(
                k,
                "new-project-suggested",
                text(summary.clone())
                    .key("new-project-summary")
                    .label(summary)
                    .font(k.ty.ui_medium)
                    .color(k.c.text_strong)
                    .wrap()
                    .w_full(),
                from,
                "Change, or make a different Project…",
                new.changing,
                |app: &mut App| app.toggle_new_project(),
                || fields(new, k, &mut above),
            )
        }
        None => col()
            .w_full()
            .gap(12.0)
            .child(fields(new, k, &mut above))
            .child(
                muted(
                    k,
                    "Nothing to suggest: every repository your unsorted Tasks work in already has \
                     a Project. Only you know this one's name.",
                )
                .key("new-project-none"),
            ),
    };
    let body = col()
        .key("new-project-form")
        .w_full()
        .px(16.0)
        .pb(16.0)
        .gap(12.0)
        .child(form)
        .children(new.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("new-project-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            row().w_full().child(el().grow(1.0)).child(
                Button::new(if new.busy {
                    "Creating…"
                } else {
                    "Create Project"
                })
                .variant(ButtonVariant::Contrast)
                .disabled(new.busy || new.name.text.trim().is_empty())
                .on_press(App::create_project)
                .build(k)
                .key("create-project"),
            ),
        );
    Modal::new("new-project", "New Project".to_string())
        .description(
            "A Project groups Tasks that belong together. It gets its own board, a backlog and \
             its own guidance.",
        )
        .width(560.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.board.dialog = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
    layer.extend(above);
}
