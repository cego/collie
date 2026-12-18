//! The Open Project: each message the human sends from Desktop's chat carries the Project the
//! main window shows as it is sent, whichever chat the pane holds and wherever it is drawn.

use crate::support;

use collie_desktop_board::App;
use collie_desktop_board::board::model::Scope;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::shell::Page;
use collie_desktop_chat::chat;
use collie_desktop_chat::window::{self as chat_window, Alone};
use collie_desktop_protocol::generated::{FlockItem, ProjectId};
use rune::Runtime;
use rune::edit::TextEdit;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;
use support::{flock_app, runtime, settle};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../fixtures/chat");

fn project(id: &str, name: &str) -> Value {
    json!({ "installation": "i-vm", "id": id, "name": name, "starred": false,
        "archived": false, "tasks": 0.0, "needs": 0.0,
        "manager": { "terminal": format!("collie-manager-{id}"), "harness": "claude",
            "model": "opus", "effort": "high", "state": "asleep", "overridden": false,
            "held": 0.0, "paused": false } })
}

/// Payments and Ops on the vm, each with its Manager served, so the side pane keeps the Flock chat.
fn served(harness: &Harness<App>) -> Runtime<App> {
    let mut app = flock_app(harness);
    let item: FlockItem = serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": 1,
            "projects": [project("pay", "Payments"), project("ops", "Ops")] },
    }))
    .unwrap();
    app.apply(item);
    runtime(app)
}

fn scope(id: &str) -> Scope {
    Scope {
        installation: "i-vm".into(),
        id: id.into(),
    }
}

fn enter(runtime: &mut Runtime<App>, id: Option<&str>) {
    runtime.update(|app, tx| app.open_scope(id.map(scope), tx));
}

fn send(runtime: &mut Runtime<App>, words: &str) {
    runtime.update(|app, _| {
        app.chat.composer = TextEdit::new(words);
        chat::send(app, false);
    });
}

fn said(harness: &Harness<App>) -> Vec<Value> {
    harness.fake.asked_of("say")
}

/// The core streams a recorded turn to its end.
fn played(harness: &Harness<App>, runtime: &mut Runtime<App>, name: &str) {
    let recorded = std::fs::read_to_string(format!("{FIXTURES}/{name}.ndjson")).unwrap();
    for line in recorded.lines() {
        let line: Value = serde_json::from_str(line).unwrap();
        if let Some(event) = line.get("event") {
            harness.fake.push("say", Ok(event.clone()));
        }
    }
    settle(harness, runtime);
}

#[test]
fn a_message_sent_on_a_served_projects_board_carries_that_project() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    enter(&mut runtime, Some("pay"));
    assert_eq!(
        runtime.state.chat.key(),
        "",
        "the side pane keeps the Flock chat"
    );

    send(&mut runtime, "fix the flaky login test");
    assert_eq!(
        said(&harness)[0]["open"],
        json!({ "installation": "i-vm", "id": "pay" })
    );
}

#[test]
fn a_message_sent_from_a_projects_manager_or_task_record_carries_that_project() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    enter(&mut runtime, Some("pay"));
    runtime.update(|app, _| app.open_page(Page::Manager));
    send(&mut runtime, "from the manager");
    played(&harness, &mut runtime, "say-text");

    runtime.update(|app, _| app.open_page(Page::Board));
    runtime.update(|app, _| app.open_record("i-vm".into(), "r-1".into(), "vm".into(), None));
    send(&mut runtime, "from the record");

    let said = said(&harness);
    assert_eq!(said.len(), 2, "{said:?}");
    for one in said {
        assert_eq!(
            one["open"],
            json!({ "installation": "i-vm", "id": "pay" }),
            "{one}"
        );
    }
}

#[test]
fn a_message_sent_from_the_flock_board_carries_no_project() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    enter(&mut runtime, Some("pay"));
    enter(&mut runtime, None);
    send(&mut runtime, "what needs me?");
    let said = said(&harness);
    assert!(said[0].get("open").is_none(), "{}", said[0]);
}

#[test]
fn a_queued_message_keeps_the_project_it_was_written_in() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    enter(&mut runtime, Some("pay"));
    send(&mut runtime, "first");
    send(&mut runtime, "queued on payments");
    assert_eq!(said(&harness).len(), 1, "queued behind the reply");

    enter(&mut runtime, Some("ops"));
    played(&harness, &mut runtime, "say-text");
    let said_now = said(&harness);
    assert_eq!(said_now.len(), 2, "the queue sends it once the reply ends");
    assert_eq!(said_now[1]["text"], "queued on payments");
    assert_eq!(
        said_now[1]["open"],
        json!({ "installation": "i-vm", "id": "pay" })
    );

    played(&harness, &mut runtime, "say-text");
    send(&mut runtime, "written on ops");
    assert_eq!(
        said(&harness)[2]["open"],
        json!({ "installation": "i-vm", "id": "ops" })
    );
}

#[test]
fn a_failed_message_sent_again_keeps_the_project_it_was_written_in_after_the_transcript_reloads() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    enter(&mut runtime, Some("pay"));
    send(&mut runtime, "will fail");
    played(&harness, &mut runtime, "say-error");
    harness.fake.will_answer(
        "transcript",
        Ok(json!([{
            "id": "u1", "role": "user",
            "parts": [{ "type": "text", "content": "will fail" }],
        }])),
    );
    runtime.update(|app, _| chat::reload(app));
    settle(&harness, &mut runtime);
    enter(&mut runtime, Some("ops"));
    runtime.update(|app, _| chat::retry(app));
    let said = said(&harness);
    assert_eq!(said.len(), 2, "{said:?}");
    assert_eq!(
        said[1]["open"],
        json!({ "installation": "i-vm", "id": "pay" })
    );
}

fn played_on(harness: &Harness<Alone>, alone: &mut Alone, name: &str) {
    let recorded = std::fs::read_to_string(format!("{FIXTURES}/{name}.ndjson")).unwrap();
    for line in recorded.lines() {
        let line: Value = serde_json::from_str(line).unwrap();
        if let Some(event) = line.get("event") {
            harness.fake.push("say", Ok(event.clone()));
        }
    }
    harness.settle(alone);
}

#[test]
fn a_message_sent_from_the_popped_out_chat_carries_the_main_windows_project() {
    let harness = Harness::<App>::new();
    let mut runtime = served(&harness);
    let alone_core = Harness::<Alone>::new();
    let alone = Rc::new(RefCell::new(Alone::default()));
    {
        let mut window = alone.borrow_mut();
        let asks = alone_core.core.clone();
        window.request = Some(Box::new(move |tag, payload, done| {
            asks.request(
                tag,
                payload,
                move |a: &mut Alone, answer: Result<Value, CallError>| {
                    done(a, answer.map_err(|e| e.0))
                },
            )
        }));
        let streams = alone_core.core.clone();
        window.stream = Some(Box::new(move |tag, payload, mut each, ended| {
            streams.stream_until(
                tag,
                payload,
                move |a: &mut Alone, value: Result<Value, CallError>| {
                    each(a, value.map_err(|e| e.0))
                },
                ended,
            )
        }));
    }
    let popped = alone.clone();
    runtime.state.chat.pop = Some(Box::new(move |out| {
        if out {
            chat_window::opened(&mut popped.borrow_mut());
        }
    }));

    enter(&mut runtime, Some("pay"));
    let told = alone.clone();
    runtime.state.chat.tell_open_project = Some(Box::new(move |open| {
        told.borrow_mut().chat.open_project = open
    }));
    runtime.update(|app, _| chat::pop(app, true));
    assert_eq!(
        alone.borrow().chat.open_project,
        Some(ProjectId {
            installation: "i-vm".into(),
            id: "pay".into(),
        })
    );
    {
        let mut window = alone.borrow_mut();
        window.chat.composer = TextEdit::new("from its own window");
        chat::send(&mut *window, false);
        played_on(&alone_core, &mut window, "say-text");
    }

    enter(&mut runtime, Some("ops"));
    {
        let mut window = alone.borrow_mut();
        window.chat.composer = TextEdit::new("after moving to ops");
        chat::send(&mut *window, false);
    }

    let said = alone_core.fake.asked_of("say");
    assert_eq!(said.len(), 2, "{said:?}");
    assert_eq!(
        said[0]["open"],
        json!({ "installation": "i-vm", "id": "pay" })
    );
    assert_eq!(
        said[1]["open"],
        json!({ "installation": "i-vm", "id": "ops" })
    );
}
