//! The board, an open record, the Machines page and Settings from the test Flock on a fake core, for headless snapshots that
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

fn machines(app: &mut App) {
    let pc = json!({ "profile": "local", "name": "mk-pc" });
    let vm = json!({ "profile": "p-vm", "name": "vm-mk", "target": "mk@vm-mk" });
    let snapshot = |installation: &str, machine: &Value| {
        json!({
        "machine": { "installation": installation, "profile": machine["profile"], "name": machine["name"] },
        "message": { "_tag": "Snapshot", "installation": installation, "build": "1.32.0",
            "protocol": 5, "herds": [], "tasks": [], "seq": 0 } })
    };
    let own = |machine: &Value, values: Value| {
        json!({ "_tag": "OwnRead", "machine": machine,
        "reading": { "values": values, "at": 1.0, "problem": null, "unsupported": false } })
    };
    let link = json!({ "installation": "i-vm", "name": "vm-mk", "dials": "out", "url": null,
        "state": "live", "since": null, "failure": null, "transport": "ssh",
        "direct": "wss://vm-mk:4100 refused the connection" });
    for item in [
        json!({ "_tag": "Routed", "machine": pc }),
        json!({ "_tag": "Routed", "machine": vm }),
        snapshot("i-pc", &pc),
        snapshot("i-vm", &vm),
        json!({ "_tag": "Synced", "part": "settings", "machine": pc, "failed": null }),
        json!({ "_tag": "Synced", "part": "settings", "machine": vm, "failed": null }),
        json!({ "_tag": "Doctored", "machine": pc, "run": { "steps": [], "ready": true, "reason": null, "at": 1 } }),
        json!({ "_tag": "Doctored", "machine": vm, "run": { "steps": [], "ready": true, "reason": null, "at": 1 } }),
        json!({ "_tag": "Linked", "machine": vm, "link": link }),
        own(
            &pc,
            json!({ "projectsRoot": "/home/mk/work", "harnesses": ["claude", "codex"], "remembered": [] }),
        ),
        own(&vm, json!({ "harnesses": ["claude"], "remembered": [] })),
    ] {
        let item: collie_desktop_protocol::generated::FlockItem =
            serde_json::from_value(item).unwrap();
        app.apply(item.clone());
        app.pages.machines.heard(&item);
    }
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_page(collie_desktop_board::shell::Page::Machines);
    harness.fake.push(
        "updates",
        Ok(json!({ "version": "1.32.0", "news": { "_tag": "Checking" } })),
    );
    harness.fake.push(
        "credentials",
        Ok(json!({ "gitlab": null, "helle": false, "linear": false,
        "host": "gitlab.example.com", "tokenPage": "https://gitlab.example.com/new" })),
    );
    harness.settle(app);
}

fn machines_checks(app: &mut App) {
    machines(app);
    app.pages.machines.checks.insert("p-vm".into());
}

fn settings(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    harness.fake.will_answer("catalogues", Ok(json!([])));
    harness
        .fake
        .will_answer("connectionReadings", Ok(json!([])));
    harness.fake.will_answer("slackUserChannels", Ok(json!([])));
    app.open_page(collie_desktop_board::shell::Page::Settings);
    let edit = |value: Value| json!({ "value": value, "at": "2026-12-09T09:30:00.000Z", "from": "vm-mk", "differed": false });
    harness.fake.push(
        "flockSettings",
        Ok(json!({ "settings": {
            "trust": edit(json!("never")),
            "quiet_ms": edit(json!(900000)),
            "notifications.run-done": edit(json!(false)),
        }, "synced": [] })),
    );
    harness.fake.push("settings", Ok(json!({})));
    harness.fake.push(
        "credentials",
        Ok(json!({ "gitlab": null, "helle": false, "linear": false,
        "host": "gitlab.example.com", "tokenPage": "https://gitlab.example.com/new" })),
    );
    harness.fake.push(
        "updates",
        Ok(json!({ "version": "1.32.0", "news": { "_tag": "UpToDate", "version": "1.32.0" } })),
    );
    harness.fake.push(
        "slackUser",
        Ok(json!({ "signedIn": null, "trouble": null })),
    );
    harness.settle(app);
}

fn artefact(
    run: &str,
    id: &str,
    title: &str,
    role: &str,
    media: &str,
    bytes: &[u8],
    seen: bool,
) -> Value {
    use sha2::Digest;
    json!({"installation": "inst-local", "machine": "Local", "item": {
        "installation": "inst-local", "id": id, "run": run, "kind": "file", "role": role,
        "title": title, "ref": format!("{role}:{title}"), "source": format!("/runs/{run}/{role}s/{title}"),
        "mediaType": media, "size": bytes.len(), "revision": 1,
        "digest": format!("{:x}", sha2::Sha256::digest(bytes)),
        "created": null, "updated": null, "registeredAt": "2026-12-08T09:00:00Z",
        "observedAt": "2026-12-08T09:00:00Z", "detectedAt": "2026-12-08T09:00:00Z",
        "seen": if seen { json!({"revision": 1, "at": "2026-12-08T10:00:00Z"}) } else { Value::Null },
        "sourceAvailability": "available", "retainedAvailability": "available", "reason": null}})
}

fn artefacts(app: &mut App) {
    use base64::Engine;
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_page(collie_desktop_board::shell::Page::Artefacts);
    let plan = b"# Seed the Strapi content\n\nThe seeder runs once per environment and is idempotent.\n\n## Steps\n\n1. Read the fixtures.\n2. Upsert each entry by slug.\n";
    let items = vec![
        artefact("r1", "a1", "plan.md", "plan", "text/markdown", plan, false),
        artefact(
            "r1",
            "a2",
            "review-findings.md",
            "handoff",
            "text/markdown",
            b"# Findings\n",
            false,
        ),
        artefact(
            "r2",
            "b1",
            "verify-typecheck.log",
            "evidence",
            "text/plain",
            b"$ bun run typecheck\n",
            true,
        ),
        artefact(
            "r77",
            "c1",
            "notes.txt",
            "report",
            "text/plain",
            b"notes\n",
            true,
        ),
    ];
    harness.fake.answer(
        "artefactSearch",
        Ok(json!({"items": items, "next": null, "complete": true,
            "machines": [{"installation": "inst-local", "machine": "Local", "state": "searched",
                "reason": null, "runs": 3, "indexed": 3}]})),
    );
    harness.settle(app);
    app.select_found(0);
    harness.fake.answer(
        "artefactRead",
        Ok(
            json!({"ref": "artefact:a1:1", "encoding": "base64", "size": plan.len(),
            "content": base64::engine::general_purpose::STANDARD.encode(plan)}),
        ),
    );
    harness.settle(app);
}

fn settings_chat_closed(app: &mut App) {
    settings(app);
    app.nav.chat.set_open(false);
}

fn settings_notifications(app: &mut App) {
    settings(app);
    app.pages.settings.section = "Notifications".into();
}

type Scene = (&'static str, fn(&mut App));

const SCENES: &[Scene] = &[
    ("board", board),
    ("record", record),
    ("asking", asking),
    ("step", step),
    ("machines", machines),
    ("machines-checks", machines_checks),
    ("settings", settings),
    ("settings-chat-closed", settings_chat_closed),
    ("settings-notifications", settings_notifications),
    ("artefacts", artefacts),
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
