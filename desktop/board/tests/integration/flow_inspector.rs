//! The Flow Contextual Work Inspector's orchestrator rollup and matrix, child
//! micro-step drill-in, inline decisions and proposals, terminal handoff, checks, notes and
//! checkpoints, driven through Rune with a fake core.

use crate::support;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::Spot;
use collie_desktop_board::flow::model::Target;
use collie_desktop_board::shell::panes;
use collie_desktop_board::{App, view};
use collie_desktop_protocol::generated::TerminalPayload;
use collie_desktop_terminal::view::Link;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::clock::FrameAt;
use support::pane::{Queued, pane_core, typed_after, until};

const NOW: f64 = 1_794_398_400_000.0;
const RUN: &str = "r-impl";

fn task(run: &str, runs: Vec<String>, agents: Vec<Value>) -> Value {
    json!({
        "id": "t11", "name": "Stabilize the flow", "project": "content", "state": "active",
        "steps": [], "sentence": "Stabilize the flow is under way.", "age": "5m",
        "drift": null, "held": null, "heldBy": null, "decision": null, "agents": agents,
        "children": [], "mr": null, "branch": null, "disposition": null, "landed": false,
        "ended": null, "mrState": null, "planReady": false, "offer": null,
        "run": run, "runs": runs, "at": NOW - 60_000.0,
        "projectId": {"installation": "inst-pc", "id": "project-payments"}
    })
}

fn snapshot(run: &str, runs: Vec<String>, agents: Vec<Value>) -> Value {
    json!({"machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"},
    "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "tasks": [task(run, runs, agents)], "seq": 1,
        "projects": [{"installation": "inst-pc", "id": "project-payments",
            "name": "Payments", "starred": false, "archived": false, "tasks": 1.0,
            "needs": 0.0}],
    }})
}

fn node(id: &str, title: &str, kind: &str, state: &str, extra: Value, runs: Vec<Value>) -> Value {
    let mut one = json!({
        "id": id, "title": title, "kind": kind, "description": "", "role": null,
        "declared": true, "state": state, "said": null, "wait": null, "produces": null,
        "offPath": false, "place": null, "started": null, "ended": null, "attempts": [],
        "ranOn": null, "questions": [], "runs": runs
    });
    for (key, value) in extra.as_object().into_iter().flatten() {
        one[key] = value.clone();
    }
    one
}

fn micro(id: &str, label: &str, state: &str) -> Value {
    json!({"id": id, "label": label, "state": state})
}

fn change_entry(entry: &str, wave: u32, title: &str, link: Value) -> Value {
    json!({
        "id": entry, "title": title, "kind": "link", "description": "", "role": null,
        "declared": false, "state": link["state"].clone(), "said": null, "wait": null,
        "produces": null, "offPath": false, "place": null, "started": null, "ended": null,
        "attempts": [], "ranOn": null, "questions": [], "wave": wave, "link": link
    })
}

fn link(run: Option<&str>, state: &str, extra: Value) -> Value {
    let mut one = json!({"run": run, "machine": "mk-pc", "state": state, "said": null});
    for (key, value) in extra.as_object().into_iter().flatten() {
        one[key] = value.clone();
    }
    one
}

fn detail(id: &str, flow: Value) -> Value {
    detail_with(id, flow, json!({}))
}

fn detail_with(id: &str, flow: Value, extra: Value) -> Value {
    let mut one = json!({"detail": {
        "id": id, "dir": format!("/runs/{id}"), "title": "Stabilize the flow",
        "status": "running", "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0,
            "unstable": 0, "byCollie": 0}, "slices": {"done": 0, "total": 0}, "rework": 0,
            "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "tail": {"_tag": "Text", "text": "", "truncated": false}, "logStart": 1,
        "flow": flow
    }, "asOf": null, "bytes": 100});
    for (key, value) in extra.as_object().into_iter().flatten() {
        one["detail"][key] = value.clone();
    }
    one
}

fn parent_lane(run: &str, nodes: Vec<Value>) -> Value {
    json!({"lanes": [{"run": run, "workflow": "implement", "title": "Implement",
        "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
        "actions": [], "nodes": nodes}], "current": null, "release": null})
}

fn parallel_flow_with(workflow_extra: Value, rust_link_extra: Value) -> Value {
    let started = NOW - 4_200_000.0;
    let ended = NOW - 600_000.0;
    let rust_link = link(Some("r-rust"), "needs-you", {
        let mut one = json!({
            "name": "desktop-rust", "branch": "collie/desktop-rust",
            "model": "codex/gpt-5.4", "heartbeat": "Review r2 · waiting on you",
            "wait": "decision", "attention": "Keep the zero-copy pointer or add a SafeHandle?",
            "started": started, "mr": {"id": "!781", "state": "open"},
            "steps": [micro("build", "Build", "done"),
                json!({"id": "review", "label": "Review", "state": "waiting", "wait": "decision"}),
                micro("checks", "Checks", "expected")]
        });
        for (key, value) in rust_link_extra.as_object().into_iter().flatten() {
            one[key] = value.clone();
        }
        one
    });
    let changes = node(
        "changes",
        "Change runs",
        "workflow",
        "running",
        {
            let mut one = json!({"description": "Parallel Changes across two Waves"});
            for (key, value) in workflow_extra.as_object().into_iter().flatten() {
                one[key] = value.clone();
            }
            one
        },
        vec![
            change_entry(
                "c-sec",
                1,
                "security",
                link(
                    Some("r-sec"),
                    "done",
                    json!({
                        "name": "security", "branch": "collie/security",
                        "model": "claude/opus", "heartbeat": "MR !781 open · ready for approval",
                        "started": started, "ended": ended,
                        "mr": {"id": "!781", "state": "open"},
                        "steps": [micro("build", "Build", "done"),
                            micro("review", "Review", "done"), micro("checks", "Checks", "done")]
                    }),
                ),
            ),
            change_entry("c-rust", 1, "desktop-rust", rust_link),
            change_entry(
                "c-cons",
                1,
                ".--consolidation",
                link(
                    Some("r-cons"),
                    "running",
                    json!({
                        "branch": "collie/consolidation", "model": "codex/gpt-5.4",
                        "heartbeat": "Build · checking tests",
                        "steps": [micro("build", "Build", "running"),
                            micro("checks", "Checks", "expected")]
                    }),
                ),
            ),
            change_entry(
                "repo:integration",
                2,
                "integration",
                link(
                    None,
                    "expected",
                    json!({
                        "name": "integration", "branch": "collie/integration",
                        "steps": [micro("build", "Build", "expected"),
                            micro("checks", "Checks", "expected")]
                    }),
                ),
            ),
        ],
    );
    parent_lane(
        RUN,
        vec![
            node(
                "plan",
                "Plan",
                "agent",
                "done",
                json!({"started": "2026-12-18T09:00:00Z", "ended": "2026-12-18T09:10:00Z"}),
                vec![],
            ),
            changes,
            node(
                "what-next",
                "What next",
                "question",
                "expected",
                json!({}),
                vec![],
            ),
        ],
    )
}

fn parallel_flow() -> Value {
    parallel_flow_with(json!({}), json!({}))
}

fn parallel_runs() -> Value {
    let child = |id: &str, change: &str, state: &str| {
        json!({"installation": "inst-pc", "run": id, "workflow": "implement", "state": state,
            "created": "2026-12-18T09:16:00Z", "finished": null, "evidence": [],
            "unavailable": null, "parent": RUN, "wave": 1.0, "change": change})
    };
    json!({"task": "t11", "older": 0.0, "unreadable": null, "runs": [
        {"installation": "inst-pc", "run": RUN, "workflow": "implement", "state": "running",
            "created": "2026-12-18T09:10:00Z", "finished": null, "evidence": [],
            "unavailable": null},
        child("r-rust", "desktop-rust", "running"),
        child("r-sec", "security", "done"),
    ]})
}

fn linear_nodes(build_extra: Value) -> Value {
    let mut build = json!({
        "role": "implementer", "agent": "agent-1", "primary": "tell",
        "started": "2026-12-18T09:02:00Z", "log": 1
    });
    for (key, value) in build_extra.as_object().into_iter().flatten() {
        build[key] = value.clone();
    }
    parent_lane(
        "r-lin",
        vec![
            node(
                "plan",
                "Plan",
                "agent",
                "done",
                json!({"started": "2026-12-18T09:00:00Z", "ended": "2026-12-18T09:02:00Z"}),
                vec![],
            ),
            node("build", "Build", "agent", "running", build, vec![]),
            node("review", "Review", "agent", "expected", json!({}), vec![]),
        ],
    )
}

fn linear_flow() -> Value {
    linear_nodes(json!({}))
}

fn linear_runs() -> Value {
    json!({"task": "t11", "older": 0.0, "unreadable": null, "runs": [
        {"installation": "inst-pc", "run": "r-lin", "workflow": "implement", "state": "running",
            "created": "2026-12-18T09:00:00Z", "finished": null, "evidence": [],
            "unavailable": null}
    ]})
}

fn linear_agents() -> Vec<Value> {
    vec![
        json!({"name": "agent-1", "role": "implementer", "status": "working", "now": null, "run": "r-lin"}),
        json!({"name": "rust-agent", "role": "implementer", "status": "working", "now": null, "run": "r-rust"}),
    ]
}

fn context() -> Value {
    let spec = json!({"revision": 1.0, "at": "2026-12-18T09:00:00Z", "actor": "mk",
        "rationale": null, "objective": "Keep the Flow calm.", "done": "Flow is calm.",
        "text": "", "tickets": [], "source": null});
    json!({"task": "t11", "label": "Stabilize the flow", "instruction": "Keep the Flow calm.",
        "current": spec, "spec": spec, "revisions": [spec], "comparison": null,
        "activity": {"posts": [], "older": 0.0}, "decisions": [], "unresolved": []})
}

fn changes_empty() -> Value {
    json!({"task": "t11", "unresolved": [], "reviews": [], "unreadable": null, "changes": []})
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn has_state(node: &Value, wanted: &str) -> bool {
    node["states"]
        .as_array()
        .is_some_and(|states| states.iter().any(|one| one == wanted))
}

fn node_at(runtime: &Runtime<App>, path: &str) -> Option<Value> {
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

fn said_in(runtime: &Runtime<App>, path: &str) -> String {
    let found = node_at(runtime, path).unwrap_or_else(|| panic!("no {path}"));
    within(&found)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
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
    for _ in 0..3 {
        harness.settle(&mut runtime.state);
        runtime.invalidate();
        runtime.frame(1.0);
    }
}

fn key(runtime: &mut Runtime<App>, pressed: Key) {
    runtime.key(KeyEvent {
        key: pressed,
        mods: Mods::default(),
    });
    runtime.frame(1.0);
}

fn set_form_text(runtime: &mut Runtime<App>, said: &str) {
    runtime.update(|app, _| {
        if let Some(collie_desktop_board::record::Form::Text { edit, .. }) =
            app.record.open.as_mut().unwrap().form.as_mut()
        {
            *edit = rune::edit::TextEdit::new(said);
        }
    });
}

fn form_draft(runtime: &Runtime<App>) -> Option<String> {
    match runtime.state.record.open.as_ref()?.form.as_ref()? {
        collie_desktop_board::record::Form::Text { edit, .. } => Some(edit.text.clone()),
        _ => None,
    }
}

fn set_offline(runtime: &mut Runtime<App>, offline: bool) {
    runtime.update(|app, _| {
        app.machines
            .iter_mut()
            .for_each(|m| m.as_of = offline.then_some(1.0));
    });
    runtime.invalidate();
    runtime.frame(1.0);
}

fn scene(
    harness: &Harness<App>,
    open: &str,
    flow: Value,
    runs: Value,
    size: (f32, f32),
    agents: Vec<Value>,
) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    app.apply(serde_json::from_value(snapshot(open, vec![open.into()], agents)).unwrap());
    let mut runtime = Runtime::new(
        app,
        view,
        size,
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    runtime.frame(0.0);
    runtime.frame(0.016);
    press(&mut runtime, "card-t11-name");
    harness.fake.answer("taskContext", Ok(context()));
    harness.fake.answer("taskRuns", Ok(runs));
    harness.fake.answer("taskChanges", Ok(changes_empty()));
    harness.fake.push("runDetail", Ok(detail(open, flow)));
    settle(harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(harness, &mut runtime);
    runtime
}

fn spot(run: &str, node: &str) -> Spot {
    Spot {
        run: run.into(),
        node: node.into(),
    }
}

fn at_change(entry: &str, micro: Option<&str>) -> Target {
    Target::Change {
        step: spot(RUN, "changes"),
        entry: entry.into(),
        micro: micro.map(String::from),
    }
}

#[test]
fn the_workflow_orchestrator_inspector_rolls_up_matrix_feed_and_navigates() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes")))
    );
    assert!(
        node_at(&runtime, "orchestrator-attention").is_some(),
        "needs-attention rollup rendered"
    );
    let attention = said_in(&runtime, "orchestrator-attention");
    assert!(attention.contains("desktop-rust"), "{attention}");
    assert!(attention.contains("SafeHandle"), "{attention}");
    assert!(
        node_at(&runtime, "orchestrator-attention-c-rust").is_some(),
        "{attention}"
    );
    assert!(node_at(&runtime, "orchestrator-matrix").is_some());
    let matrix = said_in(&runtime, "orchestrator-matrix");
    for wanted in ["security", "desktop-rust", "needs you", "MR !781", "1h"] {
        assert!(matrix.contains(wanted), "matrix says {wanted}: {matrix}");
    }
    assert!(
        matrix.contains("Wave 1") && matrix.contains("Wave 2"),
        "matrix groups Changes by Wave: {matrix}"
    );
    assert!(
        said_in(&runtime, "orchestrator-wave-1").contains("desktop-rust"),
        "Wave 1 holds its own Changes"
    );
    assert!(
        said_in(&runtime, "orchestrator-wave-2").contains("integration")
            && !said_in(&runtime, "orchestrator-wave-2").contains("desktop-rust"),
        "Wave 2 holds only its queued Change"
    );
    assert!(
        said_in(&runtime, "orchestrator-active-c-rust").contains("Review"),
        "desktop-rust shows its active step: {}",
        said_in(&runtime, "orchestrator-active-c-rust")
    );
    assert!(
        said_in(&runtime, "orchestrator-active-c-cons").contains("Build"),
        "consolidation shows its active step"
    );
    assert!(node_at(&runtime, "orchestrator-row-c-sec").is_some());
    assert!(node_at(&runtime, "orchestrator-seg-c-rust-review").is_some());
    assert!(node_at(&runtime, "orchestrator-feed").is_some());
    let feed = said_in(&runtime, "orchestrator-feed");
    for wanted in ["desktop-rust", "MR !781", "Wave 2 waits"] {
        assert!(feed.contains(wanted), "feed says {wanted}: {feed}");
    }
    assert!(
        !feed.contains("integration › Build"),
        "unstarted queued micro-steps stay out of the feed: {feed}"
    );
    assert!(
        !feed.contains("desktop-rust › Checks"),
        "unstarted queued micro-steps stay out of the feed: {feed}"
    );
    let inspector = said_in(&runtime, "inspector");
    assert!(
        !inspector.contains(".--"),
        "raw worktree slugs never leak in the orchestrator: {inspector}"
    );
    assert!(
        node_at(&runtime, "inspector-entries").is_none(),
        "the matrix replaces the duplicate Runs list on the orchestrator"
    );
    assert!(
        node_at(&runtime, "inspector-log").is_none(),
        "no empty single-line log box replaces the orchestrator"
    );
    press(&mut runtime, "inspector-note");
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "form-text").is_some(),
        "the orchestrator renders its open form"
    );
    press(&mut runtime, "form-cancel");
    settle(&harness, &mut runtime);

    press(&mut runtime, "orchestrator-seg-c-rust-review");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review"))),
        "a matrix segment selects its micro-step"
    );
    press(&mut runtime, "inspector-crumb-0");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes"))),
        "the parent crumb returns to the orchestrator"
    );
    assert!(node_at(&runtime, "orchestrator-matrix").is_some());

    press(&mut runtime, "orchestrator-row-c-sec");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-sec", None)),
        "a matrix row selects its Change"
    );
}

#[test]
fn orchestrator_attention_uses_projected_state_and_phase_title() {
    let harness = Harness::new();
    let mut flow = parallel_flow();
    flow["lanes"][0]["nodes"][1]["title"] = json!("Orchestrated changes");
    let changes = flow["lanes"][0]["nodes"][1]["runs"]
        .as_array_mut()
        .expect("changes");
    changes[0]["link"]["state"] = json!("needs-you");
    changes[1]["link"]["state"] = json!("failed");
    changes[1]["link"]["wait"] = json!(null);
    changes[1]["link"]["steps"] = json!([micro("build", "Build", "failed")]);
    let mut runtime = scene(
        &harness,
        RUN,
        flow,
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    let work = node_at(&runtime, "inspector-work").expect("inspector work");
    assert_eq!(work["name"], "Orchestrated changes");
    let fill = |key: &str| {
        runtime
            .elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("no {key}"))
            .fill
    };
    let failed = fill("orchestrator-attention-c-rust");
    let needs_you = fill("orchestrator-attention-c-sec");
    assert_ne!(
        failed, needs_you,
        "a failed attention row uses the failed projection's tone"
    );
}

fn child_detail() -> Value {
    let flow = json!({"lanes": [{"run": "r-rust", "workflow": "implement", "title": "Implement",
        "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
        "actions": [], "nodes": [
            node("build", "Build", "agent", "done", json!({"log": 1}), vec![]),
            node("review", "Review", "agent", "running", json!({
                "role": "reviewer", "agent": "rust-agent", "log": 2,
                "started": "2026-12-18T09:16:00Z",
                "notes": [
                    {"id": "cn1", "by": "mk", "at": "2026-12-18T09:17:00Z",
                        "text": "Check the boundary", "read": null},
                    {"id": "cn2", "by": "mk", "at": "2026-12-18T09:18:00Z",
                        "text": "Already delivered", "read": "2026-12-18T09:19:00Z"}
                ]
            }), vec![]),
            node("checks", "Checks", "check", "expected", json!({}), vec![])
        ]}], "current": {"run": "r-rust", "node": "review"}});
    let check = |id: &str, name: &str, result: &str, exit: i64, seconds: f64, place: Value| {
        json!({"id": id, "name": name, "step": "review", "place": place,
            "result": result, "expect": "pass", "exit": exit, "seconds": seconds,
            "at": "2026-12-18T09:20:00Z", "by": "agent"})
    };
    detail_with(
        "r-rust",
        flow,
        json!({
            "revision": {"epoch": "e1", "seq": 9.0},
            "tail": {"_tag": "Text", "text": "building\nreviewing code\nreview done\n", "truncated": false},
            "logStart": 1,
            "verifications": [
                check("v-fail", "cargo test", "fail", 1, 12.5, json!(null)),
                check("v-slice", "slice check", "pass", 0, 2.0,
                    json!({"item": "slice-a", "items": ["slice-a", "slice-b"]})),
                check("v-round", "round check", "pass", 0, 4.0,
                    json!({"round": 1, "of": 2}))
            ],
            "outputs": [{"step": "review", "where": "report.md", "state": "recorded", "text": "Review notes"}]
        }),
    )
}

#[test]
fn child_attach_is_disabled_until_child_detail_and_revision_are_known() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    runtime.update(|app, _| app.select(at_change("c-rust", Some("review"))));
    runtime.invalidate();
    runtime.frame(1.0);
    let summary = node_at(&runtime, "inspector-note").expect("child summary Attach");
    assert!(
        has_state(&summary, "disabled"),
        "Attach waits for the child detail and revision: {summary:#}"
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    let ready = node_at(&runtime, "inspector-note").expect("child detail Attach");
    assert!(
        !has_state(&ready, "disabled"),
        "Attach enabled once detail and revision are known: {ready:#}"
    );
}

#[test]
fn a_child_micro_step_keeps_the_graph_breadcrumbs_and_hydrates_checks_slices_rounds_outputs_and_log()
 {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    assert!(
        node_at(&runtime, "flow-graph").is_some(),
        "graph stays mounted"
    );
    let graph = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("flow-graph"))
        .unwrap()
        .rect;
    let inspector = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("inspector"))
        .unwrap()
        .rect;
    assert!(
        graph[0] + graph[2] <= inspector[0] + 1.0,
        "{graph:?} {inspector:?}"
    );
    let crumbs = said_in(&runtime, "inspector");
    for wanted in ["Change runs", "Wave 1", "desktop-rust", "Review"] {
        assert!(crumbs.contains(wanted), "crumb says {wanted}: {crumbs}");
    }
    assert!(node_at(&runtime, "inspector-crumb-0").is_some());

    for key in [
        "part-checks",
        "part-slices",
        "part-rounds",
        "part-outputs",
        "part-log",
    ] {
        assert!(node_at(&runtime, key).is_some(), "missing child part {key}");
    }
    assert!(said_in(&runtime, "part-checks").contains("Checks · 3"));
    press(&mut runtime, "part-checks");
    settle(&harness, &mut runtime);
    let checks_tab = node_at(&runtime, "part-checks").expect("checks tab");
    assert_eq!(checks_tab["role"], "tab", "{checks_tab:#}");
    assert!(
        has_state(&checks_tab, "selected"),
        "the selected part is marked as a selected tab: {checks_tab:#}"
    );
    assert_eq!(
        node_at(&runtime, "inspector-parts").unwrap()["role"],
        "tab-list"
    );
    let row = said_in(&runtime, "check-v-fail");
    assert!(row.contains("cargo test"), "{row}");
    assert!(row.contains("12s"), "duration shown: {row}");
    press(&mut runtime, "check-v-fail");
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("runFile");
    assert!(
        asked
            .iter()
            .any(|p| p["runId"] == "r-rust" && p["ref"] == "verification:v-fail"),
        "child check output read from the child run: {asked:?}"
    );
    harness.fake.answer(
        "runFile",
        Ok(json!({"ref": "verification:v-fail", "encoding": "utf8",
            "content": "boom trace", "size": 10})),
    );
    settle(&harness, &mut runtime);
    assert!(said_in(&runtime, "check-v-fail-box").contains("boom trace"));

    press(&mut runtime, "part-slices");
    settle(&harness, &mut runtime);
    let slices = said_in(&runtime, "inspector-work");
    assert!(
        slices.contains("slice-a") && slices.contains("slice-b"),
        "{slices}"
    );

    press(&mut runtime, "part-rounds");
    settle(&harness, &mut runtime);
    let rounds = said_in(&runtime, "inspector-work");
    assert!(
        rounds.contains("Round 1") && rounds.contains("of 2"),
        "{rounds}"
    );

    press(&mut runtime, "part-outputs");
    settle(&harness, &mut runtime);
    let outputs = said_in(&runtime, "inspector-work");
    assert!(outputs.contains("report.md"), "{outputs}");
    assert!(outputs.contains("MR !781"), "{outputs}");
    assert!(
        outputs.contains("open"),
        "MR state wording shown: {outputs}"
    );
    assert!(
        !outputs.contains("Open"),
        "MR state not Debug text: {outputs}"
    );

    press(&mut runtime, "part-log");
    settle(&harness, &mut runtime);
    let log = said_in(&runtime, "inspector-work");
    assert!(log.contains("reviewing code"), "{log}");

    let notes = said_in(&runtime, "inspector-notes");
    assert!(notes.contains("Check the boundary"), "{notes}");
    assert!(notes.contains("pending"), "{notes}");
    assert!(notes.contains("delivered"), "{notes}");
    press(&mut runtime, "note-edit-cn1");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-text").is_some());
    runtime.update(|app, _| {
        if let Some(collie_desktop_board::record::Form::Text { edit, .. }) =
            app.record.open.as_mut().unwrap().form.as_mut()
        {
            *edit = rune::edit::TextEdit::new("Child edited note");
        }
    });
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-rust", "note": "cn1"})
    );
    harness.fake.answer("act", Ok(json!("Withdrawn.")));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Deliver", "runId": "r-rust", "step": "review",
            "text": "Child edited note", "shown": {"epoch": "e1", "seq": 9.0}})
    );
    harness.fake.answer("act", Ok(json!("Delivered.")));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "note-edit-cn2").is_none(),
        "a delivered note offers no Edit"
    );
    assert!(
        node_at(&runtime, "note-withdraw-cn2").is_none(),
        "a delivered note offers no Withdraw"
    );

    press(&mut runtime, "inspector-crumb-0");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes"))),
        "the parent breadcrumb returns to the orchestrator"
    );
    assert!(node_at(&runtime, "orchestrator-attention").is_some());
}

#[test]
fn open_decisions_and_proposals_on_parent_and_child_are_answered_inline() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-parent", "name": "Which way?", "open": true,
            "text": "Which way?", "asked": "2026-12-18T09:02:00Z",
            "options": [{"id": "left", "title": "Left", "subtitle": "Keep it simple",
                    "detail": "Leaves the edge case for later"},
                {"id": "right", "title": "Right", "recommended": true}]}],
        "proposal": {"kind": "proposal", "id": "p-parent", "hash": "h-parent",
            "text": "Ship the parent change?", "actions": [{"text": "Confirm", "allowed": true}]}
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "decision-option-left").is_some());
    assert!(node_at(&runtime, "proposal-confirm").is_some());
    let card = said_in(&runtime, "decision-inline");
    assert!(
        card.contains("Keep it simple") && card.contains("Leaves the edge case for later"),
        "options show their subtitle and detail: {card}"
    );
    assert!(
        has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "Submit waits for a choice"
    );
    press(&mut runtime, "decision-option-left");
    runtime.frame(1.0);
    assert!(
        !has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "Submit opens once a choice is made"
    );
    press(&mut runtime, "decision-submit");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Answer", "runId": "r-lin", "decision": "q-parent", "value": "left"})
    );
    harness.fake.answer("act", Ok(json!("Answered.")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "proposal-confirm");
    settle(&harness, &mut runtime);
    press(&mut runtime, "proposal-decline");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Confirm", "proposal": "p-parent", "hash": "h-parent"})
    );
    assert_eq!(
        acts[2]["action"],
        json!({"_tag": "Decline", "proposal": "p-parent", "hash": "h-parent"})
    );

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    let child = detail_with(
        "r-rust",
        json!({"lanes": [{"run": "r-rust", "workflow": "implement", "title": "Implement",
            "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
            "actions": [], "nodes": [
                node("review", "Review", "agent", "needs-you", json!({
                    "primary": "answer", "wait": "proposal",
                    "questions": [{"id": "q-child", "name": "Safe handle?", "open": true,
                        "text": "Safe handle?", "options": [{"id": "safe", "title": "SafeHandle"}]}],
                    "proposal": {"kind": "proposal", "id": "p-child", "hash": "h-child",
                        "text": "Merge the child?", "actions": [{"text": "Confirm", "allowed": true}]}
                }), vec![])
            ]}], "current": {"run": "r-rust", "node": "review"}}),
        json!({"revision": {"epoch": "e1", "seq": 9.0}}),
    );
    harness.fake.push_to("runDetail", "r-rust", Ok(child));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    assert!(node_at(&runtime, "decision-option-safe").is_some());
    press(&mut runtime, "decision-option-safe");
    runtime.frame(1.0);
    press(&mut runtime, "decision-submit");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Answer", "runId": "r-rust", "decision": "q-child", "value": "safe"})
    );
    harness.fake.answer("act", Ok(json!("Answered.")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "proposal-decline");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Decline", "proposal": "p-child", "hash": "h-child"})
    );
}

type Asked = Arc<Mutex<Vec<TerminalPayload>>>;

#[test]
fn parent_and_child_terminal_tell_chat_handoff_and_key_suppression() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        linear_flow(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    assert!(
        harness.fake.asked_of("setSettings").is_empty(),
        "showing Flow must not override the closed-chat preference"
    );
    assert!(!runtime.state.nav.chat.is_open());
    assert!(node_at(&runtime, "inspector-tell").is_some());
    assert!(node_at(&runtime, "tell-input").is_some());
    assert!(node_at(&runtime, "inspector-terminal").is_some());
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
    press(&mut runtime, "tell-input");
    runtime.frame(1.0);
    key(&mut runtime, Key::Text("look".into()));
    for suppressed in ["1", "2", "3", "4", "5", "j", "k"] {
        key(&mut runtime, Key::Text(suppressed.into()));
    }
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("r-lin", "build"))),
        "1-5 and j/k stay in Tell"
    );
    press(&mut runtime, "tell-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "agent": "agent-1",
            "text": "look12345jk", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Delivered.")));
    settle(&harness, &mut runtime);

    press(&mut runtime, "discuss-in-flock");
    settle(&harness, &mut runtime);
    assert!(
        runtime.state.nav.chat.is_open(),
        "chat opens for the discussion"
    );
    let scope = runtime.state.chat.scope.as_ref().expect("task scope");
    assert_eq!(scope.installation, "inst-pc");
    assert_eq!(scope.id, "t11");
    let about = runtime
        .state
        .chat
        .about
        .as_ref()
        .expect("breadcrumb context");
    assert!(about.name.contains("Build"), "{}", about.name);
    assert_eq!(
        harness.fake.asked_of("setSettings"),
        [json!({"chatOpen": true})]
    );

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    assert!(node_at(&runtime, "inspector-tell").is_some());
    press(&mut runtime, "tell-input");
    runtime.frame(1.0);
    key(&mut runtime, Key::Text("child tell".into()));
    press(&mut runtime, "tell-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Deliver", "runId": "r-rust", "agent": "rust-agent",
            "text": "child tell", "shown": {"epoch": "e1", "seq": 9.0}})
    );
    harness.fake.answer("act", Ok(json!("Delivered.")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "discuss-in-flock");
    settle(&harness, &mut runtime);
    let about = runtime
        .state
        .chat
        .about
        .as_ref()
        .expect("child breadcrumb context");
    assert_eq!(about.name, "Change runs › Wave 1 › desktop-rust › Review");
    assert_eq!(about.task, "t11");
    assert_eq!(about.run, "r-rust");
    assert!(runtime.state.nav.chat.is_open());
}

#[test]
fn a_child_terminal_attaches_its_runs_agent_and_keeps_shortcuts_when_focused() {
    let harness = Harness::new();
    let (client, typed) = pane_core();
    let queued: Queued = Arc::default();
    let into = queued.clone();
    let post: collie_desktop_board::calls::Post<App> =
        Arc::new(move |change| into.lock().unwrap().push(change));
    let asked: Asked = Arc::default();
    let go = asked.clone();
    let opener = panes::opener(client, post);
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.apply(serde_json::from_value(snapshot(RUN, vec![RUN.into()], linear_agents())).unwrap());
    app.go_to = Some(Box::new(move |payload, machine, opened| {
        let tab = opener(payload.clone(), machine, opened);
        go.lock().unwrap().push(payload);
        tab
    }));
    let mut runtime = Runtime::new(
        app,
        view,
        (1600.0, 1000.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    runtime.frame(0.0);
    runtime.frame(0.016);
    press(&mut runtime, "card-t11-name");
    harness.fake.answer("taskContext", Ok(context()));
    harness.fake.answer("taskRuns", Ok(parallel_runs()));
    harness.fake.answer("taskChanges", Ok(changes_empty()));
    harness
        .fake
        .push("runDetail", Ok(detail(RUN, parallel_flow())));
    settle(&harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(&harness, &mut runtime);
    let child = detail_with(
        "r-rust",
        json!({"lanes": [{"run": "r-rust", "workflow": "implement", "title": "Implement",
            "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
            "actions": [], "nodes": [
                node("review", "Review", "agent", "running", json!({
                    "agent": "rust-agent", "log": 1
                }), vec![])
            ]}], "current": {"run": "r-rust", "node": "review"}}),
        json!({}),
    );
    harness.fake.push_to("runDetail", "r-rust", Ok(child));
    settle(&harness, &mut runtime);
    until(&mut runtime, &queued, |app| {
        app.step.as_ref().is_some_and(|t| {
            t.agent.as_deref() == Some("rust-agent")
                && t.link() == Link::Live
                && t.frame().line(0).starts_with('$')
        })
    });
    let panes = asked.lock().unwrap();
    let child_pane = panes
        .iter()
        .find(|p| p.agent.as_deref() == Some("rust-agent"))
        .expect("child agent's pane asked for");
    assert_eq!(child_pane.run_id.as_deref(), Some("r-rust"));
    drop(panes);
    let grid = support::path_of(&runtime, "inspector/terminal-grid").expect("child pane");
    let mut at = 10.0;
    support::tap(&mut runtime, &grid, &mut at);
    for pressed in ["1", "j", "k", "5"] {
        runtime.key(KeyEvent {
            key: Key::Text(pressed.into()),
            mods: Mods::default(),
        });
        runtime.frame_at(at);
    }
    assert_eq!(
        typed_after(&typed, 0).concat(),
        "1jk5",
        "shortcut keys reach the focused terminal"
    );
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
}

#[test]
fn checks_duration_pause_checkpoints_and_notes_pending_delivered() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "tell",
        "actions": ["pause", "note", "retry-noted"],
        "pauseTarget": "review",
        "why": "Tests failed",
        "notes": [
            {"id": "n1", "by": "mk", "at": "2026-12-18T09:03:00Z",
                "text": "Use fixtures", "read": null},
            {"id": "n2", "by": "mk", "at": "2026-12-18T09:04:00Z",
                "text": "Already seen", "read": "2026-12-18T09:05:00Z"}
        ]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    let notes = said_in(&runtime, "inspector-notes");
    assert!(notes.contains("Use fixtures"), "{notes}");
    assert!(notes.contains("pending"), "{notes}");
    assert!(notes.contains("delivered"), "{notes}");
    assert!(node_at(&runtime, "inspector-note").is_some());
    let action = node_at(&runtime, "action-pause-before-review").expect("pause before queued Step");
    assert!(
        action["name"]
            .as_str()
            .unwrap()
            .contains("Pause before Review"),
        "{action:#}"
    );

    press(&mut runtime, "inspector-note");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-text").is_some());
    runtime.update(|app, _| {
        if let Some(collie_desktop_board::record::Form::Text { edit, .. }) =
            app.record.open.as_mut().unwrap().form.as_mut()
        {
            *edit = rune::edit::TextEdit::new("New steering note");
        }
    });
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "step": "build",
            "text": "New steering note", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Noted.")));
    settle(&harness, &mut runtime);

    press(&mut runtime, "note-edit-n1");
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        if let Some(collie_desktop_board::record::Form::Text { edit, .. }) =
            app.record.open.as_mut().unwrap().form.as_mut()
        {
            *edit = rune::edit::TextEdit::new("Edited rollout");
        }
    });
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-lin", "note": "n1"})
    );
    harness.fake.answer("act", Ok(json!("Withdrawn.")));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[2]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "step": "build",
            "text": "Edited rollout", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Noted.")));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "note-edit-n2").is_none(),
        "a delivered note offers no Edit"
    );
    assert!(
        node_at(&runtime, "note-withdraw-n2").is_none(),
        "a delivered note offers no Withdraw"
    );

    press(&mut runtime, "action-pause-before-review");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[3]["action"],
        json!({"_tag": "Control", "runId": "r-lin", "control": "hold", "set": true,
            "before": "review", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Pause armed.")));
    settle(&harness, &mut runtime);
    let mut paused = flow.clone();
    paused["lanes"][0]["nodes"][2]["pause"] = json!({"by": "mk", "at": "2026-12-18T09:05:00Z"});
    harness.fake.push("runDetail", Ok(detail("r-lin", paused)));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "flow-pause-r-lin-review").is_some(),
        "armed pause marks the queued Step on the graph"
    );

    let harness = Harness::new();
    let paused_wave = json!({"actions": ["pause"], "pauseTarget": "changes"});
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow_with(paused_wave, json!({"agent": "rust-agent"})),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    let wave = node_at(&runtime, "action-pause-before-wave-2").expect("pause before Wave 2");
    assert_eq!(wave["name"], "Pause before Wave 2");
    press(&mut runtime, "action-pause-before-wave-2");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": true,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Pause armed.")));
    settle(&harness, &mut runtime);
    let paused = parallel_flow_with(
        json!({"actions": ["pause"], "pauseTarget": "changes",
            "pause": {"by": "mk", "at": "2026-12-18T09:05:00Z"}}),
        json!({"agent": "rust-agent"}),
    );
    harness.fake.push("runDetail", Ok(detail(RUN, paused)));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "flow-pause-wave-r-impl-changes-2").is_some(),
        "armed Wave checkpoint badge appears on the graph"
    );
    press(&mut runtime, "action-don-t-pause");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": false,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
}

#[test]
fn recovery_actions_from_the_host_are_surfaced_in_the_inspector() {
    let harness = Harness::new();
    let mut flow = linear_nodes(json!({
        "state": "failed",
        "primary": "retry",
        "actions": ["pause", "note", "retry-noted"],
        "pauseTarget": "review",
        "why": "Tests failed"
    }));
    flow["lanes"][0]["actions"] = json!(["hold", "stop", "resume"]);
    flow["lanes"][0]["nodes"][1]["state"] = json!("failed");
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "action-retry-build").is_some());
    assert!(node_at(&runtime, "action-pause-before-review").is_some());
    assert!(node_at(&runtime, "action-note-for-build").is_some());
    assert!(node_at(&runtime, "lane-hold-run").is_some());
    assert!(node_at(&runtime, "lane-stop-run").is_some());
    assert!(node_at(&runtime, "lane-resume").is_some());
    press(&mut runtime, "lane-hold-run");
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("act")[0]["action"],
        json!({"_tag": "Control", "runId": "r-lin", "control": "hold", "set": true,
            "shown": {"epoch": "e1", "seq": 7.0}})
    );
}

#[test]
fn a_queued_change_inspector_keeps_breadcrumbs_summary_and_micro_steps() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    runtime.update(|app, _| app.select(at_change("repo:integration", None)));
    runtime.invalidate();
    runtime.frame(1.0);
    let inspector = said_in(&runtime, "inspector");
    for wanted in [
        "Change runs",
        "Wave 2",
        "integration",
        "Change run · queued",
        "collie/integration",
        "Build",
        "Checks",
    ] {
        assert!(
            inspector.contains(wanted),
            "queued Change inspector says {wanted}: {inspector}"
        );
    }
    assert!(node_at(&runtime, "inspector-title").is_some());
    assert!(node_at(&runtime, "inspector-micro-build").is_some());
    assert!(node_at(&runtime, "inspector-micro-checks").is_some());
    assert!(node_at(&runtime, "inspector-tell").is_none());
    press(&mut runtime, "inspector-micro-checks");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("repo:integration", Some("checks")))
    );
    assert!(
        node_at(&runtime, "inspector").is_some(),
        "a queued Change's micro-step keeps the Inspector mounted"
    );
    assert!(said_in(&runtime, "inspector").contains("Checks"));
}

#[test]
fn the_live_wave_feed_is_chronological_includes_checks_and_hides_unstarted_work() {
    let harness = Harness::new();
    let mut flow = parallel_flow();
    let at = |iso: &str| collie_desktop_board::record::when::epoch_ms(iso).unwrap();
    flow["lanes"][0]["nodes"][1]["started"] = json!("2026-12-18T09:15:00Z");
    flow["lanes"][0]["nodes"][1]["runs"][1]["link"]["started"] = json!(at("2026-12-18T09:16:00Z"));
    flow["lanes"][0]["nodes"][1]["runs"][1]["link"]["steps"][0]["started"] =
        json!(at("2026-12-18T09:16:00Z"));
    flow["lanes"][0]["nodes"][1]["runs"][1]["link"]["steps"][0]["ended"] =
        json!(at("2026-12-18T09:24:00Z"));
    flow["lanes"][0]["nodes"][1]["runs"][1]["link"]["steps"][1]["started"] =
        json!(at("2026-12-18T09:25:00Z"));
    flow["lanes"][0]["nodes"][1]["runs"][2]["link"]["started"] = json!(at("2026-12-18T09:17:00Z"));
    flow["lanes"][0]["nodes"][1]["runs"][0]["link"]["started"] = json!(at("2026-12-18T09:16:05Z"));
    flow["lanes"][0]["nodes"][1]["runs"][0]["link"]["ended"] = json!(at("2026-12-18T09:50:00Z"));
    let mut runtime = scene(
        &harness,
        RUN,
        flow.clone(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            RUN,
            flow,
            json!({"verifications": [{
                "id": "v-parent", "name": "cargo test", "step": "changes", "place": null,
                "result": "pass", "expect": "pass", "exit": 0, "seconds": 3.0,
                "at": "2026-12-18T09:20:00Z", "by": "collie"
            }]}),
        )),
    );
    settle(&harness, &mut runtime);
    let feed = said_in(&runtime, "orchestrator-feed");
    let pos = |said: &str| {
        feed.find(said)
            .unwrap_or_else(|| panic!("feed misses {said}: {feed}"))
    };
    let order = [
        "Change runs started",
        "desktop-rust started",
        "consolidation started",
        "check cargo test",
        "desktop-rust › Build",
        "security finished",
        "desktop-rust › Review",
    ];
    for pair in order.windows(2) {
        assert!(
            pos(pair[0]) < pos(pair[1]),
            "{} comes after {} in the feed: {feed}",
            pair[0],
            pair[1]
        );
    }
    assert!(
        !feed.contains("integration › Build") && !feed.contains("integration › Checks"),
        "queued micro-steps stay out of the feed: {feed}"
    );
    assert!(
        !feed.contains("desktop-rust › Checks"),
        "queued micro-steps stay out of the feed: {feed}"
    );
}

#[test]
fn running_micro_steps_use_started_time_and_undated_failures_sort_last() {
    let harness = Harness::new();
    let at = |iso: &str| collie_desktop_board::record::when::epoch_ms(iso).unwrap();
    let mut flow = parallel_flow();
    flow["lanes"][0]["nodes"][1]["runs"][0]["link"]["checks"] = json!([
        {"id": "c-gate", "name": "gate", "state": "done",
         "at": at("2026-12-18T09:19:00Z")}
    ]);
    let consolidation = &mut flow["lanes"][0]["nodes"][1]["runs"][2]["link"];
    consolidation["steps"][0]["started"] = json!(at("2026-12-18T09:18:00Z"));
    consolidation["steps"].as_array_mut().unwrap().push(json!({
        "id": "deploy",
        "label": "Deploy",
        "state": "failed",
        "started": at("2026-12-18T09:17:00Z")
    }));
    let mut runtime = scene(
        &harness,
        RUN,
        flow,
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    let feed = said_in(&runtime, "orchestrator-feed");
    let pos = |said: &str| {
        feed.find(said)
            .unwrap_or_else(|| panic!("feed misses {said}: {feed}"))
    };
    let running = pos("consolidation › Build · running");
    let check = pos("security check gate · pass");
    let failed = pos("consolidation › Deploy · failed");
    assert!(
        running < check,
        "a running micro-step sorts by its start before a later check: {feed}"
    );
    assert!(
        check < failed,
        "a failed micro-step without a current failure time stays undated after dated events: {feed}"
    );
}

#[test]
fn tell_appears_only_on_an_active_agent_step() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        linear_flow(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("r-lin", "build")))
    );
    assert!(node_at(&runtime, "tell-input").is_some());
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
    press(&mut runtime, "flow-r-lin-plan");
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "tell-input").is_none(),
        "a finished Step without an agent offers no Tell"
    );
    assert!(
        node_at(&runtime, "inspector-tell").is_none(),
        "a finished Step offers no Tell controls"
    );
    assert!(
        node_at(&runtime, "part-terminal").is_none(),
        "a finished Step does not borrow another agent's terminal"
    );
    press(&mut runtime, "flow-r-lin-review");
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "tell-input").is_none(),
        "a queued Step offers no Tell"
    );
    assert!(
        node_at(&runtime, "part-terminal").is_none(),
        "a queued Step does not borrow another agent's terminal"
    );

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "inspector-tell").is_none(),
        "a workflow fan-out Step has no active agent to Tell"
    );
}

#[test]
fn flow_shortcuts_keep_working_while_the_inspector_has_focus() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    press(&mut runtime, "part-slices");
    settle(&harness, &mut runtime);
    assert!(said_in(&runtime, "inspector-work").contains("slice-a"));
    key(&mut runtime, Key::Text("4".into()));
    runtime.frame(1.0);
    assert!(
        said_in(&runtime, "inspector-work").contains("Round 1"),
        "4 switches sub-views while the Inspector is focused: {}",
        said_in(&runtime, "inspector-work")
    );
    key(&mut runtime, Key::Text("3".into()));
    runtime.frame(1.0);
    assert!(said_in(&runtime, "inspector-work").contains("slice-a"));
    key(&mut runtime, Key::Text("j".into()));
    runtime.frame(1.0);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-cons", None)),
        "j moves to the next Change while the Inspector is focused"
    );

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    press(&mut runtime, "part-slices");
    settle(&harness, &mut runtime);
    key(&mut runtime, Key::Text("k".into()));
    runtime.frame(1.0);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-sec", None)),
        "k moves to the previous Change while the Inspector is focused"
    );
}

#[test]
fn a_free_text_decision_answers_inline_and_submit_waits_for_words() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-free", "name": "What next?", "open": true,
            "text": "What next?", "asked": "2026-12-18T09:02:00Z", "options": []}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "decision-text").is_some(),
        "a decision without options accepts words"
    );
    assert!(
        has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "Submit waits for words"
    );
    press(&mut runtime, "decision-text");
    runtime.frame(1.0);
    key(&mut runtime, Key::Text("Ship it".into()));
    runtime.frame(1.0);
    assert!(
        !has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "Submit opens once words are typed"
    );
    press(&mut runtime, "decision-submit");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Answer", "runId": "r-lin", "decision": "q-free", "value": "Ship it"})
    );
}

#[test]
fn a_read_only_run_hides_inline_decisions_and_proposals() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-ro", "name": "Which way?", "open": true,
            "text": "Which way?", "asked": "2026-12-18T09:02:00Z",
            "options": [{"id": "left", "title": "Left"}]}],
        "proposal": {"kind": "proposal", "id": "p-ro", "hash": "h-ro",
            "text": "Ship it?", "actions": [{"text": "Confirm", "allowed": true}]}
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "decision-option-left").is_some());
    assert!(node_at(&runtime, "proposal-confirm").is_some());
    runtime.update(|app, _| app.flow_return = Some("r-old".into()));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(
        node_at(&runtime, "decision-inline").is_none(),
        "a historical Run offers no inline decision"
    );
    assert!(
        node_at(&runtime, "proposal-inline").is_none(),
        "a historical Run offers no proposal actions"
    );
    assert!(node_at(&runtime, "inspector-tell").is_none());
}

#[test]
fn an_older_hosts_verification_without_seconds_decodes_and_renders() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({}));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            "r-lin",
            flow,
            json!({"verifications": [{
                "id": "v-old", "name": "legacy check", "step": "build", "place": null,
                "result": "pass", "expect": "pass", "exit": 0,
                "at": "2026-12-18T09:03:00Z", "by": "agent"
            }]}),
        )),
    );
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "part-checks").is_some());
    press(&mut runtime, "part-checks");
    settle(&harness, &mut runtime);
    let row = node_at(&runtime, "check-v-old").expect("legacy check row");
    assert!(
        row["name"].as_str().unwrap().contains("legacy check"),
        "{row:#}"
    );
}

#[test]
fn r3_feed_uses_explicit_heartbeat_attention_mr_times_and_child_checks() {
    let harness = Harness::new();
    let at = |iso: &str| collie_desktop_board::record::when::epoch_ms(iso).unwrap();
    let mut flow = parallel_flow();
    flow["lanes"][0]["nodes"][1]["started"] = json!("2026-12-18T09:15:00Z");
    let changes = &mut flow["lanes"][0]["nodes"][1]["runs"];
    let security = &mut changes[0]["link"];
    security["started"] = json!(at("2026-12-18T09:16:00Z"));
    security["ended"] = json!(at("2026-12-18T09:40:00Z"));
    security["mr"] = json!({"id": "!999", "state": "open", "at": at("2026-12-18T09:35:00Z")});
    security["checks"] = json!([
        {"id": "c-pass", "name": "cargo test", "state": "done", "at": at("2026-12-18T09:17:00Z")},
        {"id": "c-unstable", "name": "lint", "state": "needs-you", "at": at("2026-12-18T09:18:00Z")},
        {"id": "c-fail", "name": "build", "state": "failed", "at": at("2026-12-18T09:19:00Z")}
    ]);
    let rust = &mut changes[1]["link"];
    rust["started"] = json!(at("2026-12-18T09:16:05Z"));
    rust["heartbeatAt"] = json!(at("2026-12-18T09:26:00Z"));
    rust["attentionAt"] = json!(at("2026-12-18T09:27:00Z"));
    rust["mr"]["at"] = json!(at("2026-12-18T09:28:00Z"));
    rust["steps"][0]["started"] = json!(at("2026-12-18T09:16:05Z"));
    rust["steps"][0]["ended"] = json!(at("2026-12-18T09:24:00Z"));
    rust["steps"][1]["started"] = json!(at("2026-12-18T09:25:00Z"));
    changes[2]["link"]["started"] = json!(at("2026-12-18T09:16:20Z"));
    let mut runtime = scene(
        &harness,
        RUN,
        flow,
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    let feed = said_in(&runtime, "orchestrator-feed");
    let pos = |said: &str| {
        feed.find(said)
            .unwrap_or_else(|| panic!("feed misses {said}: {feed}"))
    };
    let order = [
        "Change runs started",
        "security started",
        "desktop-rust started",
        "consolidation started",
        "security check cargo test · pass",
        "security check lint · unstable",
        "security check build · fail",
        "desktop-rust › Build",
        "desktop-rust · Review r2 · waiting on you",
        "desktop-rust · Keep the zero-copy pointer or add a SafeHandle?",
        "MR !781 open",
        "MR !999 open",
        "security finished",
        "desktop-rust › Review",
    ];
    for pair in order.windows(2) {
        assert!(
            pos(pair[0]) < pos(pair[1]),
            "{} comes after {} in the feed: {feed}",
            pair[0],
            pair[1]
        );
    }
}

#[test]
fn r3_replacement_question_clears_previous_decision_drafts() {
    let harness = Harness::new();
    let flow_a = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-a", "name": "First?", "open": true,
            "text": "First?", "asked": "2026-12-18T09:02:00Z",
            "options": [{"id": "left", "title": "Left"}]}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow_a,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "decision-option-left");
    runtime.frame(1.0);
    let flow_b = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-b", "name": "Second?", "open": true,
            "text": "Second?", "asked": "2026-12-18T09:03:00Z",
            "options": [{"id": "alpha", "title": "Alpha"}]}]
    }));
    harness.fake.push("runDetail", Ok(detail("r-lin", flow_b)));
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "decision-option-alpha").is_some());
    assert!(
        has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "the old option is not submitted under the new question"
    );
    press(&mut runtime, "decision-option-alpha");
    runtime.frame(1.0);
    press(&mut runtime, "decision-submit");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Answer", "runId": "r-lin", "decision": "q-b", "value": "alpha"})
    );

    let harness = Harness::new();
    let free_a = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-free-a", "name": "First?", "open": true,
            "text": "First?", "asked": "2026-12-18T09:02:00Z", "options": []}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        free_a,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "decision-text");
    key(&mut runtime, Key::Text("old words".into()));
    let free_b = linear_nodes(json!({
        "primary": "answer",
        "questions": [{"id": "q-free-b", "name": "Second?", "open": true,
            "text": "Second?", "asked": "2026-12-18T09:03:00Z", "options": []}]
    }));
    harness.fake.push("runDetail", Ok(detail("r-lin", free_b)));
    settle(&harness, &mut runtime);
    assert!(
        has_state(&node_at(&runtime, "decision-submit").unwrap(), "disabled"),
        "typed words for the old question do not carry over"
    );
    press(&mut runtime, "decision-text");
    key(&mut runtime, Key::Text("new words".into()));
    press(&mut runtime, "decision-submit");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Answer", "runId": "r-lin", "decision": "q-free-b",
            "value": "new words"})
    );
}

#[test]
fn r3_discuss_in_flock_stays_without_a_live_agent() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        linear_flow(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-plan");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
    assert!(node_at(&runtime, "tell-input").is_none());
    assert!(node_at(&runtime, "inspector-tell").is_none());
    press(&mut runtime, "flow-r-lin-review");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
    assert!(node_at(&runtime, "tell-input").is_none());

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
    assert!(node_at(&runtime, "tell-input").is_none());
    assert!(node_at(&runtime, "inspector-tell").is_none());
}

#[test]
fn r3_withdraw_pending_note_button_dispatches_withdraw_note() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "notes": [{"id": "n1", "by": "mk", "at": "2026-12-18T09:03:00Z",
            "text": "Use fixtures", "read": null}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    assert!(node_at(&runtime, "note-withdraw-n1").is_some());
    press(&mut runtime, "note-withdraw-n1");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-lin", "note": "n1"})
    );
}

#[test]
fn r3_tell_targets_only_the_steps_named_live_agent() {
    let agents = vec![
        json!({"name": "agent-gone", "role": "implementer", "status": "ended",
            "now": null, "run": "r-lin"}),
        json!({"name": "agent-other", "role": "implementer", "status": "working",
            "now": null, "run": "r-lin"}),
    ];
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        linear_nodes(json!({"agent": "agent-gone"})),
        linear_runs(),
        (1600.0, 1000.0),
        agents.clone(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.step_pane(), None);
    assert!(node_at(&runtime, "part-terminal").is_none());
    assert!(node_at(&runtime, "tell-input").is_none());
    assert!(node_at(&runtime, "inspector-tell").is_none());

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        linear_nodes(json!({"agent": null})),
        linear_runs(),
        (1600.0, 1000.0),
        agents,
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.step_pane(), Some("agent-other".into()));
    assert!(node_at(&runtime, "tell-input").is_some());
}

#[test]
fn r3_wave_pause_header_uses_parent_revision_while_child_is_selected() {
    let harness = Harness::new();
    let paused_wave = json!({"actions": ["pause"], "pauseTarget": "changes"});
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow_with(paused_wave, json!({"agent": "rust-agent"})),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    runtime.update(|app, _| app.select(at_change("c-rust", Some("review"))));
    runtime.invalidate();
    runtime.frame(1.0);
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    press(&mut runtime, &format!("flow-wave-pause-{RUN}-changes-2"));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": true,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Pause armed.")));
    settle(&harness, &mut runtime);
    let armed = parallel_flow_with(
        json!({"actions": ["pause"], "pauseTarget": "changes",
            "pause": {"by": "mk", "at": "2026-12-18T09:05:00Z"}}),
        json!({"agent": "rust-agent"}),
    );
    harness.fake.push("runDetail", Ok(detail(RUN, armed)));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    press(&mut runtime, &format!("flow-wave-pause-{RUN}-changes-2"));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": false,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
}

#[test]
fn r3_offline_flow_hides_writes_and_keeps_discuss() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "answer",
        "pauseTarget": "review",
        "actions": ["pause", "note", "retry-noted"],
        "questions": [{"id": "q-a", "name": "Which way?", "open": true,
            "text": "Which way?", "asked": "2026-12-18T09:02:00Z",
            "options": [{"id": "left", "title": "Left"}]}],
        "proposal": {"kind": "proposal", "id": "p-a", "hash": "h-a",
            "text": "Ship it?", "actions": [{"text": "Confirm", "allowed": true}]},
        "notes": [{"id": "n1", "by": "mk", "at": "2026-12-18T09:03:00Z",
            "text": "Use fixtures", "read": null}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "decision-option-left").is_some());
    press(&mut runtime, "decision-option-left");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "inspector-note").is_some());
    assert!(node_at(&runtime, "note-withdraw-n1").is_some());
    assert!(node_at(&runtime, "action-pause-before-review").is_some());

    runtime.update(|app, _| app.machines.iter_mut().for_each(|m| m.as_of = Some(1.0)));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(!runtime.state.record_live());
    assert!(node_at(&runtime, "decision-inline").is_none());
    assert!(node_at(&runtime, "proposal-inline").is_none());
    assert!(node_at(&runtime, "inspector-note").is_none());
    assert!(node_at(&runtime, "note-edit-n1").is_none());
    assert!(node_at(&runtime, "note-withdraw-n1").is_none());
    assert!(node_at(&runtime, "action-pause-before-review").is_none());
    assert!(node_at(&runtime, "inspector-tell").is_none());
    assert!(node_at(&runtime, "discuss-in-flock").is_some());

    runtime.update(|app, _| {
        app.answer_inline("r-lin".into(), "q-a".into(), "left".into());
        app.withdraw_note("r-lin".into(), "n1".into());
        app.record.open.as_mut().unwrap().tell = rune::edit::TextEdit::new("keep me");
        app.send_tell();
    });
    runtime.frame(1.0);
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "offline Flow writes neither dispatch nor clear drafts"
    );
    let record = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(record.decision.as_deref(), Some("left"));
    assert_eq!(record.tell.text, "keep me");
    press(&mut runtime, "discuss-in-flock");
    settle(&harness, &mut runtime);
    assert!(runtime.state.nav.chat.is_open());

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    let child = detail_with(
        "r-rust",
        json!({"lanes": [{"run": "r-rust", "workflow": "implement", "title": "Implement",
            "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
            "actions": [], "nodes": [
                node("review", "Review", "agent", "needs-you", json!({
                    "primary": "answer", "wait": "proposal", "agent": "rust-agent",
                    "questions": [{"id": "q-child", "name": "Safe handle?", "open": true,
                        "text": "Safe handle?", "options": [{"id": "safe", "title": "SafeHandle"}]}],
                    "proposal": {"kind": "proposal", "id": "p-child", "hash": "h-child",
                        "text": "Merge the child?", "actions": [{"text": "Confirm", "allowed": true}]},
                    "notes": [{"id": "cn1", "by": "mk", "at": "2026-12-18T09:17:00Z",
                        "text": "Check the boundary", "read": null}]
                }), vec![])
            ]}], "current": {"run": "r-rust", "node": "review"}}),
        json!({"revision": {"epoch": "e1", "seq": 9.0}}),
    );
    harness.fake.push_to("runDetail", "r-rust", Ok(child));
    runtime.update(|app, _| app.select(at_change("c-rust", Some("review"))));
    runtime.invalidate();
    runtime.frame(1.0);
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "decision-option-safe").is_some());
    assert!(node_at(&runtime, "inspector-note").is_some());
    runtime.update(|app, _| app.machines.iter_mut().for_each(|m| m.as_of = Some(1.0)));
    runtime.invalidate();
    runtime.frame(1.0);
    assert!(node_at(&runtime, "decision-inline").is_none());
    assert!(node_at(&runtime, "proposal-inline").is_none());
    assert!(node_at(&runtime, "inspector-note").is_none());
    assert!(node_at(&runtime, "note-edit-cn1").is_none());
    assert!(node_at(&runtime, "note-withdraw-cn1").is_none());
    assert!(node_at(&runtime, "inspector-tell").is_none());
    assert!(node_at(&runtime, "discuss-in-flock").is_some());
}

#[test]
fn r3_unchecked_slice_label_does_not_borrow_checked_name() {
    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    press(&mut runtime, "part-slices");
    settle(&harness, &mut runtime);
    let checked = said_in(&runtime, "slice-slice-a");
    assert!(checked.contains("slice check"), "{checked}");
    let unchecked = said_in(&runtime, "slice-slice-b");
    assert!(
        !unchecked.contains("slice check"),
        "an unchecked slice does not inherit the checked slice's check name: {unchecked}"
    );
}

#[test]
fn r3_legacy_round_duration_is_omitted() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({}));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            "r-lin",
            flow,
            json!({"verifications": [
                {"id": "v-round-a", "name": "round timed", "step": "build",
                    "place": {"round": 1, "of": 2}, "result": "pass", "expect": "pass",
                    "exit": 0, "seconds": 2.0, "at": "2026-12-18T09:20:00Z", "by": "agent"},
                {"id": "v-round-b", "name": "round legacy", "step": "build",
                    "place": {"round": 1, "of": 2}, "result": "pass", "expect": "pass",
                    "exit": 0, "at": "2026-12-18T09:20:30Z", "by": "agent"}
            ]}),
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "part-rounds");
    settle(&harness, &mut runtime);
    let round = said_in(&runtime, "round-1");
    assert!(round.contains("Round 1 of 2"), "{round}");
    assert!(round.contains("2 checks"), "{round}");
    assert!(
        !round.contains("2s"),
        "an incomplete round total is not shown as a measured duration: {round}"
    );
}

#[test]
fn r3_open_note_forms_preserve_captured_revision_across_refresh() {
    let harness = Harness::new();
    let flow = linear_nodes(json!({
        "primary": "tell",
        "actions": ["pause", "note", "retry-noted"],
        "notes": [{"id": "n1", "by": "mk", "at": "2026-12-18T09:03:00Z",
            "text": "Use fixtures", "read": null}]
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "inspector-note");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-text").is_some());
    let mut finished = flow.clone();
    finished["lanes"][0]["nodes"][1]["state"] = json!("done");
    finished["lanes"][0]["nodes"][1]["ended"] = json!("2026-12-18T09:04:00Z");
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            "r-lin",
            finished.clone(),
            json!({"revision": {"epoch": "e1", "seq": 8.0}}),
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    assert!(
        harness.fake.asked_of("act").is_empty(),
        "empty submit sends nothing"
    );
    assert!(
        node_at(&runtime, "form-text").is_some(),
        "empty submit keeps the form open"
    );
    set_form_text(&mut runtime, "Note after finish");
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "step": "build",
            "text": "Note after finish", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Noted.")));
    settle(&harness, &mut runtime);

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        "r-lin",
        flow.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "note-edit-n1");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-text").is_some());
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            "r-lin",
            finished,
            json!({"revision": {"epoch": "e1", "seq": 8.0}}),
        )),
    );
    settle(&harness, &mut runtime);
    set_form_text(&mut runtime, "Edited after finish");
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-lin", "note": "n1"})
    );
    harness.fake.answer("act", Ok(json!("Withdrawn.")));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "step": "build",
            "text": "Edited after finish", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Noted.")));
    settle(&harness, &mut runtime);

    let harness = Harness::new();
    let failed = linear_nodes(json!({
        "state": "failed",
        "primary": "retry-noted",
        "why": "Tests failed"
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        failed.clone(),
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "action-retry-with-a-note");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-text").is_some());
    harness.fake.push(
        "runDetail",
        Ok(detail_with(
            "r-lin",
            failed,
            json!({"revision": {"epoch": "e1", "seq": 8.0}}),
        )),
    );
    settle(&harness, &mut runtime);
    set_form_text(&mut runtime, "Try once more");
    press(&mut runtime, "form-send");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Deliver", "runId": "r-lin", "step": "build",
            "text": "Try once more", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Noted.")));
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Resume", "runId": "r-lin"})
    );
}

#[test]
fn r3_offline_open_forms_hide_send_and_keep_drafts() {
    let harness = Harness::new();
    let failed = linear_nodes(json!({
        "state": "failed",
        "primary": "retry-noted",
        "why": "Tests failed"
    }));
    let mut runtime = scene(
        &harness,
        "r-lin",
        failed,
        linear_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, "flow-r-lin-build");
    settle(&harness, &mut runtime);
    press(&mut runtime, "action-retry-with-a-note");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-send").is_some());
    set_form_text(&mut runtime, "Step draft stays");
    set_offline(&mut runtime, true);
    assert!(!runtime.state.record_live());
    assert!(node_at(&runtime, "form-send").is_none());
    assert!(node_at(&runtime, "form-text").is_none());
    runtime.update(|app, _| app.send_form(None));
    runtime.frame(1.0);
    assert!(harness.fake.asked_of("act").is_empty());
    assert_eq!(form_draft(&runtime).as_deref(), Some("Step draft stays"));
    set_offline(&mut runtime, false);
    assert!(node_at(&runtime, "form-send").is_some());
    assert_eq!(form_draft(&runtime).as_deref(), Some("Step draft stays"));

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    press(&mut runtime, &format!("flow-{RUN}-changes"));
    settle(&harness, &mut runtime);
    press(&mut runtime, "inspector-note");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-send").is_some());
    set_form_text(&mut runtime, "Orchestrator draft stays");
    set_offline(&mut runtime, true);
    assert!(node_at(&runtime, "form-send").is_none());
    assert!(node_at(&runtime, "form-text").is_none());
    runtime.update(|app, _| app.send_form(None));
    runtime.frame(1.0);
    assert!(harness.fake.asked_of("act").is_empty());
    assert_eq!(
        form_draft(&runtime).as_deref(),
        Some("Orchestrator draft stays")
    );
    set_offline(&mut runtime, false);
    assert!(node_at(&runtime, "form-send").is_some());
    assert_eq!(
        form_draft(&runtime).as_deref(),
        Some("Orchestrator draft stays")
    );

    let harness = Harness::new();
    let mut runtime = scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        (1600.0, 1000.0),
        linear_agents(),
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(child_detail()));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(at_change("c-rust", Some("review")))
    );
    press(&mut runtime, "note-edit-cn1");
    settle(&harness, &mut runtime);
    assert!(node_at(&runtime, "form-send").is_some());
    set_form_text(&mut runtime, "Child draft stays");
    set_offline(&mut runtime, true);
    assert!(node_at(&runtime, "form-send").is_none());
    assert!(node_at(&runtime, "form-text").is_none());
    runtime.update(|app, _| app.send_form(None));
    runtime.frame(1.0);
    assert!(harness.fake.asked_of("act").is_empty());
    assert_eq!(form_draft(&runtime).as_deref(), Some("Child draft stays"));
    set_offline(&mut runtime, false);
    assert!(node_at(&runtime, "form-send").is_some());
    assert_eq!(form_draft(&runtime).as_deref(), Some("Child draft stays"));
}
