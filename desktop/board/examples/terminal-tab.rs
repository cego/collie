//! A record's Terminal tab drawn from a recorded `terminal` stream, for a headless look at
//! it in the app without a live pane: nothing is sent anywhere.
//!
//! `REPLAY=fixtures/terminal/herdr-ls.ndjson [STATE=connecting|ended|failed|nopane] cargo run -p collie-desktop-board --example terminal-tab -- --snap tab.png --at 0.6 --size 1280x860 --theme light`
//!
//! b1 has two agents, a builder and a reviewer, launched as its Run record says; `SPLIT=1`
//! draws them side by side.
//!
//! `TAB=flow` draws it inline instead, in the working Build Step's Terminal part on Flow, the
//! record read from a fake core.
//!
//! `CHAT=1` gives b1 a plan and a live Task chat, and splits the chat beside the builder.
//!
//! `POPPED=1` pops the builder's pane out and goes back to the board; `--window pane-0` snaps
//! its window.

use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::shell::panes::Side;
use collie_desktop_board::{App, view};
use collie_desktop_protocol::generated::TerminalEvent;
use collie_desktop_terminal::view::Tab;
use rune::AppSpec;
use serde_json::json;

const FLOCK: &str = include_str!("../../fixtures/flock.ndjson");
const FLOWS: &str = include_str!("../../fixtures/flows.json");

fn init() -> App {
    let mut app = App::default();
    for line in FLOCK.lines() {
        app.apply(serde_json::from_str(line).unwrap());
    }
    app.go_to = Some(Box::new(|_, machine, _| Tab::new(None, machine, 100, 30)));
    if std::env::var("TAB").as_deref() == Ok("flow") {
        on_flow(&mut app);
    } else {
        with_agents(
            &mut app,
            json!([
            {"name": "build-1", "role": "builder", "status": "working", "now": "Slice 4 of 6", "run": "r1"},
            {"name": "review-1", "role": "reviewer", "status": "blocked", "now": null, "run": "r1"}]),
        );
        let harness = Harness::<App>::new();
        app.core = Some(harness.core.clone());
        app.go_to_pane("inst-build".into(), "r1".into(), "Build box".into());
        let plan = if std::env::var("CHAT").is_ok() {
            json!({"spec": {"_tag": "Text", "text": "# Nightly evidence sweep\n\nSweep the night's evidence into one report.", "truncated": false}, "tickets": []})
        } else {
            serde_json::Value::Null
        };
        harness.fake.push(
            "runDetail",
            Ok(record(json!({"plan": plan, "agents": [
                {"operation": "build", "agent": "build-1", "harness": "claude", "model": "opus-5.5"},
                {"operation": "review", "agent": "review-1", "harness": "codex", "model": null}]}))),
        );
        harness.settle(&mut app);
        if std::env::var("CHAT").is_ok() {
            app.pick_agent("b1-chat".into());
            app.toggle_split();
        }
        if std::env::var("SPLIT").is_ok() {
            app.toggle_split();
        }
        if std::env::var("POPPED").is_ok() {
            app.pop_out(Side::Shown);
            app.back();
        }
    }
    app
}

/// b1's Run record, with `fields` over its plain facts.
fn record(fields: serde_json::Value) -> serde_json::Value {
    let mut detail = json!({
        "id": "r1", "dir": "/runs/r1", "title": "Nightly evidence sweep", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0}, "inputs": [], "steps": [], "handoffs": [],
        "outputs": [], "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 3, "total": 6}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": []});
    for (key, value) in fields.as_object().unwrap() {
        detail[key] = value.clone();
    }
    json!({"detail": detail, "asOf": null, "bytes": 100})
}

/// Build box's b1 with `agents` at work.
fn with_agents(app: &mut App, agents: serde_json::Value) {
    let snapshot: serde_json::Value = FLOCK
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
        .find(|line| line["message"]["installation"] == "inst-build")
        .unwrap();
    let mut task = snapshot["message"]["tasks"][0].clone();
    task["agents"] = agents;
    if std::env::var("CHAT").is_ok() {
        task["chat"] = json!({"terminal": "b1-chat", "harness": "claude", "model": "opus",
            "status": "working"});
    }
    let upsert = json!({"machine": snapshot["machine"], "message": {"_tag": "Upsert", "seq": 9,
        "task": task}});
    app.apply(serde_json::from_value(upsert).unwrap());
}

/// Build box's b1 with a builder at work, its record open on Flow at the Build Step.
fn on_flow(app: &mut App) {
    with_agents(
        app,
        json!([{"name": "build-1", "role": "builder",
        "status": "working", "now": "Slice 4 of 6", "run": "r1"}]),
    );
    let mut flow: serde_json::Value =
        serde_json::from_str::<serde_json::Value>(FLOWS).unwrap()["before"].clone();
    flow["lanes"][1]["nodes"][0]["agent"] = json!("build-1");
    let detail = record(json!({"flow": flow}));
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_record(
        "inst-build".into(),
        "r1".into(),
        "Build box".into(),
        Some("flow"),
    );
    harness.fake.push("runDetail", Ok(detail));
    harness.settle(app);
}

fn event(value: serde_json::Value) -> TerminalEvent {
    serde_json::from_value(value).unwrap()
}

/// The recorded stream arrives once the tab is laid out, as a live one does.
fn poll(app: &mut App, t: f64, _: &mut rune::Tx) -> bool {
    if t <= 0.2 {
        return false;
    }
    [Side::Shown, Side::Beside, Side::Step, Side::Popped(0)]
        .into_iter()
        .filter(|side| {
            app.pane(*side).is_some() && app.pane_mut(*side).is_some_and(|held| replay(held))
        })
        .count()
        > 0
}

fn replay(tab: &mut Tab) -> bool {
    if tab.at.is_some() || tab.ended.is_some() {
        return false;
    }
    let state = std::env::var("STATE").unwrap_or_default();
    if state == "connecting" {
        return false;
    }
    let replay = std::env::var("REPLAY").unwrap_or("fixtures/terminal/herdr-ls.ndjson".into());
    for line in std::fs::read_to_string(replay).unwrap().lines() {
        let shown = serde_json::from_str::<TerminalEvent>(line).unwrap();
        if state == "nopane" || state == "failed" {
            break;
        }
        tab.shown(shown);
    }
    match state.as_str() {
        "ended" => tab.shown(event(
            json!({"_tag": "Ended", "reason": "core's connection exited 1"}),
        )),
        "failed" => {
            tab.failed_with("Build box's core: SocketError: An error occurred during Read".into())
        }
        "nopane" => tab.shown(event(json!({"_tag": "NoPane",
            "at": {"session": null, "workspace": "Bump effect", "tab": null}}))),
        _ => {}
    }
    true
}

fn main() {
    let mut app = rune::App::new(AppSpec {
        fonts: rune_theme_opencode::FONTS,
        families: rune_theme_opencode::FAMILIES,
        poll: Some(poll),
        ..AppSpec::new("Collie", (1280.0, 860.0), init, view)
    });
    if std::env::var("POPPED").is_ok() {
        app.shared_window(collie_desktop_board::shell::panes::window(
            0,
            "builder · Build box",
        ));
    }
    app.run();
}
