//! A Project's Project Manager tab: its state strip, fallback notice, terminal and side tabs
//! from the served face and the `manager` call, and the actions each control sends.

mod support;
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

fn board(manager: Option<Value>) -> FlockItem {
    let mut pay = json!({ "installation": "i-vm", "id": "pay", "name": "Payments",
        "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0 });
    if let Some(manager) = manager {
        pay["manager"] = manager;
    }
    serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": 1, "projects": [pay] },
    }))
    .unwrap()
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
        "Wakes on News · last woken 4 minutes ago by News"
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
            "Woken 4 minutes ago by News held through its turn",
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
    assert!(said(&runtime, "Wakes on News · not woken yet"));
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
fn the_agent_tab_says_whose_agent_it_is_and_overrides_it_or_goes_back_to_the_default() {
    let harness = Harness::<App>::new();
    let (mut runtime, mut at, _) = opened(&harness, face(json!({})), report(json!({})));
    tap(&mut runtime, "manager-tab-agent", &mut at);
    assert!(said(&runtime, "Your default"));
    assert!(!said(&runtime, "Overridden for this Project"));
    assert!(
        !shows(&runtime, "manager-default"),
        "nothing to go back from"
    );
    runtime.update(|app, _| app.pages.manager.agent.replace_text("codex/gpt-6.2-sol"));
    tap(&mut runtime, "manager-override", &mut at);
    tap(&mut runtime, "manager-effort-medium", &mut at);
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
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "agent": "codex/gpt-6.2-sol" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "effort": "medium" }),
            json!({ "_tag": "ManagerSet", "project": "pay", "default": true }),
        ]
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
