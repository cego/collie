//! A Project's Project Manager tab: its state strip, fallback notice, terminal and side tabs
//! from the served face and the `manager` call, and the actions each control sends.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::clock::epoch_ms;
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::{FlockItem, TerminalPayload};
use collie_desktop_terminal::view::Tab;
use rune::Runtime;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{flock_app, path_of, runtime, said, settle, tap};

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

fn snapshot(projects: Vec<Value>, tasks: Value) -> FlockItem {
    serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": tasks, "seq": 1, "projects": projects },
    }))
    .unwrap()
}

fn board(manager: Option<Value>) -> FlockItem {
    snapshot(vec![project("pay", "Payments", manager)], json!([]))
}

fn task(name: &str, run: &str) -> Value {
    json!({ "id": format!("t-{run}"), "name": name, "project": "pay", "state": "active",
        "steps": [], "sentence": "", "age": "5m", "drift": null, "held": null, "heldBy": null,
        "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
        "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": run, "runs": [run], "at": 0.0 })
}

fn scope(id: &str) -> collie_desktop_board::board::model::Scope {
    collie_desktop_board::board::model::Scope {
        installation: "i-vm".into(),
        id: id.into(),
    }
}

fn redraw(runtime: &mut Runtime<App>) {
    runtime.invalidate();
    runtime.frame(1.0);
}

fn report(over: Value) -> Value {
    let mut report = json!({
        "wakes": [{ "at": "2026-12-09T11:56:00.000Z", "by": "news", "omitted": 0,
            "delivery": "read", "items": [{ "key": "k1", "run": "r-1",
                "text": "Refunds: its Run ended", "at": "2026-12-09T11:55:00.000Z",
                "significance": "decision" }] }],
        "rotations": [{ "at": "2026-12-08T09:00:00.000Z", "cause": "size",
            "harness": "claude", "model": "opus", "effort": "high" }],
        "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": true },
            { "harness": "codex", "model": "gpt-6.2-sol", "effort": null, "running": false },
        ],
        "usage": { "turns": 14, "tokens": 182000.0, "context": 41000.0, "perTurn": 1.4 },
        "held": [],
        "policy": { "routine": "warm", "checkIn": "off" },
    });
    for (key, value) in over.as_object().unwrap() {
        report[key] = value.clone();
    }
    report
}

type Asked = Arc<Mutex<Vec<TerminalPayload>>>;

/// Payments on the vm with `manager` served, its Project Manager tab opened and answered.
fn opened(harness: &Harness<App>, manager: Value, read: Value) -> (Runtime<App>, f64, Asked) {
    let mut app = flock_app(harness);
    app.board.clock = epoch_ms(NOW);
    let asked: Asked = Arc::default();
    let panes = asked.clone();
    app.go_to = Some(Box::new(move |payload, machine, _| {
        panes.lock().unwrap().push(payload);
        Tab::new(None, machine, 100, 30)
    }));
    app.apply(board(Some(manager)));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| {
        app.open_scope(
            Some(collie_desktop_board::board::model::Scope {
                installation: "i-vm".into(),
                id: "pay".into(),
            }),
            tx,
        )
    });
    let mut at = 2000.0;
    runtime.frame_at(at);
    tap(&mut runtime, "project-tab-manager", &mut at);
    harness.fake.answer("manager", Ok(read));
    harness.fake.answer(
        "projectHandover",
        Ok(json!("1 open commitment(s).\n- complete: true")),
    );
    settle(harness, &mut runtime);
    runtime.frame_at(at);
    (runtime, at, asked)
}

fn acted(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|one| {
            assert_eq!(one["installation"], "i-vm");
            one["action"].clone()
        })
        .collect()
}

fn shows(runtime: &Runtime<App>, key: &str) -> bool {
    path_of(runtime, key).is_some()
}

#[test]
fn opening_the_tab_opens_the_manager_and_draws_its_terminal_on_the_projects_machine() {
    let harness = Harness::<App>::new();
    let (runtime, _, asked) = opened(&harness, face(json!({})), report(json!({})));
    assert_eq!(runtime.state.nav.page, Page::Manager);
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ManagerOpen", "project": "pay" })]
    );
    assert_eq!(
        harness.fake.asked_of("manager"),
        [json!({ "installation": "i-vm", "project": "pay" })]
    );
    let panes = asked.lock().unwrap();
    assert_eq!(panes.len(), 1);
    assert_eq!(panes[0].installation, "i-vm");
    assert_eq!(panes[0].terminal.as_deref(), Some("collie-manager-pay"));
    assert!(shows(&runtime, "pane-manager"));
    assert!(said(&runtime, "Project Manager terminal"));
    assert!(said(
        &runtime,
        "Harness and model: Claude Code · opus · high"
    ));
}

#[test]
fn the_strip_says_each_state_with_what_woke_it_the_turns_the_cache_and_the_context() {
    let harness = Harness::<App>::new();
    let woke = json!({ "at": "2026-12-09T11:56:00.000Z", "by": "news" });
    let (mut runtime, _, _) = opened(
        &harness,
        face(json!({ "woke": woke, "lastTurnEnded": "2026-12-09T11:58:00.000Z" })),
        report(json!({})),
    );
    assert!(said(&runtime, "Project Manager: Asleep"));
    assert!(said(
        &runtime,
        "Wakes on urgent News · last woken 4 minutes ago by Refunds: its Run ended"
    ));
    assert!(said(&runtime, "Turns today: 14"));
    assert!(said(&runtime, "Cache: warm, cools in 3 min"));
    assert!(said(&runtime, "Context: 41k tokens"));
    for (state, word, by, line) in [
        ("woken", "Woken", "tell", "Woken 4 minutes ago by a message"),
        (
            "working",
            "Working",
            "check-in",
            "Woken 4 minutes ago by its check-in",
        ),
        (
            "waiting",
            "Waiting on you",
            "turn",
            "Woken 4 minutes ago by what waited for its turn to end",
        ),
    ] {
        let woke = json!({ "at": "2026-12-09T11:56:00.000Z", "by": by });
        runtime
            .state
            .apply(board(Some(face(json!({ "state": state, "woke": woke })))));
        runtime.invalidate();
        runtime.frame(1.0);
        assert!(
            said(&runtime, &format!("Project Manager: {word}")),
            "{state}"
        );
        assert!(said(&runtime, line), "{state}: {line}");
        assert!(said(&runtime, "Cache: cold"), "{state}: no turn has ended");
    }
    runtime.state.apply(board(Some(face(
        json!({ "lastTurnEnded": "2026-12-09T11:54:00.000Z" }),
    ))));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(said(&runtime, "Cache: cold"), "past five minutes");
    assert!(said(&runtime, "Wakes on urgent News · not woken yet"));
}

#[test]
fn the_fallback_notice_draws_only_while_a_fallback_is_served() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, _) = opened(&harness, face(json!({})), report(json!({})));
    assert!(!shows(&runtime, "manager-fallback"));
    runtime.state.apply(board(Some(face(json!({
        "harness": "codex", "model": "gpt-6.2-sol",
        "fallback": { "from": "claude/opus", "why": "Claude usage ran out" },
    })))));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(shows(&runtime, "manager-fallback"));
    assert!(said(
        &runtime,
        "Moved to Codex · gpt-6.2-sol: Claude usage ran out"
    ));
}

#[test]
fn wake_now_pause_resume_and_rotate_now_each_send_their_action_with_the_project() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-wake", &mut at);
    tap(&mut runtime, "manager-pause", &mut at);
    runtime
        .state
        .apply(board(Some(face(json!({ "paused": true })))));
    tap(&mut runtime, "manager-pause", &mut at);
    tap(&mut runtime, "manager-tab-agent", &mut at);
    tap(&mut runtime, "manager-rotate", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerTell", "project": "pay" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "paused": true }),
            json!({ "_tag": "ManagerSet", "project": "pay", "paused": false }),
            json!({ "_tag": "ManagerRotate", "project": "pay" }),
        ]
    );
}

#[test]
fn the_header_says_whose_agent_it_is_and_resets_the_project() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    assert!(shows(&runtime, "manager-header/manager-whose"));
    assert!(said(&runtime, "Your default"));
    assert!(!said(&runtime, "Overridden for this Project"));
    assert!(
        !shows(&runtime, "manager-default"),
        "nothing to go back from"
    );
    runtime
        .state
        .apply(board(Some(face(json!({ "overridden": true })))));
    runtime.invalidate();
    runtime.frame_at(at);
    assert!(said(&runtime, "Overridden for this Project"));
    assert!(!said(&runtime, "Your default"));
    tap(&mut runtime, "manager-default", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [json!({ "_tag": "ManagerSet", "project": "pay", "default": true })]
    );
}

#[test]
fn news_and_wakes_lists_each_wake_with_what_it_carried_and_sets_the_check_in() {
    let harness = Harness::<App>::new();
    let held = json!([{ "key": "k2", "run": "r-2", "text": "Ledger: a merge request opened",
        "at": "2026-12-09T11:59:00.000Z", "significance": "routine" }]);
    let (mut runtime, mut at, _) = opened(
        &harness,
        face(json!({ "held": 1.0 })),
        report(json!({ "held": held })),
    );
    tap(&mut runtime, "manager-tab-news", &mut at);
    assert!(said(&runtime, "Refunds: its Run ended"));
    assert!(said(&runtime, "Ledger: a merge request opened"));
    tap(&mut runtime, "manager-check-in-30m", &mut at);
    tap(&mut runtime, "manager-routine-next", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "wake": { "checkIn": "30m" } }),
            json!({ "_tag": "ManagerSet", "project": "pay", "wake": { "routine": "next" } }),
        ]
    );
}

#[test]
fn a_host_serving_no_manager_or_refusing_the_manager_call_has_no_project_manager_tab() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(board(None));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| {
        app.open_scope(
            Some(collie_desktop_board::board::model::Scope {
                installation: "i-vm".into(),
                id: "pay".into(),
            }),
            tx,
        )
    });
    runtime.frame(1.0);
    assert!(shows(&runtime, "project-tab-about"));
    assert!(!shows(&runtime, "project-tab-manager"));

    runtime.state.apply(board(Some(face(json!({})))));
    let mut at = 2000.0;
    tap(&mut runtime, "project-tab-manager", &mut at);
    harness.fake.refuse("manager", "unknown request manager");
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(!shows(&runtime, "project-tab-manager"));
    assert_eq!(runtime.state.nav.page, Page::Board);
}

fn window(label: &str, used: f64) -> Value {
    json!({ "kind": "session", "label": label, "model": null, "usedPercent": used,
        "resetsAt": "2026-12-09T14:00:00.000Z", "reached": false })
}

fn reading(subscription: &str, windows: Value) -> Value {
    json!({ "subscription": subscription, "account": null, "accountLabel": null, "plan": null,
        "windows": windows, "at": NOW, "source": "claude-usage", "problem": null })
}

#[test]
fn the_agent_tab_shows_the_running_subscriptions_own_window_on_the_projects_machine() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    runtime.state.pages.usage.machines = serde_json::from_value(json!([
        { "profile": "local", "name": "mk-pc", "problem": null,
            "readings": [reading("claude", json!([window("5-hour", 99.0)]))] },
        { "profile": "p-vm", "name": "vm", "problem": null, "readings": [
            reading("claude", json!([window("5-hour", 42.0), window("weekly", 71.0)])),
            reading("chatgpt", json!([window("5-hour", 10.0)])),
        ] },
    ]))
    .unwrap();
    tap(&mut runtime, "manager-tab-agent", &mut at);
    assert!(said(
        &runtime,
        "Claude subscription: 5-hour 42% used · weekly 71% used"
    ));
    assert!(
        !said(&runtime, "Claude subscription: 5-hour 99%"),
        "another Machine's account"
    );
    runtime.state.apply(board(Some(face(json!({
        "harness": "codex", "model": "gpt-6.2-sol",
        "fallback": { "from": "claude/opus", "why": "Claude usage ran out" },
    })))));
    redraw(&mut runtime);
    assert!(said(&runtime, "ChatGPT subscription: 5-hour 10% used"));
}

#[test]
fn the_strip_names_the_news_and_the_task_that_woke_the_manager() {
    let harness = Harness::<App>::new();
    let woke = json!({ "at": "2026-12-09T11:56:00.000Z", "by": "news" });
    let wakes = json!([{ "at": "2026-12-09T11:56:00.000Z", "by": "news", "omitted": 3,
        "delivery": "read", "items": [
            { "key": "k2", "run": "r-9", "text": "Ledger is ready to try",
                "at": "2026-12-09T11:50:00.000Z", "significance": "routine" },
            { "key": "k1", "run": "r-1", "text": "a pending Choice",
                "at": "2026-12-09T11:55:00.000Z", "significance": "decision" }] },
        { "at": "2026-12-09T11:58:00.000Z", "by": "tell", "omitted": 0, "delivery": "read",
            "words": "Look at Ledger", "items": [{ "key": "k3", "run": "r-1",
                "text": "a Run ended", "at": "2026-12-09T11:57:00.000Z",
                "significance": "consequential" }] }]);
    let manager = face(json!({ "state": "working", "woke": woke }));
    let (mut runtime, _, _) = opened(&harness, manager.clone(), report(json!({ "wakes": wakes })));
    runtime.state.apply(snapshot(
        vec![project("pay", "Payments", Some(manager))],
        json!([task("Refunds", "r-1"), task("Ledger", "r-9")]),
    ));
    redraw(&mut runtime);
    assert!(said(
        &runtime,
        "Woken 4 minutes ago by a pending Choice on Refunds and 1 more"
    ));
    assert!(!said(&runtime, "and 4 more"), "News not carried");

    let told = face(json!({ "state": "working",
        "woke": { "at": "2026-12-09T11:58:00.000Z", "by": "tell" } }));
    runtime.state.apply(snapshot(
        vec![project("pay", "Payments", Some(told))],
        json!([task("Refunds", "r-1"), task("Ledger", "r-9")]),
    ));
    redraw(&mut runtime);
    assert!(said(&runtime, "Woken 2 minutes ago by a message"));
}

#[test]
fn a_rotation_held_through_a_turn_is_said_as_the_rotation_not_as_news() {
    let harness = Harness::<App>::new();
    let woke = json!({ "at": "2026-12-09T11:58:00.000Z", "by": "turn" });
    let wakes = json!([{ "at": "2026-12-09T11:58:00.000Z", "by": "turn", "omitted": 0,
        "delivery": "read", "items": [], "rotation": "asked" }]);
    let (mut runtime, mut at, _) = opened(
        &harness,
        face(json!({ "state": "working", "woke": woke })),
        report(json!({ "wakes": wakes })),
    );
    tap(&mut runtime, "manager-tab-news", &mut at);
    assert!(said(
        &runtime,
        "Woken 2 minutes ago by its rotation (asked)"
    ));
    assert!(said(&runtime, "2 minutes ago by its rotation (asked)"));
    assert!(!said(&runtime, "News held"));
}

#[test]
fn a_resume_that_rotated_keeps_its_own_cause_with_the_rotation_beside_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(
        &harness,
        face(json!({ "paused": true })),
        report(json!({ "wakes": [] })),
    );
    tap(&mut runtime, "manager-tab-agent", &mut at);
    tap(&mut runtime, "manager-rotate", &mut at);
    harness
        .fake
        .answer("act", Ok(json!("It rotates when you resume it.")));
    settle(&harness, &mut runtime);
    harness
        .fake
        .answer("manager", Ok(report(json!({ "wakes": [] }))));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "manager-tab-news", &mut at);
    tap(&mut runtime, "manager-pause", &mut at);
    harness.fake.answer("act", Ok(json!("Resumed.")));
    settle(&harness, &mut runtime);
    let wakes = json!([{ "at": "2026-12-09T11:58:00.000Z", "by": "resume", "omitted": 0,
        "delivery": "read", "items": [], "rotation": "asked" }]);
    harness
        .fake
        .answer("manager", Ok(report(json!({ "wakes": wakes.clone() }))));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(
        &runtime,
        "2 minutes ago by its resume, rotated (asked)"
    ));

    let woke = json!({ "at": "2026-12-09T11:58:00.000Z", "by": "resume" });
    runtime
        .state
        .apply(board(Some(face(json!({ "state": "woken", "woke": woke })))));
    harness
        .fake
        .answer("manager", Ok(report(json!({ "wakes": wakes }))));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Woken 2 minutes ago by its resume"));
    assert!(!said(&runtime, "by its rotation"));
}

#[test]
fn only_the_providers_a_subscription_serves_show_its_window() {
    let harness = Harness::<App>::new();
    let pi = face(json!({ "harness": "opencode", "model": "openai-codex/gpt-5.6-sol" }));
    let (mut runtime, mut at, _) = opened(&harness, pi, report(json!({})));
    runtime.state.pages.usage.machines = serde_json::from_value(json!([
        { "profile": "p-vm", "name": "vm", "problem": null,
            "readings": [reading("chatgpt", json!([window("5-hour", 10.0)]))] },
    ]))
    .unwrap();
    tap(&mut runtime, "manager-tab-agent", &mut at);
    assert!(said(&runtime, "ChatGPT subscription: 5-hour 10% used"));

    runtime.state.apply(board(Some(face(
        json!({ "harness": "pi", "model": "openai/gpt-5.6" }),
    ))));
    redraw(&mut runtime);
    assert!(!said(&runtime, "subscription"), "an API key has no window");
}

#[test]
fn a_manager_gone_from_the_board_leaves_its_tab_for_the_project_board() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, _) = opened(&harness, face(json!({})), report(json!({})));
    runtime.state.apply(board(None));
    redraw(&mut runtime);
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert!(runtime.state.manager.is_none(), "its terminal given back");
}

#[test]
fn a_rotation_under_the_same_terminal_name_attaches_the_new_terminal() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, asked) = opened(&harness, face(json!({})), report(json!({})));
    assert_eq!(asked.lock().unwrap().len(), 1);
    runtime.state.apply(board(Some(face(json!({
        "rotated": { "at": "2026-12-09T11:59:00.000Z", "cause": "asked" },
    })))));
    let attached = asked.lock().unwrap();
    assert_eq!(attached.len(), 2);
    assert_eq!(attached[1].terminal.as_deref(), Some("collie-manager-pay"));
}

#[test]
fn the_agent_tab_keeps_edited_fallbacks_while_the_header_follows_the_host() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-tab-agent", &mut at);
    assert!(!shows(&runtime, "manager-agent-input"));
    for level in ["low", "medium", "high", "xhigh", "max"] {
        assert!(!shows(&runtime, &format!("manager-effort-{level}")));
    }
    runtime.update(|app, _| {
        app.pages
            .manager
            .fallbacks
            .replace_text("pi/sonnet, codex/gpt-7")
    });
    runtime
        .state
        .apply(board(Some(face(json!({ "state": "working" })))));
    let chain = json!([
        { "harness": "claude", "model": "sonnet", "effort": "low", "running": true },
        { "harness": "codex", "model": "gpt-7", "effort": null, "running": false },
    ]);
    harness
        .fake
        .answer("manager", Ok(report(json!({ "agent": chain }))));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Model: sonnet"));
    assert_eq!(
        runtime.state.pages.manager.fallbacks.text,
        "pi/sonnet, codex/gpt-7"
    );
    tap(&mut runtime, "manager-override", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "fallbacks": ["pi/sonnet","codex/gpt-7"] })
        ]
    );
}

#[test]
fn the_open_tab_reads_the_manager_again_after_an_action_or_a_changed_face() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-tab-news", &mut at);
    tap(&mut runtime, "manager-check-in-30m", &mut at);
    harness
        .fake
        .answer("act", Ok(json!("The check-in is every 30 minutes.")));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("manager").len(), 2);
    let wakes = json!([{ "at": "2026-12-09T11:59:00.000Z", "by": "check-in", "omitted": 0,
        "delivery": "read", "items": [], "words": "Ledger merged" }]);
    harness.fake.answer(
        "manager",
        Ok(report(
            json!({ "wakes": wakes, "policy": { "checkIn": "30m" } }),
        )),
    );
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Ledger merged"));

    runtime
        .state
        .apply(board(Some(face(json!({ "state": "working" })))));
    assert_eq!(harness.fake.asked_of("manager").len(), 3);
    let opens = acted(&harness)
        .into_iter()
        .filter(|one| one["_tag"] == "ManagerOpen")
        .count();
    assert_eq!(opens, 1, "a read again is not another open");
}

fn open_manager(
    harness: &Harness<App>,
    runtime: &mut Runtime<App>,
    id: &str,
    read: Value,
    at: &mut f64,
) {
    runtime.update(|app, tx| app.open_scope(Some(scope(id)), tx));
    runtime.frame_at(*at);
    tap(runtime, "project-tab-manager", at);
    harness.fake.answer("manager", Ok(read));
    harness
        .fake
        .answer("projectHandover", Ok(json!("Nothing owed.")));
    settle(harness, runtime);
    tap(runtime, "manager-tab-agent", at);
}

#[test]
fn override_drafts_belong_to_their_project_and_start_from_its_agent_chain() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.board.clock = epoch_ms(NOW);
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    app.apply(snapshot(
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
    let mut runtime = runtime(app);
    let mut at = 2000.0;
    open_manager(&harness, &mut runtime, "pay", report(json!({})), &mut at);
    assert!(said(&runtime, "Model: opus"));
    assert_eq!(
        runtime.state.pages.manager.fallbacks.text,
        "codex/gpt-6.2-sol"
    );
    runtime.update(|app, _| app.pages.manager.fallbacks.replace_text("pi/sonnet"));

    let chain =
        json!([{ "harness": "codex", "model": "gpt-6.2-sol", "effort": null, "running": true }]);
    open_manager(
        &harness,
        &mut runtime,
        "led",
        report(json!({ "agent": chain })),
        &mut at,
    );
    assert!(said(&runtime, "Model: gpt-6.2-sol"));
    assert_eq!(runtime.state.pages.manager.fallbacks.text, "");
    runtime.update(|app, _| app.pages.manager.fallbacks.replace_text("claude/opus"));
    tap(&mut runtime, "manager-override", &mut at);
    assert_eq!(
        acted(&harness).last(),
        Some(&json!({ "_tag": "ManagerSet", "project": "led", "fallbacks": ["claude/opus"] }))
    );
}

#[test]
fn clearing_the_fallbacks_overrides_the_shared_chain_with_none() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-tab-agent", &mut at);
    runtime.update(|app, _| app.pages.manager.fallbacks.replace_text(""));
    tap(&mut runtime, "manager-override", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [json!({ "_tag": "ManagerSet", "project": "pay", "fallbacks": [] })]
    );
}

#[test]
fn a_failed_manager_read_keeps_the_tab_and_a_later_read_recovers() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.board.clock = epoch_ms(NOW);
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    app.apply(board(Some(face(json!({})))));
    let mut runtime = runtime(app);
    let mut at = 2000.0;
    runtime.update(|app, tx| app.open_scope(Some(scope("pay")), tx));
    runtime.frame_at(at);
    tap(&mut runtime, "project-tab-manager", &mut at);
    tap(&mut runtime, "manager-tab-news", &mut at);
    harness.fake.answer(
        "manager",
        Err(collie_desktop_board::calls::CallError(
            "the connection was renewed".into(),
        )),
    );
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert_eq!(runtime.state.nav.page, Page::Manager);
    assert!(shows(&runtime, "project-tab-manager"));
    assert!(said(&runtime, "the connection was renewed"));

    runtime
        .state
        .apply(board(Some(face(json!({ "state": "working" })))));
    harness.fake.answer("manager", Ok(report(json!({}))));
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Refunds: its Run ended"));
}

#[test]
fn an_action_the_host_refuses_is_said_on_the_project_manager_tab() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-wake", &mut at);
    harness
        .fake
        .refuse("act", "the Manager is paused; resume it first");
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "the Manager is paused; resume it first"));
}

#[test]
fn files_dropped_on_the_manager_pane_are_placed_on_its_machine_and_typed_into_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, _) = opened(&harness, face(json!({})), report(json!({})));
    runtime
        .state
        .drop_on_pane(vec![std::path::PathBuf::from("/home/mk/shot.png")]);
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("stagePaths"),
        [json!({ "paths": ["/home/mk/shot.png"] })]
    );
    harness.fake.answer(
        "stagePaths",
        Ok(json!([{ "id": "aa/shot.png", "name": "shot.png", "size": 4.0,
            "mediaType": "image/png", "path": "/home/mk/.local/state/collie-desktop/attachments/aa" }])),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("placeFiles"),
        [json!({ "installation": "i-vm", "ids": ["aa/shot.png"] })]
    );
    harness
        .fake
        .answer("placeFiles", Ok(json!(["/srv/collie/uploads/aa/shot.png"])));
    settle(&harness, &mut runtime);
    let held = runtime.state.manager.as_ref().unwrap();
    assert_eq!(held.said, None, "typed into the pane, not left placing");
}

#[test]
fn the_wake_policy_says_what_the_host_does_while_paused_or_holding_routine_news() {
    let harness = Harness::<App>::new();
    let woke = json!({ "at": "2026-12-09T11:56:00.000Z", "by": "news" });
    let (mut runtime, mut at, _) = opened(
        &harness,
        face(json!({ "paused": true, "woke": woke })),
        report(json!({ "policy": { "routine": "next", "paused": true } })),
    );
    tap(&mut runtime, "manager-tab-news", &mut at);
    assert!(said(
        &runtime,
        "Paused · last woken 4 minutes ago by Refunds: its Run ended"
    ));
    assert!(said(
        &runtime,
        "Paused: it takes no wakes, and its News goes to the Flock chat until you resume."
    ));
    assert!(!said(&runtime, "at once"));

    runtime
        .state
        .apply(board(Some(face(json!({ "woke": woke })))));
    redraw(&mut runtime);
    assert!(said(&runtime, "Wakes on urgent News · last woken"));
    assert!(said(
        &runtime,
        "Urgent News wakes it when it is idle, or once its current turn ends."
    ));
    assert!(said(
        &runtime,
        "Routine News waits for the next wake, even while its cache is warm."
    ));
}

#[test]
fn the_header_shows_the_first_choice_while_the_pane_runs_on_a_fallback() {
    let harness = Harness::<App>::new();
    let (runtime, _, _) = opened(
        &harness,
        face(
            json!({ "harness": "codex", "model": "gpt-6.2-sol", "effort": "medium",
            "fallback": { "from": "claude/opus", "why": "Claude usage ran out" }}),
        ),
        report(json!({ "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": false },
            { "harness": "codex", "model": "gpt-6.2-sol", "effort": "medium", "running": true }
        ]})),
    );
    assert!(said(
        &runtime,
        "Harness and model: Codex · gpt-6.2-sol · medium"
    ));
    assert!(said(&runtime, "Harness: Claude Code"));
    assert!(said(&runtime, "Model: opus"));
    assert!(said(&runtime, "Effort: high"));
}

#[test]
fn the_header_shows_the_face_and_asks_once_while_waiting_for_the_projects_machine() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.apply(board(Some(face(
        json!({ "model": "sonnet", "effort": "low" }),
    ))));
    let mut runtime = runtime(app);
    runtime.update(|app, tx| app.open_scope(Some(scope("pay")), tx));
    let mut at = 2000.0;
    tap(&mut runtime, "project-tab-manager", &mut at);
    assert!(said(&runtime, "Harness: Claude Code"));
    assert!(said(&runtime, "Model: sonnet"));
    assert!(said(&runtime, "Effort: low"));
    for key in ["manager-harness", "manager-model", "manager-effort"] {
        tap(&mut runtime, key, &mut at);
        assert!(said(&runtime, "vm's harnesses are not read yet"), "{key}");
        tap(&mut runtime, key, &mut at);
    }
    assert_eq!(harness.fake.asked_of("catalogues").len(), 1);
}

#[test]
fn the_header_only_offers_models_and_efforts_reported_on_the_projects_machine() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    tap(&mut runtime, "manager-harness", &mut at);
    assert!(said(&runtime, "Codex"));
    assert!(said(&runtime, "Pi"));
    assert!(said(&runtime, "Not reported on vm"));
    assert!(!said(&runtime, "across the Flock"));
    tap(&mut runtime, "manager-harness-menu-item3", &mut at);
    assert_eq!(acted(&harness).len(), 1, "Pi is only on mk-pc");
    assert!(shows(&runtime, "manager-harness-menu-menu"));
    tap(&mut runtime, "manager-harness", &mut at);
    tap(&mut runtime, "manager-model", &mut at);
    let ids: Vec<_> = runtime
        .elements()
        .into_iter()
        .filter_map(|e| {
            e.key?
                .strip_prefix("manager-model-menu-option-")
                .map(str::to_string)
        })
        .collect();
    assert_eq!(ids, ["", "opus", "sonnet", "haiku"]);
    assert!(said(&runtime, "Default · Opus"));
    tap(&mut runtime, "manager-model", &mut at);
    tap(&mut runtime, "manager-effort", &mut at);
    let efforts: Vec<_> = runtime
        .elements()
        .into_iter()
        .filter(|e| e.path.contains("manager-effort-menu-item") && !e.exiting)
        .filter_map(|e| e.text)
        .collect();
    assert_eq!(efforts, ["Default · use the Flock effort", "high", "max"]);
    assert!(!said(&runtime, "across the Flock"));
}

fn relayout(runtime: &mut Runtime<App>) {
    for (width, height) in [
        (1300.0, 880.0),
        (1280.0, 860.0),
        (1240.0, 840.0),
        (1280.0, 860.0),
    ] {
        runtime.viewport = (width, height);
        redraw(runtime);
    }
}

#[test]
fn repeated_layout_after_catalogue_trouble_asks_at_most_once_until_retry_or_reconnect() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    assert_eq!(harness.fake.asked_of("catalogues").len(), 1);
    assert!(harness.fake.answer(
        "catalogues",
        Err(collie_desktop_board::calls::CallError(
            "catalogues failed".into()
        )),
    ));
    settle(&harness, &mut runtime);
    relayout(&mut runtime);
    assert_eq!(
        harness.fake.asked_of("catalogues").len(),
        1,
        "a failed catalogue read must not storm on layout"
    );
    assert!(shows(&runtime, "manager-catalogues-retry"));
    assert!(runtime.state.pages.settings.catalogue_problem.is_some());
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Saved",
            "machine": { "installation": "i-other", "profile": "p-other", "name": "other" },
            "herds": [], "tasks": [], "at": 1.0
        }))
        .unwrap(),
    );
    assert!(
        runtime.state.pages.settings.catalogue_problem.is_some(),
        "an offline Saved Machine must not clear the catalogue trouble"
    );
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Lost", "machine": { "profile": "p-other", "name": "other" },
            "state": "unreachable", "reason": "gone", "at": 1.0
        }))
        .unwrap(),
    );
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Removed", "machine": { "profile": "p-other", "name": "other" }
        }))
        .unwrap(),
    );
    assert!(
        runtime.state.pages.settings.catalogue_problem.is_some(),
        "removing a Lost Machine must not clear the catalogue trouble"
    );
    relayout(&mut runtime);
    assert_eq!(harness.fake.asked_of("catalogues").len(), 1);
    tap(&mut runtime, "manager-catalogues-retry", &mut at);
    assert_eq!(harness.fake.asked_of("catalogues").len(), 2);
    assert!(harness.fake.answer(
        "catalogues",
        Ok(json!([{ "profile": "p-vm", "name": "vm", "problem": null, "catalogues": [] }])),
    ));
    settle(&harness, &mut runtime);
    relayout(&mut runtime);
    assert_eq!(
        harness.fake.asked_of("catalogues").len(),
        2,
        "an empty catalogue must not storm on layout"
    );
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Reconnecting", "machine": { "profile": "p-vm", "name": "vm" }, "at": 2.0
        }))
        .unwrap(),
    );
    relayout(&mut runtime);
    assert_eq!(harness.fake.asked_of("catalogues").len(), 2);
    runtime.state.apply(snapshot(
        vec![project("pay", "Payments", Some(face(json!({}))))],
        json!([]),
    ));
    relayout(&mut runtime);
    assert_eq!(
        harness.fake.asked_of("catalogues").len(),
        3,
        "a Machine that reconnects is asked again"
    );
    assert!(harness.fake.answer(
        "catalogues",
        Err(collie_desktop_board::calls::CallError(
            "catalogues failed".into()
        )),
    ));
    settle(&harness, &mut runtime);
    relayout(&mut runtime);
    assert_eq!(harness.fake.asked_of("catalogues").len(), 3);
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Lost", "machine": { "profile": "p-vm", "name": "vm" },
            "state": "unreachable", "reason": "gone", "at": 3.0
        }))
        .unwrap(),
    );
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Merged", "machine": { "profile": "p-vm", "name": "vm" }
        }))
        .unwrap(),
    );
    relayout(&mut runtime);
    assert_eq!(
        harness.fake.asked_of("catalogues").len(),
        4,
        "a Lost Machine that merges is asked again"
    );
    assert!(harness.fake.answer(
        "catalogues",
        Err(collie_desktop_board::calls::CallError(
            "catalogues failed".into()
        )),
    ));
    settle(&harness, &mut runtime);
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Removed", "machine": { "profile": "p-vm", "name": "vm" }
        }))
        .unwrap(),
    );
    runtime.state.apply(
        serde_json::from_value(json!({
            "_tag": "Saved",
            "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
            "herds": [], "tasks": [], "at": 4.0
        }))
        .unwrap(),
    );
    assert!(
        runtime.state.pages.settings.catalogue_problem.is_some(),
        "a Saved arrival must not clear the catalogue trouble"
    );
    runtime.state.apply(snapshot(
        vec![project("pay", "Payments", Some(face(json!({}))))],
        json!([]),
    ));
    relayout(&mut runtime);
    assert_eq!(
        harness.fake.asked_of("catalogues").len(),
        5,
        "a Saved Machine that becomes live is asked again"
    );
}

fn with_catalogues(harness: &Harness<App>) -> (Runtime<App>, f64) {
    let (mut runtime, at, _) = opened(harness, face(json!({})), report(json!({})));
    assert!(harness.fake.answer("act", Ok(json!("Opened."))));
    settle(harness, &mut runtime);
    assert!(harness.fake.answer("manager", Ok(report(json!({})))));
    let entry = |model: &str, label: &str, efforts: &[&str]| {
        json!({
            "model": model, "label": label, "description": null, "efforts": efforts,
            "defaultEffort": null, "hidden": false, "from": "harness"
        })
    };
    let readings = json!([
        { "profile": "local", "name": "mk-pc", "problem": null, "catalogues": [
            { "harness": "pi", "at": NOW, "entries": []},
            { "harness": "claude", "at": NOW, "entries": [entry("opus", "Opus", &["low"]), entry("local", "Local", &[])]}
        ]},
        { "profile": "p-vm", "name": "vm", "problem": null, "catalogues": [
            { "harness": "claude", "at": NOW, "entries": [
                entry("opus", "Opus", &["high", "max"]),
                entry("sonnet", "Sonnet", &["high"]),
                entry("haiku", "Haiku", &[])
            ]},
            { "harness": "codex", "at": NOW, "entries": [entry("gpt-6.2-sol", "Sol", &["medium"])]}
        ]}
    ]);
    assert!(harness.fake.answer("catalogues", Ok(readings)));
    settle(harness, &mut runtime);
    runtime.frame_at(at);
    (runtime, at)
}

#[test]
fn a_model_pick_waits_for_the_saved_effort_before_deciding_whether_to_drop_it() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    tap(&mut runtime, "manager-effort", &mut at);
    tap(&mut runtime, "manager-effort-menu-item2", &mut at);
    tap(&mut runtime, "manager-model", &mut at);
    assert!(!shows(&runtime, "manager-model-menu-option-sonnet"));
    assert!(harness.fake.answer("act", Ok(json!("Saved."))));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "manager-model", &mut at);
    assert!(!shows(&runtime, "manager-model-menu-option-sonnet"));
    let mut saved = report(json!({}));
    saved["agent"][0]["effort"] = json!("max");
    assert!(harness.fake.answer("manager", Ok(saved)));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "manager-model", &mut at);
    tap(&mut runtime, "manager-model-menu-option-sonnet", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "effort": "max" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "claude/sonnet", "effort": null }),
        ]
    );
}

#[test]
fn retrying_a_failed_refresh_reads_the_saved_choice_without_saving_again() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    tap(&mut runtime, "manager-harness", &mut at);
    tap(&mut runtime, "manager-harness-menu-item1", &mut at);
    assert!(harness.fake.answer("act", Ok(json!("Saved."))));
    settle(&harness, &mut runtime);
    assert!(harness.fake.answer(
        "manager",
        Err(collie_desktop_board::calls::CallError(
            "Disconnected".into()
        )),
    ));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "manager-model", &mut at);
    assert!(!shows(&runtime, "manager-model-menu-option-sonnet"));
    tap(&mut runtime, "manager-retry", &mut at);
    let read = report(json!({ "agent": [
        { "harness": "codex", "model": "default", "effort": "medium", "running": false }
    ]}));
    assert!(harness.fake.answer("manager", Ok(read)));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "manager-model", &mut at);
    assert!(shows(&runtime, "manager-model-menu-option-gpt-6.2-sol"));
    assert_eq!(acted(&harness).len(), 2);
}

#[test]
fn picking_a_harness_drops_effort_and_reports_a_refusal() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    tap(&mut runtime, "manager-harness", &mut at);
    tap(&mut runtime, "manager-harness-menu-item1", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [json!({ "_tag": "ManagerSet", "project": "pay", "agent": "codex", "effort": null })]
    );
    harness.fake.refuse("act", "Codex unavailable");
    settle(&harness, &mut runtime);
    redraw(&mut runtime);
    assert!(said(&runtime, "Codex unavailable"));
    assert!(said(&runtime, "Harness: Claude Code"));
    tap(&mut runtime, "manager-model", &mut at);
    assert!(shows(&runtime, "manager-model-menu-option-sonnet"));
}

#[test]
fn picking_a_model_only_drops_an_effort_the_model_does_not_list() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    for model in ["sonnet", "haiku", "", "new-model"] {
        tap(&mut runtime, "manager-model", &mut at);
        if model == "new-model" {
            runtime.paste(model);
        }
        tap(
            &mut runtime,
            &format!("manager-model-menu-option-{model}"),
            &mut at,
        );
        let mut saved = report(json!({}));
        saved["agent"][0]["model"] = json!(if model.is_empty() { "default" } else { model });
        saved_choice(&harness, &mut runtime, saved);
    }
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "claude/sonnet" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "claude/haiku", "effort": null }),
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "claude" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "claude/new-model", "effort": null }),
        ]
    );
}

fn saved_choice(harness: &Harness<App>, runtime: &mut Runtime<App>, saved: Value) {
    assert!(harness.fake.answer("act", Ok(json!("Saved."))));
    settle(harness, runtime);
    assert!(harness.fake.answer("manager", Ok(saved)));
    settle(harness, runtime);
}

#[test]
fn picking_effort_sets_or_clears_just_effort() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    tap(&mut runtime, "manager-effort", &mut at);
    tap(&mut runtime, "manager-effort-menu-item2", &mut at);
    let mut saved = report(json!({}));
    saved["agent"][0]["effort"] = json!("max");
    saved_choice(&harness, &mut runtime, saved);
    tap(&mut runtime, "manager-effort", &mut at);
    tap(&mut runtime, "manager-effort-menu-item0", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "effort": "max" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "effort": null }),
        ]
    );
}

#[test]
fn picking_the_current_choice_sends_nothing() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at) = with_catalogues(&harness);
    for (field, option) in [
        ("harness", "item0"),
        ("model", "option-opus"),
        ("effort", "item1"),
    ] {
        tap(&mut runtime, &format!("manager-{field}"), &mut at);
        tap(
            &mut runtime,
            &format!("manager-{field}-menu-{option}"),
            &mut at,
        );
        runtime.frame_at(at);
        assert!(
            !shows(&runtime, &format!("manager-{field}-menu-{option}")),
            "{field}"
        );
    }
    assert_eq!(
        acted(&harness),
        [json!({ "_tag": "ManagerOpen", "project": "pay" })]
    );
}

#[test]
fn the_state_strip_keeps_both_actions_in_reach_below_the_header_at_960() {
    let harness = Harness::<App>::new();
    let (mut runtime, _, _) = opened(
        &harness,
        face(json!({
            "woke": { "at": "2026-12-09T11:56:00.000Z", "by": "news" },
            "lastTurnEnded": "2026-12-09T11:58:00.000Z"
        })),
        report(json!({})),
    );
    runtime.viewport = (960.0, 720.0);
    redraw(&mut runtime);
    let rect = |key: &str| {
        runtime
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("no {key}"))
            .rect
    };
    let [left, _, width, _] = rect("manager-strip");
    for key in ["manager-wake", "manager-pause"] {
        let [x, _, w, _] = rect(key);
        assert!(
            w > 0.0 && x + w <= left + width,
            "{key} ends at {}, strip at {}",
            x + w,
            left + width
        );
    }
}
