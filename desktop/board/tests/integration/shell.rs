//! The window's frame and the view's calls to the core, without a window or a core.

use crate::support;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::usage::Level;
use collie_desktop_board::shell::Page;
use collie_desktop_board::{App, view};
use rune::{Env, Runtime};
use serde_json::{Value, json};
use support::clock::FrameAt;

fn runtime(app: App) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 860.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    runtime.frame(0.0);
    runtime
}

/// Taps `key` where it rests, once what moves has landed.
fn tap(runtime: &mut Runtime<App>, key: &str, at: f64) {
    runtime.settle_all();
    runtime.frame(0.0);
    let (x, y) = runtime.find(key).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame_at(at);
    runtime.pointer_down(x, y);
    runtime.frame_at(at + 50.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(at + 100.0);
}

#[test]
fn each_sidebar_row_opens_its_page_and_the_toolbar_names_it() {
    let mut runtime = runtime(App::default());
    let mut at = 100.0;
    for page in Page::ALL.iter().rev() {
        tap(&mut runtime, page.key(), at);
        at += 400.0;
        assert_eq!(runtime.state.nav.page, *page);
        let named = runtime.elements().iter().any(|e| {
            e.text.as_deref() == Some(page.title()) && e.key.as_deref() != Some(page.key())
        });
        assert!(named, "nothing but the sidebar row says {}", page.title());
    }
}

/// Taps `key` without letting what moves land first, as a popover's surface is pressed.
fn tap_in_place(runtime: &mut Runtime<App>, key: &str, at: f64) {
    runtime.invalidate();
    runtime.frame_at(at);
    let (x, y) = runtime.find(key).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame_at(at + 16.0);
    runtime.pointer_down(x, y);
    runtime.frame_at(at + 50.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(at + 100.0);
}

#[test]
fn the_chat_pane_starts_closed_and_opens_and_closes_from_the_toolbar() {
    let mut runtime = runtime(App::default());
    assert!(!runtime.state.nav.chat.is_open());
    tap(&mut runtime, "open-chat", 100.0);
    assert!(runtime.state.nav.chat.is_open());
    tap(&mut runtime, "open-chat", 2000.0);
    assert!(!runtime.state.nav.chat.is_open());
}

#[derive(Default)]
struct Heard(Vec<Result<Value, CallError>>);

#[test]
fn a_request_is_answered_on_the_apps_state_with_its_typed_answer_or_its_reason() {
    let harness = Harness::<Heard>::new();
    let mut heard = Heard::default();
    harness
        .fake
        .will_answer("usage", Ok(json!({"entries": []})));
    harness
        .core
        .request("usage", json!({}), |s: &mut Heard, a: Result<Value, _>| {
            s.0.push(a)
        });
    harness.core.request(
        "syncNow",
        json!({"profile": "gone"}),
        |s: &mut Heard, a: Result<Value, _>| s.0.push(a),
    );
    assert!(
        heard.0.is_empty(),
        "answers are applied only when the view's thread runs them"
    );
    harness.settle(&mut heard);
    assert_eq!(heard.0, [Ok(json!({"entries": []}))]);
    assert!(harness.fake.answer(
        "syncNow",
        Err(CallError("no Machine is called gone".into()))
    ));
    harness.settle(&mut heard);
    assert_eq!(
        heard.0[1],
        Err(CallError("no Machine is called gone".into()))
    );
    assert_eq!(
        harness.fake.asked_of("syncNow"),
        [json!({"profile": "gone"})]
    );
}

#[test]
fn an_answer_in_a_shape_the_app_cannot_read_says_so_instead_of_panicking() {
    let harness = Harness::<Vec<Result<u32, CallError>>>::new();
    let mut heard = Vec::new();
    harness.fake.will_answer("usage", Ok(json!("not a number")));
    harness
        .core
        .request("usage", json!({}), |s: &mut Vec<_>, a: Result<u32, _>| {
            s.push(a)
        });
    harness.settle(&mut heard);
    assert!(matches!(&heard[..], [Err(CallError(why))] if why.contains("can't read")));
}

#[test]
fn a_stream_delivers_each_value_until_it_is_stopped() {
    let harness = Harness::<Vec<i64>>::new();
    let mut heard = Vec::new();
    let stop = harness
        .core
        .stream("usage", json!({}), |s: &mut Vec<i64>, v: Result<i64, _>| {
            s.push(v.unwrap())
        });
    harness.fake.push("usage", Ok(json!(1)));
    harness.fake.push("usage", Ok(json!(2)));
    stop();
    harness.fake.push("usage", Ok(json!(3)));
    harness.settle(&mut heard);
    assert_eq!(heard, [1, 2]);
}

#[test]
fn the_chats_width_is_taken_from_settings_and_saved_once_a_drag_lets_go() {
    let harness = Harness::<App>::new();
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    let mut settings = app.chat.settings();
    settings.chat_width = Some(600.0);
    app.chat.settings = Some(settings);
    app.keep_chat_width();
    assert_eq!(app.nav.chat.width(), 600.0);
    assert!(
        harness.fake.asked_of("setSettings").is_empty(),
        "a width read back is not saved again"
    );

    app.nav.chat.set_width(512.0);
    app.keep_chat_width();
    app.keep_chat_width();
    assert_eq!(
        harness.fake.asked_of("setSettings"),
        [json!({ "chatWidth": 512.0 })]
    );
}

#[test]
fn the_windows_focus_reaches_an_open_terminal_and_its_scale_is_the_displays() {
    let mut app = App::default();
    app.terminal = Some(collie_desktop_board::shell::panes::Held {
        run: None,
        id: 0,
        agent: None,
        said: None,
        tab: collie_desktop_terminal::view::Tab::new(None, "laptop".into(), 80, 24),
    });
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 860.0),
        Env {
            system_dark: true,
            scale: 1.5,
        },
    );
    runtime.frame(0.0);
    runtime.window_focus(false);
    runtime.frame(0.1);
    let tab = runtime.state.terminal.as_ref().unwrap();
    assert!(!tab.focused());
    assert_eq!(tab.scale(), 1.5);
}

/// 2026-10-08T08:00:00Z.
const NOW: f64 = 1_791_446_400_000.0;

fn snapshot(profile: &str, name: &str) -> Value {
    json!({"machine": {"installation": format!("inst-{name}"), "profile": profile, "name": name},
        "message": {"_tag": "Snapshot", "installation": format!("inst-{name}"), "build": "0.118.0",
        "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": [], "seq": 1}})
}

fn window(used: f64, reached: bool) -> Value {
    json!({"kind": "session", "label": "Session", "model": null, "usedPercent": used,
        "resetsAt": "2026-10-08T10:10:00Z", "reached": reached})
}

fn reading(subscription: &str, account: &str, label: &str, windows: Vec<Value>, at: &str) -> Value {
    json!({"subscription": subscription, "account": account, "accountLabel": label,
        "plan": "max", "windows": windows, "at": at, "source": "claude-usage", "problem": null})
}

fn usage_of(name: &str, readings: Vec<Value>) -> Value {
    json!({"profile": format!("p-{name}"), "name": name, "readings": readings, "problem": null})
}

/// An app on a fake core, at `NOW`, whose `machines` are live.
fn live_app(harness: &Harness<App>, machines: &[&str]) -> App {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    for name in machines {
        app.apply(serde_json::from_value(snapshot(&format!("p-{name}"), name)).unwrap());
    }
    app
}

fn texts(runtime: &Runtime<App>, prefix: &str) -> Vec<String> {
    runtime
        .elements()
        .iter()
        .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with(prefix)))
        .filter_map(|e| e.text.clone())
        .collect()
}

#[test]
fn the_status_button_says_each_accounts_busiest_window_and_links_to_the_usage_page() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &["mk-pc", "vm-mk"]);
    app.ask_usage_when_due(NOW);
    assert_eq!(harness.fake.asked_of("usage").len(), 1);
    harness.fake.answer(
        "usage",
        Ok(json!([
            usage_of(
                "mk-pc",
                vec![reading(
                    "claude",
                    "org:acct",
                    "me@example.com",
                    vec![window(40.0, false)],
                    "2026-10-08T07:57:00Z"
                )]
            ),
            usage_of(
                "vm-mk",
                vec![
                    reading(
                        "claude",
                        "org:acct",
                        "me@example.com",
                        vec![window(72.0, false)],
                        "2026-10-08T07:59:00Z"
                    ),
                    reading(
                        "chatgpt",
                        "c-1",
                        "me@example.com",
                        vec![window(20.0, true)],
                        "2026-10-08T07:59:00Z"
                    ),
                ]
            ),
        ])),
    );
    harness.settle(&mut app);
    let mut runtime = runtime(app);
    assert_eq!(
        texts(&runtime, "toolbar-usage-"),
        ["Claude 72%", "ChatGPT out"]
    );
    assert_eq!(
        label_of(&runtime, "status"),
        "Flock: 2 of 2 Machines reached. Usage: Claude 72%, ChatGPT out"
    );
    tap(&mut runtime, "status", 100.0);
    tap_in_place(&mut runtime, "status-usage", 600.0);
    assert_eq!(runtime.state.nav.page, Page::Usage);
}

#[test]
fn a_machine_that_is_not_live_takes_its_reading_out_of_the_toolbar() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &["mk-pc"]);
    app.board.clock = Some(NOW);
    app.pages.usage.machines = serde_json::from_value(json!([
        usage_of(
            "mk-pc",
            vec![reading(
                "claude",
                "org:acct",
                "me@example.com",
                vec![window(31.0, false)],
                "2026-10-08T07:57:00Z"
            )]
        ),
        usage_of(
            "gone",
            vec![reading(
                "claude",
                "org:acct",
                "me@example.com",
                vec![window(95.0, false)],
                "2026-10-08T07:59:00Z"
            )]
        ),
    ]))
    .unwrap();
    let entries = app.usage_entries();
    let said: Vec<(&str, Level)> = entries.iter().map(|e| (e.text.as_str(), e.level)).collect();
    assert_eq!(said, [("Claude 31%", Level::Ok)]);
    assert!(
        entries[0].title.contains("read on mk-pc"),
        "{}",
        entries[0].title
    );
}

#[test]
fn usage_is_asked_when_desktop_opens_when_a_machine_comes_live_and_then_each_minute() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    app.ask_usage_when_due(NOW);
    app.ask_usage_when_due(NOW + 1_000.0);
    assert_eq!(harness.fake.asked_of("usage").len(), 1, "once at open");
    app.apply(serde_json::from_value(snapshot("p-mk-pc", "mk-pc")).unwrap());
    app.ask_usage_when_due(NOW + 2_000.0);
    assert_eq!(harness.fake.asked_of("usage").len(), 2, "again for mk-pc");
    app.ask_usage_when_due(NOW + 61_000.0);
    assert_eq!(
        harness.fake.asked_of("usage").len(),
        2,
        "not before the minute"
    );
    app.ask_usage_when_due(NOW + 62_000.0);
    assert_eq!(harness.fake.asked_of("usage").len(), 3);
}

#[test]
fn the_board_row_counts_what_needs_you() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    let mut needs = snapshot("p-mk-pc", "mk-pc");
    needs["message"]["tasks"] = json!([{
        "id": "t1", "name": "Ask", "project": "content", "state": "blocked",
        "phase": "building", "needs": true,
        "steps": [],
        "sentence": "", "age": "5m", "drift": null, "held": null, "heldBy": null,
        "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
        "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": "r-1", "runs": ["r-1"], "at": NOW,
    }]);
    app.apply(serde_json::from_value(needs).unwrap());
    let runtime = runtime(app);
    let tree = runtime.accessibility_json();
    let board = keyed(&tree, Page::Board.key()).expect("the Board row");
    assert_eq!(board["description"], "1", "{board:#}");
}

fn keyed<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    if node["key"] == key {
        return Some(node);
    }
    node["children"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| keyed(child, key))
}

#[test]
fn while_the_chat_is_in_its_own_window_the_toolbar_brings_that_window_forward() {
    let mut app = App::default();
    let fronted = std::sync::Arc::new(std::sync::Mutex::new(0));
    let count = fronted.clone();
    app.nav.chat_window = Some(Box::new(move || *count.lock().unwrap() += 1));
    app.chat.popped = true;
    collie_desktop_chat::Host::popped(&mut app, true);
    let mut runtime = runtime(app);
    let toggle = runtime
        .elements()
        .iter()
        .find(|e| e.key.as_deref() == Some("open-chat"))
        .and_then(|e| e.label.clone());
    assert_eq!(toggle.as_deref(), Some("Show the chat's window"));
    tap(&mut runtime, "open-chat", 100.0);
    assert_eq!(*fronted.lock().unwrap(), 1);
    assert!(
        !runtime.state.nav.chat.is_open(),
        "the pane beside the board stays closed"
    );
}

#[test]
fn p2_a_narrow_window_narrows_the_chat_without_saving_it_and_a_wide_one_gives_it_back() {
    let harness = Harness::<App>::new();
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.nav.chat.set_open(true);
    let mut settings = app.chat.settings();
    settings.chat_width = Some(640.0);
    app.chat.settings = Some(settings);
    let mut runtime = Runtime::new(
        app,
        view,
        (1024.0, 700.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    let mut at = 0.0;
    let mut settle = |runtime: &mut Runtime<App>| {
        for _ in 0..3 {
            at += 100.0;
            runtime.update(|app, _| app.keep_chat_width());
            runtime.settle_all();
            runtime.frame_at(at);
        }
    };
    settle(&mut runtime);
    let width = |runtime: &mut Runtime<App>| {
        let mut width = 0.0;
        runtime.update(|app, _| width = app.nav.chat.width());
        width
    };
    let board_width = within_bounds(&runtime.accessibility_json(), "main-pane");
    assert!(
        width(&mut runtime) <= 320.0,
        "the chat leaves the board room at 1024 points: {}",
        width(&mut runtime)
    );
    assert!(
        board_width.is_some_and(|w| w >= 400.0),
        "the board keeps its room: {board_width:?}"
    );
    assert!(
        harness.fake.asked_of("setSettings").is_empty(),
        "a width the window narrowed is not saved"
    );

    runtime.set_viewport((1600.0, 1000.0), 1.0);
    settle(&mut runtime);
    assert_eq!(width(&mut runtime), 640.0, "the chosen width is back");
    assert!(harness.fake.asked_of("setSettings").is_empty());
}

fn within_bounds(node: &Value, key: &str) -> Option<f64> {
    if node["key"] == key {
        return node["bounds"][2].as_f64();
    }
    node["children"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| within_bounds(child, key))
}

fn task_card(id: &str, name: &str, more: Value) -> Value {
    let mut task = json!({
        "id": id, "name": name, "project": "content", "state": "active", "steps": [],
        "sentence": format!("{name} is under way."), "age": "5m", "drift": null, "held": null,
        "heldBy": null, "decision": null, "agents": [], "children": [], "mr": null,
        "branch": null, "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": format!("r-{id}"), "runs": [format!("r-{id}")],
        "at": NOW,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

/// mk-pc's board: `tasks` and the Payments Project.
fn board_of(tasks: Vec<Value>) -> Value {
    let mut board = snapshot("p-mk-pc", "mk-pc");
    board["message"]["tasks"] = json!(tasks);
    board["message"]["projects"] = json!([{"installation": "inst-mk-pc", "id": "project-payments",
        "name": "Payments", "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0}]);
    board
}

fn in_payments() -> Value {
    json!({"projectId": {"installation": "inst-mk-pc", "id": "project-payments"}})
}

fn element(runtime: &Runtime<App>, key: &str) -> Option<rune::ElementInfo> {
    runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
}

fn label_of(runtime: &Runtime<App>, key: &str) -> String {
    element(runtime, key)
        .and_then(|e| e.label.or(e.text))
        .unwrap_or_else(|| panic!("no {key}"))
}

fn press(runtime: &mut Runtime<App>, key: rune::Key, mods: rune::Mods) {
    runtime.key(rune::KeyEvent { key, mods });
    runtime.frame(1.0);
}

fn ctrl_k(runtime: &mut Runtime<App>) {
    let mods = rune::Mods {
        ctrl: true,
        cmd: true,
        ..rune::Mods::default()
    };
    press(runtime, rune::Key::Command('k'), mods);
}

#[test]
fn an_open_task_is_named_once_in_the_breadcrumb_and_its_project_crumb_shows_the_project() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    app.apply(
        serde_json::from_value(board_of(vec![task_card(
            "t1",
            "Handle duplicate refunds",
            in_payments(),
        )]))
        .unwrap(),
    );
    let mut runtime = runtime(app);
    assert_eq!(label_of(&runtime, "breadcrumb"), "Board");
    tap(&mut runtime, "card-t1-name", 100.0);
    assert_eq!(
        label_of(&runtime, "breadcrumb"),
        "Board › Payments › Handle duplicate refunds"
    );
    let toolbar = element(&runtime, "toolbar").expect("the title bar");
    assert_eq!(toolbar.label, None, "the title bar has no title of its own");
    tap(&mut runtime, "crumb-project", 600.0);
    assert!(runtime.state.record.open.is_none());
    assert_eq!(
        runtime.state.nav.scope.as_ref().map(|s| s.id.as_str()),
        Some("project-payments")
    );
    assert_eq!(label_of(&runtime, "breadcrumb"), "Board › Payments");
}

#[test]
fn ctrl_k_finds_a_task_or_a_page_by_part_of_its_name_and_enter_opens_it() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    app.apply(
        serde_json::from_value(board_of(vec![
            task_card("t1", "Handle duplicate refunds", in_payments()),
            task_card("t2", "Rename the ledger", json!({})),
        ]))
        .unwrap(),
    );
    let mut runtime = runtime(app);
    ctrl_k(&mut runtime);
    assert!(
        element(&runtime, "switcher-input").is_some(),
        "the switcher is open"
    );
    press(
        &mut runtime,
        rune::Key::Text("dupl".into()),
        rune::Mods::default(),
    );
    press(&mut runtime, rune::Key::Enter, rune::Mods::default());
    let open = runtime
        .state
        .record
        .open
        .as_ref()
        .expect("a record is open");
    assert_eq!(open.run, "r-t1");
    assert!(
        element(&runtime, "switcher-input").is_none(),
        "the switcher closed"
    );

    ctrl_k(&mut runtime);
    press(
        &mut runtime,
        rune::Key::Text("usag".into()),
        rune::Mods::default(),
    );
    press(&mut runtime, rune::Key::Enter, rune::Mods::default());
    assert_eq!(runtime.state.nav.page, Page::Usage);
}

fn weekly(used: f64) -> Value {
    json!({"kind": "weekly", "label": "Weekly", "model": null, "usedPercent": used,
        "resetsAt": "2026-10-10T08:00:00Z", "reached": false})
}

#[test]
fn the_status_button_says_what_is_unreached_and_the_busiest_usage_and_opens_their_detail() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &["mk-pc", "vm-mk"]);
    let lost = json!({"_tag": "Lost", "machine": {"profile": "p-vm-mk", "name": "vm-mk"},
        "state": "unreachable", "reason": "ssh: connection refused", "at": 5});
    app.apply(serde_json::from_value(lost).unwrap());
    app.pages.usage.machines = serde_json::from_value(json!([usage_of(
        "mk-pc",
        vec![reading(
            "claude",
            "org:acct",
            "me@example.com",
            vec![window(40.0, false), weekly(90.0)],
            "2026-10-08T07:57:00Z"
        )]
    )]))
    .unwrap();
    let mut runtime = runtime(app);
    assert_eq!(texts(&runtime, "toolbar-usage-"), ["Claude 90%"]);
    assert_eq!(
        label_of(&runtime, "status"),
        "Flock: 1 of 2 Machines reached · vm-mk: out of reach. Usage: Claude 90%"
    );
    assert_eq!(label_of(&runtime, "status-dot-p-vm-mk"), "vm-mk: Failed");
    assert_eq!(label_of(&runtime, "status-dot-p-mk-pc"), "mk-pc: Done");

    tap(&mut runtime, "status", 100.0);
    assert_eq!(
        label_of(&runtime, "status-machine-p-mk-pc"),
        "mk-pc: reached"
    );
    assert_eq!(
        label_of(&runtime, "status-machine-p-vm-mk"),
        "vm-mk: out of reach"
    );
    let windows: Vec<String> = runtime
        .elements()
        .iter()
        .filter(|e| e.role == "progressbar" && e.path.contains("status-detail"))
        .filter_map(|e| e.label.clone())
        .collect();
    assert_eq!(windows, ["Session: 40%", "Weekly: 90%"]);
    assert!(
        element(&runtime, "status-usage").is_some(),
        "a link to Usage"
    );
    tap_in_place(&mut runtime, "status-machines", 700.0);
    assert_eq!(runtime.state.nav.page, Page::Machines);
    assert!(
        element(&runtime, "status-machines").is_none(),
        "the popover closed"
    );
}

fn sized(app: App, width: f32) -> Runtime<App> {
    let mut runtime = Runtime::new(
        app,
        view,
        (width, 900.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    settled(&mut runtime);
    runtime
}

fn settled(runtime: &mut Runtime<App>) {
    for _ in 0..3 {
        runtime.settle_all();
        runtime.frame(0.0);
    }
}

/// The sidebar as a screen reader walks it: each group's name with a colon, then each row's
/// name and, in brackets, the count it says.
fn sidebar_said(runtime: &Runtime<App>) -> Vec<String> {
    let tree = runtime.accessibility_json();
    let mut said = Vec::new();
    for part in ["sidebar-list", "sidebar-footer"] {
        let part = keyed(&tree, part).unwrap_or_else(|| panic!("no {part}"));
        for entry in part["children"].as_array().into_iter().flatten() {
            let label = entry["name"].as_str().unwrap_or_default();
            let count = entry["description"].as_str().unwrap_or_default();
            said.push(match (entry["role"].as_str(), count) {
                (Some("group"), _) => format!("{label}:"),
                (_, "") => label.to_string(),
                _ => format!("{label} ({count})"),
            });
        }
    }
    said
}

fn sidebar_width(runtime: &Runtime<App>) -> f64 {
    within_bounds(&runtime.accessibility_json(), "sidebar-list").expect("the sidebar")
}

#[test]
fn the_sidebar_groups_its_pages_under_flock_and_playbook() {
    let runtime = sized(App::default(), 1600.0);
    assert_eq!(
        sidebar_said(&runtime),
        [
            "Board",
            "Unsorted",
            "Projects:",
            "Archived",
            "Flock:",
            "Machines",
            "Schedules",
            "Usage",
            "Playbook:",
            "Workflows",
            "Guidance",
            "Artefacts",
            "Settings",
        ]
    );
}

#[test]
fn below_1300_points_the_sidebar_is_a_rail_that_says_what_it_did_and_the_toggle_unfolds_it() {
    let mut runtime = sized(support::busy_board(), 1600.0);
    let rows = |said: Vec<String>| -> Vec<String> {
        said.into_iter().filter(|s| !s.ends_with(':')).collect()
    };
    let full = sidebar_said(&runtime);
    assert!(full.contains(&"Board (1)".to_string()), "{full:?}");
    assert!(sidebar_width(&runtime) > 160.0);

    runtime.set_viewport((1200.0, 900.0), 1.0);
    settled(&mut runtime);
    assert!(sidebar_width(&runtime) < 60.0, "a rail");
    assert_eq!(rows(sidebar_said(&runtime)), rows(full.clone()));

    tap(&mut runtime, "sidebar-toggle", 100.0);
    settled(&mut runtime);
    assert!(sidebar_width(&runtime) > 160.0, "the full sidebar at 1200");
    assert_eq!(sidebar_said(&runtime), full);
}

#[test]
fn a_three_digit_count_in_the_rail_stays_inside_it_and_off_its_icon() {
    let task = |n: usize| {
        json!({
            "id": format!("t-{n}"), "name": format!("Task {n}"), "project": "content",
            "state": "active", "steps": [], "sentence": "", "age": "5m", "drift": null,
            "held": null, "heldBy": null, "decision": null, "agents": [], "children": [],
            "mr": null, "branch": null, "disposition": null, "landed": false, "ended": null,
            "mrState": null, "planReady": false, "offer": null, "run": format!("r-{n}"),
            "runs": [format!("r-{n}")], "at": 1.0, "projectId": null, "phase": "building",
            "needs": false,
        })
    };
    let mut app = App::default();
    app.apply(
        serde_json::from_value(json!({
            "machine": {"installation": "inst-pc", "profile": "local", "name": "mk-pc"},
            "message": {"_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0",
                "protocol": 7, "files": true, "herds": [{"id": "h1"}], "projects": [],
                "tasks": (0..294).map(task).collect::<Vec<_>>(), "seq": 1}
        }))
        .unwrap(),
    );
    let runtime = sized(app, 960.0);
    let rail = sidebar_width(&runtime) as f32;
    let parts: Vec<_> = runtime
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("/nav-unsorted/"))
        .collect();
    let count = parts
        .iter()
        .find(|e| e.text.as_deref() == Some("294"))
        .expect("the count is drawn");
    let icon = parts
        .iter()
        .find(|e| e.rect[2] == 16.0 && e.rect[3] == 16.0)
        .expect("the folder icon");
    assert!(
        count.rect[0] >= 0.0 && count.rect[0] + count.rect[2] <= rail,
        "the count {:?} leaves the {rail}-point rail",
        count.rect
    );
    let apart = |a: [f32; 4], b: [f32; 4]| {
        a[0] + a[2] <= b[0] || b[0] + b[2] <= a[0] || a[1] + a[3] <= b[1] || b[1] + b[3] <= a[1]
    };
    assert!(
        apart(count.rect, icon.rect),
        "the count {:?} covers the icon {:?}",
        count.rect,
        icon.rect
    );
}

#[test]
fn a_page_uses_the_width_of_a_wide_window() {
    let harness = Harness::<App>::new();
    let mut runtime = sized(support::flock_app(&harness), 1720.0);
    runtime.update(|app, _| app.open_page(Page::Machines));
    settled(&mut runtime);
    let tree = runtime.accessibility_json();
    let page = keyed(&tree, "machines-page").expect("the Machines page");
    let content = within_bounds(page, "page-content").expect("its content");
    assert!(content > 920.0, "{content}");
    let prose: Vec<_> = runtime
        .elements()
        .into_iter()
        .filter(|e| {
            e.path.contains("machines-page")
                && (e.path.contains("reach") || e.path.contains("in-sync"))
                && e.text.as_deref().is_some_and(|t| !t.is_empty())
        })
        .collect();
    assert!(!prose.is_empty(), "the page says how its Machines are");
    for line in prose {
        assert!(
            line.rect[2] <= 680.0,
            "prose keeps a reading measure: {:?} is {} wide",
            line.text,
            line.rect[2]
        );
    }
}

#[test]
fn the_chat_toggle_counts_the_decisions_that_wait() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    let asks = |run: &str| {
        json!({"state": "blocked", "decision": {"kind": "question", "run": run, "id": "approve",
            "step": "implement", "topic": "the path", "text": "Ship it?", "agent": null,
            "options": [{"id": "yes", "title": "Yes", "subtitle": null}]}})
    };
    app.apply(
        serde_json::from_value(board_of(vec![
            task_card("t1", "Handle duplicate refunds", {
                let mut more = asks("r-t1");
                more["projectId"] = in_payments()["projectId"].clone();
                more
            }),
            task_card("t2", "Rename the ledger", asks("r-t2")),
            task_card("t3", "Tidy the docs", json!({})),
        ]))
        .unwrap(),
    );
    let mut runtime = runtime(app);
    assert_eq!(texts(&runtime, "chat-decisions"), ["2"]);
    assert!(
        label_of(&runtime, "open-chat").ends_with("2 decisions wait"),
        "{}",
        label_of(&runtime, "open-chat")
    );
    runtime.update(|app, tx| {
        app.open_scope(
            Some(collie_desktop_board::board::model::Scope {
                installation: "inst-mk-pc".into(),
                id: "project-payments".into(),
            }),
            tx,
        )
    });
    runtime.frame(0.0);
    assert_eq!(
        texts(&runtime, "chat-decisions"),
        ["1"],
        "a Project's toggle counts its own"
    );
}

#[test]
fn the_chat_dock_starts_closed_unless_settings_say_it_was_left_open() {
    let mut app = App::default();
    app.chat.settings = Some(app.chat.settings());
    app.keep_chat_width();
    assert!(!app.nav.chat.is_open());

    let mut app = App::default();
    let mut settings = app.chat.settings();
    settings.chat_open = Some(true);
    app.chat.settings = Some(settings);
    app.keep_chat_width();
    assert!(app.nav.chat.is_open());
}

#[test]
fn a_scope_never_visited_opens_its_dock_as_settings_left_it() {
    let harness = Harness::<App>::new();
    for saved in [None, Some(false), Some(true)] {
        let mut app = App::default();
        app.core = Some(harness.core.clone());
        let mut settings = app.chat.settings();
        settings.chat_open = saved;
        app.chat.settings = Some(settings);
        app.keep_chat_width();
        let mut runtime = runtime(app);
        let mut open = None;
        runtime.update(|app, tx| {
            app.open_scope(Some(payments()), tx);
            open = Some(app.nav.chat.is_open());
        });
        assert_eq!(open, Some(saved == Some(true)), "saved {saved:?}");
    }
}

#[test]
fn opening_and_closing_the_dock_is_saved_for_the_next_start() {
    let harness = Harness::<App>::new();
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.chat.settings = Some(app.chat.settings());
    app.keep_chat_width();
    let mut runtime = runtime(app);
    tap(&mut runtime, "open-chat", 100.0);
    tap(&mut runtime, "open-chat", 2000.0);
    assert_eq!(
        harness.fake.asked_of("setSettings"),
        [json!({ "chatOpen": true }), json!({ "chatOpen": false })]
    );
}

fn payments() -> collie_desktop_board::board::model::Scope {
    collie_desktop_board::board::model::Scope {
        installation: "inst-pc".into(),
        id: "project-payments".into(),
    }
}

fn payments_with_a_task() -> Value {
    json!({"machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"}, "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "seq": 1,
        "projects": [{"installation": "inst-pc", "id": "project-payments", "name": "Payments",
            "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0}],
        "tasks": [{
            "id": "t1", "name": "Handle duplicate refunds", "project": "content",
            "state": "active", "steps": [], "sentence": "Under way.", "age": "5m",
            "drift": null, "held": null, "heldBy": null, "decision": null, "agents": [],
            "children": [], "mr": null, "branch": null, "disposition": null, "landed": false,
            "ended": null, "mrState": null, "planReady": false, "offer": null, "run": "r-t1",
            "runs": ["r-t1"], "at": NOW - 60_000.0,
            "projectId": {"installation": "inst-pc", "id": "project-payments"},
        }],
    }})
}

/// An App on the fake core whose chat is open and was dragged to 600 points, in a wide window.
fn chat_dragged_to_600(harness: &Harness<App>) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    app.apply(serde_json::from_value(payments_with_a_task()).unwrap());
    app.nav.chat.set_open(true);
    let mut settings = app.chat.settings();
    settings.chat_width = Some(640.0);
    settings.chat_open = Some(true);
    app.chat.settings = Some(settings);
    let mut runtime = Runtime::new(
        app,
        view,
        (1600.0, 1000.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    settle_chat(&mut runtime);
    runtime.update(|app, _| {
        app.nav.chat.set_width(600.0);
        app.keep_chat_width();
    });
    settle_chat(&mut runtime);
    runtime
}

fn settle_chat(runtime: &mut Runtime<App>) {
    for _ in 0..3 {
        runtime.update(|app, _| app.keep_chat_width());
        runtime.settle_all();
        runtime.frame(0.0);
    }
}

fn drawn_chat_width(runtime: &mut Runtime<App>) -> Option<f64> {
    within_bounds(&runtime.accessibility_json(), "inspector-pane")
}

#[test]
fn the_chat_keeps_the_width_it_was_dragged_to_on_every_page_and_project() {
    let harness = Harness::<App>::new();
    let mut runtime = chat_dragged_to_600(&harness);
    let saved = [json!({ "chatWidth": 600.0 })];
    assert_eq!(harness.fake.asked_of("setSettings"), saved);

    let visits = [
        "a Project never opened",
        "a Task",
        "Settings",
        "Machines",
        "Usage",
        "Workflows",
        "Artefacts",
        "Schedules",
        "the Project's Board",
        "the Flock's Board",
        "the Project again",
        "the Flock again",
    ];
    for page in visits {
        runtime.update(|app, tx| match page {
            "a Task" => app.open_card("inst-pc:t1"),
            "Settings" => app.open_page(Page::Settings),
            "Machines" => app.open_page(Page::Machines),
            "Usage" => app.open_page(Page::Usage),
            "Workflows" => app.open_page(Page::Workflows),
            "Artefacts" => app.open_page(Page::Artefacts),
            "Schedules" => app.open_page(Page::Schedules),
            "the Project's Board" => app.open_page(Page::Board),
            "the Flock's Board" | "the Flock again" => app.open_scope(None, tx),
            _ => app.open_scope(Some(payments()), tx),
        });
        settle_chat(&mut runtime);
        if page == "a Task" {
            let mut tab = String::new();
            runtime.update(|app, _| tab = app.record_tab().to_string());
            assert_eq!(tab, "overview", "the Task opens on its Overview");
            assert!(
                runtime
                    .elements()
                    .iter()
                    .any(|e| e.path.split('/').any(|key| key == "overview")),
                "the Task's Overview is shown"
            );
        }
        assert_eq!(
            drawn_chat_width(&mut runtime),
            Some(600.0),
            "drawn on {page}"
        );
        let mut width = 0.0;
        runtime.update(|app, _| width = app.nav.chat.width());
        assert_eq!(width, 600.0, "kept on {page}");
    }
    assert_eq!(
        harness.fake.asked_of("setSettings"),
        saved,
        "visiting pages saves no width"
    );
}

#[test]
fn a_narrow_window_narrows_a_projects_chat_and_widening_it_gives_the_chosen_width_back() {
    let harness = Harness::<App>::new();
    let mut runtime = chat_dragged_to_600(&harness);
    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    settle_chat(&mut runtime);

    runtime.set_viewport((1024.0, 700.0), 1.0);
    settle_chat(&mut runtime);
    assert_eq!(drawn_chat_width(&mut runtime), Some(320.0));

    runtime.set_viewport((1600.0, 1000.0), 1.0);
    settle_chat(&mut runtime);
    assert_eq!(drawn_chat_width(&mut runtime), Some(600.0));
    assert_eq!(
        harness.fake.asked_of("setSettings"),
        [json!({ "chatWidth": 600.0 })],
        "a width the window forced is not saved"
    );
}

#[test]
fn each_scope_keeps_whether_its_chat_is_open() {
    let harness = Harness::<App>::new();
    let mut runtime = chat_dragged_to_600(&harness);
    let open = |runtime: &mut Runtime<App>| {
        let mut open = false;
        runtime.update(|app, _| open = app.nav.chat.is_open());
        open
    };
    runtime.update(|app, _| app.toggle_chat());
    runtime.update(|app, tx| app.open_scope(Some(payments()), tx));
    assert!(open(&mut runtime), "a Project's chat starts open");
    runtime.update(|app, tx| app.open_scope(None, tx));
    assert!(!open(&mut runtime), "the Flock's chat stays closed");
}

fn unsorted_task(id: &str, name: &str) -> Value {
    task_card(id, name, json!({"projectId": null}))
}

#[test]
fn the_unsorted_row_counts_every_machines_tasks_in_no_project() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    app.apply(
        serde_json::from_value(board_of(vec![
            unsorted_task("t-1", "Refunds"),
            task_card("t-2", "Payouts", in_payments()),
        ]))
        .unwrap(),
    );
    let mut vm = snapshot("p-vm-mk", "vm-mk");
    vm["message"]["tasks"] = json!([
        unsorted_task("t-3", "Ledger"),
        task_card("t-4", "From an older host", json!({})),
    ]);
    app.apply(serde_json::from_value(vm).unwrap());
    let runtime = sized(app, 1600.0);
    let said = sidebar_said(&runtime);
    assert_eq!(said[..2], ["Board", "Unsorted (2)"], "{said:?}");
}

fn drag_onto(runtime: &mut Runtime<App>, card: &str, row: &str) {
    settled(runtime);
    let (x, y) = runtime.find(card).unwrap_or_else(|| panic!("no {card}"));
    let (to_x, to_y) = runtime.find(row).unwrap_or_else(|| panic!("no {row}"));
    runtime.pointer_move(x, y);
    runtime.frame(0.1);
    runtime.pointer_down(x, y);
    runtime.frame(0.1);
    runtime.pointer_move(x + 20.0, y);
    runtime.frame(0.1);
    runtime.pointer_move(to_x, to_y);
    runtime.frame(0.1);
    runtime.pointer_up(to_x, to_y);
    runtime.frame(0.1);
}

#[test]
fn a_card_dragged_onto_a_project_or_unsorted_is_filed_there_and_nowhere_else() {
    let harness = Harness::<App>::new();
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    harness.fake.will_answer("act", Ok(json!("1 filed")));
    let mut app = live_app(&harness, &[]);
    let mut payouts = task_card("t-2", "Payouts", in_payments());
    payouts["membershipSeq"] = json!(4.0);
    app.apply(
        serde_json::from_value(board_of(vec![unsorted_task("t-1", "Refunds"), payouts])).unwrap(),
    );
    let mut runtime = sized(app, 1600.0);
    drag_onto(
        &mut runtime,
        "card-t-1",
        "project-inst-mk-pc-project-payments",
    );
    drag_onto(&mut runtime, "card-t-2", "nav-unsorted");
    // A Task in a Project, so a row that wrongly took it as Unsorted would send a filing.
    drag_onto(&mut runtime, "card-t-2", "nav-machines");
    let filings: Vec<Value> = harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|asked| asked["action"].clone())
        .collect();
    assert_eq!(
        filings,
        [
            json!({"_tag": "TaskFile", "filings": [{"task": "t-1",
                "project": {"installation": "inst-mk-pc", "id": "project-payments"}}]}),
            json!({"_tag": "TaskFile", "filings": [{"task": "t-2", "expected": 4.0}]}),
        ]
    );
}

#[test]
fn choosing_a_project_in_the_sidebar_opens_its_page_on_the_board_tab_and_the_breadcrumb_names_it() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    app.apply(
        serde_json::from_value(board_of(vec![task_card(
            "t1",
            "Handle duplicate refunds",
            in_payments(),
        )]))
        .unwrap(),
    );
    let mut runtime = runtime(app);
    tap(&mut runtime, "project-inst-mk-pc-project-payments", 100.0);
    assert_eq!(label_of(&runtime, "breadcrumb"), "Board › Payments");
    assert_eq!(label_of(&runtime, "project-name"), "Payments");
    let tree = runtime.accessibility_json();
    let chosen: Vec<(&str, bool)> = [
        "project-tab-board",
        "project-tab-about",
        "project-tab-guidance",
    ]
    .into_iter()
    .map(|key| {
        let tab = keyed(&tree, key).unwrap_or_else(|| panic!("no {key}"));
        let selected = tab["states"]
            .as_array()
            .is_some_and(|states| states.iter().any(|s| s == "selected"));
        (key, selected)
    })
    .collect();
    assert_eq!(
        chosen,
        [
            ("project-tab-board", true),
            ("project-tab-about", false),
            ("project-tab-guidance", false),
        ]
    );
    assert!(
        element(&runtime, "card-t1").is_some(),
        "the Board tab is the Project's board"
    );
}

#[test]
fn a_machines_served_suggestions_are_suggested_rows_under_the_projects_and_an_older_host_adds_none()
{
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    let mut pc = board_of(vec![
        unsorted_task("t-1", "Refunds"),
        unsorted_task("t-2", "Ledger"),
    ]);
    pc["message"]["suggestions"] = json!([
        {"key": "repo:github.com/cego/content", "name": "Content",
            "repository": "github.com/cego/content", "forge": "github", "tasks": ["t-1"]},
        {"key": "linear:lp-1", "name": "Ledger v2", "linear": {"id": "lp-1", "name": "Ledger v2",
            "url": "https://linear.app/cego/project/ledger-v2"}, "tasks": ["t-2"]},
    ]);
    app.apply(serde_json::from_value(pc).unwrap());
    let mut older = snapshot("p-vm-mk", "vm-mk");
    older["message"]["tasks"] = json!([unsorted_task("t-3", "Docs")]);
    app.apply(serde_json::from_value(older).unwrap());
    let runtime = sized(app, 1600.0);
    let said = sidebar_said(&runtime);
    let projects = said
        .iter()
        .position(|s| s == "Projects:")
        .expect("Projects");
    let archived = said.iter().position(|s| s == "Archived").expect("Archived");
    let suggested: Vec<&str> = said[projects..archived]
        .iter()
        .filter(|s| s.ends_with("(suggested)"))
        .map(String::as_str)
        .collect();
    assert_eq!(
        suggested,
        ["Content (suggested)", "Ledger v2 (suggested)"],
        "{said:?}"
    );
    assert_eq!(
        said.iter().filter(|s| s.ends_with("(suggested)")).count(),
        2,
        "vm-mk serves none: {said:?}"
    );
}

use collie_desktop_board::shell::panes::{self, Side, Window};
use collie_desktop_terminal::view::Link;
use std::sync::{Arc, Mutex};
use support::pane::{Panes, Queued, pane_core_logged, until};

type Windows = Arc<Mutex<Vec<(usize, Window)>>>;

const LIVE_CHAT: &str =
    r#"{"terminal": "t1-chat", "harness": "claude", "model": "opus", "status": "blocked"}"#;

/// mk-pc's board, where Handle duplicate refunds has a builder at work and its Task chat live and
/// Rename the ledger has no Task chat, over a core that keeps what each pane is asked and sent.
fn terminals_board(harness: &Harness<App>) -> (Runtime<App>, Queued, Panes, Windows) {
    let mut app = live_app(harness, &[]);
    let agents = json!({"agents": [{"name": "build", "status": "working", "now": null, "run": "r-t1"}],
        "chat": serde_json::from_str::<Value>(LIVE_CHAT).unwrap()});
    app.apply(
        serde_json::from_value(board_of(vec![
            task_card("t1", "Handle duplicate refunds", agents),
            task_card("t2", "Rename the ledger", json!({})),
        ]))
        .unwrap(),
    );
    let (client, _, _, log) = pane_core_logged();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    app.go_to = Some(panes::opener(
        client,
        Arc::new(move |change| into.lock().unwrap().push(change)),
    ));
    let windows: Windows = Arc::default();
    let asked = windows.clone();
    app.pop_window = Some(Box::new(move |n, window, _: &str| {
        asked.lock().unwrap().push((n, window))
    }));
    (runtime(app), queued, log, windows)
}

/// The switcher's list as it reads: each group's heading, then its items' names.
fn switcher_said(runtime: &Runtime<App>) -> Vec<String> {
    runtime
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| {
            let key = e.key.as_deref()?;
            if key.starts_with("switcher-group-") {
                e.text.clone()
            } else if key.starts_with("switcher-item-") {
                e.label.clone()
            } else {
                None
            }
        })
        .collect()
}

fn type_in(runtime: &mut Runtime<App>, text: &str) {
    press(runtime, rune::Key::Text(text.into()), rune::Mods::default());
}

fn chosen(node: &Value, name: &str) -> bool {
    let checked = node["states"]
        .as_array()
        .is_some_and(|states| states.iter().any(|s| s == "selected"));
    (node["name"] == name && checked)
        || node["children"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|child| chosen(child, name))
}

fn choose_item(runtime: &mut Runtime<App>, name: &str) {
    let mut downs = 0;
    while !chosen(&runtime.accessibility_json(), name) {
        downs += 1;
        assert!(
            downs < 30,
            "the arrows never reach {name}: {:?}",
            switcher_said(runtime)
        );
        press(runtime, rune::Key::Down, rune::Mods::default());
    }
    press(runtime, rune::Key::Enter, rune::Mods::default());
}

fn shown_is(app: &App, agent: &str) -> bool {
    app.pane(Side::Shown)
        .is_some_and(|held| held.agent.as_deref() == Some(agent) && held.link() == Link::Live)
}

#[test]
fn ctrl_k_lists_a_tasks_live_chat_under_terminals_with_its_status_and_enter_draws_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, queued, log, _) = terminals_board(&harness);
    ctrl_k(&mut runtime);
    type_in(&mut runtime, "dupl");
    let said = switcher_said(&runtime);
    let terminals = said
        .iter()
        .position(|s| s == "Terminals")
        .unwrap_or_else(|| panic!("no Terminals group: {said:?}"));
    assert_eq!(
        said[terminals + 1],
        "Handle duplicate refunds · Task chat · Waiting on you"
    );
    choose_item(
        &mut runtime,
        "Handle duplicate refunds · Task chat · Waiting on you",
    );
    until(&mut runtime, &queued, |app| shown_is(app, "t1-chat"));
    let open = runtime
        .state
        .record
        .open
        .as_ref()
        .expect("a record is open");
    assert_eq!(open.run, "r-t1");
    assert_eq!(runtime.state.record_tab(), "terminal");
    assert_eq!(
        log.lock().unwrap().asked.len(),
        1,
        "only the Task chat is attached"
    );
    assert!(
        harness.fake.asked_of("taskChat").is_empty(),
        "a live Task chat is drawn without asking its host to open it"
    );
}

#[test]
fn ctrl_k_lists_every_tasks_chat_live_ones_first_before_anything_is_typed() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, _, _) = terminals_board(&harness);
    ctrl_k(&mut runtime);
    let said = switcher_said(&runtime);
    let terminals = said
        .iter()
        .position(|s| s == "Terminals")
        .unwrap_or_else(|| panic!("no Terminals group: {said:?}"));
    assert_eq!(
        said[terminals + 1..],
        [
            "Handle duplicate refunds · Task chat · Waiting on you",
            "Rename the ledger · Task chat · Not started",
        ]
    );
}

#[test]
fn in_a_small_window_the_switcher_scrolls_its_results_to_the_chosen_task_chat() {
    let harness = Harness::<App>::new();
    let mut app = live_app(&harness, &[]);
    let names = [
        "Handle duplicate refunds",
        "Rename the ledger",
        "Split the invoices",
        "Retry failed payouts",
        "Archive old receipts",
        "Audit the refunds",
        "Merge customer records",
        "Close stale disputes",
    ];
    app.apply(
        serde_json::from_value(board_of(
            names
                .iter()
                .enumerate()
                .map(|(n, name)| task_card(&format!("t{n}"), name, json!({})))
                .collect(),
        ))
        .unwrap(),
    );
    let mut runtime = runtime(app);
    runtime.set_viewport((800.0, 480.0), 1.0);
    runtime.frame(1.0);
    ctrl_k(&mut runtime);
    let last = "Close stale disputes · Task chat · Not started";
    let mut downs = 0;
    while !chosen(&runtime.accessibility_json(), last) {
        downs += 1;
        assert!(downs < 60, "the arrows never reach {last}");
        press(&mut runtime, rune::Key::Down, rune::Mods::default());
    }
    for at in 2..6 {
        runtime.frame(at as f64);
    }
    assert_in_results(&runtime, |e| e.label.as_deref() == Some(last));

    type_in(&mut runtime, "a");
    for at in 6..10 {
        runtime.frame(at as f64);
    }
    let first = runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some("switcher-item-0"))
        .and_then(|e| e.label)
        .expect("a result for “a”");
    assert!(
        chosen(&runtime.accessibility_json(), &first),
        "a new query chooses its first result"
    );
    assert_in_results(&runtime, |e| e.key.as_deref() == Some("switcher-item-0"));

    press(&mut runtime, rune::Key::Backspace, rune::Mods::default());
    for at in 10..14 {
        runtime.frame(at as f64);
    }
    let first = runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some("switcher-item-0"))
        .and_then(|e| e.label)
        .expect("a result with nothing typed");
    assert!(
        chosen(&runtime.accessibility_json(), &first),
        "undoing an edit chooses the first result, not the one the arrows left"
    );
    assert_in_results(&runtime, |e| e.key.as_deref() == Some("switcher-item-0"));
}

fn assert_in_results(runtime: &Runtime<App>, is: impl Fn(&rune::ElementInfo) -> bool) {
    let elements = runtime.elements();
    let live = || elements.iter().filter(|e| !e.exiting);
    let [_, list_top, _, list_height] = live()
        .find(|e| e.key.as_deref() == Some("switcher-list"))
        .expect("the results")
        .rect;
    let found = live().find(|e| is(e)).expect("the chosen result");
    let [_, top, _, height] = found.rect;
    assert!(
        top >= list_top && top + height <= list_top + list_height,
        "{:?} at {top}..{} is outside the results at {list_top}..{}",
        found.label,
        top + height,
        list_top + list_height
    );
}

#[test]
fn choosing_a_task_chat_not_live_takes_task_chat_before_it_is_drawn() {
    let harness = Harness::<App>::new();
    let (mut runtime, queued, log, _) = terminals_board(&harness);
    ctrl_k(&mut runtime);
    type_in(&mut runtime, "ledger");
    choose_item(&mut runtime, "Rename the ledger · Task chat · Not started");
    assert_eq!(
        harness.fake.asked_of("taskChat"),
        [json!({"installation": "inst-mk-pc", "task": "t2"})]
    );
    assert!(
        runtime.state.pane(Side::Shown).is_none(),
        "nothing drawn before it opens"
    );
    assert!(log.lock().unwrap().asked.is_empty());
    harness.fake.answer(
        "taskChat",
        Ok(
            json!({"_tag": "Opened", "chat": {"terminal": "t2-chat", "harness": "claude",
            "model": "opus", "attach": "hc attach t2-chat"}}),
        ),
    );
    support::settle(&harness, &mut runtime);
    until(&mut runtime, &queued, |app| shown_is(app, "t2-chat"));
    assert_eq!(runtime.state.record_tab(), "terminal");
    assert_eq!(
        runtime.state.record.open.as_ref().map(|r| r.run.as_str()),
        Some("r-t2")
    );
}

#[test]
fn a_popped_pane_and_one_drawn_in_the_record_are_each_focused_where_they_are() {
    let harness = Harness::<App>::new();
    let (mut runtime, queued, log, windows) = terminals_board(&harness);
    runtime
        .state
        .go_to_pane("inst-mk-pc".into(), "r-t1".into(), "mk-pc".into());
    until(&mut runtime, &queued, |app| shown_is(app, "build"));
    runtime.update(|app, _| app.pop_out(Side::Shown));
    until(&mut runtime, &queued, |app| shown_is(app, "t1-chat"));
    let attached = log.lock().unwrap().asked.len();
    windows.lock().unwrap().clear();
    let chat = runtime.state.pane(Side::Shown).expect("the chat").id;

    tap(&mut runtime, "quick-switcher", 100.0);
    type_in(&mut runtime, "dupl");
    let said = switcher_said(&runtime);
    let at = |name: &str| said.iter().position(|s| s == name);
    assert!(
        at("Handle duplicate refunds · build · Working").is_some()
            && at("Handle duplicate refunds · Task chat · Waiting on you").is_some(),
        "each drawn pane is listed once: {said:?}"
    );
    assert_eq!(
        said.iter().filter(|s| s.contains("Task chat")).count(),
        1,
        "the drawn Task chat is listed once: {said:?}"
    );
    choose_item(&mut runtime, "Handle duplicate refunds · build · Working");
    assert_eq!(
        *windows.lock().unwrap(),
        [(0, Window::Focus)],
        "its window is brought forward"
    );

    tap(&mut runtime, "quick-switcher", 400.0);
    type_in(&mut runtime, "dupl");
    choose_item(
        &mut runtime,
        "Handle duplicate refunds · Task chat · Waiting on you",
    );
    assert!(runtime.state.nav.switcher.is_none(), "the switcher closed");
    type_in(&mut runtime, "x");
    let typed = support::pane::typed_settled(&mut runtime, &log);
    assert_eq!(
        typed,
        [(chat.to_string(), "x".to_string())],
        "keys reach the record's chat"
    );
    assert_eq!(
        log.lock().unwrap().asked.len(),
        attached,
        "nothing is attached twice"
    );
    assert_eq!(runtime.state.pane(Side::Shown).map(|h| h.id), Some(chat));
    assert!(harness.fake.asked_of("taskChat").is_empty());
}

#[test]
fn a_long_project_name_gives_way_so_the_place_stays_beside_it_in_a_narrow_window() {
    let crumbs = |project: &str| -> Vec<[f32; 4]> {
        let harness = Harness::<App>::new();
        let mut app = live_app(&harness, &[]);
        let mut board = board_of(vec![task_card(
            "t1",
            "Handle duplicate refunds",
            in_payments(),
        )]);
        board["message"]["projects"][0]["name"] = json!(project);
        app.apply(serde_json::from_value(board).unwrap());
        let mut runtime = Runtime::new(
            app,
            view,
            (960.0, 720.0),
            Env {
                system_dark: true,
                scale: 1.0,
            },
        );
        runtime.on_key = Some(collie_desktop_board::shell::on_key);
        runtime.frame(0.0);
        let rect = |runtime: &Runtime<App>, key: &str| {
            element(runtime, key)
                .unwrap_or_else(|| panic!("no {key}"))
                .rect
        };
        tap(&mut runtime, "card-t1-name", 100.0);
        let on_task = [
            rect(&runtime, "trailing"),
            rect(&runtime, "crumb-board"),
            rect(&runtime, "crumb-task"),
        ];
        tap(&mut runtime, "crumb-project", 600.0);
        tap(&mut runtime, "project-tab-about", 1200.0);
        let mut all = on_task.to_vec();
        all.extend([rect(&runtime, "trailing"), rect(&runtime, "crumb-here")]);
        all
    };
    let short = crumbs("Payments");
    let long = crumbs("CustomerAccountsAndPaymentsReconciliationPlatform");
    let right = |r: [f32; 4]| r[0] + r[2];
    for (controls, place) in [(long[0], long[2]), (long[3], long[4])] {
        assert!(
            right(place) <= controls[0],
            "the place {place:?} ends before the toolbar's controls {controls:?}"
        );
    }
    assert!(long[2][2] >= 80.0, "the Task keeps room: {:?}", long[2]);
    assert_eq!(long[1][2], short[1][2], "Board is not cut");
    assert_eq!(long[4][2], short[4][2], "About is not cut");
}
