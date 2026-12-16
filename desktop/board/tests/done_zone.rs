use collie_desktop_board::{App, view};
use rune::{Env, Runtime};
use serde_json::{Value, json};

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

#[test]
fn a_done_rows_day_and_time_are_read_on_the_clock_of_its_own_instant() {
    // SAFETY: this binary's only test, run before anything reads the zone.
    unsafe { std::env::set_var("TZ", "Europe/Copenhagen") };
    // Desktop on 26 Oct 2026 at 12:00 UTC, after summer time ended; the Task ended on
    // 24 Oct at 22:30 UTC, 00:30 on 25 Oct in Copenhagen's summer time.
    let now = 1_793_016_000_000.0;
    let ended = 1_792_881_000_000.0;
    let mut app = App::default();
    app.board.clock = Some(now);
    app.apply(
        serde_json::from_value(json!({
            "machine": {"installation": "inst-pc", "profile": "local", "name": "mk-pc"},
            "message": {"_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0",
                "protocol": 7, "files": true, "herds": [{"id": "h1"}], "seq": 1,
                "tasks": [{"id": "t-1", "name": "Refunds", "project": "content",
                    "state": "done", "phase": "done", "steps": [], "sentence": "Refunds landed.",
                    "age": "5m", "drift": null, "held": null, "heldBy": null, "decision": null,
                    "agents": [], "children": [], "mr": null, "branch": null,
                    "disposition": null, "landed": true, "ended": ended, "mrState": null,
                    "planReady": false, "offer": null, "run": "r-1", "runs": ["r-1"],
                    "at": ended}]},
        }))
        .unwrap(),
    );
    let mut runtime = Runtime::new(
        app,
        view,
        (1920.0, 1080.0),
        Env {
            system_dark: false,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    let tree = runtime.accessibility_json();
    let nodes = within(&tree);
    let day = nodes
        .iter()
        .find(|n| n["key"] == "done-day-0")
        .expect("Done's first day");
    assert_eq!(day["name"], "Yesterday");
    let row = nodes
        .iter()
        .find(|n| n["key"] == "done-t-1")
        .expect("the Done row");
    assert!(
        row["name"].as_str().unwrap().contains("25 Oct, 00:30"),
        "{}",
        row["name"]
    );
    assert!(
        runtime
            .elements()
            .iter()
            .any(|e| e.text.as_deref() == Some("00:30")),
        "the row's time"
    );
}
