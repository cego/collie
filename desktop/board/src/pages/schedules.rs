//! The Schedules page: every connected Machine's Schedules in one table, and pausing,
//! resuming, removing or moving the chosen one. A port of `desktop/src/shared/schedules.ts`,
//! `useSchedules` and `MoveScheduleDialog.vue`.

use super::clock::{Zone, epoch_ms, reset_in, until, when_of};
use super::common::{Told, Tone, muted, prefilled, toasts, toned};
use crate::App;
use crate::status::{self, Status};
use collie_desktop_protocol::generated::{
    Change, ChangeSchedulePayload, Last, LastOutcome, MoveSchedulePayload, Schedule, ScheduleStart,
    SchedulesSuccessItem, TaskRunsSuccess, WorkflowsSuccessItem,
};
use rune::{El, TextEdit, col, el, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, Divider, Field, Kit, SegmentedControl, Select,
    Spinner, TextInput,
};

pub const UPGRADE_SAID: &str = "Can't list its Schedules; upgrade this Machine.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Pause,
    Resume,
    Remove,
    Move,
}

impl Action {
    pub fn label(self) -> &'static str {
        match self {
            Action::Pause => "Pause",
            Action::Resume => "Resume",
            Action::Remove => "Remove",
            Action::Move => "Move to…",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Action::Pause => "schedule-pause",
            Action::Resume => "schedule-resume",
            Action::Remove => "schedule-remove",
            Action::Move => "schedule-move",
        }
    }
}

/// What a row's action asks: a change sent as `changeSchedule`'s payload, or the move dialog.
#[derive(Debug, Clone, PartialEq)]
pub enum Ask {
    Move { from: String, name: String },
    Change(ChangeSchedulePayload),
}

pub fn schedule_ask(installation: &str, name: &str, action: Action) -> Ask {
    let change = match action {
        Action::Move => {
            return Ask::Move {
                from: installation.into(),
                name: name.into(),
            };
        }
        Action::Pause => Change::Pause,
        Action::Resume => Change::Resume,
        Action::Remove => Change::Remove,
    };
    Ask::Change(ChangeSchedulePayload {
        installation: installation.into(),
        change,
        name: name.into(),
        cron: None,
        tz: None,
        start: None,
        request: None,
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct RowView {
    pub installation: String,
    pub machine: String,
    pub name: String,
    pub workflow: String,
    pub checkout: String,
    /// `every day at 07:00 (0 7 * * * Europe/Copenhagen)`.
    pub when: String,
    /// `next …`, or `paused`.
    pub next: String,
    pub last: String,
    pub actions: Vec<Action>,
    /// What `when`, `next` and `last` are made of, for the page to say on its own clock.
    pub cron_words: Option<String>,
    pub expression: String,
    pub paused: bool,
    pub next_at: Option<String>,
    pub last_at: Option<(String, String)>,
}

/// When a Schedule fires next, on this computer's clock: `05:00 · in 3h 0m`.
pub fn next_said(row: &RowView, now: f64, zone: &Zone) -> String {
    if row.paused {
        return "Paused".into();
    }
    match row.next_at.as_deref() {
        None => "When its Run ends".into(),
        Some(iso) => match epoch_ms(iso) {
            Some(ms) => format!("{} · {}", when_of(ms, now, zone), reset_in(iso, now)),
            None => iso.to_string(),
        },
    }
}

/// What its last occurrence came to, on this computer's clock: `14 Oct, 05:00 · run-1 complete`.
pub fn last_said(row: &RowView, now: f64, zone: &Zone) -> String {
    match &row.last_at {
        None => "Nothing yet".into(),
        Some((iso, said)) => match epoch_ms(iso) {
            Some(ms) => format!("{} · {said}", when_of(ms, now, zone)),
            None => format!("{iso} · {said}"),
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Listed,
    Empty,
    Upgrade,
    Unreachable,
    Problem,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MachineView {
    pub state: Standing,
    pub said: Option<String>,
    pub rows: Vec<RowView>,
}

const DAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

fn number(part: &str) -> bool {
    !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())
}

/// A cron expression in words, for the shapes people write; `None` for the rest.
pub fn cron_words(cron: &str) -> Option<String> {
    let parts: Vec<&str> = cron.split_whitespace().collect();
    let [minute, hour, day, month, weekday] = parts[..] else {
        return None;
    };
    if month != "*" {
        let months: Vec<&str> = cron_values(month, 1, 12)?
            .into_iter()
            .map(|m| MONTHS[m as usize - 1])
            .collect();
        let months = and_list(&months);
        if number(day) && number(minute) && number(hour) && weekday == "*" {
            return Some(format!("on {day} {months} at {hour:0>2}:{minute:0>2}"));
        }
        let every = cron_words(&format!("{minute} {hour} {day} * {weekday}"))?;
        return Some(format!("{every}, in {months}"));
    }
    if day != "*" {
        return (number(day) && number(minute) && number(hour) && weekday == "*")
            .then(|| format!("on day {day} of each month at {hour:0>2}:{minute:0>2}"));
    }
    if let Some(step) = minute.strip_prefix("*/").filter(|s| number(s))
        && hour == "*"
        && weekday == "*"
    {
        return Some(format!("every {step} minutes"));
    }
    if !number(minute) {
        return None;
    }
    let mm = format!("{minute:0>2}");
    if hour == "*" && weekday == "*" {
        return Some(format!("every hour at :{mm}"));
    }
    if !number(hour) {
        return None;
    }
    let at = format!("at {hour:0>2}:{mm}");
    match weekday {
        "*" => Some(format!("every day {at}")),
        "1-5" => Some(format!("weekdays {at}")),
        days => {
            let named: Vec<&str> = days
                .split(',')
                .map(|d| d.parse::<usize>().ok().map(|n| DAYS[n % 7]))
                .collect::<Option<_>>()?;
            Some(format!("every {} {at}", and_list(&named)))
        }
    }
}

fn and_list(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_string(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

fn outcome_said(last: &Last) -> String {
    match &last.outcome {
        LastOutcome::Run(run) => format!("{} {}", run.run, run.status),
        LastOutcome::WaitingForRun(run) => format!("waiting for {} ({})", run.run, run.status),
        LastOutcome::WaitingForHerdr(_) => "waiting for herdr".into(),
        LastOutcome::Refused(refused) => format!("refused: {}", refused.reason),
    }
}

/// What one Schedule's last occurrence came to, in a few words.
pub fn last_line(last: Option<&Last>) -> String {
    let Some(last) = last else {
        return "nothing yet".into();
    };
    let said = match &last.outcome {
        LastOutcome::Run(run) => format!("{} {}", run.run, run.status),
        LastOutcome::WaitingForRun(run) => format!("waiting for {} ({})", run.run, run.status),
        LastOutcome::WaitingForHerdr(_) => "waiting for herdr".into(),
        LastOutcome::Refused(refused) => format!("refused: {}", refused.reason),
    };
    format!("{} {said}", last.occurrence)
}

fn row_of(machine: &SchedulesSuccessItem, entry: &Schedule) -> RowView {
    let expression = format!("{} {}", entry.cron, entry.tz);
    RowView {
        installation: machine.installation.clone(),
        machine: machine.name.clone(),
        name: entry.name.clone(),
        workflow: entry.workflow.clone(),
        checkout: entry.checkout.clone(),
        when: match cron_words(&entry.cron) {
            None => expression.clone(),
            Some(words) => format!("{words} ({expression})"),
        },
        next: if entry.paused {
            "paused".into()
        } else {
            format!(
                "next {}",
                entry.next.as_deref().unwrap_or("when its Run ends")
            )
        },
        last: last_line(entry.last.as_ref()),
        cron_words: cron_words(&entry.cron),
        expression,
        paused: entry.paused,
        next_at: entry.next.clone(),
        last_at: entry
            .last
            .as_ref()
            .map(|last| (last.occurrence.clone(), outcome_said(last))),
        actions: vec![
            if entry.paused {
                Action::Resume
            } else {
                Action::Pause
            },
            Action::Remove,
            Action::Move,
        ],
    }
}

/// A Machine's Schedules, or why it lists none.
pub fn machine_schedules(machine: &SchedulesSuccessItem) -> MachineView {
    let none = |state, said: String| MachineView {
        state,
        said: Some(said),
        rows: vec![],
    };
    if machine.unreachable {
        let why = machine
            .problem
            .as_ref()
            .map_or_else(String::new, |p| format!(" ({p})"));
        return none(
            Standing::Unreachable,
            format!(
                "{} is unreachable{why}; its Schedules still fire there while its host runs.",
                machine.name
            ),
        );
    }
    if let Some(problem) = &machine.problem {
        let state = if problem == UPGRADE_SAID {
            Standing::Upgrade
        } else {
            Standing::Problem
        };
        return none(state, problem.clone());
    }
    if machine.schedules.is_empty() {
        return MachineView {
            state: Standing::Empty,
            said: Some(format!("No Schedules on {}.", machine.name)),
            rows: vec![],
        };
    }
    MachineView {
        state: Standing::Listed,
        said: None,
        rows: machine
            .schedules
            .iter()
            .map(|entry| row_of(machine, entry))
            .collect(),
    }
}

/// Moving a Schedule: the Machine it goes to and its checkout there.
#[derive(Default)]
pub struct Moving {
    pub from: String,
    pub name: String,
    pub to: Option<String>,
    pub checkout: TextEdit,
    pub choosing: bool,
    /// The move is asked; the dialog stays until it is answered.
    pub busy: bool,
    /// Why the move was refused, said in the dialog.
    pub refused: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Repeats {
    #[default]
    Daily,
    Weekdays,
    Weekly,
    Cron,
}

const REPEATS: [Repeats; 4] = [
    Repeats::Daily,
    Repeats::Weekdays,
    Repeats::Weekly,
    Repeats::Cron,
];
const REPEATS_SAID: [&str; 4] = ["Daily", "Weekdays", "Weekly", "Cron"];
const NO_COPY: &str = "No Schedule to copy: {machine}, its Projects root, and the first of its Workflows that needs no Inputs.";
/// Monday first; a day's cron number is its index plus one, modulo 7.
const WEEK: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/// A Schedule being added: copied from the latest one, said in one line, changed under "Change…".
#[derive(Default)]
pub struct NewSchedule {
    pub workflow: TextEdit,
    pub machine: Option<String>,
    pub choosing: bool,
    pub checkout: TextEdit,
    pub repeats: Repeats,
    pub at: TextEdit,
    pub day: usize,
    pub cron: TextEdit,
    pub tz: Option<String>,
    /// The clock its cron is read on, where Desktop knows it.
    pub zone: Option<Zone>,
    copied: Option<ScheduleStart>,
    /// The copied Schedule's name and its Machine's.
    source: Option<(String, String)>,
    /// Where the prefilled values came from, said under the summary.
    pub from: String,
    /// The Workflow the board's latest Task ran, taken when its checkout's catalogue has it.
    wanted: Option<String>,
    /// Which ask a reply answers; an earlier one's reply is dropped.
    asks: u64,
    pub changing: bool,
    pub busy: bool,
    pub refused: Option<String>,
}

/// One cron field's values: `*`, numbers, ranges, lists and steps; `None` for names.
fn cron_values(part: &str, lo: u32, hi: u32) -> Option<Vec<u32>> {
    let mut values = Vec::new();
    for item in part.split(',') {
        let (range, step) = match item.split_once('/') {
            Some((range, step)) => (range, step.parse::<usize>().ok().filter(|s| *s > 0)?),
            None => (item, 1),
        };
        let (from, to) = match range.split_once('-') {
            _ if range == "*" => (lo, hi),
            Some((from, to)) => (from.parse().ok()?, to.parse().ok()?),
            None => {
                let from = range.parse().ok()?;
                (from, if step > 1 { hi } else { from })
            }
        };
        if from < lo || to > hi || from > to {
            return None;
        }
        values.extend((from..=to).step_by(step));
    }
    values.sort_unstable();
    values.dedup();
    Some(values)
}

/// When `cron` next fires after `now` on `zone`'s clock, in epoch milliseconds.
pub fn next_fire(cron: &str, zone: &Zone, now: f64) -> Option<f64> {
    let parts: Vec<&str> = cron.split_whitespace().collect();
    let [minute, hour, day, month, weekday] = parts[..] else {
        return None;
    };
    let (minutes, hours) = (cron_values(minute, 0, 59)?, cron_values(hour, 0, 23)?);
    let (days, months) = (cron_values(day, 1, 31)?, cron_values(month, 1, 12)?);
    let weekdays: Vec<u32> = cron_values(weekday, 0, 7)?
        .into_iter()
        .map(|d| d % 7)
        .collect();
    // Cron fires on either day field when both are restricted, else on both.
    let either = !day.starts_with('*') && !weekday.starts_with('*');
    let now_s = (now / 1000.0).floor() as i64;
    let today = (now_s + zone.offset_at(now_s)).div_euclid(86_400);
    for date in today..today + 4 * 366 {
        let civil = Zone::utc().civil((date * 86_400) as f64 * 1000.0);
        let (by_day, by_weekday) = (days.contains(&civil.day), weekdays.contains(&civil.weekday));
        let on = if either {
            by_day || by_weekday
        } else {
            by_day && by_weekday
        };
        if !on || !months.contains(&civil.month) {
            continue;
        }
        for hour in &hours {
            for minute in &minutes {
                let local = date * 86_400 + i64::from(*hour) * 3600 + i64::from(*minute) * 60;
                let at = local - zone.offset_at(local - zone.offset_at(local));
                if at > now_s {
                    return Some(at as f64 * 1000.0);
                }
            }
        }
    }
    None
}

fn repeats_of(cron: &str) -> (Repeats, Option<String>, usize) {
    let parts: Vec<&str> = cron.split_whitespace().collect();
    let [minute, hour, "*", "*", weekday] = parts[..] else {
        return (Repeats::Cron, None, 0);
    };
    if !number(minute) || !number(hour) {
        return (Repeats::Cron, None, 0);
    }
    let at = Some(format!("{hour:0>2}:{minute:0>2}"));
    match weekday {
        "*" => (Repeats::Daily, at, 0),
        "1-5" => (Repeats::Weekdays, at, 0),
        day if number(day) => match day.parse::<usize>() {
            Ok(n) if n < 7 => (Repeats::Weekly, at, (n + 6) % 7),
            _ => (Repeats::Cron, None, 0),
        },
        _ => (Repeats::Cron, None, 0),
    }
}

fn time_of(at: &str) -> Option<(u32, u32)> {
    let (hour, minute) = at.trim().split_once(':')?;
    let (hour, minute) = (hour.parse().ok()?, minute.parse().ok()?);
    (hour < 24 && minute < 60).then_some((hour, minute))
}

impl NewSchedule {
    /// Filled in from the Schedule that ran last (else the first listed), or on `here`, this
    /// computer, in its Projects root when there is none; its Workflow is then `pick`ed.
    pub fn prefill(machines: &[SchedulesSuccessItem], here: Option<&str>) -> NewSchedule {
        let latest = machines
            .iter()
            .flat_map(|m| m.schedules.iter().map(move |s| (m, s)))
            .rev()
            .max_by_key(|(_, s)| s.last.as_ref().map(|l| l.occurrence.clone()));
        let Some((machine, from)) = latest else {
            return NewSchedule {
                machine: here.map(str::to_string),
                checkout: TextEdit::new(crate::board::PROJECTS_ROOT_OPTION),
                at: TextEdit::new("07:00"),
                zone: here.map(|_| Zone::here()),
                from: NO_COPY.replace("{machine}", "this computer"),
                ..NewSchedule::default()
            };
        };
        let (repeats, at, day) = repeats_of(&from.cron);
        let ran = if from.last.is_some() {
            "the Schedule that ran last"
        } else {
            "the first Schedule listed"
        };
        NewSchedule {
            zone: Zone::named(&from.tz),
            source: Some((from.name.clone(), machine.name.clone())),
            from: format!("Copied from {} on {}, {ran}.", from.name, machine.name),
            workflow: TextEdit::new(&from.workflow),
            machine: Some(machine.installation.clone()),
            checkout: TextEdit::new(&from.checkout),
            repeats,
            at: TextEdit::new(at.as_deref().unwrap_or("07:00")),
            day,
            cron: TextEdit::new(&from.cron),
            tz: Some(from.tz.clone()),
            copied: Some(from.start.clone()),
            ..NewSchedule::default()
        }
    }

    /// Puts it on `installation`, keeping what it copied; `here` is this computer's.
    pub fn put_on(
        &mut self,
        installation: &str,
        machines: &[SchedulesSuccessItem],
        here: Option<&str>,
    ) {
        if self.machine.as_deref() == Some(installation) {
            return;
        }
        let name = machines
            .iter()
            .find(|m| m.installation == installation)
            .map_or(installation, |m| m.name.as_str());
        self.from = match &self.source {
            Some((schedule, on)) => {
                format!("On {name}, as asked. The rest is copied from {schedule} on {on}.")
            }
            None => {
                let home = here == Some(installation);
                self.zone = home.then(Zone::here);
                self.workflow = TextEdit::default();
                if self.wanted.take().is_some() {
                    self.checkout = TextEdit::new(crate::board::PROJECTS_ROOT_OPTION);
                }
                NO_COPY.replace("{machine}", if home { "this computer" } else { name })
            }
        };
        self.machine = Some(installation.to_string());
    }

    /// Takes the first of the Machine's Workflows that needs no Inputs, where none is named
    /// yet; with none, the fields open to name one.
    pub fn pick(&mut self, workflows: &[WorkflowsSuccessItem]) {
        if !self.workflow.text.trim().is_empty() {
            return;
        }
        let startable = || {
            workflows
                .iter()
                .filter(|w| w.inputs.iter().all(|input| !input.required))
        };
        match startable()
            .find(|w| self.wanted.as_deref() == Some(w.id.as_str()))
            .or_else(|| startable().next())
        {
            Some(one) => self.workflow = TextEdit::new(&one.id),
            None => self.changing = true,
        }
    }

    /// `Next: 15 Oct, 07:00, in 23h 59m.`, on this computer's clock.
    pub fn next_said(&self, now: f64, here: &Zone) -> Option<String> {
        let at = next_fire(&self.cron()?, self.zone.as_ref()?, now)?;
        Some(format!(
            "Next: {}, {}.",
            when_of(at, now, here),
            until(at, now)
        ))
    }

    /// The cron the fields make, if they make one.
    pub fn cron(&self) -> Option<String> {
        if self.repeats == Repeats::Cron {
            let cron = self.cron.text.split_whitespace().collect::<Vec<_>>();
            return (cron.len() == 5).then(|| cron.join(" "));
        }
        let (hour, minute) = time_of(&self.at.text)?;
        let weekday = match self.repeats {
            Repeats::Weekdays => "1-5".to_string(),
            Repeats::Weekly => ((self.day + 1) % 7).to_string(),
            _ => "*".to_string(),
        };
        Some(format!("{minute} {hour} * * {weekday}"))
    }

    /// The cron and its time zone, as a Schedule's row shows them.
    pub fn expression(&self) -> Option<String> {
        let cron = self.cron()?;
        Some(match &self.tz {
            Some(tz) => format!("{cron} {tz}"),
            None => cron,
        })
    }

    /// The one line that says what Create adds.
    pub fn summary(&self, machines: &[SchedulesSuccessItem]) -> String {
        let (workflow, checkout) = (self.workflow.text.trim(), self.checkout.text.trim());
        if workflow.is_empty() || checkout.is_empty() {
            return "Choose a Workflow and the directory it starts in.".into();
        }
        let on = self.machine.as_deref().map_or("no Machine", |i| {
            machines
                .iter()
                .find(|m| m.installation == i)
                .map_or(i, |m| m.name.as_str())
        });
        let when = match self.cron() {
            Some(cron) => cron_words(&cron).unwrap_or_else(|| format!("on cron {cron}")),
            None => "at a time not yet set".into(),
        };
        if checkout == crate::board::PROJECTS_ROOT_OPTION {
            return format!("Start {workflow} on {on} {when}, in its Projects root.");
        }
        format!("Start {workflow} on {on} {when}, in {checkout}.")
    }

    /// The add Create sends, once the fields make one; its name is the Workflow's, made unique
    /// on its Machine.
    pub fn payload(&self, machines: &[SchedulesSuccessItem]) -> Option<ChangeSchedulePayload> {
        let (workflow, checkout) = (self.workflow.text.trim(), self.checkout.text.trim());
        let installation = self.machine.clone()?;
        if workflow.is_empty() || checkout.is_empty() {
            return None;
        }
        let cron = self.cron()?;
        let taken: Vec<&str> = machines
            .iter()
            .filter(|m| m.installation == installation)
            .flat_map(|m| m.schedules.iter().map(|s| s.name.as_str()))
            .collect();
        let name = std::iter::once(workflow.to_string())
            .chain((2..).map(|n| format!("{workflow}-{n}")))
            .find(|name| !taken.contains(&name.as_str()))?;
        let start = match &self.copied {
            Some(copied) if copied.workflow == workflow => ScheduleStart {
                workspace: checkout.into(),
                ..copied.clone()
            },
            _ => ScheduleStart {
                workflow: workflow.into(),
                inputs: Default::default(),
                workspace: checkout.into(),
                verify: vec![],
            },
        };
        Some(ChangeSchedulePayload {
            installation,
            change: Change::Add,
            name,
            cron: Some(Some(cron)),
            tz: self.tz.clone().map(Some),
            start: Some(Some(start)),
            request: None,
        })
    }
}

#[derive(Default)]
pub struct Schedules {
    pub machines: Vec<SchedulesSuccessItem>,
    /// Whether the first listing has come.
    pub listed: bool,
    asks: u64,
    /// The Machines live when the latest listing was asked for; another set asks again.
    asked_live: Option<String>,
    pub moving: Option<Moving>,
    pub adding: Option<NewSchedule>,
    pub told: Told,
}

/// The Machines live now, as a listing of Schedules is asked of them.
fn live_set(app: &App) -> String {
    let mut live: Vec<&str> = app
        .machines
        .iter()
        .filter(|m| app.is_live(m))
        .map(|m| m.machine.installation.as_str())
        .collect();
    live.sort_unstable();
    live.join(" ")
}

impl Schedules {
    /// The sidebar has opened this page.
    pub fn opened(app: &mut App) {
        app.read_schedules();
    }

    /// Every listed Schedule, Machine by Machine.
    pub fn rows(&self) -> Vec<RowView> {
        self.machines
            .iter()
            .flat_map(|m| machine_schedules(m).rows)
            .collect()
    }

    /// The other reachable Machines a Schedule on `from` can move to: installation and name.
    pub fn targets(&self, from: &str) -> Vec<(String, String)> {
        self.machines
            .iter()
            .filter(|m| !m.unreachable && m.problem.is_none() && m.installation != from)
            .map(|m| (m.installation.clone(), m.name.clone()))
            .collect()
    }
}

fn schedules(app: &mut App) -> &mut Schedules {
    &mut app.pages.schedules
}

impl App {
    /// Asks each connected Machine's host for its Schedules; an older ask never wins.
    pub fn read_schedules(&mut self) {
        let Some(core) = &self.core else { return };
        let live = live_set(self);
        let state = &mut self.pages.schedules;
        state.asked_live = Some(live);
        state.asks += 1;
        let ask = state.asks;
        core.request(
            "schedules",
            (),
            move |app: &mut App, listed: Result<Vec<SchedulesSuccessItem>, _>| {
                let state = schedules(app);
                if state.asks != ask {
                    return;
                }
                match listed {
                    Ok(machines) => {
                        state.machines = machines;
                        state.listed = true;
                    }
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    /// The page has drawn with `live` Machines; one that came or went since the listing
    /// was asked for has Schedules of its own, so every Machine is asked again.
    /// Reads the schedules again where the Machines live now differ from those asked; whether
    /// it did.
    pub fn schedules_reach(&mut self, live: &str) -> bool {
        let state = &self.pages.schedules;
        let stale = self.nav.page == crate::shell::Page::Schedules
            && state
                .asked_live
                .as_deref()
                .is_some_and(|asked| asked != live);
        if stale {
            self.read_schedules();
        }
        stale
    }

    fn schedule_said(&mut self, said: Result<String, crate::calls::CallError>) {
        match said {
            Ok(said) => schedules(self).told.say(said, true),
            Err(why) => schedules(self).told.say(why.0, false),
        }
        self.read_schedules();
    }

    /// A row's action: a change asked of its Machine's host, or the move dialog.
    pub fn schedule_action(&mut self, installation: &str, name: &str, action: Action) {
        match schedule_ask(installation, name, action) {
            Ask::Move { from, name } => {
                let to = self
                    .pages
                    .schedules
                    .targets(&from)
                    .first()
                    .map(|t| t.0.clone());
                self.pages.schedules.moving = Some(Moving {
                    from,
                    name,
                    to,
                    ..Moving::default()
                });
            }
            Ask::Change(payload) => {
                let Some(core) = &self.core else { return };
                core.request("changeSchedule", payload, |app: &mut App, said| {
                    app.schedule_said(said)
                });
            }
        }
    }

    /// Puts the New Schedule on `installation`, as chosen under Change….
    pub fn choose_new_schedule_machine(&mut self, installation: &str) {
        let here = self.this_computer();
        let state = &mut self.pages.schedules;
        let Some(new) = state.adding.as_mut() else {
            return;
        };
        new.put_on(installation, &state.machines, here.as_deref());
        self.ask_new_schedule_workflows();
    }

    fn this_computer(&self) -> Option<String> {
        self.machines
            .iter()
            .find(|m| m.machine.profile == "local")
            .map(|m| m.machine.installation.clone())
    }

    pub fn open_new_schedule(&mut self) {
        self.open_new_schedule_on(None);
    }

    /// Opens New Schedule prefilled, on `on` where it is given; with nothing to copy, asks
    /// that Machine which Workflows it can start.
    pub fn open_new_schedule_on(&mut self, on: Option<&str>) {
        let here = self.this_computer();
        let state = &mut self.pages.schedules;
        let mut new = NewSchedule::prefill(&state.machines, here.as_deref());
        if let Some(on) = on {
            new.put_on(on, &state.machines, here.as_deref());
        }
        let latest = self
            .machines
            .iter()
            .filter(|m| Some(m.machine.installation.as_str()) == here.as_deref())
            .flat_map(|m| m.cards.iter().map(move |t| (m, t)))
            .filter(|(_, t)| t.started.is_some())
            .max_by(|(_, a), (_, b)| {
                a.started
                    .unwrap_or(0.0)
                    .total_cmp(&b.started.unwrap_or(0.0))
            });
        match latest {
            Some((machine, task)) if new.source.is_none() && on.is_none() => {
                let installation = machine.machine.installation.clone();
                new.from = format!(
                    "From {}, the latest Task on today's board: its Workflow and checkout.",
                    task.name
                );
                let (task, name) = (task.id.clone(), machine.machine.name.clone());
                state.adding = Some(new);
                self.ask_board_task_runs(installation, task, name);
            }
            _ => {
                state.adding = Some(new);
                self.ask_new_schedule_workflows();
            }
        }
    }

    /// Reads the latest Run of the board's Task, for its Workflow and checkout; the Projects
    /// root stays where it has neither.
    fn ask_board_task_runs(&mut self, installation: String, task: String, machine: String) {
        let (Some(core), Some(new)) = (&self.core, self.pages.schedules.adding.as_mut()) else {
            return;
        };
        new.asks += 1;
        let asked = new.asks;
        core.request(
            "taskRuns",
            serde_json::json!({ "installation": installation, "task": task }),
            move |app: &mut App, read: Result<Option<TaskRunsSuccess>, crate::calls::CallError>| {
                let Some(adding) = schedules(app).adding.as_mut().filter(|a| a.asks == asked)
                else {
                    return;
                };
                let runs = read.ok().flatten().map(|r| r.runs).unwrap_or_default();
                match runs
                    .into_iter()
                    .filter(|r| r.checkout.is_some())
                    .max_by(|a, b| a.created.cmp(&b.created))
                {
                    Some(run) => {
                        adding.checkout =
                            TextEdit::new(run.checkout.as_deref().unwrap_or_default());
                        adding.wanted = Some(run.workflow);
                    }
                    None => adding.from = NO_COPY.replace("{machine}", &machine),
                }
                app.ask_new_schedule_workflows();
            },
        );
    }

    fn ask_new_schedule_workflows(&mut self) {
        let Some(new) = self
            .pages
            .schedules
            .adding
            .as_mut()
            .filter(|new| new.workflow.text.is_empty())
        else {
            return;
        };
        let (Some(installation), Some(core)) = (new.machine.clone(), &self.core) else {
            return;
        };
        new.asks += 1;
        let asked = new.asks;
        core.request(
            "workflows",
            serde_json::json!({ "installation": installation, "project": new.checkout.text.trim() }),
            move |app: &mut App, read: Result<Vec<WorkflowsSuccessItem>, crate::calls::CallError>| {
                if let Some(adding) = schedules(app).adding.as_mut().filter(|a| a.asks == asked) {
                    adding.pick(&read.unwrap_or_default());
                }
            },
        );
    }

    /// Adds the Schedule the New Schedule form says; it closes once added, or says why not.
    pub fn add_schedule(&mut self) {
        let Some(core) = &self.core else { return };
        let state = &mut self.pages.schedules;
        let Some(adding) = state.adding.as_mut().filter(|a| !a.busy) else {
            return;
        };
        let Some(payload) = adding.payload(&state.machines) else {
            return;
        };
        adding.busy = true;
        adding.refused = None;
        core.request(
            "changeSchedule",
            payload,
            |app: &mut App, said: Result<String, crate::calls::CallError>| match (
                said,
                schedules(app).adding.as_mut(),
            ) {
                (Err(why), Some(adding)) => {
                    adding.busy = false;
                    adding.refused = Some(why.0);
                }
                (said, _) => {
                    schedules(app).adding = None;
                    app.schedule_said(said);
                }
            },
        );
    }

    /// Moves the Schedule the dialog names to the Machine chosen there.
    /// The dialog closes once the move is done, or stays saying why not.
    pub fn move_schedule(&mut self) {
        let Some(core) = &self.core else { return };
        let Some(moving) = self.pages.schedules.moving.as_mut() else {
            return;
        };
        let Some(to) = moving.to.clone().filter(|_| !moving.busy) else {
            return;
        };
        moving.busy = true;
        moving.refused = None;
        let payload = MoveSchedulePayload {
            from: moving.from.clone(),
            to,
            name: moving.name.clone(),
            checkout: Some(Some(moving.checkout.text.trim().to_string())),
            request: None,
        };
        core.request(
            "moveSchedule",
            payload,
            |app: &mut App, said: Result<String, crate::calls::CallError>| match (
                said,
                schedules(app).moving.as_mut(),
            ) {
                (Err(why), Some(moving)) => {
                    moving.busy = false;
                    moving.refused = Some(why.0);
                }
                (said, _) => {
                    schedules(app).moving = None;
                    app.schedule_said(said);
                }
            },
        );
    }
}

fn move_dialog(state: &Schedules, k: &Kit, layer: &mut Vec<El>) {
    let Some(moving) = &state.moving else { return };
    let targets = state.targets(&moving.from);
    // The Select's list goes above the dialog that holds its field: an anchored overlay is
    // placed against an element laid out before it.
    let mut above = Vec::new();
    let body = if targets.is_empty() {
        col()
            .px(16.0)
            .pb(16.0)
            .child(muted(k, "No other Machine is reachable to move it to."))
    } else {
        let names: Vec<String> = targets.iter().map(|t| t.1.clone()).collect();
        let current = moving
            .to
            .as_ref()
            .and_then(|to| targets.iter().find(|t| &t.0 == to))
            .map(|t| t.1.clone());
        let chosen = targets.clone();
        let select = Select::new("move-to", &names)
            .label("Machine")
            .current(current.as_deref())
            .open(moving.choosing)
            .on_toggle(|app: &mut App| {
                if let Some(m) = &mut app.pages.schedules.moving {
                    m.choosing = !m.choosing;
                }
            })
            .on_close(|app: &mut App| {
                if let Some(m) = &mut app.pages.schedules.moving {
                    m.choosing = false;
                }
            })
            .on_choose(move |app: &mut App, name: &str, _| {
                if let Some(m) = &mut app.pages.schedules.moving {
                    m.to = chosen.iter().find(|t| t.1 == name).map(|t| t.0.clone());
                    m.choosing = false;
                }
            })
            .build(k, &mut above);
        // Its field keeps the `move-to-trigger` key its list is anchored to.
        let select = el().key("move-to").child(select);
        col()
            .key("move-form")
            .w_full()
            .px(16.0)
            .pb(16.0)
            .gap(12.0)
            .child(Field::new().label("Machine").control(select).build(k))
            .child(
                Field::new()
                    .label("Checkout there")
                    .control(
                        TextInput::new(&moving.checkout)
                            .width(None)
                            .label("Checkout there")
                            .placeholder("The same path")
                            .on_edit(|app: &mut App| {
                                &mut app
                                    .pages
                                    .schedules
                                    .moving
                                    .get_or_insert_with(Moving::default)
                                    .checkout
                            })
                            .on_submit(|app: &mut App, _| app.move_schedule())
                            .build(k)
                            .key("move-checkout"),
                    )
                    .build(k),
            )
            .child(muted(
                k,
                "Its absolute path on that Machine, where it differs; empty keeps the same path.",
            ))
            .children(moving.refused.as_ref().map(|why| {
                toned(k, why.clone(), Tone::Bad)
                    .key("move-refused")
                    .role("alert")
                    .label(why.clone())
            }))
            .child(
                row().w_full().child(el().grow(1.0)).child(
                    Button::new(if moving.busy { "Moving…" } else { "Move" })
                        .variant(ButtonVariant::Contrast)
                        .disabled(moving.busy || moving.to.is_none())
                        .on_press(|app: &mut App| app.move_schedule())
                        .build(k)
                        .key("move-submit"),
                ),
            )
    };
    Dialog::new("move-schedule", format!("Move {} to…", moving.name))
        .width(460.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.schedules.moving = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
    layer.extend(above);
}

fn adding(app: &mut App) -> &mut NewSchedule {
    app.pages
        .schedules
        .adding
        .get_or_insert_with(NewSchedule::default)
}

fn new_schedule_fields(state: &Schedules, new: &NewSchedule, k: &Kit, above: &mut Vec<El>) -> El {
    let targets: Vec<(String, String)> = state
        .machines
        .iter()
        .filter(|m| !m.unreachable && m.problem.is_none())
        .map(|m| (m.installation.clone(), m.name.clone()))
        .collect();
    let names: Vec<String> = targets.iter().map(|t| t.1.clone()).collect();
    let current = new
        .machine
        .as_ref()
        .and_then(|i| targets.iter().find(|t| &t.0 == i))
        .map(|t| t.1.clone());
    let machine = Select::new("new-schedule-machine", &names)
        .label("Machine")
        .current(current.as_deref())
        .open(new.choosing)
        .on_toggle(|app: &mut App| adding(app).choosing ^= true)
        .on_close(|app: &mut App| adding(app).choosing = false)
        .on_choose(move |app: &mut App, name: &str, _| {
            adding(app).choosing = false;
            if let Some(chosen) = targets.iter().find(|t| t.1 == name) {
                app.choose_new_schedule_machine(&chosen.0);
            }
        })
        .build(k, above);
    let text_field =
        |label: &str, edit: &TextEdit, key: &str, field: fn(&mut NewSchedule) -> &mut TextEdit| {
            Field::new()
                .label(label.to_string())
                .control(
                    TextInput::new(edit)
                        .width(None)
                        .label(label.to_string())
                        .on_edit(move |app: &mut App| field(adding(app)))
                        .on_submit(|app: &mut App, _| app.add_schedule())
                        .build(k)
                        .key(key.to_string()),
                )
                .build(k)
        };
    let repeats = SegmentedControl::new(
        &REPEATS_SAID,
        REPEATS.iter().position(|r| *r == new.repeats),
    )
    .label("Repeats")
    .fit()
    .on_pick(|app: &mut App, picked, _| adding(app).repeats = REPEATS[picked])
    .build(k)
    .key("new-schedule-repeats");
    let when = match new.repeats {
        Repeats::Cron => text_field("Cron", &new.cron, "new-schedule-cron", |n| &mut n.cron),
        _ => text_field("At", &new.at, "new-schedule-at", |n| &mut n.at),
    };
    col()
        .w_full()
        .gap(12.0)
        .child(text_field(
            "Workflow",
            &new.workflow,
            "new-schedule-workflow",
            |n| &mut n.workflow,
        ))
        .child(
            Field::new()
                .label("Machine")
                .control(el().key("new-schedule-machine-field").child(machine))
                .build(k),
        )
        .child(text_field(
            "In",
            &new.checkout,
            "new-schedule-checkout",
            |n| &mut n.checkout,
        ))
        .child(Field::new().label("Repeats").control(repeats).build(k))
        .children((new.repeats == Repeats::Weekly).then(|| {
            Field::new()
                .label("On")
                .control(
                    SegmentedControl::new(&WEEK, Some(new.day))
                        .label("On")
                        .fit()
                        .on_pick(|app: &mut App, picked, _| adding(app).day = picked)
                        .build(k)
                        .key("new-schedule-day"),
                )
                .build(k)
        }))
        .child(when)
        .children(
            new.tz
                .clone()
                .map(|tz| muted(k, format!("In {tz}, the time zone it is copied with."))),
        )
}

fn new_schedule_dialog(state: &Schedules, k: &Kit, layer: &mut Vec<El>) {
    let Some(new) = &state.adding else { return };
    let mut above = Vec::new();
    let summary = col()
        .w_full()
        .gap(4.0)
        .child(
            text(new.summary(&state.machines))
                .key("new-schedule-summary")
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .wrap()
                .w_full(),
        )
        .children(
            new.next_said(collie_desktop_protocol::epoch_ms(), &Zone::here())
                .map(|next| {
                    text(next)
                        .key("new-schedule-next")
                        .color(k.c.text_strong)
                        .wrap()
                        .w_full()
                }),
        )
        .children(new.expression().map(|e| {
            text(e)
                .font(k.ty.mono)
                .color(k.c.text_faint)
                .wrap_anywhere()
                .w_full()
        }));
    let fields = new_schedule_fields(state, new, k, &mut above);
    let body = col()
        .key("new-schedule-form")
        .w_full()
        .px(16.0)
        .pb(16.0)
        .gap(12.0)
        .child(prefilled(
            k,
            "new-schedule",
            summary,
            &new.from,
            new.changing,
            |app: &mut App| adding(app).changing ^= true,
            || fields,
        ))
        .children(new.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("new-schedule-refused")
                .role("alert")
                .label(why.clone())
        }))
        .child(
            row().w_full().child(el().grow(1.0)).child(
                Button::new(if new.busy {
                    "Creating…"
                } else {
                    "Create Schedule"
                })
                .variant(ButtonVariant::Contrast)
                .disabled(new.busy || new.payload(&state.machines).is_none())
                .on_press(|app: &mut App| app.add_schedule())
                .build(k)
                .key("new-schedule-create"),
            ),
        );
    Dialog::new("new-schedule", "New Schedule")
        .description("Starts a Workflow on a Machine at a set time. It runs on the Machine, so Desktop need not be open.")
        .width(520.0)
        .fit()
        .open(true)
        .child(body)
        .on_close(|app: &mut App| app.pages.schedules.adding = None)
        .build(collie_desktop_theme::dialog(k.dark), layer);
    layer.extend(above);
}

fn action_button(k: &Kit, row: &RowView, action: Action) -> El {
    let (installation, name) = (row.installation.clone(), row.name.clone());
    Button::new(action.label())
        .variant(if action == Action::Remove {
            ButtonVariant::GhostMuted
        } else {
            ButtonVariant::Ghost
        })
        .control_size(ControlSize::Small)
        .on_press(move |app: &mut App| app.schedule_action(&installation, &name, action))
        .build(k)
        .key(action.key())
        .label(format!(
            "{} {}",
            action.label().trim_end_matches('…'),
            row.name
        ))
}

/// One fact of a Schedule: a faint caption over its value.
fn fact(k: &Kit, caption: &str, value: String, sub: Option<String>) -> El {
    col()
        .w_frac(1.0 / 3.0)
        .min_w(0.0)
        .pr(12.0)
        .gap(2.0)
        .role("group")
        .label(format!("{caption}: {value}"))
        .child(
            text(caption.to_string())
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_faint)
                .a11y_hidden(),
        )
        .child(
            text(value)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .w_full()
                .a11y_hidden(),
        )
        .children(sub.map(|sub| {
            text(sub)
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .wrap_anywhere()
                .w_full()
                .a11y_hidden()
        }))
}

fn schedule_row(k: &Kit, row: &RowView, now: f64, zone: &Zone) -> El {
    let title = rune::row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(if row.paused {
            status::glyph(Status::Held, 14.0, k).label("Paused")
        } else {
            status::glyph(Status::Queued, 14.0, k).label("Scheduled")
        })
        .child(
            text(row.name.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .truncate()
                .shrink(),
        )
        .child(el().grow(1.0))
        .children(row.actions.iter().map(|a| action_button(k, row, *a)));
    let when = match &row.cron_words {
        Some(words) => {
            let mut chars = words.chars();
            let first = chars.next().map(|c| c.to_uppercase().to_string());
            first.unwrap_or_default() + chars.as_str()
        }
        None => row.expression.clone(),
    };
    col()
        .key(format!("schedule-{}", row.name))
        .role("listitem")
        .label(format!("{} on {}", row.name, row.machine))
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(8.0)
        .child(title)
        .child(
            text(format!("{} in {}", row.workflow, row.checkout))
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .truncate()
                .w_full(),
        )
        .child(
            rune::row()
                .w_full()
                .items_start()
                .child(fact(
                    k,
                    "Runs",
                    when,
                    row.cron_words.as_ref().map(|_| row.expression.clone()),
                ))
                .child(fact(k, "Next", next_said(row, now, zone), None))
                .child(fact(k, "Last", last_said(row, now, zone), None)),
        )
}

fn machine_section(k: &Kit, machine: &SchedulesSuccessItem, now: f64, zone: &Zone) -> El {
    let view = machine_schedules(machine);
    let count = match view.state {
        Standing::Listed => {
            let n = view.rows.len();
            format!("{n} Schedule{}", if n == 1 { "" } else { "s" })
        }
        Standing::Empty => "No Schedules".into(),
        Standing::Upgrade => "Needs an upgrade".into(),
        Standing::Unreachable => "Out of reach".into(),
        Standing::Problem => "Not listed".into(),
    };
    let tone = match view.state {
        Standing::Listed | Standing::Empty => Tone::Quiet,
        _ => Tone::Warn,
    };
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text(machine.name.clone())
                .font(k.ty.ui_medium)
                .color(k.c.text_strong),
        )
        .child(
            text(count)
                .font(k.ty.text_small)
                .color(if tone == Tone::Warn {
                    k.c.warning.fg
                } else {
                    k.c.text_faint
                }),
        );
    let mut body = col()
        .key("list")
        .role("list")
        .label(format!("{}'s Schedules", machine.name))
        .w_full()
        .radius(k.radius.lg)
        .fill(k.c.surface_raised_base)
        .border(1.0, k.c.border_weak);
    if view.rows.is_empty() {
        let said = view.said.unwrap_or_default();
        let installation = machine.installation.clone();
        body = body.child(
            col()
                .w_full()
                .px(16.0)
                .py(14.0)
                .gap(10.0)
                .child(toned(k, said, tone).key(format!("schedules-said-{}", machine.profile)))
                .children((view.state == Standing::Empty).then(|| {
                    row().child(
                        Button::new(format!("New Schedule on {}", machine.name))
                            .control_size(ControlSize::Small)
                            .on_press(move |app: &mut App| {
                                app.open_new_schedule_on(Some(&installation))
                            })
                            .build(k)
                            .key("schedule-new-on"),
                    )
                })),
        );
    }
    let n = view.rows.len();
    for (i, one) in view.rows.iter().enumerate() {
        body = body.child(schedule_row(k, one, now, zone));
        if i + 1 < n {
            body = body.child(Divider::horizontal().build(k));
        }
    }
    col()
        .key(format!("schedules-{}", machine.installation))
        .role("group")
        .label(machine.name.clone())
        .w_full()
        .gap(8.0)
        .child(head)
        .child(body)
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.schedules;
    move_dialog(state, k, layer);
    new_schedule_dialog(state, k, layer);
    toasts(
        app,
        &state.told,
        |app: &mut App| &mut app.pages.schedules.told,
        k,
        layer,
    );
    let live = live_set(app);
    let reach = live.clone();
    let marker = el()
        .key(format!("schedules-reach-{live}"))
        .w_full()
        .h(0.0)
        // It moves with every frame of a scroll, which asks nothing new.
        .on_layout_tx(move |app: &mut App, _, tx| {
            if !app.schedules_reach(&reach) {
                tx.live_only();
            }
        });
    let header = row()
        .w_full()
        .gap(16.0)
        .items_start()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(4.0)
                .child(
                    text("Each Machine's Schedules")
                        .role("heading")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(muted(
                    k,
                    "A Schedule is a saved start its Machine's host fires on time, even while Desktop is closed.",
                )),
        )
        .child(
            Button::new("New Schedule")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(!state.listed)
                .on_press(|app: &mut App| app.open_new_schedule())
                .build(k)
                .key("schedule-new"),
        )
        .child(
            Button::new("Refresh")
                .icon(&crate::icons::REFRESH)
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .on_press(|app: &mut App| app.read_schedules())
                .build(k)
                .key("schedules-refresh"),
        );
    let mut children = vec![header];
    if !state.listed {
        children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading each Machine's Schedules…")),
        );
    } else {
        let now = collie_desktop_protocol::epoch_ms();
        let zone = Zone::here();
        children.extend(
            state
                .machines
                .iter()
                .map(|m| machine_section(k, m, now, &zone)),
        );
    }
    let installations: Vec<String> = state
        .machines
        .iter()
        .map(|m| m.installation.clone())
        .collect();
    if let Some(related) = super::common::related_tasks(app, k, &installations, &[]) {
        children.push(related);
    }
    col()
        .key("schedules-page")
        .label("Schedules")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(marker)
        .child(super::common::page(
            "schedules-scroll",
            "Schedules",
            children,
        ))
}
