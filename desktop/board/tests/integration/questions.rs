//! A Step's questions answered in the record on a fake core. Where the board has the question,
//! the record's form is the board's questionnaire, as `FlowDecision.vue` substitutes it: Hold
//! the Run among the options, words for the agent instead, a status line, and the form moving
//! on once the host takes an answer and closing after the last.

use crate::support;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::{App, view};
use collie_desktop_terminal::view::Tab;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use support::clock::FrameAt;

const FLOCK: &str = include_str!("../../../fixtures/flock.ndjson");

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn keys(runtime: &Runtime<App>) -> Vec<String> {
    within(&runtime.accessibility_json())
        .iter()
        .filter_map(|node| node["key"].as_str().map(String::from))
        .collect()
}

fn shown(runtime: &Runtime<App>, key: &str) -> bool {
    keys(runtime).iter().any(|k| k == key)
}

fn said(runtime: &Runtime<App>, key: &str) -> String {
    within(&runtime.accessibility_json())
        .into_iter()
        .find(|node| node["key"] == key)
        .and_then(|node| node["name"].as_str().map(String::from))
        .unwrap_or_else(|| panic!("no {key} in {:?}", keys(runtime)))
}

fn tap(runtime: &mut Runtime<App>, key: &str, at: f64) {
    let (x, y) = runtime
        .find(key)
        .unwrap_or_else(|| panic!("no {key} in {:?}", keys(runtime)));
    runtime.pointer_move(x, y);
    runtime.frame_at(at);
    runtime.pointer_down(x, y);
    runtime.frame_at(at + 50.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(at + 100.0);
}

fn key(runtime: &mut Runtime<App>, key: Key, at: f64) {
    runtime.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    runtime.frame_at(at);
}

fn settle(runtime: &mut Runtime<App>, harness: &Harness<App>, at: f64) {
    harness.settle(&mut runtime.state);
    runtime.update(|_, _| {});
    runtime.frame_at(at);
}

fn sent(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|a| a["action"].clone())
        .collect()
}

fn board_question(id: &str, text: &str, options: Value) -> Value {
    json!({"kind": "question", "run": "r1", "id": id, "step": "ask", "topic": "the way",
        "text": text, "options": options, "hold": {"offered": true, "why": null},
        "steer": {"agent": "build-1", "why": null}})
}

/// Build box's r1 open on Flow, its Ask Step's questions open on the board's b2 card, and the
/// Step's answer form open.
fn asking(harness: &Harness<App>, questions: &[(&str, &str, Value)]) -> Runtime<App> {
    let mut app = App::default();
    for line in FLOCK.lines() {
        app.apply(serde_json::from_str(line).unwrap());
    }
    let mut upsert: Value = FLOCK
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .rfind(|line| line["message"]["task"]["id"] == "b2")
        .unwrap();
    upsert["message"]["seq"] = json!(3);
    upsert["message"]["task"]["questions"] = questions
        .iter()
        .map(|(id, text, options)| board_question(id, text, options.clone()))
        .collect();
    app.apply(serde_json::from_value(upsert).unwrap());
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
    runtime.update(|app, _| {
        app.open_record("inst-build".into(), "r1".into(), "Build box".into(), None)
    });
    let node = json!({"id": "ask", "title": "Ask", "state": "needs-you", "primary": "answer",
        "kind": "agent", "description": "", "declared": true, "offPath": false,
        "attempts": [], "runs": [],
        "questions": questions.iter().map(|(id, text, options)| json!({
            "id": id, "name": text, "open": true, "text": text, "options": options}))
            .collect::<Vec<_>>()});
    let flow = json!({"lanes": [{"run": "r1", "workflow": "implement", "title": "Build",
        "machine": "Build box", "execution": "running", "declared": true, "nodes": [node],
        "actions": []}], "current": {"run": "r1", "node": "ask"}});
    let detail = json!({
        "id": "r1", "dir": "/runs/r1", "title": "Build it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "flow": flow
    });
    harness.fake.push(
        "runDetail",
        Ok(json!({"detail": detail, "asOf": null, "bytes": 100})),
    );
    settle(&mut runtime, harness, 100.0);
    tap(&mut runtime, "next-action", 200.0);
    assert!(shown(&runtime, "flow-form"), "{:?}", keys(&runtime));
    runtime
}

fn way() -> Vec<(&'static str, &'static str, Value)> {
    vec![(
        "q-1",
        "Which way?",
        json!([{"id": "left", "title": "Left"}, {"id": "right", "title": "Right"}]),
    )]
}

#[test]
fn hold_the_run_is_offered_and_holds_it_leaving_the_question_open() {
    let harness = Harness::<App>::new();
    let mut runtime = asking(&harness, &way());
    tap(&mut runtime, "option-hold", 300.0);
    tap(&mut runtime, "form-send", 400.0);
    assert_eq!(
        sent(&harness),
        [
            json!({"_tag": "Control", "runId": "r1", "control": "hold", "set": true,
            "reason": "held at question q-1"})
        ]
    );
    assert_eq!(said(&runtime, "form-status"), "Sending…");
    harness.fake.answer("act", Ok(json!("Held.")));
    settle(&mut runtime, &harness, 500.0);
    assert_eq!(
        said(&runtime, "form-status"),
        "Run held · question still open"
    );
    assert!(shown(&runtime, "option-left"), "the question stays open");
}

#[test]
fn words_for_the_agent_go_to_it_instead_of_an_answer_and_clear() {
    let harness = Harness::<App>::new();
    let mut runtime = asking(&harness, &way());
    tap(&mut runtime, "form-steer-text", 300.0);
    key(&mut runtime, Key::Text("Ask the team first".into()), 400.0);
    tap(&mut runtime, "form-steer-send", 500.0);
    assert_eq!(
        sent(&harness),
        [
            json!({"_tag": "Deliver", "runId": "r1", "agent": "build-1", "text": "Ask the team first"})
        ]
    );
    harness
        .fake
        .answer("act", Ok(json!("Delivered to build-1.")));
    settle(&mut runtime, &harness, 600.0);
    assert_eq!(
        said(&runtime, "form-status"),
        "Sent to build-1; the question is set aside"
    );
    let field = within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| n["key"] == "form-steer-text")
        .and_then(|n| {
            within(n)
                .into_iter()
                .find(|c| c["role"] == "text-input")
                .cloned()
        })
        .expect("the steering field stays");
    assert_eq!(field["value"], "", "the words are cleared");
}

#[test]
fn an_answer_moves_on_once_the_host_takes_it_and_the_form_closes_after_the_last() {
    let harness = Harness::<App>::new();
    let mut runtime = asking(
        &harness,
        &[
            way()[0].clone(),
            (
                "q-2",
                "How fast?",
                json!([{"id": "slow", "title": "Slow"}, {"id": "quick", "title": "Quick"}]),
            ),
        ],
    );
    assert_eq!(said(&runtime, "question-count"), "Question 1 of 2");
    tap(&mut runtime, "option-right", 300.0);
    tap(&mut runtime, "form-send", 400.0);
    // Still on it while it is sending, so a refusal is said where it was asked.
    assert_eq!(said(&runtime, "question-count"), "Question 1 of 2");
    harness.fake.answer(
        "act",
        Err(CallError("The Run is not waiting for that.".into())),
    );
    settle(&mut runtime, &harness, 500.0);
    assert_eq!(
        said(&runtime, "form-status"),
        "The Run is not waiting for that."
    );
    tap(&mut runtime, "form-send", 600.0);
    harness.fake.answer("act", Ok(json!("Answered.")));
    settle(&mut runtime, &harness, 700.0);
    assert_eq!(said(&runtime, "question-count"), "Question 2 of 2");
    tap(&mut runtime, "option-quick", 800.0);
    tap(&mut runtime, "form-send", 900.0);
    harness.fake.answer("act", Ok(json!("Answered.")));
    settle(&mut runtime, &harness, 1000.0);
    assert!(
        !shown(&runtime, "flow-form"),
        "the form closes once every question is answered"
    );
    let answers: Vec<Value> = sent(&harness)
        .into_iter()
        .filter(|a| a["_tag"] == "Answer")
        .map(|a| a["value"].clone())
        .collect();
    assert_eq!(answers, ["right", "right", "quick"]);
}

#[test]
fn escape_closes_the_form_sending_nothing() {
    let harness = Harness::<App>::new();
    let mut runtime = asking(&harness, &way());
    tap(&mut runtime, "option-left", 300.0);
    key(&mut runtime, Key::Escape, 400.0);
    assert!(!shown(&runtime, "flow-form"), "{:?}", keys(&runtime));
    assert!(sent(&harness).is_empty());
}

fn has_focus(node: &Value) -> bool {
    node["states"]
        .as_array()
        .is_some_and(|states| states.iter().any(|s| s == "focused"))
}

/// The key, else the name, of the control that has focus.
fn focused(runtime: &Runtime<App>) -> Option<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| has_focus(n))
        .map(|n| {
            n["key"]
                .as_str()
                .or(n["name"].as_str())
                .unwrap_or_default()
                .to_string()
        })
}

/// 05e: at 320 points of record content the answer form keeps every control inside the record,
/// its words for the agent keep room to type, and Tab reaches each control in turn.
#[test]
fn at_320_points_the_answer_form_keeps_its_controls_inside_the_record_and_on_the_keyboard() {
    let harness = Harness::<App>::new();
    let mut runtime = asking(
        &harness,
        &[(
            "q-1",
            "Which way should the ledger migration go?",
            json!([
                {"id": "left", "title": "Migrate the ledger table in place under a lock",
                    "detail": "Stops writes for about a minute.", "recommended": true},
                {"id": "right", "title": "Right"},
            ]),
        )],
    );
    runtime.state.nav.chat.set_open(false);
    runtime.state.nav.rail = Some(false);
    runtime.set_viewport((592.0, 900.0), 1.0);
    runtime.invalidate();
    // The record lays itself out for the width it had the frame before.
    runtime.frame_at(1000.0);
    runtime.frame_at(1100.0);
    runtime.frame_at(1200.0);
    let elements = runtime.elements();
    let record = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("record"))
        .unwrap()
        .rect;
    let (left, right) = (record[0] + 20.0, record[0] + record[2] - 20.0);
    assert_eq!(right - left, 320.0);
    let out: Vec<_> = elements
        .iter()
        .filter(|e| !e.exiting && e.path.contains("/flow-form"))
        .filter(|e| e.rect[0] < left - 0.5 || e.rect[0] + e.rect[2] > right + 0.5)
        .map(|e| (e.key.clone(), e.text.clone(), e.rect))
        .collect();
    assert!(out.is_empty(), "past the record's content: {out:#?}");
    let field = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("form-steer-text"))
        .unwrap()
        .rect;
    assert!(
        field[2] >= 160.0,
        "the words for the agent are squeezed to {field:?}"
    );

    let mut stops = Vec::new();
    let mut at = 1200.0;
    for _ in 0..20 {
        key(&mut runtime, Key::Tab, at);
        at += 100.0;
        let steering = within(&runtime.accessibility_json())
            .into_iter()
            .find(|n| n["key"] == "form-steer-text")
            .is_some_and(|n| within(n).into_iter().any(has_focus));
        stops.extend(if steering {
            Some("form-steer-text".to_string())
        } else {
            focused(&runtime)
        });
    }
    for control in ["option-left", "form-cancel", "form-steer-text"] {
        assert!(
            stops.iter().any(|s| s == control),
            "Tab never reached {control}: {stops:?}"
        );
    }
}

/// 2026-11-11T12:00:00Z.
const NOW: f64 = 1_794_398_400_000.0;

fn card(id: &str, state: &str, more: Value) -> Value {
    let mut task = json!({
        "id": id, "name": "Fix the redirect", "project": "content", "state": state, "steps": [],
        "sentence": "Under way.", "age": "5m", "drift": null, "held": null, "heldBy": null,
        "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
        "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": format!("r-{id}"), "runs": [format!("r-{id}")],
        "at": NOW - 60_000.0,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

/// mk-pc's board with `task` on it, drawn on the test clock with Desktop's own poll.
fn on_board(harness: &Harness<App>, task: Value) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    app.apply(
        serde_json::from_value(json!({
            "machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"},
            "message": {"_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0",
                "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": [task], "seq": 1},
        }))
        .unwrap(),
    );
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.poll = Some(collie_desktop_board::poll);
    runtime.frame(0.0);
    runtime.frame_at(16.0);
    runtime
}

fn keep_the_old_path() -> Value {
    let asked = json!({"kind": "question", "run": "r-t1", "id": "c1", "step": "plan",
        "topic": "the path", "text": "Keep the old path working?", "options": [
            {"id": "yes", "title": "Yes", "subtitle": "Keep it"},
            {"id": "no", "title": "No", "subtitle": null}]});
    card(
        "t1",
        "blocked",
        json!({"decision": asked, "questions": [asked]}),
    )
}

/// Presses `key` once the panels have landed, the press landing at `at` + 100 ms.
fn press_at(runtime: &mut Runtime<App>, key: &str, at: f64) {
    runtime.settle_all();
    tap(runtime, key, at);
}

fn answers(harness: &Harness<App>) -> Vec<Value> {
    sent(harness)
        .into_iter()
        .filter(|a| a["_tag"] == "Answer")
        .collect()
}

/// The names of the card's own choices.
fn card_choices(runtime: &Runtime<App>) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter(|n| {
            n["key"]
                .as_str()
                .is_some_and(|k| k.starts_with("card-t1-choice-"))
        })
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

/// The names of the dialog's options.
fn choices(runtime: &Runtime<App>) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter(|n| n["key"].as_str().is_some_and(|k| k.starts_with("option-")))
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

/// Answers Yes with one click on the card; the answer lands at the returned millisecond.
fn answer_yes(runtime: &mut Runtime<App>) -> f64 {
    press_at(runtime, "card-t1-choice-yes", 100.0);
    200.0
}

#[test]
fn a_cards_answer_is_held_with_undo_and_sent_once_five_seconds_on() {
    let harness = Harness::<App>::new();
    let mut runtime = on_board(&harness, keep_the_old_path());
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 4_900.0);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-c1"),
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Answered Yes"
    );
    assert_eq!(
        said(&runtime, "card-t1-undo-r-t1-c1"),
        "Undo answer to: Keep the old path working? (plan · r-t1 on mk-pc · c1)"
    );
    assert!(
        answers(&harness).is_empty(),
        "nothing is sent while Undo holds"
    );
    runtime.frame_at(answered + 5_000.0);
    assert_eq!(
        answers(&harness),
        [json!({"_tag": "Answer", "runId": "r-t1", "decision": "c1", "value": "yes"})]
    );
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-c1"),
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Sending Yes to mk-pc…"
    );
    runtime.frame_at(answered + 9_000.0);
    assert_eq!(answers(&harness).len(), 1, "sent once");
}

#[test]
fn undo_sends_nothing_and_gives_the_card_back_its_question_and_choices() {
    let harness = Harness::<App>::new();
    let mut runtime = on_board(&harness, keep_the_old_path());
    runtime.settle_all();
    let card_prompt = |runtime: &Runtime<App>| {
        let tree = runtime.accessibility_json();
        let card = within(&tree)
            .into_iter()
            .find(|node| node["key"] == "card-t1")
            .expect("the card");
        within(card)
            .into_iter()
            .find(|node| node["name"] == "Keep the old path working?")
            .and_then(|node| node["name"].as_str().map(String::from))
    };
    let before_prompt = card_prompt(&runtime).expect("the question on the card before answering");
    let before_choices = card_choices(&runtime);
    assert_eq!(before_choices, ["Yes", "No"]);
    let answered = answer_yes(&mut runtime);
    assert!(card_prompt(&runtime).is_none());
    press_at(&mut runtime, "card-t1-undo-r-t1-c1", answered + 1_900.0);
    runtime.frame_at(answered + 6_000.0);
    assert!(answers(&harness).is_empty(), "{:?}", sent(&harness));
    assert_eq!(
        card_prompt(&runtime).as_deref(),
        Some(before_prompt.as_str())
    );
    assert_eq!(card_choices(&runtime), before_choices);
    assert!(
        !shown(&runtime, "card-t1-answer"),
        "a lone question's options answer it, so its form is in the menu"
    );
    press_at(&mut runtime, "card-t1-menu", answered + 6_100.0);
    let item = within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == "Answer…")
        .and_then(|n| n["key"].as_str().map(String::from))
        .expect("Answer… in the card's menu");
    press_at(&mut runtime, &item, answered + 6_300.0);
    assert_eq!(said(&runtime, "question-text"), before_prompt);
    assert_eq!(choices(&runtime), before_choices);
}

#[test]
fn each_held_answer_identifies_its_choice_when_two_runs_ask_what_next() {
    let harness = Harness::<App>::new();
    let first = json!({"kind": "question", "run": "r-t1", "id": "next-1", "step": "plan",
        "topic": "next-1", "text": "What next?", "options": [
            {"id": "Implement now", "title": "Implement now"}, {"id": "Stop", "title": "Stop"}]});
    let second = json!({"kind": "question", "run": "r-t2", "id": "next", "step": "architecture",
        "topic": "next", "text": "What next?", "options": first["options"]});
    let mut runtime = on_board(
        &harness,
        card(
            "t1",
            "blocked",
            json!({"decision": first, "runs": ["r-t1", "r-t2"], "questions": [first, second]}),
        ),
    );
    press_at(&mut runtime, "card-t1-choice-Implement now", 100.0);
    runtime.frame_at(1_100.0);
    press_at(&mut runtime, "card-t1-choice-Implement now", 1_200.0);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-next-1"),
        "What next? (plan · r-t1 on mk-pc · next-1) · Answered Implement now"
    );
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t2-next"),
        "What next? (architecture · r-t2 on mk-pc · next) · Answered Implement now"
    );
    assert_eq!(
        said(&runtime, "card-t1-undo-r-t1-next-1"),
        "Undo answer to: What next? (plan · r-t1 on mk-pc · next-1)"
    );
    assert_eq!(
        said(&runtime, "card-t1-undo-r-t2-next"),
        "Undo answer to: What next? (architecture · r-t2 on mk-pc · next)"
    );
    press_at(&mut runtime, "card-t1-undo-r-t1-next-1", 2_200.0);
    runtime.frame_at(7_200.0);
    assert_eq!(
        answers(&harness),
        [json!({"_tag": "Answer", "runId": "r-t2", "decision": "next", "value": "Implement now"})],
        "only the answer not taken back is sent"
    );
    assert_eq!(card_choices(&runtime), ["Implement now", "Stop"]);
}

#[test]
fn a_held_answer_is_dropped_when_another_front_door_settles_its_choice() {
    let harness = Harness::<App>::new();
    let mut runtime = on_board(&harness, keep_the_old_path());
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 1_000.0);
    runtime.state.apply(
        serde_json::from_value(json!({
            "machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"},
            "message": {"_tag": "Upsert", "seq": 2,
                "task": card("t1", "active", json!({"questions": []}))},
        }))
        .unwrap(),
    );
    runtime.frame_at(answered + 2_000.0);
    runtime.frame_at(answered + 7_000.0);
    assert!(answers(&harness).is_empty(), "{:?}", sent(&harness));
}

#[test]
fn an_answer_still_held_when_desktop_shuts_down_is_never_sent() {
    let harness = Harness::<App>::new();
    let mut runtime = on_board(&harness, keep_the_old_path());
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 2_000.0);
    drop(runtime);
    assert!(answers(&harness).is_empty(), "{:?}", sent(&harness));
}

#[test]
fn a_release_from_a_card_still_asks_for_its_confirmation_before_anything_is_sent() {
    let harness = Harness::<App>::new();
    let offer = json!({"id": "release", "title": "Release it", "run": "r-t1"});
    let mut runtime = on_board(
        &harness,
        card(
            "t1",
            "done",
            json!({
                "shipping": "merge", "offer": offer,
                "mrs": [{
                    "id": "github.com/cego/collie#1", "mr": "https://github.com/cego/collie/pull/1",
                    "label": "cego/collie#1", "short": "collie#1", "run": "r-t1", "state": "open",
                    "head": "abcdef1", "ready": true, "waitsOn": []
                }]
            }),
        ),
    );
    press_at(&mut runtime, "card-t1-primary", 100.0);
    harness.fake.answer(
        "offers",
        Ok(json!([{
            "id": "release", "title": "Release it", "workflow": "release", "arguments": null,
            "kind": "action", "ships": "release", "primary": true, "unavailable": null,
            "confirm": "Tags and deploys it."
        }])),
    );
    settle(&mut runtime, &harness, 300.0);
    runtime.frame_at(6_000.0);
    assert!(sent(&harness).is_empty(), "{:?}", sent(&harness));
    assert_eq!(said(&runtime, "offer-confirm"), "Tags and deploys it.");
}

/// mk-pc's board saying `task` changed.
fn upsert(runtime: &mut Runtime<App>, task: Value) {
    runtime.state.apply(
        serde_json::from_value(json!({
            "machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"},
            "message": {"_tag": "Upsert", "seq": 2, "task": task},
        }))
        .unwrap(),
    );
}

#[test]
fn two_runs_asking_the_same_choice_name_are_each_answered_on_the_card() {
    let harness = Harness::<App>::new();
    let first = json!({"kind": "question", "run": "r-t1", "id": "confirm", "step": "plan",
        "topic": "the path", "text": "Keep the old path working?", "options": [
            {"id": "yes", "title": "Yes"}, {"id": "no", "title": "No"}]});
    let second = json!({"kind": "question", "run": "r-t2", "id": "confirm", "step": "review",
        "topic": "the merge", "text": "Merge it?", "options": [
            {"id": "go", "title": "Go"}, {"id": "stop", "title": "Stop"}]});
    let mut runtime = on_board(
        &harness,
        card(
            "t1",
            "blocked",
            json!({"decision": first, "questions": [first, second]}),
        ),
    );
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 100.0);
    assert_eq!(card_choices(&runtime), ["Go", "Stop"]);
    press_at(&mut runtime, "card-t1-choice-go", answered + 500.0);
    runtime.frame_at(answered + 700.0);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-confirm"),
        "Keep the old path working? (plan · r-t1 on mk-pc · confirm) · Answered Yes"
    );
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t2-confirm"),
        "Merge it? (review · r-t2 on mk-pc · confirm) · Answered Go"
    );
    runtime.frame_at(answered + 7_000.0);
    assert_eq!(
        answers(&harness),
        [
            json!({"_tag": "Answer", "runId": "r-t1", "decision": "confirm", "value": "yes"}),
            json!({"_tag": "Answer", "runId": "r-t2", "decision": "confirm", "value": "go"}),
        ]
    );
}

#[test]
fn a_held_answer_keeps_its_undo_when_a_proposal_takes_the_cards_decision() {
    let harness = Harness::<App>::new();
    let mut runtime = on_board(&harness, keep_the_old_path());
    let answered = answer_yes(&mut runtime);
    let mut proposed = keep_the_old_path();
    proposed["decision"] = json!({"kind": "proposal", "id": "p1", "hash": "h1",
        "text": "Merge the branch.", "actions": [{"text": "merge !12", "allowed": true}]});
    upsert(&mut runtime, proposed);
    runtime.frame_at(answered + 1_000.0);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-c1"),
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Answered Yes"
    );
    press_at(&mut runtime, "card-t1-undo-r-t1-c1", answered + 2_000.0);
    runtime.frame_at(answered + 7_000.0);
    assert!(answers(&harness).is_empty(), "{:?}", sent(&harness));
}

#[test]
fn a_sent_answer_says_so_beside_the_next_open_choice() {
    let harness = Harness::<App>::new();
    let first = json!({"kind": "question", "run": "r-t1", "id": "c1", "step": "plan",
        "topic": "the path", "text": "Keep the old path working?", "options": [
            {"id": "yes", "title": "Yes"}, {"id": "no", "title": "No"}]});
    let second = json!({"kind": "question", "run": "r-t1", "id": "c2", "step": "plan",
        "topic": "the flag", "text": "Ship behind a flag?", "options": [
            {"id": "flag", "title": "Flag"}, {"id": "bare", "title": "Bare"}]});
    let mut runtime = on_board(
        &harness,
        card(
            "t1",
            "blocked",
            json!({"decision": first, "questions": [first, second]}),
        ),
    );
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 5_000.0);
    assert_eq!(answers(&harness).len(), 1);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-c1"),
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Sending Yes to mk-pc…"
    );
    assert_eq!(card_choices(&runtime), ["Flag", "Bare"]);
}

#[test]
fn each_sent_answer_keeps_its_own_receipt_when_the_host_confirms_one() {
    let harness = Harness::<App>::new();
    let first = json!({"kind": "question", "run": "r-t1", "id": "c1", "step": "plan",
        "topic": "the path", "text": "Keep the old path working?", "options": [
            {"id": "yes", "title": "Yes"}, {"id": "no", "title": "No"}]});
    let second = json!({"kind": "question", "run": "r-t2", "id": "c2", "step": "plan",
        "topic": "the flag", "text": "Ship behind a flag?", "options": [
            {"id": "flag", "title": "Flag"}, {"id": "bare", "title": "Bare"}]});
    let mut runtime = on_board(
        &harness,
        card(
            "t1",
            "blocked",
            json!({"decision": first, "questions": [first, second]}),
        ),
    );
    let answered = answer_yes(&mut runtime);
    runtime.frame_at(answered + 400.0);
    press_at(&mut runtime, "card-t1-choice-flag", answered + 500.0);
    runtime.frame_at(answered + 6_000.0);
    assert_eq!(answers(&harness).len(), 2);
    harness.fake.answer("act", Ok(json!("Answered")));
    settle(&mut runtime, &harness, answered + 6_100.0);
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t1-c1"),
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Answered Yes; waiting for mk-pc's board"
    );
    assert_eq!(
        said(&runtime, "card-t1-receipt-r-t2-c2"),
        "Ship behind a flag? (plan · r-t2 on mk-pc · c2) · Sending Flag to mk-pc…"
    );
}

#[test]
fn the_cards_recommended_choice_is_marked() {
    let harness = Harness::<App>::new();
    let asked = json!({"kind": "question", "run": "r-t1", "id": "c1", "step": "plan",
        "topic": "the path", "text": "Keep the old path working?", "options": [
            {"id": "yes", "title": "Yes", "recommended": true}, {"id": "no", "title": "No"}]});
    let runtime = on_board(
        &harness,
        card(
            "t1",
            "blocked",
            json!({"decision": asked, "questions": [asked]}),
        ),
    );
    assert_eq!(card_choices(&runtime), ["Yes, recommended", "No"]);
}
