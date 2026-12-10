//! The window's frame and the view's calls to the core, without a window or a core.

mod support;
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
fn the_toolbar_says_each_accounts_busiest_window_and_opens_the_usage_page() {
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
    let usage = runtime
        .elements()
        .iter()
        .find(|e| e.key.as_deref() == Some("usage"))
        .map(|e| e.label.clone())
        .expect("the toolbar's Usage");
    assert_eq!(usage.as_deref(), Some("Usage: Claude 72%, ChatGPT out"));
    tap(&mut runtime, "usage", 100.0);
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
        "id": "t1", "name": "Ask", "project": "content", "state": "blocked", "steps": [],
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

#[test]
fn the_closed_chat_toggle_carries_what_waits_on_you_in_the_pages_scope() {
    let mut runtime = runtime(support::busy_board());
    let toggle = |runtime: &Runtime<App>| {
        let elements = runtime.elements();
        let label = |key: &str| {
            elements
                .iter()
                .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
                .map(|e| e.label.clone().or(e.text.clone()).unwrap_or_default())
        };
        (label("open-chat").unwrap(), label("open-chat-waiting"))
    };
    assert_eq!(
        toggle(&runtime),
        ("Show the chat: 1 waits on you".into(), Some("1".into()))
    );
    runtime.update(|app, tx| {
        app.open_scope(
            Some(collie_desktop_board::board::model::Scope {
                installation: "inst-pc".into(),
                id: "ledger".into(),
            }),
            tx,
        );
    });
    runtime.settle_all();
    runtime.frame(0.0);
    assert_eq!(toggle(&runtime), ("Show the chat".into(), None));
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
