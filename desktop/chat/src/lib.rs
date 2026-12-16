//! The Flock chat and agent markdown, as Rune draws them.
mod agent_picker;
pub mod agui;
pub mod ansi;
pub mod attachments;
pub mod chat;
pub mod choices;
pub mod composer;
pub mod corpus;
pub mod dialog;
pub mod glide;
pub mod highlight;
pub mod host;
pub mod icons;
pub mod images;
pub mod log;
pub mod pane;
pub mod policy;
pub mod view;
pub mod window;
pub mod words;

pub use agent_picker::AgentPicker;
pub use chat::Chat;
pub use host::Host;
