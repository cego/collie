//! The Flow tab's state apart from its drawing: a Run's Steps as phases, the Change runs a
//! workflow Step started grouped by Wave, what each shows, the rollups, filters and Attention
//! items drawn from them, which item is focused, and where a key moves it.

use super::Spot;
use collie_desktop_protocol::generated::{
    DetailFlow, FlowLinkMr, FlowLinkMrState, FlowLinkWait, GlyphState, Node, NodeKind, NodeRun,
    Wait,
};
use rune::Key;

/// What a Step, Change or micro-step shows, refining the host's state where it says more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shown {
    Done,
    /// Done, with its merge request open.
    Ready,
    Running,
    NeedsYou,
    Failed,
    Held,
    Queued,
    Skipped,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Filter {
    #[default]
    All,
    Active,
    NeedsYou,
    Done,
    Queued,
    Held,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Density {
    #[default]
    Detailed,
    Compact,
}

impl Density {
    pub fn toggled(self) -> Density {
        match self {
            Density::Detailed => Density::Compact,
            Density::Compact => Density::Detailed,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct MicroStep {
    pub id: String,
    pub label: String,
    pub shown: Shown,
    pub started: Option<f64>,
    pub ended: Option<f64>,
}

/// A check a Change run's own records carry.
#[derive(Debug, Clone, PartialEq)]
pub struct LinkCheck {
    pub id: String,
    pub name: String,
    pub state: GlyphState,
    pub at: Option<f64>,
}

/// A Change run a workflow Step started, as its embedded link summary says it.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    /// The Step's run entry it is listed as.
    pub entry: String,
    /// Its own Run, once started.
    pub run: Option<String>,
    pub name: String,
    pub shown: Shown,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub agent: Option<String>,
    pub heartbeat: Option<String>,
    pub heartbeat_at: Option<f64>,
    pub attention: Option<String>,
    pub attention_at: Option<f64>,
    pub mr: Option<FlowLinkMr>,
    pub pause: Option<String>,
    pub checks: Vec<LinkCheck>,
    pub steps: Vec<MicroStep>,
    pub started: Option<f64>,
    pub ended: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Wave {
    pub n: u32,
    pub changes: Vec<Change>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Phase {
    pub spot: Spot,
    pub title: String,
    pub shown: Shown,
    pub said: Option<String>,
    pub pause: Option<String>,
    pub waves: Vec<Wave>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Graph {
    pub phases: Vec<Phase>,
}

/// What the Inspector shows: a Step, or a Change run of one and perhaps one of its micro-steps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Step(Spot),
    Change {
        step: Spot,
        entry: String,
        micro: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rollup {
    pub active: usize,
    pub needs_you: usize,
    pub done: usize,
    pub queued: usize,
    pub held: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Attention {
    pub target: Target,
    pub title: String,
    pub said: Option<String>,
    /// What the item it opens shows: needs you or failed.
    pub shown: Shown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Crumb {
    pub label: String,
    pub to: Option<Target>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Press {
    Go(Target),
    /// The Inspector's sub-view at this index.
    View(usize),
}

/// A span in whole units: `42s`, `4m 18s`, `1h 12m`, `2h`.
pub fn duration(ms: f64) -> String {
    let secs = (ms.max(0.0) / 1000.0).floor() as u64;
    let (mins, hours) = (secs / 60, secs / 3600);
    match (hours, mins % 60, secs % 60) {
        (0, 0, s) => format!("{s}s"),
        (0, m, 0) => format!("{m}m"),
        (0, m, s) => format!("{m}m {s}s"),
        (h, 0, _) => format!("{h}h"),
        (h, m, _) => format!("{h}h {m}m"),
    }
}

/// A Change's name as an older host titles it, less the root repository's `.--`.
pub fn clean_name(raw: &str) -> String {
    raw.strip_prefix(".--").unwrap_or(raw).into()
}

fn shown_of(state: &GlyphState, wait: Option<&FlowLinkWait>) -> Shown {
    let shown = match state {
        GlyphState::Done => Shown::Done,
        GlyphState::Running | GlyphState::Waiting => Shown::Running,
        GlyphState::NeedsYou => Shown::NeedsYou,
        GlyphState::Failed => Shown::Failed,
        GlyphState::Stopped => Shown::Stopped,
        GlyphState::NotRun => Shown::Skipped,
        GlyphState::Expected => Shown::Queued,
    };
    match (shown, wait) {
        (Shown::Running | Shown::NeedsYou | Shown::Queued, Some(FlowLinkWait::Hold)) => Shown::Held,
        (
            Shown::Running | Shown::NeedsYou | Shown::Queued,
            Some(FlowLinkWait::Decision | FlowLinkWait::Approval),
        ) => Shown::NeedsYou,
        _ => shown,
    }
}

/// What a Step's own run shows, held when it waits on a hold.
pub fn step_shown(state: &GlyphState, wait: Option<&Wait>) -> Shown {
    shown_of(
        state,
        (wait == Some(&Wait::Hold)).then_some(&FlowLinkWait::Hold),
    )
}

fn phase_wait(node: &Node) -> Option<FlowLinkWait> {
    (node.wait == Some(Wait::Hold)).then_some(FlowLinkWait::Hold)
}

fn phase_said(node: &Node) -> Option<String> {
    let open = node
        .questions
        .iter()
        .find(|q| q.open == Some(true))
        .and_then(|q| q.text.clone().flatten());
    open.or_else(|| node.said.clone())
        .or_else(|| node.why.clone().flatten())
        .filter(|said| !said.is_empty())
}

/// A Change from a workflow Step's entry, its summary read from the link the host embedded.
pub fn change_of(entry: &NodeRun) -> Change {
    let link = entry.link.clone().flatten();
    let wait = link
        .as_ref()
        .and_then(|l| l.wait.clone())
        .or_else(|| (entry.wait == Some(Wait::Hold)).then_some(FlowLinkWait::Hold));
    let state = link.as_ref().map_or(&entry.state, |l| &l.state);
    let mr = link.as_ref().and_then(|l| l.mr.clone());
    let open = mr.as_ref().is_some_and(|mr| {
        !matches!(
            mr.state,
            Some(FlowLinkMrState::Merged | FlowLinkMrState::Closed)
        )
    });
    let shown = match shown_of(state, wait.as_ref()) {
        Shown::Done if open => Shown::Ready,
        shown => shown,
    };
    let link = link.unwrap_or_else(|| collie_desktop_protocol::generated::NodeLink {
        run: None,
        machine: None,
        state: entry.state.clone(),
        said: None,
        as_of: None,
        can_resume: None,
        clock: None,
        name: None,
        branch: None,
        title: None,
        model: None,
        agent: None,
        heartbeat: None,
        heartbeat_at: None,
        started: None,
        ended: None,
        wait: None,
        attention: None,
        attention_at: None,
        mr: None,
        checks: None,
        steps: None,
    });
    Change {
        entry: entry.id.clone(),
        run: link.run,
        name: link.name.unwrap_or_else(|| clean_name(&entry.title)),
        shown,
        branch: link.branch,
        model: link.model,
        agent: link.agent,
        heartbeat: link.heartbeat,
        heartbeat_at: link.heartbeat_at,
        attention: link.attention,
        attention_at: link.attention_at,
        mr,
        pause: entry.pause.clone().flatten().map(|pause| pause.by),
        checks: link
            .checks
            .unwrap_or_default()
            .into_iter()
            .map(|check| LinkCheck {
                id: check.id,
                name: check.name,
                state: check.state,
                at: check.at,
            })
            .collect(),
        steps: link
            .steps
            .unwrap_or_default()
            .into_iter()
            .map(|step| MicroStep {
                shown: shown_of(&step.state, step.wait.as_ref()),
                id: step.id,
                label: step.label,
                started: step.started,
                ended: step.ended,
            })
            .collect(),
        started: link.started,
        ended: link.ended,
    }
}

/// The host glyph a refined Change or micro-step state came from.
pub fn glyph_of(shown: Shown) -> GlyphState {
    match shown {
        Shown::Done | Shown::Ready => GlyphState::Done,
        Shown::Running => GlyphState::Running,
        Shown::NeedsYou => GlyphState::NeedsYou,
        Shown::Failed => GlyphState::Failed,
        Shown::Held => GlyphState::Waiting,
        Shown::Queued => GlyphState::Expected,
        Shown::Skipped => GlyphState::NotRun,
        Shown::Stopped => GlyphState::Stopped,
    }
}

/// The first Wave of `node`'s Change entries still waiting to start.
pub fn queued_wave(node: &Node) -> Option<u32> {
    node.runs
        .iter()
        .filter(|entry| entry.state == GlyphState::Expected)
        .filter_map(|entry| entry.wave.flatten())
        .map(|wave| wave.max(1.0) as u32)
        .min()
}

fn phase_of(run: &str, node: &Node) -> Phase {
    let mut waves: Vec<Wave> = Vec::new();
    let changes = node
        .runs
        .iter()
        .filter(|_| node.kind == NodeKind::Workflow)
        .filter(|entry| entry.link.clone().flatten().is_some());
    for entry in changes {
        let n = entry.wave.flatten().map_or(1, |w| w.max(1.0) as u32);
        match waves.iter_mut().find(|w| w.n == n) {
            Some(wave) => wave.changes.push(change_of(entry)),
            None => waves.push(Wave {
                n,
                changes: vec![change_of(entry)],
            }),
        }
    }
    waves.sort_by_key(|w| w.n);
    let wait = phase_wait(node);
    Phase {
        spot: Spot {
            run: run.into(),
            node: node.id.clone(),
        },
        title: node.title.clone(),
        shown: shown_of(&node.state, wait.as_ref()),
        said: phase_said(node),
        pause: node.pause.clone().flatten().map(|pause| pause.by),
        waves,
    }
}

/// The Steps of `run`'s lane, each workflow Step with the Change runs it started by Wave, and
/// the Task's Release row below them.
pub fn graph(flow: &DetailFlow, run: &str) -> Graph {
    let lane = flow
        .lanes
        .iter()
        .find(|lane| lane.run == run)
        .or_else(|| {
            flow.current
                .as_ref()
                .and_then(|cur| flow.lanes.iter().find(|lane| lane.run == cur.run))
        })
        .or_else(|| flow.lanes.first());
    let mut phases: Vec<Phase> = lane
        .map(|lane| {
            lane.nodes
                .iter()
                .map(|node| phase_of(&lane.run, node))
                .collect()
        })
        .unwrap_or_default();
    if let Some(release) = &flow.release {
        phases.extend(release.iter().map(|node| phase_of("release", node)));
    }
    Graph { phases }
}

fn bucket(shown: Shown) -> Option<Filter> {
    match shown {
        Shown::Running => Some(Filter::Active),
        Shown::NeedsYou => Some(Filter::NeedsYou),
        Shown::Done | Shown::Ready => Some(Filter::Done),
        Shown::Queued => Some(Filter::Queued),
        Shown::Held => Some(Filter::Held),
        Shown::Failed => Some(Filter::Failed),
        Shown::Skipped | Shown::Stopped => None,
    }
}

fn change_asks(change: &Change) -> bool {
    matches!(change.shown, Shown::NeedsYou | Shown::Failed)
        || change
            .steps
            .iter()
            .any(|step| matches!(step.shown, Shown::NeedsYou | Shown::Failed))
}

/// Whether a Step's state is its own rather than a workflow Step's rollup of its Changes.
fn phase_own(phase: &Phase) -> bool {
    phase.waves.is_empty()
        || phase.shown == Shown::Held
        || (matches!(phase.shown, Shown::NeedsYou | Shown::Failed)
            && !phase.waves.iter().flat_map(|w| &w.changes).any(change_asks))
}

/// Each item the graph counts: a Step's own state, and each Change run.
fn counted(graph: &Graph) -> impl Iterator<Item = Shown> + '_ {
    graph.phases.iter().flat_map(|phase| {
        let changes = phase.waves.iter().flat_map(|w| &w.changes).map(|c| c.shown);
        phase_own(phase)
            .then_some(phase.shown)
            .into_iter()
            .chain(changes)
    })
}

pub fn rollup(graph: &Graph) -> Rollup {
    let mut sum = Rollup::default();
    for shown in counted(graph) {
        match bucket(shown) {
            Some(Filter::Active) => sum.active += 1,
            Some(Filter::NeedsYou) => sum.needs_you += 1,
            Some(Filter::Done) => sum.done += 1,
            Some(Filter::Queued) => sum.queued += 1,
            Some(Filter::Held) => sum.held += 1,
            Some(Filter::Failed) => sum.failed += 1,
            Some(Filter::All) | None => {}
        }
    }
    sum
}

pub fn matches(filter: Filter, shown: Shown) -> bool {
    filter == Filter::All || bucket(shown) == Some(filter)
}

/// Every phase still, with only the Change runs `filter` matches and no Wave left empty.
pub fn filtered(graph: &Graph, filter: Filter) -> Graph {
    let mut kept = graph.clone();
    for phase in &mut kept.phases {
        for wave in &mut phase.waves {
            wave.changes.retain(|c| matches(filter, c.shown));
        }
        phase.waves.retain(|w| !w.changes.is_empty());
    }
    kept
}

/// The micro-step a Change opens on: what needs the human, failed, runs, or last finished.
pub fn best_micro(change: &Change) -> Option<String> {
    let first = |wanted: Shown| change.steps.iter().find(|s| s.shown == wanted);
    first(Shown::NeedsYou)
        .or_else(|| first(Shown::Failed))
        .or_else(|| first(Shown::Running))
        .or_else(|| {
            change
                .steps
                .iter()
                .rev()
                .find(|s| matches!(s.shown, Shown::Done | Shown::Ready))
        })
        .or_else(|| change.steps.first())
        .map(|s| s.id.clone())
}

fn change_target(phase: &Phase, change: &Change, micro: Option<String>) -> Target {
    Target::Change {
        step: phase.spot.clone(),
        entry: change.entry.clone(),
        micro,
    }
}

fn change_ask_target(phase: &Phase, change: &Change) -> Target {
    let micro_asks = change
        .steps
        .iter()
        .any(|step| matches!(step.shown, Shown::NeedsYou | Shown::Failed));
    if matches!(change.shown, Shown::NeedsYou | Shown::Failed) && !micro_asks {
        change_target(phase, change, None)
    } else {
        change_target(phase, change, best_micro(change))
    }
}

pub fn attention(graph: &Graph) -> Vec<Attention> {
    let asks = |shown: Shown| matches!(shown, Shown::NeedsYou | Shown::Failed);
    let mut items = Vec::new();
    for phase in &graph.phases {
        if phase_own(phase) && asks(phase.shown) {
            items.push(Attention {
                target: Target::Step(phase.spot.clone()),
                title: phase.title.clone(),
                said: phase.said.clone(),
                shown: phase.shown,
            });
        }
        for change in phase.waves.iter().flat_map(|w| &w.changes) {
            if change_asks(change) {
                let target = change_ask_target(phase, change);
                let shown = match &target {
                    Target::Change {
                        micro: Some(micro), ..
                    } => change
                        .steps
                        .iter()
                        .find(|step| &step.id == micro)
                        .map_or(change.shown, |step| step.shown),
                    _ => change.shown,
                };
                items.push(Attention {
                    target,
                    title: change.name.clone(),
                    said: change.attention.clone(),
                    shown,
                });
            }
        }
    }
    items
}

/// Every focusable item in order: a Step that owns its state, each micro-step of a Change,
/// and a Change whose own attention state its micro-steps do not carry.
fn leaves(graph: &Graph) -> Vec<(Target, Shown)> {
    let mut all = Vec::new();
    for phase in &graph.phases {
        if phase_own(phase) {
            all.push((Target::Step(phase.spot.clone()), phase.shown));
        }
        for change in phase.waves.iter().flat_map(|w| &w.changes) {
            if change.steps.is_empty() {
                all.push((change_target(phase, change, None), change.shown));
            }
            for step in &change.steps {
                all.push((
                    change_target(phase, change, Some(step.id.clone())),
                    step.shown,
                ));
            }
            if !change.steps.is_empty()
                && change_asks(change)
                && !change
                    .steps
                    .iter()
                    .any(|step| matches!(step.shown, Shown::NeedsYou | Shown::Failed))
            {
                all.push((change_target(phase, change, None), change.shown));
            }
        }
    }
    all
}

/// Where Flow opens: what needs the human, else what failed, else what runs, else the latest done.
pub fn auto_focus(graph: &Graph) -> Option<Target> {
    let all = leaves(graph);
    let first = |wanted: Shown| all.iter().find(|(_, s)| *s == wanted);
    first(Shown::NeedsYou)
        .or_else(|| first(Shown::Failed))
        .or_else(|| first(Shown::Running))
        .or_else(|| {
            all.iter()
                .rev()
                .find(|(_, s)| matches!(s, Shown::Done | Shown::Ready))
        })
        .or_else(|| all.first())
        .map(|(target, _)| target.clone())
}

fn found<'a>(graph: &'a Graph, target: &Target) -> Option<(&'a Phase, Option<&'a Change>)> {
    let step = match target {
        Target::Step(step) | Target::Change { step, .. } => step,
    };
    let phase = graph.phases.iter().find(|p| &p.spot == step)?;
    let Target::Change { entry, micro, .. } = target else {
        return Some((phase, None));
    };
    let change = phase
        .waves
        .iter()
        .flat_map(|w| &w.changes)
        .find(|c| &c.entry == entry)?;
    micro
        .as_ref()
        .is_none_or(|id| change.steps.iter().any(|s| &s.id == id))
        .then_some((phase, Some(change)))
}

/// The item chosen while the graph still has it, else where Flow would open.
pub fn refocus(graph: &Graph, selected: Option<&Target>) -> Option<Target> {
    selected
        .filter(|t| found(graph, t).is_some())
        .cloned()
        .or_else(|| auto_focus(graph))
}

/// The Inspector's path to `target`: `Change runs › Wave 1 › security › Review`.
pub fn crumbs(graph: &Graph, target: &Target) -> Vec<Crumb> {
    let Some((phase, change)) = found(graph, target) else {
        return Vec::new();
    };
    let to_step = || Some(Target::Step(phase.spot.clone()));
    let Some(change) = change else {
        return vec![Crumb {
            label: phase.title.clone(),
            to: None,
        }];
    };
    let wave = phase
        .waves
        .iter()
        .find(|w| w.changes.iter().any(|c| c.entry == change.entry))
        .map_or(1, |w| w.n);
    let micro = match target {
        Target::Change {
            micro: Some(id), ..
        } => change.steps.iter().find(|s| &s.id == id),
        _ => None,
    };
    let mut path = vec![
        Crumb {
            label: phase.title.clone(),
            to: to_step(),
        },
        Crumb {
            label: format!("Wave {wave}"),
            to: to_step(),
        },
        Crumb {
            label: change.name.clone(),
            to: micro.map(|_| change_target(phase, change, None)),
        },
    ];
    path.extend(micro.map(|step| Crumb {
        label: step.label.clone(),
        to: None,
    }));
    path
}

/// What `key` does from `at`; nothing while a text input or the terminal takes the keys.
pub fn pressed(graph: &Graph, at: Option<&Target>, key: &Key, typing: bool) -> Option<Press> {
    if typing {
        return None;
    }
    if let Key::Text(typed) = key
        && let Ok(n @ 1..=5) = typed.parse::<usize>()
    {
        return Some(Press::View(n - 1));
    }
    let rows: Vec<Target> = graph
        .phases
        .iter()
        .flat_map(|phase| {
            let changes = phase.waves.iter().flat_map(|w| &w.changes);
            std::iter::once(Target::Step(phase.spot.clone()))
                .chain(changes.map(|c| change_target(phase, c, None)))
        })
        .collect();
    let navigates = matches!(
        key,
        Key::Up | Key::Down | Key::Left | Key::Right | Key::Enter
    ) || matches!(key, Key::Text(t) if t == "j" || t == "k");
    let Some(given) = at else {
        return navigates
            .then(|| rows.first().cloned().map(Press::Go))
            .flatten();
    };
    let (phase, change, hidden_parent) = match found(graph, given) {
        Some((phase, change)) => (phase, change, false),
        None => {
            let parent = match given {
                Target::Change { step, .. } => Target::Step(step.clone()),
                Target::Step(_) => {
                    return navigates
                        .then(|| rows.first().cloned().map(Press::Go))
                        .flatten();
                }
            };
            let Some((phase, _)) = found(graph, &parent) else {
                return navigates
                    .then(|| rows.first().cloned().map(Press::Go))
                    .flatten();
            };
            (phase, None, true)
        }
    };
    let row = match (given, change) {
        (Target::Change { .. }, Some(change)) => change_target(phase, change, None),
        _ => Target::Step(phase.spot.clone()),
    };
    let i = rows.iter().position(|r| *r == row)?;
    let micro = match given {
        Target::Change { micro, .. } if !hidden_parent => micro.as_deref(),
        _ => None,
    };
    let along = |by: isize| {
        let change = change?;
        let last = change.steps.len().checked_sub(1)? as isize;
        let now = micro.and_then(|id| change.steps.iter().position(|s| s.id == id));
        let next = now.map_or(0, |n| (n as isize + by).clamp(0, last));
        let id = change.steps[next as usize].id.clone();
        Some(change_target(phase, change, Some(id)))
    };
    let to = match key {
        Key::Text(t) if t == "j" => rows.get(i + 1).cloned().or(Some(row)),
        Key::Down => rows.get(i + 1).cloned().or(Some(row)),
        Key::Text(t) if t == "k" => Some(rows[i.saturating_sub(1)].clone()),
        Key::Up => Some(rows[i.saturating_sub(1)].clone()),
        Key::Right => along(1),
        Key::Left => along(-1),
        Key::Enter => change
            .filter(|_| micro.is_none())
            .and_then(|change| Some(change_target(phase, change, Some(best_micro(change)?)))),
        Key::Escape => match (change, micro) {
            (Some(change), Some(_)) => Some(change_target(phase, change, None)),
            (Some(_), None) => Some(Target::Step(phase.spot.clone())),
            (None, _) => None,
        },
        _ => None,
    };
    if hidden_parent && to.is_none() && (navigates || *key == Key::Escape) {
        return Some(Press::Go(Target::Step(phase.spot.clone())));
    }
    to.map(Press::Go)
}
