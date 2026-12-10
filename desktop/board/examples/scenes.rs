//! The board and an open record from the test Flock on a fake core, for headless snapshots that
//! change nothing live: `cargo run -p collie-desktop-board --example scenes -- --scene record
//! --snap record.png --theme light`.

use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::{App, view};
use rune::AppSpec;
use serde_json::{Value, json};

const FLOCK: &str = include_str!("../../fixtures/flock.ndjson");
const FLOWS: &str = include_str!("../../fixtures/flows.json");

fn board(app: &mut App) {
    for line in FLOCK.lines() {
        app.apply(serde_json::from_str(line).unwrap());
    }
}

fn detail(flow: &Value) -> Value {
    json!({"detail": {
        "id": "r1", "dir": "/runs/r1", "title": "Build the record", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [{"name": "goal", "value": "Ship the record", "source": "cli"}],
        "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 3, "fail": 1, "unstable": 0, "byCollie": 2},
            "slices": {"done": 1, "total": 2}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": [],
        "flow": flow,
    }, "asOf": null, "bytes": 100})
}

fn record_with(app: &mut App, flow: &str) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_record("inst-build".into(), "r1".into(), "Build box".into(), None);
    let flows: Value = serde_json::from_str(FLOWS).unwrap();
    harness.fake.push("runDetail", Ok(detail(&flows[flow])));
    harness.settle(app);
}

fn record(app: &mut App) {
    record_with(app, "before");
}

fn asking(app: &mut App) {
    record_with(app, "asking");
}

fn step(app: &mut App) {
    use base64::Engine;
    use collie_desktop_terminal::view::Tab;
    for line in FLOCK.lines() {
        let mut item: Value = serde_json::from_str(line).unwrap();
        if let Some(tasks) = item["message"]["tasks"].as_array_mut() {
            for task in tasks.iter_mut().filter(|task| task["run"] == "r1") {
                task["name"] = json!("Use the available Step space");
                task["agents"] = json!([{"name": "builder", "role": "implementer", "status": "working", "now": null, "run": "r1"}]);
            }
        }
        app.apply(serde_json::from_value(item).unwrap());
    }
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.go_to = Some(Box::new(|_, machine, _| {
        let mut tab = Tab::new(None, machine, 100, 30);
        tab.shown(
            serde_json::from_value(json!({"_tag": "Opened", "at": {
            "session": null, "workspace": "Layout preview", "tab": null, "pane": "test"}}))
            .unwrap(),
        );
        let bytes = base64::engine::general_purpose::STANDARD.encode(
            "\x1b[?2004h$ bun run typecheck\r\nTypecheck passed.\r\n\r\n$ bun test test/desktop-terminal.test.ts\r\nAll checks passed.\r\n\r\n$ ");
        tab.shown(serde_json::from_value(json!({"_tag": "Frame", "bytes": bytes})).unwrap());
        tab
    }));
    let nodes: Vec<Value> = [("Build", "done"), ("Review", "done"), ("Checks", "running"), ("Merge request", "expected")]
        .into_iter().map(|(title, state)| json!({"id": title, "title": title, "state": state,
            "agent": "builder", "kind": "agent", "description": "Collie runs every check on the tree.",
            "declared": true, "offPath": false, "attempts": [], "questions": [], "runs": [], "log": 1})).collect();
    let flow = json!({"lanes": [{"run": "r1", "workflow": "implement", "title": "Implement",
        "machine": "Build box", "execution": "running", "declared": true, "actions": [], "nodes": nodes}],
        "current": {"run": "r1", "node": "Checks"}});
    app.open_record(
        "inst-build".into(),
        "r1".into(),
        "Build box".into(),
        Some("flow"),
    );
    harness.fake.push("runDetail", Ok(detail(&flow)));
    harness.settle(app);
    app.nav.chat.set_open(true);
}

/// One card in each state the card anatomy draws: working, question, parked, proposal, Ready to ship.
fn cards(app: &mut App) {
    const NOW: f64 = 1_789_560_000_000.0;
    let card = |id: &str, name: &str, state: &str, phase: &str, more: Value| {
        let mut one = json!({"id": id, "name": name, "project": "collie", "state": state, "steps": [],
            "sentence": "", "age": "1h", "drift": null, "held": null, "heldBy": null, "decision": null,
            "agents": [], "children": [], "mr": null, "branch": null, "disposition": null,
            "landed": false, "ended": null, "mrState": null, "planReady": false, "offer": null,
            "run": format!("r-{id}"), "runs": [format!("r-{id}")], "at": NOW - 35.0 * 60_000.0,
            "phase": phase, "projectId": {"installation": "inst-local", "id": "collie"},
            "flow": {"glyphs": [{"title": "Plan", "state": "done"}, {"title": "Build", "state": "done"},
                {"title": "Review", "state": "running"}, {"title": "Checks", "state": "expected"}],
                "release": 0.0, "current": null}});
        for (key, value) in more.as_object().into_iter().flatten() {
            one[key] = value.clone();
        }
        one
    };
    let mr = |iid: u32, run: &str| {
        json!({"id": format!("github.com/cego/collie#{iid}"),
            "mr": format!("https://github.com/cego/collie/pull/{iid}"),
            "label": format!("cego/collie#{iid}"), "short": format!("collie#{iid}"),
            "url": format!("https://github.com/cego/collie/pull/{iid}"), "run": run,
            "state": "open", "checks": null, "head": null, "ready": true, "disposition": null,
            "waitsOn": []})
    };
    let question = json!({"kind": "question", "run": "r-ask", "id": "c1", "step": "plan",
        "topic": "the redirect", "text": "Keep the old login path working while the new one ships?",
        "options": [
            {"id": "keep", "title": "Keep it", "subtitle": "Both paths for a release",
                "detail": "Two callers still use the old path.", "recommended": true},
            {"id": "drop", "title": "Drop it", "subtitle": null}]});
    let proposal = json!({"kind": "proposal", "id": "p1", "hash": "h1",
        "text": "Merge the release and tag it.",
        "actions": [{"text": "Merge cego/collie#412", "allowed": true},
            {"text": "Tag v0.119.0", "allowed": false}]});
    let tasks = vec![
        card(
            "work",
            "Fold repeated Steps in the Flow strip",
            "active",
            "building",
            json!({"sentence": "Fixing the review findings, round 2.", "branch": "mk/fold-steps",
                "agents": [{"name": "builder", "status": "working", "now": null, "run": "r-work"}]}),
        ),
        card(
            "ask",
            "Fix the login redirect",
            "blocked",
            "building",
            json!({"needs": true, "decision": question, "at": NOW - 18.0 * 60_000.0}),
        ),
        card(
            "park",
            "Recover the nightly build",
            "blocked",
            "building",
            json!({"needs": true, "park": {"cause": "ci-job-absent", "kind": "rechecks"},
                "sentence": "Parked: the CI job it waits on is gone."}),
        ),
        card(
            "propose",
            "Release 0.119",
            "blocked",
            "review",
            json!({"needs": true, "decision": proposal, "branch": "release/0.119"}),
        ),
        card(
            "ship",
            "Desktop opens a pasted file on its Machine",
            "done",
            "review",
            json!({"shipping": "merge", "branch": "mk/paste", "mr": "https://github.com/cego/collie/pull/412",
                "mrState": "open", "sentence": "cego/collie#412 is approved and its checks passed.",
                "offer": {"id": "release", "title": "Release", "run": "r-ship"},
                "mrs": [mr(398, "r-a"), mr(405, "r-b"), mr(412, "r-ship")]}),
        ),
    ];
    app.board.clock = Some(NOW);
    for item in [
        json!({"_tag": "Routed", "machine": {"profile": "local", "name": "Local"}}),
        json!({"machine": {"installation": "inst-local", "profile": "local", "name": "Local"},
            "message": {"_tag": "Snapshot", "installation": "inst-local", "build": "0.118.0",
                "protocol": 7, "files": true, "herds": [{"id": "h1"}], "tasks": tasks, "seq": 1,
                "projects": [{"installation": "inst-local", "id": "collie", "name": "Collie",
                    "starred": false, "archived": false, "tasks": 5.0, "needs": 3.0}]}}),
    ] {
        app.apply(serde_json::from_value(item).unwrap());
    }
}

type Scene = (&'static str, fn(&mut App));

const SCENES: &[Scene] = &[
    ("board", board),
    ("record", record),
    ("asking", asking),
    ("step", step),
    ("cards", cards),
];

fn main() {
    rune::App::new(AppSpec {
        fonts: rune_theme_opencode::FONTS,
        families: rune_theme_opencode::FAMILIES,
        scenes: SCENES,
        ..AppSpec::new("Collie", (1280.0, 860.0), App::default, view)
    })
    .run();
}
