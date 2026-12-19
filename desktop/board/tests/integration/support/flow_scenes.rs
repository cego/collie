//! The three design scenarios on Flow — Parallel Waves, Superseded & Decision and Simple Linear —
//! as a fake core answers them, shared by the Flow tests and the `scenes` example.

#![allow(dead_code)]

use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::Spot;
use collie_desktop_board::{App, view};
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

pub const NOW: f64 = 1_797_589_800_000.0;
pub const RUN: &str = "r-impl";

pub fn task(run: &str, runs: Vec<String>) -> Value {
    task_with(run, runs, vec![])
}

/// `task` with `agents` at work on it.
pub fn task_with(run: &str, runs: Vec<String>, agents: Vec<Value>) -> Value {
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

pub fn snapshot(task: Value) -> Value {
    json!({"machine": {"installation": "inst-pc", "profile": "p-pc", "name": "mk-pc"},
    "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "tasks": [task], "seq": 1,
        "projects": [{"installation": "inst-pc", "id": "project-payments",
            "name": "Payments", "starred": false, "archived": false, "tasks": 1.0,
            "needs": 0.0}],
    }})
}

pub fn node(
    id: &str,
    title: &str,
    kind: &str,
    state: &str,
    extra: Value,
    runs: Vec<Value>,
) -> Value {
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

pub fn micro(id: &str, label: &str, state: &str) -> Value {
    json!({"id": id, "label": label, "state": state})
}

/// A micro-step that ran from `started` to `ended`, in milliseconds since the epoch.
pub fn micro_timed(id: &str, label: &str, state: &str, started: f64, ended: f64) -> Value {
    json!({"id": id, "label": label, "state": state, "started": started, "ended": ended})
}

pub fn change_entry(entry: &str, wave: u32, title: &str, link: Value) -> Value {
    json!({
        "id": entry, "title": title, "kind": "link", "description": "", "role": null,
        "declared": false, "state": link["state"].clone(), "said": null, "wait": null,
        "produces": null, "offPath": false, "place": null, "started": null, "ended": null,
        "attempts": [], "ranOn": null, "questions": [], "wave": wave, "link": link
    })
}

pub fn link(run: Option<&str>, state: &str, extra: Value) -> Value {
    let mut one = json!({"run": run, "machine": "mk-pc", "state": state, "said": null});
    for (key, value) in extra.as_object().into_iter().flatten() {
        one[key] = value.clone();
    }
    one
}

pub fn detail(run: &str, flow: Value) -> Value {
    json!({"detail": {
        "id": run, "dir": format!("/runs/{run}"), "title": "Stabilize the flow",
        "status": "running", "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0,
            "unstable": 0, "byCollie": 0}, "slices": {"done": 0, "total": 0}, "rework": 0,
            "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "flow": flow
    }, "asOf": null, "bytes": 100})
}

pub fn parent_lane(run: &str, nodes: Vec<Value>) -> Value {
    json!({"lanes": [{"run": run, "workflow": "implement", "title": "Implement",
        "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
        "actions": ["hold", "stop"], "nodes": nodes}], "current": null, "release": null})
}

pub fn parallel_flow_with(rust_done: bool, held_released: bool) -> Value {
    let started = NOW - 4_200_000.0;
    let ended = NOW - 600_000.0;
    let rust_state = if rust_done { "done" } else { "waiting" };
    let rust_review = if rust_done {
        json!({"id": "review", "label": "Review", "state": "done"})
    } else {
        json!({"id": "review", "label": "Review", "state": "waiting", "wait": "decision"})
    };
    let rust_link = if rust_done {
        link(
            Some("r-rust"),
            "done",
            json!({
                "name": "desktop-rust", "branch": "collie/desktop-rust",
                "model": "codex/gpt-5.4", "heartbeat": "Review done · ready to merge",
                "started": started, "ended": ended,
                "steps": [micro("build", "Build", "done"), micro("review", "Review", "done"),
                    micro("checks", "Checks", "done")]
            }),
        )
    } else {
        link(
            Some("r-rust"),
            rust_state,
            json!({
                "name": "desktop-rust", "branch": "collie/desktop-rust",
                "model": "codex/gpt-5.4", "heartbeat": "Review r2 · waiting on you",
                "wait": "decision", "attention": "Keep the zero-copy pointer or add a SafeHandle?",
                "started": started,
                "steps": [micro("build", "Build", "done"), rust_review,
                    micro("checks", "Checks", "expected")]
            }),
        )
    };
    let correctness = if held_released {
        link(
            Some("r-held"),
            "running",
            json!({
                "name": "correctness", "branch": "collie/correctness",
                "model": "codex/gpt-5.4", "heartbeat": "Checks · running integration suite",
                "steps": [micro("build", "Build", "done"), micro("checks", "Checks", "running")]
            }),
        )
    } else {
        link(
            Some("r-held"),
            "running",
            json!({
                "name": "correctness", "branch": "collie/correctness",
                "model": "codex/gpt-5.4", "heartbeat": "Held before checks",
                "wait": "hold",
                "steps": [micro("build", "Build", "done"), micro("checks", "Checks", "running")]
            }),
        )
    };
    let changes = node(
        "changes",
        "Change runs",
        "workflow",
        if rust_done { "done" } else { "running" },
        json!({"description": "Parallel Changes across two Waves"}),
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
                        "steps": [
                            micro_timed("build", "Build", "done", started, started + 738_000.0),
                            micro_timed("review", "Review", "done", started + 738_000.0,
                                started + 1_500_000.0),
                            micro_timed("checks", "Checks", "done", started + 1_500_000.0, ended)]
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
                "c-perf",
                1,
                "performance",
                link(
                    Some("r-perf"),
                    "done",
                    json!({
                        "name": "performance", "branch": "collie/performance",
                        "model": "claude/opus", "heartbeat": "Ready",
                        "started": started, "ended": ended,
                        "steps": [micro("build", "Build", "done")]
                    }),
                ),
            ),
            change_entry("c-held", 1, "correctness", correctness),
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

pub fn parallel_flow() -> Value {
    parallel_flow_with(false, false)
}

pub fn parallel_runs() -> Value {
    let standalone = |id: &str, state: &str| {
        json!({"installation": "inst-pc", "run": id, "workflow": "implement", "state": state,
            "created": "2026-12-18T09:10:00Z", "finished": null, "evidence": [],
            "unavailable": null})
    };
    let child = |id: &str, change: &str, state: &str| {
        json!({"installation": "inst-pc", "run": id, "workflow": "implement", "state": state,
            "created": "2026-12-18T09:16:00Z", "finished": null, "evidence": [],
            "unavailable": null, "parent": RUN, "wave": 1.0, "change": change})
    };
    json!({"task": "t11", "older": 0.0, "unreadable": null, "runs": [
        standalone(RUN, "running"),
        child("r-rust", "desktop-rust", "running"),
        child("r-sec", "security", "done"),
    ]})
}

pub fn linear_flow() -> Value {
    parent_lane(
        "r-lin",
        vec![
            node(
                "lint",
                "Lint",
                "check",
                "done",
                json!({"started": "2026-12-18T09:00:00Z", "ended": "2026-12-18T09:02:00Z"}),
                vec![],
            ),
            node(
                "build",
                "Build",
                "agent",
                "running",
                json!({
                    "role": "implementer", "agent": "agent-1", "primary": "tell",
                    "started": "2026-12-18T09:02:00Z", "log": 1
                }),
                vec![],
            ),
            node("review", "Review", "agent", "expected", json!({}), vec![]),
        ],
    )
}

pub fn linear_flow_with_release() -> Value {
    let mut flow = linear_flow();
    flow["release"] = json!([
        node("ci", "CI", "release", "done", json!({}), vec![]),
        node("merged", "Merged", "release", "expected", json!({}), vec![]),
    ]);
    flow
}

pub fn linear_runs() -> Value {
    json!({"task": "t11", "older": 0.0, "unreadable": null, "runs": [
        {"installation": "inst-pc", "run": "r-lin", "workflow": "review", "state": "running",
            "created": "2026-12-18T09:00:00Z", "finished": null, "evidence": [],
            "unavailable": null}
    ]})
}

pub fn history_flow(run: &str, phase: &str) -> Value {
    parent_lane(
        run,
        vec![node(phase, phase, "agent", "done", json!({}), vec![])],
    )
}

pub fn history_runs() -> Value {
    let run = |id: &str, state: &str, more: Value| {
        let mut one = json!({"installation": "inst-pc", "run": id, "workflow": "implement",
            "state": state, "created": "2026-12-18T09:00:00Z", "finished": null,
            "evidence": [], "unavailable": null});
        for (key, value) in more.as_object().into_iter().flatten() {
            one[key] = value.clone();
        }
        one
    };
    json!({"task": "t11", "older": 0.0, "unreadable": null, "runs": [
        run("r-later", "running", json!({})),
        run(RUN, "running", json!({})),
        run("r-old", "failed", json!({"disposition": {
            "kind": "superseded", "ref": RUN, "at": "2026-12-18T09:10:00Z", "by": "mk",
            "note": null, "successor": {"run": RUN}
        }})),
        run("r-child", "done", json!({"parent": RUN, "wave": 1.0, "change": "security"})),
        run("r-later-child", "done", json!({"parent": "r-later", "wave": 1.0,
            "change": "rust"})),
    ]})
}

pub fn context() -> Value {
    let spec = json!({"revision": 1.0, "at": "2026-12-18T09:00:00Z", "actor": "mk",
        "rationale": null, "objective": "Keep the Flow calm.", "done": "Flow is calm.",
        "text": "", "tickets": [], "source": null});
    json!({"task": "t11", "label": "Stabilize the flow", "instruction": "Keep the Flow calm.",
        "current": spec, "spec": spec, "revisions": [spec], "comparison": null,
        "activity": {"posts": [], "older": 0.0}, "decisions": [], "unresolved": []})
}

pub fn changes_empty() -> Value {
    json!({"task": "t11", "unresolved": [], "reviews": [], "unreadable": null, "changes": []})
}

pub fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

pub fn node_at(runtime: &Runtime<App>, path: &str) -> Option<Value> {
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

pub fn said_in(runtime: &Runtime<App>, path: &str) -> String {
    let found = node_at(runtime, path).unwrap_or_else(|| panic!("no {path}"));
    within(&found)
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn keys_starting(runtime: &Runtime<App>, prefix: &str) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter_map(|n| n["key"].as_str())
        .filter(|k| k.starts_with(prefix))
        .map(String::from)
        .collect()
}

pub fn rect(runtime: &Runtime<App>, key: &str) -> [f32; 4] {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("no {key}"))
        .rect
}

pub fn focused(runtime: &Runtime<App>) -> Option<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| {
            n["states"]
                .as_array()
                .is_some_and(|states| states.iter().any(|s| s == "focused"))
        })
        .and_then(|n| n["key"].as_str().map(String::from))
}

pub fn press(runtime: &mut Runtime<App>, path: &str) {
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

pub fn settle(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    for _ in 0..3 {
        harness.settle(&mut runtime.state);
        runtime.invalidate();
        runtime.frame(1.0);
    }
}

pub fn key(runtime: &mut Runtime<App>, pressed: Key) {
    runtime.key(KeyEvent {
        key: pressed,
        mods: Mods::default(),
    });
    runtime.frame(1.0);
}

pub fn focus(runtime: &mut Runtime<App>, key: &str) {
    runtime.settle_all();
    runtime.frame(0.0);
    let found = runtime
        .elements()
        .into_iter()
        .map(|e| e.path)
        .find(|p| p.ends_with(&format!("/{key}")))
        .unwrap_or_else(|| panic!("no {key}"));
    let (x, y) = runtime.find(&found).unwrap_or_else(|| panic!("no {key}"));
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    runtime.pointer_down(x, y);
    runtime.frame(0.05);
    runtime.pointer_up(x, y);
    runtime.frame(1.0);
}

/// A Task on Flow, `open` shown with `flow`, its Task reads `runs` and `changes`.
pub fn flow_scene(
    harness: &Harness<App>,
    open: &str,
    flow: Value,
    runs: Value,
    changes: Value,
    size: (f32, f32),
) -> Runtime<App> {
    flow_scene_of(harness, open, detail(open, flow), runs, changes, size)
}

/// As `flow_scene`, with `open`'s whole `runDetail` answer.
pub fn flow_scene_of(
    harness: &Harness<App>,
    open: &str,
    answer: Value,
    runs: Value,
    changes: Value,
    size: (f32, f32),
) -> Runtime<App> {
    flow_scene_in(harness, open, answer, runs, changes, size, vec![], true)
}

/// As `flow_scene_of`, with `agents` at work on the Task, in Ink when `dark` and Paper otherwise.
#[allow(clippy::too_many_arguments)]
pub fn flow_scene_in(
    harness: &Harness<App>,
    open: &str,
    answer: Value,
    runs: Value,
    changes: Value,
    size: (f32, f32),
    agents: Vec<Value>,
    dark: bool,
) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    app.apply(
        serde_json::from_value(snapshot(task_with(open, vec![open.into()], agents))).unwrap(),
    );
    let mut runtime = Runtime::new(
        app,
        view,
        size,
        Env {
            system_dark: dark,
            scale: 1.0,
        },
    );
    runtime.on_key = Some(collie_desktop_board::shell::on_key);
    runtime.frame(0.0);
    runtime.frame(0.016);
    press(&mut runtime, "card-t11-name");
    harness.fake.answer("taskContext", Ok(context()));
    harness.fake.answer("taskRuns", Ok(runs));
    harness.fake.answer("taskChanges", Ok(changes));
    harness.fake.push("runDetail", Ok(answer));
    settle(harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(harness, &mut runtime);
    runtime
}

pub fn spot(run: &str, node: &str) -> Spot {
    Spot {
        run: run.into(),
        node: node.into(),
    }
}

/// Superseded & Decision: Review waits on the human's answer while earlier Runs sit in history.
pub fn decision_flow() -> Value {
    parent_lane(
        RUN,
        vec![
            node(
                "plan",
                "Plan",
                "agent",
                "done",
                json!({"started": "2026-12-18T09:00:00Z", "ended": "2026-12-18T09:08:00Z"}),
                vec![],
            ),
            node(
                "build",
                "Build",
                "agent",
                "done",
                json!({"started": "2026-12-18T09:08:00Z", "ended": "2026-12-18T09:41:00Z"}),
                vec![],
            ),
            node(
                "review",
                "Review",
                "agent",
                "needs-you",
                json!({
                    "role": "reviewer", "primary": "answer",
                    "started": "2026-12-18T09:41:00Z",
                    "questions": [{"id": "q-handle", "name": "Keep the raw pointer?", "open": true,
                        "text": "Keep the zero-copy pointer or wrap it in a SafeHandle?",
                        "asked": "2026-12-18T09:52:00Z",
                        "options": [{"id": "keep", "title": "Keep the pointer",
                                "subtitle": "Fastest; documented invariant"},
                            {"id": "wrap", "title": "Wrap in SafeHandle", "recommended": true}]}]
                }),
                vec![],
            ),
            node("checks", "Checks", "check", "expected", json!({}), vec![]),
        ],
    )
}

/// `run`'s `runDetail` answer with `flow`, its detail's fields `extra` names replaced.
pub fn detail_with(run: &str, flow: Value, extra: Value) -> Value {
    let mut answer = detail(run, flow);
    for (key, value) in extra.as_object().into_iter().flatten() {
        answer["detail"][key] = value.clone();
    }
    answer
}

/// Simple Linear: Build runs with its log and a failed check, so its Inspector has tabs.
pub fn linear_detail() -> Value {
    detail_with(
        "r-lin",
        linear_flow(),
        json!({"verifications": [{
            "id": "v-types", "name": "bun run typecheck", "step": "build", "place": null,
            "result": "fail", "expect": "pass", "exit": 2, "seconds": 14.0,
            "at": "2026-12-18T09:20:00Z", "by": "collie"
        }]}),
    )
}

/// Parallel Waves as the design draws it: one Change failed its checks and one skipped its review.
pub fn parallel_scenario_flow() -> Value {
    let mut flow = parallel_flow();
    let started = NOW - 3_000_000.0;
    let changes = &mut flow["lanes"][0]["nodes"][1]["runs"];
    changes[3]["link"]["steps"] = json!([
        micro_timed("build", "Build", "done", started, started + 540_000.0),
        micro("review", "Review", "not-run")
    ]);
    changes.as_array_mut().unwrap().insert(
        4,
        change_entry(
            "c-lint",
            1,
            "lint-rules",
            link(
                Some("r-lint"),
                "failed",
                json!({
                    "name": "lint-rules", "branch": "collie/lint-rules",
                    "model": "claude/opus", "heartbeat": "Checks · cargo clippy failed",
                    "started": started, "ended": started + 900_000.0,
                    "steps": [
                        micro_timed("build", "Build", "done", started, started + 600_000.0),
                        micro_timed("checks", "Checks", "failed", started + 600_000.0,
                            started + 900_000.0)]
                }),
            ),
        ),
    );
    flow
}

/// The agents at work on the scenarios' Runs, so their Steps offer Live and Tell.
pub fn scenario_agents() -> Vec<Value> {
    vec![
        json!({"name": "agent-1", "role": "implementer", "status": "working", "now": null, "run": "r-lin"}),
        json!({"name": "rust-agent", "role": "reviewer", "status": "working", "now": null, "run": "r-rust"}),
    ]
}

/// desktop-rust's own Run, its Review asking the human and its checks recorded.
pub fn rust_child_detail() -> Value {
    let flow = json!({"lanes": [{"run": "r-rust", "workflow": "implement", "title": "Implement",
        "machine": "mk-pc", "requestedBy": null, "execution": "running", "declared": true,
        "actions": [], "nodes": [
            node("build", "Build", "agent", "done", json!({"log": 1,
                "started": "2026-12-18T09:16:00Z", "ended": "2026-12-18T09:31:00Z"}), vec![]),
            node("review", "Review", "agent", "needs-you", json!({
                "role": "reviewer", "agent": "rust-agent", "log": 2, "primary": "answer",
                "started": "2026-12-18T09:31:00Z",
                "questions": [{"id": "q-ptr", "name": "Keep the raw pointer?", "open": true,
                    "text": "Keep the zero-copy pointer or wrap it in a SafeHandle?",
                    "asked": "2026-12-18T09:52:00Z",
                    "options": [{"id": "keep", "title": "Keep the pointer",
                            "subtitle": "Fastest; documented invariant"},
                        {"id": "wrap", "title": "Wrap in SafeHandle", "recommended": true}]}]
            }), vec![]),
            node("checks", "Checks", "check", "expected", json!({}), vec![])
        ]}], "current": {"run": "r-rust", "node": "review"}});
    let check = |id: &str, name: &str, result: &str, exit: i64, seconds: f64| {
        json!({"id": id, "name": name, "step": "review", "place": null, "result": result,
            "expect": "pass", "exit": exit, "seconds": seconds,
            "at": "2026-12-18T09:40:00Z", "by": "agent"})
    };
    detail_with(
        "r-rust",
        flow,
        json!({
            "revision": {"epoch": "e1", "seq": 9.0},
            "tail": {"_tag": "Text", "text": "building\nreviewing the handle\n", "truncated": false},
            "logStart": 1,
            "verifications": [check("v-test", "cargo test", "pass", 0, 41.0),
                check("v-clippy", "cargo clippy", "fail", 1, 12.5)]
        }),
    )
}

/// The design's three scenarios: name, the Run shown, its `runDetail` answer and its Task's Runs.
pub fn scenarios() -> [(&'static str, &'static str, Value, Value); 3] {
    [
        (
            "parallel-waves",
            RUN,
            detail(RUN, parallel_scenario_flow()),
            parallel_runs(),
        ),
        (
            "superseded-decision",
            RUN,
            detail(RUN, decision_flow()),
            history_runs(),
        ),
        ("simple-linear", "r-lin", linear_detail(), linear_runs()),
    ]
}
