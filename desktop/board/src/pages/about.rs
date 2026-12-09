//! A Project's About page: its description, drawn as the Flock chat draws markdown, folded
//! when long and edited in place, with the Project chat's proposed changes to it above.

use super::common::{Told, Tone, muted, panel, request_id, toasts, toned};
use crate::App;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::record::when::{now, when_of};
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Capabilities, Confirm, ConfirmTag, Decline, DeclineTag,
    Description, ProjectAbout, ProjectAboutProposal, ProjectDescribe, ProjectDescribeTag,
};
use pulldown_cmark::{Event, Options, Parser, Tag};
use rune::{El, Key, KeyEvent, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, TextArea};
use serde_json::json;

pub const UPGRADE_SAID: &str = "Upgrade this Machine's Collie host to use About";
pub const READ_BY: &str = "The Project Manager and this Project's Runs read this.";
/// A description of more blocks than this folds, showing its first [SHOWN].
pub const FOLD_ABOVE: usize = 22;
pub const SHOWN: usize = 13;

pub fn described(capabilities: &Capabilities) -> bool {
    capabilities.project_description == Some(true)
}

/// Where each block of md starts: a top-level block, or an item of a top-level list.
fn block_starts(md: &str) -> Vec<usize> {
    let mut starts = Vec::new();
    let mut open: Vec<bool> = Vec::new();
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS | Options::ENABLE_STRIKETHROUGH;
    for (event, range) in Parser::new_ext(md, options).into_offset_iter() {
        match event {
            Event::Start(tag) => {
                let list = matches!(tag, Tag::List(_));
                if (open.is_empty() && !list) || (open == [true] && matches!(tag, Tag::Item)) {
                    starts.push(range.start);
                }
                open.push(list);
            }
            Event::End(_) => {
                open.pop();
            }
            Event::Rule if open.is_empty() => starts.push(range.start),
            _ => {}
        }
    }
    starts
}

/// What of md is drawn, and how many blocks a long one folds away, whether open or not.
pub fn fold(md: &str, all: bool) -> (&str, Option<usize>) {
    let starts = block_starts(md);
    if starts.len() <= FOLD_ABOVE {
        return (md, None);
    }
    let shown = if all {
        md
    } else {
        md[..starts[SHOWN]].trim_end()
    };
    (shown, Some(starts.len() - SHOWN))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    Kept(String),
    Removed(String),
    Added(String),
}

/// now against was, line by line, by their longest common subsequence.
pub fn line_diff(was: &str, now: &str) -> Vec<Line> {
    let (a, b): (Vec<&str>, Vec<&str>) = (was.lines().collect(), now.lines().collect());
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (x, y) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    // ponytail: quadratic in the changed middle only; a proposal changes a few lines.
    let mut common = vec![vec![0u32; y.len() + 1]; x.len() + 1];
    for i in (0..x.len()).rev() {
        for j in (0..y.len()).rev() {
            common[i][j] = if x[i] == y[j] {
                common[i + 1][j + 1] + 1
            } else {
                common[i + 1][j].max(common[i][j + 1])
            };
        }
    }
    let mut lines: Vec<Line> = a[..head].iter().map(|l| Line::Kept((*l).into())).collect();
    let (mut i, mut j) = (0, 0);
    while i < x.len() || j < y.len() {
        if i < x.len() && j < y.len() && x[i] == y[j] {
            lines.push(Line::Kept(x[i].into()));
            (i, j) = (i + 1, j + 1);
        } else if i < x.len() && (j == y.len() || common[i + 1][j] >= common[i][j + 1]) {
            lines.push(Line::Removed(x[i].into()));
            i += 1;
        } else {
            lines.push(Line::Added(y[j].into()));
            j += 1;
        }
    }
    lines.extend(a[a.len() - tail..].iter().map(|l| Line::Kept((*l).into())));
    lines
}

#[derive(Default)]
pub struct Editor {
    pub text: TextEdit,
    /// The revision the editor opened on, which a save replaces.
    pub base: i64,
    pub preview: bool,
    /// The proposal a save confirms in these words, as its id and hash.
    pub proposal: Option<(String, String)>,
    pub busy: bool,
    pub refused: Option<String>,
    /// Who changed the description while it was edited, once a save was refused.
    pub moved: Option<String>,
}

#[derive(Default)]
pub struct About {
    pub project: Option<Scope>,
    asks: u64,
    /// Whether its host keeps descriptions; none until it says.
    pub capable: Option<bool>,
    pub read: Option<ProjectAbout>,
    /// The board's described_at when the last read was asked for.
    asked_at: Option<String>,
    /// Each proposal's change, in the order read.
    pub diffs: Vec<Vec<Line>>,
    pub all: bool,
    pub editor: Option<Editor>,
    pub told: Told,
}

impl About {
    pub fn opened(app: &mut App) {
        let project = app.nav.scope.clone();
        app.pages.about = About {
            project: project.clone(),
            ..About::default()
        };
        let (Some(project), Some(core)) = (project, &app.core) else {
            return;
        };
        core.request(
            "capabilities",
            json!({ "installation": project.installation }),
            move |app: &mut App, read: Result<Capabilities, CallError>| {
                let state = &mut app.pages.about;
                if state.project.as_ref() != Some(&project) {
                    return;
                }
                match read {
                    Ok(capabilities) => {
                        state.capable = Some(described(&capabilities));
                        if described(&capabilities) {
                            app.read_about();
                        }
                    }
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    fn took(&mut self, about: ProjectAbout) {
        let current = about.description.as_ref();
        let revision = current.map_or(0, |d| d.revision);
        if let Some(editor) = self.editor.as_mut().filter(|e| e.refused.is_some())
            && editor.base != revision
        {
            editor.base = revision;
            editor.moved = current.map(|d| {
                format!(
                    "{} changed the description {} while you edited. Saving again writes over their change.",
                    d.by,
                    when_of(&d.at, now())
                )
            });
        }
        let was = current.map_or("", |d| d.text.as_str());
        self.diffs = about
            .proposals
            .iter()
            .map(|p| line_diff(was, &p.text))
            .collect();
        self.read = Some(about);
    }
}

impl App {
    fn described_at(&self) -> Option<String> {
        self.scoped_project()
            .and_then(|(_, project)| project.described_at.clone())
    }

    pub fn read_about(&mut self) {
        let asked_at = self.described_at();
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        let Some(core) = &self.core else { return };
        let state = &mut self.pages.about;
        state.asks += 1;
        state.asked_at = asked_at;
        let ask = state.asks;
        core.request(
            "projectAbout",
            json!({ "installation": project.installation, "project": project.id }),
            move |app: &mut App, read: Result<ProjectAbout, CallError>| {
                let state = &mut app.pages.about;
                if state.asks != ask {
                    return;
                }
                match read {
                    Ok(about) => state.took(about),
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    /// Reads an open About again once the board says its description changed.
    pub(crate) fn about_heard(&mut self) {
        let state = &self.pages.about;
        if self.nav.page == Page::About
            && state.capable == Some(true)
            && self.described_at() != state.asked_at
        {
            self.read_about();
        }
    }

    fn act_about(&mut self, action: ActPayloadAction, editing: bool) {
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        let Some(core) = &self.core else { return };
        let payload = ActPayload {
            installation: project.installation,
            action,
            request: Some(Some(request_id())),
            unsent: None,
        };
        core.request(
            "act",
            payload,
            move |app: &mut App, said: Result<String, CallError>| {
                let state = &mut app.pages.about;
                match (said, state.editor.as_mut()) {
                    (Err(why), Some(editor)) if editing => {
                        editor.busy = false;
                        editor.refused = Some(why.0);
                    }
                    (Err(why), _) => state.told.say(why.0, false),
                    (Ok(said), _) => {
                        if editing {
                            state.editor = None;
                        }
                        state.told.say(said, true);
                    }
                }
                app.read_about();
            },
        );
    }

    /// Opens the editor on the description, or on a proposal's text to confirm in new words.
    pub fn edit_description(&mut self, proposal: Option<&ProjectAboutProposal>) {
        let state = &mut self.pages.about;
        let Some(about) = &state.read else { return };
        let current = about.description.as_ref();
        let text = match proposal {
            Some(proposal) => proposal.text.clone(),
            None => current.map(|d| d.text.clone()).unwrap_or_default(),
        };
        state.editor = Some(Editor {
            text: TextEdit::new(text),
            base: current.map_or(0, |d| d.revision),
            proposal: proposal.map(|p| (p.id.clone(), p.hash.clone())),
            ..Editor::default()
        });
    }

    pub fn save_description(&mut self) {
        let state = &mut self.pages.about;
        let (Some(project), Some(editor)) = (&state.project, state.editor.as_mut()) else {
            return;
        };
        if editor.busy {
            return;
        }
        editor.busy = true;
        editor.refused = None;
        let text = editor.text.text.clone();
        let action = match editor.proposal.clone() {
            Some((proposal, hash)) => ActPayloadAction::Confirm(Confirm {
                tag: ConfirmTag::Confirm,
                proposal,
                hash,
                text: Some(text),
            }),
            None => ActPayloadAction::ProjectDescribe(ProjectDescribe {
                tag: ProjectDescribeTag::ProjectDescribe,
                project: project.id.clone(),
                text,
                base: editor.base,
                source: None,
            }),
        };
        self.act_about(action, true);
    }

    fn answer_description(&mut self, proposal: &ProjectAboutProposal, accept: bool) {
        let (id, hash) = (proposal.id.clone(), proposal.hash.clone());
        let action = if accept {
            ActPayloadAction::Confirm(Confirm {
                tag: ConfirmTag::Confirm,
                proposal: id,
                hash,
                text: None,
            })
        } else {
            ActPayloadAction::Decline(Decline {
                tag: DeclineTag::Decline,
                proposal: id,
                hash,
            })
        };
        self.act_about(action, false);
    }
}

fn editor_text(app: &mut App) -> &mut TextEdit {
    &mut app
        .pages
        .about
        .editor
        .get_or_insert_with(Editor::default)
        .text
}

fn small(label: impl Into<String>, variant: ButtonVariant) -> Button {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
}

fn line(k: &Kit, said: String) -> El {
    text(said)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .wrap()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
}

fn markdown(k: &Kit, key: String, md: &str) -> El {
    rune::memo(key, md, || collie_desktop_chat::log::rendered::<App>(k, md))
}

fn proposal(k: &Kit, proposal: &ProjectAboutProposal, diff: &[Line], archived: bool) -> El {
    let changed = diff.iter().filter_map(|said| {
        let (sign, words, color) = match said {
            Line::Kept(_) => return None,
            Line::Removed(words) => ("−", words, k.c.danger.fg),
            Line::Added(words) => ("+", words, k.c.success.fg),
        };
        Some(
            text(format!("{sign} {words}"))
                .font(k.ty.mono)
                .color(color)
                .wrap_anywhere()
                .w_full(),
        )
    });
    let pressed = proposal.clone();
    let answers = (!archived).then(|| {
        let (accept, edit, dismiss) = (pressed.clone(), pressed.clone(), pressed);
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                small("Accept", ButtonVariant::Contrast)
                    .on_press(move |app: &mut App| app.answer_description(&accept, true))
                    .build(k)
                    .key("about-accept"),
            )
            .child(
                small("Edit first…", ButtonVariant::Outline)
                    .on_press(move |app: &mut App| app.edit_description(Some(&edit)))
                    .build(k)
                    .key("about-edit-first"),
            )
            .child(
                small("Dismiss", ButtonVariant::Ghost)
                    .on_press(move |app: &mut App| app.answer_description(&dismiss, false))
                    .build(k)
                    .key("about-dismiss"),
            )
            .child(line(k, "It never changes the description itself.".into()))
    });
    panel(
        k,
        format!("about-proposal-{}", proposal.id),
        "Proposed change to the description",
    )
    .child(
        text(format!(
            "{} proposes a change to the description · {}",
            proposal.proposed_by,
            when_of(&proposal.proposed_at, now())
        ))
        .font(k.ty.ui_medium)
        .color(k.c.text_strong)
        .wrap()
        .w_full(),
    )
    .child(line(k, format!("Why: {}", proposal.rationale)))
    .child(col().key("about-diff").w_full().gap(2.0).children(changed))
    .children(answers)
}

fn author(description: &Description) -> String {
    let mut said = format!(
        "Last changed {} by {}",
        when_of(&description.at, now()),
        description.by
    );
    if let Some(source) = &description.source {
        said.push_str(&format!(", from {source}"));
    }
    said
}

fn editor_view(k: &Kit, editor: &Editor) -> El {
    let tab = |label: &str, key: &str, preview: bool| {
        Button::new(label)
            .variant(if editor.preview == preview {
                ButtonVariant::Contrast
            } else {
                ButtonVariant::Ghost
            })
            .control_size(ControlSize::Small)
            .expanded(editor.preview == preview)
            .on_press(move |app: &mut App| {
                if let Some(editor) = &mut app.pages.about.editor {
                    editor.preview = preview;
                }
            })
            .build(k)
            .key(key.to_string())
    };
    let body = if !editor.preview {
        TextArea::new(&editor.text)
            .width(None)
            .auto_grow(8, 30)
            .label("Description, in markdown")
            .placeholder("What this Project is: its goals, links, decisions and constraints.")
            .on_edit(editor_text)
            .on_submit(|app: &mut App, _: &mut Tx| editor_text(app).insert("\n"))
            .on_key(|app: &mut App, ev: &KeyEvent, _: &mut Tx| {
                let save = ev.key == Key::Enter && ev.mods.cmd;
                if save {
                    app.save_description();
                }
                save
            })
            .build(k)
            .key("about-text")
            .w_full()
    } else if editor.text.text.trim().is_empty() {
        muted(k, "Nothing to preview yet.")
    } else {
        markdown(k, "about-preview".into(), &editor.text.text)
    };
    col()
        .key("about-editor")
        .w_full()
        .gap(10.0)
        .child(
            row()
                .gap(4.0)
                .child(tab("Write", "about-write-tab", false))
                .child(tab("Preview", "about-preview-tab", true)),
        )
        .children(editor.proposal.as_ref().map(|_| {
            muted(
                k,
                "This is the description with the proposed change in it. Saving accepts it in your words.",
            )
        }))
        .child(body)
        .children(editor.refused.as_ref().map(|why| {
            toned(k, why.clone(), Tone::Bad)
                .key("about-refused")
                .role("alert")
                .label(why.clone())
        }))
        .children(
            editor
                .moved
                .as_ref()
                .map(|said| toned(k, said.clone(), Tone::Warn).key("about-moved")),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(line(k, "Markdown. Ctrl+Enter saves.".into()))
                .child(
                    small("Cancel", ButtonVariant::Ghost)
                        .on_press(|app: &mut App| app.pages.about.editor = None)
                        .build(k)
                        .key("about-cancel"),
                )
                .child(
                    small(
                        if editor.busy { "Saving…" } else { "Save" },
                        ButtonVariant::Contrast)
                    .disabled(editor.busy)
                    .on_press(|app: &mut App| app.save_description())
                    .build(k)
                    .key("about-save"),
                ),
        )
}

fn description(state: &About, k: &Kit, about: &ProjectAbout) -> El {
    let card = panel(k, "about-description", "Description");
    if let Some(editor) = &state.editor {
        return card.child(editor_view(k, editor));
    }
    let Some(description) = about.description.as_ref().filter(|d| !d.text.is_empty()) else {
        return card
            .child(muted(
                k,
                "No description yet. Say what this Project is: its goals, links, decisions and constraints.",
            ))
            .children((!about.archived).then(|| {
                small("Write a description", ButtonVariant::Contrast)
                    .on_press(|app: &mut App| app.edit_description(None))
                    .build(k)
                    .key("about-write")
            }));
    };
    let (shown, more) = fold(&description.text, state.all);
    card.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(line(k, author(description)))
            .children((!about.archived).then(|| {
                small("Edit", ButtonVariant::Outline)
                    .on_press(|app: &mut App| app.edit_description(None))
                    .build(k)
                    .key("about-edit")
            })),
    )
    .child(markdown(
        k,
        format!("about-description-{}-{}", description.revision, state.all),
        shown,
    ))
    .children(more.map(|more| {
        small(
            if state.all {
                "Show less".to_string()
            } else {
                format!("Show all — {more} more lines")
            },
            ButtonVariant::Ghost,
        )
        .expanded(state.all)
        .on_press(|app: &mut App| app.pages.about.all = !app.pages.about.all)
        .build(k)
        .key("about-fold")
    }))
    .child(line(k, READ_BY.into()))
}

pub fn view(app: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let state = &app.pages.about;
    toasts(
        app,
        &state.told,
        |app: &mut App| &mut app.pages.about.told,
        k,
        layer,
    );
    let name = app
        .scoped_project()
        .map(|(_, project)| project.name.clone())
        .unwrap_or_default();
    let mut children = vec![
        col()
            .gap(4.0)
            .child(
                text(format!("About {name}"))
                    .role("heading")
                    .font(k.ty.body_medium)
                    .color(k.c.text_strong),
            )
            .child(muted(
                k,
                "What this Project is, in your words. How agents should work here is its Guidance.",
            )),
    ];
    match (state.capable, &state.read) {
        (Some(false), _) => children.push(toned(k, UPGRADE_SAID, Tone::Warn).key("about-upgrade")),
        (_, None) => children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading the description…")),
        ),
        (_, Some(about)) => {
            if about.archived {
                children.push(muted(
                    k,
                    "This Project is archived, so its About is read-only.",
                ));
            }
            if state.editor.is_none() {
                children.extend(
                    about
                        .proposals
                        .iter()
                        .zip(&state.diffs)
                        .map(|(p, diff)| proposal(k, p, diff, about.archived)),
                );
            }
            children.push(description(state, k, about));
        }
    }
    col()
        .key("about-page")
        .label("About")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(super::common::page("about-scroll", "About", children))
}
