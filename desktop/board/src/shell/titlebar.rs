//! The title bar: where you are as a breadcrumb, the quick switcher (Ctrl K), one status button
//! for the Flock's reach and each account's busiest usage, and the chat toggle with the
//! decisions that wait.

use super::Page;
use super::panes::Side;
use crate::board::answers::open_questions;
use crate::board::model::{Scope, card_key, needs_you, project_rows, scoped};
use crate::pages::flock::{MachineRow, RowState, not_live_said};
use crate::pages::machines::{reach, rows};
use crate::pages::usage::{Level, WindowView, usage_page};
use crate::record::view::agent_status;
use crate::status::{Status, glyph};
use crate::{App, icons, status};
use collie_desktop_protocol::rpc::Notice;
use rune::{El, Key, KeyEvent, TextEdit, Tx, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, Divider, IconButton, Kit, Popover, TextInput,
};

const TOOLBAR_FOLDS: f32 = 1200.0;

/// What Desktop posted this session, oldest first with when it came, kept only in memory.
#[derive(Default)]
pub struct Bell {
    pub posted: Vec<(Notice, f64)>,
    pub unseen: bool,
    pub open: bool,
}

#[derive(Default)]
pub struct Switcher {
    pub query: TextEdit,
    pub at: usize,
}

#[derive(Clone, Debug, PartialEq)]
enum Go {
    Page(Page),
    Project(Scope),
    Task(String),
    Pane(Side),
    TaskChat { installation: String, task: String },
}

struct Item {
    group: &'static str,
    label: String,
    detail: String,
    status: Option<Status>,
    go: Go,
}

/// Ctrl K, or ⌘K on macOS.
pub fn is_switcher_key(key: &KeyEvent) -> bool {
    let k = match &key.key {
        Key::Command(c) => c.eq_ignore_ascii_case(&'k'),
        Key::Text(t) => t.eq_ignore_ascii_case("k"),
        _ => false,
    };
    k && key.mods.cmd
        && !(cfg!(target_os = "macos") && key.mods.ctrl)
        && !key.mods.shift
        && !key.mods.alt
}

impl App {
    pub fn open_switcher(&mut self) {
        self.nav.status_open = false;
        self.nav.switcher = Some(Switcher::default());
    }

    /// Opens the switcher on Ctrl K unless a focused control, such as a pane's grid, took it.
    pub fn switcher_key(&mut self, key: &KeyEvent) -> bool {
        if !is_switcher_key(key) || self.nav.switcher.is_some() {
            return false;
        }
        self.open_switcher();
        true
    }

    fn go(&mut self, go: Go, tx: &mut Tx) {
        self.nav.switcher = None;
        self.nav.status_open = false;
        match go {
            Go::Page(Page::Board) => self.open_scope(None, tx),
            Go::Page(page) => self.open_page(page),
            Go::Project(scope) => self.open_scope(Some(scope), tx),
            Go::Task(key) => {
                if self.nav.page != Page::Board {
                    self.open_page(Page::Board);
                }
                self.open_card(&key);
            }
            Go::Pane(side) => self.focus_pane(side, tx),
            Go::TaskChat { installation, task } => {
                if self.nav.page != Page::Board {
                    self.open_page(Page::Board);
                }
                let live = self
                    .placed_by(&card_key(&installation, &task))
                    .and_then(|p| p.task.chat.as_ref().map(|chat| chat.terminal.clone()));
                self.open_card(&card_key(&installation, &task));
                match live {
                    Some(terminal) => self.reach_agent(terminal),
                    None => self.chat_about_task(),
                }
            }
        }
    }

    fn switch_to_chosen(&mut self, tx: &mut Tx) {
        let Some(switcher) = &self.nav.switcher else {
            return;
        };
        let items = items(self, &switcher.query.text);
        if let Some(item) = items.into_iter().nth(switcher.at) {
            self.go(item.go, tx);
        }
    }

    fn switcher_moved(&mut self, by: isize, tx: &mut Tx) {
        let count = self
            .nav
            .switcher
            .as_ref()
            .map_or(0, |s| items(self, &s.query.text).len());
        if let Some(switcher) = &mut self.nav.switcher {
            switcher.at = switcher
                .at
                .saturating_add_signed(by)
                .min(count.saturating_sub(1));
            tx.scroll_into_view(format!("switcher-item-{}", switcher.at));
        }
    }

    pub fn notified(&mut self, notice: Notice) {
        let at = self.board.now();
        self.nav.bell.posted.push((notice, at));
        self.nav.bell.unseen = true;
    }

    fn toggle_bell(&mut self) {
        let bell = &mut self.nav.bell;
        bell.open = !bell.open;
        bell.unseen &= !bell.open;
    }

    fn choose_what_notifies(&mut self) {
        self.nav.bell.open = false;
        self.open_page(Page::Settings);
        let settings = &mut self.pages.settings;
        settings.query = rune::TextEdit::new("");
        settings.only_set = false;
        settings.section = "Notifications".into();
        settings.reveal = Some("Notifications");
    }

    /// The board's open questions, which the chat toggle counts.
    pub fn decisions_waiting(&self) -> usize {
        scoped(&self.machines, self.nav.scope.as_ref(), false)
            .iter()
            .map(|p| open_questions(p.task).len())
            .sum()
    }
}

/// What the switcher offers for `query`: Tasks that need you, pages, Projects and the board's
/// other Tasks; with nothing typed, all but those other Tasks.
fn items(app: &App, query: &str) -> Vec<Item> {
    let placed = app.placed();
    let task = |p: &crate::board::model::Placed<'_>, group| {
        let status = Status::of_task(p.task);
        Item {
            group,
            label: p.task.name.clone(),
            detail: status.label().to_string(),
            status: Some(status),
            go: Go::Task(p.key.clone()),
        }
    };
    let needs = |p: &&crate::board::model::Placed<'_>| needs_you(p.task);
    let mut all: Vec<Item> = placed
        .iter()
        .filter(needs)
        .map(|p| task(p, "Needs you"))
        .collect();
    all.extend(Page::ALL.iter().map(|page| Item {
        group: "Pages",
        label: page.title().to_string(),
        detail: "Page".to_string(),
        status: None,
        go: Go::Page(*page),
    }));
    let (live, archived) = project_rows(&app.machines);
    all.extend(live.iter().chain(&archived).map(|row| Item {
        group: "Projects",
        label: row.project.name.clone(),
        detail: if row.project.archived {
            "Project · archived".to_string()
        } else {
            "Project".to_string()
        },
        status: None,
        go: Go::Project(row.scope()),
    }));
    let query = query.trim().to_lowercase();
    if query.is_empty() {
        all.extend(terminals(app));
        return all;
    }
    all.extend(
        placed
            .iter()
            .filter(|p| !needs(p))
            .map(|p| task(p, "Tasks")),
    );
    all.extend(terminals(app));
    all.into_iter()
        .filter(|item| item.label.to_lowercase().contains(&query))
        .collect()
}

pub fn new_task_button(app: &App, k: &Kit) -> El {
    if app.nav.window.is_some_and(|width| width < TOOLBAR_FOLDS) {
        return IconButton::new(&icons::PLUS)
            .label("New Task")
            .on_press(App::open_new_task)
            .build(k)
            .key("new-task");
    }
    Button::new("New Task")
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .help("Opens a Task chat to plan it with you")
        .on_press(App::open_new_task)
        .build(k)
        .key("new-task")
}

/// Each board Task's Task chat, live ones first, then each pane drawn now; a drawn Task chat is
/// listed once, where it is drawn.
fn terminals(app: &App) -> Vec<Item> {
    let drawn = app.drawn_panes();
    let mut live = Vec::new();
    let mut unopened = Vec::new();
    for p in app.placed() {
        let label = format!("{} · Task chat", p.task.name);
        let go = Go::TaskChat {
            installation: p.installation.to_string(),
            task: p.task.id.clone(),
        };
        match &p.task.chat {
            Some(chat)
                if drawn
                    .iter()
                    .any(|d| d.installation == p.installation && d.name == chat.terminal) => {}
            Some(chat) => {
                let (glyph, said) = agent_status(&chat.status);
                live.push(Item {
                    group: "Terminals",
                    label,
                    detail: said.to_string(),
                    status: Some(Status::of_step(&glyph)),
                    go,
                });
            }
            None => unopened.push(Item {
                group: "Terminals",
                label,
                detail: "Not started".to_string(),
                status: None,
                go,
            }),
        }
    }
    let panes = drawn.into_iter().map(|pane| {
        let state = app
            .served_state(&pane.installation, &pane.name)
            .unwrap_or_default();
        let (glyph, said) = agent_status(&state);
        Item {
            group: "Terminals",
            label: match pane.task {
                Some(task) => format!("{task} · {}", pane.label),
                None => pane.label,
            },
            detail: said.to_string(),
            status: Some(Status::of_step(&glyph)),
            go: Go::Pane(pane.side),
        }
    });
    live.into_iter().chain(unopened).chain(panes).collect()
}

pub fn switcher_button(app: &App, k: &Kit) -> El {
    let label = "Go to a page, Project, Task or terminal";
    if !app.rail() && app.nav.window.is_some_and(|width| width < TOOLBAR_FOLDS) {
        return IconButton::new(&icons::SEARCH)
            .label(label)
            .on_press(|app: &mut App| app.open_switcher())
            .build(k)
            .key("quick-switcher");
    }
    Button::new(label)
        .icon(&icons::SEARCH)
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .help("Quick switcher (Ctrl K)")
        .on_press(|app: &mut App| app.open_switcher())
        .build(k)
        .key("quick-switcher")
}

pub fn switcher(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(switcher) = &app.nav.switcher else {
        return;
    };
    let items = items(app, &switcher.query.text);
    let empty = items.is_empty();
    let at = switcher.at.min(items.len().saturating_sub(1));
    let input = TextInput::new(&switcher.query)
        .width(None)
        .label("Quick switcher")
        .placeholder("Go to a page, Project, Task or terminal…")
        .on_edit(|app: &mut App| &mut app.nav.switcher.get_or_insert_with(Switcher::default).query)
        .on_change(|app: &mut App, tx: &mut Tx| {
            if let Some(switcher) = &mut app.nav.switcher {
                switcher.at = 0;
                tx.scroll_into_view("switcher-item-0");
            }
        })
        .on_key(|app: &mut App, key: &KeyEvent, tx: &mut Tx| match key.key {
            Key::Down => {
                app.switcher_moved(1, tx);
                true
            }
            Key::Up => {
                app.switcher_moved(-1, tx);
                true
            }
            Key::Enter => {
                app.switch_to_chosen(tx);
                true
            }
            _ => false,
        })
        .build(k)
        .key("switcher-input");
    let mut list = col()
        .key("switcher-list")
        .role("listbox")
        .w_full()
        .gap(1.0)
        .max_h(400.0)
        .shrink()
        .min_h(0.0)
        .scroll(rune::ScrollSpec {
            stick_bottom: false,
        });
    let mut group = "";
    for (i, item) in items.into_iter().enumerate() {
        if item.group != group {
            group = item.group;
            list = list.child(
                text(group)
                    .key(format!("switcher-group-{group}"))
                    .font(k.ty.text_xsmall_medium)
                    .color(k.c.text_faint)
                    .px(8.0)
                    .pt(6.0)
                    .a11y_hidden(),
            );
        }
        let chosen = i == at;
        let go = item.go.clone();
        let mut option = row()
            .key(format!("switcher-item-{i}"))
            .role("option")
            .label(format!("{} · {}", item.label, item.detail))
            .checked(chosen)
            .w_full()
            .h(30.0)
            .px(8.0)
            .gap(8.0)
            .radius(6.0)
            .center_y()
            .hover(k.c.hover)
            .on_press_tx(move |app: &mut App, tx: &mut Tx| app.go(go.clone(), tx))
            .children(item.status.map(|s| glyph(s, 14.0, k).a11y_hidden()))
            .child(
                text(item.label)
                    .font(k.ty.ui)
                    .color(k.c.text_strong)
                    .truncate()
                    .grow(1.0)
                    .shrink()
                    .a11y_hidden(),
            )
            .child(
                text(item.detail)
                    .font(k.ty.text_xsmall)
                    .color(k.c.text_faint)
                    .a11y_hidden(),
            );
        if chosen {
            option = option.fill(k.c.pressed);
        }
        list = list.child(option);
    }
    if empty {
        list = list.child(
            text(format!("Nothing matches “{}”", switcher.query.text.trim()))
                .key("switcher-none")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .px(8.0)
                .py(10.0),
        );
    }
    Dialog::new("switcher", "Go to")
        .width(560.0)
        .fit()
        .open(true)
        .close_button(false)
        .child(
            col()
                .w_full()
                .shrink()
                .min_h(0.0)
                .px(12.0)
                .pb(12.0)
                .gap(8.0)
                .child(input)
                .child(list),
        )
        .on_close(|app: &mut App| app.nav.switcher = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}

/// Where you are: the Board, then the Project, then the Task or page, each crumb but the last a
/// way back up.
pub fn breadcrumb(app: &App, k: &Kit) -> El {
    enum Up {
        Board,
        Project(Scope),
        Archived,
        Overview,
    }
    let mut crumbs: Vec<(String, &str, Option<Up>)> = Vec::new();
    let record = (app.nav.page == Page::Board)
        .then_some(app.record.open.as_ref())
        .flatten();
    let project = app.scoped_project().map(|(installation, project)| {
        (
            project.name.clone(),
            Scope {
                installation: installation.to_string(),
                id: project.id.clone(),
            },
        )
    });
    match record {
        Some(record) => {
            crumbs.push(("Board".into(), "crumb-board", Some(Up::Board)));
            match app.record_crumbs() {
                Some((home, name)) => {
                    if app.record_archived().is_some() {
                        crumbs.push(("Archived".into(), "crumb-project", Some(Up::Archived)));
                    } else if let Some((said, scope)) = home {
                        crumbs.push((said, "crumb-project", Some(Up::Project(scope))));
                    }
                    let up = (app.record_tab() != "overview").then_some(Up::Overview);
                    crumbs.push((name, "crumb-task", up));
                }
                None => crumbs.push((
                    record
                        .detail()
                        .map_or_else(|| record.run.clone(), |d| d.title.clone()),
                    "crumb-task",
                    None,
                )),
            }
        }
        None => {
            if let Some((said, scope)) = project {
                crumbs.push(("Board".into(), "crumb-board", Some(Up::Board)));
                let here = app.nav.page == Page::Board;
                crumbs.push((said, "crumb-project", (!here).then_some(Up::Project(scope))));
                if !here {
                    crumbs.push((app.nav.page.title().into(), "crumb-here", None));
                }
            } else {
                crumbs.push((app.nav.page.title().into(), "crumb-here", None));
            }
        }
    }
    let said = crumbs
        .iter()
        .map(|(said, ..)| said.as_str())
        .collect::<Vec<_>>()
        .join(" › ");
    let last = crumbs.len() - 1;
    let mut trail = row()
        .key("breadcrumb")
        .role("navigation")
        .label(said)
        .gap(2.0)
        .center_y()
        .min_w(0.0)
        .shrink();
    for (i, (said, key, up)) in crumbs.into_iter().enumerate() {
        let gives_way = key == "crumb-task"
            || matches!(up, Some(Up::Project(_)))
            || (key == "crumb-project" && up.is_none());
        if i > 0 {
            trail = trail.child(
                text("›")
                    .font(k.ty.text_small)
                    .color(k.c.text_faint)
                    .a11y_hidden(),
            );
        }
        let crumb = text(said)
            .font(if i == last { k.ty.ui_medium } else { k.ty.ui })
            .color(k.c.text_strong)
            .px(6.0);
        let crumb = match up {
            Some(up) => crumb
                .role("button")
                .focusable(true)
                .focus_ring(2.0, 0.0, k.c.border_focus)
                .radius(4.0)
                .hover(k.c.hover)
                .on_press_tx(move |app: &mut App, tx: &mut Tx| match &up {
                    Up::Board => app.open_scope(None, tx),
                    Up::Project(scope) => app.open_scope(Some(scope.clone()), tx),
                    Up::Archived => app.back(),
                    Up::Overview => app.show_overview(),
                }),
            None => crumb,
        };
        let crumb = if gives_way {
            crumb.truncate().min_w(0.0)
        } else {
            crumb
        };
        trail = trail.child(crumb.key(key.to_string()));
    }
    trail
}

fn reach_word(state: &RowState) -> String {
    match state {
        RowState::Live => "reached".into(),
        RowState::Connecting => "connecting".into(),
        RowState::NotLive(lost) => not_live_said(lost).to_lowercase(),
    }
}

fn reach_status(state: &RowState) -> Status {
    match state {
        RowState::Live => Status::Done,
        RowState::Connecting => Status::Running,
        RowState::NotLive(_) => Status::Failed,
    }
}

fn machine_line(row_of: &MachineRow, k: &Kit) -> El {
    let word = reach_word(&row_of.state);
    let route = match &row_of.target {
        None => "this computer".to_string(),
        Some(target) => target.clone(),
    };
    row()
        .key(format!("status-machine-{}", row_of.profile))
        .role("status")
        .label(format!("{}: {word}", row_of.name))
        .w_full()
        .gap(8.0)
        .center_y()
        .child(glyph(reach_status(&row_of.state), 14.0, k).a11y_hidden())
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .a11y_hidden()
                .child(
                    text(row_of.name.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_base),
                )
                .child(
                    text(format!("· {route}"))
                        .font(k.ty.text_small)
                        .color(k.c.text_faint)
                        .truncate()
                        .shrink(),
                ),
        )
        .child(
            text(word)
                .font(k.ty.text_small)
                .color(if row_of.state.is_live() {
                    k.c.text_muted
                } else {
                    status::color(k, Status::Failed.tone())
                })
                .a11y_hidden(),
        )
}

fn window_line(k: &Kit, window: &WindowView) -> El {
    let tone = status::soft(k, window.level.tone()).filter(|_| window.level != Level::Ok);
    let fill = tone.map_or(k.c.icon_muted, |t| t.icon);
    col()
        .key(format!("window-{}", window.key))
        .role("progressbar")
        .label(format!("{}: {}%", window.label, window.percent))
        .w_full()
        .gap(4.0)
        .child(
            row()
                .w_full()
                .a11y_hidden()
                .child(
                    text(window.label.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .shrink()
                        .truncate(),
                )
                .child(
                    text(format!("{}%", window.percent))
                        .font(k.ty.text_small_medium)
                        .color(tone.map_or(k.c.text_base, |t| t.fg)),
                ),
        )
        .child(
            rune::el()
                .h(6.0)
                .w_full()
                .radius(3.0)
                .fill(k.c.layer_03)
                .clip_soft(0.0)
                .a11y_hidden()
                .child(
                    rune::el()
                        .h_full()
                        .w_frac((window.percent as f32 / 100.0).clamp(0.0, 1.0))
                        .radius(3.0)
                        .fill(fill),
                ),
        )
        .children(window.reset.clone().map(|reset| {
            text(reset)
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .a11y_hidden()
        }))
}

/// One button for the Flock and usage: a glyph for each Machine's reach and each account's busiest
/// window, opening a popover with each Machine's reach and each account's windows.
pub fn status_button(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let machines = rows(app);
    let (reached, _) = reach(&machines);
    let entries = app.usage_entries();
    let mut shown = row().gap(6.0).center_y().a11y_hidden();
    let mut dots = row().gap(3.0).center_y();
    for one in &machines {
        let state = reach_status(&one.state);
        dots = dots.child(
            glyph(state, 10.0, k)
                .key(format!("status-dot-{}", one.profile))
                .label(format!("{}: {}", one.name, state.label())),
        );
    }
    shown = shown.child(dots);
    for entry in &entries {
        let (font, color) = match status::soft(k, entry.level.tone()) {
            Some(tone) if entry.level != Level::Ok => (k.ty.ui_medium, tone.fg),
            _ => (k.ty.ui, k.c.text_muted),
        };
        shown = shown.child(
            text(entry.text.clone())
                .key(format!("toolbar-usage-{}", entry.key))
                .font(font)
                .color(color),
        );
    }
    let mut said = format!("Flock: {reached}");
    if !entries.is_empty() {
        let usage: Vec<&str> = entries.iter().map(|e| e.text.as_str()).collect();
        said = format!("{said}. Usage: {}", usage.join(", "));
    }
    let titles: Vec<String> = entries
        .iter()
        .map(|e| format!("{}: {}", e.text, e.title))
        .collect();
    let open = app.nav.status_open;
    let mut button = row()
        .key("status")
        .role("button")
        .label(said)
        .focusable(true)
        .h(28.0)
        .px(10.0)
        .radius(6.0)
        .center_y()
        .hover(k.c.hover)
        .on_press(|app: &mut App| app.nav.status_open = !app.nav.status_open)
        .child(shown);
    if open {
        button = button.fill(k.c.pressed);
    }
    if !titles.is_empty() {
        button = button.help(titles.join("\n"));
    }
    let close = |app: &mut App| app.nav.status_open = false;
    let to = |page: Page| {
        move |app: &mut App| {
            app.nav.status_open = false;
            app.open_page(page);
        }
    };
    let live: Vec<String> = machines
        .iter()
        .filter(|one| one.state.is_live())
        .map(|one| one.profile.clone())
        .collect();
    let usage = usage_page(
        &app.pages.usage.machines,
        &live,
        app.board.now(),
        super::usage::zone(),
    );
    let mut body = col().key("status-detail").w(296.0).gap(10.0).child(
        row()
            .w_full()
            .center_y()
            .child(
                text("Flock")
                    .role("heading")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_strong)
                    .grow(1.0),
            )
            .child(
                Button::new("Machines")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(to(Page::Machines))
                    .build(k)
                    .key("status-machines"),
            ),
    );
    for one in &machines {
        body = body.child(machine_line(one, k));
    }
    for section in &usage.sections {
        body = body.child(Divider::horizontal().build(k)).child(
            col()
                .key(format!("status-account-{}", section.key))
                .role("group")
                .label(section.title.clone())
                .w_full()
                .gap(8.0)
                .child(
                    text(section.title.clone())
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong)
                        .truncate()
                        .a11y_hidden(),
                )
                .children(section.windows.iter().map(|window| window_line(k, window))),
        );
    }
    body = body.child(
        Button::new("Open Usage")
            .variant(ButtonVariant::Outline)
            .control_size(ControlSize::Small)
            .on_press(to(Page::Usage))
            .build(k)
            .key("status-usage"),
    );
    Popover::new("status-popover")
        .label("Flock and usage")
        .trigger(button)
        .open(open)
        .on_close(close)
        .child(body)
        .build(k, layer)
}

/// The notifications Desktop posted this session, newest first, with a dot while some are unseen.
pub fn bell(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let bell = &app.nav.bell;
    let mut trigger = row()
        .key("bell")
        .role("button")
        .label(if bell.unseen {
            "Notifications, some unseen"
        } else {
            "Notifications"
        })
        .help("Notifications")
        .focusable(true)
        .w(28.0)
        .h(28.0)
        .radius(6.0)
        .center()
        .hover(k.c.hover)
        .on_press(App::toggle_bell)
        .child(
            rune::icon(&icons::BELL, 14.0)
                .color(k.c.icon_muted)
                .a11y_hidden(),
        )
        .children(bell.unseen.then(|| {
            rune::el()
                .key("bell-unseen")
                .w(6.0)
                .h(6.0)
                .radius(3.0)
                .fill(status::color(k, Status::Ask.tone()))
                .a11y_hidden()
        }));
    if bell.open {
        trigger = trigger.fill(k.c.pressed);
    }
    let now = app.board.now();
    let mut list = col().key("bell-list").role("list").w_full().gap(2.0);
    for (i, (notice, at)) in bell.posted.iter().rev().enumerate() {
        list = list.child(
            row()
                .key(format!("bell-item-{i}"))
                .role("listitem")
                .label(format!("{}: {}", notice.title, notice.body))
                .w_full()
                .gap(8.0)
                .px(8.0)
                .py(8.0)
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .gap(2.0)
                        .a11y_hidden()
                        .child(
                            text(notice.title.clone())
                                .font(k.ty.ui_medium)
                                .color(k.c.text_strong)
                                .truncate()
                                .w_full(),
                        )
                        .child(
                            text(notice.body.clone())
                                .font(k.ty.text_small)
                                .color(k.c.text_muted)
                                .wrap()
                                .w_full(),
                        ),
                )
                .child(
                    text(crate::board::model::ago_short(*at, now))
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .a11y_hidden(),
                ),
        );
    }
    if bell.posted.is_empty() {
        list = list.child(
            text("Nothing has been posted since Desktop started.")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .wrap()
                .w_full()
                .px(8.0)
                .py(8.0),
        );
    }
    let body = col()
        .w(296.0)
        .shrink()
        .min_h(0.0)
        .gap(4.0)
        .child(
            row()
                .w_full()
                .center_y()
                .px(8.0)
                .child(
                    text("Notifications")
                        .role("heading")
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong)
                        .grow(1.0),
                )
                .child(
                    Button::new("Choose what notifies")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(App::choose_what_notifies)
                        .build(k)
                        .key("bell-choose"),
                ),
        )
        .child(rune_kit::popover::fit_scroll(list));
    Popover::new("bell-popover")
        .label("Notifications")
        .placement(rune_kit::Placement::BottomEnd)
        .trigger(trigger)
        .open(bell.open)
        .on_close(|app: &mut App| app.nav.bell.open = false)
        .child(body)
        .build(k, layer)
}

/// Shows or hides the chat, with the count of decisions that wait.
pub fn chat_toggle(app: &App, k: &Kit) -> El {
    let waiting = app.decisions_waiting();
    let mut said = if app.chat.popped {
        "Show the chat's window"
    } else if app.nav.chat.is_open() {
        "Hide the chat"
    } else {
        "Show the chat"
    }
    .to_string();
    if waiting > 0 {
        let (noun, verb) = if waiting == 1 {
            ("decision", "waits")
        } else {
            ("decisions", "wait")
        };
        said = format!("{said}; {waiting} {noun} {verb}");
    }
    let open = app.nav.chat.is_open() && !app.chat.popped;
    let mut toggle = row()
        .key("open-chat")
        .role("button")
        .label(said)
        .checked(open)
        .focusable(true)
        .h(28.0)
        .px(10.0)
        .gap(6.0)
        .radius(6.0)
        .center_y()
        .hover(k.c.hover)
        .help("Open or close the chat")
        .on_press(|app: &mut App| app.toggle_chat())
        .child(
            rune::icon(&icons::CHAT, 14.0)
                .color(k.c.icon_muted)
                .a11y_hidden(),
        )
        .child(
            text("Chat")
                .font(k.ty.ui)
                .color(k.c.text_base)
                .a11y_hidden(),
        )
        .children((waiting > 0).then(|| {
            let tone = status::soft(k, Status::Ask.tone());
            text(waiting.to_string())
                .key("chat-decisions")
                .font(k.ty.text_xsmall_medium)
                .color(tone.map_or(k.c.text_strong, |t| t.fg))
                .px(5.0)
                .radius(8.0)
                .fill(tone.map_or(k.c.layer_03, |t| t.bg))
                .a11y_hidden()
        }));
    if open {
        toggle = toggle.fill(k.c.pressed);
    }
    toggle
}
