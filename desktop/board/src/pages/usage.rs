//! The Usage page: one section per Subscription account across the live Machines, each
//! window's use and reset (ADR-0049). A port of the page half of
//! `desktop/src/shared/usage.ts`, `useUsage` and `UsagePage.vue`.

use super::clock::{Zone, ago, epoch_ms, reset_phrase};
use super::common::{heading, muted, page, related_tasks};
use super::settings::agents::fallback_values;
use super::settings::registry::text_of;
use crate::App;
use crate::board::model::Shown;
use crate::calls::Stop;
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    FallbacksPayload, FallbacksSuccessItem, FlockSettingsSuccess, LiveItem, Source, Subscription,
    UsageSuccessItem, UsageSuccessItemReading as Reading, Window, WindowKind,
};
use rune::{El, Span, col, el, rich, row, spacer, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, ControlSize, Kit, Spinner,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub use crate::status::Level;

fn name_of(subscription: &Subscription) -> &'static str {
    match subscription {
        Subscription::Claude => "Claude",
        Subscription::Chatgpt => "ChatGPT",
        Subscription::Antigravity => "Antigravity",
    }
}

fn order_of(subscription: &Subscription) -> u8 {
    match subscription {
        Subscription::Claude => 0,
        Subscription::Chatgpt => 1,
        Subscription::Antigravity => 2,
    }
}

fn source_of(source: &Source) -> &'static str {
    match source {
        Source::ClaudeUsage => "Claude's usage endpoint",
        Source::ClaudeStatusLine => "a Claude status line",
        Source::CodexAppServer => "Codex's app server",
        Source::AgyUsage => "Antigravity's usage command",
    }
}

/// A window as it stands at `now`: once its reset has passed it is unused, whatever was read.
pub(crate) fn current(window: &Window, now: f64) -> Window {
    match window.resets_at.as_deref().and_then(epoch_ms) {
        Some(at) if at <= now => Window {
            used_percent: 0.0,
            reached: false,
            ..window.clone()
        },
        _ => window.clone(),
    }
}

fn is_full(window: &Window) -> bool {
    window.reached || window.used_percent >= 100.0
}

const HOUR_MS: f64 = 3_600_000.0;

/// How much of the window has passed, 0–100; `None` where its length or reset is not known,
/// or the reset is further off than the window is long.
fn pace_of(window: &Window, now: f64) -> Option<f64> {
    let length = match window.kind {
        WindowKind::Session => 5.0 * HOUR_MS,
        WindowKind::Weekly | WindowKind::WeeklyModel => 7.0 * 24.0 * HOUR_MS,
        WindowKind::Other => return None,
    };
    let resets = window.resets_at.as_deref().and_then(epoch_ms)?;
    let left = resets - now;
    (left > 0.0 && left <= length).then(|| (length - left) / length * 100.0)
}

fn pace_said(used: f64, pace: f64, full: bool) -> &'static str {
    if full {
        "used up"
    } else if used > pace + 15.0 {
        "ahead of pace"
    } else if used >= 85.0 {
        "nearly used up"
    } else {
        "under pace"
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub key: String,
    pub subscription: Subscription,
    pub account: Option<String>,
    pub label: Option<String>,
    /// Its newest reading that has windows, and the Machine that read it.
    pub newest: Option<(Reading, String)>,
    /// Each live Machine logged in to it, with its own reading, in the Flock's order.
    pub machines: Vec<(String, Reading)>,
}

// ChatGPT's account id is its workspace's, shared by every seat, so its email tells seats apart.
fn account_key(reading: &Reading, machine: &str) -> String {
    let sub = match reading.subscription {
        Subscription::Claude => "claude",
        Subscription::Chatgpt => "chatgpt",
        Subscription::Antigravity => "antigravity",
    };
    match (&reading.account, &reading.subscription) {
        (None, _) => format!("{sub}:on {machine}"),
        (Some(account), Subscription::Chatgpt) => format!(
            "{sub}:{account}:{}",
            reading.account_label.as_deref().unwrap_or("")
        ),
        (Some(account), _) => format!("{sub}:{account}"),
    }
}

/// The live Machines' readings, one group per Subscription account.
pub fn usage_accounts(machines: &[UsageSuccessItem], live: &[String]) -> Vec<Account> {
    let mut groups: Vec<Account> = Vec::new();
    for profile in live {
        for machine in machines.iter().filter(|m| &m.profile == profile) {
            for reading in &machine.readings {
                let key = account_key(reading, &machine.name);
                let at = match groups.iter().position(|g| g.key == key) {
                    Some(at) => at,
                    None => {
                        groups.push(Account {
                            key,
                            subscription: reading.subscription.clone(),
                            account: reading.account.clone(),
                            label: reading.account_label.clone(),
                            newest: None,
                            machines: vec![],
                        });
                        groups.len() - 1
                    }
                };
                let group = &mut groups[at];
                if group.label.is_none() {
                    group.label = reading.account_label.clone();
                }
                let newer = !reading.windows.is_empty()
                    && group.newest.as_ref().is_none_or(|(newest, _)| {
                        epoch_ms(&reading.at).unwrap_or(f64::NAN)
                            > epoch_ms(&newest.at).unwrap_or(f64::NAN)
                    });
                if newer {
                    group.newest = Some((reading.clone(), machine.name.clone()));
                }
                group.machines.push((machine.name.clone(), reading.clone()));
            }
        }
    }
    groups.sort_by(|a, b| {
        order_of(&a.subscription)
            .cmp(&order_of(&b.subscription))
            .then_with(|| match (&a.label, &b.label) {
                (Some(a), Some(b)) => a.cmp(b),
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, None) => std::cmp::Ordering::Equal,
            })
    });
    groups
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowView {
    pub key: String,
    pub label: String,
    /// 0–100, rounded.
    pub percent: u32,
    pub level: Level,
    /// `resets 14:00 (in 2h 10m)`; `None` where the source gives no reset.
    pub reset: Option<String>,
    /// How much of the window has passed, 0–100, and whether use is ahead of it.
    pub pace: Option<(u32, &'static str)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Section {
    pub key: String,
    /// `Claude · max · me@example.com`.
    pub title: String,
    pub windows: Vec<WindowView>,
    /// `as of 3 minutes ago · read on vm-mk · Claude's usage endpoint`; `None` with no windows.
    pub said: Option<String>,
    /// Each live Machine logged in to it, with its own reading's problem.
    pub machines: Vec<(String, Option<String>)>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct PageView {
    pub sections: Vec<Section>,
    /// A reading that could not be matched to an account, and a Machine that gave no readings.
    pub not_read: Vec<(String, String)>,
}

fn windows_of(reading: &Reading, now: f64, zone: &Zone) -> Vec<WindowView> {
    reading
        .windows
        .iter()
        .enumerate()
        .map(|(i, raw)| {
            let window = current(raw, now);
            let full = is_full(&window);
            let pace = pace_of(&window, now);
            WindowView {
                key: format!("{i}:{}", window.label),
                label: window.label.clone(),
                percent: if full {
                    100
                } else {
                    window.used_percent.round() as u32
                },
                level: Level::of(window.used_percent, pace, full),
                reset: window
                    .resets_at
                    .as_deref()
                    .map(|at| reset_phrase(at, now, zone)),
                pace: pace.map(|pace| {
                    (
                        pace.round() as u32,
                        pace_said(window.used_percent, pace, full),
                    )
                }),
            }
        })
        .collect()
}

fn title_of(reading: &Reading) -> String {
    [
        Some(name_of(&reading.subscription).to_string()),
        reading.plan.clone(),
        reading.account_label.clone(),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ")
}

/// The Usage page: one section per Subscription account across the live Machines.
pub fn usage_page(
    machines: &[UsageSuccessItem],
    live: &[String],
    now: f64,
    zone: &Zone,
) -> PageView {
    let sections = usage_accounts(machines, live)
        .into_iter()
        .filter(|a| a.account.is_some() || a.newest.is_some())
        .map(|account| {
            let titled = match &account.newest {
                Some((reading, _)) => reading.clone(),
                None => account
                    .machines
                    .iter()
                    .skip(1)
                    .fold(&account.machines[0], |a, b| {
                        if epoch_ms(&b.1.at) > epoch_ms(&a.1.at) {
                            b
                        } else {
                            a
                        }
                    })
                    .1
                    .clone(),
            };
            Section {
                key: account.key.clone(),
                title: title_of(&titled),
                windows: account
                    .newest
                    .as_ref()
                    .map(|(r, _)| windows_of(r, now, zone))
                    .unwrap_or_default(),
                said: account.newest.as_ref().map(|(reading, machine)| {
                    format!(
                        "as of {} · read on {machine} · {}",
                        ago(&reading.at, now),
                        source_of(&reading.source)
                    )
                }),
                machines: account
                    .machines
                    .iter()
                    .map(|(name, reading)| (name.clone(), reading.problem.clone()))
                    .collect(),
            }
        })
        .collect();
    let mut not_read = Vec::new();
    for profile in live {
        for machine in machines.iter().filter(|m| &m.profile == profile) {
            if let Some(problem) = &machine.problem {
                not_read.push((profile.clone(), format!("{}: {problem}", machine.name)));
            }
            for (i, reading) in machine.readings.iter().enumerate() {
                if reading.account.is_none() && reading.windows.is_empty() {
                    let mut said = format!("{} · {}", machine.name, name_of(&reading.subscription));
                    if let Some(problem) = &reading.problem {
                        said = format!("{said}: {problem}");
                    }
                    not_read.push((format!("{profile}:{i}"), said));
                }
            }
        }
    }
    PageView { sections, not_read }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct FallbackFold {
    /// The agent the Flock chose, then each fallback in order.
    pub chain: Vec<String>,
    /// `build of run-1 is on codex/default`, for each agent now on one of the fallbacks.
    pub in_use: Vec<String>,
    /// A Machine that could not say which agents are on a fallback.
    pub not_read: Vec<String>,
}

/// What happens when an allowance runs out: the configured chain, and the agents on it now.
pub fn fallback_fold(
    settings: Option<&FlockSettingsSuccess>,
    machines: &[FallbacksSuccessItem],
) -> FallbackFold {
    let value = |key: &str| text_of(settings.and_then(|s| s.settings.get(key)?.value.as_ref()));
    let (harness, model) = (value("harness"), value("model"));
    let head = match (harness.is_empty(), model.is_empty()) {
        (true, _) => "each Step's own agent".into(),
        (false, true) => harness,
        (false, false) => format!("{harness}/{model}"),
    };
    FallbackFold {
        chain: std::iter::once(head)
            .chain(fallback_values(&value("fallbacks")))
            .collect(),
        in_use: machines
            .iter()
            .flat_map(|machine| &machine.fallbacks)
            .map(|one| {
                format!(
                    "{} of {} is on {}, fallen back from {}",
                    one.agent, one.run, one.on, one.from
                )
            })
            .collect(),
        not_read: machines
            .iter()
            .filter_map(|m| Some(format!("{}: {}", m.name, m.problem.as_ref()?)))
            .collect(),
    }
}

/// Each live agent on the board, by its Machine and Run.
fn live_agents(machines: &[Shown]) -> Vec<LiveItem> {
    let mut live: Vec<LiveItem> = Vec::new();
    for shown in machines {
        let installation = &shown.machine.installation;
        for agent in shown.cards.iter().flat_map(|task| &task.agents) {
            if agent.status == "ended" {
                continue;
            }
            match live
                .iter_mut()
                .find(|one| &one.installation == installation && one.run == agent.run)
            {
                Some(one) if one.agents.contains(&agent.name) => {}
                Some(one) => one.agents.push(agent.name.clone()),
                None => live.push(LiveItem {
                    installation: installation.clone(),
                    run: agent.run.clone(),
                    agents: vec![agent.name.clone()],
                }),
            }
        }
    }
    live
}

#[derive(Default)]
pub struct Usage {
    pub machines: Vec<UsageSuccessItem>,
    pub fallbacks: Vec<FallbacksSuccessItem>,
    /// Counts the fallback reads, so an older one never wins.
    fallback_asks: u64,
    /// The fallback fold was opened or closed by hand, against how it opens by itself, since
    /// a fallback last started or ended.
    pub fold_turned: bool,
    settings: Option<Stop>,
    pub listed: bool,
    /// When the shown reading was answered, in epoch milliseconds.
    pub read_at: Option<f64>,
    pub reading: bool,
    /// Counts the asks, so an older ask never wins.
    asks: Arc<AtomicU64>,
    zone: Option<Zone>,
}

impl Usage {
    /// The sidebar has opened this page: reads Usage now; the shell asks again each minute.
    pub fn opened(app: &mut App) {
        if app.pages.usage.zone.is_none() {
            app.pages.usage.zone = Some(Zone::here());
        }
        if let Some(core) = app.core.clone() {
            if let Some(stop) = app.pages.usage.settings.take() {
                stop();
            }
            app.pages.usage.settings = Some(core.stream(
                "flockSettings",
                (),
                |app: &mut App, read: Result<FlockSettingsSuccess, _>| {
                    app.pages.settings.flock_read(read)
                },
            ));
        }
        app.read_usage();
    }
}

fn ask_usage(core: &crate::calls::Core<App>, asks: &AtomicU64) {
    let ask = asks.fetch_add(1, Ordering::SeqCst) + 1;
    core.request(
        "usage",
        (),
        move |app: &mut App, read: Result<Vec<UsageSuccessItem>, _>| {
            let state = &mut app.pages.usage;
            if state.asks.load(Ordering::SeqCst) != ask {
                return;
            }
            state.reading = false;
            if let Ok(machines) = read {
                state.machines = machines;
                state.read_at = Some(collie_desktop_protocol::epoch_ms());
            }
            state.listed = true;
        },
    );
}

impl App {
    /// Asks each connected Machine's host for its Usage; an older ask never wins.
    pub fn read_usage(&mut self) {
        let Some(core) = &self.core else { return };
        self.pages.usage.reading = true;
        ask_usage(core, &self.pages.usage.asks);
        if self.nav.page == Page::Usage {
            self.pages.usage.fallback_asks += 1;
            let ask = self.pages.usage.fallback_asks;
            core.request(
                "fallbacks",
                FallbacksPayload {
                    live: live_agents(&self.machines),
                },
                move |app: &mut App, read: Result<Vec<FallbacksSuccessItem>, _>| {
                    let state = &mut app.pages.usage;
                    if state.fallback_asks != ask {
                        return;
                    }
                    if let Ok(machines) = read {
                        let in_use = |all: &[FallbacksSuccessItem]| {
                            all.iter().any(|machine| !machine.fallbacks.is_empty())
                        };
                        if in_use(&machines) != in_use(&state.fallbacks) {
                            state.fold_turned = false;
                        }
                        state.fallbacks = machines;
                    }
                },
            );
        }
    }
}

const LABEL_W: f32 = 120.0;
const PERCENT_W: f32 = 48.0;
const FOLD: &str = "What happens when an allowance runs out";

fn meter_label(window: &WindowView) -> String {
    match window.pace {
        Some((pace, said)) => format!(
            "{}: {}%, {said}, {pace}% of the window has passed",
            window.label, window.percent
        ),
        None => format!("{}: {}%", window.label, window.percent),
    }
}

fn meter(k: &Kit, window: &WindowView) -> El {
    let fill = crate::status::color(k, window.level.tone());
    let track = el()
        .h(6.0)
        .w_full()
        .radius(3.0)
        .fill(k.c.layer_03)
        .clip_soft(0.0)
        .child(
            el().h_full()
                .w_frac((window.percent as f32 / 100.0).clamp(0.0, 1.0))
                .radius(3.0)
                .fill(fill),
        );
    let now = window.pace.map(|(pace, _)| {
        row()
            .key("pace-marker")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .child(el().w_frac(pace as f32 / 100.0).h_full())
            .child(el().w(2.0).h_full().radius(1.0).fill(k.c.text_strong))
    });
    let reset = window.reset.clone().unwrap_or_default();
    let sub = match window.pace {
        None if reset.is_empty() => None,
        Some((_, said)) => {
            let lead = if reset.is_empty() {
                String::new()
            } else {
                format!("{reset} · ")
            };
            let (weight, color) = match said {
                "ahead of pace" => (Some(500.0), k.c.warning.fg),
                "under pace" => (None, k.c.text_faint),
                _ => (Some(500.0), k.c.danger.fg),
            };
            let mut span = Span::new(lead.len(), lead.len() + said.len()).color(color);
            if let Some(weight) = weight {
                span = span.weight(weight);
            }
            let tail = if said == "ahead of pace" {
                ": at this rate it runs out before it resets"
            } else {
                ""
            };
            Some(
                rich(format!("{lead}{said}{tail}"), vec![span]).key(format!("pace-{}", window.key)),
            )
        }
        None => Some(text(reset).wrap()),
    }
    .map(|sub| sub.font(k.ty.text_xsmall).color(k.c.text_faint).w_full());
    let bar = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .child(col().w_full().h(14.0).pt(4.0).child(track).children(now))
        .children(sub);
    row()
        .key(format!("window-{}", window.key))
        .role("progressbar")
        .label(meter_label(window))
        .w_full()
        .gap(12.0)
        .items_start()
        .child(
            text(window.label.clone())
                .font(k.ty.text_small_medium)
                .color(k.c.text_base)
                .w(LABEL_W)
                .wrap()
                .a11y_hidden(),
        )
        .child(bar.a11y_hidden())
        .child(
            row().w(PERCENT_W).justify_end().child(
                text(format!("{}%", window.percent))
                    .font(k.ty.text_small_medium)
                    .color(if window.level == Level::Ok {
                        k.c.text_base
                    } else {
                        fill
                    })
                    .a11y_hidden(),
            ),
        )
}

fn section(k: &Kit, section: &Section) -> El {
    let mut parts = section.title.splitn(3, " · ");
    let subscription = parts.next().unwrap_or_default().to_string();
    let (plan, rest) = (parts.next(), parts.next());
    let (as_of, read) = match section.said.as_deref().map(|s| s.split_once(" · ")) {
        Some(Some((as_of, read))) => (Some(as_of.to_string()), Some(read.to_string())),
        _ => (None, None),
    };
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            text(subscription)
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .a11y_hidden(),
        )
        .children(plan.map(|plan| {
            Badge::new(plan.to_string())
                .variant(BadgeVariant::Subtle)
                .build(k)
                .a11y_hidden()
        }))
        .children(rest.map(|rest| {
            text(rest.to_string())
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .truncate()
                .shrink()
                .a11y_hidden()
        }))
        .child(spacer())
        .children(as_of.map(|as_of| text(as_of).font(k.ty.text_xsmall).color(k.c.text_faint)));
    let mut meters = col().w_full().gap(14.0);
    for window in &section.windows {
        meters = meters.child(meter(k, window));
    }
    let mut who = row().w_full().flex_wrap().gap(4.0).child(
        text("Logged in on")
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint),
    );
    for (i, (name, problem)) in section.machines.iter().enumerate() {
        let comma = if i + 1 < section.machines.len() {
            ","
        } else {
            ""
        };
        who = who.child(
            text(match problem {
                None => format!("{name}{comma}"),
                Some(_) => name.clone(),
            })
            .font(k.ty.text_xsmall_medium)
            .color(k.c.text_muted),
        );
        if let Some(problem) = problem {
            who = who.child(
                text(format!("({problem}){comma}"))
                    .font(k.ty.text_xsmall)
                    .color(k.c.warning.fg),
            );
        }
    }
    who = who.children(read.map(|read| {
        text(format!("· {read}"))
            .font(k.ty.text_xsmall)
            .color(k.c.text_faint)
    }));
    super::common::panel(k, format!("usage-{}", section.key), section.title.clone())
        .w(360.0)
        .grow(1.0)
        .padding(18.0)
        .gap(16.0)
        .child(head)
        .children((!section.windows.is_empty()).then_some(meters))
        .child(who)
}

fn fallbacks(app: &App, k: &Kit, fold: &FallbackFold) -> El {
    let in_use = !fold.in_use.is_empty();
    let open = in_use != app.pages.usage.fold_turned;
    let mut chain = row().w_full().flex_wrap().gap(6.0).center_y();
    for (i, agent) in fold.chain.iter().enumerate() {
        if i > 0 {
            chain = chain.child(text("→").font(k.ty.text_small).color(k.c.text_faint));
        }
        chain = chain.child(
            Badge::new(agent.clone())
                .variant(BadgeVariant::Subtle)
                .build(k),
        );
    }
    let body = col()
        .w_full()
        .gap(8.0)
        .pl(8.0)
        .pb(4.0)
        .child(
            text("Run agents")
                .font(k.ty.text_small_medium)
                .color(k.c.text_strong),
        )
        .child(chain)
        .children(fold.in_use.iter().map(|line| {
            super::common::toned(k, line.clone(), super::common::Tone::Warn)
        }))
        .child(muted(
            k,
            "An agent that falls back says so on its card only when it happens, and switches back when usage returns.",
        ))
        .children(fold.not_read.iter().map(|line| muted(k, line.clone())))
        .child(
            row().child(
                Button::new("Change in Settings")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|app: &mut App| app.open_page(Page::Settings))
                    .build(k)
                    .key("usage-fallbacks-settings"),
            ),
        );
    let mut fold_el = Collapsible::new(FOLD, open)
        .arrow_always()
        .trailing(
            text(if in_use {
                "a fallback is in use"
            } else {
                "agents fall back, then switch back"
            })
            .font(k.ty.text_small)
            .color(k.c.text_faint),
        )
        .on_toggle(|app: &mut App| app.pages.usage.fold_turned = !app.pages.usage.fold_turned);
    if open {
        fold_el = fold_el.child(body);
    }
    fold_el.build(k).key("usage-fallbacks")
}

pub fn view(app: &App, k: &Kit, _layer: &mut Vec<El>) -> El {
    let state = &app.pages.usage;
    let live: Vec<String> = super::machines::rows(app)
        .into_iter()
        .filter(|r| r.state.is_live())
        .map(|r| r.profile)
        .collect();
    let zone = state.zone.clone().unwrap_or_default();
    let now = app.board.now();
    let shown = usage_page(&state.machines, &live, now, &zone);
    let read = match state.read_at {
        _ if state.reading && !state.listed => "Asking each live Machine…".to_string(),
        Some(at) => format!(
            "Read at {} from each live Machine, and again every minute",
            super::clock::when_of(at, now, &zone)
        ),
        None => "Read from each live Machine every minute".to_string(),
    };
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
                    text("Usage")
                        .role("heading")
                        .font(k.ty.body_medium)
                        .color(k.c.text_strong),
                )
                .child(muted(
                    k,
                    "The marker on each bar is now. A bar left of it is under pace.",
                ))
                .child(
                    text(read)
                        .key("usage-read")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_faint)
                        .wrap()
                        .w_full(),
                ),
        )
        .child(
            row()
                .gap(8.0)
                .center_y()
                .children(
                    state
                        .reading
                        .then(|| Spinner::new().size(12.0).build(k).key("usage-reading")),
                )
                .child(
                    Button::new("Read again")
                        .icon(&crate::icons::REFRESH)
                        .variant(ButtonVariant::Outline)
                        .control_size(ControlSize::Small)
                        .disabled(state.reading)
                        .on_press(|app: &mut App| app.read_usage())
                        .build(k)
                        .key("usage-refresh"),
                ),
        );
    let mut children = vec![header];
    if state.listed && shown.sections.is_empty() && shown.not_read.is_empty() {
        children.push(muted(k, "No live Machine has reported usage yet."));
    }
    if !shown.sections.is_empty() {
        children.push(
            row()
                .w_full()
                .flex_wrap()
                .gap(16.0)
                .items_start()
                .children(shown.sections.iter().map(|s| section(k, s))),
        );
    }
    if !shown.not_read.is_empty() {
        children.push(
            col()
                .key("not-read")
                .w_full()
                .gap(6.0)
                .child(heading(k, "Not read"))
                .children(
                    shown
                        .not_read
                        .iter()
                        .map(|(key, said)| muted(k, said.clone()).key(format!("not-read-{key}"))),
                ),
        );
    }
    children.push(fallbacks(
        app,
        k,
        &fallback_fold(app.pages.settings.flock.as_ref(), &state.fallbacks),
    ));
    let installations: Vec<String> = live
        .iter()
        .filter_map(|profile| {
            app.machines
                .iter()
                .find(|shown| &shown.machine.profile == profile)
                .map(|shown| shown.machine.installation.clone())
        })
        .collect();
    if let Some(related) = related_tasks(app, k, &installations, &[]) {
        children.push(related);
    }
    page("usage-page", "Usage", children)
}
