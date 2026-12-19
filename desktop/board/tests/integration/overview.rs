//! A Task's Overview as the human meets it: opened from its card, read from the Task's spec,
//! its open decisions answered in place, and Back and the breadcrumb keeping the Task.

use crate::support;

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::TerminalPayload;
use collie_desktop_terminal::view::Tab;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use rune_kit::diff::{LineRange, LineRef, Side};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const NOW: f64 = 1_794_398_400_000.0;

fn task(id: &str, name: &str, state: &str, more: Value) -> Value {
    let mut task = json!({
        "id": id, "name": name, "project": "content", "state": state, "steps": [],
        "sentence": format!("{name} is under way."), "age": "5m", "drift": null, "held": null,
        "heldBy": null, "decision": null, "agents": [], "children": [], "mr": null,
        "branch": null, "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": format!("r-{id}"), "runs": [format!("r-{id}")],
        "at": NOW - 60_000.0,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        task[key] = value.clone();
    }
    task
}

fn pc() -> Value {
    json!({"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"})
}

fn snapshot(tasks: Vec<Value>) -> Value {
    json!({"machine": pc(), "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "tasks": tasks, "seq": 1,
        "projects": [{"installation": "inst-pc", "id": "project-payments", "name": "Payments",
            "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0}],
    }})
}

fn question(run: &str, step: &str, agent: &str, text: &str) -> Value {
    json!({"kind": "question", "run": run, "id": "approve", "step": step, "topic": "the path",
    "text": text, "agent": agent, "options": [
        {"id": "yes", "title": "Yes", "subtitle": null},
        {"id": "no", "title": "No", "subtitle": null},
    ]})
}

/// Handle duplicate refunds in Payments: its implement and review Runs both ask `approve`.
fn refunds() -> (Value, Value) {
    let implement = question(
        "r-implement",
        "implement",
        "r-implement-build-r1",
        "Ship the API change?",
    );
    let review = question(
        "r-review",
        "review",
        "r-review-reviewer-r2",
        "Ship the ledger change?",
    );
    let task = task(
        "t1",
        "Handle duplicate refunds",
        "blocked",
        json!({"decision": implement, "run": "r-review", "runs": ["r-implement", "r-review"],
        "questions": [implement, review],
        "projectId": {"installation": "inst-pc", "id": "project-payments"},
        "agents": [
            {"name": "r-implement-build-r1", "role": "build", "status": "waiting",
                "now": null, "run": "r-implement"},
            {"name": "r-review-reviewer-r2", "role": "reviewer", "status": "working",
                "now": null, "run": "r-review"},
        ]}),
    );
    (task, review)
}

fn context(posts: Value) -> Value {
    let spec = json!({"revision": 2.0, "at": "2026-11-11T11:00:00Z", "actor": "mk",
        "rationale": null, "objective": "A refund is paid once however often it is asked for.",
        "done": "A replayed refund request is refused.", "text": "", "tickets": [],
        "source": null});
    json!({"task": "t1", "label": "Handle duplicate refunds", "instruction": "Stop paying twice",
        "current": spec, "spec": spec, "revisions": [spec], "comparison": null,
        "activity": {"posts": posts, "older": 0.0}, "decisions": [], "unresolved": []})
}

fn runtime_of(harness: &Harness<App>, items: Vec<Value>) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    for item in items {
        app.apply(serde_json::from_value(item).unwrap());
    }
    let mut runtime = Runtime::new(
        app,
        view,
        // Tall enough that every section of the Overview is on screen to press.
        (1280.0, 4000.0),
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

/// The node keyed by the last of `path`'s keys, inside the nodes keyed by the ones before it.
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

/// Every name said inside `path`, joined.
fn said_in(runtime: &Runtime<App>, path: &str) -> String {
    let found = node(runtime, path).unwrap_or_else(|| panic!("no {path}"));
    within(&found)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Presses the element whose path holds each of `path`'s keys, ending in its last.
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

fn answers(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|asked| asked["action"].clone())
        .filter(|action| action["_tag"] == "Answer")
        .collect()
}

#[test]
fn a_tasks_name_opens_its_overview_with_each_runs_question_and_where_it_comes_from() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(
        name(&runtime, "decision-r-implement-approve/decision-source"),
        "implement · r-implement on mk-pc · asked by r-implement-build-r1"
    );
    assert_eq!(
        name(&runtime, "decision-r-review-approve/decision-source"),
        "review · r-review on mk-pc · asked by r-review-reviewer-r2"
    );
    press(&mut runtime, "decision-r-review-approve/option-1");
    press(&mut runtime, "decision-r-review-approve/submit-answer");
    harness.fake.answer("act", Ok(json!("Answered")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "decision-r-implement-approve/option-0");
    press(&mut runtime, "decision-r-implement-approve/submit-answer");
    assert_eq!(
        answers(&harness),
        vec![
            json!({"_tag": "Answer", "runId": "r-review", "decision": "approve", "value": "no"}),
            json!({"_tag": "Answer", "runId": "r-implement", "decision": "approve", "value": "yes"}),
        ],
        "each answer goes to the Run that asked, second first"
    );
}

#[test]
fn an_answer_given_elsewhere_first_stays_on_the_overview_and_the_other_run_stays_answerable() {
    let harness = Harness::new();
    let (task, review) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task.clone()])]);
    press(&mut runtime, "card-t1-name");
    press(&mut runtime, "decision-r-implement-approve/option-0");
    press(&mut runtime, "decision-r-implement-approve/submit-answer");
    let settled = r#""approve" was already answered "no" by cli"#;
    harness.fake.refuse("act", settled);
    settle(&harness, &mut runtime);
    let mut answered = task;
    answered["decision"] = review.clone();
    answered["questions"] = json!([review]);
    runtime.state.apply(
        serde_json::from_value(json!({"machine": pc(), "message": {
            "_tag": "Upsert", "seq": 2, "task": answered}}))
        .unwrap(),
    );
    runtime.invalidate();
    runtime.frame(1.0);
    assert_eq!(
        name(&runtime, "decision-r-implement-approve/answer-state"),
        settled,
        "the stale answer stays on its question, saying what was settled"
    );
    press(&mut runtime, "decision-r-review-approve/option-0");
    press(&mut runtime, "decision-r-review-approve/submit-answer");
    assert_eq!(
        answers(&harness).last().unwrap(),
        &json!({"_tag": "Answer", "runId": "r-review", "decision": "approve", "value": "yes"})
    );
}

#[test]
fn the_overview_reads_the_goal_and_done_when_from_the_tasks_current_spec_and_lists_its_runs() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    assert_eq!(
        harness.fake.asked_of("taskContext"),
        vec![json!({"installation": "inst-pc", "task": "t1"})]
    );
    assert!(node(&runtime, "overview-reading").is_some());
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    settle(&harness, &mut runtime);
    assert!(
        said_in(&runtime, "overview-objective")
            .contains("A refund is paid once however often it is asked for.")
    );
    assert!(said_in(&runtime, "overview-done").contains("A replayed refund request is refused."));
    assert!(node(&runtime, "overview-runs/overview-run-r-review").is_some());
    support::says_from_its_left(&runtime, "overview-runs/overview-run-r-review");
    assert!(node(&runtime, "overview-runs/overview-run-r-implement").is_none());
    assert_eq!(
        name(&runtime, "overview-runs/overview-runs-earlier"),
        "1 earlier Run"
    );
}

#[test]
fn a_tasks_linear_issue_and_each_update_put_on_it_show_on_its_overview() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    let issue = "https://linear.app/cego/issue/PAY-1/refunds";
    task["linear"] = json!({"identifier": "PAY-1", "url": issue});
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    assert!(
        node(&runtime, "overview-linear/overview-linear-open").is_some(),
        "the board's link shows before the Task's context is read"
    );
    let mut read = context(json!([]));
    read["linear"] = json!({"identifier": "PAY-1", "url": issue, "unreadable": 1.0, "progress": [
        {"event": "p-1", "kind": "decision", "state": "linked", "text": "Refunds are keyed by request id.",
            "at": "2026-11-11T11:00:00Z", "url": "https://linear.app/cego/issue/PAY-1#comment-c1", "fix": null},
        {"event": "p-2", "kind": "blocker", "state": "failed", "text": "The ledger API is down.",
            "at": "2026-11-11T11:05:00Z", "url": null, "fix": "try again after 30 seconds"},
    ]});
    harness.fake.answer("taskContext", Ok(read));
    settle(&harness, &mut runtime);
    let said = said_in(&runtime, "overview-linear");
    assert!(
        said.contains("decision · posted · Refunds are keyed by request id."),
        "{said}"
    );
    assert!(
        said.contains("blocker · failed · The ledger API is down."),
        "{said}"
    );
    assert!(said.contains("try again after 30 seconds"), "{said}");
    assert!(
        said.contains("1 more could not be read from the journal."),
        "{said}"
    );
    assert!(node(&runtime, "overview-linear-p-2/comment").is_none());
    press(&mut runtime, "overview-linear-open");
    press(&mut runtime, "overview-linear-p-1/comment");
    let opened: Vec<Value> = harness
        .fake
        .asked_of("openLink")
        .into_iter()
        .map(|asked| asked["url"].clone())
        .collect();
    assert_eq!(
        opened,
        [
            json!(issue),
            json!("https://linear.app/cego/issue/PAY-1#comment-c1")
        ]
    );
}

#[test]
fn a_run_opened_from_activity_keeps_project_and_task_in_the_breadcrumb_and_back_returns_to_the_overview()
 {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    let post = json!({"seq": 1.0, "id": "p1", "kind": "comment", "at": "2026-11-11T11:30:00Z",
        "actor": {"by": "r-implement-build-r1", "kind": "agent"}, "text": "The API change is ready",
        "about": [], "source": {"kind": "run", "run": "r-implement", "agent": null,
        "revision": null}});
    harness
        .fake
        .answer("taskContext", Ok(context(json!([post]))));
    settle(&harness, &mut runtime);
    let crumbs = "Board › Payments › Handle duplicate refunds";
    assert_eq!(name(&runtime, "breadcrumb"), crumbs);
    press(&mut runtime, "fold-activity");
    press(&mut runtime, "activity-p1/activity-run");
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(shown.run, "r-implement", "the Run the entry came from");
    assert_eq!(name(&runtime, "breadcrumb"), crumbs);
    press(&mut runtime, "tab-overview");
    press(&mut runtime, "overview-runs-earlier");
    press(&mut runtime, "overview-run-r-review");
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r-review");
    assert_eq!(name(&runtime, "breadcrumb"), crumbs);
    press(&mut runtime, "back");
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().run,
        "r-implement"
    );
    press(&mut runtime, "back");
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(name(&runtime, "breadcrumb"), crumbs);
    press(&mut runtime, "back");
    assert!(runtime.state.record.open.is_none(), "then the board");
}

#[test]
fn an_agent_on_the_overview_opens_its_own_pane_whichever_run_it_works_for() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    let asked: Arc<Mutex<Vec<TerminalPayload>>> = Arc::default();
    let said = asked.clone();
    runtime.state.go_to = Some(Box::new(move |payload: TerminalPayload, machine, _| {
        said.lock().unwrap().push(payload);
        Tab::new(None, machine, 100, 30)
    }));
    press(&mut runtime, "card-t1-name");
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-agent-r-implement-build-r1");
    assert_eq!(runtime.state.record_tab(), "terminal");
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].run_id.as_deref(), Some("r-implement"));
    assert_eq!(asked[0].agent.as_deref(), Some("r-implement-build-r1"));
}

#[test]
fn a_queued_task_opens_the_same_overview_with_its_goal_and_starts_its_first_run_there() {
    let harness = Harness::new();
    harness.fake.will_answer(
        "workflows",
        Ok(json!([{"id": "plan", "title": "Plan", "description": "", "inputs": []}])),
    );
    let said = "Make the refunds page say a duplicate arrives twice";
    let queued = task(
        "t-queued",
        said,
        "quiet",
        json!({"queued": true, "run": "", "runs": [], "sentence": said}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![queued])]);
    press(&mut runtime, "card-t-queued-name");
    assert_eq!(runtime.state.record_tab(), "overview");
    assert!(
        harness.fake.asked_of("runDetail").is_empty(),
        "a Task with no Run has no Run record to read"
    );
    assert!(said_in(&runtime, "overview-objective").contains(said));
    press(&mut runtime, "overview-start-run");
    settle(&harness, &mut runtime);
    press(&mut runtime, "queued-workflow-plan");
    press(&mut runtime, "queued-start");
    let started = harness.fake.asked_of("act");
    assert_eq!(started.len(), 1);
    assert_eq!(started[0]["action"]["task"], "t-queued");
}

fn artefact(run: &str, id: &str, title: &str, role: &str, revision: i64) -> Value {
    json!({"id": id, "run": run, "kind": "file", "role": role, "title": title,
        "ref": format!("{role}:{title}"), "source": format!("{role}/{title}"),
        "mediaType": "text/markdown", "size": 12, "revision": revision,
        "digest": format!("digest-{run}-{id}"), "registeredAt": "2026-11-11T11:00:00Z",
        "observedAt": "2026-11-11T11:00:00Z", "detectedAt": "2026-11-11T11:00:00Z",
        "seen": null, "sourceAvailability": "available", "retainedAvailability": "available",
        "reason": null})
}

fn detail(run: &str) -> Value {
    json!({"detail": {
        "id": run, "dir": format!("/runs/{run}"), "title": "Review it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0,
            "unstable": 0, "byCollie": 0}, "slices": {"done": 0, "total": 0}, "rework": 0,
            "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": []
    }, "asOf": null, "bytes": 100})
}

fn task_run(run: &str, workflow: &str, state: &str, evidence: Value) -> Value {
    json!({"installation": "inst-pc", "run": run, "workflow": workflow, "state": state,
        "created": "2026-11-11T10:00:00Z", "finished": null, "evidence": evidence,
        "unavailable": null})
}

/// The refunds Task's Runs as its host reads them: each holds an `audit.md`, and the
/// implement Run holds the replay plan.
fn refunds_runs() -> Value {
    json!({"task": "t1", "older": 0.0, "unreadable": null, "runs": [
        task_run("r-review", "review", "waiting",
            json!([artefact("r-review", "a-review", "audit.md", "evidence", 2)])),
        task_run("r-implement", "implement", "running", json!([
            artefact("r-implement", "a-implement", "audit.md", "evidence", 1),
            artefact("r-implement", "p-implement", "SPEC.md", "plan", 1),
        ])),
    ]})
}

/// The key of the element that has focus, if any.
fn focused(runtime: &Runtime<App>) -> Option<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| {
            n["states"]
                .as_array()
                .is_some_and(|states| states.iter().any(|s| s == "focused"))
        })
        .and_then(|n| n["key"].as_str().map(String::from))
}

fn overview_read(harness: &Harness<App>, runtime: &mut Runtime<App>, runs: Value) {
    press(runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(runs));
    settle(harness, runtime);
}

#[test]
fn the_open_overview_shows_evidence_discovered_after_the_runs_were_read() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    let mut runs = refunds_runs();
    runs["runs"][0]["evidence"] = json!([]);
    overview_read(&harness, &mut runtime, runs);
    assert!(node(&runtime, "overview-run-r-review").is_some());
    assert!(node(&runtime, "evidence-r-review-a-review").is_none());
    assert_eq!(
        harness.fake.asked_of("taskRunEvidence"),
        vec![json!({"installation": "inst-pc", "runs": ["r-review", "r-implement"]})]
    );

    harness.fake.push(
        "taskRunEvidence",
        Ok(json!([{"run": "r-review", "evidence": [
            artefact("r-review", "a-review", "audit.md", "evidence", 2)
        ]}])),
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "evidence-r-review-a-review").is_some());
    assert!(node(&runtime, "evidence-r-implement-a-implement").is_some());
    assert_eq!(harness.fake.asked_of("taskRuns").len(), 1);
}

#[test]
fn evidence_of_one_name_from_two_runs_opens_each_in_its_own_run_and_back_returns_to_it() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    overview_read(&harness, &mut runtime, refunds_runs());
    assert_eq!(
        harness.fake.asked_of("taskRuns"),
        vec![json!({"installation": "inst-pc", "task": "t1"})]
    );
    assert_eq!(
        name(&runtime, "overview-run-r-review"),
        "r-review · review · waiting · on mk-pc · asks you",
        "each Run says its Workflow, state and Machine"
    );
    assert_eq!(
        name(&runtime, "evidence-r-review-a-review"),
        "audit.md · evidence revision 2 · review r-review on mk-pc"
    );
    assert_eq!(
        name(&runtime, "evidence-r-implement-a-implement"),
        "audit.md · evidence revision 1 · implement r-implement on mk-pc"
    );

    press(&mut runtime, "evidence-r-review-a-review");
    harness.fake.push("runDetail", Ok(detail("r-review")));
    settle(&harness, &mut runtime);
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (
            shown.installation.as_str(),
            shown.run.as_str(),
            shown.machine.as_str()
        ),
        ("inst-pc", "r-review", "mk-pc")
    );
    assert_eq!(runtime.state.record_tab(), "evidence");
    assert!(runtime.state.fold_open("artefacts"));
    assert_eq!(
        name(&runtime, "breadcrumb"),
        "Board › Payments › Handle duplicate refunds"
    );
    harness.fake.answer(
        "artefacts",
        Ok(json!({"items": [artefact("r-review", "a-review", "audit.md", "evidence", 2)]})),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("artefactRead"),
        vec![
            json!({"installation": "inst-pc", "runId": "r-review", "id": "a-review",
            "revision": 2, "offset": 0})
        ],
        "the review Run's own audit, at the revision the Task listed"
    );

    runtime.update(|app, _| app.open_in_task("r-implement".into(), "artefacts"));
    harness.fake.push("runDetail", Ok(detail("r-implement")));
    settle(&harness, &mut runtime);
    harness.fake.answer("artefacts", Ok(json!({"items": []})));
    settle(&harness, &mut runtime);
    press(&mut runtime, "back");
    harness.fake.push("runDetail", Ok(detail("r-review")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record_tab(), "evidence");
    assert_eq!(
        runtime
            .state
            .record
            .open
            .as_ref()
            .unwrap()
            .artefacts
            .selected,
        Some(("a-review".to_string(), 2)),
        "Back returns to the audit that was chosen"
    );
    harness.fake.answer(
        "artefacts",
        Ok(json!({"items": [artefact("r-review", "a-review", "audit.md", "evidence", 2)]})),
    );
    settle(&harness, &mut runtime);

    press(&mut runtime, "back");
    for _ in 0..4 {
        runtime.frame(0.1);
    }
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(
        focused(&runtime).as_deref(),
        Some("evidence-r-review-a-review"),
        "focus returns to the item that was opened"
    );
    assert_eq!(
        harness.fake.asked_of("taskRuns").len(),
        1,
        "kept, not read again"
    );
    assert_eq!(
        harness.fake.asked_of("taskContext").len(),
        1,
        "kept, not read again"
    );

    press(&mut runtime, "evidence-r-implement-p-implement");
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().run,
        "r-implement"
    );
    harness.fake.push("runDetail", Ok(detail("r-implement")));
    settle(&harness, &mut runtime);
    harness.fake.answer(
        "artefacts",
        Ok(json!({"items": [
            artefact("r-implement", "a-implement", "audit.md", "evidence", 1),
            artefact("r-implement", "p-implement", "SPEC.md", "plan", 1),
        ]})),
    );
    settle(&harness, &mut runtime);
    let read = harness.fake.asked_of("artefactRead");
    assert_eq!(
        read.last().unwrap(),
        &json!({"installation": "inst-pc", "runId": "r-implement", "id": "p-implement",
            "revision": 1, "offset": 0}),
        "the plan opens in the Run that wrote it, at its revision"
    );
}

#[test]
fn a_run_whose_evidence_could_not_be_read_is_retried_alone() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    let mut runs = refunds_runs();
    runs["runs"][1]["evidence"] = json!([]);
    runs["runs"][1]["unavailable"] = json!("its evidence could not be read");
    overview_read(&harness, &mut runtime, runs);
    assert!(node(&runtime, "evidence-r-review-a-review").is_some());
    press(&mut runtime, "evidence-retry-r-implement");
    assert_eq!(
        harness.fake.asked_of("artefacts"),
        vec![json!({"installation": "inst-pc", "runId": "r-implement", "refresh": true})]
    );
    assert_eq!(harness.fake.asked_of("taskRuns").len(), 1);
    assert_eq!(harness.fake.asked_of("taskContext").len(), 1);
    harness.fake.answer(
        "artefacts",
        Ok(json!({"items": [artefact("r-implement", "a-implement", "audit.md", "evidence", 1)]})),
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "evidence-r-implement-a-implement").is_some());
    assert!(node(&runtime, "evidence-r-review-a-review").is_some());
}

#[test]
fn runs_that_could_not_be_read_are_retried_without_reading_the_goal_again() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.refuse("taskRuns", "mk-pc did not answer");
    settle(&harness, &mut runtime);
    assert!(said_in(&runtime, "overview-objective").contains("A refund is paid once"));
    press(&mut runtime, "overview-runs-retry");
    assert_eq!(harness.fake.asked_of("taskRuns").len(), 2);
    assert_eq!(harness.fake.asked_of("taskContext").len(), 1);
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "evidence-r-review-a-review").is_some());
}

#[test]
fn older_runs_page_in_after_those_shown() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    let mut first = refunds_runs();
    first["runs"] = json!([first["runs"][0].clone()]);
    first["older"] = json!(1.0);
    overview_read(&harness, &mut runtime, first);
    press(&mut runtime, "overview-runs-earlier");
    press(&mut runtime, "overview-runs-older");
    assert_eq!(
        harness.fake.asked_of("taskRuns").last().unwrap(),
        &json!({"installation": "inst-pc", "task": "t1", "before": "r-review"})
    );
    let mut rest = refunds_runs();
    rest["runs"] = json!([rest["runs"][1].clone()]);
    harness.fake.answer("taskRuns", Ok(rest));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "evidence-r-implement-p-implement").is_some());
    assert!(node(&runtime, "overview-runs-older").is_none());
}

/// Trace payment timeouts: a custom Workflow's Run on a branch, and a review of its plan, with
/// no merge request; its one agent has ended.
fn traced() -> Value {
    task(
        "t2",
        "Trace payment timeouts",
        "done",
        json!({"run": "r-trace", "runs": ["r-plan-review", "r-trace"],
        "projectId": {"installation": "inst-pc", "id": "project-payments"},
        "agents": [{"name": "r-trace-tracer-r1", "role": "tracer", "status": "ended",
            "now": null, "run": "r-trace"}]}),
    )
}

fn traced_runs() -> Value {
    json!({"task": "t2", "older": 0.0, "unreadable": null, "runs": [
        task_run("r-plan-review", "review", "succeeded", json!([])),
        task_run("r-trace", "drafts", "succeeded",
            json!([artefact("r-trace", "e-trace", "trace.md", "evidence", 1)])),
    ]})
}

/// A settled Run's record as its host keeps it once its checkout is gone: `more` on a bare one.
fn settled(run: &str, more: Value) -> Value {
    let mut read = detail(run);
    read["detail"]["status"] = json!("succeeded");
    read["detail"]["evidence"] = json!([{"name": "trace.md", "bytes": 16}]);
    read["detail"]["tail"] = json!({"_tag": "Text", "text": "traced the gateway\n",
        "truncated": false});
    for (key, value) in more.as_object().into_iter().flatten() {
        read["detail"][key] = value.clone();
    }
    read
}

fn tab_keys(runtime: &Runtime<App>) -> Vec<String> {
    let mut keys = Vec::new();
    for node in within(&runtime.accessibility_json()) {
        if let Some(key) = node["key"].as_str().filter(|k| k.starts_with("tab-")) {
            keys.push(key.to_string());
        }
    }
    keys
}

#[test]
fn a_task_whose_agents_ended_and_whose_card_left_the_board_still_opens_each_runs_records() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![traced()])]);
    press(&mut runtime, "card-t2-name");
    let mut read = context(json!([]));
    read["task"] = json!("t2");
    read["label"] = json!("Trace payment timeouts");
    harness.fake.answer("taskContext", Ok(read));
    harness.fake.answer("taskRuns", Ok(traced_runs()));
    let flows: Value = serde_json::from_str(include_str!("../../../fixtures/flows.json")).unwrap();
    harness.fake.push(
        "runDetail",
        Ok(settled(
            "r-trace",
            json!({"flow": flows["before"],
            "diff": {"base": "abc", "live": false, "files": [
                {"path": "timeouts.md", "status": "added", "added": 1, "removed": 0}]},
            "plan": {"spec": {"_tag": "Text", "text": "# Trace payment timeouts\n",
                "truncated": false}, "tickets": []}}),
        )),
    );
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "overview-agents").is_none(),
        "no agent is left to reach"
    );

    // Its work landed and its checkout was cleaned up, so the board archives the Task.
    runtime.state.apply(
        serde_json::from_value(json!({"machine": pc(), "message": {
            "_tag": "Remove", "seq": 2, "id": "t2"}}))
        .unwrap(),
    );
    runtime.invalidate();
    runtime.frame(1.0);
    assert_eq!(
        name(&runtime, "overview-run-r-trace"),
        "r-trace · drafts · succeeded · on mk-pc",
        "the Task's own Runs index still lists its Runs"
    );
    assert_eq!(
        name(&runtime, "breadcrumb"),
        "Board › Trace payment timeouts"
    );

    press(&mut runtime, "overview-run-r-trace");
    assert_eq!(runtime.state.record_tab(), "overview");
    assert!(runtime.state.fold_open("summary"));
    let tabs = tab_keys(&runtime);
    for tab in ["tab-flow", "tab-plan", "tab-review", "tab-evidence"] {
        assert!(tabs.iter().any(|t| t == tab), "no {tab} in {tabs:?}");
    }
    assert!(
        node(&runtime, "fold-mr").is_none(),
        "no merge request is made up"
    );
    press(&mut runtime, "tab-review");
    assert_eq!(
        harness.fake.asked_of("runFile").last().unwrap(),
        &json!({"installation": "inst-pc", "runId": "r-trace", "ref": "diff:timeouts.md",
            "offset": 0}),
        "the branch patch is read from its own Run"
    );

    press(&mut runtime, "tab-overview");
    press(&mut runtime, "overview-runs-earlier");
    press(&mut runtime, "overview-run-r-plan-review");
    harness.fake.push(
        "runDetail",
        Ok(settled(
            "r-plan-review",
            json!({"review": {"_tag": "Text", "text": "The plan names every timeout.",
                "truncated": false}}),
        )),
    );
    settle(&harness, &mut runtime);
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (shown.run.as_str(), shown.task.as_deref()),
        ("r-plan-review", Some("t2"))
    );
    press(&mut runtime, "tab-review");
    assert_eq!(runtime.state.record_tab(), "review");
    press(&mut runtime, "back");
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r-trace");
}

fn post(seq: f64, kind: &str, text: &str) -> Value {
    json!({"seq": seq, "id": format!("p{seq}"), "kind": kind, "at": "2026-11-11T11:30:00Z",
        "actor": {"by": "mk", "kind": "human"}, "text": text, "about": [], "source": null})
}

/// The board pushes the Task again, its context now at `mark`.
fn moved(runtime: &mut Runtime<App>, task: &Value, mark: f64, seq: u64) {
    let mut task = task.clone();
    task["contextSeq"] = json!(mark);
    runtime.state.apply(
        serde_json::from_value(json!({"machine": pc(), "message": {
            "_tag": "Upsert", "seq": seq, "task": task}}))
        .unwrap(),
    );
    runtime.invalidate();
    runtime.frame(1.0);
}

/// The Activity's entries, by key, in the order shown.
fn activity_keys(runtime: &Runtime<App>) -> Vec<String> {
    let found = node(runtime, "overview-activity").expect("no Activity");
    within(&found)
        .into_iter()
        .filter_map(|n| n["key"].as_str())
        .filter(|key| key.starts_with("activity-p"))
        .map(str::to_string)
        .collect()
}

#[test]
fn an_amendment_and_a_post_made_elsewhere_show_on_the_open_overview_in_order() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["contextSeq"] = json!(1.0);
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task.clone()])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer(
        "taskContext",
        Ok(context(json!([post(1.0, "run_started", "Started")]))),
    );
    settle(&harness, &mut runtime);
    moved(&mut runtime, &task, 1.0, 2);
    assert_eq!(
        harness.fake.asked_of("taskContext").len(),
        1,
        "a push that leaves the context where it was reads nothing"
    );

    moved(&mut runtime, &task, 4.0, 3);
    assert_eq!(harness.fake.asked_of("taskContext").len(), 2);
    assert!(
        said_in(&runtime, "overview-objective").contains("paid once"),
        "what was read stays while it is read again"
    );
    moved(&mut runtime, &task, 5.0, 4);
    assert_eq!(
        harness.fake.asked_of("taskContext").len(),
        2,
        "one read at a time"
    );
    let mut amended = context(json!([
        post(1.0, "run_started", "Started"),
        post(2.0, "amended", "Plan revision 3: replays too"),
        post(3.0, "comment", "Refund the duplicate."),
    ]));
    amended["current"]["objective"] = json!("A replayed refund is refused.");
    harness.fake.answer("taskContext", Ok(amended.clone()));
    settle(&harness, &mut runtime);
    assert!(said_in(&runtime, "overview-objective").contains("A replayed refund is refused."));
    press(&mut runtime, "fold-activity");
    assert_eq!(
        activity_keys(&runtime),
        ["activity-p1", "activity-p2", "activity-p3"]
    );
    assert_eq!(
        harness.fake.asked_of("taskContext").len(),
        3,
        "the mark that moved while reading is read once more"
    );
}

#[test]
fn earlier_activity_pages_in_before_the_first_entry_shown_and_stays_through_a_live_read() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["contextSeq"] = json!(5.0);
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task.clone()])]);
    press(&mut runtime, "card-t1-name");
    let mut newest = context(json!([
        post(4.0, "comment", "four"),
        post(5.0, "comment", "five")
    ]));
    newest["activity"]["older"] = json!(3.0);
    harness.fake.answer("taskContext", Ok(newest));
    settle(&harness, &mut runtime);
    press(&mut runtime, "fold-activity");
    assert_eq!(name(&runtime, "activity-earlier"), "Show 3 earlier");
    press(&mut runtime, "activity-earlier");
    assert_eq!(
        harness.fake.asked_of("taskContext")[1],
        json!({"installation": "inst-pc", "task": "t1", "before": 4})
    );
    harness.fake.answer(
        "taskContext",
        Ok(context(json!([
            post(1.0, "comment", "one"),
            post(2.0, "comment", "two"),
            post(3.0, "comment", "three"),
        ]))),
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "activity-earlier").is_none());
    moved(&mut runtime, &task, 6.0, 2);
    harness.fake.answer(
        "taskContext",
        Ok(context(json!([
            post(5.0, "comment", "five"),
            post(6.0, "comment", "six"),
        ]))),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        activity_keys(&runtime),
        [
            "activity-p1",
            "activity-p2",
            "activity-p3",
            "activity-p4",
            "activity-p5",
            "activity-p6"
        ]
    );
}

fn key(runtime: &mut Runtime<App>, key: Key, mods: Mods) {
    runtime.key(KeyEvent { key, mods });
    runtime.frame(1.0);
}

#[test]
fn the_composer_posts_to_the_task_on_ctrl_enter_and_keeps_the_words_until_its_host_takes_them() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    settle(&harness, &mut runtime);
    press(&mut runtime, "fold-activity");
    assert_eq!(
        name(&runtime, "overview-post-to"),
        "Posts to Handle duplicate refunds"
    );
    press(&mut runtime, "overview-post");
    key(
        &mut runtime,
        Key::Text("Refund the duplicate.".into()),
        Mods::default(),
    );
    key(&mut runtime, Key::Enter, Mods::default());
    key(
        &mut runtime,
        Key::Text("Not the original.".into()),
        Mods::default(),
    );
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "Enter is a new line"
    );
    let ctrl = Mods {
        ctrl: true,
        cmd: true,
        ..Mods::default()
    };
    key(&mut runtime, Key::Enter, ctrl);
    let words = "Refund the duplicate.\nNot the original.";
    assert_eq!(
        harness.fake.asked_of("act")[0]["action"],
        json!({"_tag": "TaskPost", "task": "t1", "text": words})
    );
    harness.fake.answer(
        "act",
        Err(collie_desktop_board::calls::CallError(
            "the host is away".into(),
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().live.post.text,
        words,
        "a post that did not land keeps its words"
    );
    press(&mut runtime, "overview-post-send");
    harness.fake.answer("act", Ok(json!("Posted")));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("act").len(), 2);
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().live.post.text,
        ""
    );
}

#[test]
fn a_tasks_overview_opens_its_own_chat_beside_it_and_the_board_brings_its_own_back() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    runtime.state.open_chat();
    press(&mut runtime, "card-t1-name");
    let before = harness.fake.asked_of("transcript").len();
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    let refunds = json!({"installation": "inst-pc", "id": "t1", "kind": "task"});
    assert_eq!(
        runtime.state.chat.scope.as_ref().map(|s| json!(s)),
        Some(refunds.clone())
    );
    assert!(
        runtime.state.nav.chat.is_open(),
        "the chat is shown beside the Task"
    );
    assert_eq!(
        collie_desktop_chat::pane::title(&runtime.state.chat),
        "Handle duplicate refunds chat"
    );
    let read = harness.fake.asked_of("transcript");
    assert_eq!(read[before..], [json!({ "scope": refunds })], "{read:?}");
    press(&mut runtime, "overview-chat");
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    let fresh = json!({ "scope": refunds, "conversation": null });
    assert_eq!(
        harness.fake.asked_of("reopen"),
        [fresh.clone(), fresh],
        "each open is a fresh agent"
    );
    runtime.update(|board, _| board.back());
    assert_eq!(
        runtime.state.chat.scope, None,
        "the Flock's chat is the board's again"
    );
}

#[test]
fn a_task_whose_card_left_the_board_still_opens_its_chat_under_the_name_its_host_keeps() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![traced()])]);
    runtime.state.open_chat();
    press(&mut runtime, "card-t2-name");
    let mut read = context(json!([]));
    read["task"] = json!("t2");
    read["label"] = json!("Payment timeouts, traced");
    harness.fake.answer("taskContext", Ok(read));
    harness.fake.answer("taskRuns", Ok(traced_runs()));
    settle(&harness, &mut runtime);
    runtime.state.apply(
        serde_json::from_value(json!({"machine": pc(), "message": {
            "_tag": "Remove", "seq": 2, "id": "t2"}}))
        .unwrap(),
    );
    runtime.invalidate();
    runtime.frame(1.0);
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.chat.scope.as_ref().map(|s| json!(s)),
        Some(json!({"installation": "inst-pc", "id": "t2", "kind": "task"}))
    );
    assert_eq!(
        collie_desktop_chat::pane::title(&runtime.state.chat),
        "Payment timeouts, traced chat"
    );
}

fn change_run(run: &str, workflow: &str, relation: &str, said: &str) -> Value {
    json!({"installation": "inst-pc", "run": run, "workflow": workflow, "relation": relation,
        "said": said})
}

fn report(
    run: &str,
    source: &str,
    revision: Value,
    change: Value,
    verdict: Value,
    counts: (f64, f64),
) -> Value {
    json!({"installation": "inst-pc", "run": run, "workflow": "review", "source": source,
        "agent": null, "synthesis": false, "revision": revision, "change": change,
        "verdict": verdict, "findings": counts.0, "open": counts.1, "unavailable": null,
        "reviewed": null, "located": []})
}

const LEDGER_MR: &str = "mr:gitlab.example.com/payments/ledger!42";
const RECORDED: &str = "b2b2b2b2c3";

/// The ledger review's finding on a line the change deletes, at the head it reviewed.
fn ledger_finding() -> Value {
    json!({"severity": "major", "title": "Deleted retention check", "file": "ledger.ts",
        "line": 12.0, "detail": null, "end": 12.0, "side": "old", "quote": "keep(30)",
        "head": RECORDED})
}

/// Payments' two !42s in two repositories, three review reports and a legacy bare number.
fn refunds_changes() -> Value {
    let api = "gitlab.example.com/payments/api!42";
    let ledger = "gitlab.example.com/payments/ledger!42";
    let mut retention = report(
        "r-retention",
        "review-claude",
        json!(RECORDED),
        json!(ledger),
        json!("findings"),
        (2.0, 2.0),
    );
    retention["reviewed"] = json!(LEDGER_MR);
    retention["located"] = json!([ledger_finding()]);
    json!({"task": "t1", "unreadable": null,
    "changes": [
        {"id": api, "label": "payments/api!42",
            "url": "https://gitlab.example.com/payments/api/-/merge_requests/42",
            "runs": [
                change_run("r-review", "review", "targeted", &format!("mr:{api}")),
                change_run("r-implement", "implement", "opened",
                    "https://gitlab.example.com/payments/api/-/merge_requests/42"),
            ]},
        {"id": ledger, "label": "payments/ledger!42",
            "url": "https://gitlab.example.com/payments/ledger/-/merge_requests/42",
            "runs": [change_run("r-retention", "review", "targeted", &format!("mr:{ledger}"))]},
    ],
    "unresolved": [change_run("r-legacy", "review", "targeted", "mr:42")],
    "reviews": [
        report("r-plan-review", "review", json!(null), json!(null), json!(null), (1.0, 0.0)),
        retention,
        report("r-review", "review-claude", json!("a1a1a1a1d4"), json!(api),
            json!("findings"), (1.0, 1.0)),
    ]})
}

#[test]
fn payments_shows_two_same_numbered_changes_apart_with_their_runs_and_each_review_opens_its_own_run()
 {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    assert!(node(&runtime, "overview-changes-reading").is_some());
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.answer("taskChanges", Ok(refunds_changes()));
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("taskChanges"),
        vec![json!({"installation": "inst-pc", "task": "t1"})]
    );
    let api = "change-gitlab.example.com~payments~api!42";
    let ledger = "change-gitlab.example.com~payments~ledger!42";
    assert_eq!(name(&runtime, api), "payments/api!42");
    assert_eq!(
        name(&runtime, &format!("{api}/{api}-run-r-implement")),
        "implement r-implement · opened · on mk-pc"
    );
    assert_eq!(
        name(&runtime, &format!("{api}/{api}-run-r-review")),
        "review r-review · targeted · on mk-pc",
        "Implement and Review both lead to the one MR entry"
    );
    let apart = said_in(&runtime, ledger);
    assert!(apart.contains("payments/ledger!42") && apart.contains("r-retention"));
    assert!(!apart.contains("r-implement") && !apart.contains("r-review"));
    assert_eq!(
        name(&runtime, "change-unresolved-r-legacy"),
        "mr:42 · review r-legacy · its repository is not recorded",
        "a bare number nothing resolves stays on its Run"
    );
    assert_eq!(
        name(&runtime, "review-r-retention-review-claude"),
        "findings · 2 findings, 2 open · review r-retention review-claude on mk-pc · at b2b2b2b2 · payments/ledger!42"
    );
    assert_eq!(
        name(&runtime, "review-r-plan-review-review"),
        "1 findings, 0 open · review r-plan-review review on mk-pc · revision not recorded · no merge request"
    );

    press(&mut runtime, "review-r-plan-review-review");
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (shown.run.as_str(), shown.chosen.as_deref()),
        ("r-plan-review", Some("review")),
        "a review without an MR opens its own Run"
    );
    harness.fake.push("runDetail", Ok(detail("r-plan-review")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "back");
    for _ in 0..4 {
        runtime.frame(0.1);
    }
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(
        focused(&runtime).as_deref(),
        Some("review-r-plan-review-review")
    );
    assert_eq!(
        harness.fake.asked_of("taskChanges").len(),
        1,
        "kept, not read again"
    );

    press(&mut runtime, &format!("{api}/{api}-run-r-implement"));
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (shown.run.as_str(), shown.chosen.as_deref()),
        ("r-implement", Some("overview"))
    );
    assert!(runtime.state.fold_open("mr"), "with its merge request open");
}

#[test]
fn a_reviews_finding_opens_the_reader_at_its_recorded_head_on_the_old_side_and_back_returns_to_it()
{
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.answer("taskChanges", Ok(refunds_changes()));
    settle(&harness, &mut runtime);
    let go = "review-r-retention-review-claude-finding-0";
    assert_eq!(
        name(&runtime, go),
        "ledger.ts:12 at b2b2b2b · Deleted retention check"
    );
    assert!(
        node(&runtime, "review-r-review-review-claude-finding-0").is_none(),
        "a report with no finding placed lists none"
    );

    press(&mut runtime, go);
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (shown.run.as_str(), shown.chosen.as_deref()),
        ("r-retention", Some("diff"))
    );
    assert_eq!(
        harness.fake.asked_of("changeDiff"),
        vec![
            json!({"installation": "inst-pc", "runId": "r-retention", "mr": LEDGER_MR,
            "head": RECORDED})
        ]
    );
    harness.fake.push("runDetail", Ok(detail("r-retention")));
    let deleted = "diff --git a/ledger.ts b/ledger.ts\n--- a/ledger.ts\n+++ b/ledger.ts\n@@ -11,3 +11,2 @@\n a\n-keep(30)\n b\n";
    harness.fake.answer(
        "changeDiff",
        Ok(
            json!({"_tag": "ChangeDiff", "base": "b0", "start": "s0", "head": RECORDED,
            "omitted": null, "files": [{"path": "ledger.ts", "oldPath": "ledger.ts",
                "status": "modified", "added": 0, "removed": 1, "patch": deleted,
                "omitted": null}]}),
        ),
    );
    settle(&harness, &mut runtime);
    runtime.frame(1.0);
    let tab = runtime.state.diff.as_ref().unwrap();
    let file = tab.state.file_index("ledger.ts").unwrap();
    let at = LineRef::new(Side::Old, 12);
    assert_eq!(
        tab.state.selection(),
        Some(LineRange {
            file,
            start: at,
            end: at
        }),
        "the deleted line is chosen on the old side"
    );

    press(&mut runtime, "back");
    for _ in 0..4 {
        runtime.frame(0.1);
    }
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(
        focused(&runtime).as_deref(),
        Some(go),
        "Back returns to the finding"
    );
    assert_eq!(harness.fake.asked_of("taskChanges").len(), 1);
}

#[test]
fn the_overviews_rows_say_from_their_left() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    let mut read = detail("r-review");
    read["detail"]["verifications"] = json!([{"id": "v1", "name": "test", "result": "fail",
        "expect": "pass", "exit": 1, "at": "2026-11-11T11:00:00Z", "by": "collie"}]);
    press(&mut runtime, "card-t1-name");
    harness.fake.push("runDetail", Ok(read));
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.answer("taskChanges", Ok(refunds_changes()));
    settle(&harness, &mut runtime);
    for row in [
        "overview-checks",
        "review-r-retention-review-claude",
        "review-r-plan-review-review",
        "review-r-retention-review-claude-finding-0",
        "evidence-r-review-a-review",
    ] {
        support::says_from_its_left(&runtime, row);
    }
}

#[test]
fn a_task_with_no_sentence_says_only_its_state_under_now() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["sentence"] = json!("");
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    let said = name(&runtime, "overview-state-said");
    assert!(
        !said.is_empty() && !said.trim_end().ends_with('·'),
        "{said:?} trails a separator with nothing after it"
    );
}

#[test]
fn changes_that_could_not_be_read_are_retried_alone() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.refuse("taskChanges", "mk-pc did not answer");
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "overview-runs/overview-run-r-review").is_some());
    press(&mut runtime, "overview-changes-retry");
    assert_eq!(harness.fake.asked_of("taskChanges").len(), 2);
    assert_eq!(harness.fake.asked_of("taskRuns").len(), 1);
    assert_eq!(harness.fake.asked_of("taskContext").len(), 1);
    harness.fake.answer("taskChanges", Ok(refunds_changes()));
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "change-gitlab.example.com~payments~api!42").is_some());
}

#[test]
fn changes_a_disconnected_machine_could_not_read_are_said_as_unread_never_as_none() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.answer(
        "taskChanges",
        Ok(json!({"task": "t1", "unreadable": "vm-mk is not connected",
            "changes": [], "unresolved": [], "reviews": []})),
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "overview-changes/overview-changes-retry").is_some());
    assert!(
        node(&runtime, "overview-changes/overview-changes-none").is_none(),
        "an unread Machine is not said to have no merge request"
    );
    press(&mut runtime, "overview-changes-retry");
    harness.fake.answer(
        "taskChanges",
        Ok(json!({"task": "t1", "unreadable": null,
            "changes": [], "unresolved": [], "reviews": []})),
    );
    settle(&harness, &mut runtime);
    assert!(node(&runtime, "overview-changes/overview-changes-none").is_some());
}

#[test]
fn a_cards_menu_opens_its_tasks_own_chat_beside_the_task_as_a_fresh_agent() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-menu");
    runtime.frame(0.0);
    let tree = runtime.accessibility_json();
    let item = within(&tree)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"] == "Chat about this Task")
        .and_then(|n| n["key"].as_str().map(String::from))
        .unwrap_or_else(|| panic!("no Chat about this Task in the menu: {tree:#}"));
    press(&mut runtime, &item);
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    let refunds = json!({"installation": "inst-pc", "id": "t1", "kind": "task"});
    assert_eq!(
        runtime.state.chat.scope.as_ref().map(|s| json!(s)),
        Some(refunds.clone())
    );
    assert!(runtime.state.nav.chat.is_open(), "the chat is shown");
    assert!(runtime.state.record.open.is_some(), "beside its Task");
    assert_eq!(
        collie_desktop_chat::pane::title(&runtime.state.chat),
        "Handle duplicate refunds chat"
    );
    assert_eq!(
        harness.fake.asked_of("reopen"),
        [json!({ "scope": refunds, "conversation": null })],
        "a fresh agent"
    );
}

const CHAT: &str = "t1-chat";

/// The refunds Task open on its Overview, its board entry carrying `chat` where given, and
/// each pane the record asks for kept.
fn refunds_open(
    harness: &Harness<App>,
    chat: Option<Value>,
) -> (Runtime<App>, Arc<Mutex<Vec<TerminalPayload>>>) {
    let (mut task, _) = refunds();
    if let Some(chat) = chat {
        task["chat"] = chat;
    }
    task_open(harness, vec![task], "card-t1-name")
}

/// The board holding `tasks`, with `card` pressed and each pane the record asks for kept.
fn task_open(
    harness: &Harness<App>,
    tasks: Vec<Value>,
    card: &str,
) -> (Runtime<App>, Arc<Mutex<Vec<TerminalPayload>>>) {
    let mut runtime = runtime_of(harness, vec![snapshot(tasks)]);
    let asked: Arc<Mutex<Vec<TerminalPayload>>> = Arc::default();
    let said = asked.clone();
    runtime.state.go_to = Some(Box::new(move |payload: TerminalPayload, machine, _| {
        said.lock().unwrap().push(payload);
        Tab::new(None, machine, 100, 30)
    }));
    press(&mut runtime, card);
    (runtime, asked)
}

fn opened(terminal: &str) -> Value {
    json!({"_tag": "Opened", "chat": {"terminal": terminal, "harness": "claude",
        "model": "opus", "attach": format!("hc attach {terminal}")}})
}

fn strip_names(runtime: &Runtime<App>) -> Vec<String> {
    node(runtime, "agent-tabs")
        .map(|strip| {
            within(&strip)
                .into_iter()
                .filter(|n| n["role"] == "tab")
                .filter_map(|n| n["name"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn a_queued_task_with_no_run_opens_its_hosts_task_chat_in_the_terminal_tab() {
    let harness = Harness::new();
    let queued = task(
        "t-queued",
        "Make refunds say twice",
        "quiet",
        json!({"queued": true, "run": "", "runs": []}),
    );
    let (mut runtime, asked) = task_open(&harness, vec![queued], "card-t-queued-name");
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    assert_eq!(
        harness.fake.asked_of("taskChat"),
        [json!({"installation": "inst-pc", "task": "t-queued"})]
    );
    harness.fake.answer("taskChat", Ok(opened("t-queued-chat")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record_tab(), "terminal");
    let asked = asked.lock().unwrap();
    let shown = asked.last().expect("a pane asked for");
    assert_eq!(
        (shown.terminal.as_deref(), shown.run_id.as_deref()),
        (Some("t-queued-chat"), None)
    );
}

#[test]
fn a_task_whose_only_live_terminal_is_its_chat_attaches_it_and_lists_its_tab() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["agents"] = json!([]);
    task["chat"] = json!({"terminal": CHAT, "harness": "claude", "model": "opus",
        "status": "working"});
    let (mut runtime, asked) = task_open(&harness, vec![task], "card-t1-name");
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(1.0);
    let asked = asked.lock().unwrap();
    let shown = asked.last().expect("a pane asked for");
    assert_eq!(
        (shown.terminal.as_deref(), shown.run_id.as_deref()),
        (Some(CHAT), None)
    );
    assert_eq!(strip_names(&runtime), ["Task chat, working"]);
}

#[test]
fn a_task_chat_the_board_stops_carrying_is_no_longer_offered() {
    let harness = Harness::new();
    let (mut runtime, _) = refunds_open(&harness, None);
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    harness.fake.answer("taskChat", Ok(opened(CHAT)));
    settle(&harness, &mut runtime);
    assert_eq!(strip_names(&runtime)[0], "Task chat, idle");
    let (mut task, _) = refunds();
    task["chat"] = json!({"terminal": CHAT, "harness": "claude", "model": "opus",
        "status": "working"});
    for (seq, task) in [(2, task.clone()), (3, refunds().0)] {
        runtime.state.apply(
            serde_json::from_value(json!({"machine": pc(), "message": {
                "_tag": "Upsert", "seq": seq, "task": task}}))
            .unwrap(),
        );
    }
    runtime.update(|app, _| app.back());
    press(&mut runtime, "card-t1-name");
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(1.0);
    assert_eq!(
        strip_names(&runtime),
        ["build, waiting", "reviewer, working"]
    );
}

#[test]
fn a_refusal_that_arrives_after_leaving_its_task_draws_no_chat() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let (mut runtime, _) = task_open(&harness, vec![task, traced()], "card-t1-name");
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    runtime.update(|app, _| app.back());
    press(&mut runtime, "card-t2-name");
    let open_before = runtime.state.nav.chat.is_open();
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.chat.scope, None);
    assert_eq!(runtime.state.nav.chat.is_open(), open_before);
    assert!(harness.fake.asked_of("reopen").is_empty());
}

#[test]
fn chat_about_this_task_opens_the_hosts_task_chat_as_the_first_terminal_tab_in_its_frame() {
    let harness = Harness::new();
    let served = json!({"terminal": CHAT, "harness": "claude", "model": "opus",
        "status": "blocked"});
    let (mut runtime, asked) = refunds_open(&harness, Some(served));
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    assert_eq!(
        harness.fake.asked_of("taskChat"),
        [json!({"installation": "inst-pc", "task": "t1"})]
    );
    harness.fake.answer(
        "taskChat",
        Ok(
            json!({"_tag": "Opened", "chat": {"terminal": CHAT, "harness": "claude",
            "model": "opus", "attach": "hc attach t1-chat"}}),
        ),
    );
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record_tab(), "terminal");
    let tabs: Vec<String> = within(&node(&runtime, "agent-tabs").expect("the strip"))
        .into_iter()
        .filter(|n| n["role"] == "tab")
        .filter_map(|n| n["name"].as_str().map(String::from))
        .collect();
    assert_eq!(
        tabs,
        ["Task chat, blocked", "build, waiting", "reviewer, working"]
    );
    let asked = asked.lock().unwrap();
    let shown = asked.last().expect("a pane asked for");
    assert_eq!(
        (shown.terminal.as_deref(), shown.run_id.as_deref()),
        (Some(CHAT), None)
    );
    assert_eq!(name(&runtime, "pane-shown"), "Task chat terminal");
    assert_eq!(
        name(&runtime, "pane-shown/pane-status"),
        "Status: Waiting on you"
    );
    assert_eq!(
        name(&runtime, "pane-shown/pane-harness"),
        "Harness and model: claude · opus"
    );
    assert_eq!(name(&runtime, "pane-shown/pane-machine"), "Machine: mk-pc");
    assert!(harness.fake.asked_of("reopen").is_empty(), "no drawn chat");
}

#[test]
fn a_host_that_does_not_offer_the_task_chat_opens_todays_drawn_task_chat_and_says_no_error() {
    let harness = Harness::new();
    let (mut runtime, asked) = refunds_open(&harness, None);
    press(&mut runtime, "fold-agents");
    press(&mut runtime, "overview-chat");
    assert_eq!(
        harness.fake.asked_of("taskChat"),
        [json!({"installation": "inst-pc", "task": "t1"})],
        "the host is asked before any chat is drawn"
    );
    assert_eq!(
        runtime.state.chat.scope, None,
        "drawn before the host answered"
    );
    harness
        .fake
        .answer("taskChat", Ok(json!({"_tag": "NotOffered"})));
    settle(&harness, &mut runtime);
    let refunds = json!({"installation": "inst-pc", "id": "t1", "kind": "task"});
    assert_eq!(
        runtime.state.chat.scope.as_ref().map(|s| json!(s)),
        Some(refunds.clone())
    );
    assert!(runtime.state.nav.chat.is_open(), "the drawn chat is shown");
    assert_eq!(
        harness.fake.asked_of("reopen"),
        [json!({ "scope": refunds, "conversation": null })]
    );
    assert_eq!(runtime.state.record_tab(), "overview");
    assert!(asked.lock().unwrap().is_empty(), "no pane was asked for");
    assert!(runtime.state.board.notices.is_empty(), "an error was said");
}

/// 05e: at 320 points of record content nothing on the Overview reaches past it, and each
/// decision, agent and the composer still say whose they are and where they go.
#[test]
fn at_320_points_the_overview_keeps_every_control_inside_the_record_and_says_where_each_goes() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    overview_read(&harness, &mut runtime, refunds_runs());
    runtime.state.nav.chat.set_open(false);
    runtime.state.nav.rail = Some(false);
    runtime.update(|app, _| {
        app.toggle_fold("activity");
        app.toggle_fold("agents");
    });
    runtime.set_viewport((592.0, 4000.0), 1.0);
    runtime.invalidate();
    runtime.frame(2.0);
    let elements = runtime.elements();
    let record = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("record"))
        .unwrap()
        .rect;
    let (left, right) = (record[0] + 20.0, record[0] + record[2] - 20.0);
    assert_eq!(right - left, 320.0);
    let out: Vec<_> = elements
        .iter()
        .filter(|e| !e.exiting && e.path.contains("/record/"))
        .filter(|e| e.rect[0] < left - 0.5 || e.rect[0] + e.rect[2] > right + 0.5)
        .map(|e| (e.key.clone(), e.text.clone(), e.rect))
        .collect();
    assert!(out.is_empty(), "past the record's content: {out:#?}");
    assert_eq!(
        name(&runtime, "decision-r-review-approve/decision-source"),
        "review · r-review on mk-pc · asked by r-review-reviewer-r2"
    );
    assert_eq!(
        name(&runtime, "overview-agent-r-review-reviewer-r2"),
        "reviewer · working"
    );
    assert_eq!(
        name(&runtime, "overview-post-to"),
        "Posts to Handle duplicate refunds"
    );
}

fn oxlint(part: &str) -> Value {
    let read: Value = serde_json::from_str(include_str!("../../../fixtures/oxlint.json")).unwrap();
    let mut part = read[part].clone();
    part["task"] = json!("t9");
    part
}

fn flow_node(id: &str, title: &str) -> Value {
    json!({"id": id, "title": title, "kind": "agent", "description": "", "role": "builder",
        "declared": true, "state": "done", "said": null, "wait": null, "produces": null,
        "offPath": false, "place": null, "started": null, "ended": null, "attempts": [],
        "ranOn": null, "questions": [], "runs": []})
}

fn flow_lane(run: &str, title: &str, nodes: Value, started_by: Value) -> Value {
    let mut lane = json!({"run": run, "workflow": "implement", "title": title, "machine": "mk-pc",
        "requestedBy": null, "execution": "completed", "declared": true, "nodes": nodes});
    if !started_by.is_null() {
        lane["startedBy"] = started_by;
    }
    lane
}

fn with_flow(run: &str, lanes: Value) -> Value {
    let mut read = detail(run);
    read["detail"]["flow"] = json!({"lanes": lanes, "current": null, "release": null});
    read
}

fn own_flow(run: &str) -> Value {
    with_flow(
        run,
        json!([flow_lane(
            run,
            "Implement",
            json!([flow_node("build", "Build")]),
            Value::Null
        )]),
    )
}

fn keys_starting(runtime: &Runtime<App>, prefix: &str) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter_map(|n| n["key"].as_str())
        .filter(|k| k.starts_with(prefix))
        .map(String::from)
        .collect()
}

/// oxlint's Task on its Flow, Run `open` shown with `flow`.
fn oxlint_flow(harness: &Harness<App>, open: &str, flow: Value) -> Runtime<App> {
    oxlint_flow_with(harness, open, flow, oxlint("runs"), vec![])
}

/// oxlint's Task on its Flow as `runs` page it, beside the cards of `others`.
fn oxlint_flow_with(
    harness: &Harness<App>,
    open: &str,
    flow: Value,
    runs_read: Value,
    others: Vec<Value>,
) -> Runtime<App> {
    oxlint_flow_carded(harness, open, flow, runs_read, others, json!({}))
}

/// As `oxlint_flow_with`, its card carrying `card` besides.
fn oxlint_flow_carded(
    harness: &Harness<App>,
    open: &str,
    flow: Value,
    runs_read: Value,
    others: Vec<Value>,
    card: Value,
) -> Runtime<App> {
    let runs: Vec<String> = (1..=11).map(|n| format!("r{n}")).collect();
    let mut more = json!({"run": open, "runs": runs,
        "projectId": {"installation": "inst-pc", "id": "project-payments"}});
    for (key, value) in card.as_object().into_iter().flatten() {
        more[key] = value.clone();
    }
    let task = task("t9", "Fix oxlint", "active", more);
    let mut items = vec![snapshot(vec![task])];
    items.extend(others);
    let mut runtime = runtime_of(harness, items);
    press(&mut runtime, "card-t9-name");
    let mut read = context(json!([]));
    read["task"] = json!("t9");
    harness.fake.answer("taskContext", Ok(read));
    harness.fake.answer("taskRuns", Ok(runs_read));
    harness.fake.answer("taskChanges", Ok(oxlint("changes")));
    harness.fake.push("runDetail", Ok(flow));
    settle(harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn the_flow_lists_every_run_of_the_task_with_one_expanded_and_its_hand_over_both_ways() {
    let harness = Harness::new();
    let runtime = oxlint_flow(&harness, "r11", own_flow("r11"));
    assert_eq!(keys_starting(&runtime, "flow-open-"), ["flow-open-r11"]);
    let folded = keys_starting(&runtime, "flow-fold-");
    assert_eq!(
        folded,
        (1..=10)
            .rev()
            .map(|n| format!("flow-fold-r{n}"))
            .collect::<Vec<_>>(),
        "every other Run folded, newest first"
    );
    let seventh = said_in(&runtime, "flow-fold-r7");
    assert!(seventh.contains("Run 7 · implement · failed"), "{seventh}");
    assert!(seventh.contains("superseded by Run 8"), "{seventh}");
    assert!(
        said_in(&runtime, "flow-fold-r8").contains("takes over from Run 7"),
        "{}",
        said_in(&runtime, "flow-fold-r8")
    );
    assert!(said_in(&runtime, "flow-fold-r3").contains("pushed 3 heads to !609"));
    assert!(
        node(&runtime, "flow-open-r11/flow-row-r11").is_some(),
        "the open Run's map"
    );
}

#[test]
fn choosing_a_folded_run_expands_it_and_folds_the_one_open_before() {
    let harness = Harness::new();
    let mut runtime = oxlint_flow(&harness, "r11", own_flow("r11"));
    press(&mut runtime, "flow-fold-r5/open");
    harness.fake.push("runDetail", Ok(own_flow("r5")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r5");
    assert_eq!(runtime.state.record_tab(), "flow");
    assert_eq!(keys_starting(&runtime, "flow-open-"), ["flow-open-r5"]);
    assert!(node(&runtime, "flow-fold-r11").is_some());
    assert_eq!(keys_starting(&runtime, "flow-fold-").len(), 10);

    press(&mut runtime, "flow-fold-r7/mark-r8");
    harness.fake.push("runDetail", Ok(own_flow("r8")));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().run,
        "r8",
        "superseded by Run 8 chooses Run 8"
    );
}

#[test]
fn a_change_run_is_drawn_under_the_step_that_started_it_with_its_merge_request() {
    let harness = Harness::new();
    let lanes = json!([
        flow_lane(
            "r11",
            "Implement",
            json!([
                flow_node("build", "Build"),
                flow_node("change-runs", "Change runs")
            ]),
            Value::Null
        ),
        flow_lane(
            "c1",
            "Change run 1",
            json!([flow_node("build", "Build")]),
            json!({"run": "r11", "step": "change-runs"})
        ),
        flow_lane(
            "c2",
            "Review",
            json!([flow_node("review", "Review")]),
            Value::Null
        ),
    ]);
    let mut changes = oxlint("changes");
    changes["changes"].as_array_mut().unwrap().push(
        json!({"id": "gitlab:cego/oxlint!610", "label": "!610", "url": null, "runs": [
        {"installation": "inst-pc", "run": "c1", "workflow": "implement", "relation": "opened",
            "said": "!610", "did": "opened", "heads": []}]}),
    );
    let runs: Vec<String> = (1..=11).map(|n| format!("r{n}")).collect();
    let task = task(
        "t9",
        "Fix oxlint",
        "active",
        json!({"run": "r11", "runs": runs,
        "projectId": {"installation": "inst-pc", "id": "project-payments"}}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t9-name");
    let mut read = context(json!([]));
    read["task"] = json!("t9");
    harness.fake.answer("taskContext", Ok(read));
    harness.fake.answer("taskRuns", Ok(oxlint("runs")));
    harness.fake.answer("taskChanges", Ok(changes));
    harness.fake.push("runDetail", Ok(with_flow("r11", lanes)));
    settle(&harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(&harness, &mut runtime);

    let under = node(
        &runtime,
        "flow-row-r11/flow-under-r11-change-runs/flow-row-c1",
    )
    .expect("Change run 1 under the Step that started it");
    assert!(
        under["name"].as_str().unwrap().contains("!610"),
        "{}",
        under["name"]
    );
    assert!(node(&runtime, "flow/flow-row-c2").is_some());
    assert!(
        node(&runtime, "flow-row-r11/flow-row-c2").is_none(),
        "a lane no Step started is drawn as today"
    );
}

#[test]
fn a_hand_over_to_a_run_on_an_older_page_pages_it_in_and_expands_it() {
    let harness = Harness::new();
    let mut first = oxlint("runs");
    let oldest = first["runs"].as_array_mut().unwrap().pop().unwrap();
    first["older"] = json!(1.0);
    first["runs"][0]["takesOverFrom"] = json!(["r1"]);
    let mut runtime = oxlint_flow_with(&harness, "r11", own_flow("r11"), first.clone(), vec![]);
    assert_eq!(keys_starting(&runtime, "flow-fold-").len(), 9);

    let mut older = oxlint("runs");
    older["runs"] = json!([oldest]);
    harness.fake.will_answer("taskRuns", Ok(first));
    harness.fake.will_answer("taskRuns", Ok(older));
    harness
        .fake
        .will_answer("taskChanges", Ok(oxlint("changes")));
    press(&mut runtime, "flow-open-r11/mark-r1");
    harness.fake.push("runDetail", Ok(own_flow("r1")));
    settle(&harness, &mut runtime);
    settle(&harness, &mut runtime);

    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r1");
    assert_eq!(
        harness.fake.asked_of("taskRuns").last().unwrap()["before"],
        "r2",
        "the page holding Run 1 is read"
    );
    assert_eq!(keys_starting(&runtime, "flow-open-"), ["flow-open-r1"]);
    assert_eq!(keys_starting(&runtime, "flow-fold-").len(), 10);
    assert!(node(&runtime, "flow-open-r1/flow-row-r1").is_some());
}

#[test]
fn a_successor_in_another_task_opens_with_that_tasks_own_runs() {
    let harness = Harness::new();
    let mut runs = oxlint("runs");
    runs["runs"][4]["disposition"]["successor"] = json!({"run": "x1"});
    let other = task(
        "t8",
        "Lint the rest",
        "active",
        json!({"run": "x1", "runs": ["x1"],
            "projectId": {"installation": "inst-pc", "id": "project-payments"}}),
    );
    let mut runtime = oxlint_flow_with(&harness, "r11", own_flow("r11"), runs, vec![]);
    runtime
        .state
        .apply(serde_json::from_value(snapshot(vec![other])).unwrap());
    let mut t8 = oxlint("runs");
    t8["task"] = json!("t8");
    t8["runs"] = json!([task_run("x1", "implement", "running", json!([]))]);
    harness.fake.will_answer("taskRuns", Ok(t8));
    harness.fake.will_answer(
        "taskChanges",
        Ok(
            json!({"task": "t8", "unresolved": [], "reviews": [], "unreadable": null,
            "changes": []}),
        ),
    );
    press(&mut runtime, "flow-fold-r7/mark-x1");
    harness.fake.push("runDetail", Ok(own_flow("x1")));
    settle(&harness, &mut runtime);

    let record = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(record.run, "x1");
    assert_eq!(record.task.as_deref(), Some("t8"));
    assert_eq!(
        harness.fake.asked_of("taskRuns").last().unwrap()["task"],
        "t8"
    );
    assert_eq!(keys_starting(&runtime, "flow-open-"), ["flow-open-x1"]);
    assert!(
        keys_starting(&runtime, "flow-fold-").is_empty(),
        "no Run of the Task left"
    );
}

#[test]
fn a_successor_on_another_machine_opens_there() {
    let harness = Harness::new();
    let mut runs = oxlint("runs");
    runs["runs"][4]["disposition"]["successor"] = json!({"run": "run-9f", "machine": "gpu-box"});
    let mut gpu = snapshot(vec![task(
        "t20",
        "Fix oxlint on the GPU",
        "active",
        json!({"run": "run-9f", "runs": ["run-9f"]}),
    )]);
    gpu["machine"] = json!({"installation": "inst-gpu", "profile": "p-gpu", "name": "gpu-box"});
    gpu["message"]["installation"] = json!("inst-gpu");
    gpu["message"]["projects"] = json!([]);
    let mut runtime = oxlint_flow_with(&harness, "r11", own_flow("r11"), runs, vec![gpu]);
    assert!(said_in(&runtime, "flow-fold-r7").contains("superseded by Run run-9f on gpu-box"));
    press(&mut runtime, "flow-fold-r7/mark-run-9f");
    harness.fake.push("runDetail", Ok(own_flow("run-9f")));
    settle(&harness, &mut runtime);

    let record = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(record.installation, "inst-gpu");
    assert_eq!(record.run, "run-9f");
    assert_eq!(record.task.as_deref(), Some("t20"));
    assert_eq!(runtime.state.record_tab(), "flow");
}

#[test]
fn change_runs_nest_under_the_open_runs_steps_alone_and_follow_the_run_chosen() {
    let harness = Harness::new();
    let steps = || {
        json!([
            flow_node("build", "Build"),
            flow_node("change-runs", "Change runs")
        ])
    };
    let lanes = json!([
        flow_lane(
            "p0",
            "Plan",
            json!([flow_node("fan", "Fan out")]),
            Value::Null
        ),
        flow_lane(
            "r11",
            "Implement",
            steps(),
            json!({"run": "p0", "step": "fan"})
        ),
        flow_lane(
            "c1",
            "Change run 1",
            json!([flow_node("build", "Build")]),
            json!({"run": "r11", "step": "change-runs"})
        ),
        flow_lane("r10", "Implement", steps(), Value::Null),
        flow_lane(
            "c2",
            "Change run 2",
            json!([flow_node("build", "Build")]),
            json!({"run": "r10", "step": "change-runs"})
        ),
    ]);
    let mut runtime = oxlint_flow(&harness, "r11", with_flow("r11", lanes.clone()));
    assert!(
        node(
            &runtime,
            "flow-row-r11/flow-under-r11-change-runs/flow-row-c1"
        )
        .is_some()
    );
    assert!(
        node(&runtime, "flow-row-p0/flow-row-r11").is_none(),
        "the open Run is drawn at the top though a Step started it"
    );
    assert!(
        node(&runtime, "flow-row-r10/flow-row-c2").is_none(),
        "a folded Run's Change run is not nested"
    );

    press(&mut runtime, "flow-fold-r10/open");
    harness.fake.push("runDetail", Ok(with_flow("r10", lanes)));
    settle(&harness, &mut runtime);
    assert!(
        node(
            &runtime,
            "flow-row-r10/flow-under-r10-change-runs/flow-row-c2"
        )
        .is_some()
    );
    assert!(node(&runtime, "flow-row-r11/flow-row-c1").is_none());
}

/// oxlint's Task on its Overview, with `changes` as its host reads them.
fn oxlint_overview(harness: &Harness<App>, changes: Value) -> Runtime<App> {
    oxlint_overview_with(harness, oxlint("runs"), changes)
}

/// oxlint's Task on its Overview, its first page of Runs `runs_read`.
fn oxlint_overview_with(harness: &Harness<App>, runs_read: Value, changes: Value) -> Runtime<App> {
    let runs: Vec<String> = (1..=11).map(|n| format!("r{n}")).collect();
    let task = task(
        "t9",
        "Fix oxlint",
        "active",
        json!({"run": "r11", "runs": runs,
            "projectId": {"installation": "inst-pc", "id": "project-payments"}}),
    );
    let mut runtime = runtime_of(harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t9-name");
    let mut read = context(json!([]));
    read["task"] = json!("t9");
    harness.fake.answer("taskContext", Ok(read));
    harness.fake.answer("taskRuns", Ok(runs_read));
    harness.fake.answer("taskChanges", Ok(changes));
    harness.fake.push("runDetail", Ok(own_flow("r11")));
    settle(harness, &mut runtime);
    runtime
}

const MR609: &str = "change-gitlab:cego~oxlint!609";

fn mr609_run(runtime: &Runtime<App>, run: &str) -> String {
    name(runtime, &format!("{MR609}/{MR609}-run-{run}"))
}

/// !609 as Runs 2–11 all pushed to it, Run 1 having opened it.
fn every_run_pushed_to_609() -> Value {
    let mut changes = oxlint("changes");
    let runs = changes["changes"][0]["runs"].as_array_mut().unwrap();
    runs[1]["did"] = json!("pushed");
    runs[3]["did"] = json!("pushed");
    runs[3]["heads"] = json!([{"head": "h40", "at": "2026-11-11T11:00:00Z"}]);
    runs[7]["heads"] = json!([{"head": "h80", "at": "2026-11-11T11:00:00Z"}]);
    changes
}

#[test]
fn the_merge_request_panel_names_who_opened_and_who_pushed_with_the_superseded_marked() {
    let harness = Harness::new();
    let mut runtime = oxlint_overview(&harness, every_run_pushed_to_609());
    let said: Vec<String> = (1..=11)
        .map(|n| mr609_run(&runtime, &format!("r{n}")))
        .collect();
    assert_eq!(
        said,
        [
            "implement r1 · opened · 1 head · on mk-pc",
            "implement r2 · pushed · 2 heads · on mk-pc",
            "implement r3 · pushed · 3 heads · on mk-pc",
            "implement r4 · pushed · 1 head · on mk-pc",
            "implement r5 · pushed · 1 head · on mk-pc",
            "implement r6 · pushed · 2 heads · on mk-pc",
            "implement r7 · pushed · 3 heads · on mk-pc · superseded by Run 8",
            "implement r8 · pushed · 1 head · on mk-pc",
            "implement r9 · pushed · 1 head · on mk-pc",
            "implement r10 · pushed · 2 heads · on mk-pc",
            "implement r11 · pushed · 3 heads · on mk-pc",
        ]
    );

    press(&mut runtime, &format!("{MR609}/{MR609}-run-r7"));
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r7");
}

#[test]
fn a_run_whose_pushes_were_not_recorded_or_that_changed_nothing_says_so() {
    let harness = Harness::new();
    let runtime = oxlint_overview(&harness, oxlint("changes"));
    assert_eq!(
        mr609_run(&runtime, "r2"),
        "implement r2 · pushes not recorded · on mk-pc"
    );
    assert_eq!(
        mr609_run(&runtime, "r4"),
        "implement r4 · no change · on mk-pc"
    );
}

#[test]
fn a_superseded_contributor_on_an_older_page_is_marked_without_paging_by_hand() {
    let harness = Harness::new();
    let mut first = oxlint("runs");
    let older_runs = first["runs"].as_array_mut().unwrap().split_off(4);
    first["older"] = json!(7.0);
    let mut runtime = oxlint_overview_with(&harness, first, every_run_pushed_to_609());
    assert_eq!(
        harness.fake.asked_of("taskRuns").last().unwrap()["before"],
        "r8",
        "the page past the last Run shown is read"
    );

    let mut older = oxlint("runs");
    older["runs"] = json!(older_runs);
    harness.fake.answer("taskRuns", Ok(older));
    settle(&harness, &mut runtime);
    assert_eq!(
        mr609_run(&runtime, "r7"),
        "implement r7 · pushed · 3 heads · on mk-pc · superseded by Run 8"
    );
}

#[test]
fn a_run_only_pushing_to_a_merge_request_is_listed_under_it() {
    let harness = Harness::new();
    let mut changes = oxlint("changes");
    changes["changes"][0]["pushers"] = json!([{"installation": "inst-pc", "run": "r12",
        "workflow": "implement", "did": "pushed", "heads": [{"head": "h120", "at": "2026-11-11T11:00:00Z"}]}]);
    let runtime = oxlint_overview(&harness, changes);
    assert_eq!(
        mr609_run(&runtime, "r12"),
        "implement r12 · pushed · 1 head · on mk-pc"
    );
}

#[test]
fn an_older_host_without_the_ledger_draws_todays_opened_and_targeted_words() {
    let harness = Harness::new();
    let mut changes = oxlint("changes");
    for one in changes["changes"][0]["runs"].as_array_mut().unwrap() {
        let one = one.as_object_mut().unwrap();
        one.remove("did");
        one.remove("heads");
    }
    let runtime = oxlint_overview(&harness, changes);
    assert_eq!(
        mr609_run(&runtime, "r1"),
        "implement r1 · opened · on mk-pc"
    );
    assert_eq!(
        mr609_run(&runtime, "r3"),
        "implement r3 · targeted · on mk-pc"
    );
}

#[test]
fn the_overview_shows_the_current_run_and_folds_the_earlier_ones_away() {
    let harness = Harness::new();
    let mut runtime = oxlint_overview(&harness, oxlint("changes"));
    assert!(node(&runtime, "overview-runs/overview-run-r11").is_some());
    assert_eq!(
        keys_starting(&runtime, "overview-run-r"),
        ["overview-run-r11"],
        "no earlier Run is listed on the Overview"
    );
    assert_eq!(
        name(&runtime, "overview-runs/overview-runs-earlier"),
        "10 earlier Runs"
    );

    press(&mut runtime, "overview-runs-earlier");
    assert_eq!(keys_starting(&runtime, "overview-run-r").len(), 11);
}

/// oxlint's first eight Runs, Run 8 the newest.
fn eight_runs() -> Value {
    let mut read = oxlint("runs");
    let runs = read["runs"].as_array().unwrap()[3..].to_vec();
    read["runs"] = json!(runs);
    read
}

fn acts(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|asked| asked["action"].clone())
        .collect()
}

fn has_state(runtime: &Runtime<App>, path: &str, state: &str) -> bool {
    node(runtime, path).unwrap_or_else(|| panic!("no {path}"))["states"]
        .as_array()
        .is_some_and(|s| s.iter().any(|one| one == state))
}

#[test]
fn the_picker_for_a_run_lists_the_tasks_later_runs_with_the_newest_preselected() {
    let harness = Harness::new();
    let mut runtime = oxlint_flow_with(&harness, "r8", own_flow("r8"), eight_runs(), vec![]);
    assert!(
        node(&runtime, "flow-supersede-r8").is_none(),
        "the Task's newest Run has nothing later to be superseded by"
    );
    press(&mut runtime, "flow-supersede-r5");
    assert_eq!(
        keys_starting(&runtime, "supersede-pick-"),
        [
            "supersede-pick-r8",
            "supersede-pick-r7",
            "supersede-pick-r6"
        ]
    );
    assert!(has_state(&runtime, "supersede-pick-r8", "checked"));
    assert!(!has_state(&runtime, "supersede-pick-r6", "checked"));
    assert!(
        said_in(&runtime, "flow-form").contains("Run 5 stays succeeded"),
        "{}",
        said_in(&runtime, "flow-form")
    );
    assert!(acts(&harness).is_empty(), "nothing is sent before its yes");
}

#[test]
fn confirming_the_picker_sends_one_dispose_naming_the_run_picked_and_says_a_refusal() {
    let harness = Harness::new();
    let mut runtime = oxlint_flow_with(&harness, "r8", own_flow("r8"), eight_runs(), vec![]);
    press(&mut runtime, "flow-supersede-r5");
    press(&mut runtime, "supersede-pick-r7");
    press(&mut runtime, "supersede-confirm");
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness),
        [json!({"_tag": "Dispose", "runId": "r5", "kind": "superseded", "ref": "r7"})]
    );
    harness.fake.refuse("act", "r7 is not a Run of this host");
    settle(&harness, &mut runtime);
    assert_eq!(
        name(&runtime, "record-notice"),
        "r7 is not a Run of this host"
    );
}

fn take_over_offer() -> Value {
    json!({"id": "take-over", "title": "Take over", "run": "r11", "takesOver": true})
}

/// oxlint's Runs with Run 10 and the newest, Run 11, failed.
fn eleven_failed() -> Value {
    let mut read = oxlint("runs");
    read["runs"][0]["state"] = json!("failed");
    read["runs"][1]["state"] = json!("failed");
    read
}

#[test]
fn take_over_is_offered_only_on_a_failed_latest_run_whose_offer_takes_over() {
    let harness = Harness::new();
    let runtime = oxlint_flow_carded(
        &harness,
        "r11",
        own_flow("r11"),
        eleven_failed(),
        vec![],
        json!({"offers": [take_over_offer()]}),
    );
    assert!(node(&runtime, "flow-take-over-r11").is_some());
    assert!(
        node(&runtime, "flow-take-over-r10").is_none(),
        "a failed Run that is not the latest is not taken over"
    );

    let harness = Harness::new();
    let mut older = take_over_offer();
    older["run"] = json!("r10");
    let runtime = oxlint_flow_carded(
        &harness,
        "r11",
        own_flow("r11"),
        eleven_failed(),
        vec![],
        json!({"offers": [older]}),
    );
    assert!(
        node(&runtime, "flow-take-over-r10").is_none(),
        "an offer naming a failed Run with a later one does not take it over"
    );

    let harness = Harness::new();
    let mut plain = take_over_offer();
    plain["takesOver"] = Value::Null;
    let runtime = oxlint_flow_carded(
        &harness,
        "r11",
        own_flow("r11"),
        eleven_failed(),
        vec![],
        json!({"offers": [plain]}),
    );
    assert!(node(&runtime, "flow-take-over-r11").is_none());
}

#[test]
fn confirming_take_over_starts_the_offer_then_marks_the_old_run_by_the_run_it_started() {
    let harness = Harness::new();
    let mut runtime = oxlint_flow_carded(
        &harness,
        "r11",
        own_flow("r11"),
        eleven_failed(),
        vec![],
        json!({"offers": [take_over_offer()]}),
    );
    press(&mut runtime, "flow-take-over-r11");
    assert!(acts(&harness).is_empty(), "nothing starts before its yes");
    press(&mut runtime, "take-over-confirm");
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness),
        [json!({"_tag": "Invoke", "runId": "r11", "offer": "take-over", "input": {}})]
    );
    harness.fake.answer("act", Ok(json!("Started r12")));
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness)[1],
        json!({"_tag": "Dispose", "runId": "r11", "kind": "superseded", "ref": "r12"})
    );
    harness.fake.refuse("act", "the host is busy");
    let mut read = eleven_failed();
    read["runs"]
        .as_array_mut()
        .unwrap()
        .insert(0, task_run("r12", "implement", "running", json!([])));
    assert!(
        harness.fake.answer("taskRuns", Ok(read)),
        "the Runs are read again"
    );
    settle(&harness, &mut runtime);
    let said = name(&runtime, "record-notice");
    assert!(
        said.contains("r12 started, but Run 11 was not marked superseded"),
        "{said}"
    );
    assert!(node(&runtime, "flow-supersede-r11").is_some());
}

#[test]
fn the_cards_superseded_for_a_task_with_a_later_run_opens_the_picker() {
    let harness = Harness::new();
    let runs: Vec<String> = (1..=11).map(|n| format!("r{n}")).collect();
    let card = task(
        "t9",
        "Fix oxlint",
        "done",
        json!({"run": "r5", "runs": runs, "mr": "!609", "mrState": "closed",
            "projectId": {"installation": "inst-pc", "id": "project-payments"}}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![card])]);
    assert_eq!(name(&runtime, "card-t9-primary"), "Mark superseded");
    press(&mut runtime, "card-t9-primary");
    assert!(harness.fake.answer("taskRuns", Ok(oxlint("runs"))));
    settle(&harness, &mut runtime);
    harness.fake.push("runDetail", Ok(own_flow("r5")));
    settle(&harness, &mut runtime);
    assert!(acts(&harness).is_empty(), "no Disposition naming no Run");
    assert_eq!(
        keys_starting(&runtime, "supersede-pick-")
            .first()
            .map(String::as_str),
        Some("supersede-pick-r11")
    );
    press(&mut runtime, "supersede-confirm");
    settle(&harness, &mut runtime);
    assert_eq!(
        acts(&harness),
        [json!({"_tag": "Dispose", "runId": "r5", "kind": "superseded", "ref": "r11"})]
    );
}

#[test]
fn the_cards_superseded_for_the_tasks_newest_run_is_recorded_as_before() {
    let harness = Harness::new();
    let runs: Vec<String> = (1..=11).map(|n| format!("r{n}")).collect();
    let card = task(
        "t9",
        "Fix oxlint",
        "done",
        json!({"run": "r11", "runs": runs, "mr": "!609", "mrState": "closed",
            "projectId": {"installation": "inst-pc", "id": "project-payments"}}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![card])]);
    press(&mut runtime, "card-t9-primary");
    assert!(harness.fake.answer("taskRuns", Ok(oxlint("runs"))));
    settle(&harness, &mut runtime);
    let sent = acts(&harness);
    assert_eq!(sent.len(), 1);
    assert_eq!(
        (&sent[0]["_tag"], &sent[0]["runId"], &sent[0]["kind"]),
        (&json!("Dispose"), &json!("r11"), &json!("superseded"))
    );
    assert!(keys_starting(&runtime, "supersede-pick-").is_empty());
}

/// The key of the tab shown.
fn selected_tab(runtime: &Runtime<App>) -> Option<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter(|n| n["key"].as_str().is_some_and(|k| k.starts_with("tab-")))
        .find(|n| {
            n["states"]
                .as_array()
                .is_some_and(|s| s.iter().any(|s| s == "selected" || s == "checked"))
        })
        .and_then(|n| n["key"].as_str().map(String::from))
}

/// The refunds Task's running Run as its host reads it: a plan, a review, a diff and its checks.
fn refunds_read() -> Value {
    let mut read = own_flow("r-review");
    let more = json!({
        "plan": {"spec": {"_tag": "Text", "text": "# Refunds\n", "truncated": false}, "tickets": []},
        "review": {"_tag": "Text", "text": "Nothing blocking.", "truncated": false},
        "diff": {"base": "abc", "live": false, "files": [
            {"path": "refunds.rs", "status": "modified", "added": 1, "removed": 0}]},
        "verifications": [
            {"id": "v1", "name": "typecheck", "result": "pass", "expect": "pass", "exit": 0,
                "at": "2026-11-11T11:00:00Z", "by": "collie"},
            {"id": "v2", "name": "tests", "result": "unstable", "expect": "pass", "exit": 1,
                "at": "2026-11-11T11:00:00Z", "by": "collie"},
        ],
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        read["detail"][key] = value.clone();
    }
    read
}

/// The refunds Task opened from its card: its live agents, its merge request and its Run read.
fn running_refunds(harness: &Harness<App>) -> Runtime<App> {
    let (mut task, _) = refunds();
    task["mr"] = json!("https://gitlab.example/pay/api/-/merge_requests/7");
    let mut runtime = runtime_of(harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    harness.fake.answer("taskContext", Ok(context(json!([]))));
    harness.fake.answer("taskRuns", Ok(refunds_runs()));
    harness.fake.push("runDetail", Ok(refunds_read()));
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn a_running_task_opens_on_its_six_tabs_in_order() {
    let harness = Harness::new();
    let runtime = running_refunds(&harness);
    assert_eq!(
        tab_keys(&runtime),
        [
            "tab-overview",
            "tab-plan",
            "tab-flow",
            "tab-review",
            "tab-evidence",
            "tab-agents"
        ]
    );
    let names: Vec<String> = tab_keys(&runtime)
        .iter()
        .map(|key| name(&runtime, key))
        .collect();
    assert_eq!(
        names,
        [
            "Overview",
            "Plan & chat",
            "Flow",
            "Review & test",
            "Evidence",
            "Agents"
        ]
    );
}

#[test]
fn an_ended_task_with_no_live_agent_has_no_agents_tab_and_a_queued_one_only_overview_and_plan() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![traced()])]);
    press(&mut runtime, "card-t2-name");
    harness
        .fake
        .push("runDetail", Ok(settled("r-trace", json!({}))));
    settle(&harness, &mut runtime);
    assert_eq!(
        tab_keys(&runtime),
        ["tab-overview", "tab-plan", "tab-evidence"]
    );

    let queued = task(
        "t-queued",
        "Say a duplicate arrives twice",
        "quiet",
        json!({"queued": true, "run": "", "runs": []}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![queued])]);
    press(&mut runtime, "card-t-queued-name");
    assert_eq!(tab_keys(&runtime), ["tab-overview", "tab-plan"]);
}

#[test]
fn an_open_question_is_the_overviews_first_part_and_its_recommended_option_answers_it_once() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["decision"]["options"][1]["recommended"] = json!(true);
    task["questions"] = json!([task["decision"]]);
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    let overview = node(&runtime, "overview").expect("the Overview is shown");
    let first = within(&overview)
        .into_iter()
        .filter_map(|n| n["key"].as_str())
        .find(|k| k.starts_with("overview-"))
        .map(String::from);
    assert_eq!(first.as_deref(), Some("overview-decisions"));
    press(&mut runtime, "decision-r-implement-approve/option-1");
    press(&mut runtime, "decision-r-implement-approve/submit-answer");
    assert_eq!(
        answers(&harness),
        [json!({"_tag": "Answer", "runId": "r-implement", "decision": "approve", "value": "no"})]
    );
}

#[test]
fn each_old_tab_opens_the_tab_that_now_holds_it_and_facts_opens_details() {
    let harness = Harness::new();
    let mut runtime = running_refunds(&harness);
    for (old, now) in [
        ("summary", "tab-overview"),
        ("plan", "tab-plan"),
        ("review", "tab-review"),
        ("diff", "tab-review"),
        ("artefacts", "tab-evidence"),
        ("log", "tab-evidence"),
        ("terminal", "tab-agents"),
        ("mr", "tab-overview"),
        ("facts", "tab-overview"),
    ] {
        runtime.update(|app, _| {
            app.open_record(
                "inst-pc".into(),
                "r-review".into(),
                "mk-pc".into(),
                Some(old),
            )
        });
        harness.fake.push("runDetail", Ok(refunds_read()));
        settle(&harness, &mut runtime);
        if old == "facts" {
            assert_eq!(runtime.state.record_tab(), "overview");
            break;
        }
        assert_eq!(selected_tab(&runtime).as_deref(), Some(now), "{old}");
    }
    assert!(node(&runtime, "details").is_some(), "facts opens Details");
}

#[test]
fn an_open_fold_stays_open_across_a_change_of_tab() {
    let harness = Harness::new();
    let mut runtime = running_refunds(&harness);
    press(&mut runtime, "fold-activity");
    assert!(has_state(&runtime, "fold-activity", "expanded"));
    press(&mut runtime, "tab-flow");
    press(&mut runtime, "tab-overview");
    assert!(has_state(&runtime, "fold-activity", "expanded"));
    assert!(node(&runtime, "overview-activity").is_some());
}

#[test]
fn run_n_of_m_in_the_header_opens_the_flow() {
    let harness = Harness::new();
    let mut runtime = oxlint_flow(&harness, "r3", own_flow("r3"));
    press(&mut runtime, "tab-overview");
    assert_eq!(name(&runtime, "record-runs"), "Run 3 of 11");
    press(&mut runtime, "record-runs");
    assert_eq!(selected_tab(&runtime).as_deref(), Some("tab-flow"));
}

#[test]
fn run_n_of_m_without_a_flow_tab_says_the_count_and_offers_no_press() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![traced()])]);
    press(&mut runtime, "card-t2-name");
    harness
        .fake
        .push("runDetail", Ok(settled("r-trace", json!({}))));
    settle(&harness, &mut runtime);
    assert!(!tab_keys(&runtime).contains(&"tab-flow".to_string()));
    let runs = node(&runtime, "record-runs").expect("the Run count");
    assert_eq!(runs["name"], "Run 2 of 2");
    assert_ne!(runs["role"], "button");
}

#[test]
fn a_planning_task_opens_on_plan_and_chat_with_its_overview_beside_it() {
    let harness = Harness::new();
    let planning = task(
        "t-plan",
        "Plan the refund retries",
        "quiet",
        json!({"phase": "planning", "planReady": true}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![planning])]);
    press(&mut runtime, "card-t-plan-name");
    let flows: Value = serde_json::from_str(include_str!("../../../fixtures/flows.json")).unwrap();
    harness.fake.push(
        "runDetail",
        Ok(settled(
            "r-t-plan",
            json!({"flow": flows["before"], "evidence": [],
                "tail": {"_tag": "None", "reason": "no log"}}),
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        tab_keys(&runtime),
        ["tab-plan", "tab-overview", "tab-flow"],
        "a Run with no checks, files, artefacts or log has no Evidence"
    );
    assert_eq!(runtime.state.record_tab(), "plan");
    press(&mut runtime, "record-runs");
    assert_eq!(selected_tab(&runtime).as_deref(), Some("tab-flow"));

    let queued = task(
        "t-queued",
        "Plan the refund retries",
        "quiet",
        json!({"phase": "planning", "queued": true, "run": "", "runs": []}),
    );
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![queued])]);
    press(&mut runtime, "card-t-queued-name");
    assert_eq!(tab_keys(&runtime), ["tab-plan", "tab-overview"]);
    assert_eq!(runtime.state.record_tab(), "plan");
}

#[test]
fn a_fold_open_on_one_run_closes_with_one_press_on_the_next() {
    let harness = Harness::new();
    let (task, _) = refunds();
    let mut runtime = runtime_of(&harness, vec![snapshot(vec![task])]);
    press(&mut runtime, "card-t1-name");
    runtime.update(|app, _| app.toggle_fold("summary"));
    runtime.update(|app, _| app.choose_run("r-implement".into()));
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().run,
        "r-implement"
    );
    assert!(runtime.state.fold_open("summary"));
    runtime.update(|app, _| app.toggle_fold("summary"));
    assert!(!runtime.state.fold_open("summary"), "one press closes it");
}

fn room_frame(status: &str) -> Value {
    let requester = json!({"origin": "agent", "name": "r-review-reviewer-r2",
        "run": "r-review", "agent": "r-review-reviewer-r2"});
    let thread = json!({"id": "thread-1", "task": "t1", "project": null, "subject": "Ledger",
        "status": status, "deliveryState": "delivered", "owner": "task:t1", "ownerRung": "task",
        "ownerAgent": null, "remindedTurn": 0, "decision": null, "grant": null,
        "requester": requester, "waitingRun": null, "waitingAgent": null, "turnCount": 1,
        "hopCount": 0, "lastSeq": 1, "createdAt": "2026-11-11T11:00:00Z",
        "updatedAt": "2026-11-11T11:00:00Z"});
    let open = if status == "waiting" {
        json!([{"id": "thread-1", "subject": "Ledger", "status": "waiting", "owner": "task:t1",
            "ownerRung": "task", "asker": "r-review-reviewer-r2",
            "question": "Is the ledger keyed per tenant?", "turn": 1}])
    } else {
        json!([])
    };
    json!({"task": "t1", "lastSeq": 2, "open": open, "entries": [
        {"_tag": "ThreadMessage", "seq": 1, "task": "t1", "at": "2026-11-11T11:00:00Z",
            "thread": thread, "message": {"seq": 10, "thread": "thread-1", "turn": 1,
            "kind": "ask", "from": requester, "to": "task:t1",
            "body": "Is the ledger keyed per tenant?", "request": null, "decision": null,
            "specRevision": null, "at": "2026-11-11T11:00:00Z"}},
        {"_tag": "Decision", "seq": 2, "task": "t1", "at": "2026-11-11T11:01:00Z",
            "id": "post-1", "text": "Refunds are idempotent per request.",
            "actor": {"by": "mk", "kind": "human"}, "about": [], "thread": null},
    ]})
}

#[test]
fn the_task_room_draws_its_timeline_and_sends_the_humans_reply_to_an_open_thread() {
    let harness = Harness::new();
    let (mut runtime, _) = refunds_open(&harness, None);
    assert_eq!(
        harness.fake.asked_of("taskRoom"),
        [json!({"installation": "inst-pc", "task": "t1"})]
    );
    harness.fake.push("taskRoom", Ok(room_frame("waiting")));
    settle(&harness, &mut runtime);
    let room = said_in(&runtime, "overview-room");
    assert!(
        room.contains("Refunds are idempotent per request."),
        "{room}"
    );
    assert!(
        said_in(&runtime, "room-thread-thread-1").contains("Is the ledger keyed per tenant?"),
        "the open Thread's question"
    );
    runtime.update(|app, _| {
        app.record
            .open
            .as_mut()
            .unwrap()
            .room
            .replies
            .entry("thread-1".into())
            .or_default()
            .insert("Yes, per tenant.")
    });
    press(&mut runtime, "room-reply-thread-1");
    let asked = harness.fake.asked_of("threadReply");
    assert_eq!(asked.len(), 1);
    assert_eq!(
        (
            &asked[0]["installation"],
            &asked[0]["thread"],
            &asked[0]["answer"]
        ),
        (
            &json!("inst-pc"),
            &json!("thread-1"),
            &json!("Yes, per tenant.")
        )
    );
    assert!(asked[0]["request"].as_str().is_some_and(|r| !r.is_empty()));

    harness.fake.push("taskRoom", Ok(room_frame("answered")));
    settle(&harness, &mut runtime);
    assert!(
        node(&runtime, "room-thread-thread-1").is_none(),
        "a settled Thread is not open"
    );
}

#[test]
fn agent_questions_held_while_the_human_types_show_as_a_badge_that_lets_them_in() {
    let harness = Harness::new();
    let (mut task, _) = refunds();
    task["agents"] = json!([]);
    task["chat"] = json!({"terminal": CHAT, "harness": "claude", "model": "opus",
        "status": "idle", "held": 2});
    let (mut runtime, _) = task_open(&harness, vec![task], "card-t1-name");
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(1.0);
    assert_eq!(harness.fake.open_of("taskChatFocus"), [held_t1()]);
    assert_eq!(
        name(&runtime, "task-chat-held"),
        "2 agent questions waiting"
    );
    press(&mut runtime, "task-chat-held");
    assert_eq!(
        harness.fake.asked_of("taskChatFlush"),
        [json!({"installation": "inst-pc", "task": "t1"})]
    );

    runtime.update(|app, _| app.show_tab("overview"));
    runtime.frame(1.0);
    assert!(harness.fake.open_of("taskChatFocus").is_empty());
}

fn held_t1() -> Value {
    json!({"installation": "inst-pc", "task": "t1"})
}

fn chat_with_held(harness: &Harness<App>) -> Runtime<App> {
    let (mut task, _) = refunds();
    task["agents"] = json!([]);
    task["chat"] = json!({"terminal": CHAT, "harness": "claude", "model": "opus",
        "status": "idle", "held": 1});
    let mut runtime = task_open(harness, vec![task], "card-t1-name").0;
    runtime.poll = Some(collie_desktop_board::poll);
    runtime
}

#[test]
fn the_plan_and_chat_pane_holds_agent_questions_and_shows_the_badge() {
    let harness = Harness::new();
    let mut runtime = chat_with_held(&harness);
    runtime.update(|app, _| app.show_tab("plan"));
    runtime.frame(1.0);
    assert_eq!(harness.fake.open_of("taskChatFocus"), [held_t1()]);
    assert_eq!(name(&runtime, "task-chat-held"), "1 agent question waiting");
}

#[test]
fn a_blurred_window_or_a_dialog_over_the_chat_lets_agent_questions_in() {
    let harness = Harness::new();
    let mut runtime = chat_with_held(&harness);
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(1.0);
    assert_eq!(harness.fake.open_of("taskChatFocus"), [held_t1()]);

    runtime.window_focus(false);
    runtime.frame(1.1);
    assert!(harness.fake.open_of("taskChatFocus").is_empty(), "blurred");
    runtime.window_focus(true);
    runtime.frame(1.2);
    assert_eq!(harness.fake.open_of("taskChatFocus"), [held_t1()]);

    runtime.update(|app, _| app.nav.status_open = true);
    runtime.frame(1.3);
    assert!(harness.fake.open_of("taskChatFocus").is_empty(), "overlaid");
}

#[test]
fn a_popped_out_task_chat_holds_agent_questions_while_its_window_has_focus() {
    let harness = Harness::new();
    let mut runtime = chat_with_held(&harness);
    runtime.update(|app, _| app.show_tab("terminal"));
    runtime.frame(1.0);
    runtime.update(|app, _| {
        let side = app.focused_side();
        app.pop_out(side);
        app.show_tab("overview");
    });
    runtime.frame(1.1);
    assert!(harness.fake.open_of("taskChatFocus").is_empty());

    runtime.update(|app, _| app.popped_focus = Some(0));
    runtime.frame(1.2);
    assert_eq!(harness.fake.open_of("taskChatFocus"), [held_t1()]);

    let mut window = Runtime::new(
        App::default(),
        collie_desktop_board::shell::panes::popped,
        (900.0, 600.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    window.set_window_key(Some("pane-0"));
    std::mem::swap(&mut window.state, &mut runtime.state);
    window.frame(1.3);
    assert_eq!(name(&window, "task-chat-held"), "1 agent question waiting");
    press(&mut window, "task-chat-held");
    std::mem::swap(&mut window.state, &mut runtime.state);
    assert_eq!(harness.fake.asked_of("taskChatFlush"), [held_t1()]);
}
