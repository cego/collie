//! Manager grants, Manager log, rail count, and guided Escalation options in Desktop.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::board::model::Scope;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::clock::epoch_ms;
use collie_desktop_board::pages::manager::Tab as ManagerTab;
use collie_desktop_board::shell::Page;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::FlockItem;
use collie_desktop_terminal::view::Tab;
use rune::{Env, Runtime};
use serde_json::{Value, json};
use support::{flock_app, path_of, runtime, said, settle, tap};

const NOW: &str = "2026-12-09T12:00:00.000Z";

fn face(over: Value) -> Value {
    let mut face = json!({
        "terminal": "collie-manager-pay",
        "harness": "claude",
        "model": "opus",
        "effort": "high",
        "state": "asleep",
        "overridden": false,
        "held": 0.0,
        "paused": false
    });
    for (key, value) in over.as_object().unwrap() {
        face[key] = value.clone();
    }
    face
}

fn grants(over: Value) -> Value {
    let mut g = json!({
        "start": "own",
        "follow_up": "own",
        "heal": "own",
        "answer": "own",
        "past_usage": "own",
        "locked": ["merge_default", "release", "stage"]
    });
    for (key, value) in over.as_object().unwrap() {
        g[key] = value.clone();
    }
    g
}

fn project(id: &str, name: &str, manager: Option<Value>, extra: Value) -> Value {
    let mut project = json!({
        "installation": "i-vm",
        "id": id,
        "name": name,
        "starred": false,
        "archived": false,
        "tasks": 0.0,
        "needs": 0.0
    });
    if let Some(manager) = manager {
        project["manager"] = manager;
    }
    for (key, value) in extra.as_object().unwrap() {
        project[key] = value.clone();
    }
    project
}

fn snapshot(projects: Vec<Value>, tasks: Value) -> FlockItem {
    serde_json::from_value(json!({
        "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
        "message": {
            "_tag": "Snapshot",
            "installation": "i-vm",
            "build": "0.35.0",
            "protocol": 5,
            "herds": [],
            "tasks": tasks,
            "seq": 1,
            "projects": projects
        }
    }))
    .unwrap()
}

fn report(over: Value) -> Value {
    let mut report = json!({
        "wakes": [],
        "rotations": [],
        "agent": [
            { "harness": "claude", "model": "opus", "effort": "high", "running": true }
        ],
        "usage": { "turns": 4, "tokens": 24000.0, "context": 12000.0, "perTurn": 1.0 },
        "held": [],
        "policy": { "routine": "warm", "checkIn": "off" }
    });
    for (key, value) in over.as_object().unwrap() {
        report[key] = value.clone();
    }
    report
}

fn pay() -> Scope {
    Scope {
        installation: "i-vm".into(),
        id: "pay".into(),
    }
}

fn opened(
    harness: &Harness<App>,
    manager: Value,
    project_extra: Value,
    read: Value,
) -> (Runtime<App>, f64) {
    let mut app = flock_app(harness);
    app.board.clock = epoch_ms(NOW);
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    app.apply(snapshot(
        vec![project("pay", "Payments", Some(manager), project_extra)],
        json!([]),
    ));
    let mut rt = runtime(app);
    rt.update(|app, tx| app.open_scope(Some(pay()), tx));
    let mut at = 2000.0;
    rt.frame_at(at);
    tap(&mut rt, "project-tab-manager", &mut at);
    harness.fake.answer("manager", Ok(read));
    harness
        .fake
        .answer("projectHandover", Ok(json!("No open commitments.")));
    settle(harness, &mut rt);
    rt.frame_at(at);
    (rt, at)
}

fn scoped_board(
    harness: &Harness<App>,
    manager: Value,
    project_extra: Value,
    tasks: Value,
    read: Option<Value>,
) -> (Runtime<App>, f64) {
    let mut app = flock_app(harness);
    app.board.clock = epoch_ms(NOW);
    app.apply(snapshot(
        vec![project("pay", "Payments", Some(manager), project_extra)],
        tasks,
    ));
    let dark = Env {
        system_dark: true,
        scale: 1.0,
    };
    let mut rt = Runtime::new(app, view, (1720.0, 1000.0), dark);
    let at = 2000.0;
    rt.frame_at(at);
    rt.update(|app, tx| app.open_scope(Some(pay()), tx));
    rt.invalidate();
    rt.frame_at(at);
    if let Some(read) = read {
        harness.fake.answer("manager", Ok(read));
        harness
            .fake
            .answer("projectHandover", Ok(json!("No open commitments.")));
        settle(harness, &mut rt);
        rt.frame_at(at);
    }
    (rt, at)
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

fn shows(rt: &Runtime<App>, key: &str) -> bool {
    path_of(rt, key).is_some()
}

#[test]
fn grants_tab_sends_manager_set_and_locked_rows_offer_no_action() {
    let harness = Harness::<App>::new();
    let g = grants(json!({ "heal": "ask" }));
    let (mut rt, mut at) = opened(
        &harness,
        face(json!({ "grants": g })),
        json!({}),
        report(json!({})),
    );
    assert!(shows(&rt, "manager-tab-grants"));
    tap(&mut rt, "manager-tab-grants", &mut at);
    rt.frame_at(at);

    assert!(said(&rt, "Start work"));
    assert!(said(&rt, "Follow up"));
    assert!(said(&rt, "Heal stuck Runs"));
    assert!(said(&rt, "Answer Run questions"));
    assert!(said(&rt, "Keep going past usage limits"));

    assert!(said(&rt, "Always yours"));
    assert!(said(&rt, "Merge into the default branch"));
    assert!(said(&rt, "Release"));
    assert!(said(&rt, "Stage"));
    assert!(said(&rt, "Archive a Project"));

    for locked_key in [
        "manager-grant-locked-merge_default",
        "manager-grant-locked-release",
        "manager-grant-locked-stage",
        "manager-grant-locked-archive",
    ] {
        assert!(shows(&rt, locked_key), "missing locked row {locked_key}");
        let el = rt
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(locked_key))
            .unwrap();
        assert_ne!(el.role, "button");
        assert_ne!(el.role, "radio");
    }

    tap(&mut rt, "manager-grant-follow_up-ask", &mut at);
    tap(&mut rt, "manager-grant-heal-own", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "grants": { "follow_up": "ask" } }),
            json!({ "_tag": "ManagerSet", "project": "pay", "grants": { "heal": "own" } }),
        ]
    );
}

#[test]
fn usage_stop_renders_out_of_usage_and_return_time_on_tab_and_rail() {
    let harness = Harness::<App>::new();
    let out = json!({ "until": "2026-12-09T14:00:00.000Z" });
    let (rt, _) = opened(
        &harness,
        face(json!({ "outOfUsage": out })),
        json!({}),
        report(json!({})),
    );
    assert!(shows(&rt, "manager-out-of-usage"));
    assert!(said(&rt, "Out of usage"));
    assert!(said(&rt, "2h 0m"));

    let harness2 = Harness::<App>::new();
    let (rt2, _) = scoped_board(
        &harness2,
        face(json!({ "outOfUsage": json!({}) })),
        json!({}),
        json!([]),
        Some(report(json!({}))),
    );
    assert!(shows(&rt2, "manager-rail-out-of-usage"));
    assert!(said(&rt2, "Out of usage"));
}

fn is_checked(rt: &Runtime<App>, key: &str) -> bool {
    fn find<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
        if node["key"].as_str() == Some(key) {
            return Some(node);
        }
        node["children"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|child| find(child, key))
    }
    let tree = rt.accessibility_json();
    find(&tree, key)
        .and_then(|n| n["states"].as_array())
        .is_some_and(|states| states.iter().any(|s| s == "selected" || s == "checked"))
}

#[test]
fn older_host_without_grants_or_log_hides_both_tabs_and_keeps_slice_11_tabs() {
    let harness = Harness::<App>::new();
    let (mut rt, mut at) = opened(
        &harness,
        face(json!({
            "grants": grants(json!({})),
            "log": { "latest": "log-0", "count": 0, "revision": 0 }
        })),
        json!({ "grants": grants(json!({})) }),
        report(json!({ "log": { "entries": [], "count": 0 } })),
    );
    assert!(shows(&rt, "manager-tab-grants"));
    assert!(shows(&rt, "manager-tab-log"));
    tap(&mut rt, "manager-tab-grants", &mut at);
    rt.frame_at(at);
    assert!(is_checked(&rt, "manager-tab-grants"));

    rt.update(|app, _| {
        app.apply(snapshot(
            vec![project("pay", "Payments", Some(face(json!({}))), json!({}))],
            json!([]),
        ));
    });
    harness.fake.answer("manager", Ok(report(json!({}))));
    harness
        .fake
        .answer("projectHandover", Ok(json!("No open commitments.")));
    settle(&harness, &mut rt);
    at += 600.0;
    rt.frame_at(at);

    assert!(shows(&rt, "manager-tab-handover"));
    assert!(shows(&rt, "manager-tab-news"));
    assert!(shows(&rt, "manager-tab-agent"));
    assert!(!shows(&rt, "manager-tab-grants"));
    assert!(!shows(&rt, "manager-tab-log"));
    assert!(
        is_checked(&rt, "manager-tab-handover"),
        "falling back from an unsupported tab must highlight Handover"
    );

    let harness_grants_only = Harness::<App>::new();
    let (rt_grants_only, _) = opened(
        &harness_grants_only,
        face(json!({ "grants": grants(json!({})) })),
        json!({ "grants": grants(json!({})) }),
        report(json!({})),
    );
    assert!(shows(&rt_grants_only, "manager-tab-grants"));
    assert!(!shows(&rt_grants_only, "manager-tab-log"));

    let harness_log_only = Harness::<App>::new();
    let (rt_log_only, _) = opened(
        &harness_log_only,
        face(json!({ "log": { "latest": "log-0", "count": 0, "revision": 0 } })),
        json!({}),
        report(json!({ "log": { "entries": [], "count": 0 } })),
    );
    assert!(!shows(&rt_log_only, "manager-tab-grants"));
    assert!(shows(&rt_log_only, "manager-tab-log"));

    let harness_rail = Harness::<App>::new();
    let (rt_rail, _) = scoped_board(
        &harness_rail,
        face(json!({})),
        json!({}),
        json!([]),
        Some(report(json!({}))),
    );
    assert!(shows(&rt_rail, "manager-rail-open"));
    assert!(shows(&rt_rail, "manager-rail-woke"));
    assert!(!shows(&rt_rail, "manager-rail-open-log"));
    assert!(!shows(&rt_rail, "manager-rail-out-of-usage"));
}

fn log_entry_acted(id: &str, at: &str, act_kind: &str, extra: Value) -> Value {
    let mut e = json!({
        "id": id,
        "at": at,
        "kind": "acted",
        "act": { "kind": act_kind },
        "evidence": [],
        "receipt": {
            "request": format!("req-{id}"),
            "state": "applied",
            "note": format!("Applied {act_kind}")
        }
    });
    for (key, value) in extra.as_object().unwrap() {
        e[key] = value.clone();
    }
    e
}

fn escalation_obj(
    proposal: &str,
    project: Option<&str>,
    task: Option<&str>,
    answered: Option<Value>,
) -> Value {
    let mut esc = json!({
        "proposal": proposal,
        "hash": format!("h-{proposal}"),
        "question": "What should happen to the refunds change?",
        "options": [
            { "id": "wait", "title": "Wait", "detail": "Leave the change alone for now." },
            { "id": "release", "title": "Release now", "detail": "Start Release as your Go.", "recommended": true },
            { "id": "send_back", "title": "Send back", "detail": "Ask the builder to revise." }
        ],
        "recommended": "release"
    });
    if let Some(p) = project {
        esc["project"] = json!(p);
    }
    if let Some(t) = task {
        esc["task"] = json!(t);
    }
    if let Some(a) = answered {
        esc["answered"] = a;
    }
    esc
}

fn task_card(id: &str, name: &str, run: &str, decision: Value) -> Value {
    json!({
        "id": id,
        "name": name,
        "project": "pay",
        "projectId": { "installation": "i-vm", "id": "pay" },
        "state": if decision.is_null() { "active" } else { "blocked" },
        "steps": [],
        "sentence": "Waiting on your choice.",
        "age": "4m",
        "drift": null,
        "held": null,
        "heldBy": null,
        "decision": decision,
        "agents": [],
        "children": [],
        "mr": null,
        "branch": null,
        "disposition": null,
        "landed": false,
        "ended": null,
        "mrState": null,
        "planReady": false,
        "offer": null,
        "run": run,
        "runs": [run],
        "at": 0.0
    })
}

#[test]
fn log_tab_renders_entries_in_order_with_undo_undone_no_inverse_task_and_escalation() {
    let harness = Harness::<App>::new();
    let entries = vec![
        log_entry_acted(
            "log-5",
            "2026-12-09T11:55:00.000Z",
            "start",
            json!({
                "grant": "start",
                "task": "task-refunds",
                "why": "Plan approved, starting implement",
                "evidence": ["#746", "run-1"],
                "undo": { "label": "Stop the Run", "action": { "kind": "stop" } }
            }),
        ),
        log_entry_acted(
            "log-4",
            "2026-12-09T11:40:00.000Z",
            "hold",
            json!({
                "grant": "heal",
                "task": "task-refunds",
                "why": "Paused while CI settles",
                "undo": { "label": "Lift the hold", "action": { "kind": "release" } },
                "undone": {
                    "at": "2026-12-09T11:40:00.000Z",
                    "by": "human",
                    "receipt": { "request": "undo-log-4", "state": "applied", "note": "Undone" }
                }
            }),
        ),
        log_entry_acted(
            "log-3",
            "2026-12-09T11:20:00.000Z",
            "answer",
            json!({
                "grant": "answer",
                "evidence": ["plan/SPEC.md"]
            }),
        ),
        json!({
            "id": "log-2",
            "at": "2026-12-09T11:10:00.000Z",
            "kind": "escalated",
            "task": "task-refunds",
            "why": "Release is locked",
            "evidence": ["#746"],
            "escalation": escalation_obj("p-open", Some("pay"), Some("task-refunds"), None)
        }),
        json!({
            "id": "log-1",
            "at": "2026-12-09T10:50:00.000Z",
            "kind": "escalated",
            "task": "task-refunds",
            "why": "Asked earlier",
            "evidence": [],
            "escalation": escalation_obj(
                "p-done",
                Some("pay"),
                Some("task-refunds"),
                Some(json!({
                    "at": "2026-12-09T10:55:00.000Z",
                    "by": "human",
                    "option": "release",
                    "words": "Ship it"
                }))
            )
        }),
    ];
    let log_marker = json!({ "latest": "log-5", "count": 5, "revision": 5 });
    let read = report(json!({
        "log": { "entries": entries, "count": 5 }
    }));
    let mut app = flock_app(&harness);
    app.board.clock = epoch_ms(NOW);
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    app.apply(snapshot(
        vec![project(
            "pay",
            "Payments",
            Some(face(json!({ "log": log_marker }))),
            json!({}),
        )],
        json!([task_card(
            "task-refunds",
            "Refunds",
            "r-refunds",
            json!(null)
        )]),
    ));
    let mut rt = runtime(app);
    rt.update(|app, tx| app.open_scope(Some(pay()), tx));
    let mut at = 2000.0;
    rt.frame_at(at);
    tap(&mut rt, "project-tab-manager", &mut at);
    harness.fake.answer("manager", Ok(read));
    harness
        .fake
        .answer("projectHandover", Ok(json!("No open commitments.")));
    settle(&harness, &mut rt);
    rt.frame_at(at);

    assert!(shows(&rt, "manager-tab-log"));
    tap(&mut rt, "manager-tab-log", &mut at);
    rt.frame_at(at);

    // Order: log-5 appears above log-4 above log-3 above log-2 above log-1
    let y_of = |key: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing {key}"))
            .rect[1]
    };
    assert!(y_of("manager-log-entry-log-5") < y_of("manager-log-entry-log-4"));
    assert!(y_of("manager-log-entry-log-4") < y_of("manager-log-entry-log-3"));
    assert!(y_of("manager-log-entry-log-3") < y_of("manager-log-entry-log-2"));
    assert!(y_of("manager-log-entry-log-2") < y_of("manager-log-entry-log-1"));

    // Content checks: reason, default reason, grant, evidence, receipt, undone, cannot be undone, answered escalation
    assert!(said(&rt, "Plan approved, starting implement"));
    assert!(said(&rt, "No reason given"));
    assert!(said(&rt, "#746"));
    assert!(said(&rt, "Applied start"));
    assert!(said(&rt, "Undone by you"));
    assert!(said(&rt, "Cannot be undone: it already happened"));
    assert!(said(&rt, "Ship it"));
    assert!(shows(&rt, "manager-log-open-log-5"));
    assert!(shows(&rt, "manager-log-undo-log-5"));
    assert!(!shows(&rt, "manager-log-undo-log-4"));
    assert!(!shows(&rt, "manager-log-undo-log-3"));

    // Undo sends ManagerUndo with correct entry id
    tap(&mut rt, "manager-log-undo-log-5", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [json!({ "_tag": "ManagerUndo", "project": "pay", "entry": "log-5" })]
    );

    // Open the Task opens the Task's record
    tap(&mut rt, "manager-log-open-log-5", &mut at);
    rt.frame_at(at);
    assert!(rt.state.record.open.is_some());
}

#[test]
fn rail_counts_only_todays_acts_across_multiple_pages_and_opens_log() {
    let harness = Harness::<App>::new();
    let page1 = report(json!({
        "log": {
            "entries": [
                log_entry_acted(
                    "log-4",
                    "2026-12-09T11:30:00.000Z",
                    "start",
                    json!({
                        "grant": "start",
                        "why": "First",
                        "undo": { "label": "Stop the Run", "action": { "kind": "stop" } }
                    }),
                ),
                json!({
                    "id": "log-3",
                    "at": "2026-12-09T10:30:00.000Z",
                    "kind": "escalated",
                    "why": "Escalation is a question, not an act",
                    "evidence": [],
                    "escalation": escalation_obj("p-rail-q", Some("pay"), Some("t-1"), None)
                }),
            ],
            "count": 4,
            "next": "log-3",
            "older": 2
        }
    }));
    let page2 = report(json!({
        "log": {
            "entries": [
                log_entry_acted(
                    "log-2",
                    "2026-12-09T09:00:00.000Z",
                    "answer",
                    json!({ "grant": "answer", "why": "Second today" }),
                ),
                log_entry_acted(
                    "log-1",
                    "2026-12-08T18:00:00.000Z",
                    "start",
                    json!({ "grant": "start", "why": "Yesterday" }),
                ),
            ],
            "count": 4
        }
    }));
    let log_marker = json!({ "latest": "log-4", "count": 4, "revision": 4 });
    let (mut rt, mut at) = scoped_board(
        &harness,
        face(json!({ "log": log_marker })),
        json!({}),
        json!([]),
        None,
    );
    harness.fake.answer("manager", Ok(page1));
    harness
        .fake
        .answer("projectHandover", Ok(json!("No open commitments.")));
    settle(&harness, &mut rt);
    rt.frame_at(at);

    // Desktop should automatically fetch page 2 because the oldest entry on page 1 is still today
    let asked = harness.fake.asked_of("manager");
    assert_eq!(asked.len(), 2, "expected pagination fetch for today's acts");
    assert_eq!(asked[1]["before"], "log-3");

    harness.fake.answer("manager", Ok(page2));
    settle(&harness, &mut rt);
    rt.frame_at(at);

    // 2 acts today (log-4 and log-2); log-3 is an escalation and log-1 is yesterday
    assert!(shows(&rt, "manager-rail-log"));
    assert!(said(&rt, "2 done for you today"));

    // Clicking the rail line opens Manager page on the Log tab
    tap(&mut rt, "manager-rail-log", &mut at);
    rt.frame_at(at);
    assert_eq!(rt.state.nav.page, Page::Manager);
    assert_eq!(rt.state.pages.manager.tab, ManagerTab::Log);
}

#[test]
fn task_and_project_escalations_show_recommended_first_send_option_and_settle() {
    let harness = Harness::<App>::new();
    let esc = escalation_obj("p-task-esc", Some("pay"), Some("t-esc"), None);
    let proposal = json!({
        "kind": "proposal",
        "id": "p-task-esc",
        "hash": "h-p-task-esc",
        "text": "What should happen to the refunds change?",
        "actions": [],
        "escalation": esc
    });
    let proj_esc = escalation_obj("p-proj-esc", Some("pay"), None, None);
    let read = report(json!({
        "log": {
            "entries": [{
                "id": "log-esc",
                "at": "2026-12-09T11:50:00.000Z",
                "kind": "escalated",
                "why": "Needs your decision",
                "evidence": [],
                "escalation": proj_esc
            }],
            "count": 1
        }
    }));
    let log_marker = json!({ "latest": "log-esc", "count": 1, "revision": 1 });
    let (mut rt, mut at) = scoped_board(
        &harness,
        face(json!({ "state": "waiting", "log": log_marker })),
        json!({ "needs": 2.0 }),
        json!([task_card("t-esc", "Refunds", "r-esc", proposal)]),
        Some(read),
    );

    // Recommended option ("release") renders above "wait" on the Needs-you card
    let y_of = |rt: &Runtime<App>, key: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing {key}"))
            .rect[1]
    };
    assert!(
        y_of(&rt, "esc-opt-p-task-esc-release") < y_of(&rt, "esc-opt-p-task-esc-wait"),
        "recommended option must appear first on the Task card"
    );
    assert!(said(&rt, "Start Release as your Go."));
    assert!(said(&rt, "Leave the change alone for now."));

    // Recommended option also renders first on the Project rail for the Project-only Escalation
    assert!(
        y_of(&rt, "rail-esc-opt-p-proj-esc-release") < y_of(&rt, "rail-esc-opt-p-proj-esc-wait"),
        "recommended option must appear first on the Project rail"
    );

    // Picking an option on the Task card sends Confirm with that option id
    tap(&mut rt, "esc-opt-p-task-esc-release", &mut at);
    // Picking an option on the Project rail sends Confirm with that option id
    tap(&mut rt, "rail-esc-opt-p-proj-esc-wait", &mut at);
    assert_eq!(
        acted(&harness),
        [
            json!({
                "_tag": "Confirm",
                "proposal": "p-task-esc",
                "hash": "h-p-task-esc",
                "option": "release"
            }),
            json!({
                "_tag": "Confirm",
                "proposal": "p-proj-esc",
                "hash": "h-p-proj-esc",
                "option": "wait"
            }),
        ]
    );

    // Answered frame settles both
    let settled_log_marker = json!({ "latest": "log-esc", "count": 1, "revision": 2 });
    let answered_read = report(json!({
        "log": {
            "entries": [{
                "id": "log-esc",
                "at": "2026-12-09T11:50:00.000Z",
                "kind": "escalated",
                "why": "Needs your decision",
                "evidence": [],
                "escalation": escalation_obj(
                    "p-proj-esc",
                    Some("pay"),
                    None,
                    Some(json!({
                        "at": "2026-12-09T12:00:01.000Z",
                        "by": "human",
                        "option": "wait"
                    }))
                )
            }],
            "count": 1
        }
    }));
    rt.state.apply(snapshot(
        vec![project(
            "pay",
            "Payments",
            Some(face(
                json!({ "state": "asleep", "log": settled_log_marker }),
            )),
            json!({ "needs": 0.0 }),
        )],
        json!([task_card("t-esc", "Refunds", "r-esc", json!(null))]),
    ));
    rt.invalidate();
    rt.frame_at(at);
    assert!(
        harness.fake.answer("manager", Ok(answered_read)),
        "expected manager refresh on log marker change"
    );
    harness
        .fake
        .answer("projectHandover", Ok(json!("No open commitments.")));
    settle(&harness, &mut rt);
    assert!(
        matches!(rt.state.pages.manager.read, Some(Ok(_))),
        "manager read failed: {:?}",
        rt.state.pages.manager.read
    );
    at += 600.0;
    rt.frame_at(at);

    assert!(!shows(&rt, "esc-opt-p-task-esc-release"));
    assert!(!shows(&rt, "rail-esc-opt-p-proj-esc-wait"));
}

#[test]
fn merge_shared_grant_row_appears_only_when_served_and_toggling_sends_manager_set() {
    let harness_without = Harness::<App>::new();
    let (mut rt_without, mut at_without) = opened(
        &harness_without,
        face(json!({ "grants": grants(json!({})) })),
        json!({}),
        report(json!({})),
    );
    tap(&mut rt_without, "manager-tab-grants", &mut at_without);
    rt_without.frame_at(at_without);

    assert!(!shows(&rt_without, "manager-grant-merge_shared"));
    assert!(!said(&rt_without, "Merge into a shared branch"));
    assert!(said(
        &rt_without,
        "including a shared branch's final merge request"
    ));

    let harness = Harness::<App>::new();
    let (mut rt, mut at) = opened(
        &harness,
        face(json!({ "grants": grants(json!({ "merge_shared": "own" })) })),
        json!({}),
        report(json!({})),
    );
    tap(&mut rt, "manager-tab-grants", &mut at);
    rt.frame_at(at);

    assert!(shows(&rt, "manager-grant-merge_shared"));
    assert!(said(&rt, "Merge into a shared branch"));
    assert!(said(
        &rt,
        "A Task's merge request into a shared branch, as soon as the forge allows it: its branch protection, required approvals and required pipelines. Collie adds no rule of its own. Logged with Revert the merge. Never into the default branch."
    ));
    assert!(is_checked(&rt, "manager-grant-merge_shared-own"));

    rt.update(|_, tx| tx.scroll_to_y("manager-side", 240.0));
    rt.frame_at(at);
    tap(&mut rt, "manager-grant-merge_shared-ask", &mut at);
    tap(&mut rt, "manager-grant-merge_shared-own", &mut at);
    assert_eq!(
        acted(&harness)[1..],
        [
            json!({ "_tag": "ManagerSet", "project": "pay", "grants": { "merge_shared": "ask" } }),
            json!({ "_tag": "ManagerSet", "project": "pay", "grants": { "merge_shared": "own" } }),
        ]
    );
}

#[test]
fn merge_shared_log_entry_shows_title_and_grant_chip() {
    let harness = Harness::<App>::new();
    let log_marker = json!({ "latest": "log-merge-1", "count": 1, "revision": 1 });
    let read = report(json!({
        "log": {
            "entries": [{
                "id": "log-merge-1",
                "at": "2026-12-09T11:30:00.000Z",
                "kind": "acted",
                "grant": "merge_shared",
                "title": "Merged !713 into feature/checkout-v2",
                "why": "The forge allowed the merge into feature/checkout-v2: approved by carol; pipeline passed",
                "evidence": ["!713", "approved by carol", "pipeline passed"],
                "receipt": {
                    "request": "req-merge-1",
                    "state": "applied",
                    "note": "Merged !713 into feature/checkout-v2",
                    "sha": "abc1234567890"
                },
                "undo": {
                    "label": "Revert the merge",
                    "action": { "kind": "start" }
                }
            }],
            "count": 1
        }
    }));
    let (mut rt, mut at) = opened(
        &harness,
        face(json!({ "log": log_marker })),
        json!({}),
        read,
    );
    tap(&mut rt, "manager-tab-log", &mut at);
    rt.frame_at(at);

    assert!(said(&rt, "Merged !713 into feature/checkout-v2"));
    assert!(said(&rt, "Merge into a shared branch"));
    assert!(said(&rt, "Revert the merge"));
}

#[test]
fn merge_shared_log_entry_undo_asks_confirmation_before_sending_manager_undo() {
    let harness = Harness::<App>::new();
    let log_marker = json!({ "latest": "log-merge-1", "count": 1, "revision": 1 });
    let read = report(json!({
        "log": {
            "entries": [{
                "id": "log-merge-1",
                "at": "2026-12-09T11:30:00.000Z",
                "kind": "acted",
                "grant": "merge_shared",
                "title": "Merged !713 into feature/checkout-v2",
                "why": "The forge allowed the merge into feature/checkout-v2: approved by carol; pipeline passed",
                "evidence": [
                    "https://gitlab.example/cego/monorepo/-/merge_requests/713",
                    "approved by carol",
                    "pipeline passed"
                ],
                "receipt": {
                    "request": "req-merge-1",
                    "state": "applied",
                    "note": "Merged !713 into feature/checkout-v2",
                    "sha": "abc1234567890"
                },
                "undo": {
                    "label": "Revert the merge",
                    "action": { "kind": "start" }
                }
            }],
            "count": 1
        }
    }));
    let (mut rt, mut at) = opened(
        &harness,
        face(json!({ "log": log_marker })),
        json!({}),
        read,
    );
    tap(&mut rt, "manager-tab-log", &mut at);
    rt.frame_at(at);

    let before = acted(&harness).len();
    tap(&mut rt, "manager-log-undo-log-merge-1", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert_eq!(
        acted(&harness).len(),
        before,
        "clicking Revert the merge in Manager Log must ask before dispatching ManagerUndo"
    );
    assert!(said(
        &rt,
        "Collie opens a merge request on feature/checkout-v2 that reverts !713. It never rewrites the branch or force-pushes."
    ));

    tap(&mut rt, "revert-merge-cancel", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert_eq!(acted(&harness).len(), before);
    assert!(rt.state.board.dialog.is_none());

    tap(&mut rt, "manager-log-undo-log-merge-1", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    tap(&mut rt, "revert-merge-confirm", &mut at);
    rt.settle_all();
    rt.frame(0.0);
    assert_eq!(
        acted(&harness)[before..],
        [json!({
            "_tag": "ManagerUndo",
            "project": "pay",
            "entry": "log-merge-1"
        })]
    );
}
