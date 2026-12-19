//! Review comments on an open Run's Diff and plan, pressed and typed as a person does, with a
//! fake core (ADR-0051): a range is chosen on the line numbers, a box opens under it focused,
//! Enter or Comment saves a draft, every way out closes the box saving nothing, and drafts are
//! edited and removed where they are drawn.

use crate::support;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::record::review::Anchor;
use collie_desktop_board::{App, view};
use collie_desktop_terminal::view::Tab;
use rune::{Env, Key, KeyEvent, PhysicalInput, Runtime};
use rune_kit::diff::Side;
use serde_json::{Value, json};
use support::clock::FrameAt;

const FLOCK: &str = include_str!("../../../fixtures/flock.ndjson");

fn keys(runtime: &Runtime<App>) -> Vec<String> {
    runtime
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.key)
        .collect()
}

fn shown(runtime: &Runtime<App>, key: &str) -> bool {
    keys(runtime).iter().any(|k| k == key)
}

fn rect(runtime: &Runtime<App>, path: &str) -> [f32; 4] {
    runtime
        .elements()
        .into_iter()
        .find(|e| {
            !e.exiting && (e.key.as_deref() == Some(path) || e.path.ends_with(&format!("/{path}")))
        })
        .unwrap_or_else(|| panic!("no {path} in {:?}", keys(runtime)))
        .rect
}

/// The focused element's path, if any.
fn focused(runtime: &Runtime<App>) -> String {
    runtime
        .elements()
        .into_iter()
        .find(|e| e.focused)
        .map(|e| e.path)
        .unwrap_or_default()
}

/// Presses `key` where it rests, scrolled to and once what moves has landed.
fn press(runtime: &mut Runtime<App>, key: &str, at: f64) {
    let shown = key.to_string();
    runtime.update(move |_, tx| tx.scroll_into_view(shown));
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = runtime
        .find(key)
        .unwrap_or_else(|| panic!("no {key} in {:?}", keys(runtime)));
    runtime.pointer_move(x, y);
    runtime.frame_at(at);
    runtime.pointer_down(x, y);
    runtime.frame_at(at + 30.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(at + 60.0);
}

fn key(runtime: &mut Runtime<App>, key: Key, at: f64) {
    runtime.key(KeyEvent {
        key,
        mods: Default::default(),
    });
    runtime.frame_at(at);
}

fn typed(runtime: &mut Runtime<App>, said: &str, at: f64) {
    key(runtime, Key::Text(said.into()), at);
}

fn opened(harness: &Harness<App>) -> Runtime<App> {
    let mut app = App::default();
    for line in FLOCK.lines() {
        app.apply(serde_json::from_str(line).unwrap());
    }
    app.core = Some(harness.core.clone());
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    let mut runtime = Runtime::new(
        app,
        view,
        (1400.0, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

fn settle(runtime: &mut Runtime<App>, harness: &Harness<App>, at: f64) {
    harness.settle(&mut runtime.state);
    runtime.update(|_, _| {});
    runtime.frame_at(at);
}

fn detail(extra: Value) -> Value {
    let mut base = json!({
        "id": "r1", "dir": "/runs/r1", "title": "Build it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": []
    });
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    json!({"detail": base, "asOf": null, "bytes": 100})
}

fn patch(path: &str) -> String {
    format!(
        "diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,4 +1,4 @@\n fn a() {{}}\n-old\n+new\n fn b() {{}}\n fn c() {{}}\n"
    )
}

fn answer_patch(harness: &Harness<App>, path: &str) {
    let content = patch(path);
    harness.fake.answer(
        "runFile",
        Ok(json!({"ref": format!("diff:{path}"), "encoding": "utf8", "content": content, "size": content.len()})),
    );
}

fn changed(path: &str) -> Value {
    json!({"path": path, "status": "modified", "added": 1, "removed": 1})
}

/// The record open on its Diff, `src/a.rs` read and drawn, the others still being read.
fn on_diff(harness: &Harness<App>, others: &[&str]) -> Runtime<App> {
    let mut runtime = opened(harness);
    live_on_r1(
        &mut runtime,
        json!([{"name": "build-1", "role": "implementer", "status": "working", "now": null, "run": "r1"}]),
    );
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some("diff"),
        )
    });
    let files: Vec<Value> = std::iter::once("src/a.rs")
        .chain(others.iter().copied())
        .map(changed)
        .collect();
    harness.fake.push(
        "runDetail",
        Ok(detail(json!({
            "diff": {"base": "abc", "live": true, "files": files},
            "agents": [{"operation": "build", "agent": "build-1", "harness": "claude"}]
        }))),
    );
    settle(&mut runtime, harness, 100.0);
    answer_patch(harness, "src/a.rs");
    settle(&mut runtime, harness, 200.0);
    runtime
}

fn selection(runtime: &Runtime<App>) -> Option<(u32, u32)> {
    let range = runtime.state.diff.as_ref()?.state.selection()?;
    let (a, b) = (range.start.line, range.end.line);
    Some((a.min(b), a.max(b)))
}

fn drafts(runtime: &Runtime<App>) -> Vec<String> {
    runtime
        .state
        .record
        .drafts
        .get(&("inst-build".to_string(), "r1".to_string()))
        .map(|d| d.iter().map(|d| d.text.clone()).collect())
        .unwrap_or_default()
}

#[test]
fn a_press_on_a_line_number_selects_it_highlighted_and_opens_a_focused_box_under_it() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    press(&mut runtime, "df0.n2/gutter/nn", 300.0);
    assert_eq!(selection(&runtime), Some((2, 2)));
    let picked = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("df0.n2"))
        .unwrap();
    let other = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("df0.c3"))
        .unwrap();
    assert_ne!(picked.fill, other.fill, "the line chosen is highlighted");
    let line = rect(&runtime, "df0.n2");
    let line = [line[0], line[1], line[2], 20.0];
    let composer = rect(&runtime, "diff-composer");
    assert!(
        composer[1] >= line[1] + line[3] - 1.0 && composer[1] <= line[1] + line[3] + 12.0,
        "the box opens right under its line: line {line:?}, box {composer:?}"
    );
    assert!(
        focused(&runtime).contains("diff-comment"),
        "its field has focus: {}",
        focused(&runtime)
    );
}

#[test]
fn a_drag_down_the_numbers_or_a_shift_press_extends_the_range() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    let (x, y) = runtime.find("df0.c1/gutter/nn").unwrap();
    let (_, to) = runtime.find("df0.c4/gutter/nn").unwrap();
    runtime.pointer_move(x, y);
    runtime.frame_at(300.0);
    runtime.pointer_down(x, y);
    runtime.frame_at(320.0);
    for step in 1..=8 {
        runtime.pointer_move(x, y + (to - y) * step as f32 / 8.0);
        runtime.frame_at(320.0 + 16.0 * step as f64);
    }
    runtime.pointer_up(x, to);
    runtime.frame_at(500.0);
    assert_eq!(selection(&runtime), Some((1, 4)), "a drag");
    assert!(shown(&runtime, "diff-composer"));

    key(&mut runtime, Key::Escape, 550.0);
    press(&mut runtime, "df0.c1/gutter/nn", 600.0);
    // A pointer press reads Shift as the platform reports it held, not from a key event.
    let shift = |shift| {
        PhysicalInput::Modifiers(rune::edit::Mods {
            shift,
            ..Default::default()
        })
    };
    runtime.physical_input(shift(true));
    runtime.frame_at(700.0);
    press(&mut runtime, "df0.c3/gutter/nn", 750.0);
    runtime.physical_input(shift(false));
    runtime.frame_at(850.0);
    assert_eq!(selection(&runtime), Some((1, 3)), "a Shift-press");
}

/// Presses at `from`, drags to `to` in eight steps, calling `mid` at each, and lets go.
fn drag_over(
    runtime: &mut Runtime<App>,
    from: (f32, f32),
    to: (f32, f32),
    at: f64,
    mut mid: impl FnMut(&Runtime<App>, (f32, f32)),
) {
    runtime.pointer_move(from.0, from.1);
    runtime.frame_at(at);
    runtime.pointer_down(from.0, from.1);
    runtime.frame_at(at + 20.0);
    for step in 1..=8 {
        let f = step as f32 / 8.0;
        let point = (from.0 + (to.0 - from.0) * f, from.1 + (to.1 - from.1) * f);
        runtime.pointer_move(point.0, point.1);
        runtime.frame_at(at + 20.0 + 16.0 * step as f64);
        mid(runtime, point);
    }
    runtime.pointer_up(to.0, to.1);
    runtime.frame_at(at + 300.0);
}

/// A point on `path`'s code, `dx` in from its left edge.
fn on_code(runtime: &Runtime<App>, path: &str, dx: f32) -> (f32, f32) {
    let [x, y, _, h] = rect(runtime, path);
    (x + dx, y + h / 2.0)
}

fn fill_of(runtime: &Runtime<App>, key: &str) -> rune::Color {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("no {key}"))
        .fill
}

/// The lines the comment box is open on: the side and the first and last line.
fn writing_on(runtime: &Runtime<App>) -> Option<(Side, u32, u32)> {
    match runtime.state.diff.as_ref()?.writing.as_ref()? {
        Anchor::Diff {
            side, first, last, ..
        } => Some((*side, *first, *last)),
        Anchor::Plan { .. } | Anchor::Spec { .. } => None,
    }
}

#[test]
fn a_drag_over_the_lines_code_highlights_them_as_it_goes_and_opens_the_box_on_them() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    let unselected = fill_of(&runtime, "df0.c3");
    let from = on_code(&runtime, "df0.c1/code/text", 4.0);
    let to = on_code(&runtime, "df0.c4/code/text", 40.0);
    let c3 = rect(&runtime, "df0.c3");
    let mut seen_on_c3 = None;
    drag_over(&mut runtime, from, to, 300.0, |runtime, (_, y)| {
        if y >= c3[1] && y < c3[1] + c3[3] && seen_on_c3.is_none() {
            seen_on_c3 = Some((selection(runtime), fill_of(runtime, "df0.c3")));
        }
    });
    let (mid, lit) = seen_on_c3.expect("the drag passed over line 3");
    assert_eq!(
        mid,
        Some((1, 3)),
        "the lines so far are chosen while dragging"
    );
    assert_ne!(lit, unselected, "and highlighted while dragging");

    assert_eq!(selection(&runtime), Some((1, 4)), "the lines dragged over");
    assert!(shown(&runtime, "diff-composer"), "{:?}", keys(&runtime));
    assert_eq!(writing_on(&runtime), Some((Side::New, 1, 4)));
    assert!(
        focused(&runtime).contains("diff-comment"),
        "its field has focus: {}",
        focused(&runtime)
    );
}

#[test]
fn a_drag_that_stays_on_one_line_chooses_none_and_a_double_click_still_selects_a_word() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    let from = on_code(&runtime, "df0.c1/code/text", 4.0);
    let to = on_code(&runtime, "df0.c1/code/text", 50.0);
    drag_over(&mut runtime, from, to, 300.0, |_, _| {});
    assert_eq!(selection(&runtime), None);
    assert!(!shown(&runtime, "diff-composer"));

    let word = on_code(&runtime, "df0.c3/code/text", 6.0);
    runtime.pointer_move(word.0, word.1);
    runtime.frame_at(1000.0);
    for _ in 0..2 {
        runtime.pointer_down(word.0, word.1);
        runtime.pointer_up(word.0, word.1);
    }
    runtime.frame_at(1016.0);
    assert_eq!(runtime.selected_text().as_deref(), Some("fn"));
    assert_eq!(selection(&runtime), None, "a double-click is about words");
}

#[test]
fn a_drag_across_an_open_box_reaches_the_line_under_the_pointer_and_keeps_its_words() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "half a thought");
    let from = on_code(&runtime, "df0.c1/code/text", 4.0);
    let to = on_code(&runtime, "df0.c4/code/text", 40.0);
    drag_over(&mut runtime, from, to, 400.0, |_, _| {});
    assert_eq!(selection(&runtime), Some((1, 4)));
    assert_eq!(writing_on(&runtime), Some((Side::New, 1, 4)));
    let said = runtime.state.diff.as_ref().map(|t| t.comment.text.clone());
    assert_eq!(said.as_deref(), Some("half a thought"));
}

#[test]
fn a_drag_down_the_new_side_in_split_chooses_its_lines_as_they_are_now() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    press(&mut runtime, "diff-layout/segment1", 300.0);
    // The removed line 2 and the added line 2 share a row, keyed by the removed one.
    let from = on_code(&runtime, "df0.o2/new/code/text", 4.0);
    let to = on_code(&runtime, "df0.c4/new/code/text", 40.0);
    drag_over(&mut runtime, from, to, 400.0, |_, _| {});
    assert_eq!(selection(&runtime), Some((2, 4)));
    assert_eq!(writing_on(&runtime), Some((Side::New, 2, 4)));
}

#[test]
fn enter_or_comment_saves_a_draft_shown_under_its_line_and_the_box_closes() {
    let harness = Harness::<App>::new();
    let mut runtime = on_diff(&harness, &[]);
    press(&mut runtime, "df0.n2/gutter/nn", 300.0);
    typed(&mut runtime, "Name this better", 350.0);
    key(&mut runtime, Key::Enter, 400.0);
    assert_eq!(drafts(&runtime), ["Name this better"]);
    assert!(!shown(&runtime, "diff-composer"), "the box closes");
    assert!(shown(&runtime, "note-d1"), "drawn under its line");
    assert_eq!(selection(&runtime), None);

    press(&mut runtime, "df0.c4/gutter/nn", 500.0);
    typed(&mut runtime, "And this", 550.0);
    press(&mut runtime, "add-comment", 600.0);
    assert_eq!(drafts(&runtime), ["Name this better", "And this"]);
    assert!(!shown(&runtime, "diff-composer"));
}

/// The box open on line 2, `words` typed into it.
fn writing(harness: &Harness<App>, others: &[&str], words: &str) -> Runtime<App> {
    let mut runtime = on_diff(harness, others);
    press(&mut runtime, "df0.n2/gutter/nn", 300.0);
    assert!(shown(&runtime, "diff-composer"));
    if !words.is_empty() {
        typed(&mut runtime, words, 350.0);
    }
    runtime
}

fn closed_saving_nothing(runtime: &Runtime<App>, how: &str) {
    assert!(
        !shown(runtime, "diff-composer"),
        "{how} closes the box: {:?}",
        keys(runtime)
    );
    assert!(drafts(runtime).is_empty(), "{how} saves nothing");
}

#[test]
fn escape_cancel_a_press_elsewhere_and_leaving_the_tab_or_file_each_close_the_box() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "half a thought");
    key(&mut runtime, Key::Escape, 400.0);
    closed_saving_nothing(&runtime, "Escape");
    assert_eq!(selection(&runtime), None);

    let mut runtime = writing(&harness, &[], "half a thought");
    press(&mut runtime, "cancel-comment", 400.0);
    closed_saving_nothing(&runtime, "Cancel");

    let mut runtime = writing(&harness, &[], "");
    press(&mut runtime, "df0.c4/code", 400.0);
    closed_saving_nothing(&runtime, "a press elsewhere in the diff");

    let mut runtime = writing(&harness, &[], "half a thought");
    press(&mut runtime, "tab-overview", 400.0);
    press(&mut runtime, "tab-review", 500.0);
    closed_saving_nothing(&runtime, "leaving the tab");

    let mut runtime = writing(&harness, &[], "half a thought");
    press(&mut runtime, "tree-file-src/a.rs", 400.0);
    closed_saving_nothing(&runtime, "going to a file");
}

#[test]
fn pressing_review_and_test_while_its_diff_is_shown_keeps_the_box() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "half a thought");
    press(&mut runtime, "tab-review", 400.0);
    assert!(shown(&runtime, "diff-composer"), "the words are not lost");
}

#[test]
fn a_press_elsewhere_keeps_a_box_with_words_typed_in_it() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "half a thought");
    press(&mut runtime, "df0.c4/code", 400.0);
    assert!(shown(&runtime, "diff-composer"), "the words are not lost");
}

#[test]
fn a_patch_read_while_choosing_lines_keeps_them_and_the_box() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &["src/b.rs"], "half");
    answer_patch(&harness, "src/b.rs");
    settle(&mut runtime, &harness, 500.0);
    assert_eq!(selection(&runtime), Some((2, 2)));
    assert!(shown(&runtime, "diff-composer"));
}

#[test]
fn a_draft_under_its_line_is_edited_and_removed_there() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "First");
    key(&mut runtime, Key::Enter, 400.0);
    press(&mut runtime, "note-edit-d1", 500.0);
    assert!(
        focused(&runtime).contains("draft-text-d1"),
        "its words have focus: {}",
        focused(&runtime)
    );
    typed(&mut runtime, " and more", 550.0);
    press(&mut runtime, "draft-save-d1", 600.0);
    assert_eq!(drafts(&runtime), ["First and more"]);

    press(&mut runtime, "note-edit-d1", 700.0);
    typed(&mut runtime, "!!", 750.0);
    key(&mut runtime, Key::Escape, 800.0);
    assert_eq!(
        drafts(&runtime),
        ["First and more"],
        "Escape keeps it as it was"
    );
    assert!(!shown(&runtime, "draft-text-d1"));

    press(&mut runtime, "note-remove-d1", 900.0);
    assert!(drafts(&runtime).is_empty());
    assert!(!shown(&runtime, "note-d1"));
}

#[test]
fn sent_drafts_go_once_the_core_takes_them() {
    let harness = Harness::<App>::new();
    let mut runtime = writing(&harness, &[], "First");
    key(&mut runtime, Key::Enter, 400.0);
    press(&mut runtime, "send-review", 500.0);
    assert_eq!(drafts(&runtime), ["First"], "kept until taken");
    harness
        .fake
        .answer("act", Ok(json!("Delivered to build-1.")));
    settle(&mut runtime, &harness, 600.0);
    assert!(drafts(&runtime).is_empty());
    assert!(!shown(&runtime, "note-d1"));
}

const SPEC: &str = "# Spec\n\nBuild the thing well and quickly.\n";

fn on_plan(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = opened(harness);
    live_on_r1(
        &mut runtime,
        json!([{"name": "planner-1", "role": "planner", "status": "working", "now": null, "run": "r1"}]),
    );
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some("plan"),
        )
    });
    harness.fake.push(
        "runDetail",
        Ok(detail(json!({
            "plan": {"spec": {"_tag": "Text", "text": SPEC, "truncated": false}, "tickets": []},
            "agents": [{"operation": "plan", "agent": "planner-1", "harness": "claude"}]
        }))),
    );
    settle(&mut runtime, harness, 100.0);
    runtime
}

/// Drags across the plan's text to select a span, as a person does.
fn select_plan(runtime: &mut Runtime<App>, at: f64) {
    let [x, y, w, h] = rect(runtime, "plan-text");
    let (from, to) = ((x + 4.0, y + h - 8.0), (x + w.min(300.0), y + h - 8.0));
    runtime.pointer_move(from.0, from.1);
    runtime.frame_at(at);
    runtime.pointer_down(from.0, from.1);
    runtime.frame_at(at + 20.0);
    for step in 1..=6 {
        let f = step as f32 / 6.0;
        runtime.pointer_move(from.0 + (to.0 - from.0) * f, to.1);
        runtime.frame_at(at + 20.0 + 16.0 * step as f64);
    }
    runtime.pointer_up(to.0, to.1);
    runtime.frame_at(at + 200.0);
}

#[test]
fn a_span_selected_in_the_plan_opens_a_focused_box_that_enter_saves() {
    let harness = Harness::<App>::new();
    let mut runtime = on_plan(&harness);
    select_plan(&mut runtime, 200.0);
    assert!(shown(&runtime, "plan-composer"), "{:?}", keys(&runtime));
    assert!(
        focused(&runtime).contains("plan-comment"),
        "its field has focus: {}",
        focused(&runtime)
    );
    typed(&mut runtime, "Say how", 500.0);
    key(&mut runtime, Key::Enter, 550.0);
    assert_eq!(drafts(&runtime), ["Say how"]);
    assert!(!shown(&runtime, "plan-composer"));
}

#[test]
fn the_plans_box_closes_on_escape_cancel_and_leaving_the_tab_saving_nothing() {
    let harness = Harness::<App>::new();
    for (how, at) in [("Escape", 0), ("Cancel", 1), ("leaving the tab", 2)] {
        let mut runtime = on_plan(&harness);
        select_plan(&mut runtime, 200.0);
        typed(&mut runtime, "half", 500.0);
        match at {
            0 => key(&mut runtime, Key::Escape, 600.0),
            1 => press(&mut runtime, "cancel-plan-comment", 600.0),
            _ => {
                press(&mut runtime, "tab-overview", 600.0);
                press(&mut runtime, "tab-plan", 700.0);
            }
        }
        assert!(!shown(&runtime, "plan-composer"), "{how} closes the box");
        assert!(drafts(&runtime).is_empty(), "{how} saves nothing");
    }
}

fn text_of(runtime: &Runtime<App>, key: &str) -> String {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .and_then(|e| e.text)
        .unwrap_or_else(|| panic!("no {key} in {:?}", keys(runtime)))
}

#[test]
fn a_replacement_suggested_on_a_plan_span_is_listed_as_one_and_sent_in_words() {
    let harness = Harness::<App>::new();
    let mut runtime = on_plan(&harness);
    select_plan(&mut runtime, 200.0);
    press(&mut runtime, "draft-kind/segment1", 300.0);
    typed(&mut runtime, "Build the thing once.", 500.0);
    press(&mut runtime, "add-plan-comment", 600.0);
    assert_eq!(drafts(&runtime), ["Build the thing once."]);
    assert_eq!(text_of(&runtime, "draft-kind-d1"), "Suggested replacement");

    press(&mut runtime, "send-review", 700.0);
    let sent = harness.fake.asked_of("act");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["action"]["_tag"], "Deliver");
    let text = sent[0]["action"]["text"].as_str().unwrap();
    assert!(
        text.starts_with("1 review comment from the human in Desktop.")
            && text.contains("1. the plan's `SPEC.md`\n> ")
            && text.contains("\n\nReplace it with:\nBuild the thing once.\n\n"),
        "{text}"
    );
}

/// The board's card for Run r1 with `agents` live on it.
fn live_on_r1(runtime: &mut Runtime<App>, agents: Value) {
    let line = json!({
        "machine": {"installation": "inst-build", "profile": "build", "name": "Build box", "target": "mk@build", "route": "ssh"},
        "message": {"_tag": "Upsert", "seq": 3, "task": {"id": "b1", "name": "Nightly evidence sweep", "project": "content",
            "state": "active", "steps": [], "sentence": "", "age": "1m", "drift": null, "held": null, "heldBy": null,
            "decision": null, "agents": agents, "children": [], "mr": null, "branch": "mk/strapi-seed",
            "disposition": null, "landed": false, "ended": null, "mrState": null, "checks": null, "ready": false,
            "check": null, "reopened": null, "planReady": false, "offer": null, "run": "r1", "runs": ["r1"],
            "at": 1789560000000u64}}
    });
    runtime.update(|app, _| app.apply(serde_json::from_value(line).unwrap()));
}

/// The record open on its Diff with `extra` in its detail, `src/a.rs` read and drawn.
fn on_diff_with(harness: &Harness<App>, agents: Value, extra: Value) -> Runtime<App> {
    let mut runtime = opened(harness);
    live_on_r1(&mut runtime, agents);
    runtime.update(|app, _| {
        app.open_record(
            "inst-build".into(),
            "r1".into(),
            "Build box".into(),
            Some("diff"),
        )
    });
    let mut fields = json!({
        "diff": {"base": "abc", "live": true, "files": [changed("src/a.rs")]},
        "agents": [
            {"operation": "build", "agent": "build-1", "harness": "claude"},
            {"operation": "review", "agent": "review-1", "harness": "claude"}
        ]
    });
    for (key, value) in extra.as_object().unwrap() {
        fields[key] = value.clone();
    }
    harness.fake.push("runDetail", Ok(detail(fields)));
    settle(&mut runtime, harness, 100.0);
    answer_patch(harness, "src/a.rs");
    settle(&mut runtime, harness, 200.0);
    runtime
}

fn draft_on(runtime: &mut Runtime<App>, line: &str, words: &str, at: f64) {
    press(runtime, &format!("df0.{line}/gutter/nn"), at);
    typed(runtime, words, at + 50.0);
    key(runtime, Key::Enter, at + 100.0);
}

#[test]
fn diff_comments_on_a_running_run_go_to_its_live_builder_before_its_newer_reviewer() {
    let harness = Harness::<App>::new();
    let agent = |name: &str, role: &str| json!({"name": name, "role": role, "status": "working", "now": null, "run": "r1"});
    let mut runtime = on_diff_with(
        &harness,
        json!([
            agent("build-1", "implementer"),
            agent("review-1", "reviewer")
        ]),
        json!({}),
    );
    draft_on(&mut runtime, "n2", "Name this better", 300.0);
    let picked = runtime.state.delivery_choice().map(|c| c.key);
    assert_eq!(picked.as_deref(), Some("build-1"));

    press(&mut runtime, "send-review", 500.0);
    let sent = harness.fake.asked_of("act");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["action"]["_tag"], "Deliver");
    assert_eq!(sent[0]["action"]["agent"], "build-1");
}

fn note_of(runtime: &Runtime<App>) -> String {
    let record = runtime.state.record.open.as_ref().expect("a record");
    let form = record.send_back.as_ref().expect("Send back is open");
    form.note.text.clone()
}

const FINISHED: &str = "1. `src/a.rs:2`";

/// A finished Run nobody is live on, done as the board's lane says, whose host answers
/// `offers`; `test` failed and `lint` passed at its newest attempt.
fn finished_offering(harness: &Harness<App>, offers: Value) -> Runtime<App> {
    let check = |id: &str, name: &str, result: &str, at: &str| json!({"id": id, "name": name, "result": result, "expect": "pass", "exit": 0, "seconds": 1.0, "at": at, "by": "collie"});
    let flow = json!({"lanes": [{"run": "r1", "workflow": "implement", "title": "Build", "machine": "Build box",
        "execution": "completed", "declared": true, "nodes": [], "actions": ["follow-up"]}],
        "current": null});
    let mut runtime = on_diff_with(
        harness,
        json!([]),
        json!({"status": "done", "flow": flow, "verifications": [
            check("v1", "test", "pass", "2026-12-01T10:00:00Z"),
            check("v2", "test", "fail", "2026-12-01T11:00:00Z"),
            check("v3", "lint", "fail", "2026-12-01T10:00:00Z"),
            check("v4", "lint", "pass", "2026-12-01T11:00:00Z"),
        ]}),
    );
    draft_on(&mut runtime, "n2", "Name this better", 300.0);
    assert!(
        harness.fake.answer("offers", Ok(offers)),
        "a draft asks what the Run offers"
    );
    settle(&mut runtime, harness, 450.0);
    draft_on(&mut runtime, "c4", "Drop this line", 500.0);
    assert_eq!(harness.fake.asked_of("offers").len(), 1, "once per status");
    runtime
}

fn offer(kind: &str, unavailable: Value) -> Value {
    json!({"id": format!("o-{kind}"), "title": "Fix it", "workflow": "implement", "arguments": null,
        "kind": kind, "primary": true, "unavailable": unavailable})
}

fn finished(harness: &Harness<App>) -> Runtime<App> {
    finished_offering(harness, json!([offer("follow-up", Value::Null)]))
}

#[test]
fn diff_comments_on_a_finished_run_nobody_is_live_on_go_back_through_a_follow_up_with_a_drafted_note()
 {
    let harness = Harness::<App>::new();
    let mut runtime = finished(&harness);
    let picked = runtime.state.delivery_choice().map(|c| c.label);
    assert_eq!(picked.as_deref(), Some("A follow-up Run"));

    press(&mut runtime, "send-review", 700.0);
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "the form opens first"
    );
    let note = note_of(&runtime);
    assert!(note.contains("test"), "names the Check not proved: {note}");
    assert!(
        !note.contains("lint"),
        "not one proved at its newest: {note}"
    );
    assert!(
        note.contains("Name this better") && note.contains("Drop this line"),
        "{note}"
    );
}

#[test]
fn send_back_sends_one_follow_up_with_the_edited_note_and_both_drafts_and_clears_them_once_started()
{
    let harness = Harness::<App>::new();
    let mut runtime = finished(&harness);
    press(&mut runtime, "send-review", 700.0);
    press(&mut runtime, "send-back-note", 750.0);
    typed(&mut runtime, " Keep it small.", 800.0);
    let note = note_of(&runtime);
    assert!(note.contains("Keep it small."), "{note}");
    press(&mut runtime, "send-back", 900.0);

    let sent = harness.fake.asked_of("act");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["action"]["_tag"], "FollowUp");
    assert_eq!(sent[0]["action"]["runId"], "r1");
    let text = sent[0]["action"]["text"].as_str().unwrap();
    let drafts_at = text
        .find("2 review comments from the human in Desktop.")
        .expect("the composed drafts follow the note");
    assert_eq!(text[..drafts_at].trim_end(), note.trim_end());
    let composed = &text[drafts_at..];
    assert!(
        composed.contains(&format!("{FINISHED}\n> new\n\nName this better"))
            && composed.contains("2. `src/a.rs:4`\n> fn c() {}\n\nDrop this line"),
        "{composed}"
    );

    harness.fake.answer("act", Ok(json!("Started r2.")));
    settle(&mut runtime, &harness, 1000.0);
    assert!(drafts(&runtime).is_empty());
    assert!(!shown(&runtime, "send-back-note"), "the form closes");
}

#[test]
fn a_refused_send_back_keeps_the_drafts_and_says_why_in_the_form() {
    let harness = Harness::<App>::new();
    let mut runtime = finished(&harness);
    press(&mut runtime, "send-review", 700.0);
    press(&mut runtime, "send-back", 800.0);
    harness
        .fake
        .refuse("act", "The Run is already followed up.");
    settle(&mut runtime, &harness, 900.0);
    assert_eq!(drafts(&runtime), ["Name this better", "Drop this line"]);
    assert!(
        text_of(&runtime, "send-back-refused").contains("The Run is already followed up."),
        "{:?}",
        keys(&runtime)
    );
}

#[test]
fn a_done_run_nobody_is_live_on_whose_host_offers_no_follow_up_says_why_send_is_unavailable() {
    for offers in [
        json!([]),
        json!([offer("action", Value::Null)]),
        json!([offer("follow-up", json!("Its work was disposed."))]),
    ] {
        let harness = Harness::<App>::new();
        let mut runtime = finished_offering(&harness, offers.clone());
        assert!(runtime.state.delivery_choices().is_empty(), "{offers}");
        assert!(
            shown(&runtime, "send-unavailable"),
            "{offers}: {:?}",
            keys(&runtime)
        );
        press(&mut runtime, "send-review", 900.0);
        assert!(harness.fake.asked_of("act").is_empty(), "{offers}");
        assert!(!shown(&runtime, "send-back-note"), "{offers}");
    }
}
