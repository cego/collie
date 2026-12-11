//! The Machines page: each route Desktop reaches a Machine by, whether it is In sync with
//! Desktop, its onboarding, and what each keeps for itself; adding, removing, onboarding,
//! syncing and cleaning one up. The spec is `MachinesPage.vue` and its dialogs.

use super::cleanup::{self, Cleanup};
use super::common::{Told, Tone, muted, panel, prefilled, status, toasts, toned};
use super::flock::{Fold, MachineRow, RowState, route_said};
use super::in_sync::{
    DesktopHolds, Part, Verdict, build_of, flock_in_sync, in_sync, lacks, syncable,
};
use super::onboard;
use crate::status::Status;
use crate::{App, Shown};
use collie_desktop_protocol::generated::{
    AddMachinePayload, CredentialsSuccess, FlockItem, LostState, News, Reading, Route, RunStep,
    Status as StepStatus, SyncNowSuccess, Transport,
};
use rune::{El, TextEdit, col, el, text};
use rune_kit::{Button, ButtonVariant, Collapsible, ControlSize, Dialog, Field, Kit, TextInput};

type Press = Box<dyn Fn(&mut App)>;
use serde_json::json;
use std::collections::HashSet;

/// What Add Machine asks for.
#[derive(Default)]
pub struct Adding {
    pub target: TextEdit,
    pub label: TextEdit,
    /// The core is saving it; the dialog stays until it answers.
    pub busy: bool,
    /// Why the core refused it, said in the dialog.
    pub refused: Option<String>,
    /// The SSH config's hosts that are not Machines yet, once the core has listed them.
    pub hosts: Option<Vec<String>>,
    /// The fields behind the summary are open.
    pub changing: bool,
    /// The onboarding job testing the connection; it carries on as the onboarding once both tests pass.
    pub job: Option<String>,
}

impl Adding {
    fn summary(&self) -> String {
        let [target, label] = [&self.target, &self.label].map(|edit| edit.text.trim());
        if target.is_empty() || label.is_empty() {
            return "Type how ssh reaches the Machine, and its label.".into();
        }
        format!("Add {label}, reached as {target}.")
    }

    fn source(&self) -> String {
        let suggested = self.hosts.as_ref().and_then(|hosts| hosts.first());
        match (suggested, self.hosts.as_ref().map_or(0, Vec::len)) {
            (None, _) if self.hosts.is_some() => {
                "Every host in your SSH config is a Machine already.".into()
            }
            (None, _) => "Reading your SSH config…".into(),
            (Some(host), _) if self.target.text.trim() != host => "As you typed it.".into(),
            (Some(_), 1) => "The one host in your SSH config that is not a Machine yet.".into(),
            (Some(_), n) => {
                format!("The first of {n} hosts in your SSH config that are not Machines yet.")
            }
        }
    }

    /// What Add Machine sends, trimmed, once every field is filled.
    pub fn to_add(&self) -> Option<AddMachinePayload> {
        let [target, label] = [&self.target, &self.label].map(|edit| edit.text.trim().to_string());
        (!target.is_empty() && !label.is_empty()).then_some(AddMachinePayload { target, label })
    }
}

#[derive(Default)]
pub struct Machines {
    /// Every `flock` item folded, as the Machines page needs them.
    pub flock: Fold,
    pub cleanup: Cleanup,
    pub adding: Option<Adding>,
    /// The onboarding the dialog shows, by job.
    pub job: Option<String>,
    /// A login code being pasted.
    pub code: TextEdit,
    pub told: Told,
    /// Counts each onboarding run that has moved on, which Settings reads its Connections again on.
    pub onboardings: u64,
    /// The Machines whose All checks is open, by profile.
    pub checks: HashSet<String>,
}

impl Machines {
    /// Hears a `flock` item; the board hands each one here as it folds it.
    pub fn heard(&mut self, item: &FlockItem) {
        if let FlockItem::Onboarding(one) = item {
            let before = self.flock.job(&one.job).map(|o| (o.run.at, o.run.ready));
            if before != Some((one.run.at, one.run.ready)) {
                self.onboardings += 1;
            }
        }
        self.flock.apply(item);
        self.follow_test();
    }

    fn follow_test(&mut self) {
        let Some(adding) = self.adding.as_mut() else {
            return;
        };
        let Some(run) = adding
            .job
            .as_deref()
            .and_then(|job| self.flock.job(job))
            .map(|one| &one.run)
        else {
            return;
        };
        let passed = ["reach", "platform"].iter().all(|step| {
            run.steps
                .iter()
                .any(|one| one.step == *step && one.status == StepStatus::Done)
        });
        if passed {
            self.job = adding.job.take();
            self.adding = None;
        } else if run.ready == Some(false) {
            adding.busy = false;
        }
    }

    /// The connection test as it stands, step by step.
    fn tested(&self) -> &[RunStep] {
        self.adding
            .as_ref()
            .and_then(|adding| adding.job.as_deref())
            .and_then(|job| self.flock.job(job))
            .map_or(&[], |one| &one.run.steps)
    }

    /// The sidebar has opened this page.
    pub fn opened(app: &mut App) {
        app.listen_machines();
        super::settings::read_flock(app);
    }

    /// What Desktop holds for every Machine, once its version and the board's `credentials` have said.
    fn holds(&self, app: &App) -> Option<DesktopHolds> {
        Some(DesktopHolds {
            version: app.updates.heard.as_ref()?.version.clone(),
            credentials: credentials_held(app.board.credentials.as_ref()?),
        })
    }
}

/// Each route as the page lists it; before the page has heard any, what the board knows.
pub fn rows(app: &App) -> Vec<MachineRow> {
    let fold = &app.pages.machines.flock;
    if !fold.routes.is_empty() {
        return fold.rows();
    }
    app.machines.iter().map(|shown| bare(app, shown)).collect()
}

fn bare(app: &App, shown: &Shown) -> MachineRow {
    let state = match (app.lost_of(&shown.machine.profile), shown.as_of) {
        (Some(lost), _) => RowState::NotLive(lost.clone()),
        (None, Some(_)) => RowState::Connecting,
        (None, None) => RowState::Live,
    };
    let mut row = MachineRow::bare(&shown.machine.profile, &shown.machine.name, state);
    row.target = shown.machine.target.clone();
    row.settings = app.board.flock.synced.get(&shown.machine.profile).cloned();
    row
}

fn credentials_held(held: &CredentialsSuccess) -> Vec<&'static str> {
    let mut credentials = Vec::new();
    if held.gitlab.is_some() {
        credentials.push("gitlab");
    }
    if held.helle {
        credentials.push("helle");
    }
    if held.linear {
        credentials.push("linear");
    }
    credentials
}

fn news_said(news: &News) -> (String, bool) {
    match news {
        News::Checking(_) => ("Checking for updates…".into(), true),
        News::UpToDate(now) => (format!("Desktop {} is up to date", now.version), true),
        News::Downloading(next) => (format!("Downloading Desktop {}…", next.version), true),
        News::Ready(next) => (
            format!("Desktop {} is ready; restart to install it", next.version),
            true,
        ),
        News::Refused(refused) => (
            format!(
                "Desktop {} was refused: {}",
                refused.version, refused.reason
            ),
            false,
        ),
        News::Failed(failed) => (failed.reason.clone(), false),
        News::Never(never) => (never.reason.clone(), false),
    }
}

fn told(app: &mut App) -> &mut Told {
    &mut app.pages.machines.told
}

impl App {
    /// Hears Desktop's version for the In sync verdicts.
    pub fn listen_machines(&mut self) {
        self.listen_updates();
    }

    pub fn open_add_machine(&mut self) {
        let mut adding = Adding::default();
        adding.target.focused = true;
        adding.changing = true;
        self.pages.machines.adding = Some(adding);
        let Some(core) = &self.core else { return };
        core.request(
            "sshHosts",
            (),
            |app: &mut App, hosts: Result<Vec<String>, _>| {
                let (Some(adding), Ok(hosts)) = (app.pages.machines.adding.as_mut(), hosts) else {
                    return;
                };
                if let Some(host) = hosts.first().filter(|_| adding.target.text.is_empty()) {
                    adding.target.replace_text(host);
                    adding.label.replace_text(host);
                    adding.changing = false;
                }
                adding.hosts = Some(hosts);
            },
        );
    }

    /// Has the core test the connection, then save the Machine and onboard it: the dialog
    /// closes on the core's yes and shows its onboarding, or keeps what was typed and shows
    /// the failed test or the refusal.
    pub fn add_machine(&mut self) {
        let Some(adding) = self.pages.machines.adding.as_mut() else {
            return;
        };
        let Some(payload) = adding.to_add().filter(|_| !adding.busy) else {
            return;
        };
        let Some(core) = &self.core else { return };
        adding.busy = true;
        adding.refused = None;
        adding.job = None;
        core.request(
            "addMachine",
            payload,
            |app: &mut App, added: Result<String, _>| {
                let machines = &mut app.pages.machines;
                match (added, machines.adding.as_mut()) {
                    (Ok(job), Some(adding)) => {
                        adding.job = Some(job);
                        machines.follow_test();
                    }
                    (Ok(_), None) => {}
                    (Err(why), Some(adding)) => {
                        adding.busy = false;
                        adding.refused = Some(why.0);
                    }
                    (Err(why), None) => told(app).say(why.0, false),
                }
            },
        );
    }

    /// Removes a route from core's list; nothing on its Machine is stopped or uninstalled.
    pub fn remove_machine(&mut self, profile: &str) {
        let Some(core) = &self.core else { return };
        core.request(
            "removeMachine",
            json!({ "profile": profile }),
            |app: &mut App, said: Result<String, _>| match said {
                Ok(said) => told(app).say(said, true),
                Err(why) => told(app).say(why.0, false),
            },
        );
    }

    /// Does for a lagging Machine what connecting would, and says what it did.
    pub fn sync_now(&mut self, profile: &str) {
        let Some(core) = &self.core else { return };
        core.request(
            "syncNow",
            json!({ "profile": profile }),
            |app: &mut App, said: Result<SyncNowSuccess, _>| match said {
                Ok(said) => told(app).say(said.said, !said.failed),
                Err(why) => told(app).say(why.0, false),
            },
        );
    }

    pub fn check_for_updates(&mut self) {
        self.check_for_updates_then(|app, news| {
            let (said, ok) = match news {
                Ok(news) => news_said(news),
                Err(why) => (why.to_string(), false),
            };
            told(app).say(said, ok);
        });
    }
}

/// How many Machines Desktop reaches now, and each it doesn't, in words: `1 of 2 Machines
/// reached · vm is connecting`.
pub fn reach(rows: &[MachineRow]) -> (String, Status) {
    if rows.is_empty() {
        return ("No Machines yet".into(), Status::Quiet);
    }
    let live = rows.iter().filter(|r| r.state.is_live()).count();
    let plural = if rows.len() == 1 { "" } else { "s" };
    let mut said = vec![format!("{live} of {} Machine{plural} reached", rows.len())];
    let mut tone = Status::Done;
    for row in rows {
        match &row.state {
            RowState::Live => {}
            RowState::Connecting => {
                said.push(format!("{} is connecting", row.name));
                if tone == Status::Done {
                    tone = Status::Running;
                }
            }
            RowState::NotLive(state) => {
                said.push(format!(
                    "{}: {}",
                    row.name,
                    super::flock::not_live_said(state).to_lowercase()
                ));
                tone = Status::Unstable;
            }
        }
    }
    (said.join(" · "), tone)
}

/// The In sync sentence, which leaves a Machine still connecting out, and says so.
pub fn in_sync_said(rows: &[MachineRow], holds: &DesktopHolds) -> (String, usize) {
    let (said, lagging) = flock_in_sync(rows, holds);
    let connecting = rows.iter().any(|r| r.state == RowState::Connecting);
    if lagging == 0 && connecting {
        return (
            said.replacen("Every Machine is", "Every Machine reached is", 1),
            0,
        );
    }
    (said, lagging)
}

fn small(label: &str, variant: ButtonVariant) -> Button {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
}

fn verdict_word(state: &Verdict) -> (&'static str, Status) {
    match state {
        Verdict::InSync => ("In sync", Status::Done),
        Verdict::Behind => ("Behind", Status::Unstable),
        Verdict::Connecting => ("Connecting", Status::Running),
        Verdict::NotLive(state) => (super::flock::not_live_said(state), Status::Failed),
    }
}

/// How one check stands: a problem the card names, fine (named on the grey line by its word, if
/// any), not reported by its Machine, or not known yet.
#[derive(Debug, Clone, PartialEq)]
enum Standing {
    Problem(Status),
    Fine(&'static str),
    NotReported,
    Unknown,
}

/// One check on a Machine, in plain words, with what its Machine reported kept for All checks.
struct Check {
    key: &'static str,
    name: &'static str,
    standing: Standing,
    said: String,
    raw: Option<String>,
    steps: Vec<RunStep>,
}

impl Check {
    fn new(
        key: &'static str,
        name: &'static str,
        standing: Standing,
        said: impl Into<String>,
    ) -> Check {
        Check {
            key,
            name,
            standing,
            said: said.into(),
            raw: None,
            steps: vec![],
        }
    }

    fn raw(mut self, raw: Option<String>) -> Check {
        self.raw = raw;
        self
    }

    fn status(&self) -> Status {
        match self.standing {
            Standing::Problem(state) => state,
            Standing::Fine(_) => Status::Done,
            Standing::NotReported | Standing::Unknown => Status::Todo,
        }
    }
}

fn lost_said(state: &LostState) -> &'static str {
    match state {
        LostState::Unreachable => "Out of reach. Desktop shows what it last had and keeps trying.",
        LostState::Sso => "Waiting for an SSO login before Desktop can reach it.",
        LostState::SshLogin => "Needs an SSH login before Desktop can reach it.",
        LostState::NoCollie => "Collie isn't installed there. Onboard it to install it.",
        LostState::UpdateDesktop => "It runs a newer Collie than this Desktop. Update Desktop.",
    }
}

fn checks(row: &MachineRow, holds: &DesktopHolds, own: Option<&Reading>) -> Vec<Check> {
    use Standing::{Fine, NotReported, Problem, Unknown};
    let reach = match &row.state {
        RowState::Live => Check::new("reach", "Reach", Fine("reached"), "Reached"),
        RowState::Connecting => Check::new(
            "reach",
            "Reach",
            Problem(Status::Running),
            "Still connecting.",
        )
        .raw(row.reason.clone()),
        RowState::NotLive(state) => {
            Check::new("reach", "Reach", Problem(Status::Failed), lost_said(state))
                .raw(row.reason.clone())
        }
    };
    let link = match (&row.target, &row.transport, &row.route) {
        (None, _, _) => Check::new(
            "link",
            "Direct link",
            Fine(""),
            "Not needed on this computer",
        ),
        (_, Some(Transport::Ssh), _) => Check::new(
            "link",
            "Direct link",
            Problem(Status::Unstable),
            "Not direct. Desktop reaches it over SSH instead, which is slower but works.",
        )
        .raw(row.transport_reason.clone()),
        (_, Some(Transport::Direct), _) => {
            Check::new("link", "Direct link", Fine("direct link"), "Direct")
        }
        (_, None, Some(Route::Ssh)) => Check::new(
            "link",
            "Direct link",
            Fine(""),
            "Not paired; Desktop reaches it over SSH",
        ),
        _ => Check::new("link", "Direct link", Unknown, "Not known yet"),
    };
    if !row.state.is_live() {
        let unknown =
            |key, name| Check::new(key, name, Unknown, "Unknown while it is out of reach");
        return vec![
            reach,
            unknown("collie", "Collie"),
            unknown("onboarding", "Onboarding"),
            link,
            unknown("settings", "Settings"),
            unknown("definitions", "Definitions"),
            unknown("credentials", "Credentials"),
            unknown("harnesses", "Harnesses"),
            unknown("projects-root", "Projects root"),
        ];
    }
    let verdict = in_sync(row, holds);
    let lag = |part: Part| verdict.behind.iter().find(|l| l.part == part);
    let collie = match (lag(Part::Version), &row.build, &row.development) {
        (Some(lag), _, _) => Check::new(
            "collie",
            "Collie",
            Problem(Status::Unstable),
            lag.said.clone(),
        ),
        (None, None, None) => Check::new("collie", "Collie", Unknown, build_of(row)),
        _ => Check::new("collie", "Collie", Fine(""), build_of(row)),
    };
    let onboarding = match (lag(Part::Onboarding), &row.onboarded) {
        (Some(lag), _) => Check {
            steps: lag.steps.clone(),
            ..Check::new(
                "onboarding",
                "Onboarding",
                Problem(Status::Unstable),
                lag.said.clone(),
            )
        },
        (None, Some(run)) if run.ready == Some(true) => {
            Check::new("onboarding", "Onboarding", Fine("onboarded"), "Onboarded")
        }
        _ => Check::new("onboarding", "Onboarding", Unknown, "Not known yet"),
    };
    let synced = |key, name, word, part: &Option<Option<String>>, plain: &str| match part {
        Some(None) => Check::new(key, name, Fine(word), "In sync with Desktop"),
        Some(Some(failed)) => {
            Check::new(key, name, Problem(Status::Unstable), plain).raw(Some(failed.clone()))
        }
        None => Check::new(key, name, Unknown, "Not synced yet"),
    };
    let settings = synced(
        "settings",
        "Settings",
        "settings",
        &row.settings,
        "Desktop's settings didn't sync to it.",
    );
    let definitions = synced(
        "definitions",
        "Definitions",
        "definitions",
        &row.definitions,
        if row.development.is_some() {
            "Your definitions didn't sync to it. It is a development checkout, updated by hand."
        } else {
            "Your definitions didn't sync to it."
        },
    );
    let known: Vec<_> = holds
        .credentials
        .iter()
        .filter_map(|c| row.credentials.get(c).map(|held| (*c, held)))
        .collect();
    let lacking: Vec<_> = known.iter().filter(|(_, held)| !held.given).collect();
    let credentials = if known.is_empty() {
        Check::new("credentials", "Credentials", Unknown, "Not known yet")
    } else if lacking.is_empty() {
        Check::new(
            "credentials",
            "Credentials",
            Fine("credentials"),
            "Has what Desktop gives",
        )
    } else {
        let names: Vec<&str> = lacking.iter().map(|(c, _)| lacks(c).0).collect();
        let raw: Vec<String> = lacking
            .iter()
            .filter_map(|(c, held)| {
                held.failed
                    .as_ref()
                    .map(|why| format!("{}: {why}", lacks(c).1))
            })
            .collect();
        Check::new(
            "credentials",
            "Credentials",
            Problem(Status::Unstable),
            format!("Lacks {}.", names.join(" and ")),
        )
        .raw((!raw.is_empty()).then(|| raw.join("\n")))
    };
    let values = own.and_then(|read| read.values.as_ref());
    let problem = own.and_then(|read| read.problem.clone());
    let harnesses = match values.map(|v| &v.harnesses).filter(|h| !h.is_empty()) {
        Some(found) => Check::new(
            "harnesses",
            "Harnesses",
            Fine("harnesses"),
            found.join(", "),
        ),
        None => {
            Check::new("harnesses", "Harnesses", NotReported, "Not reported").raw(problem.clone())
        }
    };
    let root = match values.and_then(|v| v.projects_root.clone()) {
        Some(root) => Check::new(
            "projects-root",
            "Projects root",
            Fine("projects root"),
            root,
        ),
        None => Check::new(
            "projects-root",
            "Projects root",
            NotReported,
            "Not reported",
        )
        .raw(problem),
    };
    vec![
        reach,
        collie,
        onboarding,
        link,
        settings,
        definitions,
        credentials,
        harnesses,
        root,
    ]
}

/// The grey line: what is fine, then what its Machine didn't report.
fn fine_said(row: &MachineRow, checks: &[Check]) -> Option<String> {
    let mut fine: Vec<String> = checks
        .iter()
        .filter_map(|c| match c.standing {
            Standing::Fine("") if c.key == "collie" => Some(build_of(row)),
            Standing::Fine(word) if !word.is_empty() => Some(word.to_string()),
            _ => None,
        })
        .collect();
    let unreported: Vec<&str> = checks
        .iter()
        .filter(|c| c.standing == Standing::NotReported)
        .map(|c| c.name)
        .collect();
    let mut said = Vec::new();
    if !fine.is_empty() {
        let problems = checks
            .iter()
            .any(|c| matches!(c.standing, Standing::Problem(_)));
        let lead = if problems { "Fine" } else { "All fine" };
        let last = fine.pop().unwrap();
        let listed = if fine.is_empty() {
            last
        } else {
            format!("{} and {last}", fine.join(", "))
        };
        said.push(format!("{lead}: {listed}."));
    }
    if !unreported.is_empty() {
        let names = unreported.join(" and ").to_lowercase();
        let mut names = names.chars();
        let first = names
            .next()
            .map(|c| c.to_uppercase().to_string())
            .unwrap_or_default();
        said.push(format!("{first}{} not reported.", names.as_str()));
    }
    (!said.is_empty()).then(|| said.join(" "))
}

fn check_row(k: &Kit, check: &Check, key: String, raw: bool) -> El {
    let mut said = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(
        text(check.said.clone())
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .wrap()
            .w_full()
            .a11y_hidden(),
    );
    if raw && let Some(reported) = &check.raw {
        said = said
            .child(muted(k, "What its Machine reported:"))
            .child(super::common::code(k, reported.clone()).key("raw"));
    }
    rune::row()
        .key(key)
        .role("status")
        .label(format!("{}: {}", check.name, check.said))
        .w_full()
        .gap(8.0)
        .items_start()
        .child(
            el().mt(2.0)
                .child(crate::status::glyph(check.status(), 14.0, k))
                .a11y_hidden(),
        )
        .child(
            text(check.name)
                .font(k.ty.text_small_medium)
                .color(k.c.text_strong)
                .w(110.0)
                .a11y_hidden(),
        )
        .child(said)
}

fn machine(
    k: &Kit,
    row: &MachineRow,
    holds: &DesktopHolds,
    own: Option<&Reading>,
    open: bool,
    sync_panel: bool,
) -> El {
    let verdict = in_sync(row, holds);
    let (word, tone) = verdict_word(&verdict.state);
    let mut where_ = vec![row.target.clone().unwrap_or_else(|| "this computer".into())];
    if let Some(route) = &row.route {
        where_.push(route_said(route, row.transport.as_ref()));
    }
    let header = rune::row()
        .w_full()
        .gap(10.0)
        .center_y()
        .child(
            text(row.name.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .a11y_hidden(),
        )
        .child(
            text(where_.join(" · "))
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .truncate()
                .shrink(),
        )
        .child(el().grow(1.0))
        .child(status(k, word, tone).key("state"));
    let mut body = panel(
        k,
        format!("machine-{}", row.profile),
        format!("{}: {word}", row.name),
    )
    .child(header);
    let checks = checks(row, holds, own);
    for check in checks
        .iter()
        .filter(|c| matches!(c.standing, Standing::Problem(_)))
        .filter(|c| !(sync_panel && c.key == "settings"))
    {
        body = body.child(check_row(k, check, format!("problem-{}", check.key), false));
        if !check.steps.is_empty() {
            body = body.child(onboard::steps(
                k,
                "missing",
                &row.profile,
                &check.steps,
                true,
                None,
            ));
        }
    }
    if let Some(fine) = fine_said(row, &checks) {
        body = body.child(
            rune::row()
                .key("fine")
                .role("status")
                .label(fine.clone())
                .w_full()
                .gap(8.0)
                .items_start()
                .child(
                    el().mt(2.0)
                        .child(crate::status::glyph(Status::Done, 12.0, k))
                        .a11y_hidden(),
                )
                .child(
                    text(fine)
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .wrap()
                        .grow(1.0)
                        .shrink()
                        .a11y_hidden(),
                ),
        );
    }
    let toggled = row.profile.clone();
    let mut fold = Collapsible::new("All checks and sync, onboard, remove", open)
        .ghost()
        .on_toggle(move |app: &mut App| {
            let open = &mut app.pages.machines.checks;
            if !open.remove(&toggled) {
                open.insert(toggled.clone());
            }
        });
    if open {
        let profile = row.profile.clone();
        let mut actions = rune::row().w_full().gap(8.0).pt(6.0).center_y();
        if syncable(&verdict) {
            let profile = profile.clone();
            actions = actions.child(
                small("Sync now", ButtonVariant::Outline)
                    .on_press(move |app: &mut App| app.sync_now(&profile))
                    .build(k)
                    .key("sync-now"),
            );
        }
        {
            let profile = profile.clone();
            actions = actions.child(
                small("Onboard again", ButtonVariant::Outline)
                    .on_press(move |app: &mut App| app.onboard_on(&profile, None))
                    .build(k)
                    .key("onboard"),
            );
        }
        actions = actions.child(el().grow(1.0));
        actions = if row.target.is_some() {
            actions.child(
                small("Remove", ButtonVariant::Outline)
                    .on_press(move |app: &mut App| app.remove_machine(&profile))
                    .build(k)
                    .key("remove"),
            )
        } else {
            actions.child(
                text("This computer cannot be removed")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            )
        };
        fold = fold.child(
            col()
                .w_full()
                .gap(8.0)
                .pb(4.0)
                .children(
                    checks
                        .iter()
                        .map(|check| check_row(k, check, format!("check-{}", check.key), true)),
                )
                .child(actions),
        );
    }
    body.child(fold.build(k).key("all-checks"))
}

/// The page's main button: the fix for the first thing wrong that one press fixes.
enum Fix {
    Update,
    Sync(String, String),
    Onboard(String, String),
}

/// While the sync panel stands, settings are its to fix.
fn fix(rows: &[MachineRow], holds: &DesktopHolds, sync_panel: bool) -> Option<Fix> {
    rows.iter().find_map(|row| {
        let mut verdict = in_sync(row, holds);
        if sync_panel {
            verdict.behind.retain(|l| l.part != Part::Settings);
        }
        if verdict.state == Verdict::NotLive(LostState::UpdateDesktop) {
            Some(Fix::Update)
        } else if syncable(&verdict) {
            Some(Fix::Sync(row.name.clone(), row.profile.clone()))
        } else if verdict.behind.iter().any(|l| l.part == Part::Onboarding) {
            Some(Fix::Onboard(row.name.clone(), row.profile.clone()))
        } else {
            None
        }
    })
}

fn add_dialog(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(adding) = &app.pages.machines.adding else {
        return;
    };
    let field = |label: &str, edit: &TextEdit, lens: fn(&mut App) -> &mut TextEdit, key: &str| {
        Field::new()
            .label(label)
            .control(
                TextInput::new(edit)
                    .width(None)
                    .label(label)
                    .on_edit(lens)
                    .on_submit(|app: &mut App, _| app.add_machine())
                    .build(k)
                    .key(key.to_string()),
            )
            .build(k)
    };
    fn adding_of(app: &mut App) -> &mut Adding {
        app.pages
            .machines
            .adding
            .get_or_insert_with(Adding::default)
    }
    let fields = || {
        col()
            .w_full()
            .gap(12.0)
            .child(field(
                "SSH target",
                &adding.target,
                |app| &mut adding_of(app).target,
                "add-target",
            ))
            .child(muted(
                k,
                "As ssh reaches it. Your SSH config and agent are used; Desktop stores no key.",
            ))
            .child(field(
                "Label",
                &adding.label,
                |app| &mut adding_of(app).label,
                "add-label",
            ))
    };
    let summary = text(adding.summary())
        .key("add-summary")
        .color(k.c.text_strong)
        .wrap()
        .w_full();
    let tested = app.pages.machines.tested();
    let progress = if tested.is_empty() {
        muted(
            k,
            if adding.busy {
                "Testing the connection…"
            } else {
                "Desktop tests the connection first, then onboards it. If a test fails it stops there and changes nothing."
            },
        )
    } else {
        onboard::steps(k, "add-tested", "", tested, false, None)
    };
    let body = col()
        .key("add-form")
        .w_full()
        .px(16.0)
        .pb(16.0)
        .gap(12.0)
        .child(prefilled(
            k,
            "add-prefilled",
            summary,
            &adding.source(),
            adding.changing,
            |app: &mut App| adding_of(app).changing ^= true,
            fields,
        ))
        .child(progress)
        .children(adding.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("add-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            rune::row().w_full().child(el().grow(1.0)).child(
                Button::new(if adding.busy {
                    "Testing…"
                } else {
                    "Test and onboard"
                })
                .variant(ButtonVariant::Contrast)
                .disabled(adding.busy || adding.to_add().is_none())
                .on_press(|app: &mut App| app.add_machine())
                .build(k)
                .key("add-submit"),
            ),
        );
    Dialog::new("add-machine", "Add Machine")
        .description("A Machine is a computer Collie runs on. Desktop reaches it over SSH.")
        .width(480.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.machines.adding = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let machines = &app.pages.machines;
    let rows = rows(app);
    let holds = machines.holds(app);
    let (reached, reach_tone) = reach(&rows);
    let synced = holds.as_ref().map(|holds| in_sync_said(&rows, holds));
    let line = |key: &str, said: String, state: Status, font, color| {
        rune::row()
            .key(key.to_string())
            .role("status")
            .label(said.clone())
            .w_full()
            .gap(8.0)
            .items_start()
            .child(
                el().mt(2.0)
                    .child(crate::status::glyph(state, 14.0, k))
                    .a11y_hidden(),
            )
            .child(
                text(said)
                    .font(font)
                    .color(color)
                    .wrap()
                    .grow(1.0)
                    .shrink()
                    .max_w(super::common::MEASURE)
                    .a11y_hidden(),
            )
    };
    let mut summary = col().grow(1.0).shrink().min_w(280.0).gap(6.0).child(line(
        "reach",
        reached,
        reach_tone,
        k.ty.body_medium,
        k.c.text_strong,
    ));
    if let Some((said, lagging)) = synced {
        let state = if lagging == 0 {
            Status::Done
        } else {
            Status::Unstable
        };
        summary = summary.child(line(
            "in-sync",
            said,
            state,
            k.ty.text_small,
            k.c.text_muted,
        ));
    }
    let holds = holds.unwrap_or(DesktopHolds {
        version: String::new(),
        credentials: vec![],
    });
    let callout = super::settings::sync::view(app, k);
    let sync_panel = super::settings::sync::block(
        app.pages.settings.flock.as_ref(),
        &super::settings::reached(app),
    )
    .is_some();
    let fix = fix(&rows, &holds, sync_panel);
    let variant = |main: bool| {
        if main {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Outline
        }
    };
    let mut actions = rune::row().gap(8.0);
    if !matches!(fix, Some(Fix::Update)) {
        actions = actions.child(
            Button::new("Check for updates")
                .variant(ButtonVariant::Outline)
                .on_press(|app: &mut App| app.check_for_updates())
                .build(k)
                .key("check-updates"),
        );
    }
    actions = actions
        .child(
            Button::new("Clean up…")
                .variant(ButtonVariant::Outline)
                .on_press(|app: &mut App| app.open_cleanup(collie_desktop_protocol::epoch_ms()))
                .build(k)
                .key("clean-up"),
        )
        .child(
            Button::new("Add Machine")
                .variant(variant(fix.is_none()))
                .on_press(|app: &mut App| app.open_add_machine())
                .build(k)
                .key("add-machine"),
        );
    if let Some(fix) = fix {
        let (label, press): (String, Press) = match fix {
            Fix::Update => (
                "Check for updates".into(),
                Box::new(|app: &mut App| app.check_for_updates()),
            ),
            Fix::Sync(name, profile) => (
                format!("Sync {name} now"),
                Box::new(move |app: &mut App| app.sync_now(&profile)),
            ),
            Fix::Onboard(name, profile) => (
                format!("Onboard {name}"),
                Box::new(move |app: &mut App| app.onboard_on(&profile, None)),
            ),
        };
        actions = actions.child(
            Button::new(label)
                .variant(variant(true))
                .on_press(move |app: &mut App| press(app))
                .build(k)
                .key("fix"),
        );
    }
    let top = rune::row()
        .w_full()
        .flex_wrap()
        .gap(16.0)
        .items_start()
        .child(summary)
        .child(actions);
    let list = col()
        .key("machines")
        .w_full()
        .gap(12.0)
        .children(rows.iter().map(|row| {
            machine(
                k,
                row,
                &holds,
                app.board.flock.own.get(&row.profile),
                machines.checks.contains(&row.profile),
                sync_panel,
            )
        }));
    add_dialog(app, k, layer);
    cleanup::dialog(app, &rows, k, layer);
    toasts(app, &machines.told, told, k, layer);
    let installations: Vec<String> = app
        .machines
        .iter()
        .map(|shown| shown.machine.installation.clone())
        .collect();
    let related = super::common::related_tasks(app, k, &installations, &[]);
    super::common::page(
        "machines-page",
        "Machines",
        [
            vec![top],
            callout.into_iter().collect(),
            vec![list],
            related.into_iter().collect(),
        ]
        .concat(),
    )
}
