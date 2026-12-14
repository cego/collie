//! A suggested Project: where it comes from, what creating it gives, and the Tasks that would
//! move in, with Create and move and Not now; and the same offer as a callout on Unsorted.

use crate::App;
use crate::board::model::{self, Placed};
use crate::icons;
use crate::shell::Page;
use collie_desktop_protocol::generated::Suggestion;
use rune::{El, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};
use serde_json::{Value, json};

fn machine_name<'a>(app: &'a App, installation: &'a str) -> &'a str {
    app.machines
        .iter()
        .find(|shown| shown.machine.installation == installation)
        .map_or(installation, |shown| shown.machine.name.as_str())
}

fn found(app: &App, installation: &str, suggestion: &Suggestion) -> String {
    let machine = machine_name(app, installation);
    match &suggestion.repository {
        Some(_) => format!("Under the Projects root on {machine}"),
        None => format!("From its Tasks' Linear issues on {machine}"),
    }
}

fn tasks_said(n: usize) -> String {
    format!("{n} Task{}", if n == 1 { "" } else { "s" })
}

impl App {
    pub fn open_suggestion(&mut self, open: (String, String), tx: &mut Tx) {
        self.open_scope(None, tx);
        self.nav.suggested = Some(open);
        self.nav.page = Page::Suggested;
    }

    pub fn suggestion(&self, installation: &str, key: &str) -> Option<&Suggestion> {
        model::suggestions(&self.machines)
            .into_iter()
            .find(|(at, one)| *at == installation && one.key == key)
            .map(|(_, one)| one)
    }

    pub fn create_suggested(&mut self, installation: String, key: String) {
        let Some(name) = self.suggestion(&installation, &key).map(|s| s.name.clone()) else {
            return;
        };
        self.act(
            &installation,
            json!({"_tag": "ProjectCreate", "name": name, "suggestion": key}),
            None,
        );
    }

    pub fn dismiss_suggested(&mut self, installation: String, key: String) {
        self.act(
            &installation,
            json!({"_tag": "ProjectSuggestionDismiss", "key": key}),
            None,
        );
        if self.nav.page == Page::Suggested {
            self.open_page(Page::Unsorted);
        }
    }

    /// What a create from a suggestion did, its skipped Tasks by name; it opens the new Project
    /// while the human is still where they asked for it.
    pub(crate) fn created_from_suggestion(
        &mut self,
        installation: &str,
        action: &Value,
        said: &str,
    ) -> String {
        let name = action["name"].as_str().unwrap_or_default();
        let (head, skipped) = match said.split_once("; skipped ") {
            Some((head, rest)) => (head, rest.strip_suffix(", moved elsewhere meanwhile")),
            None => (said, None),
        };
        let moving = head
            .rsplit_once(", moving ")
            .map_or(String::new(), |(_, moved)| format!(", moving {moved}"));
        let mut told = format!("Project “{name}” created{moving}.");
        if let Some(ids) = skipped {
            let names: Vec<String> = ids
                .split(", ")
                .map(|task| {
                    let card = self.placed_by(&model::card_key(installation, task));
                    format!("“{}”", card.map_or(task, |card| card.task.name.as_str()))
                })
                .collect();
            let were = if names.len() == 1 {
                "it was"
            } else {
                "they were"
            };
            told.push_str(&format!(
                " {} moved elsewhere meanwhile, so {were} skipped.",
                names.join(", ")
            ));
        }
        let project = head.split_whitespace().next().unwrap_or_default();
        if matches!(self.nav.page, Page::Suggested | Page::Unsorted) && !project.is_empty() {
            self.enter_scope(Some(model::Scope {
                installation: installation.into(),
                id: project.into(),
            }));
        }
        told
    }
}

fn create_button(installation: &str, suggestion: &Suggestion, said: String) -> Button {
    let (installation, key) = (installation.to_string(), suggestion.key.clone());
    Button::new(said)
        .variant(ButtonVariant::Contrast)
        .on_press(move |app: &mut App| app.create_suggested(installation.clone(), key.clone()))
}

fn dismiss_button(installation: &str, suggestion: &Suggestion) -> Button {
    let (installation, key) = (installation.to_string(), suggestion.key.clone());
    Button::new("Not now")
        .variant(ButtonVariant::Ghost)
        .help("Stop suggesting it; its Tasks stay on Unsorted")
        .on_press(move |app: &mut App| app.dismiss_suggested(installation.clone(), key.clone()))
}

/// Each suggestion as a callout above Unsorted's cards.
pub fn callouts(app: &App, k: &Kit) -> Vec<El> {
    model::suggestions(&app.machines)
        .into_iter()
        .map(|(installation, suggestion)| {
            let key = format!("suggestion-{installation}-{}", suggestion.key);
            let title = format!("Create “{}”?", suggestion.name);
            let from = match (&suggestion.repository, &suggestion.linear) {
                (Some(repository), _) => format!(
                    "repository {repository} under the Projects root on {}",
                    machine_name(app, installation)
                ),
                (None, Some(linear)) => format!("the Linear project {}", linear.name),
                (None, None) => machine_name(app, installation).to_string(),
            };
            let n = suggestion.tasks.len();
            let said = format!(
                "Suggested from {from}. {} here would move into it.",
                tasks_said(n)
            );
            row()
                .key(key.clone())
                .role("group")
                .label(title.clone())
                .description(said.clone())
                .w_full()
                .center_y()
                .gap(10.0)
                .padding(12.0)
                .radius(8.0)
                .fill(k.alpha(k.c.info.bg, 0.45))
                .border(1.0, k.alpha(k.c.info.border, 0.55))
                .child(icon(&icons::FOLDER, 16.0).color(k.c.info.fg).a11y_hidden())
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .gap(2.0)
                        .child(text(title).font(k.ty.ui_medium).color(k.c.text_base))
                        .child(
                            text(said)
                                .font(k.ty.ui)
                                .color(k.c.text_muted)
                                .wrap()
                                .w_full(),
                        ),
                )
                .child(
                    create_button(installation, suggestion, format!("Create and move {n}"))
                        .control_size(ControlSize::Small)
                        .build(k)
                        .key(format!("{key}-create")),
                )
                .child(
                    dismiss_button(installation, suggestion)
                        .control_size(ControlSize::Small)
                        .build(k)
                        .key(format!("{key}-dismiss")),
                )
        })
        .collect()
}

fn fact(k: &Kit, key: &str, label: &str, value: String) -> El {
    row()
        .w_full()
        .gap(12.0)
        .child(
            text(label.to_string())
                .font(k.ty.small)
                .color(k.c.text_muted)
                .w(84.0),
        )
        .child(
            text(value.clone())
                .key(key.to_string())
                .label(value)
                .font(k.ty.small)
                .color(k.c.text_base)
                .wrap()
                .grow(1.0)
                .shrink(),
        )
}

fn card(k: &Kit, key: &str, title: &str, lines: Vec<El>) -> El {
    super::common::panel(k, key, title)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(
            text(title.to_string())
                .role("heading")
                .font(k.ty.ui_medium)
                .color(k.c.text_strong),
        )
        .children(lines)
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some((installation, suggestion)) = app
        .nav
        .suggested
        .as_ref()
        .and_then(|(at, key)| app.suggestion(at, key).map(|one| (at.as_str(), one)))
    else {
        return crate::board::view::unsorted(app, k, layer);
    };
    let moving: Vec<Placed<'_>> = model::unsorted(&app.machines)
        .into_iter()
        .filter(|one| one.installation == installation && suggestion.tasks.contains(&one.task.id))
        .collect();
    let n = suggestion.tasks.len();
    let why = if suggestion.repository.is_some() {
        "This is not a Project yet. Collie suggests it because a repository under your Projects \
         root has Tasks and no Project."
    } else {
        "This is not a Project yet. Collie suggests it because its Tasks' Linear issues share a \
         Linear project no Project links."
    };
    let head = row()
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .gap(4.0)
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(
                            el().a11y_hidden()
                                .size(14.0, 14.0)
                                .radius(4.0)
                                .border(1.5, k.c.text_faint)
                                .border_dash(2.0, 2.0),
                        )
                        .child(
                            text(suggestion.name.clone())
                                .key("suggested-name")
                                .role("heading")
                                .label(suggestion.name.clone())
                                .font(k.ty.body_medium)
                                .color(k.c.text_strong),
                        )
                        .child(
                            el().px(6.0)
                                .py(1.0)
                                .radius(4.0)
                                .fill(k.alpha(k.c.info.bg, 0.6))
                                .child(
                                    text("Suggested Project")
                                        .font(k.ty.small_medium)
                                        .color(k.c.info.fg),
                                ),
                        ),
                )
                .child(
                    text(why)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .wrap()
                        .w_full(),
                ),
        )
        .child(
            dismiss_button(installation, suggestion)
                .control_size(ControlSize::Small)
                .build(k)
                .key("suggested-dismiss"),
        )
        .child(
            create_button(
                installation,
                suggestion,
                format!("Create and move {}", tasks_said(n)),
            )
            .icon(&icons::PLUS)
            .control_size(ControlSize::Small)
            .build(k)
            .key("suggested-create"),
        );
    let none = || "None".to_string();
    let comes_from = card(
        k,
        "suggested-from",
        "Where it comes from",
        vec![
            fact(
                k,
                "suggested-repository",
                "Repository",
                suggestion.repository.clone().unwrap_or_else(none),
            ),
            fact(
                k,
                "suggested-forge",
                "Forge",
                suggestion
                    .forge
                    .as_ref()
                    .map_or_else(none, |forge| super::project::forge_name(forge).into()),
            ),
            fact(
                k,
                "suggested-found",
                "Found",
                found(app, installation, suggestion),
            ),
            fact(
                k,
                "suggested-linear",
                "Linear",
                suggestion
                    .linear
                    .as_ref()
                    .map_or("No linked project found".into(), |linear| {
                        linear.name.clone()
                    }),
            ),
        ],
    );
    let gives = card(
        k,
        "suggested-gives",
        "What creating it gives you",
        [
            "Its own board for these Tasks",
            "A place for its backlog and guidance",
        ]
        .into_iter()
        .map(|line| {
            text(format!("• {line}"))
                .font(k.ty.small)
                .color(k.c.text_base)
                .wrap()
                .w_full()
        })
        .collect(),
    );
    let matched = if suggestion.repository.is_some() {
        "matched by repository"
    } else {
        "matched by Linear project"
    };
    let would = col()
        .w_full()
        .gap(10.0)
        .child(
            row()
                .gap(8.0)
                .center_y()
                .child(
                    text("Would move in")
                        .role("heading")
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    text(format!("{} from Unsorted, {matched}", tasks_said(n)))
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                ),
        )
        .child(
            col()
                .key("suggested-tasks")
                .w_full()
                .child(crate::board::view::card_grid(app, k, &moving, layer)),
        );
    crate::board::view::overlays(app, k, layer);
    super::common::page(
        "suggested-page",
        &suggestion.name,
        vec![
            head,
            row()
                .w_full()
                .gap(12.0)
                .items_start()
                .child(comes_from)
                .child(gives),
            would,
        ],
    )
}
