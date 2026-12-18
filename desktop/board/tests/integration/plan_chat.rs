//! A Task's Plan & chat panel: the Task spec as its host read it, readiness from `handOver`,
//! and the Task's open Decisions answered beside the Task chat.

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::record::review::{plan_anchor, spec_anchor};
use collie_desktop_board::view;
use rune::edit::TextEdit;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

const NOW: f64 = 1_794_398_400_000.0;

const SPEC_TEXT: &str = "# Retry refunds\n\n## Objective\n\nA refund that timed out is retried once.\n\n## Tickets\n\n### 01: Mark a timed-out refund\n\nRepo: collie\n\n- [ ] A timeout is recorded.\n- [ ] It is recorded once.\n\n### 02: Retry it once\n\nRepo: collie\n\n### 03: Show the retry\n\nRepo: payments-web\n\n- [ ] The retry is listed.\n";

fn planning(more: Value) -> Value {
    let mut task = json!({
        "id": "t-plan", "name": "Plan the refund retries", "project": "content", "state": "quiet",
        "steps": [], "sentence": "Retry a refund that timed out.", "age": "5m", "drift": null,
        "held": null, "heldBy": null, "decision": null, "agents": [], "children": [], "mr": null,
        "branch": null, "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": "", "runs": [], "at": NOW - 60_000.0,
        "queued": true, "phase": "planning", "contextSeq": 1.0,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

fn pc() -> Value {
    json!({"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"})
}

fn snapshot(task: Value) -> Value {
    json!({"machine": pc(), "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "taskChatText": true, "herds": [{"id": "h1"}], "tasks": [task], "seq": 1,
        "projects": [],
    }})
}

/// A Machine whose Collie does not say its `task_chat` takes text.
fn older_host(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    let mut older = snapshot(Value::Null);
    let tasks = json!(runtime.state.machines[0].cards.clone());
    older["message"]["tasks"] = tasks;
    older["message"]
        .as_object_mut()
        .unwrap()
        .remove("taskChatText");
    older["message"]["seq"] = json!(9);
    heard(harness, runtime, older);
}

fn upsert(seq: i64, task: Value) -> Value {
    json!({"machine": pc(), "message": {"_tag": "Upsert", "seq": seq, "task": task}})
}

fn ticket(id: &str, title: &str, repo: &str, criteria: &[&str]) -> Value {
    json!({"id": id, "title": title, "blockedBy": [], "repo": repo, "criteria": criteria,
        "afterMerge": []})
}

fn with_text(mut ticket: Value, text: &str) -> Value {
    ticket["text"] = json!(text);
    ticket
}

fn spec(revision: f64, tickets: Value) -> Value {
    json!({"revision": revision, "at": "2026-12-11T11:00:00Z", "actor": "task-chat",
        "rationale": null, "objective": "A refund that timed out is retried once.",
        "done": null, "text": SPEC_TEXT, "tickets": tickets, "source": null})
}

/// Three tickets: the second has no acceptance criteria yet.
fn three_tickets() -> Value {
    spec(
        3.0,
        json!([
            ticket(
                "01",
                "Mark a timed-out refund",
                "collie",
                &["A timeout is recorded.", "It is recorded once."]
            ),
            with_text(
                ticket("02", "Retry it once", "collie", &[]),
                "Repo: collie\n\nRetried once, never twice."
            ),
            ticket(
                "03",
                "Show the retry",
                "payments-web",
                &["The retry is listed."]
            ),
        ]),
    )
}

fn context(current: Value) -> Value {
    json!({"task": "t-plan", "label": "Plan the refund retries", "instruction": "Retry refunds",
        "current": current, "spec": current,
        "revisions": if current.is_null() { json!([]) } else { json!([current]) },
        "comparison": null, "activity": {"posts": [], "older": 0.0}, "decisions": [],
        "unresolved": []})
}

fn runtime_of(harness: &Harness<App>, task: Value) -> Runtime<App> {
    runtime_sized(harness, task, (1720.0, 1600.0))
}

fn runtime_sized(harness: &Harness<App>, task: Value, size: (f32, f32)) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    app.apply(serde_json::from_value(snapshot(task)).unwrap());
    let mut runtime = Runtime::new(
        app,
        view,
        size,
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime.frame(0.016);
    runtime
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn node(runtime: &Runtime<App>, path: &str) -> Option<Value> {
    let tree = runtime.accessibility_json();
    let mut at = vec![&tree];
    for key in path.split('/') {
        at = at
            .into_iter()
            .flat_map(within)
            .filter(|n| n["key"] == key)
            .collect();
    }
    at.first().map(|n| (*n).clone())
}

fn name(runtime: &Runtime<App>, path: &str) -> String {
    node(runtime, path).unwrap_or_else(|| panic!("no {path}"))["name"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

fn said_in(runtime: &Runtime<App>, path: &str) -> String {
    let found = node(runtime, path).unwrap_or_else(|| panic!("no {path}"));
    within(&found)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

fn keys_starting(runtime: &Runtime<App>, prefix: &str) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter_map(|n| n["key"].as_str())
        .filter(|k| k.starts_with(prefix))
        .map(String::from)
        .collect()
}

fn press(runtime: &mut Runtime<App>, path: &str) {
    runtime.settle_all();
    runtime.frame(0.0);
    let parts: Vec<&str> = path.split('/').collect();
    let found = runtime
        .elements()
        .into_iter()
        .map(|e| e.path)
        .find(|p| {
            p.ends_with(&format!("/{}", parts[parts.len() - 1]))
                && parts.iter().all(|part| p.split('/').any(|s| s == *part))
        })
        .unwrap_or_else(|| panic!("no {path}"));
    let (x, y) = runtime.find(&found).unwrap_or_else(|| panic!("no {path}"));
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    runtime.pointer_down(x, y);
    runtime.frame(0.05);
    runtime.pointer_up(x, y);
    runtime.frame(1.0);
}

fn settle(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    harness.settle(&mut runtime.state);
    runtime.invalidate();
    runtime.frame(1.0);
}

fn heard(harness: &Harness<App>, runtime: &mut Runtime<App>, message: Value) {
    runtime
        .state
        .apply(serde_json::from_value(message).unwrap());
    runtime.invalidate();
    runtime.frame(1.0);
    settle(harness, runtime);
}

fn acts(harness: &Harness<App>, tag: &str) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|asked| asked["action"].clone())
        .filter(|action| action["_tag"] == tag)
        .collect()
}

/// The planning Task opened from its card, on Plan & chat, its context read as `current`.
fn opened(harness: &Harness<App>, task: Value, current: Value) -> Runtime<App> {
    let mut runtime = runtime_of(harness, task);
    press(&mut runtime, "card-t-plan-name");
    assert_eq!(runtime.state.record_tab(), "plan");
    harness.fake.answer("taskContext", Ok(context(current)));
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn the_plan_panel_lists_each_ticket_and_what_the_host_says_is_missing_then_that_it_is_ready() {
    let harness = Harness::new();
    let missing = "Ticket 02 has no acceptance criteria.";
    let not_ready = planning(json!({"handOver": {"revision": 3.0, "tickets": 3.0,
        "criteria": 3.0, "missing": [missing], "started": null}}));
    let mut runtime = opened(&harness, not_ready.clone(), three_tickets());
    assert!(
        said_in(&runtime, "plan-panel/plan-objective")
            .contains("A refund that timed out is retried once.")
    );
    assert_eq!(
        [
            name(&runtime, "plan-panel/plan-ticket-01"),
            name(&runtime, "plan-panel/plan-ticket-02"),
            name(&runtime, "plan-panel/plan-ticket-03"),
        ],
        [
            "01 Mark a timed-out refund · 2 criteria · collie",
            "02 Retry it once · no criteria · collie",
            "03 Show the retry · 1 criterion · payments-web",
        ]
    );
    assert!(said_in(&runtime, "plan-panel/plan-readiness").contains(missing));
    assert!(!said_in(&runtime, "plan-panel/plan-readiness").contains("Ready to hand over"));

    let mut ready = not_ready;
    ready["handOver"]["missing"] = json!([]);
    ready["handOver"]["criteria"] = json!(4.0);
    heard(&harness, &mut runtime, upsert(2, ready));
    let said = said_in(&runtime, "plan-panel/plan-readiness");
    assert!(said.contains("Ready to hand over"), "{said}");
    assert!(said.contains("3 tickets, 4 criteria"), "{said}");
    assert!(!said.contains(missing));
}

#[test]
fn a_task_with_no_spec_says_so_until_a_new_revision_arrives_on_the_stream() {
    let harness = Harness::new();
    let task = planning(json!({}));
    let mut runtime = opened(&harness, task.clone(), Value::Null);
    assert_eq!(name(&runtime, "plan-panel/plan-spec-none"), "No spec yet");
    assert!(keys_starting(&runtime, "plan-ticket-").is_empty());

    let mut written = task;
    written["contextSeq"] = json!(2.0);
    heard(&harness, &mut runtime, upsert(2, written));
    assert_eq!(
        harness.fake.asked_of("taskContext").len(),
        2,
        "the moved mark is read again"
    );
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "plan-panel/plan-spec-none").is_none());
    assert_eq!(
        keys_starting(&runtime, "plan-ticket-"),
        ["plan-ticket-01", "plan-ticket-02", "plan-ticket-03"]
    );
}

#[test]
fn an_older_host_without_hand_over_shows_the_spec_with_no_readiness() {
    let harness = Harness::new();
    let runtime = opened(&harness, planning(json!({})), three_tickets());
    assert!(node(&runtime, "plan-panel/plan-ticket-01").is_some());
    assert!(node(&runtime, "plan-panel/plan-readiness").is_none());
}

fn question() -> Value {
    json!({"kind": "question", "run": "r-build", "id": "restart", "step": "implement",
    "topic": "the restart", "text": "May the restart wait read the marker file?",
    "agent": "r-build-build-r1", "options": [
        {"id": "yes", "title": "Yes", "subtitle": null},
        {"id": "no", "title": "No", "subtitle": null},
    ]})
}

#[test]
fn a_decision_beside_the_task_chat_is_answered_once_and_leaves_the_panel_and_card_with_the_board() {
    let harness = Harness::new();
    let asking = planning(json!({"decision": question(), "questions": [question()],
        "run": "r-build", "runs": ["r-build"], "queued": false, "state": "blocked"}));
    let mut runtime = opened(&harness, asking.clone(), three_tickets());
    assert_eq!(
        name(&runtime, "plan-decisions/decision-r-build-restart"),
        "May the restart wait read the marker file?"
    );
    press(&mut runtime, "decision-r-build-restart/option-0");
    press(&mut runtime, "decision-r-build-restart/submit-answer");
    assert_eq!(
        acts(&harness, "Answer"),
        [json!({"_tag": "Answer", "runId": "r-build", "decision": "restart", "value": "yes"})]
    );
    harness.fake.answer("act", Ok(json!("Answered")));
    settle(&harness, &mut runtime);

    let mut answered = asking;
    answered["decision"] = Value::Null;
    answered["questions"] = json!([]);
    answered["state"] = json!("active");
    heard(&harness, &mut runtime, upsert(2, answered));
    assert!(
        node(&runtime, "plan-decisions").is_none(),
        "it leaves the panel"
    );
    runtime.update(|app, _| app.back());
    runtime.frame(1.0);
    assert!(node(&runtime, "card-t-plan-name").is_some());
    assert!(
        keys_starting(&runtime, "card-t-plan-choice-").is_empty(),
        "and the card"
    );
    assert!(node(&runtime, "card-t-plan-answer").is_none());
    assert_eq!(acts(&harness, "Answer").len(), 1);
}

#[test]
fn an_agents_hand_over_waits_beside_the_task_chat_and_is_confirmed_there_once() {
    let harness = Harness::new();
    let proposal = json!({"kind": "proposal", "id": "esc-7", "hash": "h-3",
        "text": "Hand spec revision 3 of this Task to Collie.",
        "actions": [{"text": "Start implement from spec revision 3", "allowed": false}]});
    let proposed = planning(json!({"decision": proposal, "needs": true}));
    let mut runtime = opened(&harness, proposed, three_tickets());
    assert!(
        said_in(&runtime, "plan-decisions/proposal")
            .contains("Hand spec revision 3 of this Task to Collie.")
    );
    press(&mut runtime, "plan-decisions/proposal/plan-review");
    runtime.frame(1.0);
    runtime.frame(2.0);
    press(&mut runtime, "confirm");
    assert_eq!(
        acts(&harness, "Confirm"),
        [json!({"_tag": "Confirm", "proposal": "esc-7", "hash": "h-3"})]
    );
}

#[test]
fn a_hand_over_on_a_machine_out_of_reach_cannot_be_confirmed_from_beside_the_task_chat() {
    let harness = Harness::new();
    let proposal = json!({"kind": "proposal", "id": "esc-7", "hash": "h-3",
        "text": "Hand spec revision 3 of this Task to Collie.",
        "actions": [{"text": "Start implement from spec revision 3", "allowed": false}]});
    let proposed = planning(json!({"decision": proposal, "needs": true}));
    let mut runtime = opened(&harness, proposed, three_tickets());
    runtime.update(|app, _| app.machines.iter_mut().for_each(|m| m.as_of = Some(1.0)));
    runtime.frame(1.0);
    let review = node(&runtime, "plan-decisions/proposal/plan-review").expect("its Review…");
    assert!(
        review["states"]
            .as_array()
            .is_some_and(|s| s.iter().any(|one| one == "disabled")),
        "{review}"
    );
    press(&mut runtime, "plan-decisions/proposal/plan-review");
    assert!(node(&runtime, "confirm").is_none(), "no dialog opens");
    assert!(acts(&harness, "Confirm").is_empty());
}

#[test]
fn read_and_review_opens_the_plan_reader_on_the_task_spec_and_its_tickets_then_comes_back() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, planning(json!({})), three_tickets());
    press(&mut runtime, "plan-read");
    assert_eq!(name(&runtime, "plan-file-spec-md"), "Spec");
    assert_eq!(name(&runtime, "plan-file-ticket-02"), "02 Retry it once");
    press(&mut runtime, "plan-shown/segment1");
    assert_eq!(name(&runtime, "plan-raw"), SPEC_TEXT);
    press(&mut runtime, "plan-file-ticket-02");
    assert_eq!(
        name(&runtime, "plan-raw"),
        "# 02: Retry it once\n\nRepo: collie\n\nRetried once, never twice.\n",
        "the host's text of the ticket, not a heading found in the spec"
    );
    press(&mut runtime, "plan-file-ticket-03");
    assert_eq!(
        name(&runtime, "plan-raw"),
        "# 03: Show the retry\n\n- [ ] The retry is listed.\n",
        "an older host sends no ticket text: its title and criteria"
    );
    press(&mut runtime, "plan-reader-back");
    assert!(node(&runtime, "plan-files").is_none(), "the reader closes");
    assert!(
        node(&runtime, "plan-ticket-02").is_some(),
        "on the plan panel"
    );
}

#[test]
fn a_ticket_a_new_revision_removes_leaves_the_reader_on_the_spec() {
    let harness = Harness::new();
    let task = planning(json!({}));
    let mut runtime = opened(&harness, task.clone(), three_tickets());
    press(&mut runtime, "plan-read");
    press(&mut runtime, "plan-shown/segment1");
    press(&mut runtime, "plan-file-ticket-02");
    let mut moved = task;
    moved["contextSeq"] = json!(2.0);
    heard(&harness, &mut runtime, upsert(2, moved));
    let without_02 = spec(
        4.0,
        json!([
            ticket(
                "01",
                "Mark a timed-out refund",
                "collie",
                &["A timeout is recorded."]
            ),
            ticket(
                "03",
                "Show the retry",
                "payments-web",
                &["The retry is listed."]
            ),
        ]),
    );
    harness.fake.answer("taskContext", Ok(context(without_02)));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "plan-file-ticket-02").is_none());
    assert_eq!(name(&runtime, "plan-raw"), SPEC_TEXT);
}

fn run_detail_with_plan() -> Value {
    json!({"detail": {
        "id": "r1", "dir": "/runs/r1", "title": "Plan it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0,
            "unstable": 0, "byCollie": 0}, "slices": {"done": 0, "total": 0}, "rework": 0,
            "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "plan": {
            "spec": {"_tag": "Text", "text": "# Refunds\n", "truncated": false},
            "tickets": [],
            "sent": {"at": "2026-11-10T09:21:00Z", "by": {"name": "mk", "origin": "human"},
                "added": [], "removed": [], "revised": []}
        },
        "agents": []
    }, "asOf": null, "bytes": 100})
}

fn rect(runtime: &Runtime<App>, key: &str) -> [f32; 4] {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("no {key}"))
        .rect
}

#[test]
fn back_to_the_plan_stays_inside_a_narrow_window_beside_the_task_chat() {
    let harness = Harness::new();
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let mut runtime = runtime_sized(&harness, planning(json!({"chat": chat})), (1180.0, 1600.0));
    press(&mut runtime, "card-t-plan-name");
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    assert!(
        runtime.state.step_pane().is_some(),
        "the Task chat is beside the plan"
    );
    press(&mut runtime, "plan-read");
    let [x, _, w, _] = rect(&runtime, "plan-reader-back");
    assert!(x >= 0.0 && x + w <= 1180.0, "Back spans {x}..{}", x + w);
}

#[test]
fn a_runs_sent_plan_stays_reviewable_on_a_task_that_keeps_a_spec() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, planning(json!({"run": "r1"})));
    press(&mut runtime, "card-t-plan-name");
    harness.fake.push("runDetail", Ok(run_detail_with_plan()));
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "plan-sent").is_some(),
        "the Run's sent plan is shown"
    );
    assert!(
        node(&runtime, "plan-read").is_some(),
        "and the Task spec is a press away"
    );
    assert!(
        said_in(&runtime, "plan-panel/plan-objective")
            .contains("A refund that timed out is retried once.")
    );
    assert_eq!(
        keys_starting(&runtime, "plan-ticket-"),
        ["plan-ticket-01", "plan-ticket-02", "plan-ticket-03"],
        "the spec's summary stays beside the Run's plan"
    );
}

#[test]
fn two_tickets_with_one_number_are_each_listed_and_read() {
    let harness = Harness::new();
    let twice = spec(
        3.0,
        json!([
            with_text(ticket("2", "First", "collie", &["One."]), "First body."),
            with_text(ticket("2", "Second", "collie", &["Two."]), "Second body."),
        ]),
    );
    let mut runtime = opened(&harness, planning(json!({})), twice);
    assert_eq!(
        keys_starting(&runtime, "plan-ticket-"),
        ["plan-ticket-2", "plan-ticket-2-2"]
    );
    press(&mut runtime, "plan-read");
    press(&mut runtime, "plan-shown/segment1");
    press(&mut runtime, "plan-file-ticket-2-2");
    assert_eq!(name(&runtime, "plan-raw"), "# 2: Second\n\nSecond body.\n");
    press(&mut runtime, "plan-file-ticket-2");
    assert_eq!(name(&runtime, "plan-raw"), "# 2: First\n\nFirst body.\n");
}

fn inside(at: [f32; 4], x: f32, y: f32) -> bool {
    x >= at[0] && x <= at[0] + at[2] && y >= at[1] && y <= at[1] + at[3]
}

/// Wheels the plan panel at a point beside the Run's reader, which scrolls on its own.
fn wheel_panel(runtime: &mut Runtime<App>, dy: f32) {
    let (port, _) = runtime
        .presented("plan-panel-scroll")
        .expect("the plan panel scrolls");
    let reader = runtime.presented("plan-scroll").map(|(at, _)| at);
    let x = port[0] + port[2] / 2.0;
    let y = [
        port[1] + 8.0,
        port[1] + port[3] - 8.0,
        port[1] + port[3] / 2.0,
    ]
    .into_iter()
    .find(|y| reader.is_none_or(|at| !inside(at, x, *y)))
    .expect("some of the panel is beside the reader");
    runtime.pointer_move(x, y);
    runtime.wheel(x, y, dy);
    for at in 1..=6 {
        runtime.frame(at as f64);
    }
    runtime.settle_all();
    runtime.frame(7.0);
}

/// Wheels the panel top to end beside the Run's reader, which scrolls on its own.
fn reached_by_scrolling(runtime: &mut Runtime<App>, keys: &[&str]) -> Vec<String> {
    let mut seen = Vec::new();
    wheel_panel(runtime, 50_000.0);
    for _ in 0..80 {
        let (port, _) = runtime.presented("plan-panel-scroll").unwrap();
        for key in keys {
            if let Some((at, _)) = runtime.presented(key)
                && at[1] >= port[1] - 0.5
                && at[1] + at[3] <= port[1] + port[3] + 0.5
                && !seen.iter().any(|s| s == key)
            {
                seen.push(key.to_string());
            }
        }
        if runtime.scroll_at_bottom("plan-panel-scroll") == Some(true) {
            break;
        }
        wheel_panel(runtime, -150.0);
    }
    seen.sort();
    seen
}

#[test]
fn every_control_of_a_long_plan_panel_is_reached_by_scrolling_it() {
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let tickets: Vec<Value> = (1..=12)
        .map(|n| ticket(&format!("{n:02}"), &format!("Ticket {n}"), "collie", &[]))
        .collect();
    let missing: Vec<String> = (1..=12)
        .map(|n| format!("Ticket {n:02} has no acceptance criteria."))
        .collect();
    for (with_chat, asked, started) in [false, true]
        .into_iter()
        .flat_map(|chat| (0..=2).map(move |asked| (chat, asked)))
        .flat_map(|(chat, asked)| [Some("r1"), None].map(move |run| (chat, asked, run)))
    {
        let questions: Vec<Value> = (0..asked)
            .map(|n| {
                let mut q = question();
                q["run"] = json!("r1");
                q["id"] = json!(format!("q-{n}"));
                q
            })
            .collect();
        let mut more = json!({"run": "r1", "runs": ["r1"], "questions": questions,
                "decision": questions.first(), "handOver": {"revision": 3.0, "tickets": 12.0,
                "criteria": 0.0, "missing": missing, "started": started}});
        if with_chat {
            more["chat"] = chat.clone();
        }
        let harness = Harness::new();
        let mut runtime = runtime_sized(&harness, planning(more), (1180.0, 800.0));
        press(&mut runtime, "card-t-plan-name");
        harness.fake.push("runDetail", Ok(run_detail_with_plan()));
        harness
            .fake
            .answer("taskContext", Ok(context(spec(3.0, json!(tickets)))));
        settle(&harness, &mut runtime);
        let case = format!("chat {with_chat}, {asked} questions, started {started:?}");
        assert_eq!(
            keys_starting(&runtime, "plan-ticket-").len(),
            12,
            "{case}: the spec is listed"
        );
        let last = match started {
            Some(_) => "plan-readiness",
            None => "plan-missing-11",
        };
        let mut wanted = ["plan-read", "plan-sent", last];
        wanted.sort();
        assert_eq!(
            reached_by_scrolling(&mut runtime, &wanted),
            wanted,
            "{case}: Read and review, the Run's plan and the last of readiness are each reached"
        );
        assert!(
            said_in(&runtime, "plan-readiness").contains(match started {
                Some(_) => "Handed to Collie as r1",
                None => "Ticket 12 has no acceptance criteria.",
            }),
            "{case}"
        );
        let ([_, _, _, reader], _) = runtime.presented("plan-files-scroll").unwrap();
        assert!(
            reader >= 200.0,
            "{case}: the Run's plan has {reader} points"
        );
    }
}

/// Wheels the reader's file list until `key` is wholly in view, or the list ends without it.
fn wheel_files_to(runtime: &mut Runtime<App>, key: &str) -> bool {
    for _ in 0..80 {
        let (list, _) = runtime
            .presented("plan-files-scroll")
            .expect("the file list scrolls");
        let panel = runtime
            .presented("plan-panel-scroll")
            .map_or([0.0, 0.0, 1180.0, 800.0], |(at, _)| at);
        let top = list[1].max(panel[1]).max(0.0);
        let bottom = (list[1] + list[3]).min(panel[1] + panel[3]).min(800.0);
        if let Some((at, _)) = runtime.presented(key)
            && at[1] >= top - 0.5
            && at[1] + at[3] <= bottom + 0.5
        {
            return true;
        }
        if runtime.scroll_at_bottom("plan-files-scroll") == Some(true) {
            return false;
        }
        let (x, y) = (list[0] + list[2] / 2.0, (top + bottom) / 2.0);
        runtime.pointer_move(x, y);
        runtime.wheel(x, y, -150.0);
        for at in 1..=6 {
            runtime.frame(at as f64);
        }
        runtime.settle_all();
        runtime.frame(7.0);
    }
    false
}

fn states(runtime: &Runtime<App>, key: &str) -> Vec<String> {
    let found = node(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    found["states"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s.as_str().map(str::to_string))
        .collect()
}

#[test]
fn the_last_of_thirty_tickets_is_opened_in_each_reader_at_1180_by_800() {
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let spec_tickets: Vec<Value> = (1..=30)
        .map(|n| {
            ticket(
                &format!("{n:02}"),
                &format!("Ticket {n}"),
                "collie",
                &["One."],
            )
        })
        .collect();
    let run_tickets: Vec<Value> = (1..=30)
        .map(|n| {
            json!({"file": format!("{n:02}-t.md"), "title": format!("Run ticket {n}"),
            "done": false})
        })
        .collect();
    let mut detail = run_detail_with_plan();
    detail["detail"]["plan"]["tickets"] = json!(run_tickets);
    for with_chat in [false, true] {
        let mut more = json!({"run": "r1", "runs": ["r1"], "handOver": {"revision": 3.0,
            "tickets": 30.0, "criteria": 30.0, "missing": [], "started": "r1"}});
        if with_chat {
            more["chat"] = chat.clone();
        }
        let harness = Harness::new();
        let mut runtime = runtime_sized(&harness, planning(more), (1180.0, 800.0));
        press(&mut runtime, "card-t-plan-name");
        harness.fake.push("runDetail", Ok(detail.clone()));
        harness
            .fake
            .answer("taskContext", Ok(context(spec(3.0, json!(spec_tickets)))));
        settle(&harness, &mut runtime);

        for _ in 0..40 {
            if runtime.scroll_at_bottom("plan-panel-scroll") == Some(true) {
                break;
            }
            wheel_panel(&mut runtime, -400.0);
        }
        let last_run = "plan-file-issues-30-t-md";
        assert!(
            wheel_files_to(&mut runtime, last_run),
            "chat {with_chat}: the Run's last ticket is reached"
        );
        let ([_, y, _, h], _) = runtime.presented(last_run).unwrap();
        let ([_, ry, _, _], _) = runtime.presented("plan-readiness").unwrap();
        assert!(
            y + h <= ry,
            "chat {with_chat}: the Run's last ticket ends above readiness"
        );
        press(&mut runtime, last_run);
        assert!(
            states(&runtime, last_run).iter().any(|s| s == "checked"),
            "chat {with_chat}: the Run's last ticket is open"
        );

        wheel_panel(&mut runtime, 50_000.0);
        press(&mut runtime, "plan-read");
        press(&mut runtime, "plan-shown/segment1");
        assert!(
            wheel_files_to(&mut runtime, "plan-file-ticket-30"),
            "chat {with_chat}: the spec's last ticket is reached"
        );
        press(&mut runtime, "plan-file-ticket-30");
        assert!(
            name(&runtime, "plan-raw").starts_with("# 30: Ticket 30"),
            "chat {with_chat}: the spec's last ticket is open"
        );
    }
}

fn ready_to_hand_over(more: Value) -> Value {
    let mut task = planning(json!({"handOver": {"revision": 3.0, "tickets": 4.0,
        "criteria": 11.0, "missing": [], "started": null, "workspace": "/home/mk/work/collie"}}));
    for (key, value) in more.as_object().into_iter().flatten() {
        task["handOver"][key] = value.clone();
    }
    task
}

/// implement and a plan-dir Workflow take a work source; general does not.
fn startable() -> Value {
    json!([
        {"id": "implement", "title": "Implement", "description": "Build a plan", "inputs": [
            {"name": "plan", "required": true, "schema": {"type": "string"}, "strategy": "work-source"},
            {"name": "onto", "required": false, "schema": {"type": "string", "default": "master"},
                "strategy": "target-branch"},
            {"name": "then", "required": false, "schema": {"anyOf": [
                {"type": "string", "enum": [""]}, {"type": "string", "enum": ["finish"]},
                {"type": "string", "enum": ["release"]}]}, "strategy": "reach"}]},
        {"id": "general", "title": "General", "description": "Anything", "inputs": [
            {"name": "goal", "required": true, "schema": {"type": "string"}, "strategy": "goal"}]},
        {"id": "build-dir", "title": "Build a plan directory", "description": "", "inputs": [
            {"name": "dir", "required": true, "schema": {"type": "string"}, "strategy": "plan-dir"}]},
    ])
}

const SUMMARY: &str = "Build it with implement on mk-pc, in collie, from spec revision 3: 4 tickets, 11 criteria. When the merge request is open, finish there.";

fn workflows_read(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    assert!(harness.fake.answer("workflows", Ok(startable())));
    settle(harness, runtime);
}

fn starts(harness: &Harness<App>) -> Vec<Value> {
    harness.fake.asked_of("taskStart")
}

#[test]
fn hand_to_collie_from_the_plan_panel_says_what_it_will_do_and_sends_one_task_start() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    assert_eq!(
        harness.fake.asked_of("workflows"),
        [json!({"installation": "inst-pc", "project": "/home/mk/work/collie"})]
    );
    workflows_read(&harness, &mut runtime);
    assert_eq!(name(&runtime, "hand-summary"), SUMMARY);
    assert!(said_in(&runtime, "hand-over").contains("Or say it: hand it to Collie"));
    press(&mut runtime, "hand-start");
    press(&mut runtime, "hand-start");
    assert_eq!(
        starts(&harness),
        [
            json!({"installation": "inst-pc", "task": "t-plan", "revision": 3, "workflow": "implement",
            "inputs": {"onto": "master"}, "workspace": "/home/mk/work/collie"})
        ]
    );
    assert!(
        harness
            .fake
            .answer("taskStart", Ok(json!({"_tag": "Started", "run": "run-9"})))
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "hand-summary").is_none(),
        "the form closes once it started"
    );
}

#[test]
fn change_lists_only_workflows_that_take_a_work_source_with_their_inputs_at_their_defaults() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    workflows_read(&harness, &mut runtime);
    press(&mut runtime, "hand-change");
    assert_eq!(
        keys_starting(&runtime, "hand-workflow-"),
        ["hand-workflow-implement", "hand-workflow-build-dir"]
    );
    assert!(
        node(&runtime, "hand-input-plan").is_none(),
        "the plan is the spec, not typed"
    );
    assert_eq!(
        node(&runtime, "hand-input-onto/input").unwrap()["value"],
        "master"
    );
    assert!(said_in(&runtime, "hand-machine").contains("mk-pc"));
    press(&mut runtime, "hand-input-then/segment3");
    assert!(
        name(&runtime, "hand-summary").ends_with("When the merge request is open, release it.")
    );
    press(&mut runtime, "hand-start");
    assert_eq!(
        starts(&harness),
        [
            json!({"installation": "inst-pc", "task": "t-plan", "revision": 3, "workflow": "implement",
            "inputs": {"onto": "master", "then": "release"}, "workspace": "/home/mk/work/collie"})
        ]
    );
}

#[test]
fn a_stale_revision_is_said_in_the_hosts_words_and_the_form_stays_to_reload_it() {
    let harness = Harness::new();
    let task = ready_to_hand_over(json!({}));
    let mut runtime = opened(&harness, task.clone(), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    workflows_read(&harness, &mut runtime);
    press(&mut runtime, "hand-start");
    let words = "Task t-plan's spec is at revision 4, not 3: read revision 4 and hand that over";
    assert!(
        harness
            .fake
            .answer("taskStart", Err(CallError(words.into())))
    );
    settle(&harness, &mut runtime);
    assert_eq!(name(&runtime, "hand-why"), words);
    assert_eq!(starts(&harness).len(), 1, "nothing is sent again");

    let mut moved = task;
    moved["handOver"]["revision"] = json!(4.0);
    moved["handOver"]["criteria"] = json!(12.0);
    heard(&harness, &mut runtime, upsert(2, moved));
    press(&mut runtime, "hand-reload");
    assert!(
        name(&runtime, "hand-summary").contains("from spec revision 4: 4 tickets, 12 criteria.")
    );
    assert_eq!(
        name(&runtime, "hand-why"),
        format!("Revision 3 was refused: {words}")
    );
    assert!(!start_is_off(&runtime), "revision 4 is ready and unsent");
    assert_eq!(starts(&harness).len(), 1);
}

#[test]
fn the_planning_card_and_the_task_header_open_the_same_hand_over_only_while_it_is_ready() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, ready_to_hand_over(json!({})));
    assert_eq!(name(&runtime, "card-t-plan-primary"), "Hand to Collie");
    press(&mut runtime, "card-t-plan-primary");
    workflows_read(&harness, &mut runtime);
    assert_eq!(name(&runtime, "hand-summary"), SUMMARY);
    runtime.update(|app, _| app.board.dialog = None);
    runtime.frame(1.0);

    press(&mut runtime, "card-t-plan-name");
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    press(&mut runtime, "record-primary");
    workflows_read(&harness, &mut runtime);
    assert_eq!(name(&runtime, "hand-summary"), SUMMARY);
    runtime.update(|app, _| app.board.dialog = None);

    let not_ready = ready_to_hand_over(json!({"missing": ["no tickets"]}));
    heard(&harness, &mut runtime, upsert(2, not_ready));
    assert!(node(&runtime, "record-primary").is_none());
    assert!(node(&runtime, "plan-hand-over").is_none());
    let board = runtime_of(
        &Harness::new(),
        ready_to_hand_over(json!({"missing": ["no tickets"]})),
    );
    assert!(node(&board, "card-t-plan-primary").is_none());

    let started = ready_to_hand_over(json!({"started": "run-9"}));
    heard(&harness, &mut runtime, upsert(3, started.clone()));
    assert_eq!(name(&runtime, "record-handed"), "Handed to Collie as run-9");
    assert!(node(&runtime, "record-primary").is_none());
    let board = runtime_of(&Harness::new(), started);
    assert_eq!(
        name(&board, "card-t-plan-handed"),
        "Handed to Collie as run-9"
    );
    assert!(node(&board, "card-t-plan-primary").is_none());
}

#[test]
fn a_host_that_takes_no_task_start_leaves_no_hand_to_collie_anywhere() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    workflows_read(&harness, &mut runtime);
    press(&mut runtime, "hand-start");
    assert!(
        harness
            .fake
            .answer("taskStart", Ok(json!({"_tag": "NotOffered"})))
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "hand-summary").is_none());
    assert!(node(&runtime, "plan-hand-over").is_none());
    assert!(node(&runtime, "record-primary").is_none());
    press(&mut runtime, "back");
    assert!(node(&runtime, "card-t-plan-name").is_some());
    assert!(node(&runtime, "card-t-plan-primary").is_none());
}

fn key(runtime: &mut Runtime<App>, key: Key) {
    runtime.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    runtime.frame(1.0);
}

fn retyped(runtime: &mut Runtime<App>, field: &str, said: &str) {
    press(runtime, field);
    key(runtime, Key::End);
    for _ in 0..60 {
        key(runtime, Key::Backspace);
    }
    if !said.is_empty() {
        key(runtime, Key::Text(said.into()));
    }
}

fn start_is_off(runtime: &Runtime<App>) -> bool {
    states(runtime, "hand-start")
        .iter()
        .any(|s| s == "disabled")
}

fn handing(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = opened(harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    workflows_read(harness, &mut runtime);
    runtime
}

#[test]
fn clearing_the_workspace_starts_the_run_at_the_projects_root_the_summary_names() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    press(&mut runtime, "hand-change");
    retyped(&mut runtime, "hand-workspace", "");
    key(&mut runtime, Key::Enter);
    assert_eq!(
        harness.fake.asked_of("workflows").last(),
        Some(&json!({"installation": "inst-pc", "project": "projects-root"}))
    );
    workflows_read(&harness, &mut runtime);
    assert!(name(&runtime, "hand-summary").contains(", at the Projects root, "));
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness)[0]["workspace"], "projects-root");
}

#[test]
fn start_sends_only_the_workflow_read_for_the_workspace_it_names() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    press(&mut runtime, "hand-change");
    retyped(&mut runtime, "hand-workspace", "/home/mk/work/other");
    assert!(start_is_off(&runtime), "an unread workspace cannot start");
    press(&mut runtime, "hand-start");
    assert!(starts(&harness).is_empty());

    press(&mut runtime, "hand-workspace");
    key(&mut runtime, Key::Enter);
    assert!(start_is_off(&runtime), "nor while its Workflows are read");
    assert!(!name(&runtime, "hand-summary").contains("merge request"));
    assert!(
        harness
            .fake
            .answer("workflows", Err(CallError("unreachable".into())))
    );
    settle(&harness, &mut runtime);
    assert!(start_is_off(&runtime), "nor after they could not be read");
    press(&mut runtime, "hand-start");

    press(&mut runtime, "hand-workspace");
    key(&mut runtime, Key::Enter);
    assert!(harness.fake.answer("workflows", Ok(json!([]))));
    settle(&harness, &mut runtime);
    assert!(start_is_off(&runtime), "nor when none builds from a plan");
    assert!(starts(&harness).is_empty());

    press(&mut runtime, "hand-workspace");
    key(&mut runtime, Key::Enter);
    workflows_read(&harness, &mut runtime);
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness)[0]["workspace"], "/home/mk/work/other");
}

fn refused_as_stale(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    press(runtime, "hand-start");
    let words = "Task t-plan's spec is at revision 4, not 3: read revision 4 and hand that over";
    assert!(
        harness
            .fake
            .answer("taskStart", Err(CallError(words.into())))
    );
    settle(harness, runtime);
}

#[test]
fn enter_in_an_input_does_not_send_a_refused_revision_again() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    refused_as_stale(&harness, &mut runtime);
    press(&mut runtime, "hand-change");
    press(&mut runtime, "hand-input-onto");
    key(&mut runtime, Key::Enter);
    assert_eq!(starts(&harness).len(), 1);
    assert!(node(&runtime, "hand-why").is_some());
}

#[test]
fn reload_starts_only_a_fresh_ready_revision_and_names_a_run_already_started() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    refused_as_stale(&harness, &mut runtime);
    press(&mut runtime, "hand-reload");
    assert!(start_is_off(&runtime), "the board still says revision 3");
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness).len(), 1);

    let missing = ready_to_hand_over(json!({"revision": 4.0, "missing": ["no tickets"]}));
    heard(&harness, &mut runtime, upsert(2, missing));
    press(&mut runtime, "hand-reload");
    assert!(start_is_off(&runtime), "revision 4 is not ready");
    assert!(name(&runtime, "hand-why").contains("no tickets"));

    let started = ready_to_hand_over(json!({"revision": 4.0, "started": "run-10"}));
    heard(&harness, &mut runtime, upsert(3, started));
    assert!(
        node(&runtime, "hand-reload").is_none(),
        "nothing is left to reload"
    );
    assert!(start_is_off(&runtime), "revision 4 was started already");
    assert_eq!(name(&runtime, "hand-handed"), "Handed to Collie as run-10");
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness).len(), 1);
}

#[test]
fn a_refusal_of_the_sent_revision_does_not_stop_a_newer_one_reloaded_while_it_was_sent() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    press(&mut runtime, "hand-start");
    let fresh = ready_to_hand_over(json!({"revision": 4.0}));
    heard(&harness, &mut runtime, upsert(2, fresh));
    press(&mut runtime, "hand-reload");
    let words = "Task t-plan's spec is at revision 4, not 3: read revision 4 and hand that over";
    assert!(
        harness
            .fake
            .answer("taskStart", Err(CallError(words.into())))
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        said_in(&runtime, "hand-why"),
        format!("Revision 3 was refused: {words}")
    );
    assert!(!start_is_off(&runtime), "revision 4 is ready and unsent");
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness).len(), 2);
    assert_eq!(starts(&harness)[1]["revision"], 4);
}

#[test]
fn a_workspace_whose_workflows_fail_or_are_none_still_says_how_the_pending_start_ended() {
    let refused = "Task t-plan's spec is at revision 4, not 3: read revision 4 and hand that over";
    let lookups = [
        (
            Err(CallError("unreachable".into())),
            "Its Workflows could not be read: unreachable",
        ),
        (Ok(json!([])), "No Workflow here builds from a plan"),
    ];
    let answers = [
        (
            Err(CallError(refused.into())),
            format!("Revision 3 was refused: {refused}"),
        ),
        (
            Ok(json!({"_tag": "Started", "run": "run-11"})),
            "Revision 3 was handed to Collie as run-11".to_string(),
        ),
    ];
    for (lookup, lookup_said) in &lookups {
        for (answer, outcome) in &answers {
            let harness = Harness::new();
            let mut runtime = handing(&harness);
            press(&mut runtime, "hand-start");
            let fresh = ready_to_hand_over(json!({"revision": 4.0}));
            heard(&harness, &mut runtime, upsert(2, fresh));
            press(&mut runtime, "hand-reload");
            press(&mut runtime, "hand-change");
            retyped(&mut runtime, "hand-workspace", "/home/mk/work/other");
            key(&mut runtime, Key::Enter);
            assert!(harness.fake.answer("workflows", lookup.clone()));
            assert!(harness.fake.answer("taskStart", answer.clone()));
            settle(&harness, &mut runtime);
            let said = said_in(&runtime, "hand-why");
            assert!(said.contains(lookup_said), "{said}");
            assert!(said.contains(outcome.as_str()), "{said}");
        }
    }
}

#[test]
fn a_run_started_for_a_revision_two_reloads_ago_is_named_and_the_newest_stays_startable() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    press(&mut runtime, "hand-start");
    for (seq, revision) in [(2, 4.0), (3, 5.0)] {
        let fresh = ready_to_hand_over(json!({"revision": revision}));
        heard(&harness, &mut runtime, upsert(seq, fresh));
        press(&mut runtime, "hand-reload");
    }
    assert!(
        harness
            .fake
            .answer("taskStart", Ok(json!({"_tag": "Started", "run": "run-11"})))
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        said_in(&runtime, "hand-why"),
        "Revision 3 was handed to Collie as run-11"
    );
    assert!(name(&runtime, "hand-summary").contains("from spec revision 5:"));
    assert!(!start_is_off(&runtime), "revision 5 is ready and unsent");
    press(&mut runtime, "hand-start");
    assert_eq!(starts(&harness).len(), 2);
    assert_eq!(starts(&harness)[1]["revision"], 5);
}

#[test]
fn the_card_and_header_keep_naming_the_started_run_once_the_task_is_building() {
    let building = ready_to_hand_over(json!({"started": "run-9"}));
    let mut building = building;
    building["phase"] = json!("building");
    building["queued"] = json!(false);
    let board = runtime_of(&Harness::new(), building.clone());
    assert_eq!(
        name(&board, "card-t-plan-handed"),
        "Handed to Collie as run-9"
    );
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, building);
    press(&mut runtime, "card-t-plan-name");
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    assert_eq!(name(&runtime, "record-handed"), "Handed to Collie as run-9");
}

fn with_inputs(extra: Vec<Value>) -> Value {
    let mut all = startable();
    let inputs = all[0]["inputs"].as_array_mut().unwrap();
    inputs.extend(extra);
    all
}

#[test]
fn every_input_and_start_of_a_long_workflow_are_reached_at_1180_by_800() {
    let harness = Harness::new();
    let mut runtime = runtime_sized(&harness, ready_to_hand_over(json!({})), (1180.0, 800.0));
    press(&mut runtime, "card-t-plan-primary");
    let extra = (1..=15)
        .map(|at| {
            json!({"name": format!("extra{at:02}"), "required": false,
            "schema": {"type": "string", "default": "x"}, "strategy": "optional"})
        })
        .collect();
    assert!(harness.fake.answer("workflows", Ok(with_inputs(extra))));
    settle(&harness, &mut runtime);
    press(&mut runtime, "hand-change");
    let [_, y, _, h] = rect(&runtime, "hand-start");
    assert!(y + h <= 800.0, "Start is in the window");
    let mut reached = false;
    for _ in 0..40 {
        let (port, _) = runtime.presented("hand-changes").expect("Change… scrolls");
        if let Some(([_, fy, _, fh], _)) = runtime.presented("hand-workspace")
            && fy >= port[1] - 0.5
            && fy + fh <= port[1] + port[3] + 0.5
            && fy + fh <= 800.0
        {
            reached = true;
            break;
        }
        let (x, my) = (port[0] + port[2] / 2.0, port[1] + port[3] / 2.0);
        runtime.pointer_move(x, my);
        runtime.wheel(x, my, -150.0);
        for at in 1..=6 {
            runtime.frame(at as f64);
        }
        runtime.settle_all();
    }
    assert!(reached, "the last field is reached by scrolling");
}

#[test]
fn a_required_input_with_no_value_opens_change_and_says_so() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    let target = json!({"name": "target", "required": true, "schema": {"type": "string"},
        "strategy": "optional"});
    assert!(
        harness
            .fake
            .answer("workflows", Ok(with_inputs(vec![target])))
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "hand-start");
    assert!(starts(&harness).is_empty());
    assert!(said_in(&runtime, "hand-input-target-error").contains("needs a value"));
}

#[test]
fn the_summary_says_what_happens_at_the_merge_request_from_the_reach_input_not_its_name() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    press(&mut runtime, "plan-panel/plan-hand-over");
    let mut all = startable();
    all[0]["inputs"] = json!([
        {"name": "plan", "required": true, "schema": {"type": "string"}, "strategy": "work-source"},
        {"name": "then", "required": false, "schema": {"type": "string", "default": "note"},
            "strategy": "optional"},
        {"name": "afterwards", "required": false, "schema": {"type": "string", "default": "release"},
            "strategy": "reach"}]);
    assert!(harness.fake.answer("workflows", Ok(all)));
    settle(&harness, &mut runtime);
    assert!(
        name(&runtime, "hand-summary").ends_with("When the merge request is open, release it.")
    );
}

fn in_window(runtime: &Runtime<App>, key: &str) -> bool {
    let [_, y, _, h] = rect(runtime, key);
    y >= 0.0 && y + h <= 800.0
}

fn long_form_at_1180(harness: &Harness<App>, extra: Vec<Value>) -> Runtime<App> {
    let mut runtime = runtime_sized(harness, ready_to_hand_over(json!({})), (1180.0, 800.0));
    press(&mut runtime, "card-t-plan-primary");
    let mut extra = extra;
    extra.extend((1..=15).map(|at| {
        json!({"name": format!("extra{at:02}"), "required": false,
        "schema": {"type": "string", "default": "x"}, "strategy": "optional"})
    }));
    let mut all = with_inputs(vec![]);
    let inputs = all[0]["inputs"].as_array_mut().unwrap();
    inputs.extend(extra.into_iter().rev());
    assert!(harness.fake.answer("workflows", Ok(all)));
    settle(harness, &mut runtime);
    press(&mut runtime, "hand-change");
    runtime
}

#[test]
fn an_open_summary_does_not_start_a_revision_another_client_handed_over() {
    let harness = Harness::new();
    let mut runtime = handing(&harness);
    let mut building = ready_to_hand_over(json!({"started": "run-10"}));
    building["phase"] = json!("building");
    building["queued"] = json!(false);
    heard(&harness, &mut runtime, upsert(2, building));
    assert!(start_is_off(&runtime));
    assert_eq!(name(&runtime, "hand-handed"), "Handed to Collie as run-10");
    press(&mut runtime, "hand-start");
    press(&mut runtime, "hand-change");
    press(&mut runtime, "hand-input-onto");
    key(&mut runtime, Key::Enter);
    assert!(starts(&harness).is_empty());
}

#[test]
fn a_long_list_of_what_is_missing_leaves_reload_and_start_in_the_window_at_1180_by_800() {
    let harness = Harness::new();
    let mut runtime = long_form_at_1180(&harness, vec![]);
    refused_as_stale(&harness, &mut runtime);
    let missing: Vec<String> = (1..=85)
        .map(|at| format!("ticket {at:02} \"Ticket {at}\" has no acceptance criteria"))
        .collect();
    let moved = ready_to_hand_over(json!({"revision": 4.0, "missing": missing}));
    heard(&harness, &mut runtime, upsert(2, moved));
    press(&mut runtime, "hand-reload");
    assert!(said_in(&runtime, "hand-why").contains("ticket 85"));
    assert!(
        in_window(&runtime, "hand-reload"),
        "Reload is in the window"
    );
    assert!(in_window(&runtime, "hand-start"), "Start is in the window");
}

#[test]
fn a_required_input_below_a_long_form_is_named_in_the_window_when_start_is_pressed() {
    let harness = Harness::new();
    let target = json!({"name": "target", "required": true, "schema": {"type": "string"},
        "strategy": "optional"});
    let mut runtime = long_form_at_1180(&harness, vec![target]);
    press(&mut runtime, "hand-start");
    assert!(starts(&harness).is_empty());
    assert!(said_in(&runtime, "hand-why").contains("needs a value"));
    assert!(
        in_window(&runtime, "hand-why"),
        "the reason is in the window"
    );
}

const APPROVE: &str = "Approve: Hand to Collie…";

#[test]
fn approve_in_the_reader_of_a_planning_task_opens_the_same_hand_over_and_the_header_holds_none() {
    let harness = Harness::new();
    let mut runtime = opened(&harness, ready_to_hand_over(json!({})), three_tickets());
    assert_eq!(name(&runtime, "record-primary"), "Hand to Collie");
    press(&mut runtime, "plan-read");
    assert!(
        node(&runtime, "record-primary").is_none(),
        "the header's Hand to Collie is hidden while the reader is open"
    );
    assert_eq!(name(&runtime, "plan-approve"), APPROVE);
    press(&mut runtime, "plan-approve");
    workflows_read(&harness, &mut runtime);
    assert_eq!(name(&runtime, "hand-summary"), SUMMARY);
    runtime.update(|app, _| app.board.dialog = None);

    let missing = "Ticket 02 has no acceptance criteria.";
    heard(
        &harness,
        &mut runtime,
        upsert(2, ready_to_hand_over(json!({"missing": [missing]}))),
    );
    assert!(node(&runtime, "plan-approve").is_none());
    assert_eq!(name(&runtime, "plan-approve-missing"), missing);
}

#[test]
fn the_reader_of_a_building_task_keeps_its_bar_with_no_approve() {
    let harness = Harness::new();
    let mut building = ready_to_hand_over(json!({}));
    building["phase"] = json!("building");
    let mut runtime = runtime_of(&harness, building);
    press(&mut runtime, "card-t-plan-name");
    press(&mut runtime, "tab-plan");
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(&harness, &mut runtime);
    press(&mut runtime, "plan-read");
    assert!(node(&runtime, "plan-bar/plan-shown").is_some(), "its bar");
    assert!(node(&runtime, "plan-approve").is_none());
    assert!(node(&runtime, "plan-approve-missing").is_none());
}

fn has_state(node: &Value, state: &str) -> bool {
    node["states"]
        .as_array()
        .is_some_and(|s| s.iter().any(|one| one == state))
}

/// A Planning Task whose Run r1 has a plan and a live planner, with two plan drafts written.
fn two_plan_drafts(harness: &Harness<App>) -> Runtime<App> {
    two_plan_drafts_on(harness, true)
}

fn two_plan_drafts_on(harness: &Harness<App>, takes_text: bool) -> Runtime<App> {
    plan_drafts_at(harness, takes_text, (1720.0, 1600.0), json!({}))
}

fn plan_drafts_at(
    harness: &Harness<App>,
    takes_text: bool,
    size: (f32, f32),
    more: Value,
) -> Runtime<App> {
    let planner = json!([{"name": "planner-1", "role": "planner", "status": "working",
        "now": null, "run": "r1"}]);
    let mut task = planning(json!({"run": "r1", "runs": ["r1"], "agents": planner}));
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    let mut runtime = runtime_sized(harness, task, size);
    press(&mut runtime, "card-t-plan-name");
    let mut detail = run_detail_with_plan();
    detail["detail"]["agents"] =
        json!([{"operation": "plan", "agent": "planner-1", "harness": "claude"}]);
    harness.fake.push("runDetail", Ok(detail));
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(harness, &mut runtime);
    if !takes_text {
        older_host(harness, &mut runtime);
    }
    for (quote, words) in [
        ("Refunds", "Say which refunds"),
        ("Refunds", "Name the retry"),
    ] {
        runtime.update(move |app, _| {
            app.choose_plan_span(plan_anchor("SPEC.md", quote, None));
            app.record.open.as_mut().unwrap().comment = TextEdit::new(words.to_string());
            app.add_plan_comment();
        });
    }
    runtime.invalidate();
    runtime.frame(1.0);
    runtime
}

#[test]
fn plan_drafts_on_a_planning_task_go_to_the_task_chat_first_as_one_task_chat_with_their_text() {
    let harness = Harness::new();
    let mut runtime = two_plan_drafts(&harness);
    let choices = keys_starting(&runtime, "deliver-to-");
    assert_eq!(
        choices.first().map(String::as_str),
        Some("deliver-to-task-chat"),
        "{choices:?}"
    );
    assert!(choices.len() > 1, "the planner stays listed: {choices:?}");
    let chat = node(&runtime, "deliver-to-task-chat").unwrap();
    assert_eq!(chat["name"], "The Task chat");
    assert!(has_state(&chat, "checked"), "preselected: {chat:#}");
    press(&mut runtime, "send-review");
    let sent = harness.fake.asked_of("taskChat");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["installation"], "inst-pc");
    assert_eq!(sent[0]["task"], "t-plan");
    let text = sent[0]["text"].as_str().unwrap_or_default();
    assert!(
        text.contains("Say which refunds") && text.contains("Name the retry"),
        "{text}"
    );
    assert!(acts(&harness, "Deliver").is_empty(), "no deliver");
    harness.fake.answer(
        "taskChat",
        Ok(json!({"_tag": "Opened", "chat": {"terminal": "t-plan-chat",
            "harness": "claude", "model": "opus", "attach": "hc attach t-plan-chat"}})),
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "send-review").is_none(),
        "the drafts went once the host took them"
    );
}

#[test]
fn a_host_that_does_not_say_its_task_chat_takes_text_never_lists_it_and_the_drafts_go_to_an_agent()
{
    let harness = Harness::new();
    let mut runtime = two_plan_drafts_on(&harness, false);
    assert!(
        node(&runtime, "send-review").is_some(),
        "the drafts are listed"
    );
    assert!(
        !keys_starting(&runtime, "deliver-to").contains(&"deliver-to-task-chat".to_string()),
        "{:?}",
        keys_starting(&runtime, "deliver-to")
    );
    assert!(said_in(&runtime, "review-goes").contains("planner"));
    press(&mut runtime, "send-review");
    assert!(harness.fake.asked_of("taskChat").is_empty());
    assert_eq!(acts(&harness, "Deliver").len(), 1);
}

#[test]
fn a_task_chat_that_answers_not_offered_keeps_the_drafts() {
    let harness = Harness::new();
    let mut runtime = two_plan_drafts(&harness);
    press(&mut runtime, "send-review");
    assert!(
        harness
            .fake
            .answer("taskChat", Ok(json!({"_tag": "NotOffered"}))),
        "the drafts were sent to the Task chat first"
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "send-review").is_some(),
        "the drafts are kept"
    );
    assert!(said_in(&runtime, "record-notice").contains("cannot send comments to the Task chat"));
    assert!(
        !keys_starting(&runtime, "deliver-to").contains(&"deliver-to-task-chat".to_string()),
        "{:?}",
        keys_starting(&runtime, "deliver-to")
    );
    assert!(!said_in(&runtime, "deliver-to").contains("Task chat"));
    assert!(said_in(&runtime, "review-goes").contains("planner"));
    press(&mut runtime, "send-review");
    assert_eq!(
        harness.fake.asked_of("taskChat").len(),
        1,
        "the refused chat is not asked again"
    );
    assert_eq!(acts(&harness, "Deliver").len(), 1);
}

#[test]
fn a_late_task_chat_answer_is_said_on_its_own_task_and_holds_no_other_tasks_send() {
    let harness = Harness::new();
    let mut runtime = two_plan_drafts(&harness);
    let other = planning(json!({"id": "t-two", "name": "Another plan"}));
    heard(&harness, &mut runtime, upsert(2, other));
    press(&mut runtime, "send-review");
    runtime.update(|app, _| app.open_card("inst-pc:t-two"));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().task.as_deref(),
        Some("t-two")
    );
    assert!(
        node(&runtime, "record-notice").is_none_or(|n| n["name"] != "Sending…"),
        "the other Task is not sending"
    );
    harness.fake.answer(
        "taskChat",
        Ok(json!({"_tag": "Opened", "chat": {"terminal": "t-plan-chat",
            "harness": "claude", "model": "opus", "attach": "hc attach t-plan-chat"}})),
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "record-notice").is_none()
            || !said_in(&runtime, "record-notice").contains("Task chat"),
        "the answer is not said on the other Task"
    );
    runtime.update(|app, _| app.open_card("inst-pc:t-plan"));
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "send-review").is_none(),
        "the sent drafts are cleared"
    );
}

/// A queued Planning Task, no Run yet, its spec open in the reader.
fn reading_the_spec(harness: &Harness<App>, task: Value, size: (f32, f32)) -> Runtime<App> {
    let mut runtime = runtime_sized(harness, task, size);
    press(&mut runtime, "card-t-plan-name");
    harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())));
    settle(harness, &mut runtime);
    press(&mut runtime, "plan-read");
    runtime
}

fn comment_on_spec(
    runtime: &mut Runtime<App>,
    file: &'static str,
    quote: &'static str,
    words: &str,
) {
    runtime.update(move |app, _| app.choose_plan_span(spec_anchor(file, quote)));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(
        node(runtime, "plan-composer").is_some(),
        "selecting in the spec opens the comment box"
    );
    let words = words.to_string();
    runtime.update(move |app, _| {
        app.record.open.as_mut().unwrap().comment = TextEdit::new(words);
    });
    runtime.invalidate();
    runtime.frame(1.0);
    press(runtime, "add-plan-comment");
}

#[test]
fn the_spec_reader_of_a_queued_planning_task_takes_comments_and_sends_them_to_the_task_chat() {
    let harness = Harness::new();
    let mut runtime = reading_the_spec(&harness, ready_to_hand_over(json!({})), (1720.0, 1600.0));
    comment_on_spec(
        &mut runtime,
        "SPEC.md",
        "Retry refunds",
        "Say which refunds",
    );
    comment_on_spec(&mut runtime, "SPEC.md", "retried once", "Name the retry");
    assert!(
        said_in(&runtime, "deliver-to").contains("The Task chat"),
        "the Task chat is the one recipient"
    );
    assert!(said_in(&runtime, "review-goes").contains("to the Task chat"));

    let other = planning(json!({"id": "t-two", "name": "Another plan"}));
    heard(&harness, &mut runtime, upsert(2, other));
    runtime.update(|app, _| app.open_card("inst-pc:t-two"));
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "send-review").is_none(),
        "another queued Task keeps no drafts of this one"
    );
    runtime.update(|app, _| app.open_card("inst-pc:t-plan"));
    while harness
        .fake
        .answer("taskContext", Ok(context(three_tickets())))
    {}
    settle(&harness, &mut runtime);
    press(&mut runtime, "plan-read");

    press(&mut runtime, "send-review");
    let sent = harness.fake.asked_of("taskChat");
    assert_eq!(sent.len(), 1, "{sent:?}");
    let text = sent[0]["text"].as_str().unwrap_or_default();
    assert!(
        text.contains("Say which refunds")
            && text.contains("Name the retry")
            && text.contains("Task spec"),
        "{text}"
    );
    assert!(acts(&harness, "Deliver").is_empty());
}

#[test]
fn approve_and_why_it_waits_fit_the_reader_at_1180_with_the_chat_open() {
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let harness = Harness::new();
    let runtime = reading_the_spec(
        &harness,
        ready_to_hand_over(json!({}))
            .as_object()
            .cloned()
            .map(|mut t| {
                t.insert("chat".into(), chat.clone());
                Value::Object(t)
            })
            .unwrap(),
        (1180.0, 800.0),
    );
    let [x, _, w, _] = rect(&runtime, "plan-approve");
    assert!(x >= 0.0 && x + w <= 1180.0, "Approve spans {x}..{}", x + w);

    let missing = [
        "Ticket 02 has no acceptance criteria.",
        "Ticket 03 names no repository the Task's Project has.",
        "The spec has no objective a reader could check.",
    ];
    let mut waiting = ready_to_hand_over(json!({"missing": missing}));
    waiting["chat"] = chat;
    let harness = Harness::new();
    let runtime = reading_the_spec(&harness, waiting, (1180.0, 800.0));
    let [x, _, w, h] = rect(&runtime, "plan-approve-missing");
    assert!(
        x >= 0.0 && x + w <= 1180.0,
        "the reason spans {x}..{}",
        x + w
    );
    assert!(
        h >= 30.0,
        "the reasons wrap rather than cut off: {h} points high"
    );
}

#[test]
fn a_spec_draft_stays_with_its_machine_when_another_has_a_task_of_the_same_id() {
    let harness = Harness::new();
    let mut runtime = reading_the_spec(&harness, ready_to_hand_over(json!({})), (1720.0, 1600.0));
    comment_on_spec(
        &mut runtime,
        "SPEC.md",
        "Retry refunds",
        "Say which refunds",
    );
    let mut mac = snapshot(ready_to_hand_over(json!({})));
    mac["machine"] = json!({"installation": "inst-mac", "profile": "p-mac", "name": "mk-mac"});
    mac["message"]["installation"] = json!("inst-mac");
    heard(&harness, &mut runtime, mac);
    runtime.update(|app, _| app.open_card("inst-mac:t-plan"));
    settle(&harness, &mut runtime);
    let open = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(open.installation, "inst-mac");
    assert!(
        runtime.state.record.drafts_of(open).is_empty(),
        "{:?}",
        runtime.state.record.drafts_of(open)
    );
}

/// The left and right edges of `key`, and its top and bottom.
fn edges(runtime: &Runtime<App>, key: &str) -> (f32, f32, f32, f32) {
    let [x, y, w, h] = rect(runtime, key);
    (x, x + w, y, y + h)
}

#[test]
fn with_drafts_the_reader_keeps_its_controls_and_a_readable_spec_at_1180_and_1720_with_the_chat_open()
 {
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    for (w, h) in [(1180.0f32, 800.0f32), (1720.0, 1000.0)] {
        let mut task = ready_to_hand_over(json!({}));
        task["chat"] = chat.clone();
        let harness = Harness::new();
        let mut runtime = reading_the_spec(&harness, task, (w, h));
        comment_on_spec(
            &mut runtime,
            "SPEC.md",
            "Retry refunds",
            "Say which refunds",
        );
        runtime.update(|app, _| app.choose_plan_span(spec_anchor("SPEC.md", "retried once")));
        runtime.invalidate();
        runtime.frame(1.0);
        runtime.frame(1.1);
        let (tray_left, tray_right, tray_top, _) = edges(&runtime, "send-review");
        let (_, _, review_top, _) = edges(&runtime, "review-goes");
        for key in ["plan-shown", "plan-approve", "draft-kind", "plan-scroll"] {
            let (left, right, top, bottom) = edges(&runtime, key);
            assert!(
                right <= w && left >= 0.0,
                "{key} spans {left}..{right} at {w}"
            );
            let apart =
                right <= tray_left || left >= tray_right || bottom <= review_top.min(tray_top);
            assert!(
                apart,
                "the drafts cover {key} at {w}: {left}..{right}, {top}..{bottom}"
            );
        }
        draft_controls_in_view(&runtime, "d1", h);
        let [_, _, spec_w, spec_h] = rect(&runtime, "plan-scroll");
        assert!(
            spec_w >= rect(&runtime, "plan-shown")[2] && spec_h >= 100.0,
            "the spec is {spec_w}x{spec_h} at {w}"
        );
    }
}

#[test]
fn many_missing_reasons_scroll_with_the_spec_at_1180() {
    let missing: Vec<String> = (1..=30)
        .map(|n| format!("Ticket {n:02} has no acceptance criteria."))
        .collect();
    let mut task = ready_to_hand_over(json!({"missing": missing}));
    task["chat"] = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let harness = Harness::new();
    let runtime = reading_the_spec(&harness, task, (1180.0, 800.0));
    let (_, _, scroll_top, scroll_bottom) = edges(&runtime, "plan-scroll");
    assert!(
        scroll_bottom - scroll_top >= 100.0,
        "the spec scrolls in {scroll_top}..{scroll_bottom}"
    );
    assert!(
        scroll_bottom <= 800.0,
        "the scroller ends at {scroll_bottom}"
    );
    let (_, _, reasons_top, reasons_bottom) = edges(&runtime, "plan-approve-missing");
    let (_, _, text_top, _) = edges(&runtime, "plan-text");
    assert!(
        reasons_top >= scroll_top,
        "the reasons scroll with the spec"
    );
    assert!(
        text_top >= reasons_bottom,
        "the spec follows the reasons in the same scroll"
    );
}

/// The draft's Edit and Remove are drawn within the drafts' visible part, above `bottom`.
fn draft_controls_in_view(runtime: &Runtime<App>, draft: &str, bottom_edge: f32) {
    let (_, _, tray_top, tray_bottom) = edges(runtime, "review-comments");
    let (_, _, recipients_top, _) = edges(runtime, "deliver-to");
    for key in [
        format!("draft-edit-{draft}"),
        format!("draft-remove-{draft}"),
    ] {
        let (_, _, top, bottom) = edges(runtime, &key);
        assert!(
            top >= tray_top
                && bottom <= tray_bottom.min(bottom_edge).min(recipients_top)
                && bottom - top >= 16.0,
            "{key} at {top}..{bottom}, the drafts shown in {tray_top}..{tray_bottom}"
        );
    }
}

#[test]
fn the_run_plan_reader_shows_its_drafts_controls_and_recipients_at_1180_with_the_chat_open() {
    let chat = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let harness = Harness::new();
    let mut runtime = plan_drafts_at(&harness, true, (1180.0, 800.0), json!({"chat": chat}));
    runtime.frame(1.1);
    runtime.frame(1.2);
    assert!(
        node(&runtime, "plan-scroll").is_some(),
        "the Run's plan is read"
    );
    assert!(
        keys_starting(&runtime, "deliver-to-").len() > 1,
        "two recipients"
    );
    let [_, reader_top, _, reader_h] = rect(&runtime, "plan-files-scroll");
    draft_controls_in_view(&runtime, "d1", reader_top + reader_h);
    let [_, _, spec_w, spec_h] = rect(&runtime, "plan-scroll");
    assert!(
        spec_h >= 100.0 && spec_w > 0.0,
        "the plan is {spec_w}x{spec_h}"
    );
}

#[test]
fn approve_stays_outside_the_spec_scroll_at_1180() {
    let mut task = ready_to_hand_over(json!({}));
    task["chat"] = json!({"terminal": "t-plan-chat", "harness": "claude", "model": "opus",
        "status": "idle"});
    let harness = Harness::new();
    let runtime = reading_the_spec(&harness, task, (1180.0, 800.0));
    let (_, _, _, approve_bottom) = edges(&runtime, "plan-approve");
    let (_, _, scroll_top, _) = edges(&runtime, "plan-scroll");
    assert!(
        approve_bottom <= scroll_top,
        "Approve ends at {approve_bottom}, the spec scrolls from {scroll_top}"
    );
}

#[test]
fn a_refused_task_chat_leaves_a_queued_tasks_spec_drafts_shown_and_says_nobody_takes_them() {
    let harness = Harness::new();
    let mut runtime = reading_the_spec(&harness, ready_to_hand_over(json!({})), (1720.0, 1600.0));
    comment_on_spec(
        &mut runtime,
        "SPEC.md",
        "Retry refunds",
        "Say which refunds",
    );
    press(&mut runtime, "send-review");
    assert!(
        harness
            .fake
            .answer("taskChat", Ok(json!({"_tag": "NotOffered"})))
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "draft-edit-d1").is_some(),
        "the draft stays editable"
    );
    assert!(node(&runtime, "draft-remove-d1").is_some());
    assert!(!said_in(&runtime, "deliver-to").contains("Task chat"));
    assert!(said_in(&runtime, "send-unavailable").contains("no Run has started"));
    assert!(has_state(
        &node(&runtime, "send-review").unwrap(),
        "disabled"
    ));
}

#[test]
fn approve_waits_while_the_spec_shown_is_older_than_the_one_ready_to_hand_over() {
    let harness = Harness::new();
    let mut runtime = reading_the_spec(&harness, ready_to_hand_over(json!({})), (1720.0, 1600.0));
    assert!(node(&runtime, "plan-approve").is_some());
    let mut moved = ready_to_hand_over(json!({"revision": 4.0}));
    moved["contextSeq"] = json!(2.0);
    heard(&harness, &mut runtime, upsert(2, moved));
    assert!(
        node(&runtime, "plan-approve").is_none(),
        "revision 4 is not the one shown"
    );
    assert!(said_in(&runtime, "plan-approve-stale").contains("revision 4"));
    let mut four = three_tickets();
    four["revision"] = json!(4.0);
    harness.fake.answer("taskContext", Ok(context(four)));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "plan-approve").is_some());
}
