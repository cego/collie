//! Choosing a Change run on Flow: the parent's record keeps the graph, and one read of the
//! chosen Change run's own record serves the Inspector, its link summary shown until it comes.

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::Spot;
use collie_desktop_board::flow::model::Target;
use serde_json::{Value, json};

const RUN: &str = "r-impl";

fn detail(id: &str, flow: Value) -> Value {
    json!({"detail": {
        "id": id, "dir": "/runs/r1", "title": id, "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "tail": {"_tag": "Text", "text": "", "truncated": false}, "logStart": 1,
        "flow": flow,
    }, "asOf": null, "bytes": 100})
}

fn node(id: &str, kind: &str, state: &str, runs: Vec<Value>) -> Value {
    json!({"id": id, "title": id, "kind": kind, "description": "", "role": null,
        "declared": true, "state": state, "said": null, "wait": null, "produces": null,
        "offPath": false, "place": null, "started": null, "ended": null, "attempts": [],
        "ranOn": null, "questions": [], "runs": runs})
}

fn change(entry: &str, link: Value) -> Value {
    json!({"id": entry, "title": entry, "kind": "link", "description": "", "role": null,
        "declared": false, "state": link["state"].clone(), "said": null, "wait": null,
        "produces": null, "offPath": false, "place": null, "started": null, "ended": null,
        "attempts": [], "ranOn": null, "questions": [], "wave": 1, "link": link})
}

fn parent_flow() -> Value {
    let micro = |id: &str, state: &str| json!({"id": id, "label": id, "state": state});
    json!({"lanes": [{"run": RUN, "workflow": "implement", "title": "Implement",
        "machine": "vm-mk", "requestedBy": null, "execution": "running", "declared": true,
        "nodes": [
            node("plan-in", "agent", "done", vec![]),
            node("changes", "workflow", "running", vec![
                change("c-sec", json!({"run": "r-sec", "machine": "vm-mk", "state": "done",
                    "said": null, "name": "security", "mr": {"id": "!781", "state": "open"},
                    "steps": [micro("build", "done"), micro("review", "done")]})),
                change("c-rust", json!({"run": "r-rust", "machine": "vm-mk",
                    "state": "running", "said": null, "name": "desktop-rust",
                    "model": "codex/gpt-5.4", "heartbeat": "Review r2 · reading the diff",
                    "steps": [micro("build", "done"), micro("review", "running")]})),
            ]),
        ]}], "current": null, "release": null})
}

/// The parent Run's record open on Flow, its Flow read.
fn opened(harness: &Harness<App>) -> App {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.open_record("i-vm".into(), RUN.into(), "vm-mk".into(), Some("flow"));
    harness
        .fake
        .push_to("runDetail", RUN, Ok(detail(RUN, parent_flow())));
    harness.settle(&mut app);
    app
}

/// The Runs whose record is being read now.
fn reading(harness: &Harness<App>) -> Vec<String> {
    harness
        .fake
        .open_of("runDetail")
        .iter()
        .map(|p| p["runId"].as_str().unwrap().to_string())
        .collect()
}

fn at_change(entry: &str, micro: Option<&str>) -> Target {
    Target::Change {
        step: Spot {
            run: RUN.into(),
            node: "changes".into(),
        },
        entry: entry.into(),
        micro: micro.map(String::from),
    }
}

#[test]
fn a_change_micro_step_reads_its_run_beside_the_parents_and_shows_its_summary_meanwhile() {
    let harness = Harness::new();
    let mut app = opened(&harness);
    assert_eq!(
        app.flow_target(),
        Some(at_change("c-rust", Some("review"))),
        "opening Flow directly auto-focuses the active child micro-step"
    );
    assert_eq!(reading(&harness), [RUN, "r-rust"]);
    app.select(at_change("c-rust", Some("review")));
    assert_eq!(reading(&harness), [RUN, "r-rust"]);
    assert_eq!(app.flow_target(), Some(at_change("c-rust", Some("review"))));
    let shown = app
        .child_detail()
        .expect("the Change's summary before its record");
    assert_eq!(shown.change.name, "desktop-rust");
    assert_eq!(shown.change.model.as_deref(), Some("codex/gpt-5.4"));
    assert_eq!(
        shown.change.heartbeat.as_deref(),
        Some("Review r2 · reading the diff")
    );
    assert!(shown.detail.is_none());
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(detail("r-rust", Value::Null)));
    harness.settle(&mut app);
    let shown = app.child_detail().unwrap();
    assert_eq!(shown.detail.map(|d| d.id.as_str()), Some("r-rust"));
    assert_eq!(app.record.open.as_ref().unwrap().detail().unwrap().id, RUN);
    assert!(
        app.flow
            .as_ref()
            .is_some_and(|map| !map.flow.lanes.is_empty())
    );
}

#[test]
fn another_change_or_a_parent_step_stops_the_last_changes_read() {
    let harness = Harness::new();
    let mut app = opened(&harness);
    app.select(at_change("c-rust", Some("review")));
    app.select(at_change("c-rust", Some("build")));
    let asked = |run: &str| {
        harness
            .fake
            .asked_of("runDetail")
            .iter()
            .filter(|p| p["runId"] == run)
            .count()
    };
    assert_eq!(
        asked("r-rust"),
        1,
        "a micro-step of the same Change read it again"
    );
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(detail("r-rust", Value::Null)));
    harness.settle(&mut app);
    app.select(at_change("c-sec", None));
    assert_eq!(reading(&harness), [RUN, "r-sec"]);
    let shown = app.child_detail().unwrap();
    assert_eq!(shown.change.name, "security");
    assert!(
        shown.detail.is_none(),
        "the last Change's record was shown for this one"
    );
    app.select(Target::Step(Spot {
        run: RUN.into(),
        node: "changes".into(),
    }));
    assert_eq!(reading(&harness), [RUN]);
    assert!(app.child_detail().is_none());
}

#[test]
fn closing_the_record_stops_the_changes_read() {
    let harness = Harness::new();
    let mut app = opened(&harness);
    app.select(at_change("c-rust", None));
    assert_eq!(reading(&harness), [RUN, "r-rust"]);
    app.back();
    assert!(reading(&harness).is_empty());
}

#[test]
fn a_failed_or_ended_child_read_is_dropped_until_the_next_read_or_selection() {
    let harness = Harness::new();
    let mut app = opened(&harness);
    app.select(at_change("c-rust", Some("review")));
    let asked = |harness: &Harness<App>| {
        harness
            .fake
            .asked_of("runDetail")
            .iter()
            .filter(|p| p["runId"] == "r-rust")
            .count()
    };
    assert_eq!(asked(&harness), 1);
    harness
        .fake
        .push_to("runDetail", "r-rust", Err(CallError("link lost".into())));
    harness.settle(&mut app);
    assert_eq!(asked(&harness), 1, "a failed child read reopened inline");
    assert_eq!(reading(&harness), [RUN]);
    harness
        .fake
        .push_to("runDetail", RUN, Ok(detail(RUN, parent_flow())));
    harness.settle(&mut app);
    assert_eq!(asked(&harness), 2, "the parent flow read did not reopen it");
    assert_eq!(reading(&harness), [RUN, "r-rust"]);
    harness
        .fake
        .push_to("runDetail", "r-rust", Ok(detail("r-rust", Value::Null)));
    harness.settle(&mut app);
    assert_eq!(
        app.child_detail()
            .and_then(|shown| shown.detail.map(|d| d.id.clone())),
        Some("r-rust".into())
    );
    harness.fake.end_to("runDetail", "r-rust");
    harness.settle(&mut app);
    assert_eq!(asked(&harness), 2, "an ended child read reopened inline");
    assert_eq!(reading(&harness), [RUN]);
    app.select(at_change("c-rust", Some("review")));
    assert_eq!(asked(&harness), 3, "re-selection did not reopen it");
    assert_eq!(reading(&harness), [RUN, "r-rust"]);
    let shown = app.child_detail().unwrap();
    assert!(
        shown.detail.is_none(),
        "the old child record survived reopening"
    );
    assert_eq!(shown.change.name, "desktop-rust");
}
