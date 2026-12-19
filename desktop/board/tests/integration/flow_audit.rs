//! The Flow tab as the design draws it, past its glyphs: state marks in the Wave matrix, the
//! Inspector saying what the graph says, text legible on the surface it sits on, the Running
//! ring turning, the phase rail, selection, density and micro-step durations.

use crate::support::flow_scenes::*;
use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::model::Target;
use collie_desktop_theme::{contrast, flat, kit, tones};
use rune::{Color, ElementInfo, Runtime};
use serde_json::json;

fn select(runtime: &mut Runtime<App>, target: Target) {
    runtime.update(|app, _| app.select(target));
    runtime.invalidate();
    runtime.frame(1.0);
}

fn element(runtime: &Runtime<App>, key: &str) -> ElementInfo {
    runtime
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("no {key}"))
}

fn parallel(harness: &Harness<App>, dark: bool) -> Runtime<App> {
    flow_scene_in(
        harness,
        RUN,
        detail(RUN, parallel_scenario_flow()),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
        scenario_agents(),
        dark,
    )
}

fn orchestrator() -> Target {
    Target::Step(spot(RUN, "changes"))
}

#[test]
fn every_progress_matrix_segment_draws_its_state_mark() {
    let harness = Harness::new();
    let mut runtime = parallel(&harness, true);
    select(&mut runtime, orchestrator());
    let elements = runtime.elements();
    let segments: Vec<usize> = (0..elements.len())
        .filter(|&i| {
            !elements[i].exiting
                && elements[i]
                    .key
                    .as_deref()
                    .is_some_and(|key| key.starts_with("orchestrator-seg-"))
        })
        .collect();
    assert!(segments.len() >= 10, "the matrix draws its segments");
    let bare: Vec<_> = segments
        .iter()
        .filter(|&&at| !elements.iter().any(|e| e.parent == Some(at)))
        .map(|&at| elements[at].key.clone())
        .collect();
    assert!(bare.is_empty(), "segments told by colour alone: {bare:?}");
}

#[test]
fn the_step_inspector_names_a_held_step_held_as_the_graph_does() {
    let harness = Harness::new();
    let mut flow = linear_flow();
    flow["lanes"][0]["nodes"][1]["state"] = json!("waiting");
    flow["lanes"][0]["nodes"][1]["wait"] = json!("hold");
    let mut runtime = flow_scene_in(
        &harness,
        "r-lin",
        detail("r-lin", flow),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
        scenario_agents(),
        true,
    );
    select(&mut runtime, Target::Step(spot("r-lin", "build")));
    let graph = node_at(&runtime, "flow-r-lin-build").expect("Build in the graph");
    assert_eq!(graph["name"], "Build, held");
    let status = element(&runtime, "inspector-status");
    assert!(
        status
            .text
            .as_deref()
            .is_some_and(|said| said.starts_with("held")),
        "the Inspector says {:?}",
        status.text
    );
}

/// The surface `at` is drawn on: the page, then each ancestor's fill laid over it.
fn surface(elements: &[ElementInfo], at: usize, page: Color) -> Color {
    let mut chain = Vec::new();
    let mut up = elements[at].parent;
    while let Some(i) = up {
        chain.push(elements[i].fill);
        up = elements[i].parent;
    }
    chain
        .into_iter()
        .rev()
        .fold(page, |under, fill| flat(fill, under))
}

fn faint_text(runtime: &Runtime<App>, dark: bool) -> Vec<String> {
    let page = kit(dark).c.bg_base;
    let elements = runtime.elements();
    let in_flow = |mut at: Option<usize>| {
        while let Some(i) = at {
            if elements[i].key.as_deref() == Some("tabpanel-flow") {
                return true;
            }
            at = elements[i].parent;
        }
        false
    };
    (0..elements.len())
        .filter(|&i| {
            let e = &elements[i];
            !e.exiting
                && e.text.as_deref().is_some_and(|t| !t.trim().is_empty())
                && e.text_color.is_some()
                && in_flow(e.parent)
        })
        .filter_map(|i| {
            let e = &elements[i];
            let mut ink = e.text_color?;
            ink.a *= e.opacity;
            let under = surface(&elements, i, page);
            let ratio = contrast(ink, under);
            (ratio < 4.5).then(|| format!("{:?} {ratio:.2}", e.text))
        })
        .collect()
}

#[test]
fn every_flow_text_reads_at_aa_on_the_surface_it_sits_on_in_ink_and_paper() {
    for dark in [true, false] {
        let theme = if dark { "Ink" } else { "Paper" };
        for (scenario, run, answer, runs) in scenarios() {
            let harness = Harness::new();
            let runtime = flow_scene_in(
                &harness,
                run,
                answer,
                runs,
                changes_empty(),
                (1600.0, 1000.0),
                scenario_agents(),
                dark,
            );
            let faint = faint_text(&runtime, dark);
            assert!(faint.is_empty(), "{scenario} in {theme}: {faint:?}");
        }
        let harness = Harness::new();
        let mut runtime = parallel(&harness, dark);
        select(&mut runtime, orchestrator());
        let faint = faint_text(&runtime, dark);
        assert!(faint.is_empty(), "the Wave Inspector in {theme}: {faint:?}");
    }
}

#[test]
fn a_running_mark_turns_on_the_shared_clock() {
    let harness = Harness::new();
    let runtime = flow_scene_in(
        &harness,
        "r-lin",
        linear_detail(),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
        scenario_agents(),
        true,
    );
    let elements = runtime.elements();
    let row = elements
        .iter()
        .position(|e| !e.exiting && e.key.as_deref() == Some("flow-r-lin-build"))
        .expect("Build in the graph");
    let under_row = |mut at: Option<usize>| {
        while let Some(i) = at {
            if i == row {
                return true;
            }
            at = elements[i].parent;
        }
        false
    };
    assert!(
        elements
            .iter()
            .any(|e| e.loop_phase.is_some() && under_row(e.parent)),
        "Build runs, so its mark turns"
    );
}

#[test]
fn the_design_scenarios_show_every_state_flow_draws() {
    let mut said = Vec::new();
    for (_, run, answer, runs) in scenarios() {
        let harness = Harness::new();
        let runtime = flow_scene_of(
            &harness,
            run,
            answer,
            runs,
            changes_empty(),
            (1600.0, 1000.0),
        );
        let graph = node_at(&runtime, "flow-graph").expect("the graph");
        said.extend(
            within(&graph)
                .into_iter()
                .filter_map(|n| n["name"].as_str().map(String::from)),
        );
    }
    for word in [
        "done",
        "ready for release",
        "running",
        "needs you",
        "failed",
        "held",
        "queued",
        "skipped",
    ] {
        assert!(
            said.iter().any(|name| name.ends_with(&format!(", {word}"))
                || name.ends_with(&format!(" · {word}"))
                || name.contains(&format!(" · {word} · "))),
            "no scenario shows {word}"
        );
    }
}

#[test]
fn a_failed_step_is_inspected_from_the_attention_strip_not_answered() {
    let harness = Harness::new();
    let mut flow = linear_flow();
    flow["lanes"][0]["nodes"][1]["state"] = json!("failed");
    flow["lanes"][0]["nodes"][1]["said"] = json!("cargo test exited 101");
    let runtime = flow_scene_in(
        &harness,
        "r-lin",
        detail("r-lin", flow),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
        vec![],
        true,
    );
    let strip = node_at(&runtime, "flow-attention").expect("the Attention strip");
    assert!(
        said_in(&runtime, "flow-attention").contains("Build failed"),
        "{strip:#}"
    );
    assert_eq!(
        node_at(&runtime, "flow-attention-jump").expect("its jump")["name"],
        "Inspect"
    );
}

#[test]
fn the_wave_inspector_names_each_item_needing_attention_by_its_state() {
    let harness = Harness::new();
    let mut runtime = parallel(&harness, true);
    select(&mut runtime, orchestrator());
    for (entry, word) in [("c-rust", "needs you"), ("c-lint", "failed")] {
        let item = node_at(&runtime, &format!("orchestrator-attention-{entry}"))
            .unwrap_or_else(|| panic!("no attention item for {entry}"));
        assert!(
            item["name"]
                .as_str()
                .is_some_and(|name| name.contains(word)),
            "{entry}: {item:#}"
        );
    }
}

#[test]
fn the_phase_rail_runs_from_each_step_to_the_next() {
    let harness = Harness::new();
    let runtime = flow_scene_of(
        &harness,
        "r-lin",
        linear_detail(),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    for (from, to) in [("lint", "build"), ("build", "review")] {
        let line = rect(&runtime, &format!("flow-connector-r-lin-{from}"));
        let start = rect(&runtime, &format!("flow-r-lin-{from}"));
        let next = rect(&runtime, &format!("flow-r-lin-{to}"));
        assert!(
            line[1] <= start[1] + start[3] && line[1] + line[3] >= next[1] - 0.5,
            "{from}'s rail {line:?} stops short of {to} {next:?}"
        );
    }
}

#[test]
fn each_wave_hangs_its_lanes_off_a_rail_of_its_own() {
    let harness = Harness::new();
    let runtime = parallel(&harness, true);
    let rail = rect(&runtime, &format!("flow-wave-rail-{RUN}-changes-1"));
    let lanes = ["c-sec", "c-rust", "c-cons", "c-perf", "c-lint", "c-held"];
    let last = rect(&runtime, "flow-change-c-held");
    assert!(
        rail[1] + rail[3] >= last[1] + 10.0,
        "Wave 1's rail {rail:?} stops above its last lane {last:?}"
    );
    for entry in lanes {
        let tick = rect(&runtime, &format!("flow-lane-tick-{entry}"));
        let lane = rect(&runtime, &format!("flow-change-{entry}"));
        assert!(
            (tick[0] - (rail[0] + rail[2])).abs() <= 1.0
                && (tick[0] + tick[2] - lane[0]).abs() <= 1.0,
            "{entry}'s tick {tick:?} does not join the rail {rail:?} to its lane {lane:?}"
        );
    }
    let queued = rect(&runtime, &format!("flow-wave-rail-{RUN}-changes-2"));
    assert!(queued[3] > 0.0, "Wave 2 has its own rail");
}

#[test]
fn the_selected_lane_and_micro_step_wear_the_iris_outline() {
    for dark in [true, false] {
        let harness = Harness::new();
        let runtime = parallel(&harness, dark);
        let iris = tones(dark).brand;
        let micro = element(&runtime, "flow-micro-c-rust-review");
        assert_eq!(micro.fill, iris.bg, "the chosen micro-step's fill");
        assert_eq!(
            micro.border_color,
            Some(iris.icon),
            "the chosen micro-step's outline"
        );
        let lane = element(&runtime, "flow-change-c-rust");
        assert_eq!(
            lane.border_color,
            Some(iris.icon),
            "the chosen lane's outline"
        );
        let other = element(&runtime, "flow-change-c-sec");
        assert_ne!(other.border_color, Some(iris.icon), "an unchosen lane");
    }
}

fn label_size(runtime: &Runtime<App>, pill: &ElementInfo) -> Option<f32> {
    let elements = runtime.elements();
    let at = elements.iter().position(|x| x.path == pill.path)?;
    elements
        .iter()
        .find(|x| x.parent == Some(at) && x.text.is_some())
        .and_then(|x| x.text_style.as_ref().map(|s| s.size))
}

#[test]
fn compact_draws_smaller_micro_steps_than_detailed() {
    let harness = Harness::new();
    let mut runtime = parallel(&harness, true);
    let detailed = element(&runtime, "flow-micro-c-sec-build");
    press(&mut runtime, "flow-density-compact");
    let compact = element(&runtime, "flow-micro-c-sec-build");
    assert!(
        compact.rect[3] < detailed.rect[3],
        "compact {:?} against detailed {:?}",
        compact.rect,
        detailed.rect
    );
    let compact_size = label_size(&runtime, &compact);
    press(&mut runtime, "flow-density-detailed");
    let detailed = element(&runtime, "flow-micro-c-sec-build");
    let detailed_size = label_size(&runtime, &detailed);
    assert!(
        compact_size < detailed_size,
        "compact type {compact_size:?} against detailed {detailed_size:?}"
    );
}

#[test]
fn a_timed_micro_step_shows_how_long_it_took() {
    let harness = Harness::new();
    let runtime = parallel(&harness, true);
    let build = node_at(&runtime, "flow-micro-c-sec-build").expect("security's Build");
    assert_eq!(build["name"], "Build · done · 12m 18s");
    assert!(
        said_in(&runtime, "flow-micro-c-sec-build").contains("12m 18s")
            || runtime
                .elements()
                .iter()
                .any(|e| e.text.as_deref() == Some("12m 18s")),
        "the duration is drawn"
    );
}

fn overlap(a: [f32; 4], b: [f32; 4]) -> f32 {
    let w = (a[0] + a[2]).min(b[0] + b[2]) - a[0].max(b[0]);
    let h = (a[1] + a[3]).min(b[1] + b[3]) - a[1].max(b[1]);
    if w > 0.0 && h > 0.0 { w * h } else { 0.0 }
}

#[test]
fn an_expanded_check_keeps_its_name_clear_of_its_verdict_at_narrow_widths() {
    for width in [1600.0, 1520.0, 1500.0] {
        for dark in [true, false] {
            let harness = Harness::new();
            let mut runtime = flow_scene_in(
                &harness,
                "r-lin",
                linear_detail(),
                linear_runs(),
                changes_empty(),
                (width, 1000.0),
                scenario_agents(),
                dark,
            );
            runtime.update(|app, _| {
                app.choose_part(collie_desktop_board::flow::inspector::Part::Checks);
                app.toggle_evidence("verification:v-types");
            });
            runtime.invalidate();
            runtime.frame(1.0);
            let elements = runtime.elements();
            let shown = |said: &dyn Fn(&str) -> bool| {
                elements
                    .iter()
                    .find(|e| !e.exiting && e.text.as_deref().is_some_and(|t| said(t)))
                    .map(|e| e.rect)
            };
            let name = shown(&|t| t == "bun run typecheck").expect("the check's name");
            for fact in [
                shown(&|t| t.starts_with("fail, expected")).expect("its verdict"),
                shown(&|t| t.starts_with("exit 2")).expect("its run"),
            ] {
                assert_eq!(
                    overlap(name, fact),
                    0.0,
                    "at {width} wide, dark {dark}: name {name:?} against {fact:?}"
                );
            }
        }
    }
}
