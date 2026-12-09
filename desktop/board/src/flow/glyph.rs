//! A Step's state drawn in the status language.

use crate::status::{self, Status};
use collie_desktop_protocol::generated::GlyphState;
use rune::{Color, El};
use rune_kit::Kit;

pub fn tone(state: &GlyphState, k: &Kit) -> Color {
    status::color(k, Status::of_step(state).tone())
}

/// The mark for `state`, `size` points square; hidden from the tree, as the Step's name says it.
pub fn glyph(state: &GlyphState, size: f32, k: &Kit) -> El {
    status::glyph(Status::of_step(state), size, k).a11y_hidden()
}
