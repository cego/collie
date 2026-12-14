//! Plan & chat's panel beside the Task chat: the Task's open Decisions, its spec as the host
//! read it, and whether the host says it is ready to hand over.

use super::Record;
use super::overview::{decision, read_of};
use super::view::{heading, markdown, quiet, section, ticket_files};
use crate::App;
use crate::board::answers::open_questions;
use crate::board::view::proposed;
use collie_desktop_protocol::generated::{
    Decision, HandOver, Task, TaskContextSuccessCurrent, TaskContextSuccessCurrentTicket,
};
use rune::{El, ScrollSpec, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

const SUMMARY_MAX_H: f32 = 240.0;
const RUN_PLAN_MIN_H: f32 = 240.0;

/// `run_plan` is the Run's own plan, drawn below the spec when the Task keeps one.
pub(super) fn panel(app: &App, record: &Record, run_plan: Option<El>, k: &Kit) -> El {
    let task = app.task_of_record();
    let panel = col()
        .key("plan-panel")
        .gap(16.0)
        .w_full()
        .children(task.and_then(|task| decisions(app, record, task, k)));
    let panel = match run_plan {
        Some(run_plan) => panel
            .grow(1.0)
            .min_h(0.0)
            .children(
                read_of(record)
                    .and_then(|read| read.current.as_ref())
                    .map(|_| {
                        col()
                            .key("plan-summary")
                            .max_h(SUMMARY_MAX_H)
                            .min_h(0.0)
                            .w_full()
                            .scroll(ScrollSpec {
                                stick_bottom: false,
                            })
                            .scroll_edge_fade(16.0)
                            .child(spec(record, k))
                    }),
            )
            .child(
                col()
                    .grow(1.0)
                    .min_h(RUN_PLAN_MIN_H)
                    .w_full()
                    .child(run_plan),
            ),
        None => panel.child(spec(record, k)),
    };
    panel.children(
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
    if let Some(Decision::Proposal(proposal)) = &task.decision
        && let Some(placed) = app.placed_at(&record.machine, &task.id)
    {
        each.push(proposed(
            proposal,
            placed.key,
            "plan",
            placed.as_of.is_none(),
            k,
        ));
    }
    (!each.is_empty()).then(|| section("plan-decisions", "Needs you", k, each))
}

fn spec(record: &Record, k: &Kit) -> El {
    let current = read_of(record).and_then(|read| read.current.as_ref());
    let body = match (current, &record.context) {
        (Some(current), _) => written(current, k),
        (None, None) => vec![quiet("Reading the Task's spec…", k).key("plan-spec-reading")],
        (None, Some(Err(why))) => {
            vec![quiet(format!("Its spec could not be read: {why}"), k).key("plan-spec-unread")]
        }
        (None, Some(Ok(_))) => vec![
            quiet("No spec yet", k).key("plan-spec-none"),
            quiet("The Task chat writes it here as you plan.", k),
        ],
    };
    section("plan-spec", "Plan", k, body)
}

fn written(current: &TaskContextSuccessCurrent, k: &Kit) -> Vec<El> {
    let mut said = vec![
        row()
            .gap(12.0)
            .center_y()
            .w_full()
            .child(
                quiet(format!("Revision {}", current.revision), k)
                    .key("plan-revision")
                    .grow(1.0)
                    .min_w(0.0),
            )
            .child(read_and_review(k)),
        markdown(&current.objective, k).key("plan-objective"),
    ];
    if !current.tickets.is_empty() {
        said.push(heading("Tickets", k));
        said.extend(
            ticket_files(current)
                .into_iter()
                .map(|(path, t)| ticket(&path["ticket:".len()..], t, k)),
        );
    }
    said
}

fn read_and_review(k: &Kit) -> El {
    Button::new("Read and review")
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .on_press(|app: &mut App| app.read_spec(Some("SPEC.md".into())))
        .build(k)
        .key("plan-read")
}

fn ticket(at: &str, ticket: &TaskContextSuccessCurrentTicket, k: &Kit) -> El {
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
        .key(format!("plan-ticket-{at}"))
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
