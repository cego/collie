//! The Artefacts page: the Flock's retained material searched across Runs and Machines through
//! the fake core, each result opened on its owning Run's record.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::record::artefacts::Preview;
use collie_desktop_board::shell::Page;
use rune::Runtime;
use rune::edit::TextEdit;
use serde_json::{Value, json};
use support::{flock_app, path_of, runtime, said, settle, tap, tap_label};

fn item(installation: &str, run: &str, id: &str, title: &str, media: &str, bytes: &[u8]) -> Value {
    use sha2::Digest;
    json!({"installation": installation, "id": id, "run": run, "kind": "file", "role": "handoff",
        "title": title, "ref": format!("handoff:{title}"), "source": format!("/runs/{run}/handoffs/{title}"),
        "mediaType": media, "size": bytes.len(), "revision": 2,
        "digest": format!("{:x}", sha2::Sha256::digest(bytes)),
        "created": null, "updated": null, "registeredAt": "2026-01-01T00:00:00Z",
        "observedAt": "2026-11-01T00:00:00Z", "detectedAt": "2026-11-01T00:00:00Z", "seen": null,
        "sourceAvailability": "available", "retainedAvailability": "available", "reason": null})
}

fn found(machine: &str, item: Value) -> Value {
    json!({"installation": item["installation"], "machine": machine, "item": item})
}

fn searched(installation: &str, machine: &str, runs: i64, indexed: i64) -> Value {
    json!({"installation": installation, "machine": machine, "state": "searched", "reason": null,
        "runs": runs, "indexed": indexed})
}

fn away(installation: Value, machine: &str, reason: &str) -> Value {
    json!({"installation": installation, "machine": machine, "state": "unreachable",
        "reason": reason, "runs": 0, "indexed": 0})
}

fn page(items: Vec<Value>, next: Value, machines: Vec<Value>) -> Value {
    json!({"items": items, "next": next, "machines": machines, "complete": false})
}

fn notes_vm() -> Value {
    item(
        "i-vm",
        "r-old",
        "a1",
        "old-notes.md",
        "text/markdown",
        b"# Old notes\n",
    )
}

fn notes_pc() -> Value {
    item(
        "i-pc",
        "r-new",
        "b1",
        "new-notes.txt",
        "text/plain",
        b"new notes\n",
    )
}

fn detail(run: &str) -> Value {
    json!({
        "id": run, "dir": format!("/runs/{run}"), "title": "Build it", "status": "running",
        "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "None", "reason": "no review"},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0, "unstable": 0, "byCollie": 0},
            "slices": {"done": 0, "total": 0}, "rework": 0, "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [], "evidence": []
    })
}

/// The record a result opened, told its details and its Run's artefacts.
fn record_of(harness: &Harness<App>, runtime: &mut Runtime<App>, run: &str, items: Vec<Value>) {
    harness.fake.push(
        "runDetail",
        Ok(json!({"detail": detail(run), "asOf": null, "bytes": 100})),
    );
    settle(harness, runtime);
    harness
        .fake
        .answer("artefacts", Ok(json!({"items": items})));
    settle(harness, runtime);
}

fn opened(harness: &Harness<App>) -> Runtime<App> {
    let mut app = flock_app(harness);
    app.open_page(Page::Artefacts);
    runtime(app)
}

fn rows(runtime: &Runtime<App>) -> Vec<(String, String, bool)> {
    runtime
        .state
        .pages
        .artefacts
        .found
        .iter()
        .map(|one| {
            (
                one.found.installation.clone(),
                one.found.item.id.clone(),
                one.stale,
            )
        })
        .collect()
}

#[test]
fn the_page_searches_every_machine_names_what_it_could_not_search_and_loads_more_by_cursor() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    assert_eq!(harness.fake.asked_of("artefactSearch"), [json!({})]);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm())],
            json!("cursor-1"),
            vec![
                searched("i-vm", "vm", 3, 2),
                away(Value::Null, "laptop", "Desktop is not connected to it"),
            ],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "old-notes.md"));
    assert!(said(&runtime, "Run r-old"));
    assert!(said(&runtime, "vm · 1 artefact"));
    assert!(said(
        &runtime,
        "laptop was not searched: Desktop is not connected to it"
    ));
    assert!(said(
        &runtime,
        "vm has indexed 2 of its 3 retained Runs so far"
    ));
    let mut at = 200.0;
    tap(&mut runtime, "artefacts-more", &mut at);
    assert_eq!(
        harness.fake.asked_of("artefactSearch")[1],
        json!({"cursor": "cursor-1"})
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", notes_pc())],
            Value::Null,
            vec![
                searched("i-vm", "vm", 3, 3),
                searched("i-pc", "mk-pc", 1, 1),
            ],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        rows(&runtime),
        [
            ("i-vm".into(), "a1".into(), false),
            ("i-pc".into(), "b1".into(), false)
        ]
    );
    runtime.frame_at(at);
    assert!(runtime.find("artefacts-more").is_none());
}

#[test]
fn the_named_fields_and_unseen_filter_ask_again_and_a_late_answer_to_an_older_search_is_dropped() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let tree = runtime.accessibility_json().to_string();
    for name in [
        "Search names, descriptions, URLs and paths",
        "Run, as its id or machine:run",
        "Kind",
        "Role",
        "Show",
        "Search",
    ] {
        assert!(tree.contains(name), "{name} missing from {tree}");
    }
    runtime.update(|app, _| {
        let state = &mut app.pages.artefacts;
        state.query = TextEdit::new(" notes ");
        state.run = TextEdit::new("vm:r-old");
        state.kind = TextEdit::new("file");
        state.role = Some("handoff".into());
        app.search_artefacts();
    });
    let mut at = 100.0;
    tap(&mut runtime, "artefacts-unseen/segment1", &mut at);
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(
        asked[1..],
        [
            json!({"query": "notes", "run": "vm:r-old", "kind": "file", "role": "handoff"}),
            json!({"query": "notes", "run": "vm:r-old", "kind": "file", "role": "handoff", "unseen": true}),
        ]
    );
    // The first search, opened with the page, answers last of all.
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", notes_pc())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    assert!(rows(&runtime).is_empty());
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", notes_pc())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    assert!(rows(&runtime).is_empty());
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    assert_eq!(rows(&runtime), [("i-vm".into(), "a1".into(), false)]);

    // Reopening the page asks again; the answer to the search before it changes nothing.
    runtime.update(|app, _| {
        app.search_artefacts();
        app.open_page(Page::Board);
        app.open_page(Page::Artefacts);
    });
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", notes_pc())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    assert_eq!(rows(&runtime), [("i-vm".into(), "a1".into(), false)]);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    assert!(runtime.state.record.open.is_none());
}

#[test]
fn a_machine_gone_unreachable_keeps_its_earlier_results_visibly_stale_and_takes_no_seen_for_them() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm()), found("mk-pc", notes_pc())],
            Value::Null,
            vec![
                searched("i-vm", "vm", 1, 1),
                searched("i-pc", "mk-pc", 1, 1),
            ],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.search_artefacts());
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", notes_pc())],
            Value::Null,
            vec![
                away(json!("i-vm"), "vm", "its host did not answer in time"),
                searched("i-pc", "mk-pc", 1, 1),
            ],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        rows(&runtime),
        [
            ("i-pc".into(), "b1".into(), false),
            ("i-vm".into(), "a1".into(), true)
        ]
    );
    runtime.frame_at(100.0);
    assert!(said(
        &runtime,
        "Saved from an earlier search; vm is unreachable"
    ));
    runtime.update(|app, _| app.mark_found(1, true));
    let mut at = 200.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    let stale = within(&runtime.accessibility_json())
        .into_iter()
        .find(|node| node["key"] == "artefacts-preview")
        .cloned()
        .expect("the stale result's preview");
    let seen = within(&stale)
        .into_iter()
        .find(|node| node["key"] == "found-seen")
        .cloned()
        .expect("its seen control");
    assert!(
        seen["states"]
            .as_array()
            .is_some_and(|s| s.iter().any(|one| one == "disabled")),
        "{seen}"
    );

    tap(&mut runtime, "found-i-pc-r-new-b1", &mut at);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    read_as(&harness, &mut runtime, b"new notes\n");
    drawn(&mut runtime, at);
    let asked = harness.fake.asked_of("artefactSeen");
    assert_eq!(asked.len(), 1);
    assert_eq!(
        (
            &asked[0]["installation"],
            &asked[0]["runId"],
            &asked[0]["id"],
            &asked[0]["revision"]
        ),
        (&json!("i-pc"), &json!("r-new"), &json!("b1"), &json!(2))
    );
    // Nothing is marked here until the host says so.
    assert!(
        runtime.state.pages.artefacts.found[0]
            .found
            .item
            .seen
            .is_none()
    );
    let mut seen = notes_pc();
    seen["seen"] = json!({"revision": 2, "at": "2026-11-13T00:00:00Z"});
    harness.fake.answer("artefactSeen", Ok(seen));
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.pages.artefacts.found[0]
            .found
            .item
            .seen
            .as_ref()
            .map(|s| s.revision),
        Some(2)
    );
}

fn task_with(id: &str, name: &str, runs: &[&str]) -> Value {
    json!({
        "id": id, "name": name, "project": "content", "state": "active", "steps": [],
        "sentence": "Under way.", "age": "5m", "drift": null, "held": null, "heldBy": null,
        "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
        "disposition": null, "landed": false, "ended": null, "mrState": null,
        "planReady": false, "offer": null, "run": runs[0], "runs": runs, "at": 1_794_398_400_000.0,
    })
}

fn board_of(app: &mut App, installation: &str, profile: &str, name: &str, tasks: Vec<Value>) {
    app.apply(
        serde_json::from_value(json!({
            "machine": {"installation": installation, "profile": profile, "name": name},
            "message": {"_tag": "Snapshot", "installation": installation, "build": "0.35.0",
                "protocol": 5, "herds": [], "tasks": tasks, "seq": 1}
        }))
        .unwrap(),
    );
}

fn told_within(runtime: &Runtime<App>, key: &str) -> Vec<String> {
    runtime
        .elements()
        .into_iter()
        .filter(|e| e.path.split('/').any(|s| s == key))
        .filter_map(|e| e.text)
        .collect()
}

#[test]
fn artefacts_are_grouped_under_their_board_task_else_under_their_run() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    board_of(
        &mut app,
        "i-pc",
        "local",
        "mk-pc",
        vec![task_with("t-1", "Refunds", &["r-1", "r-2"])],
    );
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![
                found(
                    "mk-pc",
                    item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n"),
                ),
                found(
                    "mk-pc",
                    item("i-pc", "r-9", "c1", "loose.log", "text/plain", b"loose\n"),
                ),
                found(
                    "mk-pc",
                    item("i-pc", "r-2", "b1", "notes.txt", "text/plain", b"notes\n"),
                ),
            ],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    let task = told_within(&runtime, "artefacts-task-i-pc:t-1");
    for told in ["Refunds", "plan.md", "notes.txt"] {
        assert!(
            task.iter().any(|t| t.contains(told)),
            "{told} not under the Task: {task:?}"
        );
    }
    assert!(!task.iter().any(|t| t.contains("loose.log")));
    let run = told_within(&runtime, "artefacts-run-i-pc-r-9");
    for told in ["Run r-9", "loose.log"] {
        assert!(
            run.iter().any(|t| t.contains(told)),
            "{told} not under its Run: {run:?}"
        );
    }
}

#[test]
fn selecting_a_text_artefact_previews_its_task_run_role_and_opening_and_marks_it_seen() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    board_of(
        &mut app,
        "i-pc",
        "local",
        "mk-pc",
        vec![task_with("t-1", "Refunds", &["r-1"])],
    );
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    let bytes = b"# Plan\nFirst step: write the test.\n";
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item("i-pc", "r-1", "a1", "plan.md", "text/markdown", bytes),
            )],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-pc-r-1-a1", &mut at);
    assert!(
        harness.fake.asked_of("artefactSeen").is_empty(),
        "nothing is seen before its start shows"
    );
    use base64::Engine;
    harness.fake.answer(
        "artefactRead",
        Ok(
            json!({"ref": "artefact:a1:2", "encoding": "base64", "size": bytes.len(),
            "content": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        ),
    );
    settle(&harness, &mut runtime);
    drawn(&mut runtime, at);
    let seen = harness.fake.asked_of("artefactSeen");
    assert_eq!(
        (
            &seen[0]["installation"],
            &seen[0]["runId"],
            &seen[0]["id"],
            &seen[0]["revision"]
        ),
        (&json!("i-pc"), &json!("r-1"), &json!("a1"), &json!(2))
    );
    runtime.frame_at(at);
    let preview = told_within(&runtime, "artefacts-preview");
    for told in ["Refunds", "r-1", "handoff", "First step: write the test."] {
        assert!(
            preview.iter().any(|t| t.contains(told)),
            "{told} not in the preview: {preview:?}"
        );
    }
}

#[test]
fn filters_that_match_nothing_say_so_and_clearing_them_brings_the_list_back() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("no such thing");
        app.pages.artefacts.role = Some("plan".into());
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Nothing matches"));
    support::says_from_its_left(&runtime, "artefacts-empty");
    let mut at = 200.0;
    tap(&mut runtime, "artefacts-clear", &mut at);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({}))
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_some());
    assert!(!said(&runtime, "Nothing matches"));
}

#[test]
fn a_result_names_tasks_of_the_machine_its_run_belongs_to() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    let with_run = |id: &str, run: &str| {
        json!({
            "id": id, "name": id, "project": "content", "state": "active", "steps": [],
            "sentence": "Under way.", "age": "5m", "drift": null, "held": null, "heldBy": null,
            "decision": null, "agents": [], "children": [], "mr": null, "branch": null,
            "disposition": null, "landed": false, "ended": null, "mrState": null,
            "planReady": false, "offer": null, "run": run, "runs": [run], "at": 1_794_398_400_000.0,
        })
    };
    for (installation, profile, name, task) in [
        ("i-pc", "local", "mk-pc", "t-pc"),
        ("i-vm", "p-vm", "vm", "t-vm"),
    ] {
        app.apply(
            serde_json::from_value(json!({
                "machine": {"installation": installation, "profile": profile, "name": name},
                "message": {"_tag": "Snapshot", "installation": installation, "build": "0.35.0",
                    "protocol": 5, "herds": [], "tasks": [with_run(task, "r-same")], "seq": 1}
            }))
            .unwrap(),
        );
    }
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    let mut artefact = notes_vm();
    artefact["run"] = json!("r-same");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", artefact)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(
        path_of(&runtime, "artefacts-task-i-vm:t-vm").is_some(),
        "the result is under the Task of the Machine it belongs to"
    );
    assert!(
        path_of(&runtime, "artefacts-task-i-pc:t-pc").is_none(),
        "another Machine's Task with the same Run id is not"
    );
}

#[test]
fn opening_a_result_reaches_its_owning_runs_exact_artefact_and_back_returns_to_the_page() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.board.opened = Some("card-from-an-earlier-record".into()));
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    tap(&mut runtime, "artefacts-preview/found-open", &mut at);
    let record = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(
        (record.installation.as_str(), record.run.as_str()),
        ("i-vm", "r-old")
    );
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert_eq!(
        harness.fake.asked_of("runDetail"),
        [json!({"installation": "i-vm", "runId": "r-old"})]
    );
    record_of(
        &harness,
        &mut runtime,
        "r-old",
        vec![
            notes_vm(),
            item("i-vm", "r-old", "a0", "other.txt", "text/plain", b"other"),
        ],
    );
    runtime.update(|app, _| {
        app.apply(serde_json::from_value(json!({
        "machine": {"installation": "i-pc", "profile": "local", "name": "mk-pc"},
        "message": {"_tag": "Snapshot", "installation": "i-pc", "build": "0.35.0", "protocol": 5,
            "herds": [], "tasks": [], "seq": 1}
    })).unwrap())
    });
    assert_eq!(
        runtime
            .state
            .record
            .open
            .as_ref()
            .unwrap()
            .artefacts
            .selected,
        Some(("a1".into(), 2))
    );
    let read = harness.fake.asked_of("artefactRead");
    assert_eq!(
        (
            &read[0]["installation"],
            &read[0]["runId"],
            &read[0]["id"],
            &read[0]["revision"]
        ),
        (&json!("i-vm"), &json!("r-old"), &json!("a1"), &json!(2))
    );
    runtime.update(|app, _| app.back());
    assert_eq!(runtime.state.nav.page, Page::Artefacts);
    assert!(runtime.state.record.open.is_none());
}

#[test]
fn switching_results_during_a_read_cannot_show_or_acknowledge_the_earlier_one() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut link = item("i-pc", "r-new", "l1", "Dashboard", "", b"");
    link["digest"] = json!("");
    link["url"] = json!("https://example.com/dash");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm()), found("mk-pc", link.clone())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.open_found(0));
    record_of(&harness, &mut runtime, "r-old", vec![notes_vm()]);
    assert_eq!(harness.fake.asked_of("artefactRead").len(), 1);
    runtime.update(|app, _| {
        app.back();
        app.open_found(1);
    });
    record_of(&harness, &mut runtime, "r-new", vec![link]);
    // The earlier result's read answers only now.
    let bytes = b"# Old notes\n";
    use base64::Engine;
    harness.fake.answer(
        "artefactRead",
        Ok(
            json!({"ref": "artefact:a1:2", "encoding": "base64", "size": bytes.len(),
            "content": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        ),
    );
    settle(&harness, &mut runtime);
    std::thread::sleep(std::time::Duration::from_millis(200));
    settle(&harness, &mut runtime);
    let record = runtime.state.record.open.as_ref().unwrap();
    assert_eq!(record.run, "r-new");
    assert_eq!(record.artefacts.selected, Some(("l1".into(), 2)));
    assert!(matches!(record.artefacts.preview, Some(Preview::Link)));
    assert!(record.artefacts.bytes.is_none());
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    runtime.frame_at(100.0);
    assert!(!said(&runtime, "Old notes"));
}

fn read_as(harness: &Harness<App>, runtime: &mut Runtime<App>, bytes: &[u8]) {
    use base64::Engine;
    harness.fake.answer(
        "artefactRead",
        Ok(
            json!({"ref": "artefact", "encoding": "base64", "size": bytes.len(),
            "content": base64::engine::general_purpose::STANDARD.encode(bytes)}),
        ),
    );
    settle(harness, runtime);
}

fn drawn(runtime: &mut Runtime<App>, at: f64) {
    runtime.frame_at(at);
    collie_desktop_board::pages::artefacts::frame_drawn(runtime);
}

fn seen_at(mut item: Value) -> Value {
    item["seen"] = json!({"revision": item["revision"], "at": "2026-11-13T00:00:00Z"});
    item
}

#[test]
fn a_link_or_an_unread_start_is_not_marked_seen_by_selecting_it() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut link = item("i-pc", "r-new", "l1", "Dashboard", "", b"");
    link["digest"] = json!("");
    link["url"] = json!("https://example.com/dash");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", link), found("vm", notes_vm())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-pc-r-new-l1", &mut at);
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    harness
        .fake
        .answer("artefactRead", Err(CallError("vm did not answer".into())));
    settle(&harness, &mut runtime);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    runtime.frame_at(at);
    assert!(said(&runtime, "vm did not answer"));
}

#[test]
fn the_unseen_view_lets_go_of_what_was_just_seen_but_keeps_its_preview() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut at = 100.0;
    tap(&mut runtime, "artefacts-unseen/segment1", &mut at);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm()), found("mk-pc", notes_pc())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    read_as(&harness, &mut runtime, b"# Old notes\n");
    drawn(&mut runtime, at);
    harness.fake.answer("artefactSeen", Ok(seen_at(notes_vm())));
    settle(&harness, &mut runtime);
    runtime.frame_at(at + 100.0);
    runtime.frame_at(at + 1000.0);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_none());
    assert!(path_of(&runtime, "found-i-pc-r-new-b1").is_some());
    assert!(
        told_within(&runtime, "artefacts-preview")
            .iter()
            .any(|t| t.contains("old-notes.md"))
    );
}

#[test]
fn a_newer_revision_found_while_previewing_is_read_again_and_the_older_text_never_shows() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    runtime.update(|app, _| app.search_artefacts());
    let mut newer = notes_vm();
    newer["revision"] = json!(3);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", newer)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    // The read of revision 2 answers only now.
    read_as(&harness, &mut runtime, b"revision two\n");
    drawn(&mut runtime, at);
    assert!(!said(&runtime, "revision two"));
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    let reads = harness.fake.asked_of("artefactRead");
    assert_eq!(reads.last().map(|r| &r["revision"]), Some(&json!(3)));
    read_as(&harness, &mut runtime, b"revision three\n");
    drawn(&mut runtime, at + 100.0);
    assert!(said(&runtime, "revision three"));
    assert_eq!(
        harness
            .fake
            .asked_of("artefactSeen")
            .last()
            .map(|s| &s["revision"]),
        Some(&json!(3))
    );
}

#[test]
fn mark_all_seen_marks_every_unseen_artefact_of_the_tasks_runs_page_by_page() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    board_of(
        &mut app,
        "i-pc",
        "local",
        "mk-pc",
        vec![task_with("t-1", "Refunds", &["r-1", "r-2"])],
    );
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    let first = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", first.clone())],
            json!("more"),
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(
        asked[1..],
        [
            json!({"run": "i-pc:r-1", "unseen": true}),
            json!({"run": "i-pc:r-2", "unseen": true}),
        ]
    );
    let later = item("i-pc", "r-1", "a9", "later.md", "text/markdown", b"later\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", first)], json!("r1-next"), vec![])),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"run": "i-pc:r-1", "unseen": true, "cursor": "r1-next"}))
    );
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", later)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let seen: Vec<(Value, Value)> = harness
        .fake
        .asked_of("artefactSeen")
        .iter()
        .map(|s| (s["id"].clone(), s["revision"].clone()))
        .collect();
    assert_eq!(seen, [(json!("a1"), json!(2)), (json!("a9"), json!(2))]);
}

#[test]
fn a_result_opens_on_its_runs_record_in_one_click() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1/open", &mut at);
    let record = runtime
        .state
        .record
        .open
        .as_ref()
        .expect("the record opened");
    assert_eq!(
        (record.installation.as_str(), record.run.as_str()),
        ("i-vm", "r-old")
    );
    assert_eq!(runtime.state.nav.page, Page::Board);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
}

#[test]
fn searching_a_board_tasks_name_finds_the_artefacts_of_its_runs() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    board_of(
        &mut app,
        "i-pc",
        "local",
        "mk-pc",
        vec![task_with("t-1", "Refunds", &["r-1"])],
    );
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("artefactSearch")[1..],
        [json!({"query": "refunds"}), json!({"run": "i-pc:r-1"})]
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n"),
            )],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(
        told_within(&runtime, "artefacts-task-i-pc:t-1")
            .iter()
            .any(|t| t.contains("plan.md"))
    );
    assert!(!said(&runtime, "Nothing matches"));
}

#[test]
fn the_role_filter_lists_the_usual_roles_and_any_role_found() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut custom = notes_vm();
    custom["role"] = json!("design-notes");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", custom)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-role/artefacts-role-trigger",
        &mut at,
    );
    for role in [
        "Any role",
        "Other role…",
        "evidence",
        "handoff",
        "plan",
        "report",
        "context",
        "design-notes",
    ] {
        assert!(said(&runtime, role), "{role} is not offered");
    }
    tap_label(&mut runtime, "report", &mut at);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"role": "report"}))
    );
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

#[test]
fn a_seen_answer_from_before_a_new_search_cannot_overwrite_its_newer_revision() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.mark_found(0, true);
        app.search_artefacts();
    });
    let mut newer = notes_vm();
    newer["revision"] = json!(3);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", newer)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut old = notes_vm();
    old["seen"] = json!({"revision": 2, "at": "2026-11-13T00:00:00Z"});
    harness.fake.answer("artefactSeen", Ok(old));
    settle(&harness, &mut runtime);
    let item = &runtime.state.pages.artefacts.found[0].found.item;
    assert_eq!(item.revision, 3);
    assert!(item.seen.is_none());
}

#[test]
fn a_delayed_seen_answer_cannot_hide_a_row_search_returned_as_unseen() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.update(|app, _| app.toggle_unseen_artefacts());
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    let unseen = page(vec![found("vm", notes_vm())], Value::Null, vec![]);
    harness.fake.answer("artefactSearch", Ok(unseen.clone()));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.mark_found(0, true);
        app.search_artefacts();
    });
    harness.fake.answer("artefactSearch", Ok(unseen));
    settle(&harness, &mut runtime);
    harness.fake.answer("artefactSeen", Ok(seen_at(notes_vm())));
    settle(&harness, &mut runtime);
    runtime.frame_at(1000.0);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_some());
}

#[test]
fn enter_submits_a_named_search_field_and_the_result_controls_are_accessible() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut at = 100.0;
    tap(&mut runtime, "artefacts-query", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("notes".into()),
        mods: Default::default(),
    });
    runtime.frame_at(at + 16.0);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Enter,
        mods: Default::default(),
    });
    runtime.frame_at(at + 32.0);
    assert_eq!(
        harness.fake.asked_of("artefactSearch")[1],
        json!({"query": "notes"})
    );
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    let tree = runtime.accessibility_json();
    for label in ["Open", "Mark seen"] {
        assert!(
            within(&tree)
                .iter()
                .any(|node| node["role"] == "button" && node["name"] == label)
        );
    }
    assert!(said(&runtime, "2026-11-01T00:00:00Z"));
}

#[test]
fn a_start_read_while_another_page_shows_is_marked_seen_only_once_it_is_drawn() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    runtime.update(|app, _| app.open_page(Page::Board));
    read_as(&harness, &mut runtime, b"# Old notes\n");
    drawn(&mut runtime, at);
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
    runtime.update(|app, _| app.open_page(Page::Artefacts));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    drawn(&mut runtime, at + 100.0);
    drawn(&mut runtime, at + 200.0);
    let seen = harness.fake.asked_of("artefactSeen");
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0]["revision"], json!(2));
}

#[test]
fn open_stays_in_the_artefacts_page_beside_chat_and_sidebar() {
    let harness = Harness::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.state.nav.chat.set_open(true);
    runtime.state.nav.rail = Some(false);
    runtime.set_viewport((960.0, 720.0), 1.0);
    drawn(&mut runtime, 200.0);
    runtime.settle_all();
    runtime.frame(0.0);
    let ([_, top, _, height], _) = runtime.presented("artefacts-list").unwrap();
    let ([_, preview, _, _], _) = runtime.presented("artefacts-preview").unwrap();
    assert!(preview >= top + height, "the preview covers the results");
    let ([x, _, w, _], _) = runtime.presented("artefacts-page").unwrap();
    let ([left, _, width, _], _) = runtime.presented("open").unwrap();
    assert!(
        left + width <= x + w,
        "Open ends at {}, page at {}",
        left + width,
        x + w
    );
}

#[test]
fn a_long_task_name_leaves_mark_all_seen_inside_the_artefacts_page() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    board_of(
        &mut app,
        "i-vm",
        "p-vm",
        "vm",
        vec![task_with(
            "t-1",
            "Investigate intermittent authentication failures across deployments",
            &["r-old"],
        )],
    );
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.state.nav.chat.set_open(true);
    runtime.state.nav.rail = Some(false);
    runtime.state.nav.sidebar.set_width(360.0);
    runtime.set_viewport((960.0, 720.0), 1.0);
    drawn(&mut runtime, 200.0);
    runtime.settle_all();
    runtime.frame(0.0);
    let ([page_x, _, page_w, _], _) = runtime.presented("artefacts-page").unwrap();
    let ([x, _, w, _], _) = runtime.presented("artefacts-seen-all").unwrap();
    assert!(
        x >= page_x && x + w <= page_x + page_w,
        "Mark all seen spans {x}..{}, page {page_x}..{}",
        x + w,
        page_x + page_w
    );
}

#[test]
fn a_result_age_stays_inside_the_selection_and_selects_the_result() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.board.clock = Some(1_797_000_000_000.0);
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.state.nav.chat.set_open(true);
    runtime.state.nav.rail = Some(false);
    runtime.state.nav.sidebar.set_width(360.0);
    runtime.set_viewport((960.0, 720.0), 1.0);
    drawn(&mut runtime, 200.0);
    runtime.settle_all();
    runtime.frame(0.0);
    let pick = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("pick"))
        .unwrap();
    let age = runtime
        .elements()
        .into_iter()
        .find(|e| is_age(&e.text) && e.path.starts_with(&format!("{}/", pick.path)))
        .expect("the age");
    let [pick_x, _, pick_w, _] = pick.rect;
    let [age_x, _, age_w, _] = age.rect;
    assert!(
        age_x >= pick_x && age_x + age_w <= pick_x + pick_w,
        "Age spans {age_x}..{}, selection {pick_x}..{}",
        age_x + age_w,
        pick_x + pick_w
    );
    let (x, y) = runtime.find(&age.path).unwrap();
    runtime.invalidate();
    runtime.frame_at(400.0);
    runtime.pointer_move(x, y);
    runtime.frame_at(416.0);
    runtime.pointer_down(x, y);
    runtime.frame_at(450.0);
    runtime.pointer_up(x, y);
    runtime.frame_at(500.0);
    assert!(
        runtime.state.pages.artefacts.selected.is_some(),
        "pressing the age did not preview the result"
    );
}

fn is_age(text: &Option<String>) -> bool {
    text.as_deref().is_some_and(|t| t.ends_with(" ago"))
}

#[test]
fn a_text_preview_behind_the_title_bar_is_seen_only_after_scrolling_it_into_view() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.set_viewport((1720.0, 860.0), 1.0);
    let mut items = vec![found("vm", notes_vm())];
    items.extend((0..30).map(|i| {
        found(
            "vm",
            item(
                "i-vm",
                "r-old",
                &format!("extra-{i}"),
                "other.txt",
                "text/plain",
                b"extra",
            ),
        )
    }));
    harness
        .fake
        .answer("artefactSearch", Ok(page(items, Value::Null, vec![])));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    read_as(&harness, &mut runtime, b"# Old notes\n");
    runtime.frame_at(at);
    let ([_, y, _, h], _) = runtime.presented("artefacts-peek").unwrap();
    let ([_, top, _, _], _) = runtime.presented("artefacts-page").unwrap();
    runtime.update(|_, tx| tx.scroll_to_instant("artefacts-page", 0.0, y + h - top / 2.0));
    drawn(&mut runtime, at + 100.0);
    let ([_, y, _, h], _) = runtime.presented("artefacts-peek").unwrap();
    assert!(
        y + h > 0.0 && y + h < top,
        "preview ends at {}, page starts at {top}",
        y + h
    );
    assert!(harness.fake.asked_of("artefactSeen").is_empty());

    runtime.update(|_, tx| tx.scroll_to_instant("artefacts-page", 0.0, 0.0));
    drawn(&mut runtime, at + 200.0);
    assert_eq!(harness.fake.asked_of("artefactSeen").len(), 1);
}

#[test]
fn a_retained_export_of_a_hosted_artefact_previews_without_marking_it_seen() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    let mut page_export = notes_vm();
    page_export["url"] = json!("https://example.com/notes");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", page_export)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    read_as(&harness, &mut runtime, b"# Old notes\n");
    drawn(&mut runtime, at);
    assert!(said(&runtime, "# Old notes"));
    assert!(harness.fake.asked_of("artefactSeen").is_empty());
}

#[test]
fn load_more_supersedes_delayed_seen_answers_only_for_rows_it_returns() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.update(|app, _| app.toggle_unseen_artefacts());
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm()), found("mk-pc", notes_pc())],
            json!("more"),
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.mark_found(0, true);
        app.mark_found(1, true);
        app.more_artefacts();
    });
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(500.0);
    assert!(path_of(&runtime, "found-i-pc-r-new-b1").is_some());

    harness.fake.answer("artefactSeen", Ok(seen_at(notes_vm())));
    harness.fake.answer("artefactSeen", Ok(seen_at(notes_pc())));
    settle(&harness, &mut runtime);
    runtime.frame_at(1000.0);
    assert!(path_of(&runtime, "found-i-pc-r-new-b1").is_none());
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_some());
}

#[test]
fn a_search_already_waiting_on_the_flock_uses_the_hosts_unseen_state() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.update(|app, _| app.toggle_unseen_artefacts());
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.search_artefacts();
        app.mark_found(0, true);
    });
    harness.fake.answer("artefactSeen", Ok(seen_at(notes_vm())));
    settle(&harness, &mut runtime);
    runtime.frame_at(500.0);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_none());

    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm()), found("mk-pc", notes_pc())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(1000.0);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_some());
    assert!(path_of(&runtime, "found-i-pc-r-new-b1").is_some());
}

#[test]
fn load_more_shows_an_artefact_marked_unseen_elsewhere_after_bulk_seen() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.update(|app, _| app.toggle_unseen_artefacts());
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], json!("more"), vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-run-i-vm-r-old/artefacts-seen-all",
        &mut at,
    );
    let later = item("i-vm", "r-old", "a2", "later.txt", "text/plain", b"later");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", later.clone())],
            Value::Null,
            vec![searched("i-vm", "vm", 1, 1)],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("artefactSeen")[0]["id"], json!("a2"));
    harness
        .fake
        .answer("artefactSeen", Ok(seen_at(later.clone())));
    settle(&harness, &mut runtime);
    tap(&mut runtime, "artefacts-more", &mut at);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"unseen": true, "cursor": "more"}))
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", later)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(path_of(&runtime, "found-i-vm-r-old-a2").is_some());
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_some());
}

#[test]
fn a_receipt_returning_a_changed_role_leaves_the_submitted_role_results() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    runtime.update(|app, _| {
        app.pages.artefacts.role = Some("evidence".into());
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    let mut evidence = notes_vm();
    evidence["role"] = json!("evidence");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", evidence.clone())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    runtime.update(|app, _| app.mark_found(0, true));
    evidence["role"] = json!("plan");
    harness.fake.answer("artefactSeen", Ok(seen_at(evidence)));
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(path_of(&runtime, "found-i-vm-r-old-a1").is_none());
    assert!(
        told_within(&runtime, "artefacts-preview")
            .iter()
            .any(|t| t.contains("plan · file · Seen"))
    );
}

#[test]
fn a_seen_answer_naming_a_newer_revision_reads_the_preview_again() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(&mut runtime, "found-i-vm-r-old-a1", &mut at);
    read_as(&harness, &mut runtime, b"revision two\n");
    drawn(&mut runtime, at);
    let mut current = notes_vm();
    current["revision"] = json!(3);
    current["seen"] = json!({"revision": 2, "at": "2026-11-13T00:00:00Z"});
    harness.fake.answer("artefactSeen", Ok(current));
    settle(&harness, &mut runtime);
    drawn(&mut runtime, at + 100.0);
    runtime.frame_at(at + 1000.0);
    assert!(!said(&runtime, "revision two"));
    let reads = harness.fake.asked_of("artefactRead");
    assert_eq!(reads.last().map(|r| &r["revision"]), Some(&json!(3)));
}

fn refunds_page(harness: &Harness<App>, runs: &[&str]) -> Runtime<App> {
    let mut app = flock_app(harness);
    board_of(
        &mut app,
        "i-pc",
        "local",
        "mk-pc",
        vec![task_with("t-1", "Refunds", runs)],
    );
    app.open_page(Page::Artefacts);
    runtime(app)
}

#[test]
fn a_task_name_page_updates_the_unseen_state_of_an_already_listed_artefact() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.toggle_unseen_artefacts();
    });
    let plan = item(
        "i-pc",
        "r-1",
        "a1",
        "refunds.md",
        "text/markdown",
        b"# Refunds\n",
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", plan.clone())],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"run": "i-pc:r-1", "unseen": true}))
    );
    runtime.update(|app, _| app.mark_found(0, true));
    harness
        .fake
        .answer("artefactSeen", Ok(seen_at(plan.clone())));
    settle(&harness, &mut runtime);
    runtime.frame_at(1000.0);
    assert!(path_of(&runtime, "found-i-pc-r-1-a1").is_none());

    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", plan)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(2000.0);
    assert!(path_of(&runtime, "found-i-pc-r-1-a1").is_some());
}

#[test]
fn mark_all_seen_stays_offered_while_later_pages_may_hold_unseen_files() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    let plan = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("mk-pc", seen_at(plan))],
            json!("more"),
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    assert_eq!(
        harness.fake.asked_of("artefactSearch")[1..],
        [json!({"run": "i-pc:r-1", "unseen": true})]
    );
}

#[test]
fn a_task_name_search_keeps_to_the_run_filter() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1", "r-2"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    for (run, by_task) in [
        ("mk-pc:r-2", vec![json!({"run": "i-pc:r-2"})]),
        ("r-2", vec![json!({"run": "i-pc:r-2"})]),
        ("vm:r-2", vec![]),
        ("r-7", vec![]),
    ] {
        let before = harness.fake.asked_of("artefactSearch").len();
        runtime.update(|app, _| {
            app.pages.artefacts.query = TextEdit::new("refunds");
            app.pages.artefacts.run = TextEdit::new(run);
            app.search_artefacts();
        });
        harness
            .fake
            .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
        settle(&harness, &mut runtime);
        let mut want = vec![json!({"query": "refunds", "run": run})];
        want.extend(by_task);
        assert_eq!(
            harness.fake.asked_of("artefactSearch")[before..],
            want,
            "{run}"
        );
        if want.len() > 1 {
            harness
                .fake
                .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
            settle(&harness, &mut runtime);
        }
    }
}

#[test]
fn mark_all_seen_keeps_the_submitted_query_whatever_the_search_field_now_says() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("plan");
        app.pages.artefacts.run = TextEdit::new("r-1");
        app.search_artefacts();
    });
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n"),
            )],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        board_of(
            app,
            "i-pc",
            "local",
            "mk-pc",
            vec![task_with("t-1", "Plan", &["r-1"])],
        );
    });
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"query": "plan", "run": "i-pc:r-1", "unseen": true}))
    );
}

#[test]
fn mark_all_seen_reports_the_owning_machine_lost_between_bulk_pages() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-run-i-vm-r-old/artefacts-seen-all",
        &mut at,
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", notes_vm())],
            json!("next"),
            vec![searched("i-vm", "vm", 1, 1)],
        )),
    );
    settle(&harness, &mut runtime);
    harness.fake.answer("artefactSeen", Ok(seen_at(notes_vm())));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![],
            Value::Null,
            vec![away(Value::Null, "vm", "connection lost")],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(at);
    assert!(said(&runtime, "Mark all seen is incomplete"));
    assert!(said(&runtime, "vm was not searched: connection lost"));
}

#[test]
fn a_task_name_search_waits_for_its_last_run_and_reports_incomplete_coverage() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1", "r-2"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![],
            Value::Null,
            vec![searched("i-pc", "mk-pc", 2, 2)],
        )),
    );
    settle(&harness, &mut runtime);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![],
            Value::Null,
            vec![searched("i-pc", "mk-pc", 1, 1)],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(1000.0);
    let pending = (
        said(&runtime, "Searching each Machine"),
        said(&runtime, "Nothing matches"),
    );

    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![],
            Value::Null,
            vec![away(Value::Null, "mk-pc", "connection lost")],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(2000.0);
    let finished = (
        said(&runtime, "Searching each Machine"),
        said(&runtime, "Nothing matches"),
        said(&runtime, "mk-pc was not searched: connection lost"),
    );
    assert_eq!((pending, finished), ((true, false), (false, false, true)));
}

#[test]
fn a_host_that_repeats_its_cursor_is_not_asked_again_and_says_so() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    let plan = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", plan)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("stuck"), vec![])));
    settle(&harness, &mut runtime);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("stuck"), vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    for _ in 0..2 {
        harness
            .fake
            .answer("artefactSearch", Ok(page(vec![], json!("again"), vec![])));
        settle(&harness, &mut runtime);
    }
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(
        asked[1..],
        [
            json!({"run": "i-pc:r-1", "unseen": true}),
            json!({"run": "i-pc:r-1", "unseen": true, "cursor": "stuck"}),
            json!({"query": "refunds"}),
            json!({"run": "i-pc:r-1"}),
            json!({"run": "i-pc:r-1", "cursor": "again"}),
        ]
    );
    runtime.frame_at(at);
    assert!(said(
        &runtime,
        "A host sent the same page again. Collie stopped loading more."
    ));
}

#[test]
fn seen_pages_stops_a_cursor_cycle_instead_of_looping() {
    use collie_desktop_board::pages::artefacts::STUCK;

    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    let plan = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", plan)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    for next in ["b", "a"] {
        harness
            .fake
            .will_answer("artefactSearch", Ok(page(vec![], json!(next), vec![])));
    }
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("a"), vec![])));
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(
        asked[1..],
        [
            json!({"run": "i-pc:r-1", "unseen": true}),
            json!({"run": "i-pc:r-1", "unseen": true, "cursor": "a"}),
            json!({"run": "i-pc:r-1", "unseen": true, "cursor": "b"}),
        ]
    );
    assert_eq!(runtime.state.pages.artefacts.failed.as_deref(), Some(STUCK));
}

#[test]
fn concurrent_seen_pages_walks_keep_stuck_when_both_repeat_a_cursor() {
    use collie_desktop_board::pages::artefacts::STUCK;

    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1", "r-2"]);
    let plan = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", plan)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    for _ in 0..2 {
        harness
            .fake
            .will_answer("artefactSearch", Ok(page(vec![], json!("a"), vec![])));
    }
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("a"), vec![])));
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("a"), vec![])));
    settle(&harness, &mut runtime);
    assert_eq!(harness.fake.asked_of("artefactSearch").len(), 5);
    assert_eq!(runtime.state.pages.artefacts.failed.as_deref(), Some(STUCK));
}

#[test]
fn seen_pages_stops_at_its_page_limit() {
    use collie_desktop_board::pages::artefacts::MAX_PAGES;

    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    let plan = item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n");
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("mk-pc", plan)], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-1/artefacts-seen-all",
        &mut at,
    );
    for page_no in 2..=MAX_PAGES {
        harness.fake.will_answer(
            "artefactSearch",
            Ok(page(vec![], json!(format!("page-{page_no}")), vec![])),
        );
    }
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("page-1"), vec![])));
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(asked.len(), 1 + MAX_PAGES);
    assert!(runtime.state.pages.artefacts.failed.is_some());
}

#[test]
fn task_name_pagination_stops_a_cursor_cycle_instead_of_looping() {
    use collie_desktop_board::pages::artefacts::STUCK;

    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    for next in ["a", "b", "a"] {
        harness
            .fake
            .will_answer("artefactSearch", Ok(page(vec![], json!(next), vec![])));
    }
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(
        asked[2..],
        [
            json!({"run": "i-pc:r-1"}),
            json!({"run": "i-pc:r-1", "cursor": "a"}),
            json!({"run": "i-pc:r-1", "cursor": "b"}),
        ]
    );
    assert_eq!(runtime.state.pages.artefacts.failed.as_deref(), Some(STUCK));
    runtime.frame_at(1000.0);
    assert!(!said(&runtime, "Searching each Machine"));
}

#[test]
fn task_name_pagination_stops_at_its_page_limit() {
    use collie_desktop_board::pages::artefacts::MAX_PAGES;

    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    for page_no in 1..=MAX_PAGES {
        harness.fake.will_answer(
            "artefactSearch",
            Ok(page(vec![], json!(format!("page-{page_no}")), vec![])),
        );
    }
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("artefactSearch");
    assert_eq!(asked.len(), 2 + MAX_PAGES);
    assert!(runtime.state.pages.artefacts.failed.is_some());
    runtime.frame_at(1000.0);
    assert!(!said(&runtime, "Searching each Machine"));
}

#[test]
fn a_name_search_bounds_its_task_rpc_fan_out() {
    use collie_desktop_board::pages::artefacts::{TASK_SEARCH_AT_ONCE, TASK_SEARCH_MAX};

    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    let tasks: Vec<Value> = (0..TASK_SEARCH_MAX + 8)
        .map(|i| {
            let runs: Vec<String> = (0..3).map(|n| format!("r-{i}-{n}")).collect();
            let refs: Vec<&str> = runs.iter().map(String::as_str).collect();
            task_with(&format!("t-{i}"), &format!("Refunds {i}"), &refs)
        })
        .collect();
    board_of(&mut app, "i-pc", "local", "mk-pc", tasks);
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("artefactSearch");
    let concurrent = asked.len() - 2;
    assert!(
        concurrent <= TASK_SEARCH_AT_ONCE,
        "started {concurrent} task searches at once"
    );
    assert_eq!(concurrent, TASK_SEARCH_AT_ONCE);
    let mut answered = 0;
    while harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])))
    {
        settle(&harness, &mut runtime);
        answered += 1;
        assert!(answered <= TASK_SEARCH_MAX * 2, "fan-out did not settle");
    }
    let total = harness.fake.asked_of("artefactSearch").len() - 2;
    assert_eq!(total, TASK_SEARCH_MAX);
    runtime.frame_at(1000.0);
    assert!(!said(&runtime, "Searching each Machine"));
}

#[test]
fn mark_all_seen_keeps_the_query_for_a_task_past_the_task_search_limit() {
    use collie_desktop_board::pages::artefacts::TASK_SEARCH_MAX;

    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    let mut tasks: Vec<Value> = (0..TASK_SEARCH_MAX)
        .map(|i| {
            let run = format!("r-{i}");
            let mut task = task_with(&format!("t-{i}"), &format!("Refunds {i}"), &[run.as_str()]);
            task["at"] = json!(1_794_398_400_000.0 + i as f64);
            task
        })
        .collect();
    let mut skipped = task_with("t-skip", "Refunds skipped", &["r-skip"]);
    skipped["at"] = json!(1_794_398_000_000.0);
    tasks.push(skipped);
    board_of(&mut app, "i-pc", "local", "mk-pc", tasks);
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item(
                    "i-pc",
                    "r-skip",
                    "a1",
                    "refunds.md",
                    "text/markdown",
                    b"# Refunds\n",
                ),
            )],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-task-i-pc:t-skip/artefacts-seen-all",
        &mut at,
    );
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({
            "query": "refunds",
            "run": "i-pc:r-skip",
            "unseen": true
        }))
    );
}

#[test]
fn load_more_keeps_task_name_results_still_on_their_way() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], json!("more"), vec![])));
    settle(&harness, &mut runtime);
    runtime.update(|app, _| app.more_artefacts());
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n"),
            )],
            Value::Null,
            vec![],
        )),
    );
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    assert_eq!(rows(&runtime), [("i-pc".into(), "a1".into(), false)]);
}

#[test]
fn a_failed_search_cannot_add_task_name_matches_to_the_previous_results() {
    let harness = Harness::<App>::new();
    let mut runtime = refunds_page(&harness, &["r-1"]);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(vec![found("vm", notes_vm())], Value::Null, vec![])),
    );
    settle(&harness, &mut runtime);
    runtime.update(|app, _| {
        app.pages.artefacts.query = TextEdit::new("refunds");
        app.search_artefacts();
    });
    harness.fake.answer(
        "artefactSearch",
        Err(CallError("Its host did not answer".into())),
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found(
                "mk-pc",
                item("i-pc", "r-1", "a1", "plan.md", "text/markdown", b"# Plan\n"),
            )],
            Value::Null,
            vec![],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(rows(&runtime), [("i-vm".into(), "a1".into(), false)]);
}

#[test]
fn any_role_can_be_typed_when_it_is_not_offered() {
    let harness = Harness::<App>::new();
    let mut runtime = opened(&harness);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    settle(&harness, &mut runtime);
    let mut at = 100.0;
    tap(
        &mut runtime,
        "artefacts-role/artefacts-role-trigger",
        &mut at,
    );
    assert!(said(&runtime, "deliverable"));
    tap_label(&mut runtime, "Other role…", &mut at);
    tap(&mut runtime, "artefacts-role-other", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("design-notes".into()),
        mods: Default::default(),
    });
    runtime.frame_at(at + 16.0);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Enter,
        mods: Default::default(),
    });
    runtime.frame_at(at + 32.0);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({"role": "design-notes"}))
    );
}

fn payments_vm(app: &mut App) {
    app.apply(
        serde_json::from_value(json!({
            "machine": { "installation": "i-vm", "profile": "p-vm", "name": "vm" },
            "message": { "_tag": "Snapshot", "installation": "i-vm", "build": "0.35.0",
                "protocol": 5, "herds": [], "tasks": [], "seq": 1,
                "projects": [{ "installation": "i-vm", "id": "pay", "name": "Payments",
                    "starred": false, "archived": false, "tasks": 0.0, "needs": 0.0 }] }
        }))
        .unwrap(),
    );
}

fn brief_of_payments() -> Value {
    let mut brief = item("i-vm", "", "p1", "brief.md", "text/markdown", b"# Brief\n");
    brief.as_object_mut().unwrap().remove("run");
    brief["owner"] = json!("pay");
    brief
}

/// The page opened on a Flock whose vm keeps Project artefacts or not, as its host says, and
/// whose pc does not.
fn opened_on_vm(harness: &Harness<App>, keeps: bool) -> Runtime<App> {
    let mut app = flock_app(harness);
    payments_vm(&mut app);
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    assert_eq!(
        harness.fake.asked_of("capabilities"),
        [
            json!({ "installation": "i-pc" }),
            json!({ "installation": "i-vm" })
        ]
    );
    for keeps in [false, keeps] {
        harness.fake.answer(
            "capabilities",
            Ok(json!({ "files": true, "artefacts": true, "faces": true, "projectArtefacts": keeps })),
        );
    }
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn reopened_after_its_only_capable_machine_is_removed_the_search_asks_for_no_project() {
    let harness = Harness::<App>::new();
    let mut runtime = opened_on_vm(&harness, true);
    runtime.state.open_page(Page::Board);
    runtime.state.apply(
        serde_json::from_value(
            json!({"_tag": "Removed", "machine": {"profile": "p-vm", "name": "vm"}}),
        )
        .unwrap(),
    );
    runtime.state.open_page(Page::Artefacts);
    harness.fake.answer(
        "capabilities",
        Ok(json!({ "files": true, "artefacts": true, "faces": true, "projectArtefacts": false })),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({}))
    );
    assert!(runtime.find("artefacts-project").is_none());
}

fn remove_vm(runtime: &mut Runtime<App>) {
    runtime.state.apply(
        serde_json::from_value(
            json!({"_tag": "Removed", "machine": {"profile": "p-vm", "name": "vm"}}),
        )
        .unwrap(),
    );
}

/// The page on a capable vm, showing its Project's brief with more to load.
fn showing_payments(harness: &Harness<App>) -> Runtime<App> {
    let mut runtime = opened_on_vm(harness, true);
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", brief_of_payments())],
            json!("c1"),
            vec![searched("i-vm", "vm", 1, 1)],
        )),
    );
    settle(harness, &mut runtime);
    runtime
}

#[test]
fn a_failed_search_without_the_capable_machine_offers_no_load_more_of_the_earlier_project_search() {
    let harness = Harness::<App>::new();
    let mut runtime = showing_payments(&harness);
    runtime.state.open_page(Page::Board);
    remove_vm(&mut runtime);
    runtime.state.open_page(Page::Artefacts);
    harness
        .fake
        .answer("artefactSearch", Err(CallError("offline".into())));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(
        harness.fake.asked_of("artefactSearch").last(),
        Some(&json!({}))
    );
    assert!(runtime.find("artefacts-more").is_none());
}

#[test]
fn a_capable_reply_from_a_machine_removed_since_it_was_asked_enables_no_project_search() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    payments_vm(&mut app);
    app.open_page(Page::Artefacts);
    let mut runtime = runtime(app);
    remove_vm(&mut runtime);
    for keeps in [false, true] {
        harness.fake.answer(
            "capabilities",
            Ok(json!({ "files": true, "artefacts": true, "faces": true, "projectArtefacts": keeps })),
        );
    }
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert_eq!(harness.fake.asked_of("artefactSearch"), [json!({})]);
    assert!(runtime.find("artefacts-project").is_none());
}

#[test]
fn reopened_while_its_machine_is_offline_the_project_search_keeps_its_rows_as_stale() {
    let harness = Harness::<App>::new();
    let mut runtime = showing_payments(&harness);
    runtime.state.open_page(Page::Board);
    runtime.state.open_page(Page::Artefacts);
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![],
            Value::Null,
            vec![away(json!("i-vm"), "vm", "offline")],
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        rows(&runtime),
        [("i-vm".to_string(), "p1".to_string(), true)]
    );
}

#[test]
fn without_project_artefacts_the_search_names_no_project_and_asks_for_none() {
    let harness = Harness::<App>::new();
    let mut runtime = opened_on_vm(&harness, false);
    runtime.frame_at(100.0);
    assert_eq!(harness.fake.asked_of("artefactSearch"), [json!({})]);
    assert!(runtime.find("artefacts-project").is_none());
}

#[test]
fn a_projects_artefact_is_said_as_its_projects_found_by_its_filter_and_opened_on_its_about() {
    let harness = Harness::<App>::new();
    let mut runtime = opened_on_vm(&harness, true);
    assert_eq!(
        harness.fake.asked_of("artefactSearch"),
        [json!({}), json!({ "projects": true })]
    );
    harness
        .fake
        .answer("artefactSearch", Ok(page(vec![], Value::Null, vec![])));
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", brief_of_payments())],
            Value::Null,
            vec![searched("i-vm", "vm", 1, 1)],
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Project Payments"));

    runtime.state.pages.artefacts.project = TextEdit::new("Payments");
    let mut at = 200.0;
    tap(&mut runtime, "artefacts-search", &mut at);
    assert_eq!(
        harness.fake.asked_of("artefactSearch")[2],
        json!({ "project": "i-vm:pay", "projects": true })
    );
    harness.fake.answer(
        "artefactSearch",
        Ok(page(
            vec![found("vm", brief_of_payments())],
            Value::Null,
            vec![searched("i-vm", "vm", 1, 1)],
        )),
    );
    settle(&harness, &mut runtime);

    tap(&mut runtime, "found-i-vm-pay-p1/open", &mut at);
    assert_eq!(runtime.state.nav.page, Page::About);
    assert_eq!(
        runtime
            .state
            .nav
            .scope
            .as_ref()
            .map(|s| (s.installation.as_str(), s.id.as_str())),
        Some(("i-vm", "pay"))
    );
    harness.fake.answer(
        "capabilities",
        Ok(json!({ "files": true, "artefacts": true, "faces": true,
            "projectDescription": true, "projectArtefacts": true })),
    );
    settle(&harness, &mut runtime);
    harness
        .fake
        .answer("artefacts", Ok(json!({ "items": [brief_of_payments()] })));
    settle(&harness, &mut runtime);
    let read = harness.fake.asked_of("artefactRead");
    assert_eq!(
        (&read[0]["project"], &read[0]["id"]),
        (&json!("pay"), &json!("p1")),
        "the artefact opens on its Project's About"
    );
}
