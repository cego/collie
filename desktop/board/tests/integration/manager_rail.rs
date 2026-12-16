//! The Manager beside a Project's board: its rail in place of the Project chat, its state in
//! the sidebar, and references sent to it from the selection.

use crate::support;

use collie_desktop_board::App;
use collie_desktop_board::board::model::{Scope, card_key};
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::calls::{CallError, Post};
use collie_desktop_board::pages::clock::epoch_ms;
use collie_desktop_board::shell::Page;
use collie_desktop_board::shell::panes;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::FlockItem;
use collie_desktop_terminal::view::Link;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use std::sync::Arc;
use support::pane::{Queued, pane_core, typed_after, until};
use support::{flock_app, path_of, said, settle, tap};

const NOW: &str = "2026-12-09T12:00:00.000Z";

fn face(over: Value) -> Value {
    let mut face = json!({ "terminal": "collie-manager-pay", "harness": "claude",
        "model": "opus", "effort": "high", "state": "asleep", "overridden": false,
        "held": 0.0, "paused": false });
    for (key, value) in over.as_object().unwrap() {
        face[key] = value.clone();
    }
    face
}

fn project(id: &str, name: &str, manager: Option<Value>) -> Value {
    let mut project = json!({ "installation": "i-vm", "id": id, "name": name,
        "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0 });
    if let Some(manager) = manager {
        project["manager"] = manager;
    }
    project
}

fn task(run: &str) -> Value {
    json!({ "id": format!("t-{run}"), "name": format!("Task {run}"), "project": "pay",
        "projectId": { "installation": "i-vm", "id": "pay" }, "state": "active",
        "steps": [], "sentence": "", "age": "5m", "drift": null, "held": null, "heldBy": null,
        "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
        "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": run, "runs": [run], "at": 0.0 })
}

fn snapshot(projects: Vec<Value>, tasks: Value) -> FlockItem {
    snapshot_on(("i-vm", "p-vm", "vm"), projects, tasks)
}

fn snapshot_on(
    (installation, profile, name): (&str, &str, &str),
    projects: Vec<Value>,
    tasks: Value,
) -> FlockItem {
    serde_json::from_value(json!({
        "machine": { "installation": installation, "profile": profile, "name": name },
        "message": { "_tag": "Snapshot", "installation": installation, "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": tasks, "seq": 1, "projects": projects },
    }))
    .unwrap()
}

const PC: (&str, &str, &str) = ("i-pc", "local", "mk-pc");

fn led() -> Scope {
    Scope {
        installation: "i-vm".into(),
        id: "led".into(),
    }
}

fn report(wakes: Value) -> Value {
    json!({ "wakes": wakes, "rotations": [],
        "agent": [{ "harness": "claude", "model": "opus", "effort": "high", "running": true }],
        "usage": { "turns": 1, "tokens": 1000.0, "context": 500.0, "perTurn": 1.0 },
        "held": [], "policy": { "routine": "warm", "checkIn": "off" } })
}

fn pay() -> Scope {
    Scope {
        installation: "i-vm".into(),
        id: "pay".into(),
    }
}

/// Payments' board on the vm, wide enough for the rail beside it.
fn scoped(harness: &Harness<App>, manager: Option<Value>) -> Runtime<App> {
    scoped_at(harness, manager, 1720.0)
}

fn scoped_at(harness: &Harness<App>, manager: Option<Value>, width: f32) -> Runtime<App> {
    let mut app = flock_app(harness);
    app.board.clock = epoch_ms(NOW);
    app.apply(snapshot(
        vec![project("pay", "Payments", manager)],
        json!([task("r1"), task("r2")]),
    ));
    let dark = Env {
        system_dark: true,
        scale: 1.0,
    };
    let mut runtime = Runtime::new(app, view, (width, 1000.0), dark);
    runtime.frame(0.0);
    runtime.update(|app, tx| app.open_scope(Some(pay()), tx));
    runtime.invalidate();
    runtime.frame(1.0);
    runtime
}

fn told(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .filter(|one| one["action"]["_tag"] == "ManagerTell")
        .collect()
}

fn redraw(runtime: &mut Runtime<App>) {
    runtime.invalidate();
    runtime.frame(1.0);
}

fn acted(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|one| one["action"].clone())
        .collect()
}

#[test]
fn the_rail_draws_in_place_of_the_project_chat_when_a_manager_is_served() {
    let harness = Harness::<App>::new();
    let runtime = scoped(&harness, Some(face(json!({}))));
    assert!(path_of(&runtime, "manager-rail").is_some());
    assert!(said(&runtime, "Project Manager: Asleep"));
    assert_eq!(
        runtime.state.chat.key(),
        "",
        "the Flock's chat, not the Project's"
    );

    let harness = Harness::<App>::new();
    let runtime = scoped(&harness, None);
    assert!(path_of(&runtime, "manager-rail").is_none());
    assert_ne!(runtime.state.chat.key(), "", "the Project's own chat");
}

#[test]
fn ask_or_tell_sends_manager_tell_with_the_typed_words() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    assert!(said(&runtime, "Ask or tell the Project Manager"));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ManagerTell", "project": "pay", "words": "Why is refunds slow?" })]
    );
    assert_eq!(
        runtime.state.pages.manager.ask.text, "Why is refunds slow?",
        "kept until the host takes it"
    );
    harness.fake.refuse("act", "the Manager is paused");
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, "Why is refunds slow?");
    tap(&mut runtime, "manager-ask-send", &mut at);
    runtime.update(|app, _| app.pages.manager.ask.replace_text("And payouts?"));
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.pages.manager.ask.text, "And payouts?",
        "a newer edit is not erased"
    );
    tap(&mut runtime, "manager-ask-send", &mut at);
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, "");
}

#[test]
fn a_paused_manager_takes_no_ask_and_keeps_the_draft() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({ "paused": true }))));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    runtime.update(|app, _| app.ask_manager());
    assert_eq!(told(&harness), Vec::<Value>::new());
    assert_eq!(runtime.state.pages.manager.ask.text, "Why is refunds slow?");
}

#[test]
fn a_draft_typed_for_one_projects_manager_is_not_sent_to_another() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.apply(snapshot(
        vec![
            project("pay", "Payments", Some(face(json!({})))),
            project(
                "led",
                "Ledger",
                Some(face(json!({ "terminal": "collie-manager-led" }))),
            ),
        ],
        json!([task("r1")]),
    ));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Payments only"));
    runtime.update(|app, tx| app.open_scope(Some(led()), tx));
    redraw(&mut runtime);
    runtime.update(|app, _| app.ask_manager());
    assert_eq!(told(&harness), Vec::<Value>::new());
}

#[test]
fn a_late_handover_for_the_project_left_does_not_blank_the_rail_of_the_one_entered() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.apply(snapshot(
        vec![
            project("pay", "Payments", Some(face(json!({})))),
            project(
                "led",
                "Ledger",
                Some(face(json!({ "terminal": "collie-manager-led" }))),
            ),
        ],
        json!([]),
    ));
    runtime.update(|app, tx| app.open_scope(Some(led()), tx));
    assert!(
        harness
            .fake
            .answer_newest("projectHandover", Ok(json!("Ledger closes Friday.")))
    );
    assert!(
        harness
            .fake
            .answer("projectHandover", Ok(json!("Payments ships Monday.")))
    );
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Ledger closes Friday."));
}

#[test]
fn the_rail_says_which_item_and_task_woke_the_manager_without_its_tab_open() {
    let harness = Harness::<App>::new();
    let woke = json!({ "at": "2026-12-09T11:56:00.000Z", "by": "news" });
    let mut runtime = scoped(
        &harness,
        Some(face(json!({ "state": "working", "woke": woke }))),
    );
    let wakes = json!([{ "at": "2026-12-09T11:56:00.000Z", "by": "news", "omitted": 0,
        "delivery": "read", "items": [{ "key": "k1", "run": "r1",
            "text": "a pending Choice", "at": "2026-12-09T11:55:00.000Z",
            "significance": "decision" }] }]);
    assert!(harness.fake.answer("manager", Ok(report(wakes))));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(
        &runtime,
        "Woken 4 minutes ago by a pending Choice on Task r1"
    ));
}

#[test]
fn the_rail_counts_tasks_waiting_on_you_from_every_machine() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    let mut waits = task("p1");
    waits["phase"] = json!("building");
    waits["needs"] = json!(true);
    runtime.state.apply(snapshot_on(PC, vec![], json!([waits])));
    redraw(&mut runtime);
    assert!(said(&runtime, "1 waiting on you"));
}

#[test]
fn a_card_on_another_machine_reaches_its_projects_manager_on_the_projects_machine() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime
        .state
        .apply(snapshot_on(PC, vec![], json!([task("p1")])));
    runtime.update(|app, _| app.send_card_to(&card_key("i-pc", "t-p1")));
    redraw(&mut runtime);
    assert!(path_of(&runtime, "send-to-manager-i-vm-pay").is_some());
    runtime.update(|app, _| app.send_to = None);
    runtime.update(|app, _| app.select_for_filing(&card_key("i-pc", "t-p1")));
    let mut at = 2000.0;
    tap(&mut runtime, "send-to-manager", &mut at);
    let told = told(&harness);
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["installation"], "i-vm");
    assert_eq!(told[0]["action"]["project"], "pay");
    assert_eq!(told[0]["action"]["words"], "mk-pc:t-p1");
}

#[test]
fn references_whose_manager_pane_fails_before_it_draws_are_told_to_the_manager_once() {
    let harness = Harness::<App>::new();
    let (client, _typed) = pane_core();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.go_to = Some(panes::opener(client, post));
    runtime.update(|app, _| app.select_for_filing(&card_key("i-vm", "t-r1")));
    let mut at = 2000.0;
    tap(&mut runtime, "send-to-manager", &mut at);
    let opened = runtime
        .state
        .manager
        .as_ref()
        .expect("its pane is attaching")
        .id;
    runtime.update(|app, _| app.pane_heard(opened, panes::Heard::Failed("gone".into())));
    runtime.update(|app, _| app.pane_heard(opened, panes::Heard::Closed));
    let told = told(&harness);
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["action"]["words"], "vm:t-r1");
}

#[test]
fn references_waiting_on_a_manager_pane_left_for_another_page_are_told_to_the_manager_once() {
    for page in [Page::Backlog, Page::Board] {
        let harness = Harness::<App>::new();
        let (client, _typed) = pane_core();
        let queued: Queued = Arc::default();
        let into = queued.clone();
        let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
        let mut runtime = scoped(&harness, Some(face(json!({}))));
        runtime.state.go_to = Some(panes::opener(client, post));
        runtime.update(|app, _| app.select_for_filing(&card_key("i-vm", "t-r1")));
        let mut at = 2000.0;
        tap(&mut runtime, "send-to-manager", &mut at);
        assert!(
            runtime.state.sending.is_some(),
            "waiting for the pane to draw"
        );
        runtime.update(|app, _| app.open_page(page));
        runtime.update(|app, _| app.open_page(Page::Manager));
        let told = told(&harness);
        assert_eq!(told.len(), 1, "{page:?}");
        assert_eq!(told[0]["action"]["words"], "vm:t-r1");
        assert!(runtime.state.sending.is_none(), "{page:?}");
    }
}

#[test]
fn a_tell_of_references_with_the_drafts_words_leaves_the_draft() {
    let harness = Harness::<App>::new();
    let (client, _typed) = pane_core();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.go_to = Some(panes::opener(client, post));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("vm:t-r1"));
    runtime.update(|app, _| app.select_for_filing(&card_key("i-vm", "t-r1")));
    let mut at = 2000.0;
    tap(&mut runtime, "send-to-manager", &mut at);
    runtime.update(|app, _| app.open_page(Page::Backlog));
    assert_eq!(told(&harness).len(), 1);
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, "vm:t-r1");
}

#[test]
fn sending_again_before_the_host_answers_tells_the_manager_once() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    tap(&mut runtime, "manager-ask-send", &mut at);
    runtime.update(|app, _| app.ask_manager());
    assert_eq!(told(&harness).len(), 1);
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, "");
}

#[test]
fn trying_a_failed_ask_again_holds_send_until_the_host_answers() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    harness
        .fake
        .answer("act", Err(CallError("Collie on vm is busy".into())));
    settle(&harness, &mut runtime);
    let failed = runtime.state.board.notices.last().unwrap().id;
    runtime.update(|app, _| app.try_again(failed));
    tap(&mut runtime, "manager-ask-send", &mut at);
    runtime.update(|app, _| app.ask_manager());
    assert_eq!(
        told(&harness).len(),
        2,
        "the first send and its Try again, nothing more"
    );
}

#[test]
fn an_answer_keeps_a_draft_typed_again_after_the_ask_was_sent() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    tap(&mut runtime, "manager-ask", &mut at);
    for key in [Key::End, Key::Text(" ".into())] {
        runtime.key(KeyEvent {
            key,
            mods: Mods::default(),
        });
    }
    redraw(&mut runtime);
    let typed = runtime.state.pages.manager.ask.text.clone();
    assert_eq!(typed.trim(), "Why is refunds slow?");
    assert_ne!(typed, "Why is refunds slow?");
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, typed);
}

#[test]
fn an_answer_to_an_ask_sent_before_leaving_keeps_the_same_words_typed_on_return() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.apply(snapshot(
        vec![
            project("pay", "Payments", Some(face(json!({})))),
            project(
                "led",
                "Ledger",
                Some(face(json!({ "terminal": "collie-manager-led" }))),
            ),
        ],
        json!([task("r1")]),
    ));
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    let mut at = 2000.0;
    tap(&mut runtime, "manager-ask-send", &mut at);
    runtime.update(|app, tx| app.open_scope(Some(led()), tx));
    runtime.update(|app, tx| app.open_scope(Some(pay()), tx));
    redraw(&mut runtime);
    runtime.update(|app, _| app.pages.manager.ask.replace_text("Why is refunds slow?"));
    harness.fake.answer("act", Ok(json!("Told.")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.pages.manager.ask.text, "Why is refunds slow?");
}

#[test]
fn the_compact_sidebar_draws_the_managers_glyph() {
    let harness = Harness::<App>::new();
    let runtime = scoped_at(&harness, Some(face(json!({ "state": "working" }))), 1180.0);
    assert!(path_of(&runtime, "manager-glyph-i-vm-pay").is_some());
}

#[test]
fn the_compact_sidebar_keeps_the_managers_glyph_clear_of_the_waiting_count() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped_at(&harness, Some(face(json!({ "state": "waiting" }))), 1180.0);
    let mut waits = task("r3");
    waits["phase"] = json!("building");
    waits["needs"] = json!(true);
    runtime.state.apply(snapshot(
        vec![project(
            "pay",
            "Payments",
            Some(face(json!({ "state": "waiting" }))),
        )],
        json!([waits]),
    ));
    redraw(&mut runtime);
    let rect = |key: &str| {
        runtime
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("no {key}"))
            .rect
    };
    let [gx, gy, gw, gh] = rect("manager-glyph-i-vm-pay");
    let [bx, by, bw, bh] = rect("project-i-vm-pay-badge");
    let [rx, ry, rw, rh] = rect("project-i-vm-pay");
    let apart = gx >= bx + bw || bx >= gx + gw || gy >= by + bh || by >= gy + gh;
    assert!(
        apart,
        "glyph {:?} under badge {:?}",
        [gx, gy, gw, gh],
        [bx, by, bw, bh]
    );
    assert!(
        gx >= rx && gy >= ry && gx + gw <= rx + rw && gy + gh <= ry + rh,
        "glyph {:?} inside its row {:?}",
        [gx, gy, gw, gh],
        [rx, ry, rw, rh]
    );
}

#[test]
fn the_sidebar_draws_each_served_states_glyph_and_none_without_a_manager() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, None);
    assert!(!said(&runtime, "Project Manager:"));
    for (state, word) in [
        ("asleep", "Asleep"),
        ("woken", "Woken"),
        ("working", "Working"),
        ("waiting", "Waiting on you"),
    ] {
        runtime.state.apply(snapshot(
            vec![project(
                "pay",
                "Payments",
                Some(face(json!({ "state": state }))),
            )],
            json!([]),
        ));
        runtime.update(|app, _| app.open_page(Page::Settings));
        runtime.invalidate();
        runtime.frame(1.0);
        assert!(
            path_of(&runtime, "manager-glyph-i-vm-pay").is_some(),
            "{state}"
        );
        assert!(
            said(&runtime, &format!("Project Manager: {word}")),
            "{state}"
        );
    }
}

#[test]
fn send_to_project_manager_on_two_selected_cards_sends_one_paste_of_both_references_with_no_enter()
{
    let harness = Harness::<App>::new();
    let (client, typed) = pane_core();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.go_to = Some(panes::opener(client, post));
    runtime.update(|app, _| {
        app.select_for_filing(&card_key("i-vm", "t-r1"));
        app.select_for_filing(&card_key("i-vm", "t-r2"));
    });
    let mut at = 2000.0;
    tap(&mut runtime, "send-to-manager", &mut at);
    settle(&harness, &mut runtime);
    until(&mut runtime, &queued, |app| {
        app.manager
            .as_ref()
            .is_some_and(|held| held.tab.link() == Link::Live)
    });
    until(&mut runtime, &queued, |_| !typed.lock().unwrap().is_empty());
    assert_eq!(runtime.state.nav.page, Page::Manager);
    assert_eq!(
        typed_after(&typed, 1),
        ["\x1b[200~vm:t-r1 vm:t-r2 \x1b[201~"]
    );
    assert_eq!(runtime.state.picking(), 0);
}

#[test]
fn send_to_lists_the_cards_project_manager_and_pastes_the_reference_into_its_pane() {
    let harness = Harness::<App>::new();
    let (client, typed) = pane_core();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let mut runtime = scoped(&harness, Some(face(json!({}))));
    runtime.state.go_to = Some(panes::opener(client, post));
    runtime.update(|app, _| app.send_card_to(&card_key("i-vm", "t-r1")));
    let mut at = 2000.0;
    tap(&mut runtime, "send-to-manager-i-vm-pay", &mut at);
    settle(&harness, &mut runtime);
    until(&mut runtime, &queued, |_| !typed.lock().unwrap().is_empty());
    assert_eq!(runtime.state.nav.page, Page::Manager);
    assert_eq!(typed_after(&typed, 1), ["\x1b[200~vm:t-r1 \x1b[201~"]);
}

#[test]
fn the_rail_follows_another_clients_override_while_the_manager_is_paused() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped(&harness, Some(face(json!({ "paused": true }))));
    runtime.frame(0.0);
    assert!(harness.fake.answer("manager", Ok(report(json!([])))));
    assert!(harness.fake.answer(
        "catalogues",
        Ok(json!([{
            "profile": "p-vm", "name": "vm", "problem": null,
            "catalogues": [{ "harness": "codex", "at": NOW, "entries": [{
                "model": "gpt-5.5", "label": "GPT", "efforts": ["medium"],
                "description": null, "defaultEffort": null, "hidden": false, "from": "harness"
            }] }]
        }])),
    ));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Harness: Claude Code"));
    let mut at = 2000.0;
    for (agent, model) in [("codex", "default"), ("codex/gpt-5.5", "gpt-5.5")] {
        let changed = face(json!({
            "paused": true, "overridden": true, "agentOverride": { "agent": agent }
        }));
        runtime.state.apply(snapshot(
            vec![project("pay", "Payments", Some(changed))],
            json!([]),
        ));
        tap(&mut runtime, "manager-model", &mut at);
        assert!(path_of(&runtime, "manager-model-menu-option-").is_none());
        let mut read = report(json!([]));
        read["agent"] = json!([{
            "harness": "codex", "model": model, "effort": "medium", "running": false
        }]);
        assert!(harness.fake.answer("manager", Ok(read)));
        settle(&harness, &mut runtime);
        redraw(&mut runtime);
        assert!(said(&runtime, "Harness: Codex"));
    }
    tap(&mut runtime, "manager-model", &mut at);
    tap(&mut runtime, "manager-model-menu-option-", &mut at);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ManagerSet", "project": "pay", "agent": "codex" })]
    );
}

#[test]
fn the_rail_only_offers_the_header_at_full_width_and_refreshes_after_a_pick() {
    let harness = Harness::<App>::new();
    let mut runtime = scoped_at(&harness, Some(face(json!({}))), 960.0);
    runtime.viewport = (960.0, 720.0);
    redraw(&mut runtime);
    assert!(path_of(&runtime, "manager-rail").is_some());
    assert!(path_of(&runtime, "manager-harness").is_none());
    assert!(harness.fake.asked_of("catalogues").is_empty());
    runtime.viewport = (1440.0, 900.0);
    redraw(&mut runtime);
    assert!(path_of(&runtime, "manager-rail/manager-header/manager-model").is_some());
    runtime.frame(0.0);
    assert_eq!(harness.fake.asked_of("catalogues").len(), 1);
    harness.fake.answer("manager", Ok(report(json!([]))));
    harness.fake.answer(
        "catalogues",
        Ok(json!([{
            "profile": "p-vm", "name": "vm", "problem": null,
            "catalogues": [{ "harness": "codex", "at": NOW, "entries": [] }]
        }])),
    );
    settle(&harness, &mut runtime);
    let mut at = 2000.0;
    tap(&mut runtime, "manager-harness", &mut at);
    tap(&mut runtime, "manager-harness-menu-item1", &mut at);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ManagerSet", "project": "pay", "agent": "codex", "effort": null })]
    );
    harness.fake.answer("act", Ok(json!("Saved.")));
    settle(&harness, &mut runtime);
    let mut read = report(json!([]));
    read["agent"] =
        json!([{ "harness": "codex", "model": "default", "effort": null, "running": true }]);
    assert!(harness.fake.answer("manager", Ok(read)));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Harness: Codex"));
    assert!(said(&runtime, "No effort listed"));
    tap(&mut runtime, "manager-effort", &mut at);
    assert!(path_of(&runtime, "manager-effort-menu-menu").is_none());
    assert_eq!(harness.fake.asked_of("catalogues").len(), 1);
}

#[test]
fn the_header_selects_start_at_the_left_content_edge_and_fit_the_tab_and_rail() {
    for (width, height) in [(960.0, 720.0), (1440.0, 900.0)] {
        let harness = Harness::<App>::new();
        let mut runtime = scoped_at(&harness, Some(face(json!({ "overridden": true }))), width);
        runtime.viewport = (width, height);
        redraw(&mut runtime);
        if width == 1440.0 {
            check_header(&runtime, "manager-rail");
        }
        let mut at = 2000.0;
        tap(&mut runtime, "project-tab-manager", &mut at);
        check_header(&runtime, "manager-page");
    }
}

fn check_header(runtime: &Runtime<App>, parent: &str) {
    let element = |key: &str| {
        runtime
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("no {key} in {parent}"))
    };
    let container = element(parent);
    let header = element("manager-header");
    let left = header.rect[0] + header.inset[0];
    assert_eq!(left, container.rect[0] + container.inset[0]);
    assert_eq!(element("manager-harness").rect[0], left);
    for key in [
        "manager-harness",
        "manager-model",
        "manager-effort",
        "manager-whose",
        "manager-default",
    ] {
        let [x, _, w, _] = element(key).rect;
        assert!(
            x >= left && w > 0.0 && x + w <= container.rect[0] + container.rect[2],
            "{key} in {parent}"
        );
    }
}
