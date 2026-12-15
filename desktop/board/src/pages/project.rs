use crate::App;
use crate::board::Dialog;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::icons;
use crate::record::view::{segment, segments};
use crate::shell::Page;
use collie_desktop_protocol::generated::{Forge, Project, ProjectRepositoriesSuccessItem};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, Menu, MenuItem};
use serde_json::json;

const ACTIONS: &str = "project-actions";

/// The Project whose page is drawn: the scoped board with no record open, its About, or its
/// own Guidance.
pub fn shown(app: &App) -> Option<(&str, &Project)> {
    let scope = app.nav.scope.as_ref()?;
    let here = match app.nav.page {
        Page::Board => app.record.open.is_none(),
        Page::About | Page::Backlog | Page::SharedBranches | Page::Manager => true,
        Page::Guidance => app.pages.guidance.project.as_ref() == Some(scope),
        _ => false,
    };
    here.then(|| app.project_of(scope)).flatten()
}

pub fn forge_name(forge: &Forge) -> &'static str {
    match forge {
        Forge::Github => "GitHub",
        Forge::Gitlab => "GitLab",
    }
}

pub fn facts(project: &Project, machine: &str) -> String {
    let repository = match (&project.repository, &project.forge) {
        (Some(repository), Some(forge)) => format!("{repository} on {}", forge_name(forge)),
        (Some(repository), None) => repository.clone(),
        (None, _) => "No repository".into(),
    };
    let backlog = match (&project.linear, &project.repository) {
        (Some(linear), _) => format!("backlog in Linear ({})", linear.name),
        (None, Some(_)) => "backlog from its issues".into(),
        (None, None) => "no backlog".into(),
    };
    let said = format!("{repository}, {backlog}, runs on {machine}");
    match &project.origin {
        Some(origin) if origin.auto => {
            let from = project.repository.as_deref().unwrap_or("a suggestion");
            format!("{said}. Created by Collie from {from}")
        }
        Some(origin) => format!(
            "{said}. Created by {} from a suggestion",
            creator(&origin.by)
        ),
        None => said,
    }
}

/// Who an `origin.by` front door was.
fn creator(door: &str) -> &str {
    match door {
        "desktop" | "board" => "you in Desktop",
        "cli-tty" => "you in the CLI",
        "cli" => "a script or agent through the CLI",
        "chat" => "the Flock chat",
        "agent" => "an agent",
        "driver" => "a Run's driver",
        "evaluator" => "an evaluator",
        "schedule" => "a schedule",
        "host" => "another Machine",
        "collie" => "Collie",
        other => other,
    }
}

impl App {
    /// A Repository… or Link Linear… dialog whose Project is archived, or gone, since it opened.
    pub(crate) fn dialog_project_archived(&self) -> bool {
        let (Some(Dialog::Repository {
            installation,
            project,
            ..
        })
        | Some(Dialog::LinkLinear {
            installation,
            project,
            ..
        })) = &self.board.dialog
        else {
            return false;
        };
        let scope = Scope {
            installation: installation.clone(),
            id: project.clone(),
        };
        self.project_of(&scope)
            .is_none_or(|(_, project)| project.archived)
    }

    pub fn choose_repository(&mut self) {
        self.board.menu = None;
        let Some((installation, project)) = self
            .scoped_project()
            .map(|(installation, project)| (installation.to_string(), project.id.clone()))
        else {
            return;
        };
        self.board.dialog = Some(Dialog::Repository {
            installation: installation.clone(),
            project: project.clone(),
            read: None,
        });
        let Some(core) = &self.core else { return };
        core.request(
            "projectRepositories",
            json!({ "installation": installation }),
            move |app: &mut App, read: Result<Vec<ProjectRepositoriesSuccessItem>, CallError>| {
                if let Some(Dialog::Repository {
                    project: asked,
                    read: slot,
                    ..
                }) = &mut app.board.dialog
                    && *asked == project
                {
                    *slot = Some(read.map_err(|why| why.0));
                }
            },
        );
    }

    pub fn set_repository(&mut self, repository: Option<String>) {
        if self.dialog_project_archived() {
            return;
        }
        let Some(Dialog::Repository {
            installation,
            project,
            ..
        }) = self.board.dialog.take()
        else {
            return;
        };
        self.act(
            &installation,
            json!({"_tag": "ProjectSetRepository", "project": project, "repository": repository}),
            None,
        );
    }

    pub fn open_link_linear(&mut self) {
        self.board.menu = None;
        let Some((installation, project)) = self
            .scoped_project()
            .map(|(installation, project)| (installation.to_string(), project.id.clone()))
        else {
            return;
        };
        let mut edit = TextEdit::new("");
        edit.focused = true;
        self.board.dialog = Some(Dialog::LinkLinear {
            installation,
            project,
            edit,
        });
    }

    pub fn link_linear(&mut self) {
        if self.dialog_project_archived() {
            return;
        }
        let Some(Dialog::LinkLinear { edit, .. }) = &self.board.dialog else {
            return;
        };
        let linear = edit.text.trim().to_string();
        if linear.is_empty() {
            return;
        }
        let Some(Dialog::LinkLinear {
            installation,
            project,
            ..
        }) = self.board.dialog.take()
        else {
            return;
        };
        self.act(
            &installation,
            json!({"_tag": "ProjectLinkLinear", "project": project, "linear": linear}),
            None,
        );
    }
}

fn swatch(k: &Kit, name: &str) -> El {
    el().a11y_hidden()
        .size(22.0, 22.0)
        .radius(5.0)
        .fill(k.c.layer_03)
        .center()
        .child(
            text(name.chars().next().map(String::from).unwrap_or_default())
                .font(k.ty.small_medium)
                .color(k.c.text_base),
        )
}

fn actions(app: &App, k: &Kit, layer: &mut Vec<El>, installation: &str, project: &Project) -> El {
    let open = app.board.menu.as_deref() == Some(ACTIONS);
    let trigger = IconButton::new(&icons::MORE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(rune_kit::ControlSize::Small)
        .label("Project actions")
        .help("Project actions")
        .expanded(open)
        .on_press(|app: &mut App| {
            app.board.menu = if app.board.menu.as_deref() == Some(ACTIONS) {
                None
            } else {
                Some(ACTIONS.into())
            }
        })
        .build(k)
        .key(ACTIONS);
    let mut menu = Menu::new("project-actions-menu")
        .trigger(trigger)
        .open(open)
        .placement(rune_kit::Placement::BottomEnd)
        .on_close(|app: &mut App| app.board.menu = None);
    let (owner, id, archived) = (
        installation.to_string(),
        project.id.clone(),
        project.archived,
    );
    if !archived {
        menu = menu
            .item(MenuItem::new("Repository…").on_select(|app: &mut App| app.choose_repository()))
            .item(MenuItem::new("Link Linear…").on_select(|app: &mut App| app.open_link_linear()));
    }
    if let Some(linear) = project.linear.clone() {
        menu = menu.item(
            MenuItem::new(format!("{} in Linear", linear.name)).on_select(move |app: &mut App| {
                app.board.menu = None;
                app.open_link(linear.url.clone());
            }),
        );
    }
    menu = menu.item(
        MenuItem::new(if archived { "Restore" } else { "Archive" }).on_select(
            move |app: &mut App| {
                app.board.menu = None;
                app.change_project(
                    owner.clone(),
                    id.clone(),
                    if archived { "restore" } else { "archive" },
                );
            },
        ),
    );
    menu.build(k, layer)
}

fn header(app: &App, k: &Kit, layer: &mut Vec<El>, installation: &str, project: &Project) -> El {
    let machine = app
        .machines
        .iter()
        .find(|shown| shown.machine.installation == installation)
        .map_or(installation, |shown| shown.machine.name.as_str());
    let said = facts(project, machine);
    let (owner, id, starred) = (
        installation.to_string(),
        project.id.clone(),
        project.starred,
    );
    let star = IconButton::new(&icons::STAR)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(rune_kit::ControlSize::Small)
        .label(if starred { "Unstar" } else { "Star" })
        .help("Move this Project to the top of the Projects list")
        .expanded(starred)
        .on_press(move |app: &mut App| {
            app.change_project(
                owner.clone(),
                id.clone(),
                if starred { "unstar" } else { "star" },
            )
        })
        .build(k)
        .key("star-project");
    let name = row()
        .gap(8.0)
        .center_y()
        .shrink()
        .min_w(0.0)
        .child(swatch(k, &project.name))
        .child(
            text(project.name.clone())
                .key("project-name")
                .role("heading")
                .label(project.name.clone())
                .font(k.ty.body_medium)
                .color(k.c.text_strong)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
        .children((!project.archived).then_some(star));
    let facts = text(said.clone())
        .key("project-facts")
        .label(said)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .wrap()
        .shrink()
        .min_w(0.0);
    let title = row()
        .w_full()
        .gap(8.0)
        .items_start()
        .child(
            row()
                .flex_wrap()
                .gap(8.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(name)
                .child(facts),
        )
        .child(actions(app, k, layer, installation, project));
    let archived = project.archived.then(|| {
        super::common::muted(
            k,
            "Archived. It is out of the sidebar, and everything here is kept as it was.",
        )
        .key("project-archived")
    });
    col()
        .key("project-header")
        .w_full()
        .px(20.0)
        .pt(14.0)
        .gap(8.0)
        .child(title)
        .children(archived)
        .child(tabs(app, k, installation, project))
}

fn tabs(app: &App, k: &Kit, installation: &str, project: &Project) -> El {
    let scope = Scope {
        installation: installation.to_string(),
        id: project.id.clone(),
    };
    let waiting = project.guidance_waiting.unwrap_or(0.0) as usize;
    let on = app.nav.page;
    let tab = |key: &str, said: String, label: String, page: Page| {
        let scope = scope.clone();
        segment(said, on == page, k)
            .key(format!("project-tab-{key}"))
            .role("tab")
            .label(label)
            .on_press_tx(move |app: &mut App, tx: &mut Tx| match page {
                Page::About | Page::Backlog | Page::SharedBranches | Page::Manager => {
                    app.open_page(page)
                }
                Page::Guidance => app.open_guidance(scope.clone(), tx),
                _ => app.open_scope(Some(scope.clone()), tx),
            })
    };
    let guidance = match waiting {
        0 => ("Guidance".to_string(), "Guidance".to_string()),
        n => (
            format!("Guidance {n}"),
            format!(
                "Guidance, {n} proposal{} waiting",
                if n == 1 { "" } else { "s" }
            ),
        ),
    };
    row().w_full().child(
        segments(k)
            .key("project-tabs")
            .role("tablist")
            .flex_wrap()
            .shrink()
            .min_w(0.0)
            .label(format!("{}'s pages", project.name))
            .focus_group()
            .child(tab("board", "Board".into(), "Board".into(), Page::Board))
            .child(tab("about", "About".into(), "About".into(), Page::About))
            .child(tab(
                "backlog",
                "Backlog".into(),
                "Backlog".into(),
                Page::Backlog,
            ))
            .child(tab(
                "shared",
                "Shared branches".into(),
                "Shared branches".into(),
                Page::SharedBranches,
            ))
            .child(tab("guidance", guidance.0, guidance.1, Page::Guidance))
            .children(app.manager_face(&scope).map(|_| {
                tab(
                    "manager",
                    "Project Manager".into(),
                    "Project Manager".into(),
                    Page::Manager,
                )
            })),
    )
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>, page: El) -> El {
    let Some((installation, project)) = shown(app) else {
        return page;
    };
    col()
        .key("project-page")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(header(app, k, layer, installation, project))
        .child(page)
}
