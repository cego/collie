//! Tasks archived off the board, found under Finished in their scope: read a page at a time from
//! each Machine that holds them, newest first, and opened on their Overview.

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::view;
use rune::{Env, Runtime};
use serde_json::{Value, json};

const NOW: f64 = 1_794_398_400_000.0;
const DAY: f64 = 86_400_000.0;
const PAYMENTS: &str = "project-payments";

fn machine(installation: &str, name: &str) -> Value {
    json!({"installation": installation, "profile": format!("p-{name}"), "name": name})
}

fn snapshot(installation: &str, name: &str) -> Value {
    let projects = if installation == "inst-pc" {
        json!([{"installation": "inst-pc", "id": PAYMENTS, "name": "Payments",
            "starred": false, "archived": false, "tasks": 1.0, "needs": 0.0}])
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

/// Finished earlier is at the foot of Done, which a narrow board scrolls to.
fn open_finished_earlier(runtime: &mut Runtime<App>) {
    if !keys(runtime, "lanes-more").is_empty() {
        for _ in 0..3 {
            press(runtime, "lanes-more");
        }
    }
    press(runtime, "finished-earlier");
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
    let flows: Value = serde_json::from_str(include_str!("../../fixtures/flows.json")).unwrap();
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
fn an_archived_task_is_found_under_finished_in_the_flock_and_its_project_and_opens_on_its_overview()
{
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    assert!(
        asked(&harness).is_empty(),
        "nothing archived is read until asked for"
    );

    open_finished_earlier(&mut runtime);
    assert_eq!(
        asked(&harness),
        vec![
            json!({"installation": "inst-laptop"}),
            json!({"installation": "inst-pc"}),
        ],
        "the Flock reads one page from each Machine"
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
        keys(&runtime, "finished-task-"),
        vec!["finished-task-inst-laptop-t9", "finished-task-inst-pc-t1"],
        "newest first across Machines"
    );
    assert_eq!(
        name(&runtime, "finished-task-inst-pc-t1"),
        "Handle duplicate refunds · Payments · on mk-pc · implement · 2 Runs · archived 9 Nov, 12:00"
    );

    press(&mut runtime, "project-inst-pc-project-payments");
    settle(&harness, &mut runtime);
    let project = json!({"installation": "inst-pc", "id": PAYMENTS});
    assert_eq!(
        asked(&harness)[2..].to_vec(),
        vec![
            json!({"installation": "inst-laptop", "project": project}),
            json!({"installation": "inst-pc", "project": project}),
        ],
        "a Project reads its own from every Machine, since any may hold a Task filed into it"
    );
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
    assert_eq!(
        keys(&runtime, "finished-task-"),
        vec!["finished-task-inst-pc-t1"]
    );

    press(&mut runtime, "finished-task-inst-pc-t1");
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
    assert_eq!(
        harness.fake.asked_of("taskRuns").last().unwrap()["task"],
        "t1",
        "the Overview reads the Task's own Runs and evidence"
    );
    harness.fake.push("runDetail", Ok(settled("r-build")));
    settle(&harness, &mut runtime);
    let tabs = keys(&runtime, "tab-");
    for tab in [
        "tab-overview",
        "tab-flow",
        "tab-plan",
        "tab-diff",
        "tab-review",
        "tab-evidence",
        "tab-log",
    ] {
        assert!(tabs.iter().any(|t| t == tab), "no {tab} in {tabs:?}");
    }
    press(&mut runtime, "tab-diff");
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
        keys(&runtime, "finished-task-"),
        vec!["finished-task-inst-pc-t1"],
        "Back returns to the list as it was, without reading it again"
    );
    assert_eq!(asked(&harness).len(), 4);
}

#[test]
fn the_first_page_reads_one_page_from_each_machine_and_older_reads_only_the_machine_it_waits_on() {
    let harness = Harness::new();
    let mut runtime = runtime_of(&harness);
    open_finished_earlier(&mut runtime);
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
    assert_eq!(asked(&harness).len(), 2, "one page from each Machine");
    let shown = keys(&runtime, "finished-task-");
    assert_eq!(
        shown.first().unwrap(),
        "finished-task-inst-laptop-inst-laptop-0000"
    );
    assert!(
        !shown.iter().any(|k| k.ends_with("inst-pc-0001")),
        "nothing older than a page still unread is shown: {shown:?}"
    );

    press(&mut runtime, "finished-older");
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
    open_finished_earlier(&mut runtime);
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
        keys(&runtime, "finished-task-"),
        vec!["finished-task-inst-pc-t1"]
    );
    assert!(name(&runtime, "finished-unread-inst-laptop").contains("mk-laptop did not answer"));
    press(&mut runtime, "finished-retry-inst-laptop");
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
        keys(&runtime, "finished-task-"),
        vec!["finished-task-inst-laptop-t9", "finished-task-inst-pc-t1"]
    );
}
