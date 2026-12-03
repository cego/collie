//! A Task's Overview as the human meets it: opened from its card, read from the Task's spec,
//! its open decisions answered in place, and Back and the breadcrumb keeping the Task.

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::view;
use collie_desktop_protocol::generated::TerminalPayload;
use collie_desktop_terminal::view::Tab;
use rune::{Env, Runtime};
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
    assert!(node(&runtime, "overview-runs/overview-run-r-implement").is_some());
    assert!(node(&runtime, "overview-runs/overview-run-r-review").is_some());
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
    let crumbs = "Payments › Handle duplicate refunds";
    assert_eq!(name(&runtime, "record-breadcrumb"), crumbs);
    press(&mut runtime, "activity-p1/activity-run");
    let shown = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(shown.run, "r-implement", "the Run the entry came from");
    assert_eq!(name(&runtime, "record-breadcrumb"), crumbs);
    press(&mut runtime, "run-selector/run-r-review");
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r-review");
    assert_eq!(name(&runtime, "record-breadcrumb"), crumbs);
    press(&mut runtime, "back");
    assert_eq!(
        runtime.state.record.open.as_ref().unwrap().run,
        "r-implement"
    );
    press(&mut runtime, "back");
    assert_eq!(runtime.state.record_tab(), "overview");
    assert_eq!(name(&runtime, "record-breadcrumb"), crumbs);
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
    press(&mut runtime, "overview-agent-r-implement-build-r1");
    assert_eq!(runtime.state.record_tab(), "terminal");
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].run_id, "r-implement");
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
    assert_eq!(runtime.state.record_tab(), "artefacts");
    assert_eq!(
        name(&runtime, "record-breadcrumb"),
        "Payments › Handle duplicate refunds"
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

    press(&mut runtime, "run-selector/run-r-implement");
    harness.fake.push("runDetail", Ok(detail("r-implement")));
    settle(&harness, &mut runtime);
    harness.fake.answer("artefacts", Ok(json!({"items": []})));
    settle(&harness, &mut runtime);
    press(&mut runtime, "back");
    harness.fake.push("runDetail", Ok(detail("r-review")));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record_tab(), "artefacts");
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
