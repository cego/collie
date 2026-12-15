//! The pages the sidebar opens beside the Board, each with its own state.

pub mod about;
pub mod archived;
pub mod artefacts;
pub mod backlog;
pub mod cleanup;
pub mod clock;
pub mod common;
pub mod flock;
pub mod guidance;
pub mod in_sync;
pub mod machines;
pub mod manager;
pub mod onboard;
pub mod project;
pub mod project_artefacts;
pub mod schedules;
pub mod settings;
pub mod shared_branches;
pub mod suggested;
pub mod usage;
pub mod workflows;

#[derive(Default)]
pub struct Pages {
    pub settings: settings::Settings,
    pub machines: machines::Machines,
    pub workflows: workflows::Workflows,
    pub schedules: schedules::Schedules,
    pub usage: usage::Usage,
    pub artefacts: artefacts::Artefacts,
    pub guidance: guidance::Guidance,
    pub about: about::About,
    pub archived: archived::Archived,
    pub backlog: backlog::Backlog,
    pub manager: manager::Manager,
    pub shared: shared_branches::SharedBranches,
}
