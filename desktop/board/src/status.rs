//! One status language: each state Desktop draws has a tone and a glyph shape of its own, so a
//! state reads in greyscale, colour is kept for what needs attention, and healthy states are
//! quiet grey. Ported from the redesign's `STATE` and `GLYPH` tables.

use collie_desktop_protocol::generated::{GlyphState, State, Task};
use rune::{Color, El, LineCap, Path, Shape, canvas};
use rune_kit::{Kit, StateColors};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Done,
    Running,
    Ask,
    Failed,
    Parked,
    Quiet,
    Abandoned,
    Todo,
    Ready,
    Held,
    Unstable,
    Live,
    Idle,
    Queued,
    Stopped,
    Skipped,
    Waiting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Ok,
    Work,
    Needs,
    Bad,
    Quiet,
    Todo,
    Ready,
    Iris,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Status::Done => "Done",
            Status::Running => "Working",
            Status::Ask => "Needs you",
            Status::Failed => "Failed",
            Status::Parked => "Parked",
            Status::Quiet => "Quiet",
            Status::Abandoned => "Abandoned",
            Status::Todo => "Not started",
            Status::Ready => "Ready to ship",
            Status::Held => "Held",
            Status::Unstable => "Unstable",
            Status::Live => "Live",
            Status::Idle => "Idle",
            Status::Queued => "Queued",
            Status::Stopped => "Stopped",
            Status::Skipped => "Not run",
            Status::Waiting => "Waiting",
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            Status::Done => Tone::Ok,
            Status::Running => Tone::Work,
            Status::Ask | Status::Parked | Status::Held | Status::Unstable => Tone::Needs,
            Status::Failed => Tone::Bad,
            Status::Quiet
            | Status::Abandoned
            | Status::Idle
            | Status::Queued
            | Status::Waiting
            | Status::Stopped => Tone::Quiet,
            Status::Todo | Status::Skipped => Tone::Todo,
            Status::Ready => Tone::Ready,
            Status::Live => Tone::Iris,
        }
    }

    /// A board Task's status: what holds it back before how its Run stands.
    pub fn of_task(task: &Task) -> Status {
        if task.queued == Some(true) {
            Status::Queued
        } else if matches!(task.park, Some(Some(_))) {
            Status::Parked
        } else if task.held.is_some() {
            Status::Held
        } else if let Some(approval) = crate::board::cards::active_approval(task) {
            if approval.mine == Some(true) {
                Status::Ask
            } else {
                Status::Waiting
            }
        } else if matches!(task.shipping, Some(Some(_))) {
            Status::Ready
        } else {
            match task.state {
                State::Blocked => Status::Ask,
                State::Active => Status::Running,
                State::Failed => Status::Failed,
                State::Done => Status::Done,
                State::Stopped => Status::Stopped,
                State::Quiet => Status::Quiet,
                State::Abandoned => Status::Abandoned,
            }
        }
    }

    pub fn of_step(state: &GlyphState) -> Status {
        match state {
            GlyphState::Done => Status::Done,
            GlyphState::Running => Status::Running,
            GlyphState::NeedsYou => Status::Ask,
            GlyphState::Failed => Status::Failed,
            GlyphState::Waiting => Status::Waiting,
            GlyphState::Stopped => Status::Stopped,
            GlyphState::NotRun => Status::Skipped,
            GlyphState::Expected => Status::Todo,
        }
    }
}

/// A tone's ink: its own hue where it asks for attention, grey where all is well.
pub fn color(k: &Kit, tone: Tone) -> Color {
    match tone {
        Tone::Ok | Tone::Work => k.c.icon_muted,
        Tone::Quiet | Tone::Todo => k.c.icon_faint,
        Tone::Needs => k.c.warning.icon,
        Tone::Bad => k.c.danger.icon,
        Tone::Ready => k.c.success.icon,
        Tone::Iris => k.c.icon_accent,
    }
}

pub fn soft(k: &Kit, tone: Tone) -> Option<&StateColors> {
    match tone {
        Tone::Needs => Some(&k.c.warning),
        Tone::Bad => Some(&k.c.danger),
        Tone::Ready => Some(&k.c.success),
        Tone::Iris => Some(&k.c.info),
        Tone::Ok | Tone::Work | Tone::Quiet | Tone::Todo => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Ok,
    Warn,
    High,
    Out,
}

impl Level {
    /// From the percent used and, where known, the percent of the window already passed.
    pub fn of(used: f64, pace: Option<f64>, exhausted: bool) -> Level {
        if exhausted {
            Level::Out
        } else if used >= 85.0 {
            Level::High
        } else if used >= 70.0 || pace.is_some_and(|pace| used > pace + 15.0) {
            Level::Warn
        } else {
            Level::Ok
        }
    }

    pub fn tone(self) -> Tone {
        match self {
            Level::Ok => Tone::Iris,
            Level::Warn => Tone::Needs,
            Level::High | Level::Out => Tone::Bad,
        }
    }
}

pub(crate) fn circle(c: [f32; 2], r: f32) -> Path {
    let k = r * 0.552_284_8;
    let [x, y] = c;
    Path::new()
        .move_to([x + r, y])
        .cubic_to([x + r, y + k], [x + k, y + r], [x, y + r])
        .cubic_to([x - k, y + r], [x - r, y + k], [x - r, y])
        .cubic_to([x - r, y - k], [x - k, y - r], [x, y - r])
        .cubic_to([x + k, y - r], [x + r, y - k], [x + r, y])
        .close()
}

/// The arc of radius `r` around `c` from `from` to `to` radians, clockwise from three o'clock.
pub(crate) fn arc(c: [f32; 2], r: f32, from: f32, to: f32) -> Vec<[f32; 2]> {
    let steps = 12;
    (0..=steps)
        .map(|i| {
            let a = from + (to - from) * i as f32 / steps as f32;
            [c[0] + r * a.cos(), c[1] + r * a.sin()]
        })
        .collect()
}

fn rounded_square(at: f32, side: f32, r: f32) -> Path {
    let (a, b) = (at, at + side);
    Path::new()
        .move_to([a + r, a])
        .line_to([b - r, a])
        .quad_to([b, a], [b, a + r])
        .line_to([b, b - r])
        .quad_to([b, b], [b - r, b])
        .line_to([a + r, b])
        .quad_to([a, b], [a, b - r])
        .line_to([a, a + r])
        .quad_to([a, a], [a + r, a])
        .close()
}

fn shape(status: Status, hue: Color, ink: Color) -> Shape {
    let c = [12.0, 12.0];
    let round = LineCap::Round;
    let ring = |width: f32| Shape::new().stroke_path(&circle(c, 8.5), width, round, hue);
    let disc = || Shape::new().fill_path(&circle(c, 9.5), hue);
    match status {
        Status::Done => disc().stroke(vec![[7.5, 12.4], [10.5, 15.4], [16.5, 9.0]], 2.4, ink),
        Status::Running => Shape::new()
            .stroke_path(&circle(c, 8.5), 2.6, round, hue.alpha(0.28))
            .stroke(arc(c, 8.5, -std::f32::consts::FRAC_PI_2, 0.0), 2.6, hue)
            .fill_path(&circle(c, 2.6), hue),
        Status::Ask => Shape::new()
            .fill(
                vec![[12.0, 1.8], [22.2, 12.0], [12.0, 22.2], [1.8, 12.0]],
                hue,
            )
            .line([12.0, 7.2], [12.0, 13.2], 2.4, round, ink)
            .fill_path(&circle([12.0, 16.6], 1.4), ink),
        Status::Failed => disc().line([8.3, 8.3], [15.7, 15.7], 2.4, round, ink).line(
            [15.7, 8.3],
            [8.3, 15.7],
            2.4,
            round,
            ink,
        ),
        Status::Parked => Shape::new()
            .fill_path(&rounded_square(2.8, 18.4, 4.5), hue)
            .line([9.3, 8.0], [9.3, 16.0], 2.6, round, ink)
            .line([14.7, 8.0], [14.7, 16.0], 2.6, round, ink),
        Status::Quiet => (0..8)
            .fold(Shape::new(), |shape, i| {
                let from = i as f32 * std::f32::consts::FRAC_PI_4;
                shape.stroke(
                    arc(c, 8.5, from, from + std::f32::consts::FRAC_PI_4 * 0.5),
                    2.2,
                    hue,
                )
            })
            .line([8.5, 12.0], [15.5, 12.0], 2.4, round, hue),
        Status::Abandoned => Shape::new()
            .stroke(
                vec![[12.0, 4.0], [4.0, 4.0], [4.0, 20.0], [12.0, 20.0]],
                2.2,
                hue,
            )
            .line([9.0, 12.0], [21.0, 12.0], 2.2, round, hue)
            .stroke(vec![[16.5, 7.5], [21.0, 12.0], [16.5, 16.5]], 2.2, hue),
        Status::Todo => ring(2.0),
        Status::Ready => disc()
            .line([12.0, 16.5], [12.0, 7.5], 2.4, round, ink)
            .stroke(vec![[8.0, 11.0], [12.0, 7.0], [16.0, 11.0]], 2.4, ink),
        Status::Held => ring(2.2)
            .line([9.6, 8.5], [9.6, 15.5], 2.4, round, hue)
            .line([14.4, 8.5], [14.4, 15.5], 2.4, round, hue),
        Status::Unstable => Shape::new()
            .fill(vec![[12.0, 2.5], [22.3, 20.7], [1.7, 20.7]], hue)
            .line([12.0, 9.5], [12.0, 14.5], 2.4, round, ink)
            .fill_path(&circle([12.0, 17.6], 1.3), ink),
        Status::Live => Shape::new()
            .stroke_path(&circle(c, 9.0), 2.0, round, hue.alpha(0.35))
            .fill_path(&circle(c, 4.6), hue),
        Status::Idle => ring(2.2).fill_path(&circle(c, 2.4), hue),
        Status::Queued => ring(2.2).stroke(vec![[12.0, 7.5], [12.0, 12.0], [15.0, 14.0]], 2.2, hue),
        Status::Waiting => Shape::new().stroke(
            vec![
                [5.0, 4.0],
                [19.0, 4.0],
                [12.0, 12.0],
                [19.0, 20.0],
                [5.0, 20.0],
                [12.0, 12.0],
                [5.0, 4.0],
            ],
            2.2,
            hue,
        ),
        Status::Stopped => ring(2.2).fill_path(&rounded_square(8.0, 8.0, 1.5), hue),
        Status::Skipped => ring(2.0).line([6.0, 18.0], [18.0, 6.0], 2.2, round, hue),
    }
}

pub fn glyph(status: Status, size: f32, k: &Kit) -> El {
    canvas(shape(status, color(k, status.tone()), k.c.bg_base).view_box(24.0, 24.0))
        .size(size, size)
        .role("image")
        .label(status.label())
}
