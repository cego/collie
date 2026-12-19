//! The Flow tab's desktop shell: pinned control bar, conditional attention strip, full-height
//! master-detail split, wave swimlanes, history rail, standalone run menu and keyboard navigation.

use collie_desktop_board::App;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::model::Target;
use rune::{Key, Runtime};
use serde_json::json;

use crate::support::flow_scenes::*;
#[test]
fn parallel_waves_share_a_full_height_split_and_persist_a_dragged_divider() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let [_, _, _, panel_h] = rect(&runtime, "tabpanel-flow");
    let graph = rect(&runtime, "flow-graph");
    let inspector = rect(&runtime, "inspector");
    let handle = node_at(&runtime, "flow-split-flow-split-handle")
        .or_else(|| node_at(&runtime, "flow-split-handle"));
    assert!(handle.is_some(), "a split divider handle is drawn");
    assert_eq!(node_at(&runtime, "flow-split").unwrap()["role"], "group");
    assert!(
        graph[0] + graph[2] <= inspector[0] + 1.0,
        "graph {graph:?} and inspector {inspector:?} are side by side"
    );
    assert!(
        (graph[1] - inspector[1]).abs() < 2.0,
        "the two panes share the top of the split: {graph:?} {inspector:?}"
    );
    assert!(
        graph[3] > panel_h * 0.55,
        "graph height {} is no longer capped at 30% of the {panel_h} panel",
        graph[3]
    );
    assert!(
        inspector[3] > panel_h * 0.55,
        "inspector height {} fills the split",
        inspector[3]
    );

    let (hx, hy) = runtime.find("flow-split-handle").expect("split handle");
    runtime.pointer_move(hx, hy);
    runtime.frame(1.0);
    runtime.pointer_down(hx, hy);
    runtime.frame(1.0);
    runtime.pointer_move(hx - 160.0, hy);
    runtime.frame(1.0);
    runtime.pointer_up(hx - 160.0, hy);
    runtime.frame(1.0);
    let narrower = rect(&runtime, "flow-graph")[2];
    let wider = rect(&runtime, "inspector")[2];
    assert!(
        narrower < graph[2] - 60.0,
        "dragging the divider left widened the inspector: graph {} -> {narrower}",
        graph[2]
    );
    assert!(wider > inspector[2] + 60.0);

    runtime.invalidate();
    runtime.frame(1.0);
    press(&mut runtime, "tab-overview");
    settle(&harness, &mut runtime);
    press(&mut runtime, "tab-flow");
    settle(&harness, &mut runtime);
    assert!(
        (rect(&runtime, "flow-graph")[2] - narrower).abs() < 2.0
            && (rect(&runtime, "inspector")[2] - wider).abs() < 2.0,
        "the dragged ratio persists across tabs and frames"
    );

    runtime.set_viewport((860.0, 900.0), 1.0);
    for _ in 0..4 {
        runtime.invalidate();
        runtime.frame(1.0);
    }
    let graph = rect(&runtime, "flow-graph");
    let inspector = rect(&runtime, "inspector");
    assert!(
        graph[1] + graph[3] <= inspector[1] + 2.0,
        "below ~900 pt the inspector stacks under the graph: {graph:?} {inspector:?}"
    );
    assert!(
        (graph[2] - inspector[2]).abs() < 4.0,
        "stacked panes share the record width: {graph:?} {inspector:?}"
    );

    let (vx, vy) = runtime
        .find("flow-split-handle")
        .expect("stacked split handle");
    runtime.pointer_move(vx, vy);
    runtime.frame(1.0);
    runtime.pointer_down(vx, vy);
    runtime.frame(1.0);
    runtime.pointer_move(vx, vy - 90.0);
    runtime.frame(1.0);
    runtime.pointer_up(vx, vy - 90.0);
    runtime.frame(1.0);
    let dragged = rect(&runtime, "flow-graph");
    assert!(
        dragged[3] < graph[3] - 20.0,
        "dragging the stacked divider up shortens the graph: {graph:?} -> {dragged:?}"
    );
    runtime.invalidate();
    runtime.frame(1.0);
    let settled = rect(&runtime, "flow-graph");
    assert!(
        (settled[3] - dragged[3]).abs() < 4.0,
        "the stacked divider holds the dragged ratio instead of jumping: {dragged:?} -> {settled:?}"
    );

    runtime.set_viewport((1600.0, 1000.0), 1.0);
    for _ in 0..4 {
        runtime.invalidate();
        runtime.frame(1.0);
    }
    assert!(
        (rect(&runtime, "flow-graph")[2] - narrower).abs() < 4.0
            && (rect(&runtime, "inspector")[2] - wider).abs() < 4.0,
        "dragging the stacked divider keeps the wide horizontal ratio"
    );
}

#[test]
fn parallel_change_runs_render_in_labeled_wave_swimlanes_without_supersede_controls() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let wave1 = node_at(&runtime, &format!("flow-wave-{RUN}-changes-1"))
        .expect("Wave 1 group under the workflow Step");
    assert_eq!(wave1["role"], "group");
    assert!(
        wave1["name"].as_str().unwrap().contains("Wave 1"),
        "{}",
        wave1["name"]
    );
    assert!(
        wave1["name"].as_str().unwrap().contains("parallel"),
        "{}",
        wave1["name"]
    );
    let wave2 = node_at(&runtime, &format!("flow-wave-{RUN}-changes-2")).expect("Wave 2 group");
    let wave2_name = wave2["name"].as_str().unwrap();
    assert!(
        wave2_name.contains("Wave 2") && wave2_name.contains("queued"),
        "{wave2_name}"
    );
    assert!(node_at(&runtime, "flow-change-c-sec").is_some());
    let rust = node_at(&runtime, "flow-change-c-rust").unwrap();
    assert_eq!(rust["role"], "group");
    assert!(
        rust["name"].as_str().unwrap().contains("desktop-rust"),
        "{}",
        rust["name"]
    );
    assert!(node_at(&runtime, "flow-change-c-cons").is_some());
    let scene = format!(
        "{} {}",
        said_in(&runtime, "flow-graph"),
        said_in(&runtime, "flow-change-c-rust")
    );
    assert!(
        !scene.contains(".--"),
        "no raw worktree prefix survives: {scene}"
    );
    let rust_text = said_in(&runtime, "flow-change-c-rust");
    for wanted in [
        "collie/desktop-rust",
        "codex/gpt-5.4",
        "Review r2 · waiting on you",
    ] {
        assert!(
            rust_text.contains(wanted),
            "the Change swimlane says {wanted}: {rust_text}"
        );
    }
    let sec_text = said_in(&runtime, "flow-change-c-sec");
    assert!(sec_text.contains("MR !781"), "{sec_text}");
    let cons_text = said_in(&runtime, "flow-change-c-cons");
    assert!(cons_text.contains("consolidation"), "{cons_text}");
    assert!(!cons_text.contains(".--"), "{cons_text}");

    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("review".into()),
        }),
        "auto-focus starts on the blocked micro-step"
    );
    press(&mut runtime, &format!("flow-{RUN}-plan"));
    runtime.frame(1.0);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "plan"))),
        "the micro-step test starts with another Step selected"
    );
    let before = harness
        .fake
        .asked_of("runDetail")
        .into_iter()
        .filter(|p| p["runId"] == "r-rust")
        .count();
    let micro = node_at(&runtime, "flow-micro-c-rust-review").expect("a clickable micro-step");
    assert_eq!(micro["role"], "button");
    assert!(
        micro["name"].as_str().unwrap().contains("Review"),
        "{}",
        micro["name"]
    );
    press(&mut runtime, "flow-micro-c-rust-review");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("review".into()),
        })
    );
    let asked: Vec<String> = harness
        .fake
        .asked_of("runDetail")
        .into_iter()
        .filter_map(|p| p["runId"].as_str().map(String::from))
        .collect();
    assert!(
        asked.iter().filter(|id| *id == "r-rust").count() > before,
        "clicking the micro-step subscribes to its Change run again: {asked:?}"
    );
    let crumbs = said_in(&runtime, "inspector");
    for wanted in ["Change runs", "Wave 1", "desktop-rust", "Review"] {
        assert!(
            crumbs.contains(wanted),
            "the inspector says {wanted}: {crumbs}"
        );
    }

    assert!(keys_starting(&runtime, "flow-supersede-").is_empty());
    assert!(keys_starting(&runtime, "flow-run-menu-r-sec").is_empty());
    assert!(keys_starting(&runtime, "flow-run-menu-r-rust").is_empty());
    let names: String = within(&runtime.accessibility_json())
        .into_iter()
        .filter_map(|n| n["name"].as_str())
        .collect::<Vec<_>>()
        .join(" ");
    assert!(
        !names.contains("Mark superseded by"),
        "no child Change offers a supersede control"
    );
}

#[test]
fn superseded_runs_collapse_into_history_and_the_standalone_overflow_owns_supersede() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        history_flow(RUN, "build"),
        history_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let toggle = node_at(&runtime, "flow-history-toggle").expect("history rail toggle");
    assert!(
        toggle["name"].as_str().unwrap().contains("2 earlier runs"),
        "{}",
        toggle["name"]
    );
    assert!(
        toggle["name"].as_str().unwrap().contains("Superseded"),
        "{}",
        toggle["name"]
    );
    assert!(
        node_at(&runtime, "flow-history-body").is_none(),
        "the history rail starts collapsed"
    );
    press(&mut runtime, "flow-history-toggle");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-history-body").is_some());
    assert!(node_at(&runtime, "flow-history-r-old").is_some());
    assert!(node_at(&runtime, "flow-history-r-later").is_some());
    assert!(
        node_at(&runtime, "flow-history-r-child").is_none(),
        "child Change runs stay out of the history rail"
    );
    assert!(
        node_at(&runtime, "flow-history-line-r-old/flow-run-menu-r-old").is_some(),
        "an earlier standalone Run has its overflow menu in the history rail"
    );
    assert!(
        node_at(&runtime, "flow-history-line-r-later/flow-run-menu-r-later").is_none(),
        "the newest Run has nothing later to be superseded by"
    );
    press(&mut runtime, "flow-history-line-r-old/flow-run-menu-r-old");
    runtime.frame(1.0);
    assert!(
        node_at(&runtime, "flow-supersede-r-old").is_some(),
        "the history rail's overflow offers Mark superseded by…"
    );
    press(&mut runtime, "flow-history-line-r-old/flow-run-menu-r-old");
    runtime.frame(1.0);

    press(&mut runtime, "flow-history-r-old");
    harness.fake.push(
        "runDetail",
        Ok(detail("r-old", history_flow("r-old", "old-step"))),
    );
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, "r-old");
    assert_eq!(runtime.state.record_tab(), "flow");
    assert!(node_at(&runtime, "flow-r-old-old-step").is_some());
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("r-old", "old-step"))),
        "a history switch auto-focuses its Step without a click"
    );
    assert!(node_at(&runtime, "inspector").is_some());
    assert!(node_at(&runtime, "flow-return-current").is_some());
    assert!(
        node_at(&runtime, "flow-run-menu-r-old").is_some(),
        "a historical standalone Run keeps its overflow menu"
    );
    press(&mut runtime, "flow-run-menu-r-old");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-supersede-r-old").is_some());
    press(&mut runtime, "flow-supersede-r-old");
    runtime.frame(1.0);
    assert!(
        node_at(&runtime, "flow-form").is_some()
            && node_at(&runtime, "supersede-pick-r-later").is_some(),
        "a historical Run's supersede form renders on its read-only Flow"
    );

    press(&mut runtime, "flow-return-current");
    harness
        .fake
        .push("runDetail", Ok(detail(RUN, history_flow(RUN, "build"))));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, RUN);
    assert!(node_at(&runtime, &format!("flow-{RUN}-build")).is_some());
    assert_eq!(
        node_at(&runtime, "flow-return-current"),
        None,
        "back on the current Run the return control is gone"
    );

    assert!(node_at(&runtime, "flow-supersede-r-impl").is_none());
    let names = || -> String {
        within(&runtime.accessibility_json())
            .into_iter()
            .filter_map(|n| n["name"].as_str())
            .collect::<Vec<_>>()
            .join(" ")
    };
    assert!(!names().contains("Mark superseded by"));
    press(&mut runtime, &format!("flow-run-menu-{RUN}"));
    runtime.frame(1.0);
    let menu = runtime.accessibility_json();
    let supersede = within(&menu)
        .into_iter()
        .find(|n| n["role"] == "menu-item" && n["name"].as_str() == Some("Mark superseded by…"))
        .unwrap_or_else(|| panic!("no supersede item in the standalone Run menu: {menu:#}"));
    assert_eq!(supersede["key"], "flow-supersede-r-impl");
    press(&mut runtime, "flow-supersede-r-impl");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-form").is_some());
    assert!(node_at(&runtime, "supersede-pick-r-later").is_some());
    assert!(keys_starting(&runtime, "flow-supersede-r-child").is_empty());
}

#[test]
fn a_simple_linear_flow_is_a_vertical_phase_spine_without_wave_or_history_chrome() {
    let harness = Harness::new();
    let runtime = flow_scene(
        &harness,
        "r-lin",
        linear_flow(),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    assert!(node_at(&runtime, "flow-graph").is_some());
    assert!(keys_starting(&runtime, "flow-wave-").is_empty());
    assert!(keys_starting(&runtime, "flow-change-").is_empty());
    assert!(node_at(&runtime, "flow-history-toggle").is_none());
    assert!(node_at(&runtime, "flow-attention").is_none());
    let lint = rect(&runtime, "flow-r-lin-lint");
    let build = rect(&runtime, "flow-r-lin-build");
    let review = rect(&runtime, "flow-r-lin-review");
    assert!(
        build[1] > lint[1] && review[1] > build[1],
        "steps run down a vertical spine: {lint:?} {build:?} {review:?}"
    );
    for key in ["flow-connector-r-lin-lint", "flow-connector-r-lin-build"] {
        assert!(
            runtime
                .elements()
                .iter()
                .any(|e| !e.exiting && e.key.as_deref() == Some(key)),
            "the phase spine joins phases with {key}"
        );
    }
    let graph_said = said_in(&runtime, "flow-graph");
    assert!(!graph_said.contains("Wave 1"), "{graph_said}");
    assert!(!graph_said.contains("Wave 2"), "{graph_said}");
}

#[test]
fn control_bar_rollups_filters_density_and_attention_follow_live_state() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let bar = said_in(&runtime, "flow-bar");
    for pill in [
        "All 8",
        "Active 1",
        "Needs you 1",
        "Done 3",
        "Queued 2",
        "Held 1",
    ] {
        assert!(bar.contains(pill), "the control bar says {pill}: {bar}");
    }
    assert!(!bar.contains("Failed 1"), "{bar}");
    assert!(node_at(&runtime, "flow-filter-held").is_some());
    assert!(node_at(&runtime, "flow-filter-failed").is_none());

    press(&mut runtime, "flow-filter-active");
    runtime.frame(1.0);
    for phase in ["plan", "changes", "what-next"] {
        assert!(
            node_at(&runtime, &format!("flow-{RUN}-{phase}")).is_some(),
            "filtering keeps the parent phase {phase}"
        );
    }
    assert!(node_at(&runtime, "flow-change-c-cons").is_some());
    assert!(node_at(&runtime, "flow-change-c-rust").is_none());
    assert!(node_at(&runtime, "flow-change-c-sec").is_none());
    assert!(
        node_at(&runtime, &format!("flow-wave-{RUN}-changes-2")).is_none(),
        "an empty filtered Wave is not drawn"
    );
    press(&mut runtime, "flow-filter-needs-you");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-change-c-rust").is_some());
    assert!(node_at(&runtime, "flow-change-c-sec").is_none());
    press(&mut runtime, "flow-filter-all");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-change-c-sec").is_some());

    let detailed_height = rect(&runtime, "flow-change-c-rust")[3];
    assert!(said_in(&runtime, "flow-change-c-rust").contains("collie/desktop-rust"));
    press(&mut runtime, "flow-density-compact");
    runtime.frame(1.0);
    let compact = said_in(&runtime, "flow-change-c-rust");
    assert!(
        !compact.contains("collie/desktop-rust") && !compact.contains("Review r2 · waiting on you"),
        "Compact hides the lane metadata: {compact}"
    );
    assert!(
        node_at(&runtime, "flow-micro-c-rust-review").is_some(),
        "micro-steps stay clickable in Compact"
    );
    let compact_height = rect(&runtime, "flow-change-c-rust")[3];
    assert!(
        compact_height < detailed_height,
        "Compact tightens the swimlane: {detailed_height} -> {compact_height}"
    );
    press(&mut runtime, "flow-density-detailed");
    runtime.frame(1.0);
    assert!(said_in(&runtime, "flow-change-c-rust").contains("Review r2 · waiting on you"));

    let attention =
        node_at(&runtime, "flow-attention").expect("the blocked child raises attention");
    assert!(
        attention["name"].as_str().unwrap().contains("desktop-rust")
            || said_in(&runtime, "flow-attention").contains("desktop-rust"),
        "{attention:#}"
    );
    assert!(said_in(&runtime, "flow-attention").contains("SafeHandle"));
    press(&mut runtime, &format!("flow-{RUN}-plan"));
    runtime.frame(1.0);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "plan"))),
        "the attention jump test starts with another Step selected"
    );
    press(&mut runtime, "flow-attention-jump");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("review".into()),
        }),
        "the attention jump selects the blocked micro-step"
    );

    harness
        .fake
        .push("runDetail", Ok(detail(RUN, parallel_flow_with(true, true))));
    settle(&harness, &mut runtime);
    let bar = said_in(&runtime, "flow-bar");
    assert!(bar.contains("Active 2") && bar.contains("Done 4"), "{bar}");
    assert!(
        node_at(&runtime, "flow-filter-held").is_none(),
        "a zero Held count hides its filter pill"
    );
    assert!(
        node_at(&runtime, "flow-attention").is_none(),
        "once nothing is blocked the attention strip takes zero height"
    );
}

#[test]
fn keyboard_navigation_skips_change_swimlanes_hidden_by_the_status_filter() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    press(&mut runtime, "flow-filter-active");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-change-c-cons").is_some());
    assert!(node_at(&runtime, "flow-change-c-sec").is_none());
    assert!(node_at(&runtime, "flow-change-c-rust").is_none());
    press(&mut runtime, &format!("flow-{RUN}-plan"));
    runtime.frame(1.0);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "plan")))
    );
    key(&mut runtime, Key::Text("j".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes")))
    );
    key(&mut runtime, Key::Text("j".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-cons".into(),
            micro: None,
        }),
        "j lands on the visible filtered Change, never a hidden swimlane"
    );
    key(&mut runtime, Key::Text("k".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes")))
    );
}

#[test]
fn keys_leave_a_change_hidden_by_the_status_filter() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let hidden = Target::Change {
        step: spot(RUN, "changes"),
        entry: "c-rust".into(),
        micro: Some("review".into()),
    };
    assert_eq!(runtime.state.flow_target(), Some(hidden.clone()));
    press(&mut runtime, "flow-filter-active");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "flow-change-c-rust").is_none());
    assert!(node_at(&runtime, "flow-change-c-cons").is_some());
    assert_eq!(
        runtime.state.flow_target(),
        Some(hidden),
        "filtering leaves the hidden Change selected until a key moves it"
    );
    let in_graph = |runtime: &Runtime<App>| {
        focused(runtime).is_some_and(|key| {
            key == "flow-graph"
                || key.starts_with(&format!("flow-{RUN}-"))
                || key.starts_with("flow-change-")
        })
    };
    for _ in 0..30 {
        if in_graph(&runtime) {
            break;
        }
        key(&mut runtime, Key::Tab);
    }
    assert!(
        in_graph(&runtime),
        "the keyboard reached the graph: {:?}",
        focused(&runtime)
    );
    key(&mut runtime, Key::Text("j".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-cons".into(),
            micro: None,
        }),
        "j moves from a hidden Change to the next visible row"
    );
    key(&mut runtime, Key::Escape);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes")))
    );
}

#[test]
fn going_back_from_a_historical_run_clears_the_return_to_current() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        history_flow(RUN, "build"),
        history_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    press(&mut runtime, "flow-history-toggle");
    runtime.frame(1.0);
    press(&mut runtime, "flow-history-r-old");
    harness.fake.push(
        "runDetail",
        Ok(detail("r-old", history_flow("r-old", "old-step"))),
    );
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_return.as_deref(),
        Some(RUN),
        "opening a historical run remembers the current one"
    );
    press(&mut runtime, "back");
    harness
        .fake
        .push("runDetail", Ok(detail(RUN, history_flow(RUN, "build"))));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, RUN);
    assert_eq!(
        runtime.state.flow_return, None,
        "Back clears the history return marker"
    );
    assert!(
        node_at(&runtime, "flow-return-current").is_none(),
        "the active Run is not left with a stale Return to current Run button"
    );
    assert!(
        node_at(&runtime, &format!("flow-run-menu-{RUN}")).is_some(),
        "the returned-to Run keeps its Run actions menu"
    );
}

#[test]
fn choosing_the_current_run_from_history_clears_the_return_marker() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        history_flow(RUN, "build"),
        history_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    press(&mut runtime, "flow-history-toggle");
    runtime.frame(1.0);
    press(&mut runtime, "flow-history-r-old");
    harness.fake.push(
        "runDetail",
        Ok(detail("r-old", history_flow("r-old", "old-step"))),
    );
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.flow_return.as_deref(), Some(RUN));
    assert!(node_at(&runtime, &format!("flow-history-{RUN}")).is_some());
    press(&mut runtime, &format!("flow-history-{RUN}"));
    harness
        .fake
        .push("runDetail", Ok(detail(RUN, history_flow(RUN, "build"))));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, RUN);
    assert_eq!(
        runtime.state.flow_return, None,
        "choosing the remembered current Run clears the return marker"
    );
    assert!(node_at(&runtime, "flow-return-current").is_none());
}

#[test]
fn a_superseded_link_from_a_historical_run_clears_the_return_marker() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        history_flow(RUN, "build"),
        history_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    press(&mut runtime, "flow-history-toggle");
    runtime.frame(1.0);
    press(&mut runtime, "flow-history-r-old");
    harness.fake.push(
        "runDetail",
        Ok(detail("r-old", history_flow("r-old", "old-step"))),
    );
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.flow_return.as_deref(), Some(RUN));
    assert!(node_at(&runtime, "flow-current-marks").is_some());
    press(&mut runtime, &format!("flow-current-marks/mark-{RUN}"));
    harness
        .fake
        .push("runDetail", Ok(detail(RUN, history_flow(RUN, "build"))));
    settle(&harness, &mut runtime);
    assert_eq!(runtime.state.record.open.as_ref().unwrap().run, RUN);
    assert_eq!(
        runtime.state.flow_return, None,
        "following a superseded-by link clears the return marker"
    );
    assert!(node_at(&runtime, "flow-return-current").is_none());
}

#[test]
fn release_rows_render_below_the_phases_and_open_in_the_inspector() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        "r-lin",
        linear_flow_with_release(),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    assert!(node_at(&runtime, "flow-release-ci").is_some());
    assert!(node_at(&runtime, "flow-release-merged").is_some());
    press(&mut runtime, "flow-release-ci");
    settle(&harness, &mut runtime);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("release", "ci")))
    );
    assert!(said_in(&runtime, "inspector").contains("CI"));
}

#[test]
fn change_lanes_show_elapsed_time_and_armed_checkpoint_badges() {
    let harness = Harness::new();
    let mut flow = parallel_flow();
    let pause = json!({"by": "mk", "at": "2026-12-18T09:05:00Z"});
    flow["lanes"][0]["nodes"][0]["pause"] = pause.clone();
    flow["lanes"][0]["nodes"][1]["pause"] = pause.clone();
    flow["lanes"][0]["nodes"][1]["runs"][1]["pause"] = pause;
    let runtime = flow_scene(
        &harness,
        RUN,
        flow,
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let rust = said_in(&runtime, "flow-change-c-rust");
    assert!(
        rust.contains("1h 10m"),
        "a running Change shows its elapsed time: {rust}"
    );
    let graph = said_in(&runtime, "flow-graph");
    assert!(
        graph.to_lowercase().contains("pause"),
        "an armed checkpoint is marked on the phase: {graph}"
    );
    assert!(node_at(&runtime, "flow-pause-r-impl-plan").is_some());
    assert!(node_at(&runtime, "flow-pause-r-impl-changes").is_some());
    assert!(
        node_at(&runtime, "flow-pause-change-r-impl-changes-c-rust").is_some(),
        "an armed pause on a Change run marks its swimlane"
    );
    assert!(
        said_in(&runtime, "flow-change-c-rust").contains("pause armed by mk"),
        "{}",
        said_in(&runtime, "flow-change-c-rust")
    );
    assert!(
        node_at(&runtime, "flow-pause-wave-r-impl-changes-2").is_some(),
        "the queued Wave header marks the workflow Step's armed pause checkpoint"
    );
    assert!(
        node_at(&runtime, "flow-wave-r-impl-changes-2").unwrap()["name"]
            .as_str()
            .unwrap()
            .contains("pause armed by mk")
    );
    assert!(
        node_at(&runtime, "flow-pause-wave-r-impl-changes-1").is_none(),
        "a Wave that already started does not carry the queued boundary pause"
    );
}

#[test]
fn a_queued_wave_header_arms_and_disarms_its_checkpoint() {
    let harness = Harness::new();
    let mut flow = parallel_flow_with(false, false);
    flow["lanes"][0]["nodes"][1]["actions"] = json!(["pause"]);
    flow["lanes"][0]["nodes"][1]["pauseTarget"] = json!("changes");
    let mut runtime = flow_scene(
        &harness,
        RUN,
        flow.clone(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    let button = node_at(&runtime, "flow-wave-pause-r-impl-changes-2")
        .expect("the queued Wave header offers its pause control");
    assert_eq!(button["name"], "Pause before Wave 2", "{button:#}");
    press(&mut runtime, "flow-wave-pause-r-impl-changes-2");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[0]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": true,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
    harness.fake.answer("act", Ok(json!("Pause armed.")));
    settle(&harness, &mut runtime);
    let mut paused = flow;
    paused["lanes"][0]["nodes"][1]["pause"] = json!({"by": "mk", "at": "2026-12-18T09:05:00Z"});
    harness.fake.push("runDetail", Ok(detail(RUN, paused)));
    settle(&harness, &mut runtime);
    assert!(
        node_at(&runtime, "flow-pause-wave-r-impl-changes-2").is_some(),
        "the armed checkpoint badge appears on the Wave header"
    );
    let armed = node_at(&runtime, "flow-wave-pause-r-impl-changes-2")
        .expect("the queued Wave header offers its disarm control");
    assert!(
        armed["name"].as_str().unwrap().contains("Disarm"),
        "{armed:#}"
    );
    press(&mut runtime, "flow-wave-pause-r-impl-changes-2");
    settle(&harness, &mut runtime);
    let acts = harness.fake.asked_of("act");
    assert_eq!(
        acts[1]["action"],
        json!({"_tag": "Control", "runId": RUN, "control": "hold", "set": false,
            "before": "changes", "shown": {"epoch": "e1", "seq": 7.0}})
    );
}

#[test]
fn keyboard_keys_move_across_steps_and_changes_and_micro_steps_but_not_in_a_text_field() {
    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    focus(&mut runtime, &format!("flow-{RUN}-plan"));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "plan")))
    );
    key(&mut runtime, Key::Text("j".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes"))),
        "j moves to the next Step"
    );
    key(&mut runtime, Key::Text("j".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-sec".into(),
            micro: None,
        }),
        "j moves onto the first Change swimlane"
    );
    key(&mut runtime, Key::Down);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: None,
        })
    );
    assert!(
        focused(&runtime)
            .as_deref()
            .is_some_and(|key| key == "flow-change-c-rust"),
        "focus follows the selected Change swimlane: {:?}",
        focused(&runtime)
    );
    key(&mut runtime, Key::Up);
    key(&mut runtime, Key::Text("k".into()));
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot(RUN, "changes"))),
        "k walks back up across changes and Steps"
    );
    key(&mut runtime, Key::Text("j".into()));
    key(&mut runtime, Key::Text("j".into()));
    key(&mut runtime, Key::Right);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("build".into()),
        }),
        "Right enters the Change's micro-steps"
    );
    key(&mut runtime, Key::Right);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("review".into()),
        })
    );
    key(&mut runtime, Key::Left);
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Change {
            step: spot(RUN, "changes"),
            entry: "c-rust".into(),
            micro: Some("build".into()),
        })
    );

    let harness = Harness::new();
    let mut runtime = flow_scene(
        &harness,
        "r-lin",
        linear_flow(),
        linear_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    focus(&mut runtime, "flow-r-lin-build");
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("r-lin", "build")))
    );
    press(&mut runtime, "action-tell-the-implementer");
    runtime.frame(1.0);
    assert!(node_at(&runtime, "form-text").is_some());
    focus(&mut runtime, "form-text");
    for pressed in [
        Key::Text("j".into()),
        Key::Text("k".into()),
        Key::Up,
        Key::Down,
        Key::Left,
        Key::Right,
    ] {
        key(&mut runtime, pressed);
    }
    assert_eq!(
        runtime.state.flow_target(),
        Some(Target::Step(spot("r-lin", "build"))),
        "j/k/arrows while typing stay in the text field and do not move the Flow selection"
    );
}
