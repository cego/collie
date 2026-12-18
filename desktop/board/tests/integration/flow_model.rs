//! The Flow tab's view model: Waves of Change runs under their workflow Step, the Task's
//! earlier Runs, what each item shows, rollups, filters, Attention, focus and keys.

use collie_desktop_board::flow::Spot;
use collie_desktop_board::flow::inspector;
use collie_desktop_board::flow::model::{
    self, Density, Filter, Graph, Press, Rollup, Shown, Target, attention, auto_focus, crumbs,
    duration, filtered, graph, pressed, refocus, rollup,
};
use collie_desktop_board::record::runs::{history, later_runs};
use collie_desktop_board::record::when::epoch_ms;
use collie_desktop_protocol::generated::{DetailFlow, NodeRun, TaskRunsSuccess};
use rune::Key;
use serde_json::{Value, json};

const RUN: &str = "r-impl";

/// A Change run listed under a workflow Step: its entry, Wave, title and link summary.
fn change(entry: &str, wave: u32, title: &str, link: Value) -> Value {
    let state = link["state"].clone();
    json!({"id": entry, "title": title, "state": state, "kind": "link", "description": "",
        "role": null, "declared": false, "said": null, "wait": null, "produces": null,
        "offPath": false, "place": null, "started": null, "ended": null, "attempts": [],
        "ranOn": null, "questions": [], "wave": wave, "link": link})
}

fn node(id: &str, kind: &str, state: &str, extra: Value, runs: Vec<Value>) -> Value {
    let mut node = json!({"id": id, "title": id, "kind": kind, "description": "",
        "role": null, "declared": true, "state": state, "said": null, "wait": null,
        "produces": null, "offPath": false, "place": null, "started": null, "ended": null,
        "attempts": [], "ranOn": null, "questions": [], "runs": runs});
    for (k, v) in extra.as_object().unwrap() {
        node[k] = v.clone();
    }
    node
}

fn micro(id: &str, state: &str) -> Value {
    json!({"id": id, "label": id, "state": state})
}

/// A link summary of Change run \`run\` in \`state\`, its fields \`extra\`.
fn link(run: Option<&str>, state: &str, extra: Value) -> Value {
    let mut one = json!({"run": run, "machine": null, "state": state, "said": null});
    for (k, v) in extra.as_object().unwrap() {
        one[k] = v.clone();
    }
    one
}

/// Implement's Flow: Plan in done, Change runs fanning six Changes over two Waves, What next
/// to come; \`rust\`, \`cons\` and \`perf\` are the states of desktop-rust's review,
/// consolidation's checks and performance's build, and of those Changes.
fn waves_with(rust: &str, cons: &str, perf: &str) -> DetailFlow {
    let runs = vec![
        change(
            "c-sec",
            1,
            "security",
            link(
                Some("r-sec"),
                "done",
                json!({
            "name": "security", "mr": {"id": "!781", "state": "open"},
            "steps": [micro("build", "done"), micro("review", "done"), micro("checks", "done")]}),
            ),
        ),
        change(
            "c-rust",
            1,
            "desktop-rust",
            link(
                Some("r-rust"),
                rust,
                json!({
            "name": "desktop-rust", "model": "codex/gpt-5.4",
            "heartbeat": "Review r2 · waiting on you", "branch": "collie/desktop-rust",
            "steps": [micro("build", "done"), micro("review", rust), micro("checks", "expected")]}),
            ),
        ),
        change(
            "c-cons",
            1,
            ".--consolidation",
            link(
                Some("r-cons"),
                cons,
                json!({
            "steps": [micro("build", "done"), micro("checks", cons)]}),
            ),
        ),
        change(
            "c-perf",
            1,
            "performance",
            link(
                Some("r-perf"),
                perf,
                json!({
            "name": "performance", "steps": [micro("build", perf)]}),
            ),
        ),
        change(
            "c-held",
            1,
            "correctness",
            link(
                Some("r-held"),
                "running",
                json!({
            "name": "correctness", "wait": "hold", "steps": [micro("build", "running")]}),
            ),
        ),
        change(
            "repo:integration",
            2,
            "integration",
            link(
                None,
                "expected",
                json!({
            "name": "integration"}),
            ),
        ),
    ];
    flow(vec![
        node(
            "plan-in",
            "agent",
            "done",
            json!({"started": "2026-12-18T09:00:00Z",
            "ended": "2026-12-18T09:10:00Z"}),
            vec![],
        ),
        node(
            "changes",
            "workflow",
            "running",
            json!({"title": "Change runs"}),
            runs,
        ),
        node("what-next", "question", "expected", json!({}), vec![]),
    ])
}

fn waves() -> DetailFlow {
    waves_with("needs-you", "failed", "running")
}

fn flow(nodes: Vec<Value>) -> DetailFlow {
    serde_json::from_value(json!({"lanes": [{"run": RUN, "workflow": "implement",
        "title": "Implement", "machine": "vm-mk", "requestedBy": null, "execution": "running",
        "declared": true, "nodes": nodes}], "current": null, "release": null}))
    .unwrap()
}

fn linear(states: &[&str]) -> DetailFlow {
    flow(
        states
            .iter()
            .enumerate()
            .map(|(i, state)| node(&format!("s{i}"), "agent", state, json!({}), vec![]))
            .collect(),
    )
}

fn spot(node: &str) -> Spot {
    Spot {
        run: RUN.into(),
        node: node.into(),
    }
}

fn at_change(entry: &str, micro: Option<&str>) -> Target {
    Target::Change {
        step: spot("changes"),
        entry: entry.into(),
        micro: micro.map(String::from),
    }
}

fn names(graph: &Graph, phase: &str) -> Vec<(u32, Vec<String>)> {
    graph
        .phases
        .iter()
        .find(|p| p.spot.node == phase)
        .unwrap()
        .waves
        .iter()
        .map(|w| (w.n, w.changes.iter().map(|c| c.name.clone()).collect()))
        .collect()
}

#[test]
fn a_workflow_steps_change_runs_are_grouped_by_wave_under_it_with_clean_names() {
    let g = graph(&waves(), RUN);
    let phases: Vec<&str> = g.phases.iter().map(|p| p.spot.node.as_str()).collect();
    assert_eq!(phases, ["plan-in", "changes", "what-next"]);
    assert_eq!(
        names(&g, "changes"),
        [
            (
                1,
                vec![
                    "security".into(),
                    "desktop-rust".into(),
                    "consolidation".into(),
                    "performance".into(),
                    "correctness".into()
                ]
            ),
            (2, vec!["integration".to_string()]),
        ]
    );
    assert!(g.phases[0].waves.is_empty() && g.phases[2].waves.is_empty());
    let rust = &g.phases[1].waves[0].changes[1];
    assert_eq!(rust.run.as_deref(), Some("r-rust"));
    assert_eq!(rust.model.as_deref(), Some("codex/gpt-5.4"));
    let micro: Vec<&str> = rust.steps.iter().map(|s| s.label.as_str()).collect();
    assert_eq!(micro, ["build", "review", "checks"]);
}

fn task_runs() -> TaskRunsSuccess {
    let run = |id: &str, workflow: &str, extra: Value| {
        let mut one = json!({"installation": "i-vm", "run": id, "workflow": workflow,
            "state": "running", "created": "2026-12-18T09:00:00Z", "finished": null,
            "evidence": [], "unavailable": null});
        for (k, v) in extra.as_object().unwrap() {
            one[k] = v.clone();
        }
        one
    };
    serde_json::from_value(json!({"runs": [
        // An older host's Change run: no parent, but the Flow links it.
        run("r-perf", "implement", json!({})),
        run("r-rust", "implement", json!({"parent": RUN, "wave": 1, "change": "desktop-rust"})),
        run("r-sec", "implement", json!({"parent": RUN, "wave": 1, "change": "security"})),
        run(RUN, "implement", json!({})),
        run("r-impl-old", "implement", json!({"disposition": {"kind": "superseded",
            "ref": "r-impl", "at": "2026-12-18T09:00:00Z", "by": "mk", "note": null,
            "successor": {"run": RUN}}})),
        run("r-plan", "plan", json!({})),
    ], "task": "t1", "older": 0, "unreadable": null}))
    .unwrap()
}

#[test]
fn earlier_runs_are_the_standalone_ones_and_change_runs_are_never_among_them() {
    let read = task_runs();
    let flow = waves();
    let h = history(&read, RUN, Some(&flow));
    assert_eq!(h.current.as_deref(), Some(RUN));
    assert_eq!(h.earlier, ["r-impl-old", "r-plan"]);
    let opened_on_a_change = history(&read, "r-rust", Some(&flow));
    assert_eq!(opened_on_a_change.current.as_deref(), Some(RUN));
    assert_eq!(opened_on_a_change.earlier, ["r-impl-old", "r-plan"]);
}

#[test]
fn only_a_standalone_run_is_offered_mark_superseded_by_a_later_standalone_run() {
    let read = task_runs();
    let flow = waves();
    let later = |run: &str| -> Vec<String> {
        later_runs(&read, run, Some(&flow))
            .into_iter()
            .map(|l| l.run)
            .collect()
    };
    assert!(later("r-rust").is_empty(), "a Change run was offered");
    assert!(
        later("r-perf").is_empty(),
        "an older host's Change run was offered"
    );
    assert_eq!(
        later("r-impl-old"),
        [RUN],
        "Change runs were offered as successors"
    );
    assert!(later(RUN).is_empty());
}

#[test]
fn durations_read_in_whole_units_from_seconds_to_hours() {
    assert_eq!(duration(42_000.0), "42s");
    assert_eq!(duration(258_000.0), "4m 18s");
    assert_eq!(duration(540_000.0), "9m");
    assert_eq!(duration(4_320_000.0), "1h 12m");
    assert_eq!(duration(82_680_000.0), "22h 58m");
    assert_eq!(duration(7_200_000.0), "2h");
}

fn node_run(fields: Value) -> NodeRun {
    let mut one = json!({"id": "review", "title": "Review", "kind": "agent", "description": "",
        "role": null, "declared": true, "state": "expected", "said": null, "wait": null,
        "produces": null, "offPath": false, "place": null, "started": null, "ended": null,
        "attempts": [], "ranOn": null, "questions": []});
    for (k, v) in fields.as_object().unwrap() {
        one[k] = v.clone();
    }
    serde_json::from_value(one).unwrap()
}

#[test]
fn a_usual_time_over_an_hour_is_said_whole_never_cut_to_22_h_58() {
    let now = epoch_ms("2026-10-23T09:09:00Z").unwrap();
    let running = node_run(
        json!({"state": "running", "started": "2026-10-23T09:00:00Z",
        "usual": 82_680_000}),
    );
    let said = inspector::step_timing(&running, &[], now).unwrap();
    assert_eq!(said, "9m so far, usually 22h 58m");
    assert!(!said.contains("22 h 58"));
}

#[test]
fn an_older_hosts_change_title_loses_its_root_prefix() {
    assert_eq!(model::clean_name(".--consolidation"), "consolidation");
    assert_eq!(model::clean_name("payments/refunds"), "payments/refunds");
    let g = graph(&waves(), RUN);
    let all: Vec<&str> = g.phases[1]
        .waves
        .iter()
        .flat_map(|w| &w.changes)
        .map(|c| c.name.as_str())
        .collect();
    assert!(
        all.contains(&"consolidation") && all.iter().all(|n| !n.contains(".--")),
        "{all:?}"
    );
}

fn shown(g: &Graph, entry: &str) -> Shown {
    g.phases
        .iter()
        .flat_map(|p| &p.waves)
        .flat_map(|w| &w.changes)
        .find(|c| c.entry == entry)
        .unwrap()
        .shown
}

#[test]
fn a_done_change_with_an_open_merge_request_is_ready_and_a_held_one_is_held() {
    let g = graph(&waves(), RUN);
    assert_eq!(shown(&g, "c-sec"), Shown::Ready);
    assert_eq!(shown(&g, "c-held"), Shown::Held);
    let merged = graph(
        &flow(vec![node(
            "changes",
            "workflow",
            "done",
            json!({}),
            vec![change(
                "c-sec",
                1,
                "security",
                link(
                    Some("r-sec"),
                    "done",
                    json!({
            "mr": {"id": "!781", "state": "merged"}}),
                ),
            )],
        )]),
        RUN,
    );
    assert_eq!(shown(&merged, "c-sec"), Shown::Done);
    let held = graph(
        &flow(vec![node(
            "build",
            "agent",
            "running",
            json!({"wait": "hold"}),
            vec![],
        )]),
        RUN,
    );
    assert_eq!(held.phases[0].shown, Shown::Held);
}

#[test]
fn rollups_count_parent_steps_and_change_runs_together() {
    assert_eq!(
        rollup(&graph(&waves(), RUN)),
        Rollup {
            active: 1,
            needs_you: 1,
            done: 2,
            queued: 2,
            held: 1,
            failed: 1
        }
    );
}

#[test]
fn a_filter_keeps_every_phase_and_only_the_changes_it_matches() {
    let g = filtered(&graph(&waves(), RUN), Filter::NeedsYou);
    assert_eq!(g.phases.len(), 3, "a phase was filtered out");
    assert_eq!(
        names(&g, "changes"),
        [(1, vec!["desktop-rust".to_string()])]
    );
    let queued = filtered(&graph(&waves(), RUN), Filter::Queued);
    assert_eq!(
        names(&queued, "changes"),
        [(2, vec!["integration".to_string()])]
    );
    let all = filtered(&graph(&waves(), RUN), Filter::All);
    assert_eq!(all, graph(&waves(), RUN));
}

#[test]
fn density_starts_detailed_and_toggles_to_compact_and_back() {
    let detailed = Density::default();
    assert_eq!(detailed, Density::Detailed);
    let compact = detailed.toggled();
    assert_eq!(compact, Density::Compact);
    assert_eq!(compact.toggled(), Density::Detailed);
}

#[test]
fn attention_lists_what_waits_on_the_human_or_failed_and_nothing_when_healthy() {
    let items = attention(&graph(&waves(), RUN));
    let targets: Vec<&Target> = items.iter().map(|a| &a.target).collect();
    assert_eq!(
        targets,
        [
            &at_change("c-rust", Some("review")),
            &at_change("c-cons", Some("checks"))
        ]
    );
    assert_eq!(items[0].title, "desktop-rust");
    assert!(attention(&graph(&linear(&["done", "running", "expected"]), RUN)).is_empty());
    let failed = attention(&graph(&linear(&["done", "failed"]), RUN));
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].target, Target::Step(spot("s1")));
}

#[test]
fn a_workflow_step_that_needs_you_or_failed_is_attention_and_focused_before_its_changes() {
    for state in ["needs-you", "failed"] {
        let runs = vec![change(
            "c-sec",
            1,
            "security",
            link(Some("r-sec"), "done", json!({"name": "security"})),
        )];
        let g = graph(
            &flow(vec![node(
                "changes",
                "workflow",
                state,
                json!({"title": "Change runs"}),
                runs,
            )]),
            RUN,
        );
        assert_eq!(
            attention(&g)
                .into_iter()
                .map(|a| a.target)
                .collect::<Vec<_>>(),
            [Target::Step(spot("changes"))],
            "{state} workflow Step was left out of Attention"
        );
        assert_eq!(
            auto_focus(&g),
            Some(Target::Step(spot("changes"))),
            "{state} workflow Step was not focused"
        );
    }
}

#[test]
fn auto_focus_takes_needs_you_then_failed_then_running_then_the_latest_done() {
    let focus = |f: DetailFlow| auto_focus(&graph(&f, RUN));
    assert_eq!(focus(waves()), Some(at_change("c-rust", Some("review"))));
    assert_eq!(
        focus(waves_with("done", "failed", "running")),
        Some(at_change("c-cons", Some("checks")))
    );
    assert_eq!(
        focus(waves_with("done", "done", "running")),
        Some(at_change("c-perf", Some("build")))
    );
    assert_eq!(
        focus(linear(&["done", "running", "failed"])),
        Some(Target::Step(spot("s2")))
    );
    assert_eq!(
        focus(linear(&["done", "done", "expected"])),
        Some(Target::Step(spot("s1")))
    );
    assert_eq!(
        focus(linear(&["running", "needs-you"])),
        Some(Target::Step(spot("s1")))
    );
}

#[test]
fn a_chosen_item_is_kept_while_it_exists_and_refocused_once_it_is_gone() {
    let g = graph(&waves(), RUN);
    let chosen = Target::Step(spot("plan-in"));
    assert_eq!(refocus(&g, Some(&chosen)), Some(chosen));
    let micro = at_change("c-sec", Some("checks"));
    assert_eq!(refocus(&g, Some(&micro)), Some(micro));
    let gone = at_change("c-gone", None);
    assert_eq!(
        refocus(&g, Some(&gone)),
        Some(at_change("c-rust", Some("review")))
    );
    let no_step = at_change("c-sec", Some("deploy"));
    assert_eq!(
        refocus(&g, Some(&no_step)),
        Some(at_change("c-rust", Some("review")))
    );
    assert_eq!(refocus(&g, None), Some(at_change("c-rust", Some("review"))));
}

#[test]
fn a_micro_steps_breadcrumb_climbs_to_its_change_wave_and_step() {
    let g = graph(&waves(), RUN);
    let said: Vec<(String, Option<Target>)> = crumbs(&g, &at_change("c-sec", Some("review")))
        .into_iter()
        .map(|c| (c.label, c.to))
        .collect();
    assert_eq!(
        said,
        [
            (
                "Change runs".to_string(),
                Some(Target::Step(spot("changes")))
            ),
            ("Wave 1".to_string(), Some(Target::Step(spot("changes")))),
            ("security".to_string(), Some(at_change("c-sec", None))),
            ("review".to_string(), None),
        ]
    );
    let step: Vec<String> = crumbs(&g, &Target::Step(spot("plan-in")))
        .into_iter()
        .map(|c| c.label)
        .collect();
    assert_eq!(step, ["plan-in"]);
}

fn text(key: &str) -> Key {
    Key::Text(key.into())
}

#[test]
fn keys_move_across_steps_and_lanes_and_along_a_lanes_micro_steps() {
    let g = graph(&waves(), RUN);
    let go = |at: &Target, key: Key| match pressed(&g, Some(at), &key, false) {
        Some(Press::Go(to)) => to,
        other => panic!("{key:?} from {at:?} gave {other:?}"),
    };
    let plan = Target::Step(spot("plan-in"));
    let changes = Target::Step(spot("changes"));
    assert_eq!(go(&plan, text("j")), changes);
    assert_eq!(go(&changes, Key::Down), at_change("c-sec", None));
    assert_eq!(
        go(&at_change("c-rust", Some("review")), text("j")),
        at_change("c-cons", None)
    );
    assert_eq!(go(&at_change("c-sec", None), text("k")), changes);
    assert_eq!(go(&changes, Key::Up), plan);
    assert_eq!(go(&plan, Key::Up), plan);
    assert_eq!(
        go(&at_change("repo:integration", None), Key::Down),
        Target::Step(spot("what-next"))
    );
    assert_eq!(
        go(&at_change("c-rust", None), Key::Right),
        at_change("c-rust", Some("build"))
    );
    assert_eq!(
        go(&at_change("c-rust", Some("build")), Key::Right),
        at_change("c-rust", Some("review"))
    );
    assert_eq!(
        go(&at_change("c-rust", Some("checks")), Key::Right),
        at_change("c-rust", Some("checks"))
    );
    assert_eq!(
        go(&at_change("c-rust", Some("review")), Key::Left),
        at_change("c-rust", Some("build"))
    );
    assert_eq!(
        go(&at_change("c-rust", None), Key::Enter),
        at_change("c-rust", Some("review"))
    );
    assert_eq!(
        go(&at_change("c-rust", Some("review")), Key::Escape),
        at_change("c-rust", None)
    );
    assert_eq!(go(&at_change("c-rust", None), Key::Escape), changes);
    assert_eq!(pressed(&g, Some(&plan), &Key::Escape, false), None);
    for (key, view) in [("1", 0), ("3", 2), ("5", 4)] {
        assert_eq!(
            pressed(&g, Some(&plan), &text(key), false),
            Some(Press::View(view))
        );
    }
    assert_eq!(pressed(&g, Some(&plan), &text("6"), false), None);
}

#[test]
fn no_key_is_taken_while_a_text_input_or_the_terminal_has_focus() {
    let g = graph(&waves(), RUN);
    let at = at_change("c-rust", Some("review"));
    for key in [
        text("j"),
        text("k"),
        Key::Up,
        Key::Down,
        Key::Left,
        Key::Right,
        text("1"),
        text("5"),
        Key::Enter,
        Key::Escape,
    ] {
        assert_eq!(
            pressed(&g, Some(&at), &key, true),
            None,
            "{key:?} was taken while typing"
        );
    }
    assert!(pressed(&g, Some(&at), &Key::Escape, false).is_some());
}
