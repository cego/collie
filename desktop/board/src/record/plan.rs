//! Plan & chat's panel beside the Task chat: the Task's open Decisions, its spec as the host
//! read it, and whether the host says it is ready to hand over.

use super::Record;
use super::overview::{decision, read_of};
use super::view::{fold, heading, markdown, quiet, section};
use crate::App;
use crate::board::answers::open_questions;
use collie_desktop_protocol::generated::{
    Decision, HandOver, Proposal, Task, TaskContextSuccessCurrent, TaskContextSuccessCurrentTicket,
};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

/// `run_plan` is the Run's own plan, drawn where the Task keeps no spec.
pub(super) fn panel(app: &App, record: &Record, run_plan: Option<El>, k: &Kit) -> El {
    let task = app.task_of_record();
    col()
        .key("plan-panel")
        .gap(16.0)
        .w_full()
        .children(task.and_then(|task| decisions(app, record, task, k)))
        .child(spec(app, record, run_plan, k))
        .children(
            task.and_then(|task| task.hand_over.as_ref())
                .map(|h| readiness(h, k)),
        )
}

/// The Task's open Decisions as its card has them: each Run question, and a Proposal.
fn decisions(app: &App, record: &Record, task: &Task, k: &Kit) -> Option<El> {
    app.record_archived().is_none().then_some(())?;
    let mut each: Vec<El> = open_questions(task)
        .into_iter()
        .map(|question| decision(app, record, question, k))
        .collect();
    if let Some(Decision::Proposal(proposal)) = &task.decision {
        let card = format!("{}:{}", record.installation, task.id);
        each.push(proposed(proposal, card, k));
    }
    (!each.is_empty()).then(|| section("plan-decisions", "Needs you", k, each))
}

fn proposed(proposal: &Proposal, card: String, k: &Kit) -> El {
    let actions = proposal.actions.iter().map(|action| {
        let said = if action.allowed {
            action.text.clone()
        } else {
            format!("{} — needs your yes", action.text)
        };
        quiet(said, k)
    });
    col()
        .key("plan-proposal")
        .role("group")
        .label(proposal.text.clone())
        .gap(8.0)
        .padding(12.0)
        .w_full()
        .radius(k.radius.lg)
        .border(1.0, k.c.border_weak)
        .child(
            text(proposal.text.clone())
                .font(k.ty.ui)
                .color(k.c.text_base)
                .wrap()
                .w_full(),
        )
        .children(actions)
        .child(
            row().child(
                Button::new("Review…")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .on_press(move |app: &mut App| app.review(&card))
                    .build(k)
                    .key("plan-proposal-review"),
            ),
        )
}

fn spec(app: &App, record: &Record, run_plan: Option<El>, k: &Kit) -> El {
    let current = read_of(record).and_then(|read| read.current.as_ref());
    let body = match (current, &record.context, run_plan) {
        (Some(current), _, _) => written(app, current, k),
        (None, None, _) => vec![quiet("Reading the Task's spec…", k).key("plan-spec-reading")],
        (None, Some(Err(why)), _) => {
            vec![quiet(format!("Its spec could not be read: {why}"), k).key("plan-spec-unread")]
        }
        (None, Some(Ok(_)), Some(run_plan)) => vec![run_plan],
        (None, Some(Ok(_)), None) => vec![
            quiet("No spec yet", k).key("plan-spec-none"),
            quiet("The Task chat writes it here as you plan.", k),
        ],
    };
    section("plan-spec", "Plan", k, body)
}

fn written(app: &App, current: &TaskContextSuccessCurrent, k: &Kit) -> Vec<El> {
    let mut said = vec![
        quiet(format!("Revision {}", current.revision), k).key("plan-revision"),
        markdown(&current.objective, k).key("plan-objective"),
    ];
    if !current.tickets.is_empty() {
        said.push(heading("Tickets", k));
        said.extend(current.tickets.iter().map(|t| ticket(t, k)));
    }
    let whole = current.text.clone();
    said.push(fold(
        app,
        k,
        "plan-read",
        "plan-spec",
        "Read and review".into(),
        move || markdown(&whole, k),
    ));
    said
}

fn ticket(ticket: &TaskContextSuccessCurrentTicket, k: &Kit) -> El {
    let criteria = match ticket.criteria.len() {
        0 => "no criteria".to_string(),
        1 => "1 criterion".to_string(),
        n => format!("{n} criteria"),
    };
    let about = match ticket.repo.clone().flatten() {
        Some(repo) => format!("{criteria} · {repo}"),
        None => criteria,
    };
    let said = format!("{} {} · {about}", ticket.id, ticket.title);
    row()
        .key(format!("plan-ticket-{}", ticket.id))
        .role("listitem")
        .label(said)
        .gap(8.0)
        .w_full()
        .child(
            text(ticket.id.clone())
                .font(k.ty.text_xsmall)
                .color(k.c.text_faint)
                .w(20.0)
                .a11y_hidden(),
        )
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .min_w(0.0)
                .a11y_hidden()
                .child(
                    text(ticket.title.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .wrap()
                        .w_full(),
                )
                .child(quiet(about, k)),
        )
}

fn counted(n: f64, one: &str, many: &str) -> String {
    if n == 1.0 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// Readiness as the host decided it; Desktop never reads it from the spec.
fn readiness(hand_over: &HandOver, k: &Kit) -> El {
    let counts = format!(
        "{}, {}",
        counted(hand_over.tickets, "ticket", "tickets"),
        counted(hand_over.criteria, "criterion", "criteria")
    );
    let (said, more): (String, Vec<El>) = match (&hand_over.started, hand_over.missing.is_empty()) {
        (Some(run), _) => (format!("Handed to Collie as {run}"), Vec::new()),
        (None, true) => ("Ready to hand over".into(), Vec::new()),
        (None, false) => (
            "Before it can be handed over".into(),
            hand_over
                .missing
                .iter()
                .enumerate()
                .map(|(at, missing)| {
                    text(format!("• {missing}"))
                        .key(format!("plan-missing-{at}"))
                        .label(missing.clone())
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .wrap()
                        .w_full()
                })
                .collect(),
        ),
    };
    col()
        .key("plan-readiness")
        .role("status")
        .label(said.clone())
        .gap(6.0)
        .w_full()
        .child(heading(&said, k))
        .child(quiet(
            format!("Spec revision {}: {counts}", hand_over.revision),
            k,
        ))
        .children(more)
}
