//! The Workflows page: what a host read, as a tree and in full, asked of the fake core.

use crate::support;
use support::clock::FrameAt;

use collie_desktop_board::App;
use collie_desktop_board::calls::CallError;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::pages::workflows::{Offer, is_markdown, kind_of, offers_of};
use collie_desktop_board::shell::Page;
use collie_desktop_protocol::generated::{ActPayload, ActPayloadAction};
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
    let inputs = json!([
        { "name": "then", "required": true, "strategy": "follow-up", "limits": [],
          "schema": { "anyOf": [
                { "type": "string", "enum": ["finish"], "title": "End at the merge request" },
                { "type": "string", "enum": ["release"], "title": "Release it" },
            ],
            "description": "What happens once the change is merged" } },
        { "name": "threshold", "required": false, "strategy": null, "limits": [],
          "schema": { "anyOf": [{ "type": "number" }, { "type": "string" }] } },
        { "name": "cycles", "required": false, "strategy": null, "limits": [],
          "schema": { "anyOf": [{ "type": "integer" }, { "type": "string" }] } },
        { "name": "value", "required": false, "strategy": null, "limits": [],
          "schema": { "anyOf": [{ "type": "number" }, { "type": "string" }, {}] } },
    ]);
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", inputs, json!({}))],
            json!([]),
        ),
    );
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    for (key, kind) in [
        ("input-threshold", "number or string"),
        ("input-cycles", "integer or string"),
        ("input-value", "anything"),
    ] {
        let row = said_in(&runtime, key);
        assert!(row.iter().any(|s| s == kind), "{key} says {kind}: {row:?}");
    }
    let row = said_in(&runtime, "input-then");
    for expected in [
        "then",
        "required",
        "follow-up",
        "What happens once the change is merged",
        "finish",
        "End at the merge request",
        "release",
        "Release it",
    ] {
        assert!(
            row.iter().any(|s| s.contains(expected)),
            "the row says {expected}: {row:?}"
        );
    }
    assert!(
        row.iter().any(|s| s == "string"),
        "the enum's type: {row:?}"
    );
    assert!(
        !said(&runtime, "\"anyOf\""),
        "no JSON Schema text before its fold is opened"
    );
    tap_label(
        &mut runtime,
        "Show the JSON Schema behind these inputs",
        &mut at,
    );
    assert!(said(&runtime, "\"anyOf\""), "the fold shows the schema");
}

fn input_row(schema: Value) -> Vec<String> {
    let harness = Harness::<App>::new();
    let inputs = json!([{
        "name": "value", "required": true, "strategy": null, "limits": [], "schema": schema,
    }]);
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", inputs, json!({}))],
            json!([]),
        ),
    );
    tap_label(&mut runtime, "Plan", &mut 200.0);
    said_in(&runtime, "input-value")
}

fn assert_input_kind(schema: Value, kind: &str) {
    let row = input_row(schema);
    assert!(
        row.iter().any(|s| s == kind),
        "the row says {kind}: {row:?}"
    );
}

#[test]
fn an_identified_enum_shows_its_description_and_choices_in_the_folded_row() {
    let row = input_row(json!({
        "$ref": "#/$defs/Then",
        "$defs": { "Then": {
            "type": "string",
            "enum": ["finish", "release"],
            "description": "What happens after merging",
        } },
    }));
    for expected in ["string", "What happens after merging", "finish", "release"] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
}

#[test]
fn an_any_of_union_shows_choices_and_titles_from_referenced_enum_branches() {
    let row = input_row(json!({
        "anyOf": [
            { "$ref": "#/$defs/Next%20action%20~1%20finish" },
            { "type": "string", "enum": ["release"], "title": "Release it" },
        ],
        "$defs": {
            "Next action / finish": {
                "type": "string",
                "enum": ["finish"],
                "title": "End at the merge request",
                "description": "Explains only the finish choice",
            },
        },
    }));
    for expected in [
        "finish",
        "End at the merge request",
        "release",
        "Release it",
    ] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
    assert!(!row.iter().any(|s| s == "Explains only the finish choice"));
}

#[test]
fn a_finite_one_of_union_shows_only_choices_accepted_by_exactly_one_branch() {
    let row = input_row(json!({
        "oneOf": [
            { "$ref": "#/$defs/SelectLeft" },
            { "type": "string", "enum": ["both", "right"], "title": "Select right" },
        ],
        "$defs": {
            "SelectLeft": { "type": "string", "enum": ["left", "both"], "title": "Select left" },
        },
    }));
    for expected in ["left", "Select left", "right", "Select right"] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
    assert!(!row.iter().any(|s| s == "both"), "{row:?}");
}

#[test]
fn a_nullable_enum_shows_null_and_the_other_allowed_values() {
    let row = input_row(json!({
        "anyOf": [
            { "type": "string", "enum": ["release", "finish"] },
            { "type": "null" },
        ],
        "$defs": {},
    }));
    for expected in ["release", "finish", "null"] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
}

#[test]
fn a_finite_one_of_with_a_boolean_branch_shows_its_choices() {
    let row = input_row(json!({
        "oneOf": [
            { "type": "boolean" },
            { "type": "string", "enum": ["auto"] },
        ],
        "$defs": {},
    }));
    for expected in ["true", "false", "auto"] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
}

#[test]
fn an_identified_enum_shows_only_choices_that_pass_its_pattern() {
    let row = input_row(json!({
        "$ref": "#/$defs/Release",
        "$defs": {
            "Release": { "type": "string", "enum": ["release", "finish"], "pattern": "^release$" },
        },
    }));
    assert!(row.iter().any(|s| s == "release"), "{row:?}");
    assert!(!row.iter().any(|s| s == "finish"), "{row:?}");
}

#[test]
fn a_one_of_counts_only_the_branches_that_accept_each_choice() {
    let row = input_row(json!({
        "oneOf": [
            { "$ref": "#/$defs/Release" },
            { "type": "string", "enum": ["finish", "stay"] },
        ],
        "$defs": {
            "Release": { "type": "string", "enum": ["release", "finish"], "pattern": "^release$" },
        },
    }));
    for expected in ["release", "finish", "stay"] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
}

#[test]
fn an_enum_intersected_with_more_constraints_shows_only_accepted_choices() {
    let checked = json!({
        "type": "string",
        "enum": ["release", "finish", "ranch"],
        "pattern": "^r",
        "allOf": [{ "pattern": "ase$" }],
    });
    for schema in [
        checked.clone(),
        json!({ "anyOf": [checked, { "type": "null" }] }),
    ] {
        let row = input_row(schema);
        assert!(row.iter().any(|s| s == "release"), "{row:?}");
        assert!(
            !row.iter().any(|s| s == "finish" || s == "ranch"),
            "{row:?}"
        );
    }
}

#[test]
fn choices_only_inside_an_intersection_are_shown() {
    for schema in [
        json!({ "type": "string", "allOf": [{ "enum": ["release", "finish"] }] }),
        json!({
            "type": "string",
            "allOf": [
                { "pattern": "^[rf]" },
                { "anyOf": [{ "$ref": "#/$defs/ends" }, { "const": "finish" }] },
            ],
            "$defs": { "ends": { "enum": ["release", "stay"] } },
        }),
        json!({ "anyOf": [
            { "type": "string", "allOf": [{ "enum": ["release", "finish"] }] },
            { "type": "null" },
        ] }),
    ] {
        let row = input_row(schema);
        for expected in ["release", "finish"] {
            assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
        }
        assert!(!row.iter().any(|s| s == "stay"), "{row:?}");
    }
}

#[test]
fn a_finite_union_distinguishes_strings_from_other_values_with_the_same_spelling() {
    let row = input_row(json!({
        "anyOf": [
            { "type": "boolean" },
            { "type": "null" },
            { "type": "number", "enum": [1] },
            { "type": "string", "enum": ["true", "null", "1"] },
        ],
        "$defs": {},
    }));
    for expected in [
        "true", "false", "null", "1", "\"true\"", "\"null\"", "\"1\"",
    ] {
        assert!(row.iter().any(|s| s == expected), "{expected}: {row:?}");
    }
}

#[test]
fn an_identified_unknown_keeps_a_numeric_union_unconstrained() {
    assert_input_kind(
        json!({
            "anyOf": [
                { "type": "number" },
                { "type": "string", "enum": ["Infinity", "-Infinity", "NaN"] },
                { "$ref": "#/$defs/UnknownInputEncoded" },
            ],
            "$defs": { "UnknownInputEncoded": {} },
        }),
        "anything",
    );
}

#[test]
fn a_union_names_a_referenced_boolean_once_even_when_two_branches_reuse_it() {
    assert_input_kind(
        json!({
            "anyOf": [
                { "$ref": "#/definitions/Flag" },
                { "anyOf": [{ "type": "string" }, { "$ref": "#/definitions/Flag" }] },
            ],
            "definitions": { "Flag": { "type": "boolean" } },
        }),
        "boolean or string",
    );
}

#[test]
fn a_union_names_an_identified_array_with_an_escaped_definition_name() {
    assert_input_kind(
        json!({
            "anyOf": [{ "type": "string" }, { "$ref": "#/$defs/Names%20~1%20~0%25" }],
            "$defs": { "Names / ~%": { "type": "array", "items": { "type": "string" }, "title": "Names" } },
        }),
        "string or array",
    );
}

#[test]
fn a_standalone_identified_boolean_reads_as_boolean() {
    assert_input_kind(
        json!({
            "$ref": "#/$defs/Flag",
            "$defs": { "Flag": { "type": "boolean", "title": "Flag" } },
        }),
        "boolean",
    );
}

#[test]
fn a_cyclic_reference_keeps_a_union_unconstrained() {
    assert_input_kind(
        json!({
            "anyOf": [{ "type": "string" }, { "$ref": "#/$defs/A" }],
            "$defs": {
                "A": { "anyOf": [{ "type": "boolean" }, { "$ref": "#/$defs/B" }] },
                "B": { "$ref": "#/$defs/A" },
            },
        }),
        "anything",
    );
}

#[test]
fn a_missing_reference_or_unsupported_branch_keeps_a_union_unconstrained() {
    for branch in [
        json!({ "$ref": "#/$defs/Missing" }),
        json!({ "allOf": [{ "type": "boolean" }] }),
    ] {
        assert_input_kind(
            json!({ "anyOf": [{ "type": "integer" }, branch] }),
            "anything",
        );
    }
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
        "a start from the page leaves Task placement to the host"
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

fn a_then_input() -> Value {
    json!([{
        "name": "then", "required": false, "strategy": null, "limits": [],
        "schema": { "anyOf": [
            { "type": "string", "enum": [""], "title": "Ask when the plan is written" },
            { "type": "string", "enum": ["implement"], "title": "Build it" },
        ] },
    }])
}

#[test]
fn choosing_another_workflow_folds_its_json_schema_again() {
    let harness = Harness::<App>::new();
    let mut runtime = shown(
        &harness,
        read_of(
            vec![
                one_workflow("plan", "Plan", a_then_input(), json!({})),
                one_workflow("implement", "Implement", a_then_input(), json!({})),
            ],
            json!([]),
        ),
    );
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    tap_label(
        &mut runtime,
        "Show the JSON Schema behind these inputs",
        &mut at,
    );
    assert!(said(&runtime, "\"anyOf\""), "Plan's schema is open");
    tap_label(&mut runtime, "Implement", &mut at);
    faded(&mut runtime, &mut at);
    assert!(
        !said(&runtime, "\"anyOf\""),
        "Implement opens with its schema folded"
    );
}

/// Frames enough for the definition shown before to fade out.
fn faded(runtime: &mut rune::Runtime<App>, at: &mut f64) {
    for _ in 0..4 {
        runtime.invalidate();
        *at += 300.0;
        runtime.frame_at(*at);
    }
}

fn tap_in(runtime: &mut rune::Runtime<App>, key: &str, label: &str, at: &mut f64) {
    runtime.invalidate();
    runtime.frame_at(*at);
    let inside = path_of(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    let path = runtime
        .elements()
        .into_iter()
        .find(|e| e.path.starts_with(&inside) && e.label.as_deref() == Some(label))
        .map(|e| e.path)
        .unwrap_or_else(|| panic!("nothing in {key} labelled {label}"));
    tap(runtime, &path, at);
}

fn rect_of(runtime: &rune::Runtime<App>, key: &str) -> [f32; 4] {
    let path = path_of(runtime, key).unwrap_or_else(|| panic!("no {key}"));
    runtime
        .elements()
        .into_iter()
        .find(|e| e.path == path)
        .map(|e| e.rect)
        .unwrap()
}

#[test]
fn start_a_run_stays_in_the_definition_beside_chat_and_sidebar() {
    let harness = Harness::new();
    let workflow = one_workflow("implement", "Implement", json!([]), json!({}));
    let mut runtime = shown(&harness, read_of(vec![workflow], json!([])));
    let mut at = 200.0;
    tap_label(&mut runtime, "Implement", &mut at);
    runtime.state.nav.chat.set_open(true);
    runtime.state.nav.rail = Some(false);
    runtime.set_viewport((960.0, 720.0), 1.0);
    faded(&mut runtime, &mut at);
    let [x, _, w, _] = rect_of(&runtime, "definition");
    let [start, _, width, _] = rect_of(&runtime, "start-run");
    assert!(
        start >= x && start + width <= x + w,
        "{start}+{width} in {x}+{w}"
    );
}

#[test]
fn connections_sit_beside_inputs_and_offers_when_wide_and_under_them_when_narrow() {
    let harness = Harness::<App>::new();
    let metadata = json!({ "connections": {
        "needs": { "gitlab": { "with": "Opens the merge request" } } } });
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", a_then_input(), metadata)],
            json!([]),
        ),
    );
    runtime.state.nav.chat.set_open(false);
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    for (width, beside) in [(1720.0, true), (1181.0, true), (1180.0, false)] {
        runtime.set_viewport((width, 900.0), 1.0);
        for _ in 0..3 {
            runtime.invalidate();
            at += 100.0;
            runtime.frame_at(at);
        }
        let (inputs, offers, connections) = (
            rect_of(&runtime, "input-then"),
            rect_of(&runtime, "offers"),
            rect_of(&runtime, "connections"),
        );
        if beside {
            assert!(
                connections[0] >= inputs[0] + inputs[2] && connections[1] < offers[1],
                "at {width} Connections is to the right: {inputs:?} {offers:?} {connections:?}"
            );
        } else {
            assert!(
                connections[1] >= offers[1] + offers[3],
                "at {width} Connections is under Offers: {offers:?} {connections:?}"
            );
        }
    }
}

#[test]
fn the_filter_narrows_the_list_to_workflows_and_personas_it_names() {
    let harness = Harness::<App>::new();
    let mut read = read_of(
        vec![
            one_workflow("plan", "Plan", json!([]), json!({})),
            one_workflow("architecture", "Architecture review", json!([]), json!({})),
        ],
        json!([]),
    );
    read["personas"] = json!([
        { "name": "architect", "description": "", "layer": "baseline", "path": "/p/architect.md", "extends": null, "body": "" },
        { "name": "planner", "description": "", "layer": "baseline", "path": "/p/planner.md", "extends": null, "body": "" },
    ]);
    let mut runtime = shown(&harness, read);
    let mut at = 200.0;
    tap(&mut runtime, "filter", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("archi".into()),
        mods: rune::Mods::default(),
    });
    at += 100.0;
    runtime.invalidate();
    runtime.frame_at(at);
    let listed = said_in(&runtime, "definitions");
    for kept in [
        "Architecture review",
        "architect",
        "Workflows · 1",
        "Personas · 1",
    ] {
        assert!(listed.iter().any(|s| s == kept), "{kept}: {listed:?}");
    }
    for gone in ["Plan", "planner"] {
        assert!(!listed.iter().any(|s| s == gone), "{gone}: {listed:?}");
    }
}

#[test]
fn a_filter_matching_only_a_workflow_that_would_not_load_shows_the_match() {
    let harness = Harness::<App>::new();
    let mut runtime = shown(&harness, definitions());
    let mut at = 200.0;
    tap(&mut runtime, "filter", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("odd.workflow.ts".into()),
        mods: rune::Mods::default(),
    });
    runtime.invalidate();
    runtime.frame_at(at + 100.0);
    let listed = said_in(&runtime, "definitions");
    assert!(
        listed.iter().any(|s| s.ends_with("odd.workflow.ts")),
        "{listed:?}"
    );
    assert!(
        !listed.iter().any(|s| s.starts_with("Nothing matches")),
        "{listed:?}"
    );
}

#[test]
fn a_filter_matching_only_a_persona_load_error_shows_that_error() {
    let harness = Harness::<App>::new();
    let mut read = definitions();
    read["errors"] = json!([
        "/x/personas/malformed.md: invalid front matter",
        "/x/personas/missing.md: unknown parent",
    ]);
    let mut runtime = shown(&harness, read);
    let mut at = 200.0;
    tap(&mut runtime, "filter", &mut at);
    runtime.key(rune::KeyEvent {
        key: rune::Key::Text("malformed.md".into()),
        mods: rune::Mods::default(),
    });
    runtime.invalidate();
    runtime.frame_at(at + 100.0);
    let listed = said_in(&runtime, "definitions");
    assert!(
        listed.iter().any(|s| s.contains("malformed.md")),
        "{listed:?}"
    );
    assert!(
        !listed.iter().any(|s| s.starts_with("Nothing matches")),
        "{listed:?}"
    );
    assert!(
        !listed.iter().any(|s| s.contains("missing.md")),
        "{listed:?}"
    );
}

#[test]
fn a_start_from_the_page_sends_an_optional_choice_and_its_empty_value_as_chosen() {
    let harness = Harness::<App>::new();
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", a_then_input(), json!({}))],
            json!([]),
        ),
    );
    let startable = json!([{ "id": "plan", "title": "Plan", "description": "",
        "inputs": [{ "name": "then", "required": false,
            "schema": a_then_input()[0]["schema"].clone() }] }]);
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    let mut sent_with = |pick: Option<&str>| {
        harness.fake.will_answer("workflows", Ok(startable.clone()));
        harness.fake.will_answer("act", Ok(json!("started r-1")));
        tap_label(&mut runtime, "Start a Run…", &mut at);
        settle(&harness, &mut runtime);
        if let Some(pick) = pick {
            tap_in(&mut runtime, "queued-input-then", pick, &mut at);
        }
        tap(&mut runtime, "queued-start", &mut at);
        settle(&harness, &mut runtime);
        harness.fake.asked_of("act").last().unwrap()["action"]["input"].clone()
    };
    assert_eq!(
        sent_with(None),
        json!({ "workspace": "projects-root" }),
        "unset is left out"
    );
    assert_eq!(
        sent_with(Some("implement")),
        json!({ "workspace": "projects-root", "then": "implement" })
    );
    assert_eq!(
        sent_with(Some("(empty)")),
        json!({ "workspace": "projects-root", "then": "" }),
        "the empty choice is sent as empty"
    );
}

#[test]
fn start_sends_boolean_and_number_or_text_inputs_as_text() {
    let harness = Harness::<App>::new();
    let inputs = json!([
        { "name": "improving", "required": false, "strategy": null,
            "limits": [], "schema": { "type": "boolean" } },
        { "name": "code", "required": false, "strategy": null, "limits": [],
            "schema": { "anyOf": [{ "type": "number" }, { "type": "string" }], "default": "003" } }
    ]);
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("review", "Review", inputs.clone(), json!({}))],
            json!([]),
        ),
    );
    let startable = json!([{ "id": "review", "title": "Review", "description": "",
        "inputs": inputs }]);
    let mut at = 200.0;
    tap_label(&mut runtime, "Review", &mut at);
    harness.fake.will_answer("workflows", Ok(startable));
    harness.fake.will_answer("act", Ok(json!("started r-1")));
    tap_label(&mut runtime, "Start a Run…", &mut at);
    settle(&harness, &mut runtime);
    tap_in(&mut runtime, "queued-input-improving", "Yes", &mut at);
    tap(&mut runtime, "queued-start", &mut at);
    settle(&harness, &mut runtime);
    let asked = harness.fake.asked_of("act").last().unwrap().clone();
    let decoded = serde_json::from_value::<ActPayload>(asked.clone())
        .unwrap_or_else(|e| panic!("{asked} is no act payload: {e}"));
    let ActPayloadAction::Start(start) = decoded.action else {
        panic!("{asked} is no Start");
    };
    assert_eq!(
        start.input.get("improving").map(String::as_str),
        Some("true")
    );
    assert_eq!(start.input.get("code").map(String::as_str), Some("003"));
}

#[test]
fn a_choice_the_next_workflow_does_not_offer_is_not_carried_to_it() {
    let harness = Harness::<App>::new();
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", a_then_input(), json!({}))],
            json!([]),
        ),
    );
    let after_implement = json!({ "anyOf": [
        { "type": "string", "enum": [""] },
        { "type": "string", "enum": ["finish"] },
        { "type": "string", "enum": ["release"] }] });
    let startable = json!([
        { "id": "plan", "title": "Plan", "description": "",
            "inputs": [{ "name": "then", "required": false,
                "schema": a_then_input()[0]["schema"].clone() }] },
        { "id": "implement", "title": "Implement", "description": "",
            "inputs": [{ "name": "then", "required": false, "schema": after_implement }] },
    ]);
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    for (pick, expected) in [
        ("implement", json!({ "workspace": "projects-root" })),
        (
            "(empty)",
            json!({ "workspace": "projects-root", "then": "" }),
        ),
    ] {
        harness.fake.will_answer("workflows", Ok(startable.clone()));
        harness.fake.will_answer("act", Ok(json!("started r-1")));
        tap_label(&mut runtime, "Start a Run…", &mut at);
        settle(&harness, &mut runtime);
        tap_in(&mut runtime, "queued-input-then", pick, &mut at);
        tap(&mut runtime, "queued-workflow-implement", &mut at);
        tap(&mut runtime, "queued-start", &mut at);
        settle(&harness, &mut runtime);
        let asked = harness.fake.asked_of("act");
        let action = &asked.last().expect("Implement starts")["action"];
        assert_eq!(action["workflow"], "implement");
        assert_eq!(action["input"], expected, "Implement after {pick}");
    }
}

#[test]
fn a_declared_type_is_named_even_where_its_values_are_listed() {
    assert_eq!(
        kind_of(Some(&json!({ "type": "string", "enum": ["1"] }))),
        "string"
    );
}

#[test]
fn a_read_superseded_by_a_newer_one_is_never_shown() {
    let harness = Harness::<App>::new();
    let mut app = flock_app(&harness);
    app.open_page(Page::Workflows);
    app.open_page(Page::Workflows);
    let mut runtime = runtime(app);
    harness.fake.answer(
        "definitions",
        Ok(read_of(
            vec![one_workflow("stale", "Stale one", json!([]), json!({}))],
            json!([]),
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(100.0);
    assert!(!said(&runtime, "Stale one"), "the older read is dropped");
    harness.fake.answer(
        "definitions",
        Ok(read_of(
            vec![one_workflow("plan", "Plan", json!([]), json!({}))],
            json!([]),
        )),
    );
    settle(&harness, &mut runtime);
    runtime.frame_at(200.0);
    assert!(said(&runtime, "Plan"), "the newest read is shown");
}

#[test]
fn a_connection_a_workflow_needs_offers_no_fallback_for_it() {
    let harness = Harness::<App>::new();
    let metadata = json!({ "connections": {
        "needs": { "gitlab": { "with": "Opens the merge request" } },
        "uses": { "gitlab": { "with": "Comments on it", "without": "Leaves it bare" } },
    } });
    let mut runtime = shown(
        &harness,
        read_of(
            vec![one_workflow("plan", "Plan", json!([]), metadata.clone())],
            json!([{ "id": "plan", "connections": metadata["connections"].clone() }]),
        ),
    );
    let mut at = 200.0;
    tap_label(&mut runtime, "Plan", &mut at);
    let connections = said_in(&runtime, "connections");
    assert_eq!(
        connections.iter().filter(|s| *s == "GitLab").count(),
        1,
        "{connections:?}"
    );
    assert!(connections.iter().any(|s| s == "Does not start without it"));
    assert!(
        !connections.iter().any(|s| s.contains("Leaves it bare")),
        "{connections:?}"
    );
}
