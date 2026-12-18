//! The window's frame: the sidebar that picks a page, the page under its toolbar, and the
//! Flock chat as the trailing pane.

mod files;
pub mod panes;
pub mod send;
pub mod titlebar;
mod usage;

pub use files::shell_quoted;
pub use usage::{UsageEntry, usage_due, usage_entries};

use crate::board::model::{
    Ordered, ProjectRow, Scope, needs_by_project, needs_you, project_rows, scoped, sort_board,
};
use crate::board::{MovedCard, Target};
use crate::calls::CallError;
use crate::{App, board_pane, chat_pane_in, icons, pages};
use collie_desktop_chat::chat::{Background, Listed};
use collie_desktop_protocol::generated::{About, Id, Scope as ChatScope, State, Suggestion, Task};
use collie_desktop_terminal::view::Keyed;
use rune::{Cx, El, Icon, Tx, col, el, row, text};
use rune_kit::shell::{PaneState, Sidebar, SidebarHeader, SidebarRow, SplitView, Toolbar};
use rune_kit::{Button, ButtonVariant, ControlSize, Divider, IconButton, IconButtonVariant, Kit};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Board,
    Unsorted,
    Workflows,
    Machines,
    Schedules,
    Usage,
    Artefacts,
    Guidance,
    Archived,
    Settings,
    /// A Project's own page, opened from its board's toolbar.
    About,
    /// A suggested Project's page, opened from its sidebar row.
    Suggested,
    /// A Project's backlog, a tab of its page.
    Backlog,
    /// A Project's Project Manager, a tab of its page while its host serves one.
    Manager,
    /// A Project's shared branches, a tab of its page.
    SharedBranches,
}

impl Page {
    pub const ALL: [Page; 10] = [
        Page::Board,
        Page::Unsorted,
        Page::Workflows,
        Page::Machines,
        Page::Schedules,
        Page::Usage,
        Page::Artefacts,
        Page::Guidance,
        Page::Archived,
        Page::Settings,
    ];

    pub fn title(self) -> &'static str {
        match self {
            Page::Board => "Board",
            Page::Unsorted => "Unsorted",
            Page::Suggested => "Suggested Project",
            Page::Workflows => "Workflows",
            Page::Machines => "Machines",
            Page::Schedules => "Schedules",
            Page::Usage => "Usage",
            Page::Artefacts => "Artefacts",
            Page::Guidance => "Guidance",
            Page::Archived => "Archived",
            Page::Settings => "Settings",
            Page::About => "About",
            Page::Backlog => "Backlog",
            Page::Manager => "Project Manager",
            Page::SharedBranches => "Shared branches",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Page::Board => "nav-board",
            Page::Unsorted => "nav-unsorted",
            Page::Suggested => "nav-suggested",
            Page::Workflows => "nav-workflows",
            Page::Machines => "nav-machines",
            Page::Schedules => "nav-schedules",
            Page::Usage => "nav-usage",
            Page::Artefacts => "nav-artefacts",
            Page::Guidance => "nav-guidance",
            Page::Archived => "nav-archived",
            Page::Settings => "nav-settings",
            Page::About => "nav-about",
            Page::Backlog => "nav-backlog",
            Page::Manager => "nav-manager",
            Page::SharedBranches => "nav-shared",
        }
    }

    fn icon(self) -> &'static Icon {
        match self {
            Page::Board => &icons::BOARD,
            Page::Unsorted | Page::Suggested => &icons::FOLDER,
            Page::Workflows => &icons::WORKFLOWS,
            Page::Machines => &icons::MACHINES,
            Page::Schedules => &icons::SCHEDULES,
            Page::Usage => &icons::USAGE,
            Page::Artefacts => &icons::ARTEFACTS,
            Page::Guidance => &icons::GUIDANCE,
            Page::Archived => &icons::ARCHIVE,
            Page::Settings => &icons::SETTINGS,
            Page::About => &icons::INFO,
            Page::Backlog | Page::SharedBranches => &icons::INFO,
            Page::Manager => &icons::TERMINAL,
        }
    }
}

/// Below this window width the sidebar folds to its rail until the toggle says otherwise.
const RAIL_BELOW: f32 = 1300.0;
const RAIL_WIDTH: f32 = 52.0;
const CHAT_MIN: f32 = 320.0;
const CHAT_MAX: f32 = 820.0;
/// The window the chat leaves to the sidebar and the board: 224 and stable's `boardMin`, 480.
const CHAT_BESIDE: f32 = 224.0 + 480.0;
const SIDEBAR_MIN: f32 = 168.0;
const SIDEBAR_MAX: f32 = 360.0;
/// What the default sidebar and the narrowest chat leave the board in a 720-point window.
const BOARD_LEAST: f32 = 720.0 - 224.0 - CHAT_MIN;

/// The chat's width is the window's, not a scope's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScopeView {
    pub following: bool,
    pub chat_open: bool,
}
pub struct Nav {
    pub page: Page,
    /// The Project the board and its chat are scoped to; none is the whole Flock.
    pub scope: Option<Scope>,
    /// Each scope's own view, by `Scope::key`; `""` is the Flock's.
    pub views: Ordered<ScopeView>,
    /// Where each scope's board was scrolled to, recorded as it scrolls.
    pub scroll: std::rc::Rc<std::cell::RefCell<std::collections::HashMap<String, f32>>>,
    pub sidebar: PaneState,
    /// The sidebar folded to its icons.
    pub rail_pane: PaneState,
    /// Rail or full sidebar as the toggle last chose; until then the window's width decides.
    pub rail: Option<bool>,
    /// The window's width, once laid out.
    pub window: Option<f32>,
    pub page_width: Option<f32>,
    /// The Flock chat's pane, open beside the board until closed or popped out.
    pub chat: PaneState,
    /// The chat's width as settings hold it, once they have been read.
    pub chat_saved: Option<f32>,
    /// When each Machine was last asked for its Usage (epoch ms).
    pub usage_asked: Option<f64>,
    /// The Machines live when Usage was last asked for.
    pub usage_asked_of: Vec<String>,
    /// Brings the chat's own window to the front while the chat is popped out of this one.
    pub chat_window: Option<Box<dyn Fn()>>,
    /// The page Back returns to from a record opened there.
    pub returns_to: Option<Page>,
    /// The suggestion the Suggested page shows: its installation and key.
    pub suggested: Option<(String, String)>,
    pub switcher: Option<titlebar::Switcher>,
    /// The status button's popover is open.
    pub status_open: bool,
    pub bell: titlebar::Bell,
}

fn default_chat() -> PaneState {
    let mut chat = PaneState::new(440.0).range(CHAT_MIN, CHAT_MAX);
    chat.set_open(false);
    chat
}
impl Default for Nav {
    fn default() -> Self {
        Nav {
            page: Page::Board,
            scope: None,
            views: Ordered::default(),
            scroll: std::rc::Rc::new(std::cell::RefCell::new(std::collections::HashMap::new())),
            sidebar: PaneState::new(224.0).range(SIDEBAR_MIN, SIDEBAR_MAX),
            rail_pane: PaneState::new(RAIL_WIDTH).range(RAIL_WIDTH, RAIL_WIDTH),
            rail: None,
            window: None,
            page_width: None,
            chat: default_chat(),
            chat_saved: None,
            usage_asked: None,
            usage_asked_of: Vec::new(),
            chat_window: None,
            returns_to: None,
            suggested: None,
            switcher: None,
            status_open: false,
            bell: titlebar::Bell::default(),
        }
    }
}

impl App {
    /// The key of the scope the board is in: `""` for the whole Flock.
    pub fn view_key(&self) -> String {
        self.nav.scope.as_ref().map(Scope::key).unwrap_or_default()
    }
    fn view_of(&self) -> ScopeView {
        self.nav
            .views
            .get(&self.view_key())
            .copied()
            .unwrap_or(ScopeView {
                following: false,
                chat_open: self
                    .chat
                    .settings
                    .as_ref()
                    .and_then(|s| s.chat_open)
                    .unwrap_or(false),
            })
    }
    pub fn following(&self) -> bool {
        self.view_of().following
    }
    /// Follows Tasks only, or every Task of the scope again.
    pub fn toggle_following(&mut self) {
        let key = self.view_key();
        let mut view = self.view_of();
        view.following = !view.following;
        view.chat_open = self.nav.chat.is_open();
        self.nav.views.set(&key, view);
    }
    /// Scopes the board and its chat to `scope`, keeping what the one left had and restoring
    /// what the one entered had: its Following, its chat's openness, and where its board was scrolled.
    pub fn open_scope(&mut self, scope: Option<Scope>, tx: &mut Tx) {
        self.enter_scope(scope);
        let scroll = self
            .nav
            .scroll
            .borrow()
            .get(&self.view_key())
            .copied()
            .unwrap_or(0.0);
        tx.scroll_to_y("board-scroll", scroll);
    }
    /// Opens a scope's board as `open_scope` does, leaving its scroll where it is.
    pub(crate) fn enter_scope(&mut self, scope: Option<Scope>) {
        // WARNING: an open record and its pane belong to the scope left; its Run carries on.
        self.back();
        self.give_back_manager();
        let leaving = self.view_key();
        let mut left = self.view_of();
        left.chat_open = self.nav.chat.is_open();
        self.nav.views.set(&leaving, left);
        if self.nav.scope != scope {
            self.forget_ask();
        }
        self.nav.scope = scope;
        self.nav.page = Page::Board;
        self.nav.returns_to = None;
        self.nav.chat.set_open(self.view_of().chat_open);
        self.chat_to_board();
        self.read_rail();
    }
    /// Shows the board's own chat: its Project's, or the Flock's.
    pub(crate) fn chat_to_board(&mut self) {
        let served = self
            .nav
            .scope
            .as_ref()
            .filter(|scope| self.manager_face(scope).is_none());
        let chat_scope = served.map(|scope| ChatScope {
            installation: scope.installation.clone(),
            id: scope.id.clone(),
            kind: None,
        });
        let name = chat_scope
            .as_ref()
            .and_then(|_| self.scoped_project())
            .map(|(_, project)| project.name.clone());
        collie_desktop_chat::chat::scope_to(self, chat_scope, name);
    }
    /// This computer's Machine: the one no route names a target for.
    pub fn local_installation(&self) -> Option<&str> {
        self.machines
            .iter()
            .find(|shown| shown.machine.target.is_none())
            .map(|shown| shown.machine.installation.as_str())
    }
    pub fn scoped_project(&self) -> Option<(&str, &collie_desktop_protocol::generated::Project)> {
        self.project_of(self.nav.scope.as_ref()?)
    }
    pub fn project_of(
        &self,
        scope: &Scope,
    ) -> Option<(&str, &collie_desktop_protocol::generated::Project)> {
        self.machines.iter().find_map(|shown| {
            if shown.machine.installation != scope.installation {
                return None;
            }
            shown
                .projects
                .iter()
                .find(|project| project.id == scope.id)
                .map(|project| (shown.machine.installation.as_str(), project))
        })
    }
    pub fn title(&self) -> String {
        let guidance = self.pages.guidance.project.as_ref();
        match (self.nav.page, self.scoped_project()) {
            (Page::Board, Some((_, project))) => project.name.clone(),
            (Page::Guidance, _) => match guidance.and_then(|scope| self.project_of(scope)) {
                Some((_, project)) => format!("{} {}", project.name, self.nav.page.title()),
                None => self.nav.page.title().to_string(),
            },
            (
                Page::About | Page::Backlog | Page::SharedBranches | Page::Manager,
                Some((_, project)),
            ) => {
                format!("{} {}", project.name, self.nav.page.title())
            }
            (page, _) => page.title().to_string(),
        }
    }
    /// Opens `project`'s Guidance, the board and its chat scoped to it.
    pub fn open_guidance(&mut self, project: Scope, tx: &mut Tx) {
        self.open_scope(Some(project.clone()), tx);
        self.open_page(Page::Guidance);
        self.pages.guidance.project = Some(project);
    }
    /// Shows `page`; the Board shows the board itself, leaving any open Run.
    pub fn open_page(&mut self, page: Page) {
        if page == Page::Board {
            self.back();
        }
        if page != Page::Manager {
            self.give_back_manager();
        }
        self.nav.returns_to = None;
        self.nav.page = page;
        match page {
            Page::Board | Page::Unsorted | Page::Suggested => {}
            Page::Backlog => pages::backlog::Backlog::opened(self),
            Page::SharedBranches => pages::shared_branches::SharedBranches::opened(self),
            Page::Workflows => pages::workflows::Workflows::opened(self),
            Page::Machines => pages::machines::Machines::opened(self),
            Page::Schedules => pages::schedules::Schedules::opened(self),
            Page::Usage => pages::usage::Usage::opened(self),
            Page::Artefacts => pages::artefacts::Artefacts::opened(self),
            Page::Guidance => pages::guidance::Guidance::opened(self),
            Page::Archived => pages::archived::Archived::opened(self),
            Page::Settings => pages::settings::Settings::opened(self),
            Page::About => pages::about::About::opened(self),
            Page::Manager => pages::manager::Manager::opened(self),
        }
    }

    pub fn open_connection(&mut self, id: Id) {
        self.open_page(Page::Settings);
        let page = &mut self.pages.settings;
        page.query.clear();
        page.only_set = false;
        page.section = "Connections".into();
        page.opened = Some(id);
        page.reveal = Some("Connections");
    }

    /// Shows or hides the chat beside the board; while it is in its own window, brings that
    /// window forward instead.
    pub fn rail(&self) -> bool {
        self.nav
            .rail
            .unwrap_or_else(|| self.nav.window.is_some_and(|w| w < RAIL_BELOW))
    }

    /// The rail as a window `width` wide draws it, before a layout has reported that width.
    pub fn rail_at(&self, width: f32) -> bool {
        self.nav.rail.unwrap_or(width < RAIL_BELOW)
    }

    pub fn toggle_rail(&mut self) {
        self.nav.rail = Some(!self.rail());
    }

    pub fn toggle_chat(&mut self) {
        if self.chat.popped {
            if let Some(front) = &self.nav.chat_window {
                front();
            }
            return;
        }
        self.nav.chat.toggle();
        if let Some(core) = &self.core {
            core.request(
                "setSettings",
                json!({ "chatOpen": self.nav.chat.is_open() }),
                |_: &mut App, _: Result<Value, CallError>| {},
            );
        }
    }

    /// Keeps the chat to what a `window` points wide leaves the board, as `chatWidthMax` in
    /// `desktop/src/shared/chat-width.ts` does; the width the human chose comes back as it widens.
    pub fn fit_chat(&mut self, window: f32) {
        let max = (window - CHAT_BESIDE).clamp(CHAT_MIN, CHAT_MAX);
        if max == self.nav.chat.max_width() || self.nav.chat.is_resizing() {
            return;
        }
        self.nav.chat = self.nav.chat.range(CHAT_MIN, max);
        if let Some(chosen) = self.nav.chat_saved {
            self.nav.chat.set_width(chosen);
        }
    }

    /// Keeps the sidebar narrow enough to leave the page `BOARD_LEAST`, from the `page` width
    /// it was laid out at, so the chat opening or the window narrowing both narrow it.
    pub fn fit_sidebar(&mut self, page: f32) {
        self.nav.page_width = Some(page);
        let max =
            (page + self.nav.sidebar.shown_width() - BOARD_LEAST).clamp(SIDEBAR_MIN, SIDEBAR_MAX);
        if max == self.nav.sidebar.max_width() || self.nav.sidebar.is_resizing() {
            return;
        }
        let width = self.nav.sidebar.width();
        self.nav.sidebar = self.nav.sidebar.range(SIDEBAR_MIN, max);
        self.nav.sidebar.set_width(width);
    }

    /// Gives the chat what its status line counts in the board's scope; whether that changed.
    pub fn keep_chat_background(&mut self) -> bool {
        let mut placed = scoped(&self.machines, self.nav.scope.as_ref(), false);
        sort_board(&mut placed);
        let listed = |wanted: fn(&Task) -> bool| -> Vec<Listed> {
            placed
                .iter()
                .filter(|p| wanted(p.task))
                .map(|p| Listed {
                    key: p.key.clone(),
                    about: About {
                        machine: p.machine.clone(),
                        task: p.task.id.clone(),
                        run: p.task.run.clone(),
                        name: p.task.name.clone(),
                    },
                    title: p.task.name.clone(),
                })
                .collect()
        };
        let now = Background {
            working: listed(|task| {
                task.queued != Some(true) && matches!(task.state, State::Active | State::Quiet)
            }),
            waiting: listed(needs_you),
        };
        if now == self.chat.background {
            return false;
        }
        if let Some(tell) = &self.chat.tell_background {
            tell(now.clone());
        }
        self.chat.background = now;
        true
    }

    /// Takes the chat's saved width and whether its dock was open once settings are read, then
    /// saves each width a drag leaves it at.
    pub fn keep_chat_width(&mut self) {
        let Some(settings) = &self.chat.settings else {
            return;
        };
        let Some(saved) = self.nav.chat_saved else {
            self.nav.chat.set_open(settings.chat_open.unwrap_or(false));
            if let Some(width) = settings.chat_width {
                self.nav.chat.set_width(width as f32);
            }
            let chosen = settings.chat_width.map(|w| w as f32);
            self.nav.chat_saved = Some(chosen.unwrap_or(self.nav.chat.width()));
            return;
        };
        let width = self.nav.chat.width();
        let drawn = saved
            .round()
            .clamp(self.nav.chat.min_width(), self.nav.chat.max_width());
        // A width the window narrowed is drawn, not chosen.
        if self.nav.chat.is_resizing() || width == saved || width == drawn {
            return;
        }
        self.nav.chat_saved = Some(width);
        if let Some(core) = &self.core {
            core.request(
                "setSettings",
                json!({ "chatWidth": width }),
                |_: &mut App, _: Result<Value, CallError>| {},
            );
        }
    }
}

type Select = std::rc::Rc<dyn Fn(&mut App, &mut Tx)>;

/// One row of the sidebar, drawn in full or on its rail with the same name and count.
struct Entry {
    key: String,
    name: String,
    icon: Option<&'static Icon>,
    detail: Option<String>,
    badge: Option<String>,
    selected: bool,
    select: Select,
    takes: Option<Option<Target>>,
    /// Drawn with a dashed swatch: a Project only suggested.
    dashed: bool,
    manager: Option<(String, collie_desktop_protocol::generated::ProjectManager)>,
}

fn dashed_swatch(size: f32, ink: rune::Color) -> El {
    el().a11y_hidden()
        .size(size, size)
        .radius(3.0)
        .border(1.5, ink)
        .border_dash(2.0, 2.0)
}

/// A row that takes a dragged card, where it has a place for one.
fn taking(takes: Option<Option<Target>>, row: El) -> El {
    let Some(target) = takes else {
        return row;
    };
    row.on_payload_drop_as(move |app: &mut App, card: &MovedCard, _, _| {
        app.drop_card(&card.0, target.clone())
    })
}

impl Entry {
    fn full(self, k: &Kit) -> El {
        let takes = self.takes.clone();
        let select = self.select;
        let mut row = SidebarRow::new(self.name).selected(self.selected);
        row = match self.icon {
            Some(icon) => row.icon(icon),
            None => row.depth(1),
        };
        if self.dashed {
            row = row.avatar(dashed_swatch(12.0, k.c.text_faint));
        }
        if let Some(detail) = self.detail {
            row = row.detail(detail);
        }
        if let Some(badge) = self.badge {
            row = row.badge(badge);
        }
        if let Some((key, face)) = &self.manager {
            row = row.trailing(pages::manager::manager_glyph(k, face, 14.0).key(key.clone()));
        }
        let row = row
            .on_select(move |app: &mut App, tx: &mut Tx| select(app, tx))
            .build(k)
            .key(self.key);
        taking(takes, row)
    }

    fn rail(self, k: &Kit) -> El {
        let manager = self
            .manager
            .as_ref()
            .map(|(_, face)| pages::manager::manager_said(face));
        let said: Vec<String> = [self.detail, self.badge.clone(), manager]
            .into_iter()
            .flatten()
            .collect();
        let ink = if self.selected {
            k.c.icon_base
        } else {
            k.c.icon_muted
        };
        let lead = match self.icon {
            Some(icon) => rune::icon(icon, 16.0).color(ink),
            None if self.dashed => dashed_swatch(16.0, ink),
            None => el()
                .size(18.0, 18.0)
                .radius(4.0)
                .fill(k.c.layer_03)
                .center()
                .child(
                    text(
                        self.name
                            .chars()
                            .next()
                            .map(String::from)
                            .unwrap_or_default(),
                    )
                    .font(k.ty.small_medium)
                    .color(ink),
                ),
        };
        let lead = match self.badge.filter(|_| !self.dashed) {
            Some(badge) => col().items_center().child(lead).child(
                text(badge)
                    .key(format!("{}-badge", self.key))
                    .font(k.ty.small_medium.lh(12.0))
                    .color(k.c.text_muted),
            ),
            None => lead,
        };
        let select = self.select;
        let takes = self.takes;
        let mut rail = row()
            .key(self.key.clone())
            .role("listitem")
            .label(self.name.clone())
            .description(said.join(", "))
            .help(self.name)
            .w_full()
            .h(32.0)
            .center()
            .radius(k.radius.md)
            .focusable(true)
            .focus_selected(self.selected)
            .on_press_tx(move |app: &mut App, tx: &mut Tx| select(app, tx))
            .child(lead.a11y_hidden())
            .children(self.manager.map(|(key, face)| {
                pages::manager::manager_glyph(k, &face, 8.0)
                    .key(key)
                    .absolute(27.0, 23.0)
            }));
        rail = k.interactive(rail);
        if self.selected {
            rail = rail.fill(k.c.pressed);
        }
        taking(takes, rail)
    }
}

fn project_entry(
    app: &App,
    row: &ProjectRow<'_>,
    needs: &std::collections::HashMap<Scope, usize>,
) -> Entry {
    let scope = row.scope();
    let needs = needs.get(&scope).copied().unwrap_or(0);
    Entry {
        key: row.key(),
        name: row.project.name.clone(),
        icon: None,
        // WARNING: a Machine is only worth naming where the Flock has more than one.
        detail: (app.machines.len() > 1)
            .then(|| machine_of(app, row.installation).map(str::to_string))
            .flatten(),
        badge: (needs > 0).then(|| needs.to_string()),
        selected: app.nav.scope.as_ref() == Some(&scope),
        takes: (!row.project.archived).then(|| {
            Some(Target {
                installation: row.installation.to_string(),
                id: row.project.id.clone(),
                name: row.project.name.clone(),
            })
        }),
        manager: app.manager_face(&scope).map(|face| {
            (
                format!("manager-glyph-{}-{}", scope.installation, scope.id),
                face.clone(),
            )
        }),
        select: std::rc::Rc::new(move |app: &mut App, tx: &mut Tx| {
            app.open_scope(Some(scope.clone()), tx)
        }),
        dashed: false,
    }
}
fn suggested_entry(app: &App, installation: &str, suggestion: &Suggestion) -> Entry {
    let open = (installation.to_string(), suggestion.key.clone());
    Entry {
        key: format!("suggested-{installation}-{}", suggestion.key),
        name: suggestion.name.clone(),
        icon: None,
        detail: None,
        badge: Some("suggested".into()),
        selected: app.nav.page == Page::Suggested && app.nav.suggested.as_ref() == Some(&open),
        takes: None,
        select: std::rc::Rc::new(move |app: &mut App, tx: &mut Tx| {
            app.open_suggestion(open.clone(), tx)
        }),
        dashed: true,
        manager: None,
    }
}
fn machine_of<'a>(app: &'a App, installation: &str) -> Option<&'a str> {
    app.machines
        .iter()
        .find(|shown| shown.machine.installation == installation)
        .map(|shown| shown.machine.name.as_str())
}
/// What the board's toolbar offers of the scope it is in; a Project's own actions are on its page.
fn project_controls(app: &App, k: &Kit, fit: &titlebar::Fit) -> Vec<El> {
    let disabled = app.local_installation().is_none();
    if fit.new_project_icon {
        return vec![
            IconButton::new(&icons::FOLDER)
                .label("New Project")
                .variant(IconButtonVariant::Ghost)
                .disabled(disabled)
                .help("Create a Project on this computer")
                .on_press(|app: &mut App| app.new_project())
                .build(k)
                .key("new-project"),
        ];
    }
    vec![
        Button::new("New Project")
            .icon(&icons::PLUS)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .disabled(disabled)
            .help("Create a Project on this computer")
            .on_press(|app: &mut App| app.new_project())
            .build(k)
            .key("new-project"),
    ]
}
fn nav_entry(app: &App, page: Page) -> Entry {
    // The Board row counts the Tasks that need the human.
    let needs = match page {
        Page::Board => app.placed().iter().filter(|p| needs_you(p.task)).count(),
        Page::Unsorted => app.unsorted_count(),
        _ => 0,
    };
    let badge = match page {
        Page::Settings if !app.board.flock.alerts.is_empty() => Some("!".to_string()),
        _ => (needs > 0).then(|| needs.to_string()),
    };
    Entry {
        key: page.key().to_string(),
        name: page.title().to_string(),
        icon: Some(page.icon()),
        detail: None,
        badge,
        selected: app.nav.page == page,
        takes: (page == Page::Unsorted).then_some(None),
        dashed: false,
        manager: None,
        select: std::rc::Rc::new(move |app: &mut App, tx: &mut Tx| {
            // WARNING: the Board is the whole Flock, so choosing it leaves whatever Project was open.
            if page == Page::Board {
                app.open_scope(None, tx);
                return;
            }
            app.open_page(page);
        }),
    }
}

/// Board, the Projects, the Flock's pages and the Playbook's, then the update and Settings at
/// the foot; on the rail each row keeps its name and count for the keyboard and screen readers.
fn sidebar(app: &App, k: &Kit, side: &Kit, rail: bool, layer: &mut Vec<El>) -> El {
    let draw = |entry: Entry| {
        if rail {
            entry.rail(side)
        } else {
            entry.full(side)
        }
    };
    let group = |key: &'static str, title: &'static str| {
        let group = col().key(key).role("group").label(title).w_full();
        if rail {
            group.py(4.0).child(Divider::horizontal().build(side))
        } else {
            group.child(SidebarHeader::new(title).build(side))
        }
    };
    let mut sidebar = Sidebar::new()
        .label("Pages")
        .row_gap(1.0)
        .header(signature(app, k, rail))
        .child(draw(nav_entry(app, Page::Board)))
        .child(draw(nav_entry(app, Page::Unsorted)));
    // WARNING: the rows are the list's own children, so the arrows reach them: only the heading
    // is grouped, which is what keeps two headings from sharing a sibling key.
    let (live, archived) = project_rows(&app.machines);
    let needs = needs_by_project(&app.machines);
    sidebar = sidebar.child(group("projects", "Projects"));
    for row in &live {
        sidebar = sidebar.child(draw(project_entry(app, row, &needs)));
    }
    for (installation, suggestion) in crate::board::model::suggestions(&app.machines) {
        sidebar = sidebar.child(draw(suggested_entry(app, installation, suggestion)));
    }
    if !archived.is_empty() {
        sidebar = sidebar.child(group("projects-archive", "Archive"));
        for row in &archived {
            sidebar = sidebar.child(draw(project_entry(app, row, &needs)));
        }
    }
    sidebar = sidebar.child(draw(nav_entry(app, Page::Archived)));
    for (key, title, pages) in [
        (
            "flock",
            "Flock",
            &[Page::Machines, Page::Schedules, Page::Usage][..],
        ),
        (
            "playbook",
            "Playbook",
            &[Page::Workflows, Page::Guidance, Page::Artefacts],
        ),
    ] {
        sidebar = sidebar.child(group(key, title));
        for &page in pages {
            sidebar = sidebar.child(draw(nav_entry(app, page)));
        }
    }
    if let Some(update) = crate::updates::foot(app, k, rail, layer) {
        sidebar = sidebar.footer(update);
    }
    sidebar
        .footer(draw(nav_entry(app, Page::Settings)))
        .build(side)
}

/// Folds the sidebar to its rail or unfolds it, whatever the window's width.
fn rail_toggle(rail: bool, k: &Kit) -> El {
    IconButton::new(&icons::SIDEBAR)
        .label(if rail {
            "Show the sidebar"
        } else {
            "Fold the sidebar"
        })
        .on_press(|app: &mut App| app.toggle_rail())
        .build(k)
        .key("sidebar-toggle")
}

/// Collie's mark and name over the pages.
fn signature(app: &App, k: &Kit, rail: bool) -> El {
    let mark = row()
        .key("signature")
        .a11y_hidden()
        .gap(8.0)
        .center_y()
        .pb(6.0)
        .child(collie_desktop_theme::mark(&app.chat.logo, 24.0));
    if rail {
        return mark.w_full().center();
    }
    mark.px(8.0)
        .child(text("collie").font(k.ty.body_medium).color(k.c.text_strong))
}

fn page_pane(app: &App, k: &Kit, layer: &mut Vec<El>, cx: &Cx<App>) -> El {
    let page = page_of(app, k, layer, cx);
    if app.nav.page != Page::Board && pages::project::shown(app).is_some() {
        crate::board::dialog(app, k, layer);
    } else if app.nav.page != Page::Board {
        crate::board::new_task::form(app, k, layer);
    }
    pages::project::view(app, k, layer, page)
}

const MANAGER_FOLDS: f32 = 1440.0;

fn beside_rail(app: &App, k: &Kit, layer: &mut Vec<El>, width: f32) -> El {
    let board = board_pane(app, k, layer);
    let served = app
        .nav
        .scope
        .as_ref()
        .filter(|_| app.record.open.is_none())
        .and_then(|scope| Some((scope, app.manager_face(scope)?)));
    let Some((scope, face)) = served else {
        return board;
    };
    let narrow = width < MANAGER_FOLDS;
    let rail = col()
        .px(24.0)
        .pt(16.0)
        .child(pages::manager::rail(app, k, scope, face, narrow, layer));
    let board = col().grow(1.0).shrink().min_h(0.0).child(board);
    let (shelf, first, second) = if narrow {
        (col(), rail.w_full(), board)
    } else {
        (row(), board, rail.self_start())
    };
    shelf
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(first)
        .child(second)
}
fn page_of(app: &App, k: &Kit, layer: &mut Vec<El>, cx: &Cx<App>) -> El {
    match app.nav.page {
        Page::Board => beside_rail(app, k, layer, cx.window_size().0),
        Page::Unsorted => crate::board::view::unsorted(app, k, layer),
        Page::Workflows => pages::workflows::view(app, k, layer, cx.window_size().0),
        Page::Machines => pages::machines::view(app, k, layer),
        Page::Schedules => pages::schedules::view(app, k, layer),
        Page::Usage => pages::usage::view(app, k, layer),
        Page::Artefacts => pages::artefacts::view(app, k, layer),
        Page::Guidance => pages::guidance::view(app, k, layer),
        Page::Archived => pages::archived::view(app, k, layer),
        Page::Settings => pages::settings::view(app, k, layer),
        Page::About => pages::about::view(app, k, layer),
        Page::Suggested => pages::suggested::view(app, k, layer),
        Page::Backlog => pages::backlog::view(app, k, layer),
        Page::Manager => pages::manager::view(app, k, layer),
        Page::SharedBranches => pages::shared_branches::view(app, k, layer),
    }
}

struct AlertGroup {
    id: Id,
    machines: Vec<String>,
    details: Vec<String>,
    fixes: Vec<String>,
}

fn alert_groups(app: &App) -> Vec<AlertGroup> {
    let mut groups: Vec<AlertGroup> = Vec::new();
    for (profile, alerts) in app.board.flock.alerts.iter() {
        let machine = app
            .machines
            .iter()
            .find(|shown| shown.machine.profile == profile)
            .map(|shown| shown.machine.name.clone())
            .or_else(|| {
                app.board
                    .flock
                    .routes
                    .get(profile)
                    .map(|known| known.name.clone())
            })
            .unwrap_or_else(|| profile.to_string());
        for alert in alerts {
            let group = match groups.iter_mut().find(|group| group.id == alert.id) {
                Some(group) => group,
                None => {
                    groups.push(AlertGroup {
                        id: alert.id.clone(),
                        machines: Vec::new(),
                        details: Vec::new(),
                        fixes: Vec::new(),
                    });
                    groups.last_mut().unwrap()
                }
            };
            if !group.machines.contains(&machine) {
                group.machines.push(machine.clone());
            }
            if !group.details.contains(&alert.detail) {
                group.details.push(alert.detail.clone());
            }
            if !group.fixes.contains(&alert.fix) {
                group.fixes.push(alert.fix.clone());
            }
        }
    }
    groups
}

fn connection_alert_banner(app: &App, k: &Kit) -> Option<El> {
    let groups = alert_groups(app);
    if groups.is_empty() {
        return None;
    }
    let rows: Vec<El> = groups
        .iter()
        .map(|group| {
            let name = pages::settings::connections::title(&group.id);
            let id_name = pages::settings::connections::id_name(&group.id);
            let machines = group.machines.join(", ");
            let details = group.details.join(" · ");
            let fixes = group.fixes.join(" · ");
            let title = format!("{name} connection needs attention on {machines}");
            let target = group.id.clone();
            let button_label = format!("Open {name} in Settings");
            row()
                .key(format!("connection-alert-{id_name}"))
                .role("group")
                .label(format!("{title}. {details}. Fix: {fixes}"))
                .gap(12.0)
                .w_full()
                .center_y()
                .child(
                    col()
                        .gap(2.0)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(
                            text(title)
                                .key(format!("connection-alert-{id_name}-title"))
                                .font(k.ty.ui_medium)
                                .color(k.c.danger.fg)
                                .wrap()
                                .w_full(),
                        )
                        .child(
                            text(format!("{details} · Fix: {fixes}"))
                                .key(format!("connection-alert-{id_name}-detail"))
                                .font(k.ty.text_small)
                                .color(k.c.text_base)
                                .wrap()
                                .w_full(),
                        ),
                )
                .child(
                    Button::new(button_label.clone())
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .on_press(move |app: &mut App| app.open_connection(target.clone()))
                        .build(k)
                        .key(format!("connection-alert-{id_name}-settings"))
                        .label(button_label),
                )
        })
        .collect();
    let summary = groups
        .iter()
        .map(|group| {
            let name = pages::settings::connections::title(&group.id);
            format!(
                "{name} on {}: {} Fix: {}",
                group.machines.join(", "),
                group.details.join(" · "),
                group.fixes.join(" · ")
            )
        })
        .collect::<Vec<_>>()
        .join("; ");
    Some(
        col()
            .key("connection-alert-banner")
            .role("alert")
            .label(format!("Connection alerts: {summary}"))
            .description(summary)
            .gap(8.0)
            .padding(12.0)
            .w_full()
            .fill(k.c.danger.bg)
            .border(1.0, k.c.danger.border)
            .children(rows),
    )
}

pub fn view(app: &App, cx: &mut Cx<App>) -> El {
    let k = collie_desktop_theme::kit(cx.system_dark());
    let side = collie_desktop_theme::sidebar(cx.system_dark());
    let mut layer = Vec::new();
    let rail = app.rail_at(cx.window_size().0);
    let sidebar = sidebar(app, k, side, rail, &mut layer);
    for held in [&app.terminal, &app.beside, &app.step, &app.manager]
        .into_iter()
        .flatten()
    {
        held.set_scale(cx.env().scale);
    }
    let main = col()
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .children(connection_alert_banner(app, k))
        .child(page_pane(app, k, &mut layer, cx))
        .on_layout_tx(|app: &mut App, [_, _, width, _], _| app.fit_sidebar(width));
    let split = SplitView::new(main)
        .sidebar(
            if rail {
                &app.nav.rail_pane
            } else {
                &app.nav.sidebar
            },
            |app: &mut App| {
                if app.rail() {
                    &mut app.nav.rail_pane
                } else {
                    &mut app.nav.sidebar
                }
            },
            sidebar,
        )
        .hide_sidebar_toggle()
        .inspector(
            &app.nav.chat,
            |app: &mut App| &mut app.nav.chat,
            chat_pane_in(app, k, &mut layer),
        )
        .toolbar({
            let fit = titlebar::Fit::of(app, k, cx.window_size().0, rail);
            let mut toolbar = Toolbar::new()
                .leading(rail_toggle(rail, k))
                .leading(titlebar::breadcrumb(app, k))
                .trailing(titlebar::new_task_button(k, &fit))
                .trailing(titlebar::switcher_button(k, &fit));
            if let Some(update) = crate::updates::toolbar(app, k) {
                toolbar = toolbar.trailing(update);
            }
            for control in project_controls(app, side, &fit) {
                toolbar = toolbar.trailing(control);
            }
            toolbar
                .trailing(titlebar::bell(app, k, &mut layer))
                .trailing(titlebar::status_button(app, k, &fit, &mut layer))
                .trailing(titlebar::chat_toggle(app, k))
        })
        .titlebar_inset(cx.titlebar_inset())
        .reduced_motion(cx.is_reduced_motion())
        .build(k);
    if let Some(crate::board::Dialog::NewProject(new)) = &app.board.dialog {
        crate::board::new_project_dialog(new, k, &mut layer);
    }
    crate::standing::view(app, k, &mut layer);
    send::dialog(app, k, &mut layer);
    titlebar::switcher(app, k, &mut layer);
    rune_kit::root(split, layer)
        .on_key(|app: &mut App, key: &rune::KeyEvent, _: &mut Tx| app.switcher_key(key))
        .on_layout_tx(|app: &mut App, [_, _, width, _], _| {
            app.fit_chat(width);
            app.nav.window = Some(width);
        })
        .on_window_focus(|app: &mut App, focused: bool, _: &mut Tx| {
            if !focused {
                use panes::Side;
                for side in [Side::Shown, Side::Beside, Side::Step] {
                    if let Some(held) = app.pane_mut(side) {
                        held.focus(false);
                    }
                }
            } else if let Some(held) = app.shown_pane() {
                held.focus(true);
            }
        })
        .on_paste_content(
            |app: &mut App, pasted: &rune::ClipboardContent, _: &mut Tx| {
                app.paste_into_pane(pasted)
            },
        )
        .on_drop_files(|app: &mut App, files: &[std::path::PathBuf], _: &mut Tx| {
            app.drop_on_pane(files.to_vec())
        })
}

/// The window's own keys (`AppSpec::on_key`), which Rune offers first while nothing has
/// focus: a key typed then goes to the pane the record shows, as stable Desktop's pane takes
/// the keys once Go to pane opens it. Tab still moves focus into the app, and nothing is
/// typed into a pane under a dialog.
pub fn on_key(app: &mut App, key: &rune::KeyEvent, tx: &mut Tx) -> bool {
    let over = app.nav.switcher.is_some()
        || app.nav.status_open
        || app.board.dialog.is_some()
        || app.board.menu.is_some()
        || app.standing.open
        || app.send_to.is_some()
        || app.pages.machines.job.is_some();
    (key.key != rune::Key::Tab && !over && app.type_into_pane(key, tx)) || app.switcher_key(key)
}

impl App {
    /// A key typed into the shown pane, as its grid takes one. Ctrl+V reads the clipboard
    /// first, so files on it are given to the pane rather than left to the pane's program.
    fn type_into_pane(&mut self, key: &rune::KeyEvent, tx: &mut Tx) -> bool {
        // A Step's pane on Flow takes keys only once it is focused, as the grid's own.
        if self.record_tab() != "terminal" {
            return false;
        }
        let Some(tab) = self.shown_pane() else {
            return false;
        };
        if files::is_ctrl_v(key) {
            let key = key.clone();
            tx.read_clipboard(move |app: &mut App, held, _| app.ctrl_v_into_pane(&key, held));
            return true;
        }
        match tab.key(key) {
            Keyed::Passed => false,
            Keyed::Taken => true,
            Keyed::Copy(text) => {
                tx.copy(text);
                true
            }
            Keyed::Paste => {
                tx.request_paste();
                true
            }
        }
    }
}
