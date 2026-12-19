//! Slice 04: the Flow Contextual Work Inspector's orchestrator rollup and matrix, child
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
    assert!(node_at(&runtime, "orchestrator-row-c-sec").is_some());
    assert!(node_at(&runtime, "orchestrator-seg-c-rust-review").is_some());
    assert!(node_at(&runtime, "orchestrator-feed").is_some());
    let feed = said_in(&runtime, "orchestrator-feed");
    for wanted in ["desktop-rust", "MR !781", "Wave 2 waits"] {
        assert!(feed.contains(wanted), "feed says {wanted}: {feed}");
    }
    assert!(
        node_at(&runtime, "inspector-log").is_none(),
        "no empty single-line log box replaces the orchestrator"
    );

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
    press(&mut runtime, "note-withdraw-cn2");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[2]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-rust", "note": "cn2"})
    );
    harness.fake.answer("act", Ok(json!("Withdrawn.")));
    settle(&harness, &mut runtime);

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
            "options": [{"id": "left", "title": "Left", "subtitle": "Keep it simple"},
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
    press(&mut runtime, "decision-option-left");
    runtime.frame(1.0);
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

    press(&mut runtime, "note-withdraw-n2");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[3]["action"],
        json!({"_tag": "WithdrawNote", "runId": "r-lin", "note": "n2"})
    );
    harness.fake.answer("act", Ok(json!("Withdrawn.")));
    settle(&harness, &mut runtime);

    press(&mut runtime, "action-pause-before-review");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[4]["action"],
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
    let mut paused = parallel_flow_with(
        json!({"actions": ["pause"], "pauseTarget": "changes",
            "pause": {"by": "mk", "at": "2026-12-18T09:05:00Z"}}),
        json!({"agent": "rust-agent"}),
    );
    paused["lanes"][0]["nodes"][1] = paused["lanes"][0]["nodes"][1].clone();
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
    let flow = linear_nodes(json!({
        "state": "failed",
        "primary": "retry",
        "actions": ["pause", "note", "retry-noted"],
        "pauseTarget": "review",
        "why": "Tests failed"
    }));
    let mut flow = flow;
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
