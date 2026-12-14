//! The Task's Runs as the Flow lists them: newest first, the open one expanded and every
//! other folded to one line saying what it did to each merge request and its Disposition.

use super::when::when_of;
use collie_desktop_protocol::generated::{
    ChangeDid, Offer, PushedHead, Settled, Task, TaskChangesSuccess, TaskRun, TaskRunsSuccess,
};

/// A Disposition's words beside a Run's own status; `to` is the Run they choose, on the
/// Machine named `on` when it is another.
#[derive(Debug, Clone, PartialEq)]
pub struct Mark {
    pub said: String,
    pub to: Option<String>,
    pub on: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunLine {
    pub run: String,
    pub n: usize,
    pub open: bool,
    pub said: String,
    pub greyed: bool,
    pub marks: Vec<Mark>,
}

fn did_words(did: &ChangeDid, heads: &[PushedHead], label: &str) -> String {
    match did {
        ChangeDid::Opened => format!("opened {label}"),
        ChangeDid::Pushed => match heads.len() {
            1 => format!("pushed 1 head to {label}"),
            n => format!("pushed {n} heads to {label}"),
        },
        ChangeDid::None => format!("no change to {label}"),
        ChangeDid::NotRecorded => format!("pushes to {label} not recorded"),
    }
}

/// What `run` did to each of the Task's merge requests; nothing where its host does not say.
fn mr_words(run: &str, changes: Option<&TaskChangesSuccess>) -> Vec<String> {
    let mut said: Vec<String> = Vec::new();
    for change in changes.map_or(&[][..], |c| c.changes.as_slice()) {
        let listed = change
            .runs
            .iter()
            .filter(|one| one.run == run)
            .filter_map(|one| Some((one.did.as_ref()?, one.heads.as_deref().unwrap_or(&[]))));
        let pushed = change
            .pushers
            .iter()
            .flatten()
            .filter(|one| one.run == run)
            .map(|one| (&one.did, one.heads.as_slice()));
        for (did, heads) in listed.chain(pushed) {
            let words = did_words(did, heads, &change.label);
            if !said.contains(&words) {
                said.push(words);
            }
        }
    }
    said
}

fn settled(kind: &Settled) -> &'static str {
    match kind {
        Settled::Merged => "merged",
        Settled::Abandoned => "abandoned",
        Settled::Superseded => "superseded",
    }
}

/// Every Run of the read page, newest first, numbered from the Task's first; `open` is expanded.
pub fn run_lines(
    read: &TaskRunsSuccess,
    changes: Option<&TaskChangesSuccess>,
    open: &str,
    machine: &dyn Fn(&str) -> String,
    now: f64,
) -> Vec<RunLine> {
    let total = read.runs.len() + read.older.max(0.0) as usize;
    let number = |run: &str| {
        read.runs
            .iter()
            .position(|one| one.run == run)
            .map_or_else(|| format!("Run {run}"), |at| format!("Run {}", total - at))
    };
    let line = |at: usize, one: &TaskRun| {
        let mut said = vec![
            format!("Run {}", total - at),
            one.workflow.clone(),
            one.state.clone(),
            when_of(&one.created, now),
            format!("on {}", machine(&one.installation)),
        ];
        said.extend(mr_words(&one.run, changes));
        let mut marks = Vec::new();
        let mut greyed = false;
        if let Some(disposition) = &one.disposition {
            greyed = disposition.kind == Settled::Superseded;
            marks.push(match (&disposition.kind, &disposition.successor) {
                (Settled::Superseded, Some(next)) => match &next.machine {
                    Some(on) => Mark {
                        said: format!("superseded by Run {} on {on}", next.run),
                        to: Some(next.run.clone()),
                        on: Some(on.clone()),
                    },
                    None => Mark {
                        said: format!("superseded by {}", number(&next.run)),
                        to: Some(next.run.clone()),
                        on: None,
                    },
                },
                (Settled::Superseded, None) => Mark {
                    said: format!("superseded: {}", disposition.r#ref),
                    to: None,
                    on: None,
                },
                (kind, _) => Mark {
                    said: settled(kind).into(),
                    to: None,
                    on: None,
                },
            });
        }
        for from in one.takes_over_from.iter().flatten() {
            marks.push(Mark {
                said: format!("takes over from {}", number(from)),
                to: Some(from.clone()),
                on: None,
            });
        }
        RunLine {
            run: one.run.clone(),
            n: total - at,
            open: one.run == open,
            said: said.join(" · "),
            greyed,
            marks,
        }
    };
    read.runs
        .iter()
        .enumerate()
        .map(|(at, one)| line(at, one))
        .collect()
}

/// A Run of the Task the "Mark superseded by…" picker offers.
#[derive(Debug, Clone, PartialEq)]
pub struct Later {
    pub run: String,
    pub said: String,
}

fn total_of(read: &TaskRunsSuccess) -> usize {
    read.runs.len() + read.older.max(0.0) as usize
}

/// `run`'s number in the Task and its state, where the read lists it.
pub fn numbered(read: &TaskRunsSuccess, run: &str) -> Option<(usize, String)> {
    let at = read.runs.iter().position(|one| one.run == run)?;
    Some((total_of(read) - at, read.runs[at].state.clone()))
}

/// The Task's Runs admitted after `run`, newest first: none for its newest.
pub fn later_runs(read: &TaskRunsSuccess, run: &str) -> Vec<Later> {
    let total = total_of(read);
    let at = read.runs.iter().position(|one| one.run == run).unwrap_or(0);
    read.runs[..at]
        .iter()
        .enumerate()
        .map(|(i, one)| Later {
            run: one.run.clone(),
            said: format!("Run {} · {} · {}", total - i, one.workflow, one.state),
        })
        .collect()
}

/// The offer that takes over `run`, while it is the Task's latest Run and parked or failed.
pub fn take_over(read: &TaskRunsSuccess, run: &str, card: Option<&Task>) -> Option<Offer> {
    let latest = read.runs.first().filter(|one| one.run == run)?;
    let card = card?;
    let parked = card.run == run && matches!(card.park, Some(Some(_)));
    if latest.state != "failed" && !parked {
        return None;
    }
    card.offers
        .as_deref()
        .unwrap_or(card.offer.as_slice())
        .iter()
        .find(|one| one.takes_over == Some(true) && one.run.as_deref().unwrap_or(&card.run) == run)
        .cloned()
}
