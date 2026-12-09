//! The Workflows page: what a host read, as a tree and in full, asked of the fake core.

mod support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::workflows::{Offer, is_markdown, offers_of};
use collie_desktop_board::shell::Page;
use serde_json::{Value, json};
use support::{flock_app, path_of, runtime, said, settle, tap, tap_label};

#[test]
fn a_modules_follow_ups_and_actions_are_its_offers_each_saying_what_it_starts() {
    let offers = offers_of(&json!({
        "hints": {},
        "followUps": [{ "id": "build", "title": "Build it", "workflow": "implement", "when": "succeeded" }],
        "actions": [{ "id": "retro", "title": "Look back", "workflow": "self-improve", "arguments": {}, "limits": [] }],
    }));
    let offer = |id: &str, title: &str, workflow: &str, when: &str| Offer {
        id: id.into(),
        title: title.into(),
        workflow: workflow.into(),
        when: when.into(),
    };
    assert_eq!(
        offers,
        [
            offer("build", "Build it", "implement", "after it succeeds"),
            offer("retro", "Look back", "self-improve", "on its card"),
        ]
    );
}

#[test]
fn metadata_without_offers_or_not_shaped_as_the_host_draws_it_offers_nothing() {
    for metadata in [
        json!({ "hints": {}, "followUps": [], "actions": [] }),
        json!({}),
        Value::Null,
        json!({ "followUps": "garbled" }),
    ] {
        assert_eq!(offers_of(&metadata), [], "{metadata}");
    }
}

#[test]
fn a_modules_markdown_is_rendered_and_its_code_is_highlighted() {
    assert!(is_markdown("/x/workflows/plan.md"));
    assert!(is_markdown("/x/workflows/renovate.github.md"));
    assert!(!is_markdown("/x/workflows/plan.workflow.ts"));
}

fn definitions() -> Value {
    let success = json!({ "schema": null, "limits": [] });
    json!({
        "workflows": [{
            "id": "plan", "title": "Plan", "description": "Plans a change before it is made.",
            "layer": "shipped", "path": "/x/workflows/plan.workflow.ts",
            "inputs": [{ "name": "goal", "required": true, "strategy": null, "schema": null, "limits": [] }],
            "options": [], "success": success, "error": success,
            "metadata": { "followUps": [{ "id": "build", "title": "Build it", "workflow": "implement", "when": "succeeded" }] },
            "broken": null,
            "files": [{ "path": "/x/workflows/plan.md", "text": "# Plan\n\nWrite the plan." }],
        }],
        "problems": [{ "id": "odd", "layer": "user", "path": "/home/mk/.config/collie/workflows/odd.workflow.ts",
            "message": "SyntaxError: Unexpected token" }],
        "personas": [{ "name": "reviewer", "description": "Reviews a change.", "body": "You review.",
            "layer": "baseline", "path": "/x/personas/reviewer.md", "extends": null }],
        "errors": [],
    })
}

#[test]
fn opening_the_page_reads_this_computers_definitions_and_shows_one_chosen_in_full() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Workflows);
    assert_eq!(
        harness.fake.asked_of("definitions"),
        [json!({ "installation": "i-pc" })],
        "this computer's host is asked before another Machine's"
    );
    let mut runtime = runtime(app);
    assert!(said(&runtime, "Reading…"));
    harness.fake.answer("definitions", Ok(definitions()));
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "Read from mk-pc"));
    assert!(said(&runtime, "Workflows · 1"));
    assert!(said(&runtime, "Would not load"));
    assert!(said(&runtime, "Choose a Workflow or a Persona to read it"));
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    assert!(said(&runtime, "Plans a change before it is made."));
    assert!(said(&runtime, "Build it"), "its offers are shown");
    let file = runtime
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("file-/x/workflows/plan.md"));
    assert!(file.is_some(), "its files are shown");
    tap_label(
        &mut runtime,
        "/home/mk/.config/collie/workflows/odd.workflow.ts",
        &mut at,
    );
    assert!(said(&runtime, "SyntaxError: Unexpected token"));
    tap_label(&mut runtime, "reviewer", &mut at);
    assert!(said(&runtime, "You review."));
}

#[test]
fn a_read_that_fails_says_why_and_no_machine_says_none_is_connected() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Workflows);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "definitions",
        Err(CallError("mk-pc's host did not answer".into())),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(said(&runtime, "mk-pc's host did not answer"));
    let mut alone = App::default();
    alone.core = Some(harness.core.clone());
    alone.open_page(Page::Workflows);
    let alone = support::runtime(alone);
    assert!(said(&alone, "No Machine is connected"));
    assert_eq!(harness.fake.asked_of("definitions").len(), 1);
}

#[test]
fn a_workflows_metadata_is_folded_until_asked_for() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Workflows);
    let mut runtime = runtime(app);
    harness.fake.answer("definitions", Ok(definitions()));
    settle(&harness, &mut runtime);
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    assert!(said(&runtime, "Build it"), "its offers are said in words");
    assert!(
        !said(&runtime, "\"followUps\""),
        "the raw metadata waits to be asked for"
    );
    tap_label(&mut runtime, "Show metadata", &mut at);
    assert!(said(&runtime, "\"followUps\""), "and then shows");
}

fn shown(harness: &Harness<App>, read: Value) -> rune::Runtime<App> {
    let mut app = flock_app(harness);
    app.open_page(Page::Workflows);
    let mut runtime = runtime(app);
    harness.fake.answer("definitions", Ok(read));
    settle(harness, &mut runtime);
    runtime
}

/// Every text and label drawn inside the element keyed `key`.
fn said_in(runtime: &rune::Runtime<App>, key: &str) -> Vec<String> {
    let path = path_of(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    runtime
        .elements()
        .into_iter()
        .filter(|e| e.path.starts_with(&format!("{path}/")))
        .flat_map(|e| [e.text, e.label])
        .flatten()
        .collect()
}

fn one_workflow(id: &str, title: &str, inputs: Value, metadata: Value) -> Value {
    let drawn = json!({ "schema": null, "limits": [] });
    json!({
        "id": id, "title": title, "description": format!("{title}, described."),
        "layer": "shipped", "path": format!("/x/workflows/{id}.workflow.ts"),
        "inputs": inputs, "options": [], "success": drawn, "error": drawn,
        "metadata": metadata, "broken": null, "files": [],
    })
}

fn read_of(workflows: Vec<Value>, connection_uses: Value) -> Value {
    json!({
        "connectionUses": connection_uses,
        "workflows": workflows, "problems": [], "personas": [], "errors": [],
    })
}

#[test]
fn a_required_input_with_allowed_values_is_a_typed_row_and_its_json_schema_waits_in_a_fold() {
    let harness = Harness::<App>::new();
    let inputs = json!([{
        "name": "then", "required": true, "strategy": "follow-up", "limits": [],
        "schema": { "type": "string", "enum": ["finish", "release"],
            "description": "What happens once the change is merged" },
    }]);
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", inputs, json!({}))],
            json!([]),
        ),
    );
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    let row = said_in(&runtime, "input-then");
    for expected in [
        "then",
        "required",
        "follow-up",
        "What happens once the change is merged",
        "finish",
        "release",
    ] {
        assert!(
            row.iter().any(|s| s.contains(expected)),
            "the row says {expected}: {row:?}"
        );
    }
    assert!(
        !said(&runtime, "\"enum\""),
        "no JSON Schema text before its fold is opened"
    );
    tap_label(
        &mut runtime,
        "Show the JSON Schema behind these inputs",
        &mut at,
    );
    assert!(said(&runtime, "\"enum\""), "the fold shows the schema");
}

#[test]
fn a_workflows_offers_and_connections_are_said_and_start_a_run_opens_its_start() {
    let harness = Harness::<App>::new();
    let metadata = json!({
        "followUps": [{ "id": "build", "title": "Build it", "workflow": "implement", "when": "succeeded" }],
        "connections": {
            "needs": { "gitlab": { "with": "Opens the merge request" } },
            "uses": { "slack": { "with": "Posts when it ends", "without": "Says nothing" } },
        },
    });
    let hosted = json!([{ "id": "plan",
        "connections": { "uses": { "linear": { "with": "Links the issue", "without": "Links nothing" } } } }]);
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", json!([]), metadata)],
            hosted,
        ),
    );
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    let offers = said_in(&runtime, "offers");
    for expected in ["Build it", "implement", "after it succeeds"] {
        assert!(
            offers.iter().any(|s| s.contains(expected)),
            "{expected}: {offers:?}"
        );
    }
    let connections = said_in(&runtime, "connections");
    for expected in [
        "GitLab",
        "Opens the merge request",
        "Does not start without it",
        "Slack",
        "Posts when it ends",
        "Says nothing",
        "Linear",
        "Links the issue",
    ] {
        assert!(
            connections.iter().any(|s| s.contains(expected)),
            "{expected}: {connections:?}"
        );
    }
    harness.fake.will_answer(
        "workflows",
        Ok(json!([{ "id": "plan", "title": "Plan", "description": "", "inputs": [] }])),
    );
    harness.fake.will_answer("act", Ok(json!("started r-1")));
    tap_label(&mut runtime, "Start a Run…", &mut at);
    settle(&harness, &mut runtime);
    assert_eq!(
        harness.fake.asked_of("workflows"),
        [json!({ "installation": "i-pc", "project": "projects-root" })],
        "the start reads the Workflows of the Machine it was read from"
    );
    tap(&mut runtime, "queued-start", &mut at);
    settle(&harness, &mut runtime);
    let sent = harness.fake.asked_of("act");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["installation"], "i-pc");
    assert_eq!(
        sent[0]["action"],
        json!({ "_tag": "Start", "workflow": "plan", "input": { "workspace": "projects-root" } }),
        "a start from the page names no Task, so the host opens one"
    );
    serde_json::from_value::<collie_desktop_protocol::generated::ActPayload>(sent[0].clone())
        .expect("an act the core's protocol takes");
}

#[test]
fn at_1180_points_wide_every_workflow_name_is_read_whole() {
    let harness = Harness::<App>::new();
    let names = [
        "Self-improve: file and fix what Collie's own runs show",
        "Architecture review of a proposed module boundary",
        "Renovate",
    ];
    let workflows = names
        .iter()
        .enumerate()
        .map(|(i, name)| one_workflow(&format!("w{i}"), name, json!([]), json!({})))
        .collect();
    let mut runtime = shown(&harness, read_of(workflows, json!([])));
    runtime.set_viewport((1180.0, 860.0), 1.0);
    runtime.invalidate();
    runtime.frame_at(300.0);
    let elements = runtime.elements();
    for name in names {
        let drawn = elements
            .iter()
            .find(|e| e.text.as_deref() == Some(name))
            .unwrap_or_else(|| panic!("{name} is drawn"));
        assert!(!drawn.text_cut, "{name} is cut");
        assert!(
            drawn.rect[2] <= 1180.0,
            "{name} fits the window: {:?}",
            drawn.rect
        );
    }
}
