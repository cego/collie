//! The Manager beside a Project's board: its rail in place of the Project chat, its state in
//! the sidebar, and references sent to it from the selection.

mod support;

use collie_desktop_board::App;
use collie_desktop_board::board::model::{Scope, card_key};
use collie_desktop_board::calls::Post;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::clock::epoch_ms;
use collie_desktop_board::shell::Page;
use collie_desktop_board::shell::panes;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::FlockItem;
use collie_desktop_terminal::view::Link;
use rune::{Env, Runtime};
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
    serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": tasks, "seq": 1, "projects": projects },
    }))
    .unwrap()
}

fn pay() -> Scope {
    Scope {
        installation: "i-vm".into(),
        id: "pay".into(),
    }
}

/// Payments' board on the vm, wide enough for the rail beside it.
fn scoped(harness: &Harness<App>, manager: Option<Value>) -> Runtime<App> {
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
    let mut runtime = Runtime::new(app, view, (1720.0, 1000.0), dark);
    runtime.frame(0.0);
    runtime.update(|app, tx| app.open_scope(Some(pay()), tx));
    runtime.invalidate();
    runtime.frame(1.0);
    runtime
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
    assert_eq!(runtime.state.pages.manager.ask.text, "");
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
