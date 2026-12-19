use super::model::Shown;
use crate::status::{self, Status, arc, circle};
use collie_desktop_protocol::generated::GlyphState;
use rune::{Color, El, LineCap, LoopSpec, Path, Shape, canvas, el};
use rune_kit::{Kit, StateColors};

pub fn tone(state: &GlyphState, k: &Kit) -> Color {
    status::color(k, Status::of_step(state).tone())
}

/// The mark for `state`, `size` points square; hidden from the tree, as the Step's name says it.
pub fn glyph(state: &GlyphState, size: f32, k: &Kit) -> El {
    status::glyph(Status::of_step(state), size, k).a11y_hidden()
}

/// The mark for a Step, Change or micro-step as Flow shows it; hidden, as its name says the state.
/// Running's arc turns, and rests at twelve o'clock under reduced motion.
pub fn mark(shown: Shown, size: f32, k: &Kit) -> El {
    let c = colors(shown, k);
    let drawn = |shape: Shape| canvas(shape.view_box(24.0, 24.0)).size(size, size);
    if shown != Shown::Running {
        return drawn(shape(shown, &c)).a11y_hidden();
    }
    el().size(size, size)
        .a11y_hidden()
        .child(drawn(running_still(&c)).absolute(0.0, 0.0))
        .child(
            drawn(sweep(Shape::new(), c.icon))
                .absolute(0.0, 0.0)
                .looping(LoopSpec::rotation(1.35)),
        )
}

fn running_still(c: &StateColors) -> Shape {
    Shape::new()
        .stroke_path(&circle([12.0, 12.0], 9.0), 2.0, LineCap::Round, c.border)
        .fill_path(&circle([12.0, 12.0], 2.6), c.icon)
}

fn sweep(shape: Shape, hue: Color) -> Shape {
    shape.stroke(
        arc([12.0, 12.0], 9.0, -std::f32::consts::FRAC_PI_2, -0.4),
        2.2,
        hue,
    )
}

pub fn word(shown: Shown) -> &'static str {
    match shown {
        Shown::Done => "done",
        Shown::Ready => "ready for release",
        Shown::Running => "running",
        Shown::NeedsYou => "needs you",
        Shown::Failed => "failed",
        Shown::Held => "held",
        Shown::Queued => "queued",
        Shown::Skipped => "skipped",
        Shown::Stopped => "stopped",
    }
}

pub fn colors(shown: Shown, k: &Kit) -> StateColors {
    match shown {
        Shown::NeedsYou | Shown::Held => k.c.warning,
        Shown::Failed => k.c.danger,
        Shown::Running => k.c.info,
        Shown::Ready => collie_desktop_theme::tones(k.dark).ready,
        Shown::Done => k.c.success,
        Shown::Queued | Shown::Skipped | Shown::Stopped => StateColors {
            bg: k.c.layer_01,
            fg: k.c.text_muted,
            border: k.c.border_weak,
            icon: k.c.text_faint,
        },
    }
}

fn polygon(points: &[[f32; 2]]) -> Path {
    points[1..]
        .iter()
        .fold(Path::new().move_to(points[0]), |path, at| path.line_to(*at))
        .close()
}

/// The design's shape for `shown` in a 24-point box: its outline filled with `c.bg` and drawn in `c.icon`.
pub fn shape(shown: Shown, c: &StateColors) -> Shape {
    let (hue, round) = (c.icon, LineCap::Round);
    let badge = |outline: &Path| {
        Shape::new()
            .fill_path(outline, c.bg)
            .stroke_path(outline, 1.8, round, hue)
    };
    let disc = || badge(&circle([12.0, 12.0], 9.2));
    let bang = |shape: Shape| {
        shape
            .line([12.0, 8.2], [12.0, 12.8], 2.2, round, hue)
            .fill_path(&circle([12.0, 15.9], 1.2), hue)
    };
    match shown {
        Shown::Done => disc().stroke(vec![[8.3, 12.3], [10.7, 14.7], [15.7, 9.4]], 2.0, hue),
        Shown::Ready => disc()
            .line([8.5, 12.0], [15.5, 12.0], 2.0, round, hue)
            .stroke(vec![[12.5, 8.8], [15.7, 12.0], [12.5, 15.2]], 2.0, hue),
        Shown::Running => sweep(running_still(c), hue),
        Shown::NeedsYou => bang(badge(&polygon(&[
            [12.0, 2.8],
            [21.2, 12.0],
            [12.0, 21.2],
            [2.8, 12.0],
        ]))),
        Shown::Failed => badge(&polygon(&[
            [8.0, 2.8],
            [16.0, 2.8],
            [21.2, 8.0],
            [21.2, 16.0],
            [16.0, 21.2],
            [8.0, 21.2],
            [2.8, 16.0],
            [2.8, 8.0],
        ]))
        .line([9.2, 9.2], [14.8, 14.8], 2.0, round, hue)
        .line([14.8, 9.2], [9.2, 14.8], 2.0, round, hue),
        Shown::Held => disc().line([9.6, 8.5], [9.6, 15.5], 2.2, round, hue).line(
            [14.4, 8.5],
            [14.4, 15.5],
            2.2,
            round,
            hue,
        ),
        Shown::Queued => (0..8).fold(Shape::new(), |shape, i| {
            let from = i as f32 * std::f32::consts::FRAC_PI_4;
            shape.stroke(arc([12.0, 12.0], 8.5, from, from + 0.42), 1.6, hue)
        }),
        Shown::Skipped => Shape::new()
            .stroke_path(&circle([12.0, 12.0], 8.5), 1.6, round, hue)
            .line([6.0, 18.0], [18.0, 6.0], 1.8, round, hue),
        Shown::Stopped => Shape::new()
            .stroke_path(&circle([12.0, 12.0], 8.5), 1.6, round, hue)
            .fill(
                vec![[8.5, 8.5], [15.5, 8.5], [15.5, 15.5], [8.5, 15.5]],
                hue,
            ),
    }
}
