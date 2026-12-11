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

/// One card in each state the card anatomy draws: working, question, parked, proposal, planning,
/// Ready to ship.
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
            "plan",
            "Retry refunds the gateway dropped",
            "quiet",
            "planning",
            json!({"planReady": true, "sentence": "The plan is ready for you to read."}),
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
                    "starred": false, "archived": false, "tasks": 6.0, "needs": 3.0}]}}),
    ] {
        app.apply(serde_json::from_value(item).unwrap());
    }
}

/// A planning Task's page, opened on Plan & chat with its Overview beside it.
fn planning(app: &mut App) {
    cards(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_card("inst-local:plan");
    let mut shown = detail(&json!(null));
    shown["detail"]["plan"] = json!({"spec": {"_tag": "Text", "truncated": false,
        "text": "# Retry refunds the gateway dropped\n\nRetry each dropped refund once, then ask.\n"},
        "tickets": []});
    harness.fake.push("runDetail", Ok(shown));
    harness.settle(app);
}

/// A planning Task's plan after comments were sent: one ticket revised and one new since.
fn plan_sent(app: &mut App) {
    cards(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_card("inst-local:plan");
    let mut shown = detail(&json!(null));
    shown["detail"]["plan"] = json!({"spec": {"_tag": "Text", "truncated": false,
        "text": "# Retry refunds the gateway dropped\n\nRetry each dropped refund once, then ask.\n\n## Scope\n\nOnly refunds the gateway acknowledged and then dropped.\n"},
        "tickets": [
            {"file": "01-find-dropped.md", "title": "Find the dropped refunds", "done": true},
            {"file": "02-retry-once.md", "title": "Retry each one once", "done": false},
            {"file": "03-ask-after.md", "title": "Ask a human after the retry", "done": false}
        ],
        "sent": {"at": "2026-11-10T09:21:00Z", "by": {"name": "mk", "origin": "human"},
            "added": ["issues/03-ask-after.md"],
            "revised": [{"file": "issues/02-retry-once.md", "sections": [
                {"heading": "## What to build", "added": ["Retry once, after 30 seconds.", "Record the retry on the refund."],
                    "removed": ["Retry until the gateway answers."]}]}],
            "removed": ["issues/04-alert.md"]}});
    harness.fake.push("runDetail", Ok(shown));
    harness.settle(app);
    app.show_plan_file("issues/02-retry-once.md".into());
    harness.fake.answer("runFile", Ok(json!({"ref": "plan:issues/02-retry-once.md", "encoding": "utf8",
        "content": "# 02: Retry each one once\n\n## What to build\n\nRetry once, after 30 seconds.\nRecord the retry on the refund.\n",
        "size": 96})));
    harness.settle(app);
}

/// Task b1's Review & test: a passed pipeline, one Check not proved, three criteria (one an
/// agent says is met), a `stage` link, and the diff.
fn review_test(app: &mut App) {
    review_test_on(app);
}

fn review_test_on(app: &mut App) -> Harness<App> {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    let url = "https://gitlab.example.com/mk/refunds/-/merge_requests/7";
    let card = json!({"machine": {"installation": "inst-build", "profile": "build", "name": "Build box"},
        "message": {"_tag": "Upsert", "seq": 3, "task": {"id": "b1", "name": "Refuse replayed refunds",
            "project": "content", "state": "done", "steps": [], "sentence": "", "age": "1m", "drift": null,
            "held": null, "heldBy": null, "decision": null, "agents": [], "children": [], "mr": url,
            "branch": "mk/refunds", "disposition": null, "landed": false, "ended": null, "mrState": null,
            "checks": null, "ready": false, "check": null, "reopened": null, "planReady": false,
            "offer": null, "run": "r1", "runs": ["r1", "r2"], "at": 1789560000000u64}}});
    app.apply(serde_json::from_value(card).unwrap());
    app.board.clock = Some(1_796_990_400_000.0);
    app.open_card("inst-build:b1");
    let check = |id: &str, name: &str, result: &str, at: &str| {
        json!({"id": id, "name": name,
        "result": result, "expect": "pass", "exit": if result == "pass" { 0 } else { 1 }, "at": at, "by": "collie"})
    };
    let mut shown = detail(&json!(null));
    shown["detail"]["status"] = json!("done");
    shown["detail"]["mr"] = json!({"_tag": "Details", "iid": "7", "project": "gitlab.example.com/mk/refunds",
        "title": "Refuse replayed refunds", "state": "opened", "author": "mk", "assignees": [],
        "sourceBranch": "mk/refunds", "targetBranch": "main", "pipeline": "passed", "approvals": "0 of 1",
        "unresolved": false, "notes": 0.0, "headSha": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
        "mergedSha": "", "updatedAt": 0.0, "url": url});
    shown["detail"]["verifications"] = json!([
        check("v1", "test", "pass", "2026-12-01T10:00:00Z"),
        check("v2", "test", "fail", "2026-12-01T11:00:00Z"),
        check("v3", "lint", "pass", "2026-12-01T11:00:00Z"),
    ]);
    shown["detail"]["diff"] = json!({"base": "abc", "live": false,
        "files": [{"path": "src/refunds.rs", "status": "modified", "added": 3, "removed": 1}]});
    harness.fake.push("runDetail", Ok(shown));
    harness.settle(app);
    app.show_tab("review");
    harness.settle(app);
    let spec = json!({"revision": 1.0, "at": "2026-12-01T09:00:00Z", "actor": "mk", "rationale": null,
        "objective": "Pay a refund once.", "done": null, "text": "", "tickets": [], "source": null});
    let criterion = |words: &str| json!({"ticket": "01-refunds", "criterion": words});
    let mut met = criterion("A refund is logged once");
    met["tick"] = json!({"ticked": true, "by": {"name": "r1-build-r1", "origin": "agent"}, "at": "2026-12-01T10:05:00Z"});
    harness.fake.answer("taskContext", Ok(json!({"task": "b1", "label": "Refuse replayed refunds",
        "instruction": null, "current": spec, "spec": spec, "revisions": [spec], "comparison": null,
        "activity": {"posts": [], "older": 0.0}, "decisions": [], "unresolved": [],
        "criteria": [criterion("A replayed refund is refused"), met, criterion("The ledger balances after a retry")]})));
    let stage = json!({"id": "art-stage", "run": "r2", "kind": "link", "role": "stage", "title": "stage",
        "ref": "link:stage", "source": "host", "mediaType": "text/uri-list", "size": 0, "revision": 1,
        "digest": "d", "registeredAt": "2026-12-01T11:00:00Z", "observedAt": "2026-12-01T11:00:00Z",
        "detectedAt": "2026-12-01T11:00:00Z", "seen": null, "sourceAvailability": "available",
        "retainedAvailability": "available", "reason": null, "url": "https://stage.refunds.example.com"});
    let run = |run: &str, workflow: &str, evidence: Value| {
        json!({"installation": "inst-build", "run": run,
        "workflow": workflow, "state": "done", "created": "2026-12-01T09:00:00Z", "finished": null,
        "evidence": evidence, "unavailable": null})
    };
    harness.fake.answer(
        "taskRuns",
        Ok(
            json!({"task": "b1", "runs": [run("r1", "implement", json!([])),
        run("r2", "stage", json!([stage]))], "older": 0.0, "unreadable": null}),
        ),
    );
    harness.fake.answer("taskChanges", Ok(json!({"task": "b1", "changes": [], "unresolved": [],
        "unreadable": null, "reviews": [{"installation": "inst-build", "run": "r1", "workflow": "implement",
            "source": "review", "agent": null, "synthesis": false, "revision": "1a2b3c4d", "change": null,
            "verdict": "nothing blocking", "findings": 2.0, "open": 0.0, "unavailable": null,
            "reviewed": null, "located": []}]})));
    harness.fake.answer("offers", Ok(review_offers()));
    let patch = "--- a/src/refunds.rs\n+++ b/src/refunds.rs\n@@ -1,3 +1,5 @@\n fn refund(id: &str) {\n-    pay(id);\n+    if seen(id) {\n+        return;\n+    }\n+    pay(id);\n }\n";
    harness.fake.answer(
        "runFile",
        Ok(json!({"ref": "diff:src/refunds.rs", "encoding": "utf8",
        "content": patch, "size": patch.len()})),
    );
    harness.settle(app);
    harness
}

/// Review & test with one comment drafted on the diff, so the tray is open beside it.
fn review_test_tray(app: &mut App) {
    review_test_on(app);
    use collie_desktop_board::record::review::{Anchor, Draft, Kind};
    let task = app.record.open.as_ref().and_then(|r| r.task.clone());
    app.record.keep_draft(
        ("inst-build".into(), "r1".into()),
        task,
        Draft {
            id: "d1".into(),
            anchor: Anchor::Diff {
                path: "src/refunds.rs".into(),
                side: rune_kit::diff::Side::New,
                first: 2,
                last: 4,
                lines: vec![
                    "    if seen(id) {".into(),
                    "        return;".into(),
                    "    }".into(),
                ],
                of: None,
            },
            kind: Kind::Comment,
            text: "Log the refused replay before returning.".into(),
        },
    );
}

/// The tray with Send back open on the note Desktop drafts.
fn review_test_send_back(app: &mut App) {
    review_test_tray(app);
    app.open_send_back();
}

fn review_offers() -> Value {
    json!([
        {"id": "release", "title": "Release", "workflow": "release", "arguments": null, "kind": "follow-up",
            "primary": true, "unavailable": null, "ships": "release",
            "confirm": "Release waits until the merge request is approved, then asks for your go."},
        {"id": "stage", "title": "Stage", "workflow": "stage", "arguments": null, "kind": "follow-up",
            "primary": false, "unavailable": null},
        {"id": "follow-up", "title": "Keep going on this", "workflow": "implement", "arguments": null,
            "kind": "follow-up", "primary": false, "unavailable": null}
    ])
}

/// Review & test with Release's confirmation open, naming what is not ticked or proved.
fn review_test_release(app: &mut App) {
    let harness = review_test_on(app);
    app.take_offer("release".into());
    harness.fake.answer("offers", Ok(review_offers()));
    harness.settle(app);
}

fn usage(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(1_791_446_400_000.0);
    app.nav.usage_asked = app.board.clock;
    app.open_page(collie_desktop_board::shell::Page::Usage);
    let window = |kind: &str, label: &str, used: u32, resets: &str| {
        json!({"kind": kind, "label": label, "model": null, "usedPercent": used,
            "resetsAt": resets, "reached": false})
    };
    let reading = |subscription: &str, plan: &str, source: &str, windows: Vec<Value>| {
        json!({"subscription": subscription, "account": format!("{subscription}:acct"),
            "accountLabel": "mk@example.com", "plan": plan, "windows": windows,
            "at": "2026-10-08T07:57:00Z", "source": source, "problem": null})
    };
    let claude = reading(
        "claude",
        "max",
        "claude-usage",
        vec![
            window("session", "Session", 60, "2026-10-08T12:00:00Z"),
            window("weekly", "Weekly", 31, "2026-10-12T08:00:00Z"),
            window("weekly-model", "Weekly Opus", 88, "2026-10-09T08:00:00Z"),
        ],
    );
    let chatgpt = reading(
        "chatgpt",
        "team",
        "codex-app-server",
        vec![
            window("session", "Session", 10, "2026-10-08T09:00:00Z"),
            window("weekly", "Weekly", 2, "2026-10-14T08:00:00Z"),
        ],
    );
    harness.fake.answer(
        "usage",
        Ok(json!([
            {"profile": "local", "name": "Local", "readings": [claude, chatgpt], "problem": null},
            {"profile": "build", "name": "Build box", "readings": [claude], "problem": null},
        ])),
    );
    let setting = |value: Value| {
        json!({"value": value, "at": "2026-10-08T07:00:00.000Z",
        "from": "Local", "differed": false})
    };
    harness.fake.push(
        "flockSettings",
        Ok(json!({"settings": {
            "harness": setting(json!("claude")), "model": setting(json!("opus")),
            "fallbacks": setting(json!("codex/gpt-6.2, claude")),
        }})),
    );
    harness.fake.answer("fallbacks", Ok(json!([{"profile": "local", "name": "Local", "problem": null,
        "fallbacks": [{"run": "r1", "agent": "builder", "on": "codex/gpt-6.2", "from": "claude/opus"}]}])));
    harness.settle(app);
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

fn schedules(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    let entry = |name: &str, cron: &str, paused: bool| {
        json!({
            "machine": {"installation": "inst-build", "hostname": "build"}, "name": name,
            "workflow": "self-improve", "checkout": "/src/collie", "cron": cron, "tz": "Europe/Copenhagen",
            "paused": paused, "start": {"workflow": "self-improve", "inputs": {}, "workspace": "/src/collie", "verify": []},
            "next": if paused { Value::Null } else { json!("2026-12-11T05:00:00.000Z") },
            "last": {"occurrence": "2026-12-04T05:00:00.000Z", "outcome": {"kind": "run", "run": "run-1", "status": "complete"}},
        })
    };
    app.open_page(collie_desktop_board::shell::Page::Schedules);
    harness.fake.answer("schedules", Ok(json!([
        {"installation": "inst-build", "profile": "build", "name": "Build box", "problem": null, "unreachable": false,
            "schedules": [entry("self-improve", "0 6 * * 5", false), entry("renovate", "0 7 1 * *", true)]},
        {"installation": "inst-local", "profile": "local", "name": "Local", "problem": null, "unreachable": false, "schedules": []},
    ])));
    harness.settle(app);
    app.open_new_schedule();
    if let Some(new) = app.pages.schedules.adding.as_mut() {
        new.changing = std::env::var_os("SCENE_CHANGING").is_some();
    }
}

fn parked(app: &mut App) {
    let park = json!({"cause": "no-progress", "kind": "needs-you", "since": "2026-12-09T09:40:00Z",
        "history": ["2026-12-09T10:05:00Z: rechecked failed — the same checks still fail",
            "2026-12-09T09:50:00Z: resumed resumed — the Slice ran one more round"],
        "healing": "run-83475d7c-heal-r1"});
    for line in FLOCK.lines() {
        let mut item: Value = serde_json::from_str(line).unwrap();
        if let Some(tasks) = item["message"]["tasks"].as_array_mut() {
            for task in tasks.iter_mut().filter(|task| task["run"] == "r1") {
                task["state"] = json!("blocked");
                task["park"] = park.clone();
            }
        }
        app.apply(serde_json::from_value(item).unwrap());
    }
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_card("inst-build:b1");
    let mut shown = detail(&json!(null));
    shown["detail"]["park"] = park;
    harness.fake.push("runDetail", Ok(shown));
    harness.settle(app);
}

fn proposal(id: &str, state: &str, proposed: &str, more: Value) -> Value {
    let mut item = json!({
        "id": id, "hash": format!("h-{id}"), "project": "content", "project_name": "Content",
        "archived": false, "task": "t1", "proposed": proposed,
        "rationale": "The seeder ran twice against prod last week and nobody noticed until the counts drifted.",
        "proposed_by": "the Project Manager", "proposed_at": "2026-12-08T09:12:00.000Z",
        "state": state, "text": null, "approver": null, "answered_at": null,
    });
    for (key, value) in more.as_object().into_iter().flatten() {
        item[key] = value.clone();
    }
    item
}

fn guidance_with(app: &mut App, guidance: Value) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.open_page(collie_desktop_board::shell::Page::Guidance);
    harness.fake.answer(
        "guidance",
        Ok(
            json!([{"installation": "inst-local", "profile": "local", "name": "Local",
            "guidance": guidance, "problem": null, "unreachable": false}]),
        ),
    );
    harness.settle(app);
}

/// The Archived page filtered to a Project whose name is long, with Tasks that ended each way.
fn archived(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    const DAY: f64 = 86_400_000.0;
    let now = 1_796_904_000_000.0;
    let installation = app.machines[0].machine.installation.clone();
    let long = "project-payments-platform";
    app.machines[0].projects.push(
        serde_json::from_value(json!({"installation": installation, "id": long,
            "name": "Payments platform: checkout, refunds and payouts", "starred": false,
            "archived": true, "tasks": 2.0, "needs": 0.0, "archivedAt": now - 26.0 * DAY}))
        .unwrap(),
    );
    let project = json!({"installation": installation, "id": long});
    app.open_archived(serde_json::from_value(project.clone()).unwrap());
    harness.fake.push(
        "flockSettings",
        Ok(json!({"settings": {"board.done_days": {"value": 7,
            "at": "2026-12-01T00:00:00.000Z", "from": "scene", "differed": false}}})),
    );
    let task = |id: &str, label: &str, days: f64, ending: Value, mr: Value, by: &str| {
        json!({"installation": installation, "task": id, "label": label, "projectId": project,
            "archivedAt": now - days * DAY, "run": "r1", "runs": 2.0, "workflow": "implement",
            "ending": ending, "mr": mr, "archivedBy": by})
    };
    let tasks = json!([
        task(
            "t1",
            "Show why a Run waits in collie status",
            7.0,
            json!("released"),
            json!("!689"),
            "age"
        ),
        task(
            "t2",
            "Checkout v2: cart step",
            8.0,
            json!("merged"),
            json!("!695"),
            "age"
        ),
        task(
            "t3",
            "Disk admission: one fixed floor for every Machine",
            9.0,
            json!("superseded"),
            json!("!694"),
            "age"
        ),
        task(
            "t4",
            "Try one build cache shared between Runs",
            21.0,
            json!("stopped"),
            Value::Null,
            "hand"
        ),
        task(
            "t5",
            "Renovate the payment SDKs, week 41",
            40.0,
            Value::Null,
            json!("!598"),
            "age"
        ),
    ]);
    harness
        .fake
        .answer("finishedTasks", Ok(json!({"tasks": tasks, "next": null})));
    while harness
        .fake
        .answer("finishedTasks", Ok(json!({"tasks": [], "next": null})))
    {}
    harness.settle(app);
}

fn done_days(harness: &Harness<App>, days: f64) {
    harness.fake.push(
        "flockSettings",
        Ok(json!({"settings": {"board.done_days": {"value": days,
            "at": "2026-12-01T00:00:00.000Z", "from": "scene", "differed": false}}})),
    );
}

/// A Finished, landed card's menu, offering Archive, on a board of that card alone.
fn finished_menu(app: &mut App) {
    for line in FLOCK.lines() {
        let mut item: Value = serde_json::from_str(line).unwrap();
        if let Some(tasks) = item["message"]["tasks"].as_array_mut() {
            tasks.retain(|task| task["landed"] == true);
        }
        app.apply(serde_json::from_value(item).unwrap());
    }
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    let key = app
        .placed()
        .into_iter()
        .find(|card| collie_desktop_board::board::cards::archivable(card.task))
        .expect("the test Flock has a landed Finished Task")
        .key;
    app.board.menu = Some(key);
    app.watch_done_days();
    done_days(&harness, 7.0);
    harness.settle(app);
}

/// An archived Task's record, opened from the Archived page: read-only, with Restore to Done.
fn archived_task(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    let installation = app.machines[0].machine.installation.clone();
    let task: collie_desktop_protocol::generated::FinishedTask = serde_json::from_value(json!({
        "installation": installation, "task": "t-archived",
        "label": "Show why a Run waits in collie status", "projectId": null,
        "archivedAt": 1_796_904_000_000.0 - 7.0 * 86_400_000.0, "run": "r1", "runs": 1.0,
        "workflow": "implement", "ending": "released", "mr": "!689", "archivedBy": "age"}))
    .unwrap();
    app.watch_done_days();
    done_days(&harness, 7.0);
    app.open_archived_task(task, "r1".into());
    app.show_tab("flow");
    let flows: Value = serde_json::from_str(FLOWS).unwrap();
    harness.fake.push("runDetail", Ok(detail(&flows["asking"])));
    harness.settle(app);
}

fn workflow(
    id: &str,
    title: &str,
    description: &str,
    layer: &str,
    inputs: Value,
    metadata: Value,
) -> Value {
    let drawn = json!({"schema": null, "limits": []});
    json!({"id": id, "title": title, "description": description, "layer": layer,
        "path": format!("/home/mk/.collie/{layer}/workflows/{id}.workflow.ts"), "inputs": inputs,
        "options": [{"name": "workspace", "meaning": "The checkout the Run works in"}],
        "success": drawn, "error": drawn, "metadata": metadata, "broken": null, "files": []})
}

fn workflows(app: &mut App) {
    board(app);
    let harness = Harness::<App>::new();
    app.core = Some(harness.core.clone());
    app.nav.chat.set_open(false);
    app.open_page(collie_desktop_board::shell::Page::Workflows);
    let implement = workflow(
        "implement",
        "Implement",
        "Builds a plan's tickets one at a time, reviews each and opens a merge request once every check passes.",
        "user",
        json!([
            {"name": "plan", "required": true, "strategy": null, "limits": [],
                "schema": {"type": "string", "description": "The plan to build: a run's plan directory or a spec"}},
            {"name": "recovery", "required": false, "strategy": "previous-run", "limits": [],
                "schema": {"type": "string", "description": "A parked Run to carry on from"}},
            {"name": "then", "required": false, "strategy": null, "limits": [],
                "schema": {"anyOf": [
                    {"type": "string", "enum": [""], "title": "Ask at the merge request"},
                    {"type": "string", "enum": ["finish"], "title": "End at the merge request"},
                    {"type": "string", "enum": ["release"], "title": "Release it"}
                ], "description": "What happens once the merge request is green"}},
        ]),
        json!({
            "followUps": [{"id": "release", "title": "Release it", "workflow": "release", "when": "succeeded"}],
            "actions": [{"id": "retro", "title": "Look back on it", "workflow": "self-improve"}],
            "connections": {
                "needs": {"gitlab": {"with": "Opens and updates the merge request"}},
                "uses": {"slack": {"with": "Posts when it needs you", "without": "Toasts only"}},
            },
        }),
    );
    let others = [
        ("plan", "Plan", "Turns a goal into a spec and tickets."),
        (
            "review",
            "Review",
            "Reviews a merge request and reports findings.",
        ),
        (
            "self-improve",
            "Self-improve: file and fix what Collie's own runs show",
            "Files what its runs show and fixes it.",
        ),
        ("renovate", "Renovate", "Upgrades dependencies."),
    ]
    .map(|(id, title, about)| workflow(id, title, about, "shipped", json!([]), json!({})));
    let mut all = vec![implement];
    all.extend(others);
    harness.fake.answer(
        "definitions",
        Ok(json!({"connectionUses": [], "workflows": all, "problems": [],
            "personas": [
                {"name": "implementer", "description": "Builds a ticket.", "body": "You build.", "layer": "baseline", "path": "/x/personas/implementer.md", "extends": null},
                {"name": "reviewer", "description": "Reviews a change.", "body": "You review.", "layer": "baseline", "path": "/x/personas/reviewer.md", "extends": null},
            ],
            "errors": []})),
    );
    harness.settle(app);
    app.pages.workflows.chosen = Some("workflow:implement".into());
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

fn guidance(app: &mut App) {
    let answered = json!({"approver": "mk", "answered_at": "2026-12-08T10:40:00.000Z"});
    let mut edited = answered.clone();
    edited["text"] =
        json!("Seed prod only from a tagged release, and say which tag in the Run's summary.");
    guidance_with(
        app,
        json!([
            proposal(
                "g1",
                "pending",
                "Run the Strapi seeder against prod only from a tagged release.",
                json!({})
            ),
            proposal(
                "g2",
                "accepted",
                "Seed prod only from a tagged release.",
                edited
            ),
            proposal(
                "g3",
                "rejected",
                "Skip review for seeder-only changes.",
                answered
            ),
        ]),
    );
}

fn guidance_empty(app: &mut App) {
    guidance_with(app, json!([]));
}

fn guidance_write(app: &mut App) {
    guidance(app);
    let mut local: Value = serde_json::from_str(
        FLOCK
            .lines()
            .find(|line| line.contains("\"Snapshot\""))
            .unwrap(),
    )
    .unwrap();
    local["message"]["projects"] = json!([{"installation": "inst-local", "id": "content",
        "name": "Content", "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0}]);
    app.apply(serde_json::from_value(local).unwrap());
    app.write_guidance();
    if let Some(writing) = app.pages.guidance.writing.as_mut() {
        writing.text =
            rune::TextEdit::new(String::from("Keep each seeder run under its own Task."));
    }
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
    ("cards", cards),
    ("planning", planning),
    ("plan-sent", plan_sent),
    ("review-test", review_test),
    ("review-test-release", review_test_release),
    ("review-test-tray", review_test_tray),
    ("review-test-send-back", review_test_send_back),
    ("usage", usage),
    ("machines", machines),
    ("machines-checks", machines_checks),
    ("settings", settings),
    ("settings-chat-closed", settings_chat_closed),
    ("settings-notifications", settings_notifications),
    ("schedules", schedules),
    ("parked", parked),
    ("guidance", guidance),
    ("guidance-empty", guidance_empty),
    ("guidance-write", guidance_write),
    ("archived", archived),
    ("finished-menu", finished_menu),
    ("archived-task", archived_task),
    ("workflows", workflows),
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
