//! The Archived page: Tasks archived off the board, read a page at a time from each Machine that
//! holds them, newest first, searched and filtered by Project, opened on their Overview and
//! restored with an undo; and the Flock's archived Projects.

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::view;
use rune::{Env, Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};

const NOW: f64 = 1_794_398_400_000.0;
const DAY: f64 = 86_400_000.0;
const PAYMENTS: &str = "project-payments";
const LEDGER: &str = "project-ledger";

fn machine(installation: &str, name: &str) -> Value {
    json!({"installation": installation, "profile": format!("p-{name}"), "name": name})
}

fn snapshot(installation: &str, name: &str) -> Value {
    let projects = if installation == "inst-pc" {
        json!([{"installation": "inst-pc", "id": PAYMENTS, "name": "Payments",
            "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0},
            {"installation": "inst-pc", "id": LEDGER, "name": "Ledger", "starred": false,
            "archived": true, "tasks": 2.0, "needs": 0.0, "archivedAt": NOW - 5.0 * DAY}])
    } else {
        json!([])
    };
    json!({"machine": machine(installation, name), "message": {
        "_tag": "Snapshot", "installation": installation, "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "tasks": [], "seq": 1, "projects": projects,
    }})
}

fn archived(installation: &str, task: &str, label: &str, days_ago: f64, run: &str) -> Value {
    let project = if task == "t1" {
        json!({"installation": "inst-pc", "id": PAYMENTS})
    } else {
        Value::Null
    };
    json!({"installation": installation, "task": task, "label": label, "projectId": project,
        "archivedAt": NOW - days_ago * DAY, "run": run, "runs": 2.0, "workflow": "implement"})
}

fn ended(mut task: Value, ending: Option<&str>, mr: Option<&str>, by: &str) -> Value {
    task["ending"] = json!(ending);
    task["mr"] = json!(mr);
    task["archivedBy"] = json!(by);
    task
}

fn page(tasks: Vec<Value>, next: Option<&str>) -> Value {
    json!({"tasks": tasks, "next": next})
}

fn runtime_of(harness: &Harness<App>) -> Runtime<App> {
    let mut app = App::default();
    app.core = Some(harness.core.clone());
    app.board.clock = Some(NOW);
    app.board.utc_offset = Some(0);
    for item in [
        snapshot("inst-pc", "mk-pc"),
        snapshot("inst-laptop", "mk-laptop"),
    ] {
        app.apply(serde_json::from_value(item).unwrap());
    }
    let mut runtime = Runtime::new(
        app,
        view,
        (1280.0, 4000.0),
        Env {
            system_dark: true,
            scale: 1.0,
        },
    );
    runtime.frame(0.0);
    runtime.frame(0.016);
    runtime
}

fn within(node: &Value) -> Vec<&Value> {
    let mut found = vec![node];
    for child in node["children"].as_array().into_iter().flatten() {
        found.extend(within(child));
    }
    found
}

fn keys(runtime: &Runtime<App>, prefix: &str) -> Vec<String> {
    within(&runtime.accessibility_json())
        .into_iter()
        .filter_map(|n| n["key"].as_str().filter(|k| k.starts_with(prefix)))
        .map(String::from)
        .collect()
}

fn name(runtime: &Runtime<App>, key: &str) -> String {
    within(&runtime.accessibility_json())
        .into_iter()
        .find(|n| n["key"] == key)
        .unwrap_or_else(|| panic!("no {key}"))["name"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

fn press(runtime: &mut Runtime<App>, key: &str) {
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

/// Presses what a toast or a list names `label`.
fn press_named(runtime: &mut Runtime<App>, role: &str, label: &str) {
    runtime.settle_all();
    runtime.frame(0.0);
    let found = runtime
        .elements()
        .into_iter()
        .find(|e| e.role == role && e.label.as_deref() == Some(label))
        .unwrap_or_else(|| panic!("no {label} {role}"))
        .path;
    let (x, y) = runtime.find(&found).unwrap();
    runtime.pointer_move(x, y);
    runtime.frame(1.0);
    runtime.pointer_down(x, y);
    runtime.frame(0.05);
    runtime.pointer_up(x, y);
    runtime.frame(1.0);
}

fn typed(runtime: &mut Runtime<App>, key: Key) {
    runtime.key(KeyEvent {
        key,
        mods: Mods::default(),
    });
    runtime.frame(1.0);
}

fn acted(harness: &Harness<App>) -> Vec<Value> {
    harness
        .fake
        .asked_of("act")
        .into_iter()
        .map(|asked| json!({"installation": asked["installation"], "action": asked["action"]}))
        .collect()
}

fn settle(harness: &Harness<App>, runtime: &mut Runtime<App>) {
    harness.settle(&mut runtime.state);
    runtime.invalidate();
    runtime.frame(1.0);
}

fn asked(harness: &Harness<App>) -> Vec<Value> {
    harness.fake.asked_of("finishedTasks")
}

/// A settled Run's record as its host keeps it once its checkout is gone.
fn settled(run: &str) -> Value {
    let flows: Value = serde_json::from_str(include_str!("../../../fixtures/flows.json")).unwrap();
    json!({"detail": {
        "id": run, "dir": format!("/runs/{run}"), "title": "Handle duplicate refunds",
        "status": "succeeded", "revision": {"epoch": "e1", "seq": 7.0},
        "inputs": [], "steps": [], "handoffs": [], "outputs": [],
        "review": {"_tag": "Text", "text": "The replay is refused.", "truncated": false},
        "attention": {"category": "none", "reason": "", "explanation": "", "actions": []},
        "outcome": {"gaps": [], "metrics": {"verifications": {"pass": 0, "fail": 0,
            "unstable": 0, "byCollie": 0}, "slices": {"done": 0, "total": 0}, "rework": 0,
            "halts": [], "obstacles": []}},
        "finishedAt": 0, "findings": [], "verifications": [], "steering": [],
        "evidence": [{"name": "audit.md", "bytes": 16}],
        "tail": {"_tag": "Text", "text": "refused the replay\n", "truncated": false},
        "flow": flows["before"],
        "diff": {"base": "abc", "live": false, "files": [
            {"path": "refunds.ts", "status": "modified", "added": 3, "removed": 1}]},
        "plan": {"spec": {"_tag": "Text", "text": "# Handle duplicate refunds\n",
            "truncated": false}, "tickets": []},
    }, "asOf": null, "bytes": 100})
}

#[test]
fn the_sidebar_opens_the_archived_page_and_the_board_lists_no_finished_earlier() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    assert!(
        keys(&runtime, "finished-earlier").is_empty(),
        "the board's foot list is gone: the page is the one place"
    );
    assert!(
        asked(&harness).is_empty(),
        "nothing archived is read until asked for"
    );
    press(&mut runtime, "nav-archived");
    assert!(!keys(&runtime, "archived-page").is_empty());
    assert_eq!(
        asked(&harness),
        vec![
            json!({"installation": "inst-laptop"}),
            json!({"installation": "inst-pc"}),
        ],
        "the Flock's archive reads one page from each Machine"
    );
}

#[test]
fn the_finished_link_opens_the_page_filtered_to_the_scopes_project() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "project-inst-pc-project-payments");
    press(&mut runtime, "finished-archived");
    let project = json!({"installation": "inst-pc", "id": PAYMENTS});
    assert_eq!(
        asked(&harness),
        vec![
            json!({"installation": "inst-laptop", "project": project}),
            json!({"installation": "inst-pc", "project": project}),
        ],
        "a Project reads its own from every Machine, since any may hold a Task filed into it"
    );
    assert!(!keys(&runtime, "archived-page").is_empty());
}

#[test]
fn a_search_and_a_chosen_project_reach_every_machines_request() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    settle(&harness, &mut runtime);

    press(&mut runtime, "archived-query");
    typed(&mut runtime, Key::Text("!42".into()));
    typed(&mut runtime, Key::Enter);
    assert_eq!(
        asked(&harness)[2..].to_vec(),
        vec![
            json!({"installation": "inst-laptop", "q": "!42"}),
            json!({"installation": "inst-pc", "q": "!42"}),
        ]
    );

    press(&mut runtime, "archived-project-trigger");
    press_named(&mut runtime, "option", "Ledger");
    let ledger = json!({"installation": "inst-pc", "id": LEDGER});
    assert_eq!(
        asked(&harness)[4..].to_vec(),
        vec![
            json!({"installation": "inst-laptop", "project": ledger, "q": "!42"}),
            json!({"installation": "inst-pc", "project": ledger, "q": "!42"}),
        ],
        "the select lists archived Projects too, and keeps the search"
    );
}

#[test]
fn archived_projects_and_task_facts_stay_readable_beside_chat_and_sidebar() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    let task = archived("inst-pc", "t1", "Handle duplicate refunds", 2.0, "r-1");
    harness
        .fake
        .answer("finishedTasks", Ok(page(vec![task], None)));
    runtime.state.nav.chat.set_open(true);
    runtime.state.nav.rail = Some(false);
    runtime.set_viewport((960.0, 720.0), 1.0);
    settle(&harness, &mut runtime);
    runtime.settle_all();
    runtime.frame(0.0);
    let elements = runtime.elements();
    for (row, words) in [
        ("archived-project-inst-pc-project-ledger", "Ledger"),
        ("archived-task-inst-pc-t1", "no merge request"),
    ] {
        let line = elements
            .iter()
            .find(|e| e.path.contains(row) && e.text.as_deref().is_some_and(|s| s.contains(words)))
            .unwrap_or_else(|| panic!("missing {words}"));
        assert!(
            line.rect[2] >= 40.0,
            "{words} squeezed into {:?}",
            line.rect
        );
    }
}

#[test]
fn archived_task_facts_line_up_with_their_column_headings() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    let task = ended(
        archived("inst-pc", "t1", "Handle duplicate refunds", 2.0, "r-1"),
        Some("merged"),
        Some("!12"),
        "age",
    );
    harness
        .fake
        .answer("finishedTasks", Ok(page(vec![task], None)));
    settle(&harness, &mut runtime);
    let elements = runtime.elements();
    let left = |text: &str| {
        elements
            .iter()
            .find(|e| e.path.contains("archived-page") && e.text.as_deref() == Some(text))
            .unwrap_or_else(|| panic!("missing {text}"))
            .rect[0]
    };
    for (heading, value) in [("Project", "Payments"), ("Ending", "Merged"), ("MR", "!12")] {
        assert!((left(heading) - left(value)).abs() < 1.0, "{heading}");
    }
}

#[test]
fn an_archived_task_says_how_it_ended_and_why_it_was_archived() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.push(
        "flockSettings",
        Ok(
            json!({"settings": {"board.done_days": {"value": 3, "at": "2026-11-01T00:00:00.000Z",
            "from": "mk-pc", "differed": false}}, "synced": []}),
        ),
    );
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![
                ended(
                    archived("inst-pc", "t1", "Handle duplicate refunds", 2.0, "r-1"),
                    Some("merged"),
                    Some("!12"),
                    "age",
                ),
                ended(
                    archived("inst-pc", "t2", "Rename the ledger", 3.0, "r-2"),
                    Some("merged-in-shared-branch"),
                    None,
                    "hand",
                ),
                archived("inst-pc", "t3", "Older work", 4.0, "r-3"),
            ],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        name(&runtime, "archived-task-inst-pc-t1"),
        "Handle duplicate refunds · Payments · Merged · !12 · archived 9 Nov, 12:00 · after 3 days in Done"
    );
    assert_eq!(
        name(&runtime, "archived-task-inst-pc-t2"),
        "Rename the ledger · Unsorted · Finished · no merge request · archived 8 Nov, 12:00 · by hand",
        "an Ending Desktop does not know reads Finished"
    );
    assert_eq!(
        name(&runtime, "archived-task-inst-pc-t3"),
        "Older work · Unsorted · not recorded · no merge request · archived 7 Nov, 12:00"
    );
    assert!(
        name(&runtime, "archived-note").contains("after 3 days in Done"),
        "the note names the Done-days rule with its days"
    );
}

#[test]
fn an_archived_task_merged_into_a_shared_branch_names_the_branch() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    let mut merged_in = ended(
        archived("inst-pc", "t1", "Land the checkout step", 2.0, "r-1"),
        Some("merged"),
        Some("!45"),
        "hand",
    );
    merged_in["mergedInto"] = json!({"branch": "feature/checkout-v2", "shared": "Checkout v2"});
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![
                merged_in,
                ended(
                    archived("inst-pc", "t2", "Rename the ledger", 3.0, "r-2"),
                    Some("merged"),
                    Some("!12"),
                    "hand",
                ),
            ],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        name(&runtime, "archived-task-inst-pc-t1"),
        "Land the checkout step · Payments · Merged into feature/checkout-v2 · !45 · archived 9 Nov, 12:00 · by hand"
    );
    assert_eq!(
        name(&runtime, "archived-task-inst-pc-t2"),
        "Rename the ledger · Unsorted · Merged · !12 · archived 8 Nov, 12:00 · by hand"
    );
}

#[test]
fn an_archived_task_opens_on_its_overview_and_back_returns_to_the_page() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![archived(
                "inst-pc",
                "t1",
                "Handle duplicate refunds",
                2.0,
                "r-build",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "archived-open-inst-pc-t1");
    let open = runtime
        .state
        .record
        .open
        .as_ref()
        .expect("the Task's record opens");
    assert_eq!(
        (
            open.installation.as_str(),
            open.run.as_str(),
            open.task.as_deref()
        ),
        ("inst-pc", "r-build", Some("t1"))
    );
    assert_eq!(runtime.state.record_tab(), "overview");
    harness.fake.push("runDetail", Ok(settled("r-build")));
    settle(&harness, &mut runtime);
    press(&mut runtime, "tab-review");
    press(&mut runtime, "review-diff");
    assert_eq!(
        harness.fake.asked_of("runFile").last().unwrap(),
        &json!({"installation": "inst-pc", "runId": "r-build", "ref": "diff:refunds.ts",
            "offset": 0}),
        "the branch patch is read from its own Run"
    );
    runtime.state.back();
    runtime.invalidate();
    runtime.frame(1.0);
    assert_eq!(
        keys(&runtime, "archived-task-"),
        vec!["archived-task-inst-pc-t1"],
        "Back returns to the page as it was, without reading it again"
    );
    assert_eq!(asked(&harness).len(), 2);
}

#[test]
fn an_archived_tasks_crumbs_keep_one_height_and_place_on_every_tab() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![archived(
                "inst-pc",
                "t1",
                "Show why a Run waits in collie status, and which Step it waits on",
                2.0,
                "r-build",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "archived-open-inst-pc-t1");
    harness.fake.push("runDetail", Ok(settled("r-build")));
    settle(&harness, &mut runtime);
    let crumbs = |runtime: &Runtime<App>| -> Vec<[f32; 4]> {
        ["crumb-board", "crumb-project", "crumb-task"]
            .iter()
            .map(|key| {
                runtime
                    .elements()
                    .into_iter()
                    .find(|e| e.key.as_deref() == Some(*key) && !e.exiting)
                    .unwrap_or_else(|| panic!("no {key}"))
                    .rect
            })
            .collect()
    };
    let on_overview = crumbs(&runtime);
    press(&mut runtime, "tab-review");
    let on_review = crumbs(&runtime);
    for rects in [&on_overview, &on_review] {
        assert!(
            rects.iter().all(|r| (r[3] - rects[0][3]).abs() < 0.5),
            "one height: {rects:?}"
        );
    }
    assert_eq!(
        (on_overview[2][0], on_overview[2][2]),
        (on_review[2][0], on_review[2][2]),
        "the Task's crumb is drawn in the same place, type and padding"
    );
}

#[test]
fn pages_from_two_machines_merge_newest_first_and_older_reads_only_the_machine_it_waits_on() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    let twenty = |installation: &str, from: f64, step: f64| -> Vec<Value> {
        (0..20)
            .map(|n| {
                let task = format!("{installation}-{n:04}");
                archived(installation, &task, &task, from + n as f64 * step, "r")
            })
            .collect()
    };
    // The laptop's Tasks were archived an hour apart, the PC's a day apart: of 5,000 each,
    // the laptop's first page is all newer than the PC's second.
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            twenty("inst-laptop", 0.5, 1.0 / 24.0),
            Some("laptop-2"),
        )),
    );
    harness.fake.answer(
        "finishedTasks",
        Ok(page(twenty("inst-pc", 1.0, 1.0), Some("pc-2"))),
    );
    settle(&harness, &mut runtime);
    let shown = keys(&runtime, "archived-task-");
    assert_eq!(
        shown.first().unwrap(),
        "archived-task-inst-laptop-inst-laptop-0000"
    );
    let at = |task: &str| shown.iter().position(|k| k.ends_with(task)).unwrap();
    assert_eq!(
        (at("inst-laptop-0011") + 1, at("inst-pc-0000") + 1),
        (at("inst-pc-0000"), at("inst-laptop-0012")),
        "the PC's newest, a day old, sits among the laptop's by when each was archived: {shown:?}"
    );
    assert!(
        !shown.iter().any(|k| k.ends_with("inst-pc-0001")),
        "nothing older than a page still unread is shown: {shown:?}"
    );

    press(&mut runtime, "archived-older");
    assert_eq!(
        asked(&harness)[2..].to_vec(),
        vec![json!({"installation": "inst-laptop", "before": "laptop-2"})],
        "Older reads the next page only of the Machine the list waits on"
    );
}

#[test]
fn a_machine_that_could_not_be_read_is_retried_alone_and_the_others_stay_listed() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness
        .fake
        .refuse("finishedTasks", "mk-laptop did not answer");
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![archived(
                "inst-pc",
                "t1",
                "Handle duplicate refunds",
                2.0,
                "r-build",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        keys(&runtime, "archived-task-"),
        vec!["archived-task-inst-pc-t1"]
    );
    assert!(name(&runtime, "archived-unread-inst-laptop").contains("mk-laptop did not answer"));
    assert!(keys(&runtime, "archived-retry-inst-pc").is_empty());
    press(&mut runtime, "archived-retry-inst-laptop");
    assert_eq!(
        asked(&harness)[2..].to_vec(),
        vec![json!({"installation": "inst-laptop"})]
    );
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![archived(
                "inst-laptop",
                "t9",
                "Rename the ledger",
                1.0,
                "r-9",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        keys(&runtime, "archived-task-"),
        vec!["archived-task-inst-laptop-t9", "archived-task-inst-pc-t1"]
    );
}

#[test]
fn restoring_a_task_sends_task_restore_to_its_machine_and_undo_archives_it_again() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![archived(
                "inst-pc",
                "t1",
                "Handle duplicate refunds",
                2.0,
                "r-1",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "archived-restore-inst-pc-t1");
    assert_eq!(
        acted(&harness),
        vec![json!({"installation": "inst-pc", "action": {"_tag": "TaskRestore", "task": "t1"}})]
    );
    harness.fake.answer("act", Ok(json!("Restored to Done")));
    settle(&harness, &mut runtime);
    press_named(&mut runtime, "button", "Undo");
    assert_eq!(
        acted(&harness)[1..].to_vec(),
        vec![json!({"installation": "inst-pc", "action": {"_tag": "TaskArchive", "task": "t1"}})]
    );
}

#[test]
fn the_projects_section_lists_each_archived_project_and_restores_it_with_an_undo() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    assert_eq!(
        name(&runtime, "archived-project-inst-pc-project-ledger"),
        "Ledger · on mk-pc · 2 open Tasks · archived 6 Nov, 12:00"
    );
    assert!(
        keys(&runtime, "archived-project-inst-pc-project-payments").is_empty(),
        "a live Project is not listed"
    );
    press(
        &mut runtime,
        "archived-project-restore-inst-pc-project-ledger",
    );
    assert_eq!(
        acted(&harness),
        vec![json!({"installation": "inst-pc",
            "action": {"_tag": "ProjectRestore", "project": LEDGER}})]
    );
    harness.fake.answer("act", Ok(json!("Restored")));
    settle(&harness, &mut runtime);
    press_named(&mut runtime, "button", "Undo");
    assert_eq!(
        acted(&harness)[1..].to_vec(),
        vec![json!({"installation": "inst-pc",
            "action": {"_tag": "ProjectArchive", "project": LEDGER}})]
    );
}

#[test]
fn an_undo_is_offered_only_on_the_toast_of_the_restore_it_undoes() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    press(&mut runtime, "nav-archived");
    for _ in 0..3 {
        press(
            &mut runtime,
            "archived-project-restore-inst-pc-project-ledger",
        );
        harness
            .fake
            .answer("act", Err(CallError("mk-pc did not answer".into())));
        settle(&harness, &mut runtime);
    }
    press(
        &mut runtime,
        "archived-project-restore-inst-pc-project-ledger",
    );
    harness.fake.answer("act", Ok(json!("Restored")));
    settle(&harness, &mut runtime);
    runtime.settle_all();
    runtime.frame(0.0);
    let undos = runtime
        .elements()
        .into_iter()
        .filter(|e| e.role == "button" && e.label.as_deref() == Some("Undo"))
        .count();
    assert_eq!(
        undos, 0,
        "three failures with Try again fill the toasts, so the restore's own toast is not shown and no failure carries its Undo"
    );
}

/// A Run asking a question, with Hold and Stop on its lane.
fn asking(run: &str) -> Value {
    let mut record = settled(run);
    record["detail"]["status"] = json!("running");
    record["detail"]["mr"] = json!({"_tag": "Details", "iid": "12",
        "project": "gitlab.example.com/mk/payments", "title": "Refunds", "state": "opened",
        "author": "mk", "assignees": [], "sourceBranch": "refunds", "targetBranch": "main",
        "pipeline": "passed", "approvals": "0 of 1", "unresolved": false, "notes": 0.0,
        "headSha": "1a2b3c4d", "mergedSha": "", "updatedAt": 0.0,
        "url": "https://gitlab.example.com/mk/payments/-/merge_requests/12"});
    record["detail"]["flow"] = json!({"lanes": [{"run": run, "workflow": "implement",
        "title": "Build", "machine": "mk-pc", "execution": "running", "declared": true,
        "actions": ["hold", "stop"], "nodes": [{"id": "ask", "title": "Ask",
            "state": "needs-you", "primary": "answer", "kind": "agent", "description": "",
            "declared": true, "offPath": false, "attempts": [], "runs": [],
            "questions": [{"id": "q-1", "name": "Which way?", "open": true,
                "text": "Which way?", "options": [{"id": "left", "title": "Left"}]}]}]}],
        "current": {"run": run, "node": "ask"}});
    record
}

fn card_t1() -> Value {
    json!({"machine": machine("inst-pc", "mk-pc"), "message": {
        "_tag": "Snapshot", "installation": "inst-pc", "build": "0.118.0", "protocol": 7,
        "files": true, "herds": [{"id": "h1"}], "seq": 2, "tasks": [{
            "id": "t1", "name": "Handle duplicate refunds", "project": "payments",
            "state": "blocked", "steps": [], "sentence": "It asks which way.", "age": "5m",
            "drift": null, "held": null, "heldBy": null, "agents": [],
            "decision": {"kind": "question", "run": "r-build", "id": "approve", "step": "ask",
                "topic": "the way", "text": "Which way?", "agent": "r-build-builder",
                "options": [{"id": "left", "title": "Left", "subtitle": null}]},
            "children": [], "mr": null, "branch": null, "disposition": null, "landed": false,
            "ended": null, "mrState": null, "planReady": false, "offer": null,
            "run": "r-build", "runs": ["r-build"], "at": NOW - 60_000.0}],
    }})
}

fn acting_keys(runtime: &mut Runtime<App>, tab: &str, found: &mut Vec<String>) {
    runtime.state.show_tab(tab);
    if !runtime.state.fold_open("activity") {
        runtime.state.toggle_fold("activity");
    }
    runtime.invalidate();
    runtime.frame(1.0);
    found.extend(keys(runtime, "").into_iter().filter(|key| {
        key == "next-action"
            || key == "send-review"
            || key == "step-actions"
            || key == "overview-post-composer"
            || key == "form-cancel"
            || key.starts_with("diff-ship-")
            || (key.starts_with("decision-r-") && !key.contains('/'))
            || (key.starts_with("lane-") && key != "lane-actions")
    }));
}

/// Each control on the open record that would act on its Task: on its tabs, its Change's Diff
/// with a shipping offer, and the forms a steer and an offer open.
fn acting(harness: &Harness<App>, runtime: &mut Runtime<App>) -> Vec<String> {
    use collie_desktop_board::flow::actions::{self, Effect};
    let mut found = Vec::new();
    for tab in ["flow", "plan", "overview"] {
        acting_keys(runtime, tab, &mut found);
    }
    runtime.state.show_tab("mr");
    runtime.invalidate();
    runtime.frame(1.0);
    press(runtime, "mr-diff");
    harness.fake.answer(
        "changeDiff",
        Ok(
            json!({"_tag": "ChangeDiff", "base": "b0", "start": "s0", "head": "1a2b3c4d",
            "files": [], "omitted": null}),
        ),
    );
    let release = json!([{"id": "release", "title": "Release", "workflow": "release",
        "arguments": null, "kind": "follow-up", "primary": true, "unavailable": null,
        "ships": "release"}]);
    harness.fake.answer("offers", Ok(release.clone()));
    settle(harness, runtime);
    acting_keys(runtime, "diff", &mut found);
    for effect in [
        Effect::Text {
            write: actions::deliver(
                "r-build",
                Some("ask".into()),
                Some("builder".into()),
                None,
                "",
            ),
            initial: None,
            retry: None,
            withdraw: None,
        },
        Effect::Offer {
            run: "r-build".into(),
            offer: "release".into(),
        },
    ] {
        let offered = matches!(effect, Effect::Offer { .. });
        runtime.state.run_effect(effect);
        if offered {
            harness.fake.answer("offers", Ok(release.clone()));
            settle(harness, runtime);
        }
        acting_keys(runtime, "flow", &mut found);
        if let Some(record) = &mut runtime.state.record.open {
            record.form = None;
        }
    }
    found.sort();
    found.dedup();
    found
}

fn with_a_plan_draft(runtime: &mut Runtime<App>) {
    use collie_desktop_board::record::review::{Anchor, Draft, Kind};
    runtime.state.record.drafts.insert(
        ("inst-pc".to_string(), "r-build".to_string()),
        vec![Draft {
            id: "d1".into(),
            anchor: Anchor::Plan {
                file: "spec.md".into(),
                quote: "duplicate refunds".into(),
                run: None,
            },
            kind: Kind::Comment,
            text: "Say which refund wins".into(),
        }],
    );
}

#[test]
fn a_live_tasks_record_offers_its_controls_and_the_same_task_archived_offers_none() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    runtime
        .state
        .apply(serde_json::from_value(card_t1()).unwrap());
    runtime.state.open_placed(
        "inst-pc".into(),
        "r-build".into(),
        "mk-pc".into(),
        "t1".into(),
    );
    harness.fake.push("runDetail", Ok(asking("r-build")));
    settle(&harness, &mut runtime);
    with_a_plan_draft(&mut runtime);
    assert_eq!(
        acting(&harness, &mut runtime),
        vec![
            "decision-r-build-approve",
            "diff-ship-release",
            "form-cancel",
            "lane-hold-run",
            "lane-stop-run",
            "next-action",
            "overview-post-composer",
            "send-review",
            "step-actions"
        ],
        "while Live it is answered, steered, offered, shipped, posted to, held, stopped and sent review"
    );
    assert!(keys(&runtime, "archived-task-note").is_empty());

    runtime.state.back();
    runtime
        .state
        .apply(serde_json::from_value(snapshot("inst-pc", "mk-pc")).unwrap());
    press(&mut runtime, "nav-archived");
    runtime.state.pages.archived.query = rune::TextEdit::new("refunds");
    runtime.state.choose_archived_project(Some(
        serde_json::from_value(json!({
            "installation": "inst-pc", "id": PAYMENTS}))
        .unwrap(),
    ));
    for _ in 0..3 {
        harness.fake.answer("finishedTasks", Ok(page(vec![], None)));
    }
    harness.fake.answer(
        "finishedTasks",
        Ok(page(
            vec![ended(
                archived("inst-pc", "t1", "Handle duplicate refunds", 2.0, "r-build"),
                Some("merged"),
                Some("!12"),
                "hand",
            )],
            None,
        )),
    );
    settle(&harness, &mut runtime);
    press(&mut runtime, "archived-open-inst-pc-t1");
    harness.fake.push("runDetail", Ok(asking("r-build")));
    settle(&harness, &mut runtime);
    with_a_plan_draft(&mut runtime);
    assert_eq!(
        acting(&harness, &mut runtime),
        Vec::<String>::new(),
        "an archived Task is read-only"
    );
    let note = name(&runtime, "archived-task-note");
    assert!(
        note.contains("Merged")
            && note.contains("!12")
            && note.contains("Archived 9 Nov, 12:00, by hand"),
        "{note}"
    );
    press(&mut runtime, "archived-task-restore");
    assert_eq!(
        acted(&harness).last().unwrap(),
        &json!({"installation": "inst-pc", "action": {"_tag": "TaskRestore", "task": "t1"}})
    );

    assert_eq!(name(&runtime, "crumb-project"), "Archived");
    press(&mut runtime, "crumb-project");
    assert_eq!(
        runtime.state.nav.page,
        collie_desktop_board::shell::Page::Archived
    );
    assert_eq!(runtime.state.pages.archived.query.text, "refunds");
    assert_eq!(
        runtime
            .state
            .pages
            .archived
            .project
            .as_ref()
            .map(|p| p.id.as_str()),
        Some(PAYMENTS),
        "the page is as it was left"
    );
}
