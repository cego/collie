//! What the Flow's inspector says of a Step: its facts, its timing, its notes, and which part
//! of its work it opens on. Copies of `inspectorOf` in `flow.ts`, `step-inspector.ts`,
//! `step-timing.ts` and `step-steering.ts`, which stay their owners.

use super::model::duration;
use crate::record::when::epoch_ms;
use collie_desktop_protocol::generated::{
    Agent, Detail, DetailMr, FlowLinkMr, GlyphState, Node, NodeKind, NodeRun, Note, Place,
    Produces, Review, Verification, VerificationResult, Wait,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    Decision,
    Terminal,
    Why,
    Evidence,
    Log,
    Details,
    Checks,
    Slices,
    Rounds,
    Outputs,
}

fn open_question(node: &NodeRun) -> bool {
    node.questions
        .iter()
        .any(|q| q.open.unwrap_or(q.answered.is_none()))
}

/// The part a Step opens on: what it asks, its live work, why it failed, its proof, its log.
pub fn inspector_part(node: &NodeRun, live: bool) -> Part {
    if node.wait == Some(Wait::Proposal) || open_question(node) {
        return Part::Decision;
    }
    if live
        && (node.state == GlyphState::Running
            || matches!(node.wait, Some(Wait::Stalled | Wait::Parked | Wait::Usage)))
    {
        return Part::Terminal;
    }
    if node.state == GlyphState::Failed {
        return Part::Why;
    }
    if node.kind == NodeKind::Check || node.produces == Some(Produces::Evidence) {
        return Part::Evidence;
    }
    if node.log.flatten().is_none() {
        Part::Details
    } else {
        Part::Log
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartTab {
    pub value: Part,
    pub label: String,
}

/// Whether a Step's agent's terminal can be shown: its Machine is reached and the card lists a
/// live agent of that name, as `live` in `StepWork.vue`.
pub fn step_live(node: &NodeRun, reached: bool, agents: &[Agent]) -> bool {
    let agent = node.agent.clone().flatten();
    reached
        && agent.is_some_and(|agent| {
            agents
                .iter()
                .any(|one| one.name == agent && one.status != "ended")
        })
}

/// Whether a Step is still at its work, so its agent's pane is drawn in its Terminal part.
pub fn at_work(node: &NodeRun) -> bool {
    matches!(
        node.state,
        GlyphState::Running | GlyphState::NeedsYou | GlyphState::Waiting
    )
}

pub fn inspector_parts(node: &NodeRun, live: bool, logs: usize, proofs: usize) -> Vec<PartTab> {
    let mut parts = Vec::new();
    if live {
        parts.push(PartTab {
            value: Part::Terminal,
            label: "Terminal".into(),
        });
    }
    if node.log.flatten().is_some() {
        parts.push(PartTab {
            value: Part::Log,
            label: format!("Log · {logs}"),
        });
    }
    if proofs > 0 {
        parts.push(PartTab {
            value: Part::Evidence,
            label: format!("Evidence · {proofs}"),
        });
    }
    parts
}

pub fn shown_part(chosen: Part, parts: &[PartTab]) -> Part {
    if parts.iter().any(|p| p.value == chosen) {
        chosen
    } else {
        parts.first().map_or(chosen, |p| p.value)
    }
}

pub fn flow_parts(
    node: &NodeRun,
    live: bool,
    logs: usize,
    checks: usize,
    slices: usize,
    rounds: usize,
    outputs: usize,
) -> Vec<PartTab> {
    let mut parts = Vec::new();
    if live {
        parts.push(PartTab {
            value: Part::Terminal,
            label: "Terminal".into(),
        });
    }
    if checks > 0 {
        parts.push(PartTab {
            value: Part::Checks,
            label: format!("Checks · {checks}"),
        });
    }
    if slices > 0 {
        parts.push(PartTab {
            value: Part::Slices,
            label: format!("Slices · {slices}"),
        });
    }
    if rounds > 0 {
        parts.push(PartTab {
            value: Part::Rounds,
            label: format!("Rounds · {rounds}"),
        });
    }
    if outputs > 0 {
        parts.push(PartTab {
            value: Part::Outputs,
            label: format!("Outputs · {outputs}"),
        });
    }
    if node.log.flatten().is_some() {
        parts.push(PartTab {
            value: Part::Log,
            label: format!("Log · {logs}"),
        });
    }
    if parts.is_empty() {
        parts.extend(
            inspector_parts(node, live, logs, checks)
                .into_iter()
                .filter(|part| part.value != Part::Evidence),
        );
    }
    parts
}

pub fn flow_default_part(node: &NodeRun, live: bool, checks: usize) -> Part {
    match inspector_part(node, live) {
        Part::Evidence if checks > 0 => Part::Checks,
        other => other,
    }
}

/// A child Run's node, or a stand-in with the summary's own words when its record has not
/// sent a Flow yet.
pub fn bare_run(id: &str, title: &str, state: GlyphState) -> NodeRun {
    NodeRun {
        id: id.into(),
        title: title.into(),
        kind: NodeKind::Agent,
        description: String::new(),
        role: None,
        declared: true,
        state,
        said: None,
        clock: None,
        wait: None,
        produces: None,
        off_path: false,
        place: None,
        started: None,
        ended: None,
        attempts: Vec::new(),
        ran_on: None,
        questions: Vec::new(),
        wave: None,
        link: None,
        agent: None,
        primary: None,
        actions: None,
        url: None,
        proposal: None,
        log: None,
        why: None,
        evidence: None,
        usual: None,
        long: None,
        pause_target: None,
        notes: None,
        pause: None,
    }
}

pub fn quiet_work(node: &NodeRun) -> &'static str {
    if node.state == GlyphState::Expected {
        "This Step has not started yet."
    } else {
        "This Step left no terminal, log or evidence to show here."
    }
}

/// A Step's lines of the Run's log: from its start to the next Step's, of the tail shown.
#[derive(Debug, Clone, PartialEq)]
pub struct StepLog {
    pub text: Option<String>,
    pub count: usize,
    pub older: Option<&'static str>,
}

pub fn step_lines(
    tail: Option<&Review>,
    first: i64,
    start: Option<i64>,
    starts: &[i64],
) -> StepLog {
    let (Some(Review::Text(tail)), Some(start)) = (tail, start) else {
        return StepLog {
            text: None,
            count: 0,
            older: None,
        };
    };
    let all: Vec<&str> = if tail.text.is_empty() {
        Vec::new()
    } else {
        tail.text
            .strip_suffix('\n')
            .unwrap_or(&tail.text)
            .split('\n')
            .collect()
    };
    let next = starts.iter().copied().filter(|l| *l > start).min();
    let from = (start - first).max(0) as usize;
    let to = next.map_or(all.len(), |n| (n - first).max(0) as usize);
    let lines: Vec<&str> = all
        .get(from.min(all.len())..to.min(all.len()).max(from.min(all.len())))
        .unwrap_or(&[])
        .to_vec();
    StepLog {
        text: Some(if lines.is_empty() {
            String::new()
        } else {
            format!("{}\n", lines.join("\n"))
        }),
        count: lines.len(),
        older: (first > start).then_some("Earlier lines are older than the log shown."),
    }
}

/// The checks recorded for a Step, and for one item or round of it where one is picked.
pub fn step_evidence<'a>(
    checks: &'a [Verification],
    step: &str,
    picked: Option<&NodeRun>,
) -> Vec<&'a Verification> {
    checks
        .iter()
        .filter(|one| {
            if one.step.clone().flatten().as_deref() != Some(step) {
                return false;
            }
            let Some(picked) = picked else { return true };
            let place = one.place.clone().flatten().map(|place| match place {
                Place::Place0(p) => format!("Round {}", p.round),
                Place::Place1(p) => p.item,
            });
            place == picked.place
        })
        .collect()
}

/// How long a Step has run, took, or usually takes.
pub fn step_timing(node: &NodeRun, runs: &[NodeRun], now: f64) -> Option<String> {
    let usual = node.usual.flatten();
    let Some(started) = &node.started else {
        return usual.map(|u| format!("usually {}", duration(u)));
    };
    let elapsed = match &node.ended {
        None => {
            let active = runs
                .iter()
                .rev()
                .find(|r| r.state == GlyphState::Running)
                .and_then(|r| r.started.as_deref())
                .unwrap_or(started);
            let since = epoch_ms(active).map_or(0.0, |at| (now - at).max(0.0));
            format!("{} so far", duration(since))
        }
        Some(ended) => {
            let took = epoch_ms(ended)
                .zip(epoch_ms(started))
                .map_or(0.0, |(e, s)| e - s);
            format!("{} total", duration(took))
        }
    };
    Some(match usual {
        None => elapsed,
        Some(u) => format!("{elapsed}, usually {}", duration(u)),
    })
}

fn is_duration(part: &str) -> bool {
    if part == "under a minute" {
        return true;
    }
    let words: Vec<&str> = part.split(' ').collect();
    let num = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    matches!(words.as_slice(), [n, "min"] | [n, "h"] if num(n))
        || matches!(words.as_slice(), [h, "h", m, "min"] if num(h) && num(m))
}

/// The host's words for a Step, less what its timing and warning already say.
pub fn status_of(node: &NodeRun, timing: Option<&str>) -> Option<String> {
    let long = node.long.flatten().unwrap_or(false);
    let said = node.said.clone().unwrap_or_default();
    let parts: Vec<&str> = said
        .split(" · ")
        .filter(|p| !p.is_empty() && !is_duration(p) && !(long && *p == "Longer than usual"))
        .chain(timing)
        .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fact {
    pub label: String,
    pub value: String,
}

pub fn facts_of(node: &NodeRun, when: impl Fn(&str) -> String) -> Vec<Fact> {
    let fact = |label: &str, value: Option<String>| {
        value
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(|value| Fact {
                label: label.into(),
                value,
            })
    };
    let mut facts: Vec<Fact> = [
        fact("Role", node.role.clone()),
        fact("Agent", node.agent.clone().flatten()),
        fact("Model", node.ran_on.clone()),
        node.started
            .as_deref()
            .and_then(|at| fact("Started", Some(when(at)))),
        node.ended
            .as_deref()
            .and_then(|at| fact("Ended", Some(when(at)))),
    ]
    .into_iter()
    .flatten()
    .collect();
    for (i, attempt) in node.attempts.iter().enumerate().skip(1) {
        let cause = match &attempt.cause {
            Some(c) => crate::flow::written(c),
            None => "retried".into(),
        };
        facts.push(Fact {
            label: format!("Attempt {}", i + 1),
            value: format!("{cause} · {}", when(&attempt.at)),
        });
    }
    for q in &node.questions {
        if let Some(answered) = &q.answered {
            let by =
                q.by.as_ref()
                    .map(|b| format!(" by {b}"))
                    .unwrap_or_default();
            facts.push(Fact {
                label: "Answered".into(),
                value: format!("{}{by}", when(answered)),
            });
        }
    }
    facts
}

pub struct Steering {
    pub pause: Option<String>,
    pub badge: Option<String>,
    pub notes: Vec<Note>,
    pub retry_text: String,
}

pub fn step_steering(node: &NodeRun) -> Steering {
    let notes = node.notes.clone().flatten().unwrap_or_default();
    let unread = notes.iter().filter(|n| n.read.is_none()).count();
    Steering {
        pause: node
            .pause
            .clone()
            .flatten()
            .map(|p| format!("Pauses before {}, as {} asked", node.title, p.by)),
        badge: (unread > 0)
            .then(|| format!("{unread} {}", if unread == 1 { "note" } else { "notes" })),
        notes,
        retry_text: node.why.clone().flatten().unwrap_or_default(),
    }
}

/// A Step's runs and links, which the inspector lists under it.
pub fn entries_of(node: &Node) -> Vec<NodeRun> {
    node.runs
        .iter()
        .cloned()
        .chain(node.links.clone().flatten().unwrap_or_default())
        .collect()
}

/// A check's glyph, as the Evidence tab draws it.
pub fn check_glyph(v: &Verification) -> GlyphState {
    if crate::record::evidence::proved(v) {
        GlyphState::Done
    } else if v.result == VerificationResult::Unstable {
        GlyphState::NeedsYou
    } else {
        GlyphState::Failed
    }
}

fn glyph_rank(state: &GlyphState) -> u8 {
    match state {
        GlyphState::Failed => 3,
        GlyphState::NeedsYou => 2,
        GlyphState::Done => 1,
        GlyphState::Running => 1,
        GlyphState::Waiting => 1,
        GlyphState::Stopped => 1,
        GlyphState::NotRun => 0,
        GlyphState::Expected => 0,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SliceRow {
    pub id: String,
    pub state: GlyphState,
    pub name: Option<String>,
}

/// The Slices a Step's checks name, in the order first seen.
pub fn slices_of(checks: &[&Verification]) -> Vec<SliceRow> {
    let mut rows: Vec<SliceRow> = Vec::new();
    for check in checks {
        let Some(Place::Place1(place)) = check.place.clone().flatten() else {
            continue;
        };
        let state = check_glyph(check);
        for item in place.items {
            let checked = item == place.item;
            if let Some(seen) = rows.iter_mut().find(|row| row.id == item) {
                if checked {
                    let replaced = glyph_rank(&state) > glyph_rank(&seen.state);
                    if replaced {
                        seen.state = state.clone();
                    }
                    if replaced || seen.name.is_none() {
                        seen.name = Some(check.name.clone());
                    }
                }
            } else {
                rows.push(SliceRow {
                    id: item,
                    state: if checked {
                        state.clone()
                    } else {
                        GlyphState::Expected
                    },
                    name: checked.then(|| check.name.clone()),
                });
            }
        }
    }
    rows
}

#[derive(Debug, Clone, PartialEq)]
pub struct RoundRow {
    pub round: i64,
    pub of: Option<i64>,
    pub state: GlyphState,
    pub checks: usize,
    pub seconds: Option<f64>,
}

/// The Rounds a Step's checks name, grouped by round.
pub fn rounds_of(checks: &[&Verification]) -> Vec<RoundRow> {
    let mut rows: Vec<RoundRow> = Vec::new();
    for check in checks {
        let Some(Place::Place0(place)) = check.place.clone().flatten() else {
            continue;
        };
        let state = check_glyph(check);
        match rows.iter_mut().find(|row| row.round == place.round) {
            Some(seen) => {
                seen.checks += 1;
                seen.seconds = match (seen.seconds, check.seconds) {
                    (Some(known), Some(one)) => Some(known + one),
                    _ => None,
                };
                seen.of = seen.of.or(place.of);
                if glyph_rank(&state) > glyph_rank(&seen.state) {
                    seen.state = state.clone();
                }
            }
            None => rows.push(RoundRow {
                round: place.round,
                of: place.of,
                state,
                checks: 1,
                seconds: check.seconds,
            }),
        }
    }
    rows
}

#[derive(Debug, Clone, PartialEq)]
pub struct OutputRow {
    pub name: String,
    pub detail: String,
    pub state: GlyphState,
}

/// A Step's outputs and merge request, as the Outputs part lists them.
pub fn outputs_of(
    detail: Option<&Detail>,
    step: &str,
    change_mr: Option<&FlowLinkMr>,
) -> Vec<OutputRow> {
    let mut rows: Vec<OutputRow> = Vec::new();
    if let Some(detail) = detail {
        for out in &detail.outputs {
            if !step.is_empty() && out.step != step {
                continue;
            }
            rows.push(OutputRow {
                name: out.r#where.clone(),
                detail: out.text.clone(),
                state: match out.state {
                    collie_desktop_protocol::generated::OutputState::Recorded => GlyphState::Done,
                    collie_desktop_protocol::generated::OutputState::Missing => GlyphState::Failed,
                    collie_desktop_protocol::generated::OutputState::Unreadable => {
                        GlyphState::NeedsYou
                    }
                },
            });
        }
        if let Some(DetailMr::Details(mr)) = &detail.mr {
            let name = format!("MR !{}", mr.iid.trim_start_matches('!'));
            if !rows.iter().any(|row| row.name == name) {
                rows.push(OutputRow {
                    name,
                    detail: mr.title.clone(),
                    state: GlyphState::Done,
                });
            }
        }
    }
    if let Some(mr) = change_mr {
        let name = format!("MR {}", mr.id);
        if !rows.iter().any(|row| row.name == name) {
            rows.push(OutputRow {
                name,
                detail: mr
                    .url
                    .clone()
                    .or_else(|| mr.state.clone().map(|state| format!("{state:?}")))
                    .unwrap_or_default(),
                state: GlyphState::Done,
            });
        }
    }
    rows
}

/// A child Run's Step lines of its own log, from its node's start to the next Step's.
pub fn child_log(
    detail: Option<&Detail>,
    node: &NodeRun,
    lane: Option<&collie_desktop_protocol::generated::Lane>,
) -> StepLog {
    let starts: Vec<i64> = lane
        .map(|lane| lane.nodes.iter().filter_map(|n| n.log.flatten()).collect())
        .unwrap_or_default();
    step_lines(
        detail.and_then(|d| d.tail.as_ref()),
        detail.and_then(|d| d.log_start.flatten()).unwrap_or(0),
        node.log.flatten(),
        &starts,
    )
}
