//! A Project's About page: its description, drawn as the Flock chat draws markdown, folded
//! when long and edited in place, with the Project chat's proposed changes to it above.

use super::common::{Told, Tone, muted, panel, request_id, toasts_with, toned};
use super::project_artefacts::{Attach, attached_only};
use crate::App;
use crate::board::model::Scope;
use crate::calls::CallError;
use crate::pages::clock::{Zone, epoch_ms, when_of};
use crate::record::artefacts::Collection;
use crate::shell::Page;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Capabilities, Confirm, ConfirmTag, Decline, DeclineTag,
    Description, DescriptionSource, DescriptionSourceKind, DescriptionSources, ProjectAbout,
    ProjectAboutProposal, ProjectDescribe, ProjectDescribeTag,
};
use pulldown_cmark::{Event, Options, Parser, Tag};
use rune::{El, Key, KeyEvent, TextEdit, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, TextArea};
use serde_json::json;
use std::borrow::Cow;
use std::ops::Range;

pub const UPGRADE_SAID: &str = "Upgrade this Machine's Collie host to use About";
pub const READ_BY: &str = "The Project Manager and this Project's Runs read this.";
/// A description of more blocks than this folds, showing its first [SHOWN].
pub const FOLD_ABOVE: usize = 22;
pub const SHOWN: usize = 13;
/// The most lines a proposal's diff compares, its changed lines on each side multiplied.
const DIFF_CELLS: usize = 250_000;

pub fn described(capabilities: &Capabilities) -> bool {
    capabilities.project_description == Some(true)
}

/// Where each block of md starts, a top-level block or an item of a top-level list, and
/// where each link reference definition is.
fn block_starts(md: &str) -> (Vec<usize>, Vec<Range<usize>>) {
    let mut starts = Vec::new();
    let mut open: Vec<bool> = Vec::new();
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS | Options::ENABLE_STRIKETHROUGH;
    let parser = Parser::new_ext(md, options);
    let definitions = parser
        .reference_definitions()
        .iter()
        .map(|(_, definition)| definition.span.clone())
        .collect();
    for (event, range) in parser.into_offset_iter() {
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
    (starts, definitions)
}

/// What of md is drawn, and how many blocks a long one folds away, whether open or not.
pub fn fold(md: &str, all: bool) -> (Cow<'_, str>, Option<usize>) {
    let (starts, definitions) = block_starts(md);
    if starts.len() <= FOLD_ABOVE {
        return (md.into(), None);
    }
    let more = Some(starts.len() - SHOWN);
    if all {
        return (md.into(), more);
    }
    let cut = starts[SHOWN];
    let mut shown = md[..cut].trim_end().to_string();
    for span in definitions.into_iter().filter(|span| span.start >= cut) {
        shown.push_str("\n\n");
        shown.push_str(md[span].trim_end());
    }
    (shown.into(), more)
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
    let kept = |l: &[&str]| {
        l.iter()
            .map(|l| Line::Kept((*l).into()))
            .collect::<Vec<_>>()
    };
    let mut lines = kept(&a[..head]);
    // ponytail: past DIFF_CELLS the middle is said as replaced whole; Myers' diff if that shows.
    if x.len() * y.len() > DIFF_CELLS {
        lines.extend(x.iter().map(|l| Line::Removed((*l).into())));
        lines.extend(y.iter().map(|l| Line::Added((*l).into())));
        lines.extend(kept(&a[a.len() - tail..]));
        return lines;
    }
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
    lines.extend(kept(&a[a.len() - tail..]));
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
    /// Which opening of the editor this is, so a reply to an earlier one leaves it be.
    opening: u64,
    pub refused: Option<String>,
    /// Its proposal was answered elsewhere, so it cannot be saved.
    pub answered: bool,
    /// Who changed the description while it was edited, once a save was refused.
    pub moved: Option<String>,
    /// The prefill its text was taken from, which a save names.
    pub filled: Option<String>,
}

#[derive(Default)]
pub struct About {
    pub project: Option<Scope>,
    /// Which opening of the page this is, so a reply to an earlier one is dropped.
    opening: u64,
    editors: u64,
    asks: u64,
    /// Why the host could not say whether it keeps descriptions.
    pub failed: Option<String>,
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
    /// Whether the Project is archived, as its read or a change on the board said last.
    archived: bool,
    /// The board's archived flag last heard, so only a change to it overrides a read.
    board_archived: Option<bool>,
    /// The zone times are said in; this computer's unless set.
    pub zone: Option<Zone>,
    /// What could prefill the description, once its host said.
    pub sources: Option<Vec<DescriptionSource>>,
    sources_asked: bool,
    /// Whether its host keeps a Project's artefacts.
    pub listed: bool,
    pub artefacts: Collection,
    /// The artefact whose menu is open.
    pub menu: Option<String>,
    pub attach: Option<Attach>,
    pub link: TextEdit,
    /// The artefact to open once the list is read.
    pub wanted: Option<String>,
}

impl About {
    pub fn opened(app: &mut App) {
        let project = app.nav.scope.clone();
        let opening = app.pages.about.opening + 1;
        let board_archived = app.scoped_project().map(|(_, p)| p.archived);
        app.pages.about = About {
            project: project.clone(),
            opening,
            archived: board_archived == Some(true),
            board_archived,
            zone: app.pages.about.zone.clone(),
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
                if state.opening != opening {
                    return;
                }
                match read {
                    Ok(capabilities) => {
                        state.capable = Some(described(&capabilities));
                        state.listed = capabilities.project_artefacts == Some(true);
                        if described(&capabilities) {
                            app.read_about();
                        }
                        app.read_project_artefacts();
                    }
                    Err(why) => state.failed = Some(why.0),
                }
            },
        );
    }

    /// Takes a read; an editor whose save was refused as stale moves onto the revision read,
    /// and a stale proposal's edit becomes the human's own description.
    fn took(&mut self, about: ProjectAbout, now: f64) {
        let current = about.description.as_ref();
        let revision = current.map_or(0, |d| d.revision);
        let zone = self.zone();
        if let Some(editor) = self.editor.as_mut().filter(|e| e.refused.is_some()) {
            let pending = editor
                .proposal
                .as_ref()
                .map(|(id, _)| about.proposals.iter().find(|p| &p.id == id));
            if matches!(pending, Some(None)) {
                editor.answered = true;
                editor.moved = Some(
                    "This proposal was already answered, so it cannot be saved. Your text stays here to copy."
                        .into(),
                );
            } else if editor.base != revision
                || matches!(pending, Some(Some(p)) if p.base != revision)
            {
                let mut said = match current.filter(|_| editor.base != revision) {
                    Some(d) => format!(
                        "{} changed the description {} while you edited. Saving again writes over their change.",
                        d.by,
                        when(&d.at, now, &zone)
                    ),
                    None => "Saving again writes your text as the description.".to_string(),
                };
                if editor.proposal.take().is_some() {
                    said.push_str(" The proposal stays open.");
                }
                editor.base = revision;
                editor.moved = Some(said);
            }
        }
        let was = current.map_or("", |d| d.text.as_str());
        self.diffs = about
            .proposals
            .iter()
            .map(|p| line_diff(was, &p.text))
            .collect();
        self.archived = about.archived;
        self.read = Some(about);
    }

    pub(crate) fn opening(&self) -> u64 {
        self.opening
    }

    fn zone(&self) -> Zone {
        self.zone.clone().unwrap_or_else(Zone::here)
    }
}

fn when(iso: &str, now: f64, zone: &Zone) -> String {
    epoch_ms(iso).map_or_else(|| iso.into(), |ms| when_of(ms, now, zone))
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
        let (opening, ask) = (state.opening, state.asks);
        core.request(
            "projectAbout",
            json!({ "installation": project.installation, "project": project.id }),
            move |app: &mut App, read: Result<ProjectAbout, CallError>| {
                let now = app.board.now();
                let state = &mut app.pages.about;
                if (state.opening, state.asks) != (opening, ask) {
                    return;
                }
                match read {
                    Ok(about) => {
                        let empty = about.description.as_ref().is_none_or(|d| d.text.is_empty());
                        state.took(about, now);
                        if empty {
                            app.read_sources();
                        }
                    }
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    /// Reads once per opening what could prefill the description; reading saves nothing.
    fn read_sources(&mut self) {
        if self.about_archived() || self.pages.about.sources_asked {
            return;
        }
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        let Some(core) = &self.core else { return };
        self.pages.about.sources_asked = true;
        let opening = self.pages.about.opening;
        core.request(
            "projectDescriptionSources",
            json!({ "installation": project.installation, "project": project.id }),
            move |app: &mut App, read: Result<DescriptionSources, CallError>| {
                let state = &mut app.pages.about;
                if state.opening != opening {
                    return;
                }
                match read {
                    Ok(read) => state.sources = Some(read.sources),
                    Err(why) => state.told.say(why.0, false),
                }
            },
        );
    }

    /// Fills the editor with a source's text; nothing is sent until the human saves.
    pub fn fill_description(&mut self, source: &DescriptionSource) {
        let Some(text) = source.text.clone().filter(|_| !self.about_archived()) else {
            return;
        };
        if self.pages.about.editor.is_none() {
            self.edit_description(None);
        }
        if let Some(editor) = self.pages.about.editor.as_mut() {
            editor.text = TextEdit::new(text);
            editor.preview = false;
            editor.filled = Some(source.source.clone());
        }
    }

    /// Reads an open About again once the board says its description changed.
    pub(crate) fn about_heard(&mut self) {
        let board = self.scoped_project().map(|(_, p)| p.archived);
        let state = &mut self.pages.about;
        let moved = board.is_some() && board != state.board_archived;
        if moved {
            state.board_archived = board;
            state.archived = board == Some(true);
        }
        let state = &self.pages.about;
        // A read asked before an archive or restore is dropped for one asked after it.
        if self.nav.page == Page::About
            && state.capable == Some(true)
            && (moved || self.described_at() != state.asked_at)
        {
            self.read_about();
        }
    }

    /// Sends an answer or a save; a save names the opening of the editor it came from.
    fn act_about(&mut self, action: ActPayloadAction, editing: Option<u64>) {
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        let opening = self.pages.about.opening;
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
                if state.opening != opening {
                    return;
                }
                let editor = state
                    .editor
                    .as_mut()
                    .filter(|editor| editing.is_some_and(|sent| sent == editor.opening));
                match (said, editor) {
                    (Err(why), Some(editor)) => {
                        editor.busy = false;
                        editor.refused = Some(why.0);
                    }
                    (Err(why), None) => state.told.say(why.0, false),
                    (Ok(said), editor) => {
                        if editor.is_some() {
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
        state.editors += 1;
        state.editor = Some(Editor {
            text: TextEdit::new(text),
            base: current.map_or(0, |d| d.revision),
            proposal: proposal.map(|p| (p.id.clone(), p.hash.clone())),
            opening: state.editors,
            ..Editor::default()
        });
        self.read_sources();
    }

    /// Whether the open About's Project is archived, as its read or the board said last.
    pub fn about_archived(&self) -> bool {
        self.pages.about.archived
    }

    pub fn save_description(&mut self) {
        if self.about_archived() {
            return;
        }
        let state = &mut self.pages.about;
        let (Some(project), Some(editor)) = (&state.project, state.editor.as_mut()) else {
            return;
        };
        if editor.busy || editor.answered {
            return;
        }
        editor.busy = true;
        editor.refused = None;
        let text = editor.text.text.clone();
        let opening = editor.opening;
        let action = match editor.proposal.clone() {
            Some((proposal, hash)) => ActPayloadAction::Confirm(Confirm {
                tag: ConfirmTag::Confirm,
                proposal,
                hash,
                option: None,
                words: None,
                text: Some(text),
                skip: None,
            }),
            None => ActPayloadAction::ProjectDescribe(ProjectDescribe {
                tag: ProjectDescribeTag::ProjectDescribe,
                project: project.id.clone(),
                text,
                base: editor.base,
                source: editor.filled.clone(),
            }),
        };
        self.act_about(action, Some(opening));
    }

    fn answer_description(&mut self, proposal: &ProjectAboutProposal, accept: bool) {
        if self.about_archived() {
            return;
        }
        let (id, hash) = (proposal.id.clone(), proposal.hash.clone());
        let action = if accept {
            ActPayloadAction::Confirm(Confirm {
                tag: ConfirmTag::Confirm,
                proposal: id,
                hash,
                option: None,
                words: None,
                text: None,
                skip: None,
            })
        } else {
            ActPayloadAction::Decline(Decline {
                tag: DeclineTag::Decline,
                proposal: id,
                hash,
            })
        };
        self.act_about(action, None);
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

/// The description, its references to the Project's artefacts drawn as buttons that open them.
fn referring(k: &Kit, key: String, md: &str, state: &About) -> El {
    let Some(items) = state.artefacts.items.as_deref().filter(|_| state.listed) else {
        return markdown(k, key, md);
    };
    let shown = attached_only(md, items);
    rune::memo(key, shown.as_str(), || {
        collie_desktop_chat::log::rendered_owning::<App>(
            k,
            &shown,
            |url| url.starts_with("artefact:"),
            |app: &mut App, url| {
                if let Some(id) = url.strip_prefix("artefact:") {
                    app.open_project_artefact(id);
                }
            },
        )
    })
}

fn proposal(
    k: &Kit,
    proposal: &ProjectAboutProposal,
    diff: &[Line],
    archived: bool,
    when: &dyn Fn(&str) -> String,
) -> El {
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
            when(&proposal.proposed_at)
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

fn author(description: &Description, when: &dyn Fn(&str) -> String) -> String {
    format!(
        "Last changed {} by {}",
        when(&description.at),
        description.by
    )
}

/// A saved source's tag, and what the editor says once filled from it.
fn source_said(source: &str) -> (String, String) {
    let (tag, from) = match source.split_once(':') {
        Some(("readme", repo)) => ("from README.md".into(), format!("README.md in {repo}")),
        Some(("linear", name)) => ("from Linear".into(), format!("the Linear project {name}")),
        _ => (format!("from {source}"), source.to_string()),
    };
    (
        tag,
        format!("Filled from {from}. Nothing is saved until you save."),
    )
}

fn kind_key(source: &DescriptionSource) -> &'static str {
    match source.kind {
        DescriptionSourceKind::Linear => "linear",
        DescriptionSourceKind::Readme => "readme",
    }
}

fn offer_label(source: &DescriptionSource) -> String {
    match source.kind {
        DescriptionSourceKind::Linear => "Use the Linear project's description".into(),
        DescriptionSourceKind::Readme => format!("Use README.md from {}", source.name),
    }
}

fn offers(k: &Kit, sources: &[DescriptionSource], key: &str) -> Vec<El> {
    sources
        .iter()
        .filter(|source| source.text.is_some())
        .map(|source| {
            let taken = source.clone();
            small(offer_label(source), ButtonVariant::Outline)
                .on_press(move |app: &mut App| app.fill_description(&taken))
                .build(k)
                .key(format!("{key}-{}", kind_key(source)))
        })
        .collect()
}

fn unreadable(k: &Kit, sources: &[DescriptionSource]) -> Vec<El> {
    sources
        .iter()
        .filter_map(|source| {
            let reason = source.reason.as_ref().filter(|_| source.text.is_none())?;
            let what = match source.kind {
                DescriptionSourceKind::Linear => "The Linear project's description".to_string(),
                DescriptionSourceKind::Readme => format!("README.md from {}", source.name),
            };
            Some(
                line(k, format!("{what} cannot be read: {reason}"))
                    .key(format!("about-unreadable-{}", kind_key(source))),
            )
        })
        .collect()
}

fn editor_view(k: &Kit, editor: &Editor, sources: &[DescriptionSource]) -> El {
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
                let save = ev.key == Key::Enter && (ev.mods.ctrl || ev.mods.cmd);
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
        .children(
            editor
                .filled
                .as_ref()
                .map(|source| muted(k, source_said(source).1).key("about-filled")),
        )
        .children(editor.proposal.as_ref().filter(|_| !editor.answered).map(|_| {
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
                .children(if editor.proposal.is_none() {
                    offers(k, sources, "about-footer-use")
                } else {
                    Vec::new()
                })
                .child(
                    small("Cancel", ButtonVariant::Ghost)
                        .on_press(|app: &mut App| app.pages.about.editor = None)
                        .build(k)
                        .key("about-cancel"),
                )
                .children((!editor.answered).then(|| {
                    small(
                        if editor.busy { "Saving…" } else { "Save" },
                        ButtonVariant::Contrast,
                    )
                    .disabled(editor.busy)
                    .on_press(|app: &mut App| app.save_description())
                    .build(k)
                    .key("about-save")
                })),
        )
}

fn description(
    state: &About,
    k: &Kit,
    about: &ProjectAbout,
    archived: bool,
    when: &dyn Fn(&str) -> String,
) -> El {
    let card = panel(k, "about-description", "Description");
    let sources = state.sources.as_deref().unwrap_or_default();
    if let Some(editor) = state.editor.as_ref().filter(|_| !archived) {
        return card.child(editor_view(k, editor, sources));
    }
    let Some(description) = about.description.as_ref().filter(|d| !d.text.is_empty()) else {
        return card
            .child(muted(
                k,
                "No description yet. Say what this Project is: its goals, links, decisions and constraints.",
            ))
            .children((!archived).then(|| {
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .children(offers(k, sources, "about-use"))
                    .child(
                        small("Write a description", ButtonVariant::Contrast)
                            .on_press(|app: &mut App| app.edit_description(None))
                            .build(k)
                            .key("about-write"),
                    )
            }))
            .children(if archived { Vec::new() } else { unreadable(k, sources) });
    };
    let (shown, more) = fold(&description.text, state.all);
    card.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(line(k, author(description, when)))
            .children(description.source.as_ref().map(|source| {
                text(source_said(source).0)
                    .font(k.ty.text_small)
                    .color(k.c.text_strong)
                    .key("about-source")
            }))
            .children((!archived).then(|| {
                small("Edit", ButtonVariant::Outline)
                    .on_press(|app: &mut App| app.edit_description(None))
                    .build(k)
                    .key("about-edit")
            })),
    )
    .child(referring(
        k,
        format!("about-description-{}-{}", description.revision, state.all),
        &shown,
        state,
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
    toasts_with(
        app,
        &state.told,
        |app: &mut App| &mut app.pages.about.told,
        k,
        layer,
        Some(|app: &mut App, id: &str| app.restore_project_artefact(id)),
    );
    let name = app
        .scoped_project()
        .map(|(_, project)| project.name.clone())
        .unwrap_or_default();
    let mut children = vec![
        col()
            .gap(4.0)
            .min_w(0.0)
            .child(
                text(format!("About {name}"))
                    .role("heading")
                    .font(k.ty.body_medium)
                    .color(k.c.text_strong)
                    .truncate()
                    .min_w(0.0),
            )
            .child(muted(
                k,
                "What this Project is, in your words. How agents should work here is its Guidance.",
            )),
    ];
    let archived = app.about_archived();
    let (now, zone) = (app.board.now(), state.zone());
    let when = |iso: &str| self::when(iso, now, &zone);
    match (state.capable, &state.read) {
        (Some(false), _) => children.push(toned(k, UPGRADE_SAID, Tone::Warn).key("about-upgrade")),
        (None, None) if let Some(why) = &state.failed => {
            children.push(toned(k, why.clone(), Tone::Bad).key("about-failed"));
        }
        (_, None) => children.push(
            row()
                .gap(8.0)
                .center_y()
                .child(Spinner::new().size(12.0).build(k))
                .child(muted(k, "Reading the description…")),
        ),
        (_, Some(about)) => {
            if archived {
                children.push(muted(
                    k,
                    "This Project is archived, so its About is read-only.",
                ));
            }
            if state.editor.is_none() || archived {
                children.extend(
                    about
                        .proposals
                        .iter()
                        .zip(&state.diffs)
                        .map(|(p, diff)| proposal(k, p, diff, archived, &when)),
                );
            }
            children.push(description(state, k, about, archived, &when));
            if state.listed {
                children.push(super::project_artefacts::view(app, k, &when));
            }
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
