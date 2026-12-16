//! Go to pane as the human meets it in the record: which pane is asked for, what the Terminal
//! tab says while the pane connects, fails, ends or is not there, and how it looks on the app.
//! The pane's events are the ones Desktop's core sends (`openTerminal` in
//! `desktop/src/bun/terminal.ts`); nothing here reaches a real pane.

use crate::support;

use collie_desktop_board::board::model::Scope;
use collie_desktop_board::calls::Post;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::shell::panes::{self, Heard, Side};
use collie_desktop_board::{App, view};
use collie_desktop_protocol::client::RpcError;
use collie_desktop_protocol::generated::{
    ActionFailed, ActionFailedTag, TerminalEvent, TerminalPayload,
};
use collie_desktop_terminal::view::{Link, Tab};
use rune::{Env, Runtime};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::clock::FrameAt;
use support::pane::{Queued, Released, Typed, pane_core_released, typed_after, until};
use support::{path_of, said, settle, tap};

const RUN: &str = "run-1.implement";
/// The working agent's own Run, one under the card's.
const CHILD: &str = "run-1.implement.implement-.--front-door";

fn task(agents: Value) -> Value {
    json!({
        "id": "t1", "name": "Front door", "project": "content", "state": "active", "steps": [],
        "sentence": "Front door is under way.", "age": "5m", "drift": null, "held": null,
        "heldBy": null, "decision": null, "agents": agents, "children": [], "mr": null,
        "branch": null, "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": RUN, "runs": [RUN, "run-1"], "at": 0.0,
    })
}

fn snapshot(agents: Value) -> Value {
    json!({"machine": {"installation": "i-vm", "profile": "p-vm", "name": "vm-mk"},
        "message": {"_tag": "Snapshot", "installation": "i-vm", "build": "0.118.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": [task(agents)],
        "seq": 1}})
}

fn agents(builder: &str) -> Value {
    json!([
        {"name": "run-1-grill-r1", "role": "planner", "status": "done", "now": null, "run": "run-1"},
        {"name": "run-1-imp-build-r1", "role": "implementer", "status": builder, "now": null,
            "run": CHILD},
    ])
}

type Asked = Arc<Mutex<Vec<TerminalPayload>>>;

/// An app on the fake core whose card's builder is `builder`, recording each pane asked for.
fn app(harness: &Harness<App>, builder: &str) -> (App, Asked) {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.apply(serde_json::from_value(snapshot(agents(builder))).unwrap());
    let asked: Asked = Arc::default();
    let said = asked.clone();
    app.go_to = Some(Box::new(move |payload, machine, _| {
        said.lock().unwrap().push(payload);
        Tab::new(None, machine, 100, 30)
    }));
    (app, asked)
}

fn runtime(app: App, dark: bool) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 860.0),
        Env {
            system_dark: dark,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime
}

fn event(value: Value) -> TerminalEvent {
    serde_json::from_value(value).unwrap()
}

fn opened() -> TerminalEvent {
    event(
        json!({"_tag": "Opened", "at": {"session": null, "workspace": "Front door",
        "tab": "build", "pane": "wTJ:p1", "agent": "run-1-imp-build-r1"}}),
    )
}

/// A frame of the pane: a prompt, with the cursor after it.
fn frame(bytes: &[u8]) -> TerminalEvent {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.encode(bytes);
    event(json!({"_tag": "Frame", "bytes": bytes}))
}

/// What the core's stream says, applied to the open terminal and drawn.
fn hear(runtime: &mut Runtime<App>, shown: TerminalEvent, at: f64) {
    runtime.update(move |app, _| app.terminal.as_mut().unwrap().shown(shown));
    runtime.frame(at);
}

fn keys(runtime: &Runtime<App>) -> Vec<String> {
    runtime
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.key)
        .collect()
}

fn element(runtime: &Runtime<App>, key: &str) -> Option<rune::ElementInfo> {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
}

fn go_to_pane(runtime: &mut Runtime<App>) {
    runtime.update(|app, _| app.go_to_pane("i-vm".into(), RUN.into(), "vm-mk".into()));
    runtime.frame(0.1);
}

#[test]
fn the_task_chat_frames_menu_copies_the_attach_command_the_host_answered() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    runtime.update(|app, _| {
        app.open_placed("i-vm".into(), RUN.into(), "vm-mk".into(), "t1".into());
        app.chat_about_task();
    });
    let attach = "hc attach vm-mk/t1-chat";
    harness.fake.answer(
        "taskChat",
        Ok(
            json!({"_tag": "Opened", "chat": {"terminal": "t1-chat", "harness": "claude",
            "model": "opus", "attach": attach}}),
        ),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        asked
            .lock()
            .unwrap()
            .last()
            .and_then(|p| p.terminal.clone()),
        Some("t1-chat".to_string())
    );
    let clipboard = rune::clipboard::memory();
    clipboard.set_text("what was copied before");
    runtime.use_clipboard(&clipboard);
    let mut at = 1.0;
    tap(&mut runtime, "pane-shown/pane-menu", &mut at);
    support::tap_label(&mut runtime, "Copy attach command", &mut at);
    assert_eq!(
        clipboard.text().as_deref().map(String::as_str),
        Some(attach)
    );
}

#[test]
fn the_agent_at_work_is_asked_for_under_its_own_run_not_the_cards() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(
        (asked[0].run_id.as_deref(), asked[0].agent.as_deref()),
        (Some(CHILD), Some("run-1-imp-build-r1"))
    );
}

#[test]
fn an_agent_starting_or_stopping_work_leaves_the_pane_shown_where_it_is() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    for (at, status) in [(0.3, "idle"), (0.4, "working"), (0.5, "blocked")] {
        runtime.update(move |app, _| {
            app.apply(serde_json::from_value(snapshot(agents(status))).unwrap());
            // As each record the host sends does.
            app.show_tab("terminal");
        });
        runtime.frame(at);
    }
    assert_eq!(asked.lock().unwrap().len(), 1, "the pane was opened again");
}

#[test]
fn a_pane_still_connecting_says_so_and_draws_no_live_cursor() {
    let harness = Harness::new();
    let (app, _) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    runtime.frame(0.5);
    let shown = keys(&runtime);
    assert!(said(&runtime, "Connecting to the pane"), "{shown:?}");
    assert!(!shown.iter().any(|k| k == "terminal-cursor"), "{shown:?}");
}

#[test]
fn a_pane_that_cannot_connect_says_so_plainly_and_connects_again() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    runtime.update(|app, _| {
        app.terminal
            .as_mut()
            .unwrap()
            .failed(RpcError::Failed(ActionFailed {
                tag: ActionFailedTag::ActionFailed,
                reason: "that Machine is not connected".into(),
                request: None,
                step: None,
                refused: None,
            }))
    });
    runtime.frame(0.2);
    assert!(said(
        &runtime,
        "Couldn't connect to the pane of run-1-imp-build-r1: that Machine is not connected"
    ));
    assert!(said(&runtime, "Pane: Not connected"));
    assert!(!keys(&runtime).iter().any(|k| k == "terminal-cursor"));
    let mut at = 1.0;
    tap(&mut runtime, "terminal-reconnect", &mut at);
    assert_eq!(asked.lock().unwrap().len(), 2, "Reconnect opened no pane");
    assert!(said(&runtime, "Connecting to the pane"));
}

#[test]
fn a_pane_that_ended_says_it_disconnected_dims_what_it_drew_and_connects_again() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    hear(&mut runtime, frame(b"$ "), 0.3);
    assert!(
        !keys(&runtime).iter().any(|k| k == "terminal-link"),
        "a live pane says more than its agent's status"
    );
    hear(
        &mut runtime,
        event(json!({"_tag": "Ended", "reason": "the connection to vm-mk dropped"})),
        0.4,
    );
    runtime.frame(1.0);
    assert!(said(
        &runtime,
        "The pane of run-1-imp-build-r1 disconnected: the connection to vm-mk dropped"
    ));
    assert!(said(&runtime, "Pane: Disconnected"));
    assert!(!keys(&runtime).iter().any(|k| k == "terminal-cursor"));
    let grid = element(&runtime, "terminal-grid").unwrap();
    assert!(grid.opacity < 0.6, "{}", grid.opacity);
    let mut at = 2.0;
    tap(&mut runtime, "terminal-reconnect", &mut at);
    assert_eq!(asked.lock().unwrap().len(), 2);
}

#[test]
fn a_pane_that_ended_names_its_agent_and_reconnects_to_it_never_to_the_one_now_at_work() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    // The builder is gone from the board and the planner is at work again.
    runtime.update(|app, _| {
        app.apply(
            serde_json::from_value(snapshot(json!([{"name": "run-1-grill-r1",
                "role": "planner", "status": "working", "now": null, "run": "run-1"}])))
            .unwrap(),
        );
        app.show_tab("terminal");
    });
    hear(
        &mut runtime,
        event(json!({"_tag": "Ended", "reason": "the agent exited"})),
        0.3,
    );
    runtime.frame(1.0);
    assert!(said(
        &runtime,
        "The pane of run-1-imp-build-r1 disconnected: the agent exited"
    ));
    let shown = keys(&runtime);
    assert!(
        shown.iter().any(|k| k == "agent-run-1-imp-build-r1"),
        "the ended pane lost its tab: {shown:?}"
    );
    assert!(shown.iter().any(|k| k == "agent-run-1-grill-r1"));
    let mut at = 2.0;
    tap(&mut runtime, "terminal-reconnect", &mut at);
    let agent = |asked: &Asked| asked.lock().unwrap().last().unwrap().agent.clone();
    assert_eq!(agent(&asked).as_deref(), Some("run-1-imp-build-r1"));
    tap(&mut runtime, "agent-run-1-grill-r1", &mut at);
    assert_eq!(
        agent(&asked).as_deref(),
        Some("run-1-grill-r1"),
        "only an explicit choice moves to another agent"
    );
}

#[test]
fn selecting_another_project_gives_the_pane_back_and_keeps_its_late_frames_out() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    let left = runtime.state.opened;
    runtime.update(|app, tx| {
        let mut ledger = snapshot(agents("working"));
        ledger["message"]["projects"] = json!([{"installation": "i-vm", "id": "p-ledger",
            "name": "Ledger", "starred": false, "archived": false, "tasks": 0, "needs": 0}]);
        app.apply(serde_json::from_value(ledger).unwrap());
        app.open_scope(
            Some(Scope {
                installation: "i-vm".into(),
                id: "p-ledger".into(),
            }),
            tx,
        );
    });
    runtime.frame(0.3);
    assert!(runtime.state.terminal.is_none(), "the pane is still held");
    assert!(
        runtime.state.record.open.is_none(),
        "the record of the Project left is still shown"
    );
    assert_eq!(runtime.state.title(), "Ledger");
    go_to_pane(&mut runtime);
    runtime.update(move |app, _| {
        let late = event(json!({"_tag": "Opened", "at": {"session": null,
            "workspace": "Front door", "tab": "plan", "pane": "wTJ:p0",
            "agent": "run-1-grill-r1"}}));
        app.pane_heard(left, Heard::Event(late));
    });
    runtime.frame(0.4);
    assert_eq!(
        runtime.state.terminal.as_ref().unwrap().agent.as_deref(),
        Some("run-1-imp-build-r1"),
        "a frame of the pane left reached the one shown"
    );
    assert_eq!(asked.lock().unwrap().len(), 2);
}

fn lost(at: f64) -> collie_desktop_protocol::generated::FlockItem {
    serde_json::from_value(
        json!({"_tag": "Lost", "machine": {"profile": "p-vm", "name": "vm-mk"},
        "state": "unreachable", "reason": "gone", "at": at}),
    )
    .unwrap()
}

#[test]
fn losing_the_machine_names_the_pane_and_reattaches_the_same_agent_when_it_returns() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    hear(&mut runtime, frame(b"$ "), 0.3);
    let left = runtime.state.opened;
    runtime.update(|app, _| app.apply(lost(1_789_560_000_000.0)));
    hear(
        &mut runtime,
        event(json!({"_tag": "Ended", "reason": "the connection to vm-mk dropped"})),
        0.4,
    );
    runtime.frame(1.0);
    assert!(said(
        &runtime,
        "The pane of run-1-imp-build-r1 disconnected: the connection to vm-mk dropped"
    ));
    assert!(said(&runtime, "Out of reach · last drawn, as of "));
    assert!(said(
        &runtime,
        "vm-mk is out of reach; this is what the pane of run-1-imp-build-r1 last drew, as of "
    ));
    let shown = keys(&runtime);
    assert!(shown.iter().any(|k| k == "terminal-reconnect"), "{shown:?}");
    assert!(
        shown.iter().any(|k| k == "agent-run-1-grill-r1"),
        "no explicit alternate: {shown:?}"
    );
    assert_eq!(asked.lock().unwrap().len(), 1);
    // It returns with the planner at work: the pane still reattaches the builder.
    runtime.update(|app, _| {
        app.apply(
            serde_json::from_value(snapshot(json!([
                {"name": "run-1-grill-r1", "role": "planner", "status": "working", "now": null,
                    "run": "run-1"},
                {"name": "run-1-imp-build-r1", "role": "implementer", "status": "idle",
                    "now": null, "run": CHILD}])))
            .unwrap(),
        );
    });
    runtime.frame(1.5);
    let asked = asked.lock().unwrap().clone();
    assert_eq!(
        asked.len(),
        2,
        "the returned route did not reattach the pane"
    );
    assert_eq!(
        (asked[1].run_id.as_deref(), asked[1].agent.as_deref()),
        (Some(CHILD), Some("run-1-imp-build-r1"))
    );
    assert!(!said(&runtime, "Out of reach"));
    runtime.update(move |app, _| {
        let late = event(json!({"_tag": "Opened", "at": {"session": null,
            "workspace": "Front door", "tab": "plan", "pane": "wTJ:p0",
            "agent": "run-1-grill-r1"}}));
        app.pane_heard(left, Heard::Event(late));
    });
    assert_eq!(
        runtime.state.terminal.as_ref().unwrap().agent.as_deref(),
        Some("run-1-imp-build-r1"),
        "a late frame of the lost pane reached the reattached one"
    );
}

#[test]
fn a_pane_still_live_when_its_machine_returns_is_left_attached() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    runtime.update(|app, _| app.apply(lost(1_789_560_000_000.0)));
    runtime
        .update(|app, _| app.apply(serde_json::from_value(snapshot(agents("working"))).unwrap()));
    runtime.frame(0.5);
    assert_eq!(asked.lock().unwrap().len(), 1, "a live pane was reattached");
}

#[test]
fn a_run_with_no_pane_says_so_and_offers_no_way_out_to_herdr() {
    let harness = Harness::new();
    let (app, _) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(
        &mut runtime,
        event(
            json!({"_tag": "NoPane", "at": {"session": null, "workspace": "Front door",
            "tab": null}}),
        ),
        0.2,
    );
    assert!(said(
        &runtime,
        "This Run has no live agent's pane to show here."
    ));
    assert!(!keys(&runtime).iter().any(|k| k == "terminal-cursor"));
    assert!(!keys(&runtime).iter().any(|k| k == "open-in-herdr"));
    assert!(!said(&runtime, "Open in herdr"), "herdr is not offered");
}

#[test]
fn leaving_the_terminal_tab_gives_the_pane_back_and_coming_back_opens_it_again() {
    let harness = Harness::new();
    let (app, asked) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    runtime.update(|app, _| app.show_tab("log"));
    runtime.frame(0.2);
    assert!(runtime.state.terminal.is_none(), "the pane is still held");
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(0.3);
    assert!(runtime.state.terminal.is_some());
    assert_eq!(asked.lock().unwrap().len(), 2);
}

#[test]
fn the_pane_sits_on_the_records_own_surface_in_light_and_dark() {
    for dark in [false, true] {
        let harness = Harness::new();
        let (app, _) = app(&harness, "working");
        let mut runtime = runtime(app, dark);
        go_to_pane(&mut runtime);
        hear(&mut runtime, opened(), 0.2);
        hear(&mut runtime, frame(b"$ ls"), 0.3);
        let kit = collie_desktop_theme::kit(dark);
        let surface = kit.c.bg_base.hex()[..7].to_string();
        let ink = kit.c.text_base.hex()[..7].to_string();
        let drawn = runtime.state.terminal.as_ref().unwrap().frame();
        let hex = |rgb: collie_desktop_terminal::vt::Rgb| {
            format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2)
        };
        assert_eq!(
            (hex(drawn.bg), hex(drawn.fg)),
            (surface, ink),
            "dark {dark}"
        );
    }
}

#[test]
fn what_the_pane_draws_lands_at_once_with_no_motion() {
    let harness = Harness::new();
    let (app, _) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    hear(&mut runtime, frame(b"$ "), 0.3);
    runtime.frame(1.0);
    // The cursor jumps ten rows down, as output does; the next frame draws it there.
    hear(&mut runtime, frame(b"\x1b[12;30H"), 1.016);
    let cursor = element(&runtime, "terminal-cursor").unwrap();
    assert_eq!(cursor.rect, cursor.target, "the cursor glides");
    let grid = element(&runtime, "terminal-grid").unwrap();
    assert_eq!((grid.rect, grid.opacity), (grid.target, 1.0));
}

#[test]
fn opening_a_pane_shows_its_terminal_at_once() {
    let harness = Harness::new();
    let (app, _) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    runtime.update(|app, _| {
        let tab = app.terminal.as_mut().unwrap();
        tab.shown(opened());
        tab.shown(frame(b"$ "));
    });
    // The first frame after the gesture.
    runtime.frame(0.116);
    let tab = element(&runtime, "terminal-tab").unwrap();
    let grid = element(&runtime, "terminal-grid").unwrap();
    assert_eq!((tab.opacity, grid.opacity), (1.0, 1.0));
}

#[test]
fn keys_typed_after_go_to_pane_reach_the_pane_without_a_click_but_tab_still_moves_focus() {
    let harness = Harness::new();
    let (app, _) = app(&harness, "working");
    let mut runtime = runtime(app, true);
    // As `main` gives the window its keys.
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    go_to_pane(&mut runtime);
    hear(&mut runtime, opened(), 0.2);
    let press = |runtime: &mut Runtime<App>, key: rune::Key| {
        runtime.key(rune::KeyEvent {
            key,
            mods: rune::Mods::default(),
        });
        runtime.frame(0.3);
    };
    press(&mut runtime, rune::Key::Text("y".into()));
    let keyed = runtime.state.terminal.as_ref().unwrap().keyed_at.get();
    assert!(
        keyed.is_some(),
        "a key typed on the shown pane went nowhere"
    );
    let before = runtime.accessibility_json().to_string();
    assert!(
        !before.contains("\"focused\""),
        "something had focus already"
    );
    press(&mut runtime, rune::Key::Tab);
    let focused = runtime.accessibility_json().to_string();
    assert!(focused.contains("\"focused\""), "Tab moved focus nowhere");
}

/// The board on a core whose pane keeps what it is sent, with the window's keys as `main` gives
/// them, counting each pane asked for.
fn live_board(harness: &Harness<App>) -> (Runtime<App>, Queued, Typed, Arc<Mutex<usize>>) {
    let (runtime, queued, typed, asked, _) = live_board_released(harness);
    (runtime, queued, typed, asked)
}

/// `live_board`, counting each pane given back.
fn live_board_released(
    harness: &Harness<App>,
) -> (Runtime<App>, Queued, Typed, Arc<Mutex<usize>>, Released) {
    let (client, typed, released) = pane_core_released();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: Post<App> = Arc::new(move |change| into.lock().unwrap().push(change));
    let open = panes::opener(client, post);
    let asked: Arc<Mutex<usize>> = Arc::default();
    let count = asked.clone();
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.apply(serde_json::from_value(snapshot(agents("working"))).unwrap());
    app.go_to = Some(Box::new(move |payload, machine, opened| {
        *count.lock().unwrap() += 1;
        open(payload, machine, opened)
    }));
    let mut runtime = runtime(app, true);
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    (runtime, queued, typed, asked, released)
}

fn pane_live(app: &App) -> bool {
    app.terminal
        .as_ref()
        .is_some_and(|t| t.link() == Link::Live)
}

fn nodes(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(nodes(child));
    }
    found
}

/// The key, else the name, of the control that has focus.
fn focused(runtime: &Runtime<App>) -> Option<String> {
    let tree = runtime.accessibility_json();
    nodes(&tree)
        .into_iter()
        .find(|n| {
            n["states"]
                .as_array()
                .is_some_and(|states| states.iter().any(|s| s == "focused"))
        })
        .map(|n| {
            n["key"]
                .as_str()
                .or(n["name"].as_str())
                .unwrap_or_default()
                .to_string()
        })
}

fn press_key(runtime: &mut Runtime<App>, key: rune::Key, at: &mut f64) {
    runtime.key(rune::KeyEvent {
        key,
        mods: rune::Mods::default(),
    });
    runtime.frame_at(*at);
    *at += 100.0;
}

fn type_text(runtime: &mut Runtime<App>, text: &str, at: &mut f64) {
    for c in text.chars() {
        press_key(runtime, rune::Key::Text(c.to_string()), at);
    }
}

/// What stays put while the pane takes keys: the Flock chat, the page, the record's tab.
fn surroundings(app: &App) -> (bool, collie_desktop_board::shell::Page, String) {
    (app.nav.chat.is_open(), app.nav.page, app.record_tab())
}

/// Types `a b` on the shown pane and holds that it reached the pane, and only the pane.
fn space_reaches_the_pane(
    runtime: &mut Runtime<App>,
    typed: &Typed,
    asked: &Arc<Mutex<usize>>,
    at: &mut f64,
) {
    assert_eq!(
        focused(runtime),
        None,
        "a control kept focus after Go to pane"
    );
    let before = surroundings(&runtime.state);
    type_text(runtime, "a b", at);
    assert_eq!(typed_after(typed, 3), ["a", " ", "b"]);
    assert_eq!(surroundings(&runtime.state), before);
    assert!(runtime.state.board.menu.is_none(), "a card's menu opened");
    assert_eq!(*asked.lock().unwrap(), 1, "the pane was asked for again");
}

#[test]
fn a_space_typed_after_clicking_go_to_pane_reaches_the_pane_and_presses_nothing() {
    let harness = Harness::new();
    let (mut runtime, queued, typed, asked) = live_board(&harness);
    let mut at = 10.0;
    tap(&mut runtime, "card-t1-primary", &mut at);
    until(&mut runtime, &queued, pane_live);
    space_reaches_the_pane(&mut runtime, &typed, &asked, &mut at);

    while focused(&runtime).as_deref() != Some("nav-settings") {
        assert!(at < 5000.0, "Tab never reached Settings");
        press_key(&mut runtime, rune::Key::Tab, &mut at);
    }
    press_key(&mut runtime, rune::Key::Text(" ".into()), &mut at);
    assert_eq!(
        runtime.state.nav.page,
        collie_desktop_board::shell::Page::Settings,
        "Space did not press the button Tab moved to"
    );
    // The pane's own key, sent after the Space, marks when everything before it has arrived.
    let tab = runtime.state.terminal.as_mut().unwrap();
    tab.key(&rune::KeyEvent {
        key: rune::Key::Text("z".into()),
        mods: rune::Mods::default(),
    });
    assert_eq!(typed_after(&typed, 4), ["a", " ", "b", "z"]);
}

#[test]
fn ctrl_k_typed_after_go_to_pane_reaches_the_pane_and_opens_no_switcher() {
    let harness = Harness::new();
    let (mut runtime, queued, typed, _) = live_board(&harness);
    let mut at = 10.0;
    tap(&mut runtime, "card-t1-primary", &mut at);
    until(&mut runtime, &queued, pane_live);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Command('k'),
        mods: rune::Mods {
            ctrl: true,
            cmd: true,
            ..rune::Mods::default()
        },
    });
    runtime.frame_at(at);
    assert!(
        runtime.state.nav.switcher.is_none(),
        "Ctrl K opened the switcher"
    );
    assert_eq!(typed_after(&typed, 1), ["\u{b}"]);
}

/// Regression cover only: the menu hands focus back to its trigger, which leaves with the board,
/// so this passed before the fix too.
#[test]
fn a_space_typed_after_go_to_pane_from_a_cards_menu_reaches_the_pane() {
    let harness = Harness::new();
    let (mut runtime, queued, typed, asked) = live_board(&harness);
    let mut at = 10.0;
    tap(&mut runtime, "card-t1-menu", &mut at);
    let tree = runtime.accessibility_json();
    let item = nodes(&tree)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == "Go to its terminals")
        .and_then(|n| n["key"].as_str().map(String::from))
        .unwrap_or_else(|| panic!("no Go to its terminals in the menu: {tree:#}"));
    tap(&mut runtime, &item, &mut at);
    until(&mut runtime, &queued, pane_live);
    space_reaches_the_pane(&mut runtime, &typed, &asked, &mut at);
}

fn press_shifted(runtime: &mut Runtime<App>, key: rune::Key, at: &mut f64) {
    runtime.key(rune::KeyEvent {
        key,
        mods: rune::Mods {
            shift: true,
            ..rune::Mods::default()
        },
    });
    runtime.frame_at(*at);
    *at += 100.0;
}

/// Presses `key` until `target` has focus, at most `most` times.
fn focus_by(runtime: &mut Runtime<App>, key: rune::Key, shift: bool, target: &str, at: &mut f64) {
    let mut stops = Vec::new();
    for _ in 0..40 {
        if focused(runtime).as_deref() == Some(target) {
            return;
        }
        if shift {
            press_shifted(runtime, key.clone(), at);
        } else {
            press_key(runtime, key.clone(), at);
        }
        stops.push(focused(runtime).unwrap_or_default());
    }
    panic!("{target} was never focused: {stops:?}");
}

fn has_state(node: &Value, state: &str) -> bool {
    node["states"]
        .as_array()
        .is_some_and(|states| states.iter().any(|s| s == state))
}

/// 05e: at 320 points of record content a pane still says whose it is and where its input
/// goes, the keyboard reaches both and leaves the pane, and Back returns to the agent's
/// button on the Overview, giving the pane back once.
#[test]
fn at_320_points_the_pane_names_its_agent_and_place_and_back_returns_to_the_button_that_opened_it()
{
    let harness = Harness::new();
    let (mut runtime, queued, typed, asked, released) = live_board_released(&harness);
    let mut at = 10.0;
    runtime.state.nav.chat.set_open(false);
    runtime.frame_at(at);
    tap(&mut runtime, "card-t1-name", &mut at);
    tap(&mut runtime, "fold-agents", &mut at);
    tap(&mut runtime, "overview-agent-run-1-imp-build-r1", &mut at);
    until(&mut runtime, &queued, pane_live);
    let wide = element(&runtime, "pane-machine")
        .expect("where the pane is")
        .rect[2];
    tap(&mut runtime, "back", &mut at);
    assert_eq!(runtime.state.record_tab(), "overview", "Back left the Task");
    assert_eq!(
        focused(&runtime).as_deref(),
        Some("overview-agent-run-1-imp-build-r1")
    );

    runtime.state.nav.rail = Some(false);
    runtime.set_viewport((592.0, 860.0), 1.0);
    runtime.frame_at(at);
    at += 100.0;
    let record = element(&runtime, "record").unwrap().rect;
    assert_eq!(record[2] - 40.0, 320.0, "the record's content is 320 wide");
    press_key(&mut runtime, rune::Key::Text(" ".into()), &mut at);
    until(&mut runtime, &queued, pane_live);
    assert_eq!(runtime.state.record_tab(), "terminal");
    let tree = runtime.accessibility_json();
    let agent = nodes(&tree)
        .into_iter()
        .find(|n| n["key"] == "agent-run-1-imp-build-r1")
        .cloned()
        .expect("the agent shown is in the tree");
    assert_eq!(agent["name"], "implementer, working");
    assert!(has_state(&agent, "selected"), "{agent:#}");
    let place = element(&runtime, "terminal-where").expect("where input goes");
    assert_eq!(place.text.as_deref(), Some("vm-mk › Front door"));
    assert!(
        place.rect[2] >= wide - 0.5 && place.rect[0] + place.rect[2] <= record[0] + record[2],
        "where input goes is cut to {:?} of {wide}",
        place.rect
    );

    focus_by(
        &mut runtime,
        rune::Key::Tab,
        false,
        "agent-run-1-imp-build-r1",
        &mut at,
    );
    focus_by(
        &mut runtime,
        rune::Key::Tab,
        false,
        "terminal-grid",
        &mut at,
    );
    press_key(&mut runtime, rune::Key::Text("a".into()), &mut at);
    assert_eq!(typed_after(&typed, 1), ["a"]);
    press_key(&mut runtime, rune::Key::Function(6), &mut at);
    assert_ne!(
        focused(&runtime).as_deref(),
        Some("terminal-grid"),
        "F6 leaves the pane"
    );
    focus_by(&mut runtime, rune::Key::Tab, false, "back", &mut at);
    press_key(&mut runtime, rune::Key::Text(" ".into()), &mut at);
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(
        focused(&runtime).as_deref(),
        Some("overview-agent-run-1-imp-build-r1"),
        "focus returns to the button that opened the pane"
    );
    assert!(runtime.state.terminal.is_none(), "the pane is still held");
    std::thread::sleep(std::time::Duration::from_millis(200));
    assert_eq!(*asked.lock().unwrap(), 2, "a pane was asked for again");
    assert_eq!(*released.lock().unwrap(), 2, "each pane is given back once");
    assert_eq!(typed_after(&typed, 0), ["a"]);
}

/// 05e: Back from the pane a card's own Go to pane opened returns to the board with focus on the
/// control that opened it, the card's button and its menu alike.
#[test]
fn back_from_a_pane_a_cards_go_to_pane_opened_focuses_the_control_that_opened_it() {
    let harness = Harness::new();
    let (mut runtime, queued, _, _) = live_board(&harness);
    let mut at = 10.0;
    tap(&mut runtime, "card-t1-primary", &mut at);
    until(&mut runtime, &queued, pane_live);
    tap(&mut runtime, "back", &mut at);
    assert!(runtime.state.record.open.is_none(), "Back left the record");
    assert_eq!(focused(&runtime).as_deref(), Some("card-t1-primary"));

    tap(&mut runtime, "card-t1-menu", &mut at);
    let tree = runtime.accessibility_json();
    let item = nodes(&tree)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == "Go to its terminals")
        .and_then(|n| n["key"].as_str().map(String::from))
        .unwrap_or_else(|| panic!("no Go to its terminals in the menu: {tree:#}"));
    tap(&mut runtime, &item, &mut at);
    until(&mut runtime, &queued, pane_live);
    tap(&mut runtime, "back", &mut at);
    assert!(runtime.state.record.open.is_none(), "Back left the record");
    assert_eq!(focused(&runtime).as_deref(), Some("card-t1-menu"));
}

/// The Run's record, naming the harness and model each agent was launched on: the builder's
/// model named, the planner's the harness's own.
/// The record of `run`, whose agents were launched as `agents` say.
fn launched(run: &str, agents: Value) -> Value {
    json!({"detail": {
        "id": run, "dir": "/runs/r1", "title": "Front door", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "tail": {"_tag": "Text", "text": "", "truncated": false}, "logStart": 1,
        "agents": agents,
    }, "asOf": null, "bytes": 100})
}

/// The record's Terminal tab split, both panes asked for and drawn.
fn split(harness: &Harness<App>) -> (Runtime<App>, Asked) {
    let (app, asked) = app(harness, "working");
    let mut runtime = runtime(app, true);
    go_to_pane(&mut runtime);
    // Each pane's header reads its agent's own Run, which the card's record does not cover.
    let card = launched(RUN, json!([]));
    harness
        .fake
        .push("runDetail", Ok(launched(CHILD, json!([]))));
    harness.fake.push("runDetail", Ok(card.clone()));
    settle(harness, &mut runtime);
    harness.fake.push(
        "runDetail",
        Ok(launched(
            CHILD,
            json!([{"operation": "build", "agent": "run-1-imp-build-r1", "harness": "claude",
                "model": "opus-5.5"}]),
        )),
    );
    harness.fake.push("runDetail", Ok(card.clone()));
    settle(harness, &mut runtime);
    runtime.update(|app, _| app.toggle_split());
    harness.fake.push(
        "runDetail",
        Ok(launched(
            "run-1",
            json!([{"operation": "plan", "agent": "run-1-grill-r1", "harness": "codex",
                "model": null}]),
        )),
    );
    harness.fake.push("runDetail", Ok(card));
    settle(harness, &mut runtime);
    runtime.update(|app, _| {
        for side in [Side::Shown, Side::Beside] {
            let agent = app.pane(side).and_then(|held| held.agent.clone());
            let held = app.pane_mut(side).unwrap();
            held.shown(event(json!({"_tag": "Opened", "at": {"session": null,
                "workspace": "Front door", "tab": "build", "pane": "wTJ:p1", "agent": agent}})));
            held.shown(frame(b"$ "));
        }
    });
    runtime.frame(0.5);
    (runtime, asked)
}

/// The names of what the accessibility tree has under the pane keyed \`pane\`.
fn header_of(runtime: &Runtime<App>, pane: &str) -> Vec<String> {
    let tree = runtime.accessibility_json();
    let frame = nodes(&tree)
        .into_iter()
        .find(|n| n["key"] == pane)
        .unwrap_or_else(|| panic!("no {pane} in {tree:#}"));
    std::iter::once(frame)
        .chain(nodes(frame))
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect()
}

#[test]
fn each_panes_header_names_its_agent_status_harness_model_and_machine() {
    let harness = Harness::new();
    let (runtime, _) = split(&harness);
    let builder = header_of(&runtime, "pane-shown");
    for name in [
        "implementer terminal",
        "Status: Working",
        "Harness and model: claude · opus-5.5",
        "Machine: vm-mk",
    ] {
        assert!(
            builder.iter().any(|n| n == name),
            "{name} not in {builder:?}"
        );
    }
    let planner = header_of(&runtime, "pane-beside");
    for name in [
        "planner terminal",
        "Status: Idle",
        "Harness and model: codex · default",
        "Machine: vm-mk",
    ] {
        assert!(
            planner.iter().any(|n| n == name),
            "{name} not in {planner:?}"
        );
    }
}

/// What `pane` draws keyed `key`.
fn in_pane(runtime: &Runtime<App>, pane: &str, key: &str) -> Option<rune::ElementInfo> {
    let path = format!("{}/", path_of(runtime, pane).expect("the pane"));
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.path.starts_with(&path) && e.key.as_deref() == Some(key))
}

#[test]
fn a_split_sits_side_by_side_at_1720_and_each_header_keeps_one_line_at_1180() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.state.nav.chat.set_open(true);
    runtime.set_viewport((1720.0, 960.0), 1.0);
    runtime.frame(1.0);
    runtime.frame(1.1);
    let shown = element(&runtime, "pane-shown").unwrap().rect;
    let beside = element(&runtime, "pane-beside").unwrap().rect;
    assert!(
        beside[0] >= shown[0] + shown[2] && (beside[1] - shown[1]).abs() < 0.5,
        "the split is not side by side: {shown:?} {beside:?}"
    );
    runtime.set_viewport((1180.0, 960.0), 1.0);
    runtime.frame(1.2);
    runtime.frame(1.3);
    for pane in ["pane-shown", "pane-beside"] {
        assert!(
            in_pane(&runtime, pane, "terminal-place").is_none(),
            "{pane}'s header took a second line"
        );
        let machine = in_pane(&runtime, pane, "pane-machine").expect("its Machine");
        assert_eq!(machine.text.as_deref(), Some("vm-mk › Front door › build"));
    }
    runtime.update(|app, _| app.toggle_split());
    runtime.frame(1.4);
    let strip = element(&runtime, "agent-run-1-imp-build-r1").unwrap().rect;
    let status = in_pane(&runtime, "pane-shown", "pane-status").unwrap().rect;
    assert!(
        strip[1] + strip[3] <= status[1] || strip[0] + strip[2] <= status[0],
        "the strip overlaps the header's status: {strip:?} {status:?}"
    );
}

#[test]
fn each_headers_agent_harness_and_model_are_drawn_whole_at_1720_and_1180() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.state.nav.chat.set_open(false);
    runtime.set_viewport((3000.0, 960.0), 1.0);
    runtime.frame(1.0);
    runtime.frame(1.1);
    let whole = |runtime: &Runtime<App>, pane: &str| {
        in_pane(runtime, pane, "pane-harness")
            .expect("its harness and model")
            .rect[2]
    };
    let title = |runtime: &Runtime<App>, pane: &str| {
        in_pane(runtime, pane, "pane-title")
            .expect("its agent")
            .rect[2]
    };
    let wide = ["pane-shown", "pane-beside"].map(|pane| whole(&runtime, pane));
    let named = ["pane-shown", "pane-beside"].map(|pane| title(&runtime, pane));
    runtime.state.nav.chat.set_open(true);
    let mut at = 1.2;
    for width in [1720.0, 1180.0] {
        runtime.set_viewport((width, 960.0), 1.0);
        runtime.frame(at);
        runtime.frame(at + 0.1);
        at += 0.2;
        for ((pane, wide), named) in ["pane-shown", "pane-beside"]
            .into_iter()
            .zip(wide)
            .zip(named)
        {
            let drawn = whole(&runtime, pane);
            assert!(
                drawn >= wide - 0.5,
                "{pane}'s harness and model is cut to {drawn} of {wide} at {width}"
            );
            let drawn = title(&runtime, pane);
            assert!(
                drawn >= named - 0.5,
                "{pane}'s agent is cut to {drawn} of {named} at {width}"
            );
        }
    }
}

/// How many times the record of `run` was asked for.
fn detail_reads(harness: &Harness<App>, run: &str) -> usize {
    harness
        .fake
        .asked_of("runDetail")
        .iter()
        .filter(|payload| payload["runId"] == run)
        .count()
}

/// The model the open record last heard its builder was launched on.
fn builder_model(runtime: &Runtime<App>) -> Option<String> {
    let record = runtime.state.record.open.as_ref().unwrap();
    record.launches[CHILD]
        .iter()
        .find(|a| a.agent == "run-1-imp-build-r1")
        .and_then(|a| a.model.clone())
}

fn relaunched(model: &str) -> Value {
    launched(
        CHILD,
        json!([{"operation": "build", "agent": "run-1-imp-build-r1", "harness": "claude",
            "model": model}]),
    )
}

#[test]
fn a_panes_run_whose_record_ended_is_read_again_when_the_pane_reconnects() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    harness.fake.end("runDetail");
    settle(&harness, &mut runtime);
    let before = detail_reads(&harness, CHILD);
    runtime.update(|app, _| app.reconnect_side(Side::Shown));
    assert_eq!(
        detail_reads(&harness, CHILD),
        before + 1,
        "its Run was not read again"
    );
    harness.fake.push("runDetail", Ok(relaunched("opus-5.6")));
    settle(&harness, &mut runtime);
    assert_eq!(builder_model(&runtime).as_deref(), Some("opus-5.6"));
}

#[test]
fn a_panes_run_read_that_hears_a_bad_record_is_stopped_and_read_again() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    harness.fake.push("runDetail", Ok(json!("not a record")));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.show_tab("overview"));
    settle(&harness, &mut runtime);
    harness.fake.push("runDetail", Ok(relaunched("opus-5.6")));
    settle(&harness, &mut runtime);
    assert_eq!(
        builder_model(&runtime).as_deref(),
        Some("opus-5.5"),
        "the read that heard a bad record was still running with no pane drawn"
    );
    let before = detail_reads(&harness, CHILD);
    runtime.update(|app, _| app.show_tab("terminal"));
    assert_eq!(
        detail_reads(&harness, CHILD),
        before + 1,
        "its Run was not read again"
    );
}

#[test]
fn a_record_queued_behind_a_bad_one_on_a_panes_run_read_is_not_heard() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    harness.fake.push("runDetail", Ok(json!("not a record")));
    harness.fake.push("runDetail", Ok(relaunched("opus-5.6")));
    settle(&harness, &mut runtime);
    assert_eq!(
        builder_model(&runtime).as_deref(),
        Some("opus-5.5"),
        "a record the stopped read had queued was heard"
    );
}

#[test]
fn at_720_points_with_the_chat_open_each_pane_keeps_its_split_and_actions_in_its_frame() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.state.nav.chat.set_open(true);
    runtime.set_viewport((720.0, 480.0), 1.0);
    runtime.frame(1.0);
    runtime.frame(1.1);
    for pane in ["pane-shown", "pane-beside"] {
        let frame = element(&runtime, pane).unwrap().rect;
        for key in ["pane-split", "pane-menu"] {
            let drawn = in_pane(&runtime, pane, key)
                .unwrap_or_else(|| panic!("{pane} has no {key}"))
                .rect;
            assert!(
                drawn[0] >= frame[0] && drawn[0] + drawn[2] <= frame[0] + frame[2],
                "{pane}'s {key} at {drawn:?} is outside its frame {frame:?}"
            );
        }
        assert!(
            header_of(&runtime, pane)
                .iter()
                .any(|n| n.starts_with("Harness and model: ")),
            "{pane} lost its harness and model"
        );
    }
}

#[test]
fn at_720_points_with_the_chat_open_each_frame_draws_its_status_word_and_machine_whole_and_its_harness_readable()
 {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.state.nav.chat.set_open(true);
    let widths = |runtime: &Runtime<App>, pane: &str| {
        ["pane-status-said", "pane-harness", "pane-machine"].map(|key| {
            in_pane(runtime, pane, key)
                .unwrap_or_else(|| panic!("{pane} has no {key}"))
                .rect[2]
        })
    };
    for side in [Side::Shown, Side::Beside] {
        runtime.state.pane_mut(side).unwrap().at = None;
    }
    runtime.set_viewport((1720.0, 900.0), 1.0);
    runtime.frame(1.0);
    let whole = ["pane-shown", "pane-beside"].map(|pane| widths(&runtime, pane));
    runtime.set_viewport((720.0, 480.0), 1.0);
    runtime.frame(1.1);
    runtime.frame(1.2);
    for (pane, [status, runs, machine]) in ["pane-shown", "pane-beside"].into_iter().zip(whole) {
        let frame = element(&runtime, pane).unwrap().rect;
        for (key, said, least) in [
            ("pane-status-said", ["Working", "Idle"], status),
            (
                "pane-harness",
                ["claude · opus-5.5", "codex · default"],
                runs.min(40.0),
            ),
            ("pane-machine", ["vm-mk", "vm-mk"], machine),
        ] {
            let fact =
                in_pane(&runtime, pane, key).unwrap_or_else(|| panic!("{pane} has no {key}"));
            assert!(
                said.contains(&fact.text.as_deref().unwrap_or("")),
                "{pane}'s {key} says {:?}",
                fact.text
            );
            let [x, _, w, _] = fact.rect;
            assert!(
                w >= least - 0.01,
                "{pane}'s {key} is drawn {w} wide, under {least}"
            );
            assert!(
                x >= frame[0] && x + w <= frame[0] + frame[2],
                "{pane}'s {key} at {:?} is outside its frame {frame:?}",
                fact.rect
            );
        }
    }
}

#[test]
fn at_720_points_with_the_chat_open_each_headers_status_glyph_is_drawn_whole() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.state.nav.chat.set_open(true);
    runtime.set_viewport((720.0, 480.0), 1.0);
    runtime.frame(1.0);
    runtime.frame(1.1);
    for pane in ["pane-shown", "pane-beside"] {
        let status = in_pane(&runtime, pane, "pane-status")
            .expect("its status")
            .rect[2];
        assert!(
            status >= 12.0 - 0.01,
            "{pane}'s status glyph is cut to {status}"
        );
    }
}

#[test]
fn a_panes_run_is_read_only_while_one_of_its_panes_is_drawn() {
    let harness = Harness::new();
    let (mut runtime, _) = split(&harness);
    runtime.update(|app, _| app.show_tab("overview"));
    settle(&harness, &mut runtime);
    harness.fake.push("runDetail", Ok(relaunched("opus-5.6")));
    settle(&harness, &mut runtime);
    assert_eq!(
        builder_model(&runtime).as_deref(),
        Some("opus-5.5"),
        "its Run was still read with no pane drawn"
    );
    let before = detail_reads(&harness, CHILD);
    runtime.update(|app, _| app.show_tab("terminal"));
    assert_eq!(
        detail_reads(&harness, CHILD),
        before + 1,
        "its Run was not read again"
    );
    harness.fake.push("runDetail", Ok(relaunched("opus-5.6")));
    settle(&harness, &mut runtime);
    assert_eq!(builder_model(&runtime).as_deref(), Some("opus-5.6"));
}

#[test]
fn one_of_two_panes_ends_on_its_own_and_reconnect_attaches_it_again() {
    let harness = Harness::new();
    let (mut runtime, asked) = split(&harness);
    let beside = runtime.state.pane(Side::Beside).unwrap().id;
    runtime.update(move |app, _| {
        let ended = event(json!({"_tag": "Ended", "reason": "the agent exited"}));
        app.pane_heard(beside, Heard::Event(ended));
    });
    runtime.frame(1.0);
    assert!(path_of(&runtime, "pane-beside/terminal-ended").is_some());
    assert!(said(
        &runtime,
        "The pane of run-1-grill-r1 disconnected: the agent exited"
    ));
    assert!(path_of(&runtime, "pane-shown/terminal-ended").is_none());
    assert!(
        path_of(&runtime, "pane-shown/terminal-cursor").is_some(),
        "the other pane stopped drawing"
    );
    assert_eq!(runtime.state.pane(Side::Shown).unwrap().link(), Link::Live);
    let before = asked.lock().unwrap().len();
    let mut at = 2.0;
    tap(&mut runtime, "pane-beside/terminal-reconnect", &mut at);
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked.len(), before + 1, "Reconnect asked for no pane");
    assert_eq!(asked[before].agent.as_deref(), Some("run-1-grill-r1"));
    assert_ne!(runtime.state.pane(Side::Beside).unwrap().id, beside);
    assert_eq!(runtime.state.pane(Side::Shown).unwrap().link(), Link::Live);
}
