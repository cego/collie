//! Each state Flow draws as a shape of its own, named in words, legible in Ink and Paper, and
//! every Flow control in the design's three scenarios named in the accessibility tree.

use crate::support::flow_scenes::*;
use collie_desktop_board::calls::testing::Harness;
use collie_desktop_board::flow::glyph;
use collie_desktop_board::flow::model::Shown;
use collie_desktop_theme::{contrast, kit};
use rune::Color;
use rune_kit::StateColors;

const STATES: [Shown; 8] = [
    Shown::Done,
    Shown::Ready,
    Shown::Running,
    Shown::NeedsYou,
    Shown::Failed,
    Shown::Held,
    Shown::Queued,
    Shown::Skipped,
];

#[test]
fn every_state_keeps_a_shape_of_its_own_when_drawn_in_one_colour() {
    let grey = Color {
        r: 0.5,
        g: 0.5,
        b: 0.5,
        a: 1.0,
    };
    let one = StateColors {
        bg: grey,
        fg: grey,
        border: grey,
        icon: grey,
    };
    for (at, a) in STATES.iter().enumerate() {
        for b in &STATES[at + 1..] {
            assert_ne!(
                glyph::shape(*a, &one),
                glyph::shape(*b, &one),
                "{a:?} and {b:?} draw the same shape"
            );
        }
    }
}

#[test]
fn every_state_is_named_in_words_of_its_own() {
    for (at, a) in STATES.iter().enumerate() {
        assert!(!glyph::word(*a).trim().is_empty(), "{a:?} has no words");
        for b in &STATES[at + 1..] {
            assert_ne!(
                glyph::word(*a),
                glyph::word(*b),
                "{a:?} and {b:?} are said alike"
            );
        }
    }
}

#[test]
fn every_state_mark_and_word_read_on_the_page_and_its_badge_in_ink_and_paper() {
    for dark in [true, false] {
        let k = kit(dark);
        for state in STATES {
            let c = glyph::colors(state, k);
            for (what, ratio, min) in [
                ("mark on the page", contrast(c.icon, k.c.bg_base), 3.0),
                ("mark on its badge", contrast(c.icon, c.bg), 3.0),
                ("word on its badge", contrast(c.fg, c.bg), 4.5),
            ] {
                assert!(
                    ratio >= min,
                    "{state:?} {what} in {}: {ratio:.2} < {min}",
                    if dark { "Ink" } else { "Paper" }
                );
            }
        }
    }
}

#[test]
fn each_change_swimlane_is_pressed_by_its_name_and_state_in_words_of_its_own() {
    let harness = Harness::new();
    let runtime = flow_scene(
        &harness,
        RUN,
        parallel_flow(),
        parallel_runs(),
        changes_empty(),
        (1600.0, 1000.0),
    );
    for (entry, said) in [
        ("c-sec", "security, ready for release"),
        ("c-rust", "desktop-rust, needs you"),
        ("c-cons", "consolidation, running"),
        ("c-perf", "performance, done"),
        ("c-held", "correctness, held"),
        ("repo:integration", "integration, queued"),
    ] {
        let lane = node_at(&runtime, &format!("flow-change-{entry}"))
            .unwrap_or_else(|| panic!("no swimlane for {entry}"));
        let pressed = within(&lane)
            .into_iter()
            .find(|n| {
                n["role"] == "button"
                    && !n["key"]
                        .as_str()
                        .is_some_and(|key| key.starts_with("flow-micro-"))
            })
            .unwrap_or_else(|| panic!("{entry}'s swimlane cannot be pressed: {lane:#}"));
        assert_eq!(pressed["name"], format!("Change run {said}"));
    }
}

const CONTROLS: [&str; 11] = [
    "button",
    "tab",
    "radio",
    "check-box",
    "switch",
    "menu-item",
    "link",
    "text-input",
    "slider",
    "combo-box",
    "splitter",
];

#[test]
fn every_flow_control_in_the_three_design_scenarios_has_a_name() {
    for (scenario, run, answer, runs) in scenarios() {
        let harness = Harness::new();
        let mut runtime = flow_scene_of(
            &harness,
            run,
            answer,
            runs,
            changes_empty(),
            (1600.0, 1000.0),
        );
        if scenario == "superseded-decision" {
            press(&mut runtime, "flow-history-toggle");
        }
        let panel = node_at(&runtime, "tabpanel-flow").expect("the Flow tab's panel");
        let nodes = within(&panel);
        let nameless: Vec<String> = nodes
            .iter()
            .filter(|n| {
                n["role"]
                    .as_str()
                    .is_some_and(|role| CONTROLS.contains(&role))
            })
            .filter(|n| n["name"].as_str().is_none_or(|name| name.trim().is_empty()))
            .map(|n| format!("{} {}", n["role"], n["key"]))
            .collect();
        assert!(nameless.is_empty(), "{scenario}: nameless {nameless:?}");
        let keys: Vec<&str> = nodes.iter().filter_map(|n| n["key"].as_str()).collect();
        let expected: &[&str] = match scenario {
            "parallel-waves" => &[
                "flow-attention-jump",
                "flow-wave-",
                "flow-change-open-",
                "flow-micro-",
                "inspector-micro-",
            ],
            "superseded-decision" => &[
                "flow-attention-jump",
                "flow-history-toggle",
                "flow-history-r-old",
                "flow-run-menu-",
                "decision-option-",
                "action-answer",
            ],
            _ => &["part-checks", "part-log", "action-"],
        };
        for prefix in ["flow-filter-", "flow-density-"].iter().chain(expected) {
            assert!(
                keys.iter().any(|key| key.starts_with(prefix)),
                "{scenario} draws no {prefix}"
            );
        }
    }
}

#[test]
fn no_text_in_the_flow_tab_spills_from_its_box_in_the_three_design_scenarios() {
    for (scenario, run, answer, runs) in scenarios() {
        let harness = Harness::new();
        let runtime = flow_scene_of(
            &harness,
            run,
            answer,
            runs,
            changes_empty(),
            (1600.0, 1000.0),
        );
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
        let spilled: Vec<String> = elements
            .iter()
            .filter(|e| !e.exiting && !e.truncate && e.text_size.is_some() && in_flow(e.parent))
            .filter_map(|e| {
                let box_ = &elements[e.parent?];
                let left = box_.rect[0] + box_.inset[0];
                let right = box_.rect[0] + box_.rect[2] - box_.inset[2];
                (e.rect[0] < left - 0.5 || e.rect[0] + e.rect[2] > right + 0.5)
                    .then(|| format!("{:?} at {:?} in [{left}, {right}]", e.text, e.rect))
            })
            .collect();
        assert!(spilled.is_empty(), "{scenario}: {spilled:?}");
    }
}
