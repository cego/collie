//! The board as the human meets it: built from Flock items, drawn by Rune without a window,
//! pressed, and its calls read off a fake core. Nothing here reaches a real host.

mod support;

use collie_desktop_board::board::offer_form::OfferEntry;
use collie_desktop_board::board::{Dialog, model};
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::calls::{CallError, Post};
use collie_desktop_board::shell::Page;
use collie_desktop_board::shell::panes::{self, Side, Window};
use collie_desktop_board::status::{self, Status};
use collie_desktop_board::{App, view};
use collie_desktop_protocol::generated::{ActPayload, GlyphState, Task, TerminalPayload};
use collie_desktop_terminal::view::{Link, Tab};
use rune::{Env, Key, KeyEvent, Mods, Runtime, TextEdit, row};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::pane::{Panes, Queued, pane_core_logged, typed_settled, until as drawn_until};

/// 2026-11-11T12:00:00Z.
const NOW: f64 = 1_794_398_400_000.0;
const DAY: f64 = 86_400_000.0;

fn task(id: &str, name: &str, state: &str, more: Value) -> Value {
    let mut task = json!({
        "id": id, "name": name, "project": "content", "state": state, "steps": [],
        "sentence": format!("{name} is under way."), "age": "5m", "drift": null, "held": null,
        "heldBy": null, "decision": null, "agents": [], "children": [], "mr": null,
        "branch": null, "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": format!("r-{id}"), "runs": [format!("r-{id}")],
        "at": NOW - 60_000.0,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

fn machine(installation: &str, profile: &str, name: &str) -> Value {
    json!({"installation": installation, "profile": profile, "name": name})
}

fn snapshot(machine: &Value, tasks: Vec<Value>) -> Value {
    json!({"machine": machine, "message": {
        "_tag": "Snapshot", "installation": machine["installation"], "build": "0.118.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": tasks, "seq": 1,
    }})
}

fn pc() -> Value {
    machine("inst-pc", "p-pc", "mk-pc")
}

fn vm() -> Value {
    machine("inst-vm", "p-vm", "vm-mk")
}

fn question(run: &str, id: &str, text: &str) -> Value {
    json!({"kind": "question", "run": run, "id": id, "step": "plan", "topic": "the path",
    "text": text, "options": [
        {"id": "yes", "title": "Yes", "subtitle": "Keep it"},
        {"id": "no", "title": "No", "subtitle": null},
    ]})
}

/// An app on a fake core, at a fixed now and in UTC, that has heard `items`.
fn app(harness: &Harness<App>, items: Vec<Value>) -> App {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    for item in items {
        app.apply(serde_json::from_value(item).unwrap());
    }
    app
}

fn runtime(app: App) -> Runtime<App> {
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
    // The first frame measures the board; its columns are drawn on the next.
    runtime.frame(0.0);
    runtime.frame(0.016);
    runtime
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn node(runtime: &Runtime<App>, key: &str) -> Option<Value> {
    let tree = runtime.accessibility_json();
    within(&tree).into_iter().find(|n| n["key"] == key).cloned()
}

fn has_state(node: &Value, state: &str) -> bool {
    node["states"]
        .as_array()
        .is_some_and(|s| s.iter().any(|one| one == state))
}

/// The names of the cards drawn inside the node keyed `key`.
fn cards_in(runtime: &Runtime<App>, key: &str) -> Vec<String> {
    let Some(section) = node(runtime, key) else {
        return Vec::new();
    };
    within(&section)
        .into_iter()
        .filter(|n| n["role"] == "button")
        .filter(|n| has_state(n, "checked") || has_state(n, "unchecked"))
        .map(|n| n["name"].as_str().unwrap().to_string())
        .collect()
}

/// Presses `key` where it rests, as a person waits for a panel to land before pressing in it.
fn press(runtime: &mut Runtime<App>, key: &str) {
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = runtime.find(key).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    runtime.pointer_down(x, y);
    runtime.frame(0.05);
    runtime.pointer_up(x, y);
    runtime.frame(1.0);
}

fn double_press(runtime: &mut Runtime<App>, key: &str) {
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = runtime.find(key).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    for _ in 0..2 {
        runtime.pointer_down(x, y);
        runtime.frame(0.05);
        runtime.pointer_up(x, y);
        runtime.frame(0.05);
    }
    runtime.frame(1.0);
}

fn type_key(runtime: &mut Runtime<App>, key: &str, text: &str) {
    press(runtime, key);
    runtime.key(KeyEvent {
        key: Key::Text(text.into()),
        mods: Mods::default(),
    });
    runtime.frame(1.0);
}

fn settle(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    harness.settle(&mut runtime.state);
    redraw(runtime);
}

/// A card's held answer is sent once its Undo window closes.
fn undo_window_closes(runtime: &mut Runtime<App>) {
    runtime.frame(5.0);
}

/// Draws again after a test changed the state by hand.
fn redraw(runtime: &mut Runtime<App>) {
    runtime.invalidate();
    runtime.frame(1.0);
}

/// Presses the item of the open menu that says `name`.
fn choose(runtime: &mut Runtime<App>, name: &str) {
    let tree = runtime.accessibility_json();
    let key = within(&tree)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == name)
        .and_then(|n| n["key"].as_str().map(String::from))
        .unwrap_or_else(|| panic!("no {name} in the menu: {tree:#}"));
    press(runtime, &key);
}

/// Each `act` the board sent, checked to be one the core's protocol takes.
fn acts(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .inspect(|asked| {
            serde_json::from_value::<ActPayload>(asked.clone())
                .unwrap_or_else(|e| panic!("{asked} is no act payload: {e}"));
        })
        .collect()
}

/// Records each pane the board asks for: installation, Run and Machine.
fn record_panes(app: &mut App) -> Arc<Mutex<Vec<(String, String, String)>>> {
    let asked: Arc<Mutex<Vec<(String, String, String)>>> = Arc::default();
    let said = asked.clone();
    app.go_to = Some(Box::new(move |payload: TerminalPayload, machine, _| {
        said.lock().unwrap().push((
            payload.installation,
            payload.run_id.unwrap_or_default(),
            machine.clone(),
        ));
        Tab::new(None, machine, 100, 30)
    }));
    asked
}

#[test]
fn the_sections_and_the_header_count_every_machines_tasks_and_urgent_work_is_said_in_warning() {
    let harness = Harness::new();
    let asking = task("t-ask", "Ask me", "blocked", json!({}));
    let runtime = runtime(app(
        &harness,
        vec![
            snapshot(&pc(), vec![asking.clone()]),
            snapshot(
                &vm(),
                vec![
                    task("t-vm", "Ask me too", "blocked", json!({})),
                    task("t-work", "Busy", "active", json!({})),
                    task("t-wait", "Look at me", "stopped", json!({})),
                ],
            ),
        ],
    ));
    let header = node(&runtime, "header").expect("a header");
    assert_eq!(header["role"], "status");
    assert_eq!(
        header["name"],
        "2 tasks are waiting on you. 1 waiting on you. 1 working."
    );
    assert!(urgent(&runtime.state), "work that needs you is urgent");
    let order: Vec<String> = within(&runtime.accessibility_json())
        .into_iter()
        .filter(|n| n["role"] == "group")
        .filter_map(|n| n["name"].as_str().map(String::from))
        .filter(|name| {
            ["Needs you", "Waiting on you", "Working", "Finished"]
                .iter()
                .any(|s| name.starts_with(s))
        })
        .collect();
    assert_eq!(order, ["Needs you, 2", "Waiting on you, 1", "Working, 1"]);
    assert_eq!(cards_in(&runtime, "needs-you"), ["Ask me", "Ask me too"]);

    let calm = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t", "Busy", "active", json!({}))],
        )],
    );
    assert!(!urgent(&calm.state));
    assert_eq!(
        node(&calm, "header").unwrap()["name"],
        "Nothing needs you. 1 working."
    );
}

fn urgent(app: &App) -> bool {
    let placed = app.placed();
    let tasks: Vec<_> = placed.iter().map(|p| p.task).collect();
    model::header_sentence(&tasks, Some(NOW)).1
}

fn runtime_of(harness: &Harness<App>, items: Vec<Value>) -> Runtime<App> {
    runtime(app(harness, items))
}

#[test]
fn an_unseen_finished_task_is_drawn_outside_the_fold_a_seen_one_only_inside_and_finished_counts_both()
 {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot(
                &pc(),
                vec![task(
                    "t-seen",
                    "Read",
                    "done",
                    json!({"landed": true, "unseen": false}),
                )],
            ),
            snapshot(
                &vm(),
                vec![task(
                    "t-unseen",
                    "Report",
                    "done",
                    json!({"landed": true, "unseen": true}),
                )],
            ),
        ],
    );
    assert_eq!(node(&runtime, "finished").unwrap()["name"], "Finished, 2");
    assert_eq!(cards_in(&runtime, "finished"), ["Report"]);
    press(&mut runtime, "finished-seen");
    assert_eq!(cards_in(&runtime, "finished"), ["Report", "Read"]);
}

#[test]
fn waiting_work_older_than_a_week_is_folded_but_ready_work_never_is() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![
                task("t-new", "Fresh", "stopped", json!({"at": NOW - DAY})),
                task("t-old", "Stale", "stopped", json!({"at": NOW - 8.0 * DAY})),
                task(
                    "t-ready",
                    "Ready",
                    "done",
                    json!({"at": NOW - 9.0 * DAY, "ready": true}),
                ),
            ],
        )],
    );
    assert_eq!(cards_in(&runtime, "waiting"), ["Fresh", "Ready"]);
    let older = node(&runtime, "waiting-older").expect("the older fold");
    assert!(
        within(&older)
            .iter()
            .any(|n| n["name"] == "1 older than a week"),
        "{older}"
    );
    press(&mut runtime, "waiting-older");
    assert_eq!(cards_in(&runtime, "waiting"), ["Fresh", "Ready", "Stale"]);
}

#[test]
fn a_flock_that_has_heard_nothing_says_it_is_connecting_and_an_empty_one_says_so() {
    let harness = Harness::new();
    let waiting = runtime_of(&harness, vec![]);
    assert!(node(&waiting, "connecting").is_some());
    assert!(node(&waiting, "board-empty").is_none());
    let empty = runtime_of(&harness, vec![snapshot(&pc(), vec![])]);
    assert!(node(&empty, "connecting").is_none());
    assert_eq!(
        node(&empty, "board-empty").unwrap()["name"],
        "Nothing on the board yet."
    );
}

#[test]
fn a_machine_without_collie_is_said_with_onboard_which_onboards_it_and_one_out_of_reach_has_no_action()
 {
    let harness = Harness::new();
    let lost = |profile: &str, name: &str, state: &str| {
        json!({"_tag": "Lost", "machine": {"profile": profile, "name": name},
            "state": state, "reason": "ssh: connection refused", "at": NOW})
    };
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot(&pc(), vec![]),
            lost("p-vm", "vm-mk", "no-collie"),
            lost("p-lap", "mk-laptop", "unreachable"),
        ],
    );
    let bare = node(&runtime, "lost-p-vm").expect("an alert for vm-mk");
    assert_eq!(bare["description"], "ssh: connection refused");
    assert!(node(&runtime, "lost-p-lap").is_some());
    assert!(node(&runtime, "onboard-p-lap").is_none());
    press(&mut runtime, "onboard-p-vm");
    let asked = harness.fake.asked_of("onboard");
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["profile"], "p-vm");
    assert_eq!(
        runtime.state.nav.page,
        Page::Board,
        "the onboarding shows over the board"
    );
}

#[test]
fn a_machine_that_needs_an_ssh_login_is_said_with_log_in_which_runs_kssh_login_once() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot(&pc(), vec![]),
            json!({"_tag": "Lost", "machine": {"profile": "p-vm", "name": "vm-mk"},
                "state": "ssh-login", "reason": "login required", "at": NOW}),
        ],
    );
    let alert = node(&runtime, "lost-p-vm").expect("an alert for vm-mk");
    assert_eq!(alert["description"], "login required");
    press(&mut runtime, "kssh-login-p-vm");
    press(&mut runtime, "kssh-login-p-vm");
    assert_eq!(harness.fake.asked_of("ksshLogin").len(), 1);
    harness.fake.answer(
        "ksshLogin",
        Err(CallError("kssh login exited 1: timed out".into())),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        node(&runtime, "lost-p-vm").unwrap()["description"],
        "kssh login exited 1: timed out"
    );
    press(&mut runtime, "kssh-login-p-vm");
    assert_eq!(harness.fake.asked_of("ksshLogin").len(), 2);
}

#[test]
fn a_machine_that_drops_keeps_its_cards_as_of_when_and_they_open_nothing() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![
            snapshot(&pc(), vec![task("t-pc", "Here", "active", json!({}))]),
            snapshot(&vm(), vec![task("t-vm", "There", "active", json!({}))]),
            json!({"_tag": "Lost", "machine": {"profile": "p-vm", "name": "vm-mk"},
                "state": "unreachable", "reason": "gone", "at": 5.0 * 60_000.0}),
        ],
    );
    let panes = record_panes(&mut app);
    let as_of: Vec<(String, Option<f64>)> = app
        .placed()
        .into_iter()
        .map(|p| (p.task.id.clone(), p.as_of))
        .collect();
    assert_eq!(
        as_of,
        [("t-pc".to_string(), None), ("t-vm".into(), Some(300_000.0))]
    );
    let mut runtime = runtime(app);
    let card = node(&runtime, "card-t-vm").unwrap();
    assert!(
        within(&card).iter().any(|n| n["name"]
            .as_str()
            .is_some_and(|s| s.contains("as of 00:05"))),
        "{card}"
    );
    double_press(&mut runtime, "card-t-vm");
    assert!(panes.lock().unwrap().is_empty());
    assert_eq!(
        runtime.state.selected_key().as_deref(),
        Some("inst-vm:t-vm")
    );
}

#[test]
fn a_gitlab_token_due_within_two_weeks_is_said_and_renew_opens_settings() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), vec![])]);
    assert_eq!(harness.fake.asked_of("credentials").len(), 1);
    let held = |expires: &str| {
        Ok(
            json!({"gitlab": {"expires": expires}, "helle": false, "linear": false, "host": "gitlab.com",
            "tokenPage": "https://gitlab.com/-/user_settings/personal_access_tokens"}),
        )
    };
    harness.fake.push("credentials", held("2027-02-01"));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "renew-gitlab").is_none());
    harness.fake.push("credentials", held("2026-11-20"));
    settle(&harness, &mut runtime);
    let alert = node(&runtime, "renew-gitlab").expect("a renewal alert");
    assert_eq!(alert["name"], "The GitLab token expires on 2026-11-20");
    press(&mut runtime, "renew");
    assert_eq!(runtime.state.nav.page, Page::Settings);
}

#[test]
fn the_selected_card_is_the_chats_chip_and_clearing_the_chip_lets_the_card_go() {
    let harness = Harness::new();
    let app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "One", "active", json!({}))],
        )],
    );
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1");
    let chip = runtime
        .state
        .chat
        .about
        .clone()
        .expect("the card rides on the chat");
    assert_eq!(
        (
            chip.machine.as_str(),
            chip.task.as_str(),
            chip.run.as_str(),
            chip.name.as_str()
        ),
        ("mk-pc", "t1", "r-t1", "One")
    );
    runtime.update(|app, _| app.chat.choose(None));
    runtime.frame(1.0);
    assert!(!has_state(&node(&runtime, "card-t1").unwrap(), "checked"));
}

#[test]
fn a_press_selects_a_card_a_double_press_opens_it_and_escape_lets_it_go() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![
                task("t1", "One", "active", json!({})),
                task("t2", "Two", "active", json!({})),
            ],
        )],
    );
    let panes = record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1");
    assert!(has_state(&node(&runtime, "card-t1").unwrap(), "checked"));
    assert!(panes.lock().unwrap().is_empty(), "a press opens nothing");
    press(&mut runtime, "card-t2");
    assert!(!has_state(&node(&runtime, "card-t1").unwrap(), "checked"));
    assert!(has_state(&node(&runtime, "card-t2").unwrap(), "checked"));

    runtime.key(KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    });
    runtime.frame(1.0);
    assert_eq!(runtime.state.selected_key(), None);

    double_press(&mut runtime, "card-t1");
    assert_eq!(
        runtime.state.open_run,
        Some(("inst-pc".into(), "r-t1".into()))
    );
    assert!(
        panes.lock().unwrap().is_empty(),
        "opening a card attaches no pane; Go to pane does"
    );
    assert_eq!(runtime.state.selected_key().as_deref(), Some("inst-pc:t1"));
    assert!(
        acts(&harness).is_empty(),
        "a seen card is opened without a seen"
    );
}

#[test]
fn opening_an_unseen_runs_record_sends_its_machine_one_seen() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Report",
                "done",
                json!({"landed": true, "unseen": true}),
            )],
        )],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    double_press(&mut runtime, "card-t1");
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["installation"], "inst-pc");
    assert_eq!(sent[0]["action"], json!({"_tag": "Seen", "runId": "r-t1"}));
}

#[test]
fn stop_is_sent_under_one_request_and_try_again_sends_that_request_again() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Stop run");
    let sent = acts(&harness);
    assert_eq!(
        sent[0]["action"],
        json!({"_tag": "Control", "runId": "r-t1", "control": "stop", "set": true})
    );
    let request = sent[0]["request"].as_str().expect("a request").to_string();
    harness
        .fake
        .answer("act", Err(CallError("Collie on mk-pc is busy".into())));
    settle(&harness, &mut runtime);
    let notice = &runtime.state.board.notices[0];
    assert_eq!(notice.title, "Collie on mk-pc is busy");
    let id = notice.id;
    runtime.state.try_again(id);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["request"], request.as_str());
    assert_eq!(sent[1]["action"], sent[0]["action"]);
}

#[test]
fn an_action_on_a_saved_board_says_why_it_was_not_sent() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![
            json!({"_tag": "Saved", "machine": vm(), "herds": [{"id": "h1"}],
            "tasks": [task("t1", "Busy", "active", json!({}))], "at": 14.0 * 3_600_000.0 + 5.0 * 60_000.0}),
        ],
    );
    app.do_action(
        "inst-vm:t1",
        &collie_desktop_board::board::cards::CardAction::Stop,
    );
    let sent = acts(&harness);
    assert_eq!(sent[0]["unsent"], "its board is a saved one, as of 14:05");
}

#[test]
fn offers_are_read_for_the_run_and_one_with_arguments_is_invoked_with_what_was_typed() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Shipped", "done", json!({}))],
        )],
    );
    app.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::Offers,
    );
    assert_eq!(
        harness.fake.asked_of("offers"),
        [json!({"installation": "inst-pc", "runId": "r-t1"})]
    );
    harness.fake.answer(
        "offers",
        Ok(json!([
            {"id": "release", "title": "Release it", "workflow": "release", "arguments": null,
                "kind": "action", "primary": true, "unavailable": "a release is running"},
            {"id": "redo", "title": "Do it again", "workflow": "implement",
                "arguments": {"type": "object", "required": ["goal"], "properties": {
                    "goal": {"type": "string"}, "rounds": {"type": "number"}}},
                "kind": "follow-up", "primary": false, "unavailable": null},
        ])),
    );
    let mut runtime = runtime(app);
    settle(&harness, &mut runtime);
    let refused = node(&runtime, "offer-release").expect("the release offer");
    assert!(has_state(&refused, "disabled"));
    assert_eq!(refused["name"], "Release it: a release is running");
    press(&mut runtime, "offer-redo");
    assert!(node(&runtime, "field-goal").is_some());
    if let Some(Dialog::Offers { fields, .. }) = &mut runtime.state.board.dialog {
        for entry in fields.iter_mut() {
            entry.edit = TextEdit::new(if entry.field.name == "goal" {
                "fix the redirect"
            } else {
                "3"
            });
        }
    }
    redraw(&mut runtime);
    press(&mut runtime, "invoke");
    let sent = acts(&harness);
    assert_eq!(
        sent[0]["action"],
        json!({"_tag": "Invoke", "runId": "r-t1", "offer": "redo",
            "input": {"goal": "fix the redirect", "rounds": 3}})
    );
    assert!(runtime.state.board.dialog.is_none());
}

/// Presses the element whose path holds each of `path`'s keys, ending in its last.
fn press_in(runtime: &mut Runtime<App>, path: &str) {
    let parts: Vec<&str> = path.split('/').collect();
    let found = runtime
        .elements()
        .into_iter()
        .map(|e| e.path)
        .find(|p| {
            p.ends_with(&format!("/{}", parts[parts.len() - 1]))
                && parts.iter().all(|part| p.split('/').any(|s| s == *part))
        })
        .unwrap_or_else(|| panic!("no {path}"));
    press(runtime, &found);
}

fn type_into(fields: &mut [OfferEntry], name: &str, text: &str) {
    let entry = fields.iter_mut().find(|e| e.field.name == name).unwrap();
    entry.edit = TextEdit::new(text);
}

fn offers_of(harness: &Harness<App>, offers: Value) -> Runtime<App> {
    let mut app = app(
        harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Shipped", "done", json!({}))],
        )],
    );
    app.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::Offers,
    );
    harness.fake.answer("offers", Ok(offers));
    let mut runtime = runtime(app);
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn invoking_an_offer_accepts_both_numbers_and_free_text_for_the_same_argument() {
    for (entry, expected) in [("3", json!(3)), ("auto", json!("auto"))] {
        let harness = Harness::new();
        let mut runtime = offers_of(
            &harness,
            json!([{"id": "redo", "title": "Do it again", "workflow": "implement",
                "kind": "follow-up", "primary": false, "unavailable": null,
                "arguments": {"type": "object", "required": ["rounds"], "properties": {
                    "rounds": {"anyOf": [{"type": "number"}, {"type": "string"}]}}}}]),
        );
        press(&mut runtime, "offer-redo");
        let Some(Dialog::Offers { fields, .. }) = &mut runtime.state.board.dialog else {
            panic!("expected the Offer form");
        };
        type_into(fields, "rounds", entry);
        redraw(&mut runtime);
        press(&mut runtime, "invoke");

        assert_eq!(
            acts(&harness)[0]["action"],
            json!({"_tag": "Invoke", "runId": "r-t1", "offer": "redo",
                "input": {"rounds": expected}})
        );
    }
}

#[test]
fn a_confirmed_offer_waits_for_its_named_button_before_invoking() {
    let harness = Harness::new();
    let mut state = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Shipped", "done", json!({}))],
        )],
    );
    state.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::Offers,
    );
    harness.fake.answer(
        "offers",
        Ok(json!([{
            "id": "merge", "title": "Merge", "workflow": "release", "arguments": null,
            "kind": "follow-up", "ships": "merge", "primary": true, "unavailable": null,
            "confirm": "Merges it and stops: nothing is tagged or deployed."
        }])),
    );
    let mut runtime = runtime(state);
    settle(&harness, &mut runtime);
    press(&mut runtime, "offer-merge");
    assert!(acts(&harness).is_empty(), "nothing is taken before its yes");
    assert_eq!(
        node(&runtime, "offer-confirm").expect("what it does")["name"],
        "Merges it and stops: nothing is tagged or deployed."
    );
    assert_eq!(node(&runtime, "invoke").unwrap()["name"], "Merge");
    press(&mut runtime, "invoke");
    assert_eq!(
        acts(&harness)[0]["action"],
        json!({"_tag": "Invoke", "runId": "r-t1", "offer": "merge", "input": {}})
    );
}

#[test]
fn an_offers_form_draws_each_field_by_its_type_and_refuses_what_a_field_cannot_take_before_sending()
{
    let harness = Harness::new();
    let mut runtime = offers_of(
        &harness,
        json!([{"id": "ship", "title": "Ship it", "workflow": "release", "kind": "follow-up",
            "primary": true, "unavailable": null, "arguments": {"type": "object", "properties": {
                "notify": {"type": "boolean", "description": "Tell the channel"},
                "then": {"type": "string", "enum": ["", "finish"]},
                "count": {"type": "integer"},
                "reviewers": {"type": "array", "items": {"type": "string"}}}}}]),
    );
    press(&mut runtime, "offer-ship");
    assert_eq!(
        node(&runtime, "field-notify").unwrap()["role"],
        "radio-group"
    );
    assert_eq!(
        node(&runtime, "field-notify-help").unwrap()["name"],
        "Tell the channel"
    );
    assert_eq!(node(&runtime, "field-then").unwrap()["role"], "radio-group");
    if let Some(Dialog::Offers { fields, .. }) = &mut runtime.state.board.dialog {
        type_into(fields, "count", "2.5");
    }
    redraw(&mut runtime);
    press(&mut runtime, "invoke");
    assert!(acts(&harness).is_empty(), "nothing malformed is sent");
    assert_eq!(
        node(&runtime, "field-count-error").expect("why")["name"],
        "Count must be a whole number"
    );
    if let Some(Dialog::Offers { fields, .. }) = &mut runtime.state.board.dialog {
        type_into(fields, "count", "2");
        type_into(fields, "reviewers", "alice\n bob");
    }
    redraw(&mut runtime);
    press_in(&mut runtime, "field-notify/segment2");
    press_in(&mut runtime, "field-then/segment1");
    press(&mut runtime, "invoke");
    assert_eq!(
        acts(&harness)[0]["action"]["input"],
        json!({"notify": false, "then": "", "count": 2, "reviewers": ["alice", "bob"]})
    );
}

#[test]
fn a_finished_cards_menu_disables_refused_offers_and_invokes_each_owning_run() {
    for (title, owner, id) in [
        ("Stage app!12", "r-app", "stage"),
        ("Release api!7", "r-api", "release"),
    ] {
        let harness = Harness::new();
        let mut runtime = runtime(app(
            &harness,
            vec![snapshot(
                &pc(),
                vec![task(
                    "fan",
                    "Deliver changes",
                    "done",
                    json!({"offers": [
                        {"id": "release", "title": "Release app!12", "run": "r-app",
                            "unavailable": "a Release is still going"},
                        {"id": "stage", "title": "Stage app!12", "run": "r-app"},
                        {"id": "release", "title": "Release api!7", "run": "r-api"}
                    ]}),
                )],
            )],
        ));
        press(&mut runtime, "card-fan-menu");
        let tree = runtime.accessibility_json();
        let refused = within(&tree)
            .into_iter()
            .find(|n| {
                n["role"] == "menu-item" && n["name"] == "Release app!12 — a Release is still going"
            })
            .expect("the refused offer stays visible with its reason");
        assert!(has_state(refused, "disabled"));
        choose(&mut runtime, "Release app!12 — a Release is still going");
        assert!(harness.fake.asked_of("offers").is_empty());
        assert!(acts(&harness).is_empty());

        choose(&mut runtime, title);
        assert_eq!(
            harness.fake.asked_of("offers"),
            [json!({"installation": "inst-pc", "runId": owner})]
        );
        harness.fake.answer(
            "offers",
            Ok(json!([
                {"id": id, "title": title, "workflow": id, "arguments": null,
                    "kind": "follow-up", "primary": false, "unavailable": null}
            ])),
        );
        settle(&harness, &mut runtime);
        assert_eq!(
            acts(&harness)[0]["action"],
            json!({
                "_tag": "Invoke", "runId": owner, "offer": id, "input": {}
            })
        );
    }
}

#[test]
fn a_question_is_answered_through_act_and_the_card_says_it_is_sending_then_waiting() {
    let harness = Harness::new();
    let asked = question("r-t1", "c1", "Keep the old path working?");
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Fix the redirect",
                "blocked",
                json!({"decision": asked, "questions": [asked]}),
            )],
        )],
    );
    assert_eq!(node(&runtime, "card-t1-answer").unwrap()["name"], "Answer…");
    press(&mut runtime, "card-t1-answer");
    assert_eq!(
        node(&runtime, "question-text").unwrap()["name"],
        "Keep the old path working?"
    );
    assert!(has_state(
        &node(&runtime, "submit-answer").unwrap(),
        "disabled"
    ));
    press(&mut runtime, "option-0");
    assert!(has_state(&node(&runtime, "option-0").unwrap(), "checked"));
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    let sent = acts(&harness);
    assert_eq!(
        sent[0]["action"],
        json!({"_tag": "Answer", "runId": "r-t1", "decision": "c1", "value": "yes"})
    );
    assert!(
        harness.fake.asked_of("answer").is_empty(),
        "answer is the chat's"
    );
    runtime.state.board.dialog = None;
    redraw(&mut runtime);
    assert_eq!(
        node(&runtime, "card-t1-receipt-r-t1-c1").unwrap()["name"],
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Sending Yes to mk-pc…"
    );
    harness.fake.answer("act", Ok(json!("Answered")));
    settle(&harness, &mut runtime);
    assert_eq!(
        node(&runtime, "card-t1-receipt-r-t1-c1").unwrap()["name"],
        "Keep the old path working? (plan · r-t1 on mk-pc · c1) · Answered Yes; waiting for mk-pc's board"
    );
}

#[test]
fn a_refused_answer_gives_the_question_its_controls_back_and_says_why() {
    let harness = Harness::new();
    let asked = question("r-t1", "c1", "Keep the old path working?");
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Fix", "blocked", json!({"decision": asked}))],
        )],
    );
    press(&mut runtime, "card-t1-answer");
    press(&mut runtime, "option-1");
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    harness.fake.answer(
        "act",
        Err(CallError("the question was answered elsewhere".into())),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        node(&runtime, "card-t1-answer").map(|n| n["name"].clone()),
        Some("Answer…".into()),
        "a refused answer is no longer in flight"
    );
    press(&mut runtime, "card-t1-answer");
    assert_eq!(
        node(&runtime, "answer-state").unwrap()["name"],
        "the question was answered elsewhere"
    );
    assert!(!has_state(
        &node(&runtime, "submit-answer").unwrap(),
        "disabled"
    ));
}

#[test]
fn two_questions_are_answered_in_one_sitting_moving_on_to_the_next() {
    let harness = Harness::new();
    let first = question("r-t1", "c1", "First?");
    let second = question("r-t1", "c2", "Second?");
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Fix",
                "blocked",
                json!({"decision": first, "questions": [first, second]}),
            )],
        )],
    );
    assert_eq!(
        node(&runtime, "card-t1-answer").unwrap()["name"],
        "Answer 2 questions…"
    );
    press(&mut runtime, "card-t1-answer");
    assert_eq!(
        node(&runtime, "question-count").unwrap()["name"],
        "Question 1 of 2"
    );
    press(&mut runtime, "option-0");
    press(&mut runtime, "submit-answer");
    assert_eq!(
        node(&runtime, "question-count").unwrap()["name"],
        "Question 2 of 2"
    );
    assert_eq!(node(&runtime, "question-text").unwrap()["name"], "Second?");
    press(&mut runtime, "option-0");
    press(&mut runtime, "submit-answer");
    assert!(
        runtime.state.board.dialog.is_none(),
        "every question answered closes the sitting"
    );
    assert!(node(&runtime, "question-text").is_none());
    undo_window_closes(&mut runtime);
    let answered: Vec<Value> = acts(&harness)
        .iter()
        .map(|a| a["action"]["decision"].clone())
        .collect();
    assert_eq!(answered, ["c1", "c2"]);
}

/// One Task whose implement and review Runs both ask `approve`, each through its own agent.
fn same_question_of_two_runs() -> (Value, Value, Value) {
    let mut implement = question("r-implement", "approve", "Ship the API change?");
    implement["step"] = json!("implement");
    implement["agent"] = json!("r-implement-build-r1");
    let mut review = question("r-review", "approve", "Ship the ledger change?");
    review["step"] = json!("review");
    review["agent"] = json!("r-review-reviewer-r2");
    let task = task(
        "t1",
        "Handle duplicate refunds",
        "blocked",
        json!({"decision": implement, "runs": ["r-implement", "r-review"],
            "questions": [implement, review]}),
    );
    (task, implement, review)
}

#[test]
fn two_runs_asking_the_same_question_say_where_each_comes_from_and_each_answer_goes_to_its_own_run()
{
    let harness = Harness::new();
    let (task, _, _) = same_question_of_two_runs();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), vec![task])]);
    press(&mut runtime, "card-t1-answer");
    assert_eq!(
        node(&runtime, "question-source").unwrap()["name"],
        "implement · r-implement on mk-pc · asked by r-implement-build-r1"
    );
    press(&mut runtime, "question-next");
    assert_eq!(
        node(&runtime, "question-source").unwrap()["name"],
        "review · r-review on mk-pc · asked by r-review-reviewer-r2"
    );
    press(&mut runtime, "option-1");
    press(&mut runtime, "submit-answer");
    assert_eq!(
        node(&runtime, "question-text").unwrap()["name"],
        "Ship the API change?",
        "the first question is still open"
    );
    press(&mut runtime, "option-0");
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    let sent: Vec<Value> = acts(&harness).iter().map(|a| a["action"].clone()).collect();
    assert_eq!(
        sent,
        vec![
            json!({"_tag": "Answer", "runId": "r-review", "decision": "approve", "value": "no"}),
            json!({"_tag": "Answer", "runId": "r-implement", "decision": "approve", "value": "yes"}),
        ]
    );
}

#[test]
fn an_answer_another_actor_gave_first_shows_what_was_settled_and_the_other_run_stays_answerable() {
    let harness = Harness::new();
    let (task, _, review) = same_question_of_two_runs();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), vec![task.clone()])]);
    press(&mut runtime, "card-t1-answer");
    press(&mut runtime, "option-0");
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    let settled = r#""approve" was already answered "no" by cli"#;
    harness.fake.refuse("act", settled);
    settle(&harness, &mut runtime);
    press(&mut runtime, "question-back");
    assert_eq!(node(&runtime, "answer-state").unwrap()["name"], settled);
    let mut answered = task;
    answered["decision"] = review.clone();
    answered["questions"] = json!([review]);
    runtime.state.apply(
        serde_json::from_value(json!({"machine": pc(), "message": {
            "_tag": "Upsert", "seq": 2, "task": answered}}))
        .unwrap(),
    );
    redraw(&mut runtime);
    assert_eq!(
        node(&runtime, "answer-state").unwrap()["name"],
        settled,
        "the stale answer still says what was settled"
    );
    press(&mut runtime, "question-next");
    assert_eq!(
        node(&runtime, "question-source").unwrap()["name"],
        "review · r-review on mk-pc · asked by r-review-reviewer-r2"
    );
    press(&mut runtime, "option-0");
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "Answer", "runId": "r-review", "decision": "approve", "value": "yes"})
    );
}

#[test]
fn a_proposal_is_confirmed_only_once_read_to_its_end_and_declined_at_any_time() {
    let harness = Harness::new();
    let proposal = json!({"kind": "proposal", "id": "p1", "hash": "h1",
        "text": "Merge the branch and delete it.",
        "actions": [{"text": "merge !12", "allowed": true}, {"text": "delete mk/fix", "allowed": false}]});
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Land", "blocked", json!({"decision": proposal}))],
        )],
    );
    app.review("inst-pc:t1");
    app.decide(true);
    assert!(acts(&harness).is_empty(), "nothing is confirmed unread");
    assert!(app.board.dialog.is_some());
    // The end not yet on screen: still unread.
    app.proposal_drawn(Some([100.0, 200.0]), Some(400.0));
    app.decide(true);
    assert!(acts(&harness).is_empty());
    app.proposal_drawn(Some([100.0, 360.0]), Some(400.0));
    app.decide(true);
    assert_eq!(
        acts(&harness)[0]["action"],
        json!({"_tag": "Confirm", "proposal": "p1", "hash": "h1"})
    );

    let other = Harness::new();
    let mut app = self::app(
        &other,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Land", "blocked", json!({"decision": proposal}))],
        )],
    );
    app.review("inst-pc:t1");
    app.decide(false);
    assert_eq!(
        acts(&other)[0]["action"],
        json!({"_tag": "Decline", "proposal": "p1", "hash": "h1"})
    );
}

#[test]
fn steer_sends_the_words_typed_and_nothing_while_there_are_none() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Steer…");
    assert!(has_state(
        &node(&runtime, "send-words").unwrap(),
        "disabled"
    ));
    if let Some(Dialog::Words { edit, .. }) = &mut runtime.state.board.dialog {
        *edit = TextEdit::new("  look at the tests first ");
    }
    redraw(&mut runtime);
    press(&mut runtime, "send-words");
    assert_eq!(
        acts(&harness)[0]["action"],
        json!({"_tag": "Steer", "runId": "r-t1", "text": "look at the tests first"})
    );
}

#[test]
fn a_failing_flock_says_why_and_when_it_tries_again_and_retry_now_subscribes_at_once() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![]);
    runtime.state.follow_flock();
    assert_eq!(harness.fake.asked_of("flock").len(), 1);
    harness
        .fake
        .push("flock", Err(CallError("the core is not running.".into())));
    settle(&harness, &mut runtime);
    let trouble = runtime.state.board.trouble.clone().expect("trouble");
    assert_eq!(trouble.said, "the core is not running");
    assert_eq!((trouble.attempt, trouble.at), (1, NOW + 1000.0));
    let said = node(&runtime, "retrying").expect("a retry notice");
    assert!(
        said["description"]
            .as_str()
            .is_some_and(|s| s.contains("the core is not running. Trying again in 1 s")),
        "{said}"
    );
    press(&mut runtime, "retry-now");
    assert_eq!(harness.fake.asked_of("flock").len(), 2);
    harness.fake.push(
        "flock",
        Ok(snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )),
    );
    settle(&harness, &mut runtime);
    assert!(runtime.state.board.trouble.is_none());
    assert!(node(&runtime, "retrying").is_none());
    assert_eq!(cards_in(&runtime, "working"), ["Busy"]);
}

#[test]
fn a_flock_the_core_cuts_off_is_followed_again_at_once_and_quietly() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![]);
    runtime.state.follow_flock();
    harness.fake.push(
        "flock",
        Ok(snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )),
    );
    settle(&harness, &mut runtime);
    // A host restarted under the core: the core ends `flock` without an error.
    harness.fake.end("flock");
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("flock").len(), 2);
    assert!(runtime.state.board.trouble.is_none());
    assert_eq!(cards_in(&runtime, "working"), ["Busy"]);
    harness.fake.push(
        "flock",
        Ok(snapshot(
            &pc(),
            vec![task("t2", "Again", "active", json!({}))],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(cards_in(&runtime, "working"), ["Again"]);
    // Cut off again before it said anything: it waits rather than asking in a loop.
    harness.fake.end("flock");
    harness.fake.end("flock");
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("flock").len(), 3);
}

#[test]
fn each_machines_settings_sync_and_own_reading_are_kept_by_profile_and_dropped_with_it() {
    let harness = Harness::new();
    let synced = |part: &str, failed: Value| {
        json!({"_tag": "Synced", "part": part, "machine": {"profile": "p-vm", "name": "vm-mk"},
            "failed": failed})
    };
    let read = |mut values: Value, at: f64| {
        if values.is_object() {
            values["harnesses"] = json!(["claude"]);
            values["remembered"] = json!([]);
        }
        json!({"_tag": "OwnRead", "machine": {"profile": "p-vm", "name": "vm-mk"},
            "reading": {"values": values, "at": at, "problem": null, "unsupported": false}})
    };
    let mut app = app(
        &harness,
        vec![
            snapshot(&vm(), vec![]),
            synced("settings", json!("ssh: refused")),
            synced("definitions", Value::Null),
            read(json!({"projectsRoot": "~/code"}), 1.0),
        ],
    );
    let flock = &app.board.flock;
    assert_eq!(
        flock.synced.get("p-vm"),
        Some(&Some("ssh: refused".to_string()))
    );
    assert_eq!(flock.definitions.get("p-vm"), Some(&None));
    assert_eq!(flock.own.get("p-vm").unwrap().at, 1.0);

    app.apply(serde_json::from_value(synced("settings", Value::Null)).unwrap());
    // A reading that failed keeps the values last read, as of when they were.
    let mut failed: Value = read(Value::Null, 2.0);
    failed["reading"]["problem"] = json!("timed out");
    app.apply(serde_json::from_value(failed).unwrap());
    let flock = &app.board.flock;
    assert_eq!(flock.synced.get("p-vm"), Some(&None));
    let own = flock.own.get("p-vm").unwrap();
    assert_eq!(
        (
            own.values.as_ref().and_then(|v| v.projects_root.clone()),
            own.at,
            own.problem.clone()
        ),
        (Some("~/code".into()), 1.0, Some("timed out".into()))
    );

    app.apply(
        serde_json::from_value(
            json!({"_tag": "Removed", "machine": {"profile": "p-vm", "name": "vm-mk"}}),
        )
        .unwrap(),
    );
    assert!(!app.board.flock.synced.has("p-vm"));
    assert!(!app.board.flock.own.has("p-vm"));
}

#[test]
fn saved_boards_are_drawn_at_once_and_the_machines_still_being_reached_are_named() {
    let harness = Harness::new();
    let saved = json!({"_tag": "Saved", "machine": vm(), "herds": [{"id": "h1"}],
        "tasks": [task("t1", "Busy", "active", json!({}))],
        "at": 14.0 * 3_600_000.0 + 5.0 * 60_000.0});
    let mut runtime = runtime_of(&harness, vec![saved]);
    assert!(node(&runtime, "connecting").is_none());
    assert_eq!(cards_in(&runtime, "working"), ["Busy"]);
    assert_eq!(
        node(&runtime, "reaching").expect("who is still being reached")["name"],
        "Reaching vm-mk; its cards are as of 14:05."
    );
    let live = snapshot(&vm(), vec![task("t1", "Busy", "active", json!({}))]);
    runtime.state.apply(serde_json::from_value(live).unwrap());
    redraw(&mut runtime);
    assert!(node(&runtime, "reaching").is_none());
    assert_eq!(cards_in(&runtime, "working"), ["Busy"]);
}

#[test]
fn a_stop_the_host_refuses_says_why_and_offers_no_try_again() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Stop run");
    harness.fake.refuse("act", "the Run has already ended");
    settle(&harness, &mut runtime);
    let notice = runtime.state.board.notices[0].clone();
    assert_eq!(notice.title, "the Run has already ended");
    let toast = node(&runtime, &format!("notice-{}", notice.id)).expect("the notice");
    assert!(
        !within(&toast).iter().any(|n| n["name"] == "Try again"),
        "{toast:#}"
    );
    runtime.state.try_again(notice.id);
    assert_eq!(acts(&harness).len(), 1);
}

#[test]
fn an_answer_the_host_refused_is_sent_again_under_a_new_request() {
    let harness = Harness::new();
    let asked = question("r-t1", "c1", "Keep the old path working?");
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Fix", "blocked", json!({"decision": asked}))],
        )],
    );
    press(&mut runtime, "card-t1-answer");
    press(&mut runtime, "option-1");
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    harness
        .fake
        .refuse("act", "the question was answered elsewhere");
    settle(&harness, &mut runtime);
    press(&mut runtime, "card-t1-answer");
    assert_eq!(
        node(&runtime, "answer-state").unwrap()["name"],
        "the question was answered elsewhere"
    );
    press(&mut runtime, "submit-answer");
    undo_window_closes(&mut runtime);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 2);
    assert_ne!(sent[1]["request"], sent[0]["request"]);
}

#[test]
fn check_output_shows_a_running_checks_last_lines_and_opens_its_record() {
    let harness = Harness::new();
    let check = json!({"name": "unit", "pass": "gate", "round": null, "revision": "abc",
        "base": null, "elapsedMs": 60_000, "usualMs": null, "others": 0,
        "sentence": "Running unit, 1 min.", "log": "/tmp/unit.log",
        "lastLines": ["ok 1 boards", "ok 2 cards"]});
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Busy",
                "active",
                json!({"check": check, "narratives": []}),
            )],
        )],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    assert_eq!(
        node(&runtime, "check-sentence").unwrap()["name"],
        "Running unit, 1 min."
    );
    let lines = node(&runtime, "check-lines").unwrap();
    assert_eq!(lines["name"], "Its last lines");
    assert!(
        within(&lines)
            .iter()
            .any(|n| n["name"] == "ok 1 boards\nok 2 cards"),
        "{lines:#}"
    );
    assert_eq!(
        node(&runtime, "check-log").unwrap()["name"],
        "Written to /tmp/unit.log on its Machine"
    );
    press(&mut runtime, "check-open-record");
    assert!(runtime.state.board.dialog.is_none());
    assert_eq!(runtime.state.board.opened.as_deref(), Some("inst-pc:t1"));
    assert!(harness.fake.asked_of("cardDetail").is_empty());
}

fn faced_check(name: &str, sentence: &str) -> Value {
    json!({"name": name, "pass": "gate", "round": null, "revision": "abc",
        "base": null, "elapsedMs": 60_000, "usualMs": null, "others": 0, "sentence": sentence})
}

fn check_lines(runtime: &Runtime<App>) -> Vec<String> {
    let lines = node(runtime, "check-lines").unwrap();
    within(&lines)
        .iter()
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

#[test]
fn a_late_check_detail_lands_only_in_the_dialog_that_asked_for_it() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![
                task(
                    "t1",
                    "Busy",
                    "active",
                    json!({"check": faced_check("unit", "Running unit, 1 min.")}),
                ),
                task(
                    "t2",
                    "Also busy",
                    "active",
                    json!({"check": faced_check("unit", "Running unit, 2 min.")}),
                ),
            ],
        )],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    runtime.update(|app, _| app.board.dialog = None);
    press(&mut runtime, "card-t2-menu");
    choose(&mut runtime, "Check output…");
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r1", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": null, "revision": "abc", "base": null, "log": "/tmp/t1.log", "lastLines": ["t1 wrote this"]}})),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        node(&runtime, "check-sentence").unwrap()["name"],
        "Running unit, 2 min."
    );
    assert!(node(&runtime, "check-log").is_none());
    assert!(
        !check_lines(&runtime)
            .iter()
            .any(|line| line.contains("t1 wrote this"))
    );
}

#[test]
fn an_open_check_dialog_reads_the_cards_detail_again_as_its_check_moves() {
    let harness = Harness::new();
    let board = |check: Value| {
        snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({"check": check}))],
        )
    };
    let mut app = app(
        &harness,
        vec![board(faced_check("unit", "Running unit, 1 min."))],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r1", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": null, "revision": "abc", "base": null, "log": "/tmp/unit.log", "lastLines": ["ok 1 boards"]}})),
    );
    settle(&harness, &mut runtime);

    let moved = board(faced_check("unit", "Running unit, 2 min."));
    runtime.update(move |app, _| app.apply(serde_json::from_value(moved).unwrap()));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("cardDetail").len(), 2);
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r2", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": null, "revision": "abc", "base": null, "log": "/tmp/unit.log", "lastLines": ["ok 1 boards", "ok 2 cards"]}})),
    );
    settle(&harness, &mut runtime);
    assert!(
        check_lines(&runtime)
            .iter()
            .any(|line| line == "ok 1 boards\nok 2 cards")
    );

    let lint = board(faced_check("lint", "Running lint."));
    runtime.update(move |app, _| app.apply(serde_json::from_value(lint).unwrap()));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("cardDetail").len(), 3);
    assert_eq!(
        node(&runtime, "check-sentence").unwrap()["name"],
        "Running lint."
    );
    assert!(
        check_lines(&runtime)
            .iter()
            .any(|line| line == "Reading its last lines…")
    );
    assert!(node(&runtime, "check-log").is_none());
}

#[test]
fn a_new_invocation_of_the_same_check_shows_no_earlier_tail_while_its_own_is_read() {
    let harness = Harness::new();
    let board = |check: Value| {
        snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({"check": check}))],
        )
    };
    let mut app = app(
        &harness,
        vec![board(faced_check("unit", "Running unit, 1 min."))],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r1", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": null, "revision": "abc", "base": null, "log": "/tmp/round-1.log", "lastLines": ["round 1 wrote this"]}})),
    );
    settle(&harness, &mut runtime);
    let mut again = faced_check("unit", "Running unit, just started.");
    again["revision"] = json!("def");
    again["round"] = json!(2);
    let moved = board(again);
    runtime.update(move |app, _| app.apply(serde_json::from_value(moved).unwrap()));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("cardDetail").len(), 2);
    assert!(
        check_lines(&runtime)
            .iter()
            .any(|line| line == "Reading its last lines…")
    );
    assert!(node(&runtime, "check-log").is_none());
}

#[test]
fn check_output_on_a_cards_face_reads_its_last_lines_from_the_cards_detail() {
    let harness = Harness::new();
    let check = json!({"name": "unit", "pass": "gate", "round": null, "revision": "abc",
        "base": null, "elapsedMs": 60_000, "usualMs": null, "others": 0,
        "sentence": "Running unit, 1 min."});
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({"check": check}))],
        )],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    assert_eq!(
        harness.fake.asked_of("cardDetail"),
        [json!({"installation": "inst-pc", "task": "t1"})]
    );
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r1", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": null, "revision": "abc", "base": null, "log": "/tmp/unit.log",
                "lastLines": ["ok 1 boards", "ok 2 cards"]}})),
    );
    settle(&harness, &mut runtime);
    let lines = node(&runtime, "check-lines").unwrap();
    assert!(
        within(&lines)
            .iter()
            .any(|n| n["name"] == "ok 1 boards\nok 2 cards"),
        "{lines:#}"
    );
    assert_eq!(
        node(&runtime, "check-log").unwrap()["name"],
        "Written to /tmp/unit.log on its Machine"
    );
}

#[test]
fn attach_files_makes_the_card_the_chats_chip_opens_the_chat_and_its_file_dialog() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    let picked = Arc::new(Mutex::new(0));
    let count = picked.clone();
    app.chat.pick = Some(Box::new(move || *count.lock().unwrap() += 1));
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Attach files…");
    assert_eq!(*picked.lock().unwrap(), 1);
    assert!(runtime.state.nav.chat.is_open());
    assert_eq!(runtime.state.selected_key().as_deref(), Some("inst-pc:t1"));
}

#[test]
fn the_finished_fold_says_whether_it_is_open_and_the_keyboard_opens_it() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-seen",
                "Read",
                "done",
                json!({"landed": true, "unseen": false}),
            )],
        )],
    );
    let fold = node(&runtime, "finished-seen").unwrap();
    assert_eq!(fold["name"], "1 finished");
    assert!(has_state(&fold, "collapsed"), "{fold:#}");
    let mut tabs = 0;
    while !node(&runtime, "finished-seen").is_some_and(|n| has_state(&n, "focused")) {
        tabs += 1;
        assert!(tabs < 40, "Tab never reaches the fold");
        runtime.key(KeyEvent {
            key: Key::Tab,
            mods: Mods::default(),
        });
        runtime.frame(1.0);
    }
    runtime.key(KeyEvent {
        key: Key::Text(" ".into()),
        mods: Mods::default(),
    });
    runtime.frame(1.0);
    assert!(has_state(
        &node(&runtime, "finished-seen").unwrap(),
        "expanded"
    ));
    assert_eq!(cards_in(&runtime, "finished"), ["Read"]);
}

/// The key of the element that has focus, if any.
fn focused(runtime: &Runtime<App>) -> Option<String> {
    let tree = runtime.accessibility_json();
    within(&tree)
        .into_iter()
        .find(|n| has_state(n, "focused"))
        .and_then(|n| n["key"].as_str().map(String::from))
}

/// Whether focus is on the node keyed `key` or inside it.
fn focus_within(runtime: &Runtime<App>, key: &str) -> bool {
    node(runtime, key).is_some_and(|n| within(&n).into_iter().any(|n| has_state(n, "focused")))
}

/// The drawn bounds of the first node with `role`: x, y, w, h.
fn bounds_of_role(runtime: &Runtime<App>, role: &str) -> Option<[f32; 4]> {
    let tree = runtime.accessibility_json();
    within(&tree)
        .into_iter()
        .find(|n| n["role"] == role)
        .map(|n| {
            let b = n["bounds"].as_array().unwrap();
            [0, 1, 2, 3].map(|i| b[i].as_f64().unwrap() as f32)
        })
}

#[test]
fn p2_a_card_menu_opens_at_its_trigger_on_a_card_scrolled_down_a_long_section() {
    let harness = Harness::new();
    let tasks: Vec<Value> = (0..30)
        .map(|n| task(&format!("t{n}"), &format!("Busy {n}"), "active", json!({})))
        .collect();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), tasks)]);
    let before = runtime.find("card-t28-menu").map(|(_, y)| y);
    let (x, y) = runtime.find("card-t0").unwrap();
    runtime.wheel(x, y, -8000.0);
    runtime.frame(1.0);
    let (tx, ty) = runtime.find("card-t28-menu").expect("the trigger is drawn");
    assert_ne!(before, Some(ty), "the board scrolled");
    assert!(ty > 0.0 && ty < 900.0, "the trigger is on screen: {ty}");
    press(&mut runtime, "card-t28-menu");
    let [mx, my, mw, mh] = bounds_of_role(&runtime, "menu").expect("the menu is open");
    let near_x = tx >= mx - 40.0 && tx <= mx + mw + 40.0;
    let near_y = (my - ty).abs() < 40.0 || (my + mh - ty).abs() < 40.0;
    assert!(
        near_x && near_y,
        "the menu at {:?} opens at its trigger at {:?}",
        [mx, my, mw, mh],
        (tx, ty)
    );
}

#[test]
fn p2_a_steer_dialogs_field_has_focus_when_it_opens() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Steer…");
    runtime.frame(1.0);
    assert!(focus_within(&runtime, "words"), "{:?}", focused(&runtime));
}

#[test]
fn p2_an_offers_first_field_has_focus_once_the_offer_is_picked() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Shipped", "done", json!({}))],
        )],
    );
    runtime.state.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::Offers,
    );
    harness.fake.answer(
        "offers",
        Ok(json!([
            {"id": "redo", "title": "Do it again", "workflow": "implement",
                "arguments": {"type": "object", "required": ["goal"], "properties": {
                    "goal": {"type": "string"}}},
                "kind": "follow-up", "primary": false, "unavailable": null},
        ])),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "offer-redo");
    runtime.frame(1.0);
    assert!(
        focus_within(&runtime, "field-goal"),
        "{:?}",
        focused(&runtime)
    );
}

#[test]
fn p2_focus_goes_back_to_the_card_after_a_steer_is_sent() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Steer…");
    if let Some(Dialog::Words { edit, .. }) = &mut runtime.state.board.dialog {
        *edit = TextEdit::new("look at the tests");
    }
    redraw(&mut runtime);
    press(&mut runtime, "send-words");
    runtime.frame(1.0);
    assert!(runtime.state.board.dialog.is_none());
    assert_eq!(focused(&runtime).as_deref(), Some("card-t1"));
}

#[test]
fn p2_a_proposal_decided_elsewhere_closes_its_dialog() {
    let harness = Harness::new();
    let proposal = json!({"kind": "proposal", "id": "p1", "hash": "h1",
        "text": "Merge the branch.", "actions": [{"text": "merge !12", "allowed": true}]});
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Land", "blocked", json!({"decision": proposal}))],
        )],
    );
    app.review("inst-pc:t1");
    app.proposal_drawn(Some([0.0, 400.0]), Some(100.0));
    // Changed while open: what is shown is the new one, read again from the start.
    let changed = json!({"kind": "proposal", "id": "p1", "hash": "h2",
        "text": "Merge the branch and tag it.", "actions": []});
    app.apply(
        serde_json::from_value(snapshot(
            &pc(),
            vec![task("t1", "Land", "blocked", json!({"decision": changed}))],
        ))
        .unwrap(),
    );
    match &app.board.dialog {
        Some(Dialog::Proposal { proposal, seen, .. }) => {
            assert_eq!(proposal.hash, "h2");
            assert!(!seen, "a changed proposal is read again");
        }
        _ => panic!("the proposal dialog stays open on its card's new proposal"),
    }
    app.apply(
        serde_json::from_value(snapshot(
            &pc(),
            vec![task("t1", "Land", "active", json!({}))],
        ))
        .unwrap(),
    );
    assert!(
        app.board.dialog.is_none(),
        "the proposal is no longer asked"
    );
}

#[test]
fn p2_a_steer_dialog_closes_when_its_card_leaves_the_board() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    app.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::Steer,
    );
    assert!(app.board.dialog.is_some());
    app.apply(serde_json::from_value(snapshot(&pc(), vec![])).unwrap());
    assert!(app.board.dialog.is_none());
}

#[test]
fn a_toast_goes_after_five_seconds_unless_the_pointer_is_on_it() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Stop run");
    harness.fake.refuse("act", "the Run has already ended");
    settle(&harness, &mut runtime);
    let key = format!("notice-{}", runtime.state.board.notices[0].id);

    assert!(!runtime.state.expire_toasts(1_000.0));
    assert!(!runtime.state.expire_toasts(5_999.0));
    let (x, y) = runtime.find(&key).expect("the toast");
    runtime.pointer_move(x, y);
    runtime.frame(0.1);
    assert!(
        !runtime.state.expire_toasts(60_000.0),
        "held while pointed at"
    );
    runtime.pointer_move(5.0, 5.0);
    runtime.frame(0.1);
    assert!(
        !runtime.state.expire_toasts(60_000.0),
        "a full time again once left"
    );
    assert!(runtime.state.expire_toasts(65_000.0));
    redraw(&mut runtime);
    assert!(node(&runtime, &key).is_none());

    runtime.state.pages.machines.told.say("Synced", true);
    assert!(!runtime.state.expire_toasts(70_000.0));
    assert!(runtime.state.expire_toasts(75_000.0));
    assert!(runtime.state.pages.machines.told.said.is_empty());
}

#[test]
fn go_to_pane_opens_a_cards_record_on_its_terminal() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "One", "active", json!({}))],
        )],
    );
    let panes = record_panes(&mut app);
    app.do_action(
        "inst-pc:t1",
        &collie_desktop_board::board::cards::CardAction::GoToTab,
    );
    assert_eq!(app.record_tab(), "terminal");
    assert_eq!(
        *panes.lock().unwrap(),
        [("inst-pc".into(), "r-t1".into(), "mk-pc".into())]
    );
}

#[test]
fn a_cards_title_opens_its_record_with_one_press() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "One", "active", json!({}))],
        )],
    );
    let title = node(&runtime, "card-t1-name").expect("the title is a control");
    assert_eq!(title["role"], "button");
    press(&mut runtime, "card-t1-name");
    assert_eq!(
        runtime.state.open_run,
        Some(("inst-pc".into(), "r-t1".into()))
    );
    assert_eq!(runtime.state.selected_key().as_deref(), Some("inst-pc:t1"));
}

#[test]
fn cards_take_the_columns_the_boards_width_fits_at_once_never_springing_into_them() {
    let harness = Harness::new();
    let mut beside_the_chat = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task("t1", "Busy", "active", json!({}))],
        )],
    );
    beside_the_chat.nav.chat.set_open(true);
    beside_the_chat.nav.rail = Some(false);
    let mut runtime = runtime(beside_the_chat);
    let (board, _) = runtime.presented("board-body").expect("the board");
    runtime.frame(0.016);
    let (card, _) = runtime.presented("card-t1").expect("the card");
    assert_eq!(
        card[2], board[2],
        "one column, filled in the frame after measuring"
    );

    runtime.state.nav.chat.set_open(false);
    runtime.invalidate();
    runtime.frame(0.016);
    runtime.frame(0.016);
    let (board, _) = runtime.presented("board-body").expect("the board");
    let (card, _) = runtime.presented("card-t1").expect("the card");
    assert!(
        (card[2] - (board[2] - 2.0 * 12.0) / 3.0).abs() < 1.0,
        "three columns once the chat closes, without springing: {card:?} in {board:?}"
    );
}

#[test]
fn ready_to_ship_preserves_the_release_title_and_owning_run() {
    let harness = Harness::new();
    let offer = json!({"id": "release", "title": "Release after review", "run": "r-owner"});
    let mut runtime = runtime(app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![
                task("t-ask", "Ask me", "blocked", json!({})),
                task(
                    "t-ship",
                    "Green and approved",
                    "done",
                    json!({"shipping": "merge", "offer": offer}),
                ),
                task("t-wait", "Look at me", "stopped", json!({})),
                task("t-work", "Busy", "active", json!({})),
            ],
        )],
    ));
    let header = node(&runtime, "header").expect("a header");
    assert_eq!(
        header["name"],
        "One task is waiting on you. 1 ready to ship, 1 waiting on you. 1 working."
    );
    let order: Vec<String> = within(&runtime.accessibility_json())
        .into_iter()
        .filter(|n| n["role"] == "group")
        .filter_map(|n| n["name"].as_str().map(String::from))
        .filter(|name| name.ends_with(", 1"))
        .collect();
    assert_eq!(
        order,
        [
            "Needs you, 1",
            "Ready to ship, 1",
            "Waiting on you, 1",
            "Working, 1"
        ]
    );
    assert_eq!(cards_in(&runtime, "ready-to-ship"), ["Green and approved"]);
    let primary = node(&runtime, "card-t-ship-primary").expect("its Release offer");
    assert_eq!(primary["name"], "Release after review");
    press(&mut runtime, "card-t-ship-primary");
    assert_eq!(
        harness.fake.asked_of("offers"),
        [json!({"installation": "inst-pc", "runId": "r-owner"})]
    );
}

#[test]
fn a_parked_card_keeps_its_cause_and_count_with_access_to_full_legacy_recovery() {
    let harness = Harness::new();
    let runtime = runtime(app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Waiting for CI",
                "blocked",
                json!({"park": {"cause": "ci-job-absent", "kind": "rechecks"},
                    "recovery": ["first", "second", "third"]}),
            )],
        )],
    ));
    let park = node(&runtime, "card-t1-park").expect("its park");
    assert_eq!(park["name"], "Parked: ci-job-absent · Collie rechecks");
    assert!(node(&runtime, "card-t1-recovery").is_none());
    let tree = runtime.accessibility_json().to_string();
    assert!(tree.contains("3 recent recovery outcomes"));
    assert!(!tree.contains("second"));
    assert!(!tree.contains("third"));
    let legacy = node(&runtime, "legacy-recovery").expect("full detail stays reachable");
    assert_eq!(legacy["role"], "button");
    assert_eq!(
        legacy["name"],
        "Read complete legacy recovery detail; report preparing or unavailable"
    );
}

#[test]
fn a_parked_card_shows_the_parked_glyph_and_leads_with_the_step_left() {
    let harness = Harness::new();
    let runtime = runtime(app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![
                task(
                    "t1",
                    "Waiting for CI",
                    "blocked",
                    json!({"park": {"cause": "ci-job-absent", "kind": "rechecks"}}),
                ),
                task(
                    "t2",
                    "Lost its login",
                    "blocked",
                    json!({"park": {"cause": "login-missing", "kind": "needs-you"},
                        "offer": {"id": "retry", "title": "Retry the login", "run": "r-t2"}}),
                ),
                task(
                    "t3",
                    "Asked its agent",
                    "blocked",
                    json!({"park": {"cause": "unknown", "kind": "asks-agent"}}),
                ),
            ],
        )],
    ));
    let glyph = node(&runtime, "card-t1-state").expect("its state glyph");
    assert_eq!(glyph["name"], "Parked");
    let step = |id: &str| node(&runtime, &format!("card-{id}-primary")).map(|n| n["name"].clone());
    assert_eq!(step("t1"), Some(json!("Resume")));
    assert_eq!(step("t2"), Some(json!("Retry the login")));
    assert_eq!(step("t3"), Some(json!("Steer…")));
}

const PR400: &str = "https://github.com/cego/collie/pull/400";

/// The Working card the human's screenshot shows, holding PR collie#400.
fn pr400(id: &str, more: Value) -> Value {
    let mut card = task(
        id,
        "Fix Desktop retaining a broken VM chat channel",
        "active",
        json!({
            "project": "/home/mk/collie", "branch": "desktop-replaces-a-dead-chat-channel",
            "sentence": "Running startup-final-tests, 16 s.", "age": "22h",
            "agents": [{"name": "build", "status": "working", "now": null, "run": format!("r-{id}")}],
            "mr": PR400, "mrState": "open",
            "flow": {"glyphs": [{"title": "build", "state": "running"}], "release": 0.0,
                "current": null},
        }),
    );
    for (key, value) in more.as_object().into_iter().flatten() {
        card[key] = value.clone();
    }
    card
}

fn overlap(a: [f32; 4], b: [f32; 4]) -> bool {
    a[0] + 0.5 < b[0] + b[2]
        && b[0] + 0.5 < a[0] + a[2]
        && a[1] + 0.5 < b[1] + b[3]
        && b[1] + 0.5 < a[1] + a[3]
}

fn inside(a: [f32; 4], b: [f32; 4]) -> bool {
    a[0] >= b[0] - 0.5
        && a[1] >= b[1] - 0.5
        && a[0] + a[2] <= b[0] + b[2] + 0.5
        && a[1] + a[3] <= b[1] + b[3] + 0.5
}

/// Draws until the board's columns and springs have come to rest.
fn settle_layout(runtime: &mut Runtime<App>) {
    runtime.invalidate();
    for _ in 0..6 {
        runtime.frame(1.0);
    }
}

/// Lays the board out at `size` and `scale`, then checks the merge requests drawn on `card`:
/// their text and each control sit apart, inside the card and clear of its other rows.
/// Returns the card's width.
fn mr_rows_fit(runtime: &mut Runtime<App>, card: &str, size: (f32, f32), scale: f32) -> f32 {
    runtime.set_viewport(size, scale);
    settle_layout(runtime);
    let elements = runtime.elements();
    let at = format!("{size:?} at {scale}x");
    let card_el = elements
        .iter()
        .find(|e| e.key.as_deref() == Some(card))
        .unwrap_or_else(|| panic!("no {card} at {at}"));
    let within_card = |e: &&rune::ElementInfo| e.path.starts_with(&format!("{}/", card_el.path));
    let mrs = elements
        .iter()
        .filter(within_card)
        .find(|e| e.key.as_deref() == Some("mrs"))
        .unwrap_or_else(|| panic!("{card} draws no merge requests at {at}"));
    let buttons: Vec<_> = elements
        .iter()
        .filter(|e| e.path.starts_with(&format!("{}/", mrs.path)) && e.role == "button")
        .collect();
    let in_button = |e: &rune::ElementInfo| {
        buttons
            .iter()
            .any(|b| e.path.starts_with(&format!("{}/", b.path)))
    };
    let parts: Vec<(String, [f32; 4])> = elements
        .iter()
        .filter(|e| e.path.starts_with(&format!("{}/", mrs.path)))
        .filter(|e| e.role == "button" || (e.text.is_some() && !in_button(e)))
        .map(|e| {
            (
                e.label.clone().or(e.text.clone()).unwrap_or_default(),
                e.rect,
            )
        })
        .collect();
    assert!(parts.len() >= 2, "{card} at {at}: {parts:?}");
    for button in &buttons {
        assert!(button.focusable, "{:?} takes no focus ({at})", button.label);
    }
    for (name, rect) in &parts {
        assert!(rect[2] >= 1.0, "{name} is drawn {rect:?} at {at}");
        assert!(
            inside(*rect, card_el.rect),
            "{name} at {rect:?} leaves the card at {:?} ({at})",
            card_el.rect
        );
    }
    for (i, (a, ra)) in parts.iter().enumerate() {
        for (b, rb) in &parts[i + 1..] {
            assert!(
                !overlap(*ra, *rb),
                "{a} at {ra:?} overlaps {b} at {rb:?} ({at})"
            );
        }
    }
    for other in ["sentence", "footer"]
        .into_iter()
        .map(String::from)
        .chain([format!("{card}-flow")])
    {
        if let Some(e) = elements
            .iter()
            .filter(within_card)
            .find(|e| e.key.as_deref() == Some(other.as_str()))
        {
            assert!(
                !overlap(mrs.rect, e.rect),
                "the merge requests at {:?} overlap {other} at {:?} ({at})",
                mrs.rect,
                e.rect
            );
        }
    }
    card_el.rect[2]
}

/// Presses the button of `card`'s merge requests whose accessible name is `name`.
fn press_mr_button(runtime: &mut Runtime<App>, name: &str) {
    let path = runtime
        .elements()
        .into_iter()
        .find(|e| {
            e.role == "button" && e.label.as_deref() == Some(name) && e.path.contains("/mrs/")
        })
        .map(|e| e.path)
        .unwrap_or_else(|| panic!("no {name} button"));
    press(runtime, &path);
}

const SIZES: [(f32, f32); 6] = [
    (1280.0, 900.0),
    (1000.0, 900.0),
    (1600.0, 900.0),
    (700.0, 900.0),
    (420.0, 900.0),
    (1280.0, 900.0),
];

#[test]
fn card_mr_reference_open_and_machine_links_fit_a_narrow_card_at_every_width_and_scale() {
    let harness = Harness::new();
    let laptop = machine("inst-laptop", "p-laptop", "mk-laptop");
    let mut app = app(
        &harness,
        vec![
            snapshot(&laptop, vec![pr400("pr400", json!({}))]),
            snapshot(&vm(), vec![pr400("pr400vm", json!({"age": "21h"}))]),
        ],
    );
    app.nav.chat.set_open(false);
    let mut runtime = runtime(app);
    let mut narrowest = f32::MAX;
    for scale in [1.0, 1.5, 2.0] {
        for size in SIZES {
            narrowest = narrowest.min(mr_rows_fit(&mut runtime, "card-pr400", size, scale));
        }
    }
    assert!(
        narrowest < 320.0,
        "no card was as narrow as the screenshot's: {narrowest}"
    );

    runtime.set_viewport((1000.0, 900.0), 1.0);
    settle_layout(&mut runtime);
    press_mr_button(&mut runtime, "Open pull request");
    assert!(
        harness
            .fake
            .asked_of("openLink")
            .iter()
            .any(|asked| asked["url"] == PR400),
        "{:?}",
        harness.fake.asked_of("openLink")
    );
    press_mr_button(&mut runtime, "on vm-mk");
    assert_eq!(
        runtime.state.open_run,
        Some(("inst-vm".into(), "r-pr400vm".into()))
    );
}

#[test]
fn card_mr_rows_keep_long_machine_and_project_names_inside_the_card() {
    let harness = Harness::new();
    let long = "https://github.com/cego/collie-desktop-native-board-renderer/pull/400";
    let here = machine(
        "inst-laptop",
        "p-laptop",
        "mk-laptop-workstation-copenhagen-office",
    );
    let there = machine("inst-vm", "p-vm", "vm-mk-build-runner-eu-north-1-large");
    let mut app = app(
        &harness,
        vec![
            snapshot(&here, vec![pr400("pr400", json!({"mr": long}))]),
            snapshot(&there, vec![pr400("pr400vm", json!({"mr": long}))]),
        ],
    );
    app.nav.chat.set_open(false);
    let mut runtime = runtime(app);
    for scale in [1.0, 2.0] {
        for size in SIZES {
            mr_rows_fit(&mut runtime, "card-pr400", size, scale);
        }
    }
    let names: Vec<String> = runtime
        .elements()
        .into_iter()
        .filter(|e| e.role == "button" && e.path.contains("/mrs/"))
        .filter_map(|e| e.label)
        .collect();
    assert!(
        names.contains(&"on vm-mk-build-runner-eu-north-1-large".to_string()),
        "a cut name is still read whole: {names:?}"
    );
}

#[test]
fn card_mr_rows_of_one_machines_several_merge_requests_fit_a_narrow_card() {
    let harness = Harness::new();
    let mr = |iid: &str, repo: &str| {
        json!({"id": format!("github.com/cego/{repo}#{iid}"),
            "mr": format!("https://github.com/cego/{repo}/pull/{iid}"),
            "label": format!("cego/{repo}#{iid}"), "short": format!("{repo}#{iid}"),
            "url": format!("https://github.com/cego/{repo}/pull/{iid}"), "run": "r-pr400",
            "state": "open", "checks": null, "head": "0123456789abcdef", "ready": true,
            "disposition": null, "waitsOn": []})
    };
    let laptop = machine("inst-laptop", "p-laptop", "mk-laptop");
    let mut app = app(
        &harness,
        vec![snapshot(
            &laptop,
            vec![pr400(
                "pr400",
                json!({"mrs": [mr("400", "collie"), mr("401", "collie-desktop-native-board")]}),
            )],
        )],
    );
    app.nav.chat.set_open(false);
    let mut runtime = runtime(app);
    for scale in [1.0, 2.0] {
        for size in SIZES {
            mr_rows_fit(&mut runtime, "card-pr400", size, scale);
        }
    }
}

fn project(id: &str, name: &str, starred: bool, archived: bool) -> Value {
    json!({"installation": "inst-pc", "id": id, "name": name, "starred": starred,
        "archived": archived, "tasks": 0.0, "needs": 0.0})
}
/// A Machine's board with Projects, as a host that owns some sends it.
fn snapshot_with(machine: &Value, tasks: Vec<Value>, projects: Vec<Value>) -> Value {
    json!({"machine": machine, "message": {
        "_tag": "Snapshot", "installation": machine["installation"], "build": "0.118.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "projects": projects,
        "tasks": tasks, "seq": 1,
    }})
}
fn in_payments(mut card: Value, following: bool) -> Value {
    card["projectId"] = json!({"installation": "inst-pc", "id": "project-payments"});
    if following {
        card["following"] = json!(true);
    }
    card
}
#[test]
fn the_sidebar_lists_projects_starred_first_with_what_needs_you_and_settings_still_last() {
    let harness = Harness::new();
    let items = vec![snapshot_with(
        &pc(),
        vec![
            in_payments(task("t-1", "Refunds", "blocked", json!({})), false),
            in_payments(task("t-2", "Payouts", "active", json!({})), true),
        ],
        vec![
            project("project-payments", "Payments", false, false),
            project("project-cego", "CEGO Platform", true, false),
            project("project-product", "Product", false, true),
        ],
    )];
    let runtime = runtime_of(&harness, items);
    let row = |id: &str| node(&runtime, &format!("project-inst-pc-{id}"));
    assert_eq!(
        row("project-cego").and_then(|n| n["name"].as_str().map(String::from)),
        Some("CEGO Platform".to_string())
    );
    assert_eq!(
        row("project-payments").and_then(|n| n["badge"].as_str().map(String::from)),
        None
    );
    assert_eq!(
        row("project-payments").and_then(|n| n["description"].as_str().map(String::from)),
        Some("1".to_string())
    );
    assert!(
        row("project-product").is_some(),
        "an archived Project is still offered"
    );
    assert!(
        node(&runtime, "nav-settings").is_some(),
        "Settings stays reachable"
    );
}

#[test]
fn selecting_a_project_scopes_the_board_and_its_following_comes_back_with_it() {
    let harness = Harness::new();
    let items = vec![snapshot_with(
        &pc(),
        vec![
            in_payments(task("t-1", "Refunds", "active", json!({})), true),
            in_payments(task("t-2", "Payouts", "active", json!({})), false),
            task(
                "t-3",
                "Elsewhere",
                "active",
                json!({"projectId": {"installation": "inst-pc", "id": "project-cego"}}),
            ),
        ],
        vec![
            project("project-payments", "Payments", false, false),
            project("project-cego", "CEGO Platform", false, false),
        ],
    )];
    let mut runtime = runtime_of(&harness, items);
    assert_eq!(cards_in(&runtime, "working").len(), 3);
    press(&mut runtime, "project-inst-pc-project-payments");
    let mut names = cards_in(&runtime, "working");
    names.sort();
    assert_eq!(names, ["Payouts", "Refunds"]);
    press(&mut runtime, "following");
    assert_eq!(cards_in(&runtime, "working"), ["Refunds"]);
    press(&mut runtime, "open-chat");
    assert!(runtime.state.nav.chat.is_open());
    press(&mut runtime, "nav-board");
    assert_eq!(cards_in(&runtime, "working").len(), 3);
    assert!(
        !runtime.state.nav.chat.is_open(),
        "the Flock keeps its own chat layout"
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    assert_eq!(cards_in(&runtime, "working"), ["Refunds"]);
    assert!(
        runtime.state.nav.chat.is_open(),
        "the Project's chat layout comes back"
    );
}
#[test]
fn a_related_task_link_shows_the_task_where_following_would_hide_it() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![in_payments(
                task("t-1", "Refunds", "active", json!({})),
                false,
            )],
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "following");
    assert!(
        cards_in(&runtime, "working").is_empty(),
        "nothing is followed yet"
    );
    press(&mut runtime, "nav-machines");
    press(&mut runtime, "related-inst-pc:t-1");
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert_eq!(
        cards_in(&runtime, "working"),
        ["Refunds"],
        "the Task the link named is on the board it opens"
    );
}

#[test]
fn a_project_is_starred_and_archived_from_its_own_page() {
    let harness = Harness::new();
    let items = vec![snapshot_with(
        &pc(),
        Vec::new(),
        vec![project("project-payments", "Payments", false, false)],
    )];
    let mut runtime = runtime_of(&harness, items);
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "star-project");
    press(&mut runtime, "project-actions");
    choose(&mut runtime, "Archive");
    let asked: Vec<(String, String)> = acts(&harness)
        .into_iter()
        .filter_map(|asked| {
            Some((
                asked["action"]["_tag"].as_str()?.to_string(),
                asked["action"]["project"].as_str()?.to_string(),
            ))
        })
        .collect();
    assert_eq!(
        asked,
        [
            ("ProjectStar".to_string(), "project-payments".to_string()),
            ("ProjectArchive".to_string(), "project-payments".to_string()),
        ]
    );
}

#[test]
fn a_linked_project_and_a_task_with_a_confirmed_issue_open_linear_from_the_flock_and_the_project() {
    let harness = Harness::new();
    let mut payments = project("project-payments", "Payments", false, false);
    payments["linear"] = json!({"name": "Payments v2",
        "url": "https://linear.app/cego/project/payments-v2-1a2b"});
    let issue = "https://linear.app/cego/issue/PAY-1/refunds";
    let items = vec![snapshot_with(
        &pc(),
        vec![
            in_payments(
                task(
                    "t-1",
                    "Refunds",
                    "active",
                    json!({"linear": {"identifier": "PAY-1", "url": issue}}),
                ),
                false,
            ),
            in_payments(task("t-2", "Payouts", "active", json!({})), false),
        ],
        vec![payments],
    )];
    let mut runtime = runtime_of(&harness, items);
    assert!(
        runtime.find("project-actions").is_none(),
        "the Flock has no one link"
    );
    assert!(
        runtime.find("card-t-2-linear").is_none(),
        "no issue, no link"
    );
    press(&mut runtime, "card-t-1-linear");
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "card-t-1-linear");
    press(&mut runtime, "project-actions");
    choose(&mut runtime, "Payments v2 in Linear");
    let opened: Vec<Value> = harness
        .fake
        .asked_of("openLink")
        .into_iter()
        .map(|asked| asked["url"].clone())
        .collect();
    assert_eq!(
        opened,
        [
            json!(issue),
            json!(issue),
            json!("https://linear.app/cego/project/payments-v2-1a2b"),
        ]
    );
}

fn select_for_filing(runtime: &mut Runtime<App>, card: &str) {
    press(runtime, &format!("{card}-menu"));
    choose(runtime, "Select for filing");
}
/// Presses the `role` element of the accessibility tree that says `name`, where it rests.
fn press_named(runtime: &mut Runtime<App>, role: &str, name: &str) {
    let tree = runtime.accessibility_json();
    let node = within(&tree)
        .into_iter()
        .find(|n| n["role"] == role && n["name"] == name)
        .cloned()
        .unwrap_or_else(|| panic!("no {name}: {tree:#}"));
    if let Some(key) = node["key"].as_str().map(String::from) {
        press(runtime, &key);
        return;
    }
    let at = node["bounds"].as_array().expect("bounds");
    let (x, y, w, h) = (
        at[0].as_f64().unwrap() as f32,
        at[1].as_f64().unwrap() as f32,
        at[2].as_f64().unwrap() as f32,
        at[3].as_f64().unwrap() as f32,
    );
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    runtime.pointer_down(x, y);
    runtime.frame(0.05);
    runtime.pointer_up(x, y);
    runtime.frame(1.0);
}
fn saved(machine: &Value, tasks: Vec<Value>) -> Value {
    json!({"_tag": "Saved", "machine": machine, "herds": [{"id": "h1"}], "tasks": tasks,
        "at": 14.0 * 3_600_000.0 + 5.0 * 60_000.0})
}

#[test]
fn a_selection_of_unassigned_tasks_is_filed_into_a_project_once() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("2 filed")));
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![
                task("t-1", "Refunds", "active", json!({"membershipSeq": 3.0})),
                task("t-2", "Payouts", "active", json!({})),
            ],
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    select_for_filing(&mut runtime, "card-t-1");
    select_for_filing(&mut runtime, "card-t-2");
    press(&mut runtime, "file-into");
    press(&mut runtime, "file-into-inst-pc-project-payments");
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1, "one Machine, one action");
    assert_eq!(sent[0]["installation"], "inst-pc");
    assert_eq!(sent[0]["action"]["_tag"], "TaskFile");
    assert_eq!(
        sent[0]["action"]["filings"],
        json!([
            // WARNING: the membership the card showed is sent, so a move made since loses rather than undoing it.
            {"task": "t-1", "project": {"installation": "inst-pc", "id": "project-payments"},
             "expected": 3.0},
            {"task": "t-2", "project": {"installation": "inst-pc", "id": "project-payments"}},
        ])
    );
    assert!(
        node(&runtime, "filing").is_none(),
        "filing empties the selection"
    );
}

#[test]
fn a_selection_across_machines_is_filed_by_owner_and_the_one_away_is_tried_again() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    harness.fake.will_answer(
        "act",
        Err(CallError(
            "Not sent to vm-mk: its board is a saved one, as of 14:05".into(),
        )),
    );
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot_with(
                &pc(),
                vec![task("t-1", "Refunds", "active", json!({}))],
                vec![project("project-payments", "Payments", false, false)],
            ),
            saved(&vm(), vec![task("t-vm", "Payouts", "active", json!({}))]),
        ],
    );
    select_for_filing(&mut runtime, "card-t-1");
    select_for_filing(&mut runtime, "card-t-vm");
    press(&mut runtime, "file-into");
    press(&mut runtime, "file-into-inst-pc-project-payments");
    settle(&harness, &mut runtime);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 2, "one action per owner");
    assert_eq!(sent[0]["installation"], "inst-pc");
    assert_eq!(
        sent[0]["action"]["filings"],
        json!([{"task": "t-1", "project": {"installation": "inst-pc", "id": "project-payments"}}])
    );
    assert_eq!(sent[1]["installation"], "inst-vm");
    assert_eq!(
        sent[1]["action"]["filings"][0]["project"],
        json!({"installation": "inst-pc", "id": "project-payments"}),
        "one destination: the Task's owner files into the Machine that owns the Project"
    );
    assert_eq!(sent[1]["unsent"], "its board is a saved one, as of 14:05");
    // The Machine comes back, and only its entries are sent again.
    runtime.state.apply(
        serde_json::from_value(snapshot_with(
            &vm(),
            vec![task("t-vm", "Payouts", "active", json!({}))],
            vec![project("project-payments", "Payments", false, false)],
        ))
        .unwrap(),
    );
    redraw(&mut runtime);
    press_named(&mut runtime, "button", "Try again");
    settle(&harness, &mut runtime);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[2]["installation"], "inst-vm");
    assert_eq!(sent[2]["request"], sent[1]["request"], "the same request");
    assert!(
        sent[2].get("unsent").is_none(),
        "a Machine that is back is sent to: {}",
        sent[2]
    );
    assert_eq!(
        sent[2]["action"]["filings"][0]["project"],
        json!({"installation": "inst-pc", "id": "project-payments"}),
        "the retry names the same destination"
    );
}

#[test]
fn a_queued_task_opens_its_instruction_and_takes_a_workflow_and_checkout_for_its_first_run() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![
            ("implement", "Implement", vec![]),
            ("plan", "Plan", vec![]),
        ])),
    );
    harness.fake.will_answer("act", Ok(json!("started r-1")));
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-queued",
                "Make the refunds page say a duplicate arrives twice",
                "quiet",
                json!({
                    "queued": true, "run": "", "runs": [],
                    "sentence": "Make the refunds page say a duplicate arrives twice",
                }),
            )],
        )],
    );
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    let instruction = node(&runtime, "queued-instruction").expect("the instruction it was given");
    assert_eq!(
        instruction["name"],
        "Make the refunds page say a duplicate arrives twice"
    );
    press(&mut runtime, "queued-workflow-implement");
    redraw(&mut runtime);
    press(&mut runtime, "queued-start");
    settle(&harness, &mut runtime);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["action"]["_tag"], "Start");
    assert_eq!(sent[0]["action"]["workflow"], "implement");
    assert_eq!(sent[0]["action"]["task"], "t-queued");
    assert_eq!(
        sent[0]["action"]["input"]["workspace"], "projects-root",
        "the checkout the dialog offers is the Projects root"
    );
    assert!(
        node(&runtime, "queued-start").is_none(),
        "the dialog is done"
    );
}

/// Opens a queued Task's start dialog from its Overview, off any record open before.
fn start_queued(runtime: &mut Runtime<App>, card: &str) {
    runtime.state.back();
    redraw(runtime);
    press(runtime, &format!("{card}-name"));
    press(runtime, "overview-start-run");
}

fn startables(workflows: Vec<(&str, &str, Vec<&str>)>) -> Value {
    json!(
        workflows
            .into_iter()
            .map(|(id, title, inputs)| json!({
                "id": id, "title": title, "description": "",
                "inputs": inputs
                    .into_iter()
                    .map(|name| json!({"name": name, "required": true, "schema": null}))
                    .collect::<Vec<Value>>(),
            }))
            .collect::<Vec<Value>>()
    )
}

#[test]
fn a_queued_task_starts_its_first_run_on_the_inputs_its_workflow_asks_for() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![
            ("plan", "Plan", vec!["goal"]),
            ("implement", "Implement", vec!["plan", "repo"]),
        ])),
    );
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![
            ("plan", "Plan", vec!["goal"]),
            ("implement", "Implement", vec!["plan", "repo"]),
        ])),
    );
    harness.fake.will_answer("act", Ok(json!("started r-1")));
    harness.fake.will_answer("act", Ok(json!("started r-2")));
    let said = "Make the refunds page say a duplicate arrives twice";
    let queued = || {
        task(
            "t-queued",
            said,
            "quiet",
            json!({"queued": true, "run": "", "runs": [], "sentence": said}),
        )
    };
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), vec![queued()])]);
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    press(&mut runtime, "queued-workflow-plan");
    redraw(&mut runtime);
    let goal = node(&runtime, "queued-input-goal").expect("a field for the goal");
    let typed = within(&goal)
        .into_iter()
        .find(|n| n["key"] == "input")
        .cloned()
        .expect("the field's editor");
    assert_eq!(
        typed["value"], said,
        "the instruction a Task was queued with is its goal"
    );
    press(&mut runtime, "queued-start");
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness)[0]["action"]["input"],
        json!({"workspace": "projects-root", "goal": said})
    );

    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    press(&mut runtime, "queued-workflow-implement");
    redraw(&mut runtime);
    assert!(
        has_state(&node(&runtime, "queued-start").unwrap(), "disabled"),
        "a Workflow's other inputs are the operator's to say"
    );
    type_key(&mut runtime, "queued-input-plan", "the refunds plan");
    type_key(&mut runtime, "queued-input-repo", "cego/collie");
    redraw(&mut runtime);
    press(&mut runtime, "queued-start");
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness)[1]["action"]["input"],
        json!({
            "workspace": "projects-root",
            "plan": "the refunds plan",
            "repo": "cego/collie",
        })
    );
}

#[test]
fn a_workflow_list_read_for_one_queued_task_never_fills_another() {
    let harness = Harness::new();
    let queued = |id: &str, said: &str| {
        task(
            id,
            said,
            "quiet",
            json!({"queued": true, "run": "", "runs": [], "sentence": said}),
        )
    };
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot(
                &pc(),
                vec![queued("t-pc", "Make the refunds page say a duplicate")],
            ),
            snapshot(&vm(), vec![queued("t-vm", "Move the payout window")]),
        ],
    );
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-pc");
    redraw(&mut runtime);
    assert!(
        node(&runtime, "queued-reading").is_some(),
        "the first Task is still reading its Machine"
    );
    runtime.state.board.dialog = None;
    redraw(&mut runtime);
    start_queued(&mut runtime, "card-t-vm");
    redraw(&mut runtime);
    assert!(harness.fake.answer(
        "workflows",
        Ok(startables(vec![("implement", "Implement", vec![])]))
    ));
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "queued-workflow-implement").is_none(),
        "another Machine's Workflows never replaces this one's"
    );
    assert!(
        node(&runtime, "queued-reading").is_some(),
        "the Task on screen is still reading the Machine it is on"
    );
    assert!(
        harness
            .fake
            .answer("workflows", Ok(startables(vec![("plan", "Plan", vec![])])))
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "queued-workflow-plan").is_some());
}

#[test]
fn changing_a_queued_tasks_checkout_unarms_the_workflow_and_inputs_chosen_for_the_last_one() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![("plan", "Plan", vec!["goal"])])),
    );
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![("implement", "Implement", vec!["repo"])])),
    );
    let said = "Make the refunds page say a duplicate";
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-queued",
                said,
                "quiet",
                json!({"queued": true, "run": "", "runs": [], "sentence": said}),
            )],
        )],
    );
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    press(&mut runtime, "queued-workflow-plan");
    redraw(&mut runtime);
    assert!(
        !has_state(&node(&runtime, "queued-start").unwrap(), "disabled"),
        "the plan is ready to start with the instruction as its goal"
    );
    match &mut runtime.state.board.dialog {
        Some(collie_desktop_board::board::Dialog::Queued { checkout, .. }) => {
            checkout.text.clear();
        }
        _ => unreachable!("a queued Task's dialog is open"),
    }
    type_key(&mut runtime, "queued-checkout", "~/code/shop");
    settle(&harness, &mut runtime);
    assert!(
        has_state(&node(&runtime, "queued-start").unwrap(), "disabled"),
        "the Workflow chosen for the last checkout is not armed for this one"
    );
    press(&mut runtime, "queued-start");
    settle(&harness, &mut runtime);
    assert!(
        acts(&harness).is_empty(),
        "no start is sent for a Workflow this checkout does not offer"
    );
    press(&mut runtime, "queued-workflow-implement");
    redraw(&mut runtime);
    assert!(
        node(&runtime, "queued-input-goal").is_none(),
        "the last checkout's Inputs are gone with its Workflow"
    );
    assert!(node(&runtime, "queued-input-repo").is_some());
}

#[test]
fn a_queued_task_lists_the_workflows_its_checkout_has_not_the_machines_own() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![("implement", "Implement", vec![])])),
    );
    harness.fake.will_answer(
        "workflows",
        Ok(startables(vec![("refunds-page", "Refunds page", vec![])])),
    );
    let said = "Make the refunds page say a duplicate";
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-queued",
                said,
                "quiet",
                json!({"queued": true, "run": "", "runs": [], "sentence": said}),
            )],
        )],
    );
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("workflows");
    assert_eq!(
        asked.first(),
        Some(&json!({"installation": "inst-pc", "project": "projects-root"})),
        "the Projects root the dialog offers is what its Workflows are read for"
    );
    assert!(node(&runtime, "queued-workflow-implement").is_some());
    match &mut runtime.state.board.dialog {
        Some(collie_desktop_board::board::Dialog::Queued { checkout, .. }) => {
            checkout.text.clear();
        }
        _ => unreachable!("a queued Task's dialog is open"),
    }
    type_key(&mut runtime, "queued-checkout", "~/code/shop");
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("workflows");
    assert_eq!(
        asked.last(),
        Some(&json!({"installation": "inst-pc", "project": "~/code/shop"})),
        "another checkout is read for once it is named"
    );
    assert!(
        node(&runtime, "queued-workflow-implement").is_none(),
        "a list read for one checkout never stands in for another's"
    );
    assert!(node(&runtime, "queued-workflow-refunds-page").is_some());
}

#[test]
fn a_workflow_list_read_before_a_queued_task_was_reopened_never_fills_the_new_one() {
    let harness = Harness::new();
    let said = "Make the refunds page say a duplicate";
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-queued",
                said,
                "quiet",
                json!({"queued": true, "run": "", "runs": [], "sentence": said}),
            )],
        )],
    );
    settle(&harness, &mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    redraw(&mut runtime);
    assert!(
        node(&runtime, "queued-reading").is_some(),
        "the first opening is still reading"
    );
    runtime.state.board.dialog = None;
    redraw(&mut runtime);
    start_queued(&mut runtime, "card-t-queued");
    redraw(&mut runtime);
    assert!(
        harness
            .fake
            .answer("workflows", Err(CallError("the checkout is away".into())))
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "queued-why").is_none(),
        "the first opening's failure never reaches the picker that replaced it"
    );
    assert!(
        node(&runtime, "queued-reading").is_some(),
        "the reopened picker still waits for its own list"
    );
    assert!(
        harness
            .fake
            .answer("workflows", Ok(startables(vec![("plan", "Plan", vec![])])))
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "queued-workflow-plan").is_some());
}

#[test]
fn a_queued_task_form_keeps_start_inside_a_narrow_window_however_many_workflows_it_offers() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(json!(
            (0..14)
                .map(|n| json!({
                    "id": format!("w-{n}"),
                    "title": format!("Workflow {n}"),
                    "description": "",
                    "inputs": if n == 0 {
                        json!([{"name": "goal", "required": true, "schema": null}])
                    } else {
                        json!([])
                    },
                }))
                .collect::<Vec<Value>>()
        )),
    );
    let said = "Make the refunds page say a duplicate";
    let app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t-queued",
                said,
                "quiet",
                json!({"queued": true, "run": "", "runs": [], "sentence": said}),
            )],
        )],
    );
    let mut runtime = Runtime::new(
        app,
        view,
        (760.0, 640.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime.frame(0.016);
    start_queued(&mut runtime, "card-t-queued");
    settle(&harness, &mut runtime);
    press(&mut runtime, "queued-workflow-w-0");
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "queued-input-goal").is_some(),
        "the Workflow's own Input is part of the form"
    );
    let (rect, _) = runtime
        .presented("queued-start")
        .expect("the Start button is drawn");
    assert!(
        rect[1] >= 0.0 && rect[1] + rect[3] <= 640.0,
        "Start is inside a 640-point window: {rect:?}"
    );
}

#[test]
fn a_resource_page_opens_a_related_task_in_the_project_it_is_filed_into() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![task(
                "t-1",
                "Refunds",
                "active",
                json!({
                    "projectId": {"installation": "inst-pc", "id": "project-payments"},
                    "membershipSeq": 1.0,
                }),
            )],
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    press(&mut runtime, "nav-machines");
    assert_eq!(runtime.state.nav.page, Page::Machines);
    let related =
        node(&runtime, "related-inst-pc:t-1").expect("a related Task on the Machines page");
    assert_eq!(
        related["name"], "Refunds · Payments",
        "the link names the Project it opens in"
    );
    // The other pages that name a Machine carry the same link.
    press(&mut runtime, "nav-usage");
    assert!(
        node(&runtime, "related-inst-pc:t-1").is_some(),
        "a Usage page's Machines show the Tasks they carry"
    );
    press(&mut runtime, "nav-machines");
    press(&mut runtime, "related-inst-pc:t-1");
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert_eq!(
        runtime
            .state
            .nav
            .scope
            .as_ref()
            .map(collie_desktop_board::board::model::Scope::key),
        Some("inst-pc:project-payments".to_string()),
        "the board is scoped to the Project the Task is filed into, not left on the Flock"
    );
}

#[test]
fn a_retry_after_three_machines_away_survives_the_notice_that_follows_them() {
    let harness = Harness::new();
    for name in ["vm-1", "vm-2", "vm-3"] {
        harness.fake.will_answer(
            "act",
            Err(CallError(format!(
                "Not sent to {name}: its board is a saved one, as of 14:05"
            ))),
        );
    }
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    let mut runtime = runtime_of(
        &harness,
        vec![
            saved(
                &machine("inst-vm1", "p-vm1", "vm-1"),
                vec![task(
                    "t-vm1",
                    "Payouts",
                    "active",
                    json!({"membershipSeq": 1.0}),
                )],
            ),
            saved(
                &machine("inst-vm2", "p-vm2", "vm-2"),
                vec![task("t-vm2", "Payouts", "active", json!({}))],
            ),
            saved(
                &machine("inst-vm3", "p-vm3", "vm-3"),
                vec![task("t-vm3", "Payouts", "active", json!({}))],
            ),
            snapshot_with(
                &pc(),
                vec![task("t-1", "Refunds", "active", json!({}))],
                vec![project("project-payments", "Payments", false, false)],
            ),
        ],
    );
    for card in ["card-t-vm1", "card-t-vm2", "card-t-vm3", "card-t-1"] {
        select_for_filing(&mut runtime, card);
    }
    press(&mut runtime, "file-into");
    press(&mut runtime, "file-into-inst-pc-project-payments");
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    let tries = || {
        within(&runtime.accessibility_json())
            .into_iter()
            .filter(|node| node["name"] == "Try again")
            .count()
    };
    assert_eq!(
        tries(),
        3,
        "each Machine that was away keeps its own Try again, once a filing lands after them"
    );
    // The first Machine comes back, and its Try again sends its own entries under its own request.
    let back = task("t-vm1", "Payouts", "active", json!({"membershipSeq": 1.0}));
    runtime.state.apply(
        serde_json::from_value(snapshot_with(
            &machine("inst-vm1", "p-vm1", "vm-1"),
            vec![back],
            vec![project("project-payments", "Payments", false, false)],
        ))
        .unwrap(),
    );
    redraw(&mut runtime);
    press_named(&mut runtime, "button", "Try again");
    settle(&harness, &mut runtime);
    let sent = acts(&harness);
    assert_eq!(
        sent.len(),
        5,
        "four filings, and the one that was tried again"
    );
    assert_eq!(sent[4]["installation"], "inst-vm1");
    assert_eq!(sent[4]["request"], sent[0]["request"], "the same request");
    assert_eq!(
        sent[4]["action"]["filings"][0]["expected"],
        json!(1.0),
        "the retry names the membership the card showed when it was picked"
    );
}

#[test]
fn moving_a_task_by_its_project_id_leaves_the_scope_it_was_in_and_comes_back_with_its_runs() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    let work = || {
        task(
            "t-1",
            "Refunds",
            "active",
            json!({"run": "r-1", "runs": ["r-1", "r-2"],
                "decision": question("r-1", "q-1", "Which path?")}),
        )
    };
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![in_payments(work(), false)],
            vec![
                project("project-payments", "Payments", false, false),
                project("project-refunds", "Refunds", false, false),
            ],
        )],
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    select_for_filing(&mut runtime, "card-t-1");
    press(&mut runtime, "file-into");
    press(&mut runtime, "file-into-inst-pc-project-refunds");
    let sent = acts(&harness);
    assert_eq!(
        sent[0]["action"]["filings"],
        json!([{"task": "t-1", "project": {"installation": "inst-pc", "id": "project-refunds"}}])
    );
    // What the host answers with: the same Task, its Runs and its question, in the next Project.
    let mut moved = in_payments(work(), false);
    moved["projectId"] = json!({"installation": "inst-pc", "id": "project-refunds"});
    moved["membershipSeq"] = json!(7);
    runtime.state.apply(
        serde_json::from_value(snapshot_with(
            &pc(),
            vec![moved],
            vec![
                project("project-payments", "Payments", false, false),
                project("project-refunds", "Refunds", false, false),
            ],
        ))
        .unwrap(),
    );
    redraw(&mut runtime);
    assert!(cards_in(&runtime, "working").is_empty(), "it left Payments");
    press(&mut runtime, "project-inst-pc-project-refunds");
    assert_eq!(cards_in(&runtime, "working"), ["Refunds"]);
    let card = runtime
        .state
        .placed_by("inst-pc:t-1")
        .expect("the same Task");
    assert_eq!(
        card.task.runs,
        ["r-1".to_string(), "r-2".to_string()],
        "with the same Runs"
    );
    assert_eq!(card.task.membership_seq, Some(7.0));
}

#[test]
fn a_cards_sentence_and_age_are_drawn_from_its_times_at_the_boards_now() {
    let harness = Harness::new();
    let four_hours_ago = NOW - 4.0 * 3_600_000.0;
    let card = task(
        "t-quiet",
        "Keep the cards",
        "quiet",
        json!({
            "sentence": "Building, but silent for 1 hour.",
            "said": [
                {"text": "Building, but silent for "},
                {"text": "1 hour", "since": four_hours_ago},
                {"text": "."},
            ],
            "age": "1h ago",
            "started": four_hours_ago,
        }),
    );
    let runtime = runtime_of(&harness, vec![snapshot(&pc(), vec![card])]);
    let said = node(&runtime, "sentence").unwrap()["name"].clone();
    assert_eq!(said, "Building, but silent for 4 hours.");
    let facts = node(&runtime, "facts").unwrap()["name"].clone();
    assert!(facts.as_str().unwrap().contains("4h ago"), "{facts}");
}

#[test]
fn a_detail_read_for_one_round_that_answers_with_the_next_shows_no_tail_under_the_first() {
    let harness = Harness::new();
    let mut app = app(
        &harness,
        vec![snapshot(
            &pc(),
            vec![task(
                "t1",
                "Busy",
                "active",
                json!({"check": faced_check("unit", "Running unit, 1 min.")}),
            )],
        )],
    );
    record_panes(&mut app);
    let mut runtime = runtime(app);
    press(&mut runtime, "card-t1-menu");
    choose(&mut runtime, "Check output…");
    harness.fake.answer(
        "cardDetail",
        Ok(json!({"task": "t1", "revision": "r2", "narratives": [],
            "check": {"name": "unit", "pass": "gate", "round": 2, "revision": "def", "base": null,
                "log": "/tmp/round-2.log", "lastLines": ["round 2 wrote this"]}})),
    );
    settle(&harness, &mut runtime);
    assert!(
        check_lines(&runtime)
            .iter()
            .any(|line| line == "Reading its last lines…")
    );
    assert!(node(&runtime, "check-log").is_none());
}

fn menu_items(runtime: &mut Runtime<App>, card: &str) -> Vec<Value> {
    press(runtime, &format!("card-{card}-menu"));
    let tree = runtime.accessibility_json();
    let items = within(&tree)
        .into_iter()
        .filter(|n| n["role"] == "menu-item")
        .cloned()
        .collect();
    runtime.state.board.menu = None;
    redraw(runtime);
    items
}

fn finished_cards() -> Vec<Value> {
    let lone = task(
        "r-lone",
        "Lone",
        "done",
        json!({"landed": true, "unseen": true, "run": "r-lone", "runs": ["r-lone"]}),
    );
    vec![
        task(
            "t-done",
            "Read",
            "done",
            json!({"landed": true, "unseen": true}),
        ),
        task(
            "t-mr",
            "Reviewing",
            "done",
            json!({"landed": true, "unseen": true, "mr": "!12", "mrState": "open"}),
        ),
        task("t-busy", "Busy", "active", json!({})),
        lone,
    ]
}

#[test]
fn archive_is_offered_only_on_a_landed_finished_task_card_and_its_undo_restores_it() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), finished_cards())]);
    let named = |items: &[Value]| -> Vec<String> {
        items
            .iter()
            .filter_map(|n| n["name"].as_str().map(String::from))
            .collect()
    };
    for card in ["t-mr", "t-busy", "r-lone"] {
        assert!(
            !named(&menu_items(&mut runtime, card)).contains(&"Archive".to_string()),
            "{card} offers no Archive"
        );
    }
    let items = menu_items(&mut runtime, "t-done");
    let archive = items
        .iter()
        .find(|n| n["name"] == "Archive")
        .expect("a Finished Task's card offers Archive");
    assert_eq!(
        archive["description"], "It leaves Done now instead of after 1 day.",
        "the note says what Archive changes"
    );

    press(&mut runtime, "card-t-done-menu");
    harness.fake.push(
        "flockSettings",
        Ok(json!({"settings": {"board.done_days": {"value": 3,
            "at": "2026-11-01T00:00:00.000Z", "from": "mk-pc", "differed": false}},
            "synced": []})),
    );
    settle(&harness, &mut runtime);
    let tree = runtime.accessibility_json();
    let archive = within(&tree)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == "Archive")
        .expect("Archive is still offered");
    assert_eq!(
        archive["description"], "It leaves Done now instead of after 3 days.",
        "the note follows the Flock's Days in Done"
    );
    choose(&mut runtime, "Archive");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "TaskArchive", "task": "t-done"})
    );
    harness.fake.answer("act", Ok(json!("Archived Read")));
    settle(&harness, &mut runtime);
    press_named(&mut runtime, "button", "Undo");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "TaskRestore", "task": "t-done"})
    );
}

#[test]
fn a_refused_archive_says_the_hosts_reason_and_offers_no_undo() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), finished_cards())]);
    press(&mut runtime, "card-t-done-menu");
    choose(&mut runtime, "Archive");
    harness
        .fake
        .refuse("act", "Read still has a Run asking a question");
    settle(&harness, &mut runtime);
    let notice = runtime.state.board.notices.last().expect("a notice");
    assert_eq!(notice.title, "Read still has a Run asking a question");
    redraw(&mut runtime);
    runtime.settle_all();
    runtime.frame(0.0);
    let offered: Vec<String> = runtime
        .elements()
        .into_iter()
        .filter(|e| e.role == "button")
        .filter_map(|e| e.label)
        .filter(|label| label == "Undo" || label == "Try again")
        .collect();
    assert!(offered.is_empty(), "a refusal offers {offered:?}");
}

#[test]
fn archiving_a_project_says_its_open_tasks_keep_running_and_undo_restores_it() {
    let harness = Harness::new();
    let items = vec![snapshot_with(
        &pc(),
        Vec::new(),
        vec![project("project-payments", "Payments", false, false)],
    )];
    let mut runtime = runtime_of(&harness, items);
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "project-actions");
    choose(&mut runtime, "Archive");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "ProjectArchive", "project": "project-payments"})
    );
    harness.fake.answer("act", Ok(json!("Archived Payments.")));
    settle(&harness, &mut runtime);
    let notice = runtime.state.board.notices.last().expect("a toast");
    assert!(
        notice
            .title
            .contains("Its open Tasks stay on the board and keep running."),
        "{}",
        notice.title
    );
    press_named(&mut runtime, "button", "Undo");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "ProjectRestore", "project": "project-payments"})
    );
}

/// A glyph as greyscale shows it, pixel by pixel: 0 where nothing is drawn, 1 in the mark's own
/// ink, 2 where the mark is cut out in another shade.
fn greyscale_shape<S: 'static>(runtime: &mut Runtime<S>, key: &str) -> Vec<u8> {
    let pixels = runtime
        .capture_subtree_pixels(key)
        .unwrap_or_else(|e| panic!("no {key} to capture: {e}"));
    let (_, _, rgba) = pixels.to_rgba().expect("captured pixels");
    let grey: Vec<(f32, u8)> = rgba
        .chunks(4)
        .map(|p| {
            let lightness = 0.2126 * p[0] as f32 + 0.7152 * p[1] as f32 + 0.0722 * p[2] as f32;
            (lightness, p[3])
        })
        .collect();
    let mut opaque: Vec<f32> = grey
        .iter()
        .filter(|(_, a)| *a > 128)
        .map(|(l, _)| *l)
        .collect();
    assert!(!opaque.is_empty(), "{key} draws nothing");
    opaque.sort_by(f32::total_cmp);
    let ink = opaque[opaque.len() / 2];
    grey.iter()
        .map(|(l, a)| match (*a > 128, (l - ink).abs() < 48.0) {
            (false, _) => 0,
            (true, true) => 1,
            (true, false) => 2,
        })
        .collect()
}

#[test]
fn each_state_a_card_is_in_has_a_glyph_shape_of_its_own_named_by_the_state() {
    let harness = Harness::new();
    let cards = [
        (
            "t-failed",
            "Failed",
            task("t-failed", "Broke", "failed", json!({})),
        ),
        (
            "t-ask",
            "Needs you",
            task(
                "t-ask",
                "Asks",
                "blocked",
                json!({"decision": question("r-t-ask", "q-1", "Which path?")}),
            ),
        ),
        (
            "t-work",
            "Working",
            task("t-work", "Busy", "active", json!({})),
        ),
        (
            "t-done",
            "Done",
            task("t-done", "Shipped", "done", json!({"unseen": true})),
        ),
        (
            "t-park",
            "Parked",
            task(
                "t-park",
                "Stuck",
                "blocked",
                json!({"park": {"cause": "ci-job-absent", "kind": "rechecks"}}),
            ),
        ),
        (
            "t-held",
            "Held",
            task("t-held", "Paused", "active", json!({"held": "mk"})),
        ),
        (
            "t-ship",
            "Ready to ship",
            task(
                "t-ship",
                "Approved",
                "done",
                json!({"shipping": "merge", "offer": {"id": "release", "title": "Release", "run": "r-t-ship"}}),
            ),
        ),
        (
            "t-queued",
            "Queued",
            task(
                "t-queued",
                "Later",
                "quiet",
                json!({"queued": true, "run": "", "runs": []}),
            ),
        ),
    ];
    let mut runtime = Runtime::new(
        app(
            &harness,
            vec![snapshot(
                &pc(),
                cards.iter().map(|(_, _, t)| t.clone()).collect(),
            )],
        ),
        view,
        (1600.0, 1400.0),
        Env {
            system_dark: false,
            scale: 2.0,
        },
    );
    runtime.frame(0.0);
    runtime.frame(0.016);
    let mut shapes: Vec<(&str, Vec<u8>)> = Vec::new();
    for (id, state, _) in &cards {
        let key = format!("card-{id}-state");
        let glyph = node(&runtime, &key).unwrap_or_else(|| panic!("no glyph on {id}'s card"));
        assert_eq!(
            (glyph["role"].as_str(), glyph["name"].as_str()),
            (Some("image"), Some(*state)),
            "{id}'s glyph"
        );
        shapes.push((state, greyscale_shape(&mut runtime, &key)));
    }
    for (at, (one, a)) in shapes.iter().enumerate() {
        for (other, b) in &shapes[at + 1..] {
            assert_eq!(a.len(), b.len(), "{one} and {other} are drawn at one size");
            let differ = a.iter().zip(b).filter(|(x, y)| x != y).count();
            assert!(
                differ * 20 > a.len(),
                "{one} and {other} differ in {differ} of {} pixels in greyscale",
                a.len()
            );
        }
    }
}

#[test]
fn quiet_and_abandoned_tasks_read_differently_in_greyscale() {
    let harness = Harness::new();
    let cards = vec![
        task("quiet", "Quiet Run", "quiet", json!({})),
        task("abandoned", "Abandoned Run", "abandoned", json!({})),
    ];
    let mut runtime = runtime_of(&harness, vec![snapshot(&pc(), cards)]);
    let quiet = greyscale_shape(&mut runtime, "card-quiet-state");
    let abandoned = greyscale_shape(&mut runtime, "card-abandoned-state");
    let differ = quiet.iter().zip(&abandoned).filter(|(x, y)| x != y).count();
    assert!(
        differ * 20 > quiet.len(),
        "quiet and abandoned differ in {differ} of {} pixels in greyscale",
        quiet.len()
    );
}

#[test]
fn a_waiting_step_and_a_queued_task_read_differently_in_greyscale() {
    let queued: Task = serde_json::from_value(task(
        "t-queued",
        "Later",
        "quiet",
        json!({"queued": true, "run": "", "runs": []}),
    ))
    .unwrap();
    let mut runtime = Runtime::new(
        queued,
        |task, cx| {
            let k = collie_desktop_theme::kit(cx.system_dark());
            row()
                .child(status::glyph(Status::of_task(task), 13.0, k).key("queued"))
                .child(status::glyph(Status::of_step(&GlyphState::Waiting), 13.0, k).key("waiting"))
        },
        (100.0, 40.0),
        Env {
            system_dark: false,
            scale: 2.0,
        },
    );
    runtime.frame(0.0);
    let queued = greyscale_shape(&mut runtime, "queued");
    let waiting = greyscale_shape(&mut runtime, "waiting");
    let differ = queued.iter().zip(&waiting).filter(|(x, y)| x != y).count();
    assert!(
        differ * 20 > queued.len(),
        "queued and waiting differ in {differ} of {} pixels in greyscale",
        queued.len()
    );
}

#[test]
fn a_stopped_step_and_one_never_run_have_shapes_of_their_own_in_the_card_strip() {
    let harness = Harness::new();
    let card = task(
        "t-flow",
        "Halted",
        "stopped",
        json!({"flow": {"glyphs": [
            {"title": "build", "state": "stopped"},
            {"title": "ship", "state": "not-run"},
        ], "release": 0.0, "current": null}}),
    );
    let mut runtime = Runtime::new(
        app(&harness, vec![snapshot(&pc(), vec![card])]),
        view,
        (1600.0, 1400.0),
        Env {
            system_dark: false,
            scale: 2.0,
        },
    );
    runtime.frame(0.0);
    runtime.frame(0.016);
    let stopped = greyscale_shape(&mut runtime, "card-t-flow-flow-0");
    let never = greyscale_shape(&mut runtime, "card-t-flow-flow-1");
    let differ = stopped.iter().zip(&never).filter(|(x, y)| x != y).count();
    assert!(
        differ * 20 > stopped.len(),
        "stopped and not-run differ in {differ} of {} pixels in greyscale",
        stopped.len()
    );
}

/// What the app asked of each pop-out window.
type Windows = Arc<Mutex<Vec<(usize, Window)>>>;

/// A board on `vm-mk` whose Refunds Task has a builder and `chat` where given, beside Docs,
/// over a core that keeps what each pane is asked and sent; `popped` pops the builder out.
fn send_board(
    harness: &Harness<App>,
    chat: Option<Value>,
    popped: bool,
) -> (Runtime<App>, Queued, Panes, Windows) {
    let mut refunds = task(
        "t1",
        "Handle duplicate refunds",
        "active",
        json!({"agents": [{"name": "build", "status": "working", "now": null, "run": "r-t1"}]}),
    );
    if let Some(chat) = chat {
        refunds["chat"] = chat;
    }
    let docs = task("t2", "Write the docs", "active", json!({}));
    let (client, _, _, log) = pane_core_logged();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut app = app(harness, vec![snapshot(&vm(), vec![refunds, docs])]);
    app.go_to = Some(panes::opener(client, post));
    let windows: Windows = Arc::default();
    let asked = windows.clone();
    app.pop_window = Some(Box::new(move |n, window, _: &str| {
        asked.lock().unwrap().push((n, window))
    }));
    let mut runtime = runtime(app);
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    if popped {
        runtime
            .state
            .go_to_pane("inst-vm".into(), "r-t1".into(), "vm-mk".into());
        drawn_until(&mut runtime, &queued, |app| {
            app.pane(Side::Shown)
                .is_some_and(|held| held.link() == Link::Live)
        });
        runtime.update(|app, _| app.pop_out(Side::Shown));
        runtime.update(|app, _| app.back());
        redraw(&mut runtime);
        windows.lock().unwrap().clear();
    }
    (runtime, queued, log, windows)
}

/// The "Send to…" list's entries, as the accessibility tree reads them.
fn send_targets(runtime: &Runtime<App>) -> Vec<String> {
    let list = node(runtime, "send-to-list").expect("the Send to… list");
    assert_eq!(list["role"], "list");
    within(&list)
        .into_iter()
        .filter(|n| n["role"] == "button")
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

const PASTED: &str = "\x1b[200~vm-mk:t2 \x1b[201~";

#[test]
fn send_to_on_a_cards_menu_types_its_reference_into_a_drawn_pane_once_and_focuses_it() {
    let harness = Harness::new();
    let (mut runtime, _, log, windows) = send_board(&harness, None, true);
    let popped = runtime.state.pane(Side::Popped(0)).expect("popped").id;
    press(&mut runtime, "card-t2-menu");
    choose(&mut runtime, "Send to…");
    assert_eq!(send_targets(&runtime), ["build on vm-mk, Working"]);
    press_named(&mut runtime, "button", "build on vm-mk, Working");
    let typed = typed_settled(&mut runtime, &log);
    assert_eq!(typed, [(popped.to_string(), PASTED.to_string())]);
    assert!(!typed[0].1.contains('\r'), "no Enter");
    assert_eq!(
        *windows.lock().unwrap(),
        [(0, Window::Focus)],
        "its window is brought forward"
    );
    assert!(node(&runtime, "send-to-list").is_none(), "the list closes");
}

#[test]
fn send_to_a_live_task_chat_not_drawn_opens_it_through_task_chat_and_types_once_it_opens() {
    let harness = Harness::new();
    let chat = json!({"terminal": "t1-chat", "harness": "claude", "model": "opus",
        "status": "blocked"});
    let (mut runtime, queued, log, _) = send_board(&harness, Some(chat), false);
    press(&mut runtime, "card-t2-menu");
    choose(&mut runtime, "Send to…");
    press_named(
        &mut runtime,
        "button",
        "Task chat of Handle duplicate refunds on vm-mk, Waiting on you",
    );
    assert_eq!(
        harness.fake.asked_of("taskChat"),
        [json!({"installation": "inst-vm", "task": "t1"})]
    );
    assert!(
        log.lock().unwrap().typed.is_empty(),
        "nothing typed before it opens"
    );
    harness.fake.answer(
        "taskChat",
        Ok(
            json!({"_tag": "Opened", "chat": {"terminal": "t1-chat", "harness": "claude",
            "model": "opus", "attach": "hc attach t1-chat"}}),
        ),
    );
    settle(&harness, &mut runtime);
    drawn_until(&mut runtime, &queued, |app| {
        app.pane(Side::Shown)
            .is_some_and(|held| held.link() == Link::Live)
    });
    assert_eq!(runtime.state.record_tab(), "terminal");
    let shown = runtime
        .state
        .pane(Side::Shown)
        .expect("the Task chat drawn");
    assert_eq!(shown.agent.as_deref(), Some("t1-chat"));
    let pane = shown.id.to_string();
    assert_eq!(
        typed_settled(&mut runtime, &log),
        [(pane, PASTED.to_string())]
    );
}

/// Chooses the Task chat of t1 from t2's card menu, so `vm-mk:t2 ` waits for it to draw.
fn send_to_the_chat(harness: &Harness<App>) -> (Runtime<App>, Queued, Panes) {
    let chat = json!({"terminal": "t1-chat", "harness": "claude", "model": "opus",
        "status": "blocked"});
    let (mut runtime, queued, log, _) = send_board(harness, Some(chat), false);
    press(&mut runtime, "card-t2-menu");
    choose(&mut runtime, "Send to…");
    press_named(
        &mut runtime,
        "button",
        "Task chat of Handle duplicate refunds on vm-mk, Waiting on you",
    );
    (runtime, queued, log)
}

fn chat_opened(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    harness.fake.answer(
        "taskChat",
        Ok(
            json!({"_tag": "Opened", "chat": {"terminal": "t1-chat", "harness": "claude",
            "model": "opus", "attach": "hc attach t1-chat"}}),
        ),
    );
    settle(harness, runtime);
}

fn chat_drawn(runtime: &mut Runtime<App>, queued: &Queued) {
    drawn_until(runtime, queued, |app| {
        app.pane(Side::Shown).is_some_and(|held| {
            held.agent.as_deref() == Some("t1-chat") && held.link() == Link::Live
        })
    });
}

#[test]
fn send_to_a_task_chat_is_dropped_when_its_record_is_left_before_it_opens() {
    let harness = Harness::new();
    let (mut runtime, queued, log) = send_to_the_chat(&harness);
    runtime.update(|app, _| app.back());
    chat_opened(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.open_card(&model::card_key("inst-vm", "t1"));
        app.chat_about_task();
    });
    chat_opened(&harness, &mut runtime);
    chat_drawn(&mut runtime, &queued);
    assert!(
        typed_settled(&mut runtime, &log).is_empty(),
        "the Task chat opened by hand is typed nothing"
    );
}

#[test]
fn send_to_a_task_chat_is_dropped_when_its_terminal_tab_is_left_before_it_draws() {
    let harness = Harness::new();
    let (mut runtime, queued, log) = send_to_the_chat(&harness);
    chat_opened(&harness, &mut runtime);
    runtime.update(|app, _| app.show_tab("overview"));
    runtime.update(|app, _| app.show_tab("terminal"));
    chat_drawn(&mut runtime, &queued);
    assert!(
        typed_settled(&mut runtime, &log).is_empty(),
        "the Task chat shown again by hand is typed nothing"
    );
}

#[test]
fn send_to_a_task_chat_the_host_does_not_offer_types_nothing_later() {
    let harness = Harness::new();
    let (mut runtime, queued, log) = send_to_the_chat(&harness);
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.chat_about_task());
    chat_opened(&harness, &mut runtime);
    chat_drawn(&mut runtime, &queued);
    assert!(
        typed_settled(&mut runtime, &log).is_empty(),
        "the Task chat opened by hand is typed nothing"
    );
}

#[test]
fn send_to_lists_drawn_panes_then_live_task_chats_with_status_and_is_reached_by_keyboard() {
    let harness = Harness::new();
    let chat = json!({"terminal": "t1-chat", "harness": "claude", "model": "opus",
        "status": "blocked"});
    let (mut runtime, _, log, _) = send_board(&harness, Some(chat), true);
    let popped = runtime.state.pane(Side::Popped(0)).expect("popped").id;
    let key = |runtime: &mut Runtime<App>, key: Key| {
        runtime.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
        runtime.frame(1.0);
    };
    let mut tabs = 0;
    while focused(&runtime).as_deref() != Some("card-t2-menu") {
        tabs += 1;
        assert!(tabs < 60, "Tab never reaches the card's menu");
        key(&mut runtime, Key::Tab);
    }
    key(&mut runtime, Key::Text(" ".into()));
    let mut downs = 0;
    while !node(&runtime, "send-to-list").is_some() {
        let on = within(&runtime.accessibility_json())
            .into_iter()
            .find(|n| n["role"] == "menu-item" && has_state(n, "focused"))
            .and_then(|n| n["name"].as_str().map(String::from));
        if on.as_deref() == Some("Send to…") {
            key(&mut runtime, Key::Enter);
            continue;
        }
        downs += 1;
        assert!(downs < 30, "the arrows never reach Send to…");
        key(&mut runtime, Key::Down);
    }
    assert_eq!(
        send_targets(&runtime),
        [
            "build on vm-mk, Working",
            "Task chat of Handle duplicate refunds on vm-mk, Waiting on you",
        ]
    );
    let mut tabs = 0;
    while !focused(&runtime).is_some_and(|f| f.starts_with("send-to-pane")) {
        tabs += 1;
        assert!(tabs < 10, "Tab never reaches the drawn pane's entry");
        key(&mut runtime, Key::Tab);
    }
    key(&mut runtime, Key::Text(" ".into()));
    assert_eq!(
        typed_settled(&mut runtime, &log),
        [(popped.to_string(), PASTED.to_string())]
    );
}

fn unsorted(card: Value) -> Value {
    let mut card = card;
    card["projectId"] = Value::Null;
    card
}

#[test]
fn the_unsorted_page_lists_the_cards_in_no_project_and_says_when_everything_is_filed() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![
            snapshot_with(
                &pc(),
                vec![
                    unsorted(task("t-1", "Refunds", "active", json!({}))),
                    in_payments(task("t-2", "Payouts", "active", json!({})), false),
                ],
                vec![project("project-payments", "Payments", false, false)],
            ),
            snapshot(
                &vm(),
                vec![
                    unsorted(task("t-3", "Ledger", "active", json!({}))),
                    task("t-4", "From an older host", "active", json!({})),
                ],
            ),
        ],
    );
    press(&mut runtime, "nav-unsorted");
    let mut listed = cards_in(&runtime, "unsorted-page");
    listed.sort();
    assert_eq!(listed, ["Ledger", "Refunds"]);
    assert!(node(&runtime, "unsorted-empty").is_none());

    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![in_payments(
                task("t-2", "Payouts", "active", json!({})),
                false,
            )],
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    press(&mut runtime, "nav-unsorted");
    assert!(cards_in(&runtime, "unsorted-page").is_empty());
    let empty = node(&runtime, "unsorted-empty").expect("the empty state");
    let said: Vec<&str> = within(&empty)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect();
    assert!(
        said.iter()
            .any(|s| s.contains("Every Task belongs to a Project")
                && s.contains("New Tasks started outside a Project land here")),
        "{empty:#}"
    );
    press(&mut runtime, "unsorted-new-project");
    assert!(matches!(
        runtime.state.board.dialog,
        Some(Dialog::NewProject { .. })
    ));
}

#[test]
fn move_to_project_on_a_cards_menu_files_that_task_and_a_lost_race_names_where_it_went() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![
                unsorted(task(
                    "t-1",
                    "Refunds",
                    "active",
                    json!({"membershipSeq": 3.0, "mrs": [{"id": "github.com/cego/payments#7",
                        "mr": "https://github.com/cego/payments/pull/7", "label": "cego/payments#7",
                        "short": "payments#7", "url": "https://github.com/cego/payments/pull/7",
                        "run": "r-1", "state": "open", "checks": null, "head": null, "ready": false,
                        "disposition": null, "waitsOn": []}]}),
                )),
                unsorted(task("t-2", "Payouts", "active", json!({}))),
            ],
            vec![
                {
                    let mut payments = project("project-payments", "Payments", false, false);
                    payments["tasks"] = json!(2.0);
                    payments["repository"] = json!("github.com/cego/payments");
                    payments
                },
                {
                    let mut refunds = project("project-refunds", "Refund handling", false, false);
                    refunds["tasks"] = json!(1.0);
                    refunds
                },
            ],
        )],
    );
    press(&mut runtime, "card-t-1-menu");
    choose(&mut runtime, "Move to Project…");
    let lines: Vec<String> = [
        "file-into-inst-pc-project-payments",
        "file-into-inst-pc-project-refunds",
        "file-none",
    ]
    .iter()
    .map(|key| {
        node(&runtime, key).unwrap()["description"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    })
    .collect();
    assert_eq!(
        lines,
        [
            "2 Tasks · github.com/cego/payments · Same repo",
            "1 Task",
            "No Project"
        ],
        "each choice says how big the Project is, where its work lives and whether that is this Task's repository"
    );
    let offered: Vec<String> = [
        "file-into-inst-pc-project-payments",
        "file-into-inst-pc-project-refunds",
        "file-none",
    ]
    .iter()
    .map(|key| {
        node(&runtime, key).unwrap_or_else(|| panic!("no {key}"))["name"]
            .as_str()
            .unwrap()
            .to_string()
    })
    .collect();
    assert_eq!(offered, ["Payments", "Refund handling", "Unsorted"]);
    press(&mut runtime, "file-into-inst-pc-project-payments");
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0]["action"]["filings"],
        json!([{"task": "t-1", "project": {"installation": "inst-pc", "id": "project-payments"},
            "expected": 3.0}]),
        "only the card whose menu it was, with the membership it showed"
    );

    // Another move landed first: the host refuses, and Desktop says where the Task is.
    press(&mut runtime, "card-t-2-menu");
    choose(&mut runtime, "Move to Project…");
    press(&mut runtime, "file-into-inst-pc-project-payments");
    assert!(
        harness
            .fake
            .refuse("act", "t-2: stale, in project-refunds at membership 5")
    );
    settle(&harness, &mut runtime);
    let tree = runtime.accessibility_json();
    assert!(
        within(&tree).into_iter().any(|n| n["name"]
            .as_str()
            .is_some_and(|s| s.contains("“Payouts” was moved to Refund handling first"))),
        "{tree:#}"
    );
}

#[test]
fn move_to_project_on_the_selection_bar_for_one_card_names_it_and_marks_its_repository() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![
                unsorted(task(
                    "t-1",
                    "Refunds",
                    "active",
                    json!({"mrs": [{"id": "github.com/cego/payments!7",
                        "mr": "https://github.com/cego/payments/-/merge_requests/7",
                        "label": "cego/payments!7", "short": "payments!7",
                        "url": "https://github.com/cego/payments/-/merge_requests/7",
                        "run": "r-1", "state": "open", "checks": null, "head": null,
                        "ready": false, "disposition": null, "waitsOn": []}]}),
                )),
                unsorted(task("t-2", "Payouts", "active", json!({}))),
            ],
            vec![{
                let mut payments = project("project-payments", "Payments", false, false);
                payments["tasks"] = json!(2.0);
                payments["repository"] = json!("github.com/cego/payments");
                payments
            }],
        )],
    );
    select_for_filing(&mut runtime, "card-t-1");
    press_named(&mut runtime, "button", "Move to Project…");
    assert_eq!(
        node(&runtime, "file-task").expect("the Task's name")["name"],
        "Refunds"
    );
    assert_eq!(
        node(&runtime, "file-into-inst-pc-project-payments").unwrap()["description"],
        "2 Tasks · github.com/cego/payments · Same repo"
    );
}

#[test]
fn move_to_project_on_the_selection_bar_files_both_cards_in_one_action() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("2 filed")));
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            vec![
                in_payments(
                    task("t-1", "Refunds", "active", json!({"membershipSeq": 4.0})),
                    false,
                ),
                unsorted(task(
                    "t-2",
                    "Payouts",
                    "active",
                    json!({"membershipSeq": 2.0}),
                )),
            ],
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    select_for_filing(&mut runtime, "card-t-1");
    select_for_filing(&mut runtime, "card-t-2");
    press_named(&mut runtime, "button", "Move to Project…");
    press(&mut runtime, "file-none");
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1, "one action names both");
    assert_eq!(
        sent[0]["action"]["filings"],
        json!([{"task": "t-1", "expected": 4.0}, {"task": "t-2", "expected": 2.0}])
    );
}

/// The names in the open menu, in order.
fn offered_items(runtime: &Runtime<App>) -> Vec<String> {
    let tree = runtime.accessibility_json();
    within(&tree)
        .into_iter()
        .filter(|n| n["role"] == "menu-item")
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

fn project_tabs(runtime: &Runtime<App>) -> Vec<String> {
    let tree = runtime.accessibility_json();
    within(&tree)
        .into_iter()
        .filter(|n| n["role"] == "tab")
        .filter(|n| {
            n["key"]
                .as_str()
                .is_some_and(|key| key.starts_with("project-tab-"))
        })
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

#[test]
fn a_projects_facts_line_names_its_repository_forge_backlog_and_machine() {
    let harness = Harness::new();
    let mut github = project("project-payments", "Payments", false, false);
    github["repository"] = json!("github.com/cego/payments");
    github["forge"] = json!("github");
    let mut linked = project("project-ledger", "Ledger", false, false);
    linked["repository"] = json!("gitlab.com/cego/ledger");
    linked["forge"] = json!("gitlab");
    linked["linear"] = json!({"name": "Ledger v2",
        "url": "https://linear.app/cego/project/ledger-v2-1a2b"});
    let bare = project("project-docs", "Docs", false, false);
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(&pc(), Vec::new(), vec![github, linked, bare])],
    );
    let mut facts = Vec::new();
    for id in ["project-payments", "project-ledger", "project-docs"] {
        press(&mut runtime, &format!("project-inst-pc-{id}"));
        facts.push(node(&runtime, "project-facts").expect("the facts line")["name"].clone());
    }
    assert_eq!(
        facts,
        [
            "github.com/cego/payments on GitHub, backlog from its issues, runs on mk-pc",
            "gitlab.com/cego/ledger on GitLab, backlog in Linear (Ledger v2), runs on mk-pc",
            "No repository, no backlog, runs on mk-pc",
        ]
    );
}

#[test]
fn repository_lists_the_checkouts_the_host_answered_and_sets_or_clears_the_projects_repository() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            Vec::new(),
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    let checkouts = json!([
        {"path": "/home/mk/projects/payments", "repository": "github.com/cego/payments",
            "forge": "github"},
        {"path": "/home/mk/projects/ledger", "repository": "gitlab.com/cego/ledger",
            "forge": "gitlab", "project": {"id": "project-ledger", "name": "Ledger"}},
    ]);
    let mut chosen = Vec::new();
    for pick in ["repository-1", "repository-clear"] {
        press(&mut runtime, "project-actions");
        choose(&mut runtime, "Repository…");
        harness
            .fake
            .answer("projectRepositories", Ok(checkouts.clone()));
        settle(&harness, &mut runtime);
        let listed: Vec<Value> = ["repository-0", "repository-1", "repository-clear"]
            .iter()
            .map(|key| {
                let one = node(&runtime, key).unwrap_or_else(|| panic!("no {key}"));
                json!([one["name"], one["description"]])
            })
            .collect();
        assert_eq!(
            listed,
            [
                json!([
                    "github.com/cego/payments",
                    "/home/mk/projects/payments · GitHub"
                ]),
                json!([
                    "gitlab.com/cego/ledger",
                    "/home/mk/projects/ledger · GitLab · Ledger names it"
                ]),
                json!([
                    "No repository",
                    "Clear it; the backlog then comes from Linear or nothing"
                ]),
            ]
        );
        press(&mut runtime, pick);
        chosen.push(acts(&harness).last().unwrap()["action"].clone());
    }
    assert_eq!(
        harness.fake.asked_of("projectRepositories"),
        [
            json!({"installation": "inst-pc"}),
            json!({"installation": "inst-pc"})
        ]
    );
    assert_eq!(
        chosen,
        [
            json!({"_tag": "ProjectSetRepository", "project": "project-payments",
                "repository": "gitlab.com/cego/ledger"}),
            json!({"_tag": "ProjectSetRepository", "project": "project-payments",
                "repository": null}),
        ]
    );
}

#[test]
fn link_linear_sends_the_pasted_project_url() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            Vec::new(),
            vec![project("project-payments", "Payments", false, false)],
        )],
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "project-actions");
    choose(&mut runtime, "Link Linear…");
    press(&mut runtime, "project-linear-url");
    runtime.paste(" https://linear.app/cego/project/payments-v2-1a2b ");
    runtime.frame(1.0);
    press(&mut runtime, "project-link");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "ProjectLinkLinear", "project": "project-payments",
            "linear": "https://linear.app/cego/project/payments-v2-1a2b"})
    );
}

#[test]
fn an_archived_projects_page_draws_its_tabs_and_offers_none_of_its_changes() {
    let harness = Harness::new();
    let mut runtime = runtime_of(
        &harness,
        vec![snapshot_with(
            &pc(),
            Vec::new(),
            vec![project("project-payments", "Payments", false, true)],
        )],
    );
    press(&mut runtime, "project-inst-pc-project-payments");
    assert_eq!(
        project_tabs(&runtime),
        ["Board", "About", "Backlog", "Guidance"]
    );
    assert!(node(&runtime, "star-project").is_none(), "no Star");
    press(&mut runtime, "project-actions");
    let offered = offered_items(&runtime);
    assert!(offered.contains(&"Restore".to_string()), "{offered:?}");
    for change in ["Repository…", "Link Linear…", "Archive"] {
        assert!(
            !offered.contains(&change.to_string()),
            "{change} in {offered:?}"
        );
    }
    runtime.key(KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    });
    press(&mut runtime, "project-tab-about");
    assert_eq!(runtime.state.nav.page, Page::About);
    harness.fake.answer(
        "capabilities",
        Ok(json!({"files": true, "artefacts": true, "faces": true, "projectDescription": true})),
    );
    settle(&harness, &mut runtime);
    harness.fake.answer(
        "projectAbout",
        Ok(
            json!({"project": "project-payments", "name": "Payments", "archived": true,
            "description": {"text": "# Payments", "revision": 1,
                "at": "2026-12-01T09:30:00.000Z", "by": "mk"},
            "proposals": []}),
        ),
    );
    settle(&harness, &mut runtime);
    runtime.settle_all();
    runtime.frame(1.0);
    assert!(
        node(&runtime, "about-description").is_some(),
        "its description is read"
    );
    assert!(
        node(&runtime, "about-edit").is_none(),
        "and offered for no edit"
    );
    assert_eq!(
        project_tabs(&runtime),
        ["Board", "About", "Backlog", "Guidance"]
    );
    press(&mut runtime, "project-tab-guidance");
    harness.fake.answer("guidance", Ok(json!([])));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.nav.page, Page::Guidance);
    assert!(
        node(&runtime, "guidance-write").is_none(),
        "no guidance is written into it"
    );
}

#[test]
fn a_repository_or_linear_dialog_left_open_closes_once_its_project_is_archived() {
    let harness = Harness::new();
    let projects = |archived: bool| {
        snapshot_with(
            &pc(),
            Vec::new(),
            vec![project("project-payments", "Payments", false, archived)],
        )
    };
    let mut runtime = runtime_of(&harness, vec![projects(false)]);
    press(&mut runtime, "project-inst-pc-project-payments");
    for (offer, key) in [
        ("Repository…", "repository-clear"),
        ("Link Linear…", "project-linear-url"),
    ] {
        runtime
            .state
            .apply(serde_json::from_value(projects(false)).unwrap());
        runtime.frame(1.0);
        press(&mut runtime, "project-actions");
        choose(&mut runtime, offer);
        assert!(node(&runtime, key).is_some(), "{offer} opens");
        runtime
            .state
            .apply(serde_json::from_value(projects(true)).unwrap());
        runtime.frame(1.0);
        assert!(
            node(&runtime, key).is_none(),
            "{offer} closes once archived"
        );
        assert!(runtime.state.board.dialog.is_none());
    }
    assert!(acts(&harness).is_empty(), "nothing was sent");
}

#[test]
fn a_projects_page_from_a_host_that_sends_no_repository_forge_or_origin_still_draws() {
    let harness = Harness::new();
    let older = json!({"machine": pc(), "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.110.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "seq": 1, "tasks": [],
        "projects": [{"installation": "inst-pc", "id": "project-payments", "name": "Payments",
            "starred": true, "archived": false, "tasks": 0.0, "needs": 0.0}],
    }});
    let mut runtime = runtime_of(&harness, vec![older]);
    press(&mut runtime, "project-inst-pc-project-payments");
    assert_eq!(
        node(&runtime, "project-name").expect("its name")["name"],
        "Payments"
    );
    assert_eq!(
        node(&runtime, "project-facts").expect("its facts")["name"],
        "No repository, no backlog, runs on mk-pc"
    );
    assert_eq!(
        project_tabs(&runtime),
        ["Board", "About", "Backlog", "Guidance"]
    );
}

const CONTENT: &str = "repo:gitlab.com/spilnu/content";

/// vm-mk's board, three Tasks in no Project, two of them suggested into Content.
fn suggesting() -> Vec<Value> {
    let mut board = snapshot_with(
        &vm(),
        vec![
            unsorted(task("t-1", "Refunds", "active", json!({}))),
            unsorted(task("t-2", "Payouts", "active", json!({}))),
            unsorted(task("t-3", "Docs", "active", json!({}))),
        ],
        Vec::new(),
    );
    board["message"]["suggestions"] = json!([{"key": CONTENT, "name": "Content",
        "repository": "gitlab.com/spilnu/content", "forge": "gitlab",
        "linear": {"id": "lp-9", "name": "Content Q1",
            "url": "https://linear.app/cego/project/content-q1"},
        "tasks": ["t-2", "t-1"]}]);
    vec![snapshot(&pc(), Vec::new()), board]
}

fn named(runtime: &Runtime<App>, key: &str) -> String {
    node(runtime, key).unwrap_or_else(|| panic!("no {key}"))["name"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

/// Whether any node drawn says all of `words`.
fn says(runtime: &Runtime<App>, words: &[&str]) -> bool {
    let tree = runtime.accessibility_json();
    within(&tree).into_iter().any(|n| {
        n["name"]
            .as_str()
            .is_some_and(|name| words.iter().all(|w| name.contains(w)))
    })
}

#[test]
fn a_suggestions_page_says_where_it_comes_from_and_create_and_move_sends_its_key() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, suggesting());
    press(&mut runtime, &format!("suggested-inst-vm-{CONTENT}"));
    assert_eq!(named(&runtime, "suggested-name"), "Content");
    let facts: Vec<String> = [
        "suggested-repository",
        "suggested-forge",
        "suggested-found",
        "suggested-linear",
    ]
    .iter()
    .map(|key| named(&runtime, key))
    .collect();
    assert_eq!(
        facts,
        [
            "gitlab.com/spilnu/content",
            "GitLab",
            "Under the Projects root on vm-mk",
            "Content Q1",
        ]
    );
    let mut moving = cards_in(&runtime, "suggested-tasks");
    moving.sort();
    assert_eq!(moving, ["Payouts", "Refunds"]);
    assert_eq!(
        named(&runtime, "suggested-create"),
        "Create and move 2 Tasks"
    );
    press(&mut runtime, "suggested-create");
    let sent = acts(&harness).last().cloned().expect("an act");
    assert_eq!(sent["installation"], "inst-vm");
    assert_eq!(
        sent["action"],
        json!({"_tag": "ProjectCreate", "name": "Content", "suggestion": CONTENT})
    );
}

#[test]
fn a_create_that_skipped_a_moved_task_names_it_and_opens_the_new_project() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "act",
        Ok(json!(
            "project-c1 \"Content\", naming gitlab.com/spilnu/content, moving 1 Task in; skipped t-2, moved elsewhere meanwhile"
        )),
    );
    let mut runtime = runtime_of(&harness, suggesting());
    press(&mut runtime, &format!("suggested-inst-vm-{CONTENT}"));
    press(&mut runtime, "suggested-create");
    settle(&harness, &mut runtime);
    assert!(
        says(&runtime, &["“Payouts”", "moved elsewhere"]),
        "the skipped Task is named"
    );
    assert!(!says(&runtime, &["t-2"]), "and not by its id");
    assert_eq!(
        runtime.state.nav.scope,
        Some(model::Scope {
            installation: "inst-vm".into(),
            id: "project-c1".into()
        })
    );
    assert_eq!(runtime.state.nav.page, Page::Board);
}

#[test]
fn not_now_on_an_unsorted_callout_dismisses_the_suggestion_by_its_key() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, suggesting());
    press(&mut runtime, "nav-unsorted");
    let callout = format!("suggestion-inst-vm-{CONTENT}");
    assert_eq!(named(&runtime, &callout), "Create “Content”?");
    assert_eq!(
        named(&runtime, &format!("{callout}-create")),
        "Create and move 2"
    );
    press(&mut runtime, &format!("{callout}-dismiss"));
    let sent = acts(&harness).last().cloned().expect("an act");
    assert_eq!(sent["installation"], "inst-vm");
    assert_eq!(
        sent["action"],
        json!({"_tag": "ProjectSuggestionDismiss", "key": CONTENT})
    );
}

#[test]
fn a_projects_payload_without_suggestions_decodes_and_draws_none() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, suggesting());
    let row = format!("suggested-inst-vm-{CONTENT}");
    assert!(node(&runtime, &row).is_some(), "suggested at first");
    let later = json!({"machine": vm(), "message": {"_tag": "Projects", "seq": 2,
        "projects": [project("project-docs", "Docs", false, false)]}});
    runtime.state.apply(serde_json::from_value(later).unwrap());
    redraw(&mut runtime);
    assert!(node(&runtime, &row).is_none());
    press(&mut runtime, "nav-unsorted");
    assert!(node(&runtime, &format!("suggestion-inst-vm-{CONTENT}")).is_none());
    let mut listed = cards_in(&runtime, "unsorted-page");
    listed.sort();
    assert_eq!(listed, ["Docs", "Payouts", "Refunds"]);
}

const PC_CONTENT: &str = "repo:github.com/cego/content";

/// mk-pc's board after Collie created Content from its suggestion and moved Refunds and
/// Payouts in; Payouts has since been moved on to Payments.
fn created_by_collie() -> Value {
    let mut content = project("project-c1", "Content", false, false);
    content["repository"] = json!("github.com/cego/content");
    content["forge"] = json!("github");
    content["origin"] = json!({"suggestion": PC_CONTENT, "by": "collie", "auto": true,
        "moved": ["t-1", "t-2"]});
    let in_content = |mut card: Value, seq: f64| {
        card["projectId"] = json!({"installation": "inst-pc", "id": "project-c1"});
        card["membershipSeq"] = json!(seq);
        card
    };
    snapshot_with(
        &pc(),
        vec![
            in_content(task("t-1", "Refunds", "active", json!({})), 4.0),
            in_payments(task("t-2", "Payouts", "active", json!({})), false),
            in_content(task("t-3", "Docs", "active", json!({})), 6.0),
        ],
        vec![
            content,
            project("project-payments", "Payments", false, false),
        ],
    )
}

const RECEIPT: [&str; 2] = [
    "Project “Content” created",
    "Suggested from its repo, and your setting says to create these. 2 Tasks moved in.",
];

/// What this Desktop's own settings hold, as the core answers them.
fn local_settings(harness: &Harness<App>, runtime: &mut Runtime<App>, held: Value) {
    harness.fake.push("settings", Ok(held));
    settle(harness, runtime);
}

#[test]
fn a_project_collie_created_is_said_once_and_not_again_after_a_restart() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![created_by_collie()]);
    local_settings(&harness, &mut runtime, json!({}));
    let drawn = runtime.accessibility_json().to_string();
    for line in RECEIPT {
        assert!(drawn.contains(line), "the receipt says {line}");
    }
    let saved = harness.fake.asked_of("setSettings");
    assert_eq!(saved, [json!({"projectsShown": ["inst-pc/project-c1"]})]);
    let toasts = |runtime: &Runtime<App>| {
        runtime
            .accessibility_json()
            .to_string()
            .matches("Suggested from its repo")
            .count()
    };
    let drawn = toasts(&runtime);
    runtime
        .state
        .apply(serde_json::from_value(created_by_collie()).unwrap());
    redraw(&mut runtime);
    assert_eq!(
        toasts(&runtime),
        drawn,
        "a later payload draws no second receipt"
    );

    let restarted = Harness::new();
    let mut again = runtime_of(&restarted, vec![created_by_collie()]);
    local_settings(&restarted, &mut again, saved[0].clone());
    assert!(
        !says(&again, &["Suggested from its repo"]),
        "a restart draws none"
    );
    assert!(restarted.fake.asked_of("setSettings").is_empty());
}

#[test]
fn undo_on_the_receipt_archives_the_project_and_files_its_moved_tasks_still_there_back() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![created_by_collie()]);
    local_settings(&harness, &mut runtime, json!({}));
    press_named(&mut runtime, "button", "Undo");
    let sent: Vec<Value> = acts(&harness)
        .into_iter()
        .map(|act| {
            assert_eq!(act["installation"], "inst-pc");
            act["action"].clone()
        })
        .collect();
    assert_eq!(
        sent,
        [
            json!({"_tag": "TaskFile", "filings": [{"task": "t-1", "expected": 4.0}]}),
            json!({"_tag": "ProjectArchive", "project": "project-c1"}),
        ]
    );
}

#[test]
fn the_facts_line_says_collie_created_it_from_its_repository_or_who_did_from_a_suggestion() {
    let harness = Harness::new();
    let mut by_hand = project("project-d1", "Docs", false, false);
    by_hand["origin"] = json!({"suggestion": "repo:github.com/cego/docs", "by": "agent",
        "auto": false, "moved": []});
    let mut board = created_by_collie();
    board["message"]["projects"]
        .as_array_mut()
        .unwrap()
        .push(by_hand);
    let mut runtime = runtime_of(&harness, vec![board]);
    let mut facts = Vec::new();
    for id in ["project-c1", "project-d1"] {
        press(&mut runtime, &format!("project-inst-pc-{id}"));
        facts.push(named(&runtime, "project-facts"));
    }
    assert_eq!(
        facts,
        [
            "github.com/cego/content on GitHub, backlog from its issues, runs on mk-pc. Created by Collie from github.com/cego/content",
            "No repository, no backlog, runs on mk-pc. Created by an agent from a suggestion",
        ]
    );
}

#[test]
fn only_the_interactive_cli_is_credited_to_you() {
    let harness = Harness::new();
    let mut board = created_by_collie();
    for (id, door) in [("project-tty", "cli-tty"), ("project-script", "cli")] {
        let mut made = project(id, id, false, false);
        made["origin"] = json!({"suggestion": format!("repo:github.com/cego/{id}"),
            "by": door, "auto": false, "moved": []});
        board["message"]["projects"]
            .as_array_mut()
            .unwrap()
            .push(made);
    }
    let mut runtime = runtime_of(&harness, vec![board]);
    let mut facts = Vec::new();
    for id in ["project-tty", "project-script"] {
        press(&mut runtime, &format!("project-inst-pc-{id}"));
        facts.push(named(&runtime, "project-facts"));
    }
    assert_eq!(
        facts,
        [
            "No repository, no backlog, runs on mk-pc. Created by you in the CLI from a suggestion",
            "No repository, no backlog, runs on mk-pc. Created by a script or agent through the CLI from a suggestion",
        ]
    );
}

/// `created_by_collie` with `more` further Projects Collie created, none with Tasks moved in.
fn created_by_collie_and(more: usize) -> Value {
    let mut board = created_by_collie();
    for n in 2..2 + more {
        let mut made = project(&format!("project-c{n}"), &format!("Repo {n}"), false, false);
        made["repository"] = json!(format!("github.com/cego/repo-{n}"));
        made["origin"] = json!({"suggestion": format!("repo:github.com/cego/repo-{n}"),
            "by": "collie", "auto": true, "moved": []});
        board["message"]["projects"]
            .as_array_mut()
            .unwrap()
            .push(made);
    }
    board
}

fn receipts_drawn(runtime: &Runtime<App>) -> usize {
    runtime
        .accessibility_json()
        .to_string()
        .matches("your setting says to create these")
        .count()
}

#[test]
fn receipts_past_three_wait_and_are_saved_as_said_only_once_drawn() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![created_by_collie_and(3)]);
    local_settings(&harness, &mut runtime, json!({}));
    assert_eq!(receipts_drawn(&runtime), 3);
    let first = harness.fake.asked_of("setSettings");
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["projectsShown"].as_array().unwrap().len(), 3);

    press_named(&mut runtime, "button", "Undo");
    settle(&harness, &mut runtime);
    assert_eq!(
        receipts_drawn(&runtime),
        3,
        "the fourth takes the freed place"
    );
    let saved = harness.fake.asked_of("setSettings");
    assert_eq!(
        saved.last().unwrap()["projectsShown"],
        json!([
            "inst-pc/project-c1",
            "inst-pc/project-c2",
            "inst-pc/project-c3",
            "inst-pc/project-c4"
        ])
    );
}

#[test]
fn a_refused_undo_is_said_while_three_receipts_are_up() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![created_by_collie_and(3)]);
    local_settings(&harness, &mut runtime, json!({}));
    press_named(&mut runtime, "button", "Undo");
    assert!(
        harness
            .fake
            .refuse("act", "Refunds was moved since; nothing filed")
    );
    settle(&harness, &mut runtime);
    assert_eq!(receipts_drawn(&runtime), 3);
    assert!(
        says(&runtime, &["Refunds was moved since; nothing filed"]),
        "the refusal is drawn beside the receipts"
    );
}

#[test]
fn undo_on_one_receipt_leaves_the_other_and_its_undo() {
    let harness = Harness::new();
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    harness.fake.will_answer("act", Ok(json!("Archived")));
    let mut runtime = runtime_of(&harness, vec![created_by_collie_and(1)]);
    local_settings(&harness, &mut runtime, json!({}));
    assert_eq!(receipts_drawn(&runtime), 2);
    press_named(&mut runtime, "button", "Undo");
    settle(&harness, &mut runtime);
    assert_eq!(receipts_drawn(&runtime), 1, "the other receipt stays");
    assert!(says(&runtime, &["Undo"]), "with its Undo");
}

fn backlog_payments(more: Value) -> Value {
    let mut payments = project("project-payments", "Payments", false, false);
    for (key, value) in more.as_object().into_iter().flatten() {
        payments[key] = value.clone();
    }
    payments
}

/// A Project's Backlog tab opened on a host that says whether it reads backlogs.
fn backlog_of(
    harness: &Harness<App>,
    projects: Vec<Value>,
    tasks: Vec<Value>,
    capable: bool,
) -> Runtime<App> {
    let mut runtime = runtime_of(harness, vec![snapshot_with(&pc(), tasks, projects)]);
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "project-tab-backlog");
    let mut capabilities = json!({"files": true, "artefacts": true, "faces": true});
    if capable {
        capabilities["projectBacklog"] = json!(true);
    }
    harness.fake.answer("capabilities", Ok(capabilities));
    settle(harness, &mut runtime);
    runtime
}

fn answer_backlog(harness: &Harness<App>, runtime: &mut Runtime<App>, read: Value) {
    assert!(
        harness.fake.answer("projectBacklog", Ok(read)),
        "no projectBacklog asked"
    );
    settle(harness, runtime);
    runtime.settle_all();
    runtime.frame(1.0);
}

/// Each backlog row as it is said: issue, title, state and its Task.
fn backlog_rows(runtime: &Runtime<App>) -> Vec<String> {
    let tree = runtime.accessibility_json();
    within(&tree)
        .into_iter()
        .filter(|n| n["role"] == "row")
        .filter(|n| {
            n["key"]
                .as_str()
                .is_some_and(|key| key.starts_with("backlog-row-"))
        })
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

fn issue(r#ref: &str, title: &str, state: &str, task: Option<(&str, &str)>) -> Value {
    let mut item = json!({"ref": r#ref, "title": title, "state": state,
        "url": format!("https://example.test/{ref}")});
    if let Some((id, name)) = task {
        item["task"] = json!({"installation": "inst-pc", "id": id, "name": name});
    }
    item
}

#[test]
fn the_backlog_tab_reads_its_linear_project_and_links_each_issue_to_its_task() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({"linear": {"name": "Payments v2",
            "url": "https://linear.app/cego/project/payments-v2-1a2b"}}))],
        vec![in_payments(
            task("t-2", "PAY-11 Refunds", "active", json!({})),
            false,
        )],
        true,
    );
    assert_eq!(runtime.state.nav.page, Page::Backlog);
    assert_eq!(
        project_tabs(&runtime),
        ["Board", "About", "Backlog", "Guidance"]
    );
    assert_eq!(
        harness.fake.asked_of("projectBacklog"),
        [json!({"installation": "inst-pc", "project": "project-payments"})]
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "linear", "name": "Payments v2",
                "url": "https://linear.app/cego/project/payments-v2-1a2b"},
            "items": [issue("PAY-11", "Refunds", "In Progress", Some(("t-2", "PAY-11 Refunds"))),
                issue("PAY-12", "Payouts", "Todo", None)],
            "next": null}),
    );
    assert_eq!(
        node(&runtime, "backlog-source").unwrap()["name"],
        "Linear · Payments v2"
    );
    assert_eq!(
        backlog_rows(&runtime),
        [
            "PAY-11 Refunds, In Progress, Task PAY-11 Refunds",
            "PAY-12 Payouts, Todo, None yet"
        ]
    );
    assert!(
        node(&runtime, "backlog-new-PAY-11").is_none(),
        "a taken-in issue offers no New Task"
    );
    press(&mut runtime, "backlog-task-PAY-11");
    let open = runtime.state.record.open.as_ref().expect("the Task opens");
    assert_eq!(
        (open.installation.as_str(), open.task.as_deref()),
        ("inst-pc", Some("t-2"))
    );
}

#[test]
fn new_task_on_a_backlog_row_takes_its_issue_in_and_the_row_then_links_the_task() {
    let harness = Harness::new();
    let mut ledger = project("project-ledger", "Ledger", false, false);
    ledger["linear"] =
        json!({"name": "Ledger v2", "url": "https://linear.app/cego/project/ledger-v2"});
    let mut runtime = backlog_of(
        &harness,
        vec![
            backlog_payments(json!({"repository": "github.com/cego/payments", "forge": "github"})),
            ledger,
        ],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "issues", "repository": "github.com/cego/payments",
                "forge": "github", "url": "https://github.com/cego/payments/issues"},
            "items": [issue("#12", "Payouts", "Open", None)], "next": null}),
    );
    assert_eq!(
        node(&runtime, "backlog-source").unwrap()["name"],
        "GitHub issues · github.com/cego/payments"
    );
    press(&mut runtime, "backlog-new-#12");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "IssueIntake", "issue": "#12", "project": "project-payments"})
    );
    assert!(
        harness
            .fake
            .answer("act", Ok(json!("#12 is taken in as Task t-9")))
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("projectBacklog").len(),
        2,
        "the backlog is read again once the host answers"
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "issues", "repository": "github.com/cego/payments",
                "forge": "github", "url": "https://github.com/cego/payments/issues"},
            "items": [issue("#12", "Payouts", "Open", Some(("t-9", "#12 Payouts")))],
            "next": null}),
    );
    assert_eq!(
        backlog_rows(&runtime),
        ["#12 Payouts, Open, Task #12 Payouts"]
    );

    press(&mut runtime, "project-inst-pc-project-ledger");
    press(&mut runtime, "project-tab-backlog");
    harness.fake.answer(
        "capabilities",
        Ok(json!({"files": true, "artefacts": true, "faces": true, "projectBacklog": true})),
    );
    settle(&harness, &mut runtime);
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "linear", "name": "Ledger v2",
                "url": "https://linear.app/cego/project/ledger-v2"},
            "items": [issue("LED-3", "Close the month", "Todo", None)], "next": null}),
    );
    press(&mut runtime, "backlog-new-LED-3");
    assert_eq!(
        acts(&harness).last().unwrap()["action"],
        json!({"_tag": "LinearIntake", "issue": "LED-3", "project": "project-ledger"})
    );
}

#[test]
fn refresh_reads_the_backlog_again_and_its_end_asks_for_the_next_page() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({"linear": {"name": "Payments v2",
            "url": "https://linear.app/cego/project/payments-v2-1a2b"}}))],
        Vec::new(),
        true,
    );
    let source = json!({"kind": "linear", "name": "Payments v2",
        "url": "https://linear.app/cego/project/payments-v2-1a2b"});
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-1", "One", "Todo", None)], "next": "c-1"}),
    );
    assert_eq!(
        harness.fake.asked_of("projectBacklog").last().unwrap(),
        &json!({"installation": "inst-pc", "project": "project-payments", "after": "c-1"}),
        "the end of the table asks for the next page"
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-2", "Two", "Todo", None)], "next": null}),
    );
    assert_eq!(
        backlog_rows(&runtime),
        ["PAY-1 One, Todo, None yet", "PAY-2 Two, Todo, None yet"]
    );
    let asked = harness.fake.asked_of("projectBacklog").len();
    press(&mut runtime, "backlog-refresh");
    assert_eq!(
        harness.fake.asked_of("projectBacklog")[asked..],
        [json!({"installation": "inst-pc", "project": "project-payments"})]
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-3", "Three", "Todo", None)], "next": null}),
    );
    assert_eq!(backlog_rows(&runtime), ["PAY-3 Three, Todo, None yet"]);
}

#[test]
fn an_unreadable_or_missing_backlog_says_its_fix_and_an_archived_project_offers_no_new_task() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({"linear": {"name": "Payments v2",
            "url": "https://linear.app/cego/project/payments-v2-1a2b"}}))],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "linear", "name": "Payments v2",
                "url": "https://linear.app/cego/project/payments-v2-1a2b"},
            "items": [], "next": null,
            "unreadable": {"reason": "this Machine has no Linear key", "fix": "sign in to Linear"}}),
    );
    let unreadable = node(&runtime, "backlog-unreadable").expect("the reason is drawn");
    assert_eq!(
        unreadable["name"],
        "Collie could not read it: this Machine has no Linear key. Fix: sign in to Linear"
    );
    assert!(backlog_rows(&runtime).is_empty());

    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({}))],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": null, "items": [], "next": null,
            "unreadable": {"reason": "no source", "fix": "none"}}),
    );
    let empty = node(&runtime, "backlog-empty").expect("the empty state is drawn");
    let said = empty["name"].as_str().unwrap();
    assert!(said.contains("give the Project a repository"), "{said}");
    assert!(said.contains("link a Linear project"), "{said}");
    assert!(
        node(&runtime, "backlog-repository").is_some(),
        "Repository… is offered"
    );
    assert!(
        node(&runtime, "backlog-link-linear").is_some(),
        "Link Linear… is offered"
    );

    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(
            json!({"archived": true, "repository": "github.com/cego/payments",
            "forge": "github"}),
        )],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "issues", "repository": "github.com/cego/payments",
                "forge": "github", "url": "https://github.com/cego/payments/issues"},
            "items": [issue("#12", "Payouts", "Open", None)], "next": null}),
    );
    assert_eq!(backlog_rows(&runtime), ["#12 Payouts, Open, None yet"]);
    assert!(node(&runtime, "backlog-new-#12").is_none(), "no New Task");
    assert!(
        node(&runtime, "backlog-link-linear").is_none(),
        "no Link Linear"
    );
}

#[test]
fn an_unreadable_linear_backlog_offers_sign_in_to_linear_in_settings() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({"linear": {"name": "Payments v2",
            "url": "https://linear.app/cego/project/payments-v2-1a2b"}}))],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "linear", "name": "Payments v2",
                "url": "https://linear.app/cego/project/payments-v2-1a2b"},
            "items": [], "next": null,
            "unreadable": {"reason": "no LINEAR_API_KEY in ~/.collie/linear.env",
                "fix": "give this Machine a Linear key"}}),
    );
    press(&mut runtime, "backlog-sign-in-linear");
    assert_eq!(runtime.state.nav.page, Page::Settings);
    assert_eq!(runtime.state.pages.settings.section, "Connections");

    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(
            json!({"repository": "github.com/cego/payments", "forge": "github"}),
        )],
        Vec::new(),
        true,
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": {"kind": "issues", "repository": "github.com/cego/payments",
                "forge": "github", "url": "https://github.com/cego/payments/issues"},
            "items": [], "next": null,
            "unreadable": {"reason": "gh is not signed in", "fix": "gh auth login"}}),
    );
    assert!(
        node(&runtime, "backlog-sign-in-linear").is_none(),
        "an issues backlog needs no Linear sign-in"
    );
}

#[test]
fn a_failed_next_page_or_refresh_says_so_and_can_be_asked_again() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(json!({"linear": {"name": "Payments v2",
            "url": "https://linear.app/cego/project/payments-v2-1a2b"}}))],
        Vec::new(),
        true,
    );
    let source = json!({"kind": "linear", "name": "Payments v2",
        "url": "https://linear.app/cego/project/payments-v2-1a2b"});
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-1", "One", "Todo", None)], "next": "c-1"}),
    );
    assert!(harness.fake.answer(
        "projectBacklog",
        Err(CallError("Linear did not answer".into()))
    ));
    settle(&harness, &mut runtime);
    runtime.settle_all();
    runtime.frame(1.0);
    assert!(
        node(&runtime, "backlog-more").is_none(),
        "no endless Reading more…"
    );
    let again = node(&runtime, "backlog-more-failed").expect("the failed page is said");
    assert!(
        again["name"]
            .as_str()
            .unwrap()
            .contains("Linear did not answer"),
        "{again}"
    );
    let asked = harness.fake.asked_of("projectBacklog").len();
    press(&mut runtime, "backlog-more-again");
    assert_eq!(
        harness.fake.asked_of("projectBacklog")[asked..],
        [json!({"installation": "inst-pc", "project": "project-payments", "after": "c-1"})]
    );
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-2", "Two", "Todo", None)], "next": null}),
    );
    assert!(node(&runtime, "backlog-more-failed").is_none());

    press(&mut runtime, "backlog-refresh");
    assert!(harness.fake.answer(
        "projectBacklog",
        Err(CallError("Collie on mk-pc is busy".into()))
    ));
    settle(&harness, &mut runtime);
    runtime.settle_all();
    runtime.frame(1.0);
    let stale = node(&runtime, "backlog-stale").expect("a failed Refresh is said");
    assert!(
        stale["name"]
            .as_str()
            .unwrap()
            .contains("Collie on mk-pc is busy"),
        "{stale}"
    );
    assert_eq!(
        backlog_rows(&runtime),
        ["PAY-1 One, Todo, None yet", "PAY-2 Two, Todo, None yet"],
        "the last read stays, marked as stale"
    );
    press(&mut runtime, "backlog-refresh");
    answer_backlog(
        &harness,
        &mut runtime,
        json!({"source": source, "items": [issue("PAY-3", "Three", "Todo", None)], "next": null}),
    );
    assert!(node(&runtime, "backlog-stale").is_none());
}

#[test]
fn a_host_without_project_backlog_says_to_upgrade_and_is_not_asked() {
    let harness = Harness::new();
    let mut runtime = backlog_of(
        &harness,
        vec![backlog_payments(
            json!({"repository": "github.com/cego/payments", "forge": "github"}),
        )],
        Vec::new(),
        false,
    );
    runtime.settle_all();
    runtime.frame(1.0);
    assert!(support::said(
        &runtime,
        "Upgrade this Machine's Collie host to see its backlog"
    ));
    assert!(harness.fake.asked_of("projectBacklog").is_empty());
}
