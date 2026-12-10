//! A Task's Details: the raw facts kept about it, in a drawer beside the board or its record.

use super::Dialog;
use super::model::fallback_of;
use crate::App;
use crate::record::tabs::{park_line, recovery_of};
use crate::record::when::{epoch_ms, minutes};
use crate::record::{fact, facts_tab};
use collie_desktop_protocol::generated::{Task, TaskRun};
use rune::{El, col, el, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit};

const WIDTH: f32 = 440.0;

fn close(app: &mut App) {
    app.stop_details();
    app.board.dialog = None;
}

fn group(key: &str, said: &str, k: &Kit, body: impl IntoIterator<Item = El>) -> El {
    col()
        .key(key.to_string())
        .role("group")
        .label(said.to_string())
        .gap(6.0)
        .w_full()
        .child(
            text(said.to_string())
                .font(k.ty.text_small_medium)
                .color(k.c.text_strong),
        )
        .children(body)
}

fn line(said: String, k: &Kit) -> El {
    text(said)
        .font(k.ty.text_xsmall)
        .color(k.c.text_base)
        .wrap_anywhere()
        .w_full()
        .selectable(true)
}

fn task_facts(task: &Task, machine: &str, k: &Kit) -> Vec<El> {
    let rows = [
        Some(("Reference", format!("{machine}:{}", task.id))),
        task.branch.clone().map(|b| ("Branch", b)),
        Some(("Machine", machine.to_string())),
        task.drift.clone().map(|d| ("Drift", d)),
        fallback_of(task).map(|f| ("Agents fall back to", f.to_string())),
        task.linear
            .as_ref()
            .map(|l| ("Linear", l.identifier.clone())),
    ];
    let mut shown = vec![
        col().gap(6.0).w_full().children(
            rows.into_iter()
                .flatten()
                .map(|(label, value)| fact(label, value, k)),
        ),
    ];
    let held: Vec<El> = task
        .held
        .clone()
        .into_iter()
        .chain(
            task.held_by
                .as_ref()
                .map(|h| format!("Held by {}: {}", h.by, h.reason)),
        )
        .map(|said| line(said, k))
        .collect();
    if !held.is_empty() {
        shown.push(group("details-held", "Held", k, held));
    }
    let recovery = recovery_of(
        task.park.as_ref().and_then(Option::as_ref),
        task.recovery.as_deref(),
        usize::MAX,
    );
    let park = task.park.as_ref().and_then(Option::as_ref).map(park_line);
    if park.is_some() || !recovery.history.is_empty() {
        shown.push(group(
            "details-park",
            "Park",
            k,
            park.into_iter()
                .chain(recovery.history)
                .map(|said| line(said, k)),
        ));
    }
    shown
}

fn took(run: &TaskRun) -> String {
    match run
        .finished
        .as_deref()
        .and_then(epoch_ms)
        .zip(epoch_ms(&run.created))
    {
        Some((finished, created)) => minutes(finished - created),
        None => run.state.clone(),
    }
}

fn runs_table(app: &App, k: &Kit) -> Option<El> {
    let Some(Dialog::Details { runs, .. }) = &app.board.dialog else {
        return None;
    };
    let rows: Vec<El> = match runs {
        None => vec![line("Reading its Runs…".into(), k)],
        Some(Err(why)) => vec![line(format!("Its Runs could not be read: {why}"), k)],
        Some(Ok(None)) => return None,
        Some(Ok(Some(read))) if read.runs.is_empty() => return None,
        Some(Ok(Some(read))) => {
            let count = read.runs.len() + read.older as usize;
            read.runs
                .iter()
                .enumerate()
                .map(|(at, one)| {
                    let cell = |said: String, w: f32| {
                        text(said)
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_base)
                            .w(w)
                            .truncate()
                    };
                    row()
                        .key(format!("details-run-{at}"))
                        .gap(10.0)
                        .w_full()
                        .child(cell(format!("{}", count - at), 20.0))
                        .child(cell(one.workflow.clone(), 90.0))
                        .child(
                            text(one.run.clone())
                                .font(k.ty.mono)
                                .color(k.c.text_base)
                                .truncate()
                                .grow(1.0)
                                .min_w(0.0)
                                .selectable(true),
                        )
                        .child(text(took(one)).font(k.ty.text_xsmall).color(k.c.text_muted))
                })
                .collect()
        }
    };
    Some(group("details-runs", "Runs", k, rows))
}

fn paths(app: &App, machine: &str, k: &Kit) -> Option<El> {
    let Some(Dialog::Details {
        runs: Some(Ok(Some(read))),
        ..
    }) = &app.board.dialog
    else {
        return None;
    };
    let mut checkouts: Vec<&str> = Vec::new();
    for one in &read.runs {
        if let Some(path) = one.checkout.as_deref().filter(|p| !checkouts.contains(p)) {
            checkouts.push(path);
        }
    }
    (!checkouts.is_empty()).then(|| {
        group(
            "details-paths",
            &format!("Paths on {machine}"),
            k,
            checkouts.into_iter().map(|p| line(p.to_string(), k)),
        )
    })
}

/// The drawer, at the window's trailing edge over a scrim.
pub fn drawer(app: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(Dialog::Details {
        card,
        installation,
        machine,
        task,
        run,
        facts,
        ..
    }) = &app.board.dialog
    else {
        return;
    };
    let shown = card
        .as_deref()
        .and_then(|key| app.placed_by(key))
        .map(|p| p.task)
        .or_else(|| app.task_of_record().filter(|t| t.id == *task));
    let record = app
        .record
        .open
        .as_ref()
        .filter(|record| run.as_ref() == Some(&record.run))
        .or(facts.as_deref());
    let mut body = col().gap(20.0).w_full().padding(16.0).pt(0.0);
    body = body.children(shown.map(|t| task_facts(t, machine, k)).unwrap_or_default());
    body = body.children(shown.and_then(|t| {
        crate::record::reports::CardReport::of(t).map(|report| {
            group(
                "details-report",
                "Report",
                k,
                [crate::record::reports::report(
                    &report,
                    installation,
                    &t.id,
                    k,
                )],
            )
        })
    }));
    body = body.children(runs_table(app, k));
    body = body.children(paths(app, machine, k));
    body = body.children(record.map(|record| facts_tab(shown, record, k)));
    let header = row()
        .w_full()
        .padding(16.0)
        .center_y()
        .child(
            text("Details")
                .role("heading")
                .font(k.ty.ui_medium)
                .color(k.c.text_strong)
                .grow(1.0),
        )
        .child(
            IconButton::new(k.glyph.close)
                .variant(IconButtonVariant::Ghost)
                .label("Close")
                .on_press(close)
                .build(k)
                .key("details-close"),
        );
    let panel = col()
        .key("details")
        .role("dialog")
        .label("Details")
        .w(WIDTH)
        .h_full()
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_weak)
        .modal(true, close)
        .modal_click_outside(true)
        .child(header)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(rune::ScrollSpec {
                    stick_bottom: false,
                })
                .child(body),
        );
    let panel = match card
        .as_deref()
        .and_then(|key| super::view::card_id(app, key))
    {
        Some(id) => panel.focus_return(id),
        None => panel,
    };
    layer.push(
        el().key("details-scrim")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .fill(k.c.scrim)
            .a11y_hidden(),
    );
    layer.push(
        row()
            .key("details-layer")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .justify_end()
            .child(k.elevate(panel, &k.elevation.overlay)),
    );
}
