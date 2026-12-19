//! Driving a page through the fake core: tapping by key, settling answers, reading what is said.

#![allow(dead_code)]

pub mod clock;
pub mod flow_scenes;
pub mod pane;

use clock::FrameAt;
use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::FlockItem;
use rune::{Env, Runtime};
use serde_json::json;

pub fn runtime(app: App) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 860.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

/// The element keyed by the last part of `key`, inside elements keyed by the parts before it.
pub fn path_of(runtime: &Runtime<App>, key: &str) -> Option<String> {
    let parts: Vec<&str> = key.split('/').collect();
    runtime.elements().into_iter().map(|e| e.path).find(|path| {
        let mut segments = path.split('/');
        path.ends_with(&format!("/{}", parts[parts.len() - 1]))
            && parts.iter().all(|part| segments.any(|s| s == *part))
    })
}

/// What the core answered, and anything a test set by hand, drawn on the next frame.
pub fn settle(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    harness.settle(&mut runtime.state);
    runtime.invalidate();
}

pub fn tap(runtime: &mut Runtime<App>, key: &str, at: &mut f64) {
    runtime.invalidate();
    runtime.frame_at(*at);
    let path = path_of(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    let (x, y) = runtime.find(&path).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame_at(*at + 16.0);
    runtime.pointer_down(x, y);
    runtime.frame_at(*at + 50.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(*at + 100.0);
    *at += 600.0;
}

/// Panics unless every line said inside the element keyed `key` starts near that element's left edge.
pub fn says_from_its_left(runtime: &Runtime<App>, key: &str) {
    let path = path_of(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    let elements = runtime.elements();
    let left = elements.iter().find(|e| e.path == path).unwrap().rect[0];
    let inside = format!("{path}/");
    let lines: Vec<_> = elements
        .iter()
        .filter(|e| e.path.starts_with(&inside) && e.text.is_some())
        .collect();
    assert!(!lines.is_empty(), "{key} says nothing");
    for line in lines {
        assert!(
            line.rect[0] - left <= 60.0,
            "{key} starts {:?} at {}, past its left edge at {left}",
            line.text,
            line.rect[0]
        );
    }
}

pub fn said(runtime: &Runtime<App>, text: &str) -> bool {
    runtime.elements().iter().any(|e| {
        e.text.as_deref().is_some_and(|t| t.contains(text))
            || e.label.as_deref().is_some_and(|l| l.contains(text))
    })
}

/// Taps the element whose accessible label is `label`.
pub fn tap_label(runtime: &mut Runtime<App>, label: &str, at: &mut f64) {
    runtime.invalidate();
    runtime.frame_at(*at);
    let path = runtime
        .elements()
        .into_iter()
        .find(|e| e.label.as_deref() == Some(label))
        .map(|e| e.path)
        .unwrap_or_else(|| panic!("nothing labelled {label}"));
    tap(runtime, &path, at);
}

/// An App on the fake core with two live Machines: this computer `mk-pc` (`local`, `i-pc`)
/// and `vm` (`p-vm`, `i-vm`), both on Collie 0.35.0.
pub fn flock_app(harness: &Harness<App>) -> App {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    let items = [
        json!({ "_tag": "Routed", "machine": { "profile": "local", "name": "mk-pc" } }),
        json!({ "_tag": "Routed", "machine": { "profile": "p-vm", "name": "vm", "target": "mk@vm" } }),
        snapshot("i-pc", "local", "mk-pc"),
        snapshot("i-vm", "p-vm", "vm"),
    ];
    for one in items {
        let one: FlockItem = serde_json::from_value(one).unwrap();
        app.apply(one.clone());
        app.pages.machines.heard(&one);
    }
    app
}

fn snapshot(installation: &str, profile: &str, name: &str) -> serde_json::Value {
    json!({
        "machine": { "installation": installation, "profile": profile, "name": name },
        "message": { "_tag": "Snapshot", "installation": installation, "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": 0 },
    })
}

/// Whether Desktop's core takes `key` for a staged transfer, by `stageAttachment`'s own rule
/// in `desktop/src/bun/attachments.ts`: `/^[\w-]+$/`.
pub fn core_takes_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// One Machine with Payments and Ledger: Nightly works for no Project, Refunds works for
/// Payments, and Payout waits on the human there.
pub fn busy_board() -> App {
    let task = |id: &str, name: &str, state: &str, project: Option<&str>| {
        json!({
            "id": id, "name": name, "project": "content", "state": state, "steps": [],
            "sentence": "", "age": "5m", "drift": null, "held": null, "heldBy": null,
            "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
            "disposition": null, "landed": false, "ended": null, "mrState": null,
            "planReady": false, "offer": null, "run": format!("r-{id}"),
            "runs": [format!("r-{id}")], "at": 1.0,
            "projectId": project.map(|id| json!({"installation": "inst-pc", "id": id})),
            "phase": "building", "needs": state == "blocked",
        })
    };
    let project = |id: &str, name: &str| {
        json!({"installation": "inst-pc", "id": id, "name": name, "starred": false,
            "archived": false, "tasks": 0.0, "needs": 0.0})
    };
    let snapshot = json!({
        "machine": {"installation": "inst-pc", "profile": "local", "name": "mk-pc"},
        "message": {"_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0",
            "protocol": 7, "files": true, "herds": [{"id": "h1"}],
            "projects": [project("payments", "Payments"), project("ledger", "Ledger")],
            "tasks": [
                task("t-1", "Nightly", "active", None),
                task("t-2", "Refunds", "active", Some("payments")),
                task("t-3", "Payout", "blocked", Some("payments")),
            ],
            "seq": 1}
    });
    let mut board = App::default();
    board.apply(serde_json::from_value(snapshot).unwrap());
    board
}
