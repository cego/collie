//! A Project's artefacts on its About: listed, attached, opened in the record's preview,
//! removed with an Undo, and named from its description.

use super::common::{muted, panel, request_id};
use crate::App;
use crate::calls::CallError;
use crate::record::artefacts::{Shelf, chosen, preview};
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, Artefact, ArtefactCollection, ArtefactImportPayload,
    ArtefactRegisterPayload, ArtefactRegistered, ArtefactsPayload, ProjectArtefactRemove,
    ProjectArtefactRemoveTag, ProjectArtefactRestore, ProjectArtefactRestoreTag,
};
use pulldown_cmark::{Event, Parser, Tag, TagEnd};
use rune::{El, TextEdit, Tx, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextInput};
use std::path::PathBuf;

pub const EMPTY: &str =
    "Nothing is attached. Attach the links and files that everyone working here should have.";
pub const FOOT: &str = "Runs started in this Project get these as inputs. The Project Manager may attach one and says so here. Only you remove one.";
pub const GONE: &str = "(no longer attached)";

#[derive(Default)]
pub struct Attach {
    pub at: TextEdit,
    pub title: TextEdit,
}

/// What `artefact:<id>` links to.
pub fn reference(item: &Artefact) -> String {
    format!(
        "[{}](artefact:{})",
        item.title.replace(['[', ']'], ""),
        item.id
    )
}

/// md with each reference to an artefact not in `items` drawn as its text, said to be gone.
pub fn attached_only(md: &str, items: &[Artefact]) -> String {
    let mut shown = String::with_capacity(md.len());
    let mut from = 0;
    let mut gone: Option<(std::ops::Range<usize>, String)> = None;
    for (event, range) in Parser::new(md).into_offset_iter() {
        match (event, &mut gone) {
            (Event::Start(Tag::Link { dest_url, .. }), None) => {
                let gone_id = dest_url
                    .strip_prefix("artefact:")
                    .filter(|id| !items.iter().any(|item| item.id == *id));
                if gone_id.is_some() && range.start >= from {
                    gone = Some((range, String::new()));
                }
            }
            (Event::End(TagEnd::Link), Some((link, words))) => {
                shown.push_str(&md[from..link.start]);
                shown.push_str(&format!("{words} {GONE}"));
                from = link.end;
                gone = None;
            }
            (Event::SoftBreak | Event::HardBreak, Some((_, words))) => words.push(' '),
            (Event::Text(said) | Event::Code(said), Some((_, words))) => {
                for c in said.chars() {
                    if c.is_ascii_punctuation() {
                        words.push('\\');
                    }
                    words.push(c);
                }
            }
            _ => {}
        }
    }
    shown.push_str(&md[from..]);
    shown
}

fn attacher(item: &Artefact) -> Option<&str> {
    item.registered_by.as_ref()?["from"]["agent"].as_str()
}

fn unseen(item: &Artefact) -> bool {
    item.seen
        .as_ref()
        .is_none_or(|seen| seen.revision != item.revision)
}

enum Attaching {
    /// A file on this computer, placed on the Project's Machine.
    Here(String),
    /// A link, or a path on the Project's Machine, with the title given.
    Given(String, Option<String>),
}

impl App {
    pub fn read_project_artefacts(&mut self) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let about = &mut self.pages.about;
        let Some(project) = about.project.clone().filter(|_| about.listed) else {
            return;
        };
        about.artefacts.loading = true;
        let opening = about.opening();
        core.request(
            "artefacts",
            ArtefactsPayload {
                installation: project.installation,
                run_id: None,
                project: Some(Some(project.id)),
                refresh: None,
            },
            move |app: &mut App, read: Result<ArtefactCollection, CallError>| {
                let about = &mut app.pages.about;
                if about.opening() != opening {
                    return;
                }
                about.artefacts.loading = false;
                match read {
                    Ok(read) => {
                        about.artefacts.failed = None;
                        let kept = about
                            .artefacts
                            .selected
                            .as_ref()
                            .is_none_or(|(id, _)| read.items.iter().any(|item| &item.id == id));
                        about.artefacts.items = Some(read.items);
                        if !kept {
                            app.hide_on(Shelf::About);
                            app.pages.about.artefacts.selected = None;
                        }
                    }
                    Err(why) => about.artefacts.failed = Some(why.0),
                }
                if let Some(id) = app.pages.about.wanted.take() {
                    app.open_project_artefact(&id);
                }
            },
        );
    }

    /// Shows a file's retained copy in the preview; a link is handed to the browser.
    pub fn open_project_artefact(&mut self, id: &str) {
        self.pages.about.menu = None;
        let Some(item) = self
            .pages
            .about
            .artefacts
            .items
            .as_ref()
            .and_then(|items| items.iter().find(|item| item.id == id))
        else {
            return;
        };
        match item.url.clone().filter(|_| item.digest.is_empty()) {
            Some(url) => self.open_link_in_record(url),
            None => self.select_on(Shelf::About, id),
        }
    }

    pub fn attach_dropped(&mut self, files: &[PathBuf]) {
        for file in files {
            self.attach_artefact(Attaching::Here(file.display().to_string()));
        }
    }

    pub fn attach_link(&mut self) {
        let link = self.pages.about.link.text.trim().to_string();
        if !link.is_empty() {
            self.pages.about.link = TextEdit::default();
            self.attach_artefact(Attaching::Given(link, None));
        }
    }

    pub fn attach_given(&mut self) {
        let Some(given) = self.pages.about.attach.take() else {
            return;
        };
        let (at, title) = (given.at.text.trim(), given.title.text.trim());
        if at.is_empty() {
            self.pages.about.attach = Some(given);
            return;
        }
        let title = (!title.is_empty()).then(|| title.to_string());
        self.attach_artefact(Attaching::Given(at.to_string(), title));
    }

    fn attach_artefact(&mut self, attaching: Attaching) {
        if self.about_archived() {
            return;
        }
        let (Some(core), Some(project)) = (self.core.clone(), self.pages.about.project.clone())
        else {
            return;
        };
        let opening = self.pages.about.opening();
        let done = move |app: &mut App, answer: Result<ArtefactRegistered, CallError>| {
            if app.pages.about.opening() != opening {
                return;
            }
            match answer {
                Ok(_) => app.read_project_artefacts(),
                Err(why) => app.pages.about.told.say(why.0, false),
            }
        };
        let (installation, owner, request) =
            (project.installation, Some(Some(project.id)), request_id());
        match attaching {
            Attaching::Here(path) => core.request(
                "artefactImport",
                ArtefactImportPayload {
                    installation,
                    run_id: None,
                    project: owner,
                    path,
                    request,
                },
                done,
            ),
            Attaching::Given(at, title) => {
                let link = at.starts_with("http://") || at.starts_with("https://");
                let (path, url) = if link {
                    (None, Some(Some(at)))
                } else {
                    (Some(Some(at)), None)
                };
                core.request(
                    "artefactRegister",
                    ArtefactRegisterPayload {
                        installation,
                        run_id: None,
                        project: owner,
                        request,
                        path,
                        url,
                        id: None,
                        title: title.map(Some),
                        kind: None,
                        role: None,
                        description: None,
                        snapshot: None,
                        provider: None,
                        metadata: None,
                        created: None,
                        updated: None,
                    },
                    done,
                )
            }
        }
    }

    pub fn remove_project_artefact(&mut self, id: &str) {
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        self.pages.about.menu = None;
        let action = ActPayloadAction::ProjectArtefactRemove(ProjectArtefactRemove {
            tag: ProjectArtefactRemoveTag::ProjectArtefactRemove,
            project: project.id,
            id: id.into(),
        });
        self.act_on_artefact(action, Some(id.into()));
    }

    pub fn restore_project_artefact(&mut self, id: &str) {
        let Some(project) = self.pages.about.project.clone() else {
            return;
        };
        let action = ActPayloadAction::ProjectArtefactRestore(ProjectArtefactRestore {
            tag: ProjectArtefactRestoreTag::ProjectArtefactRestore,
            project: project.id,
            id: id.into(),
        });
        self.act_on_artefact(action, None);
    }

    /// Sends a removal or a restore; a removal's toast offers its Undo.
    fn act_on_artefact(&mut self, action: ActPayloadAction, undo: Option<String>) {
        if self.about_archived() {
            return;
        }
        let (Some(core), Some(project)) = (self.core.clone(), self.pages.about.project.clone())
        else {
            return;
        };
        let opening = self.pages.about.opening();
        core.request(
            "act",
            ActPayload {
                installation: project.installation,
                action,
                request: Some(Some(request_id())),
                unsent: None,
            },
            move |app: &mut App, said: Result<String, CallError>| {
                if app.pages.about.opening() != opening {
                    return;
                }
                let told = &mut app.pages.about.told;
                match (said, undo) {
                    (Ok(said), Some(id)) => told.say_undoable(said, id),
                    (Ok(said), None) => told.say(said, true),
                    (Err(why), _) => told.say(why.0, false),
                }
                app.read_project_artefacts();
            },
        );
    }
}

fn link_of(app: &mut App) -> &mut TextEdit {
    &mut app.pages.about.link
}

fn at_of(app: &mut App) -> &mut TextEdit {
    &mut app
        .pages
        .about
        .attach
        .get_or_insert_with(Attach::default)
        .at
}

fn title_of(app: &mut App) -> &mut TextEdit {
    &mut app
        .pages
        .about
        .attach
        .get_or_insert_with(Attach::default)
        .title
}

fn small(label: impl Into<String>, variant: ButtonVariant) -> Button {
    Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
}

fn input(
    k: &Kit,
    edit: &TextEdit,
    label: &str,
    lens: fn(&mut App) -> &mut TextEdit,
    key: &str,
) -> El {
    TextInput::new(edit)
        .width(None)
        .placeholder(label)
        .label(label)
        .on_edit(lens)
        .build(k)
        .key(key.to_string())
        .grow(1.0)
        .min_w(0.0)
}

fn listed(
    k: &Kit,
    item: &Artefact,
    menu: bool,
    archived: bool,
    when: &dyn Fn(&str) -> String,
) -> El {
    let id = item.id.clone();
    let opened = id.clone();
    let mut said = vec![format!("{} · {}", item.kind, when(&item.observed_at))];
    if let Some(agent) = attacher(item) {
        said.push(format!("attached by {agent}"));
    }
    let line = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .children(unseen(item).then(|| {
            el().size(8.0, 8.0)
                .radius(4.0)
                .fill(k.c.icon_accent)
                .role("img")
                .label("Unseen")
                .key(format!("about-attached-unseen-{id}"))
        }))
        .child(
            small(item.title.clone(), ButtonVariant::Ghost)
                .on_press(move |app: &mut App| app.open_project_artefact(&opened))
                .build(k)
                .key(format!("about-attached-open-{id}")),
        )
        .child(
            text(said.join(" · "))
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child({
            let toggled = id.clone();
            small("⋯", ButtonVariant::Ghost)
                .on_press(move |app: &mut App| {
                    let menu = &mut app.pages.about.menu;
                    *menu = (menu.as_deref() != Some(&toggled)).then(|| toggled.clone());
                })
                .build(k)
                .label(format!("More for {}", item.title))
                .key(format!("about-attached-menu-{id}"))
        });
    let menu = menu.then(|| {
        let (open, copied, removed) = (id.clone(), reference(item), id.clone());
        col()
            .key("about-attached-actions")
            .gap(4.0)
            .child(
                row()
                    .gap(8.0)
                    .child(
                        small("Open", ButtonVariant::Outline)
                            .on_press(move |app: &mut App| app.open_project_artefact(&open))
                            .build(k)
                            .key("about-attached-open"),
                    )
                    .child(
                        small(
                            "Copy a reference for the description",
                            ButtonVariant::Outline,
                        )
                        .on_press_tx(move |app: &mut App, tx: &mut Tx| {
                            app.pages.about.menu = None;
                            tx.copy(copied.clone());
                        })
                        .build(k)
                        .key("about-attached-copy"),
                    )
                    .children((!archived).then(|| {
                        small("Remove from the Project", ButtonVariant::Outline)
                            .on_press(move |app: &mut App| app.remove_project_artefact(&removed))
                            .build(k)
                            .key("about-attached-remove")
                    })),
            )
            .children(
                (!archived).then(|| muted(k, "Removing deletes neither the file nor the page.")),
            )
    });
    col()
        .key(format!("about-attached-{id}"))
        .w_full()
        .gap(4.0)
        .child(line)
        .children(menu)
}

pub fn view(app: &App, k: &Kit, when: &dyn Fn(&str) -> String) -> El {
    let state = &app.pages.about;
    let archived = app.about_archived();
    let collection = &state.artefacts;
    let mut card = panel(k, "about-artefacts", "Artefacts");
    if !archived {
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    TextInput::new(&state.link)
                        .width(None)
                        .placeholder("Paste a link to attach")
                        .label("Paste a link to attach")
                        .on_edit(link_of)
                        .on_submit(|app: &mut App, _: &mut Tx| app.attach_link())
                        .build(k)
                        .key("about-attach-link")
                        .grow(1.0)
                        .min_w(0.0),
                )
                .child(
                    small("Attach…", ButtonVariant::Outline)
                        .on_press(|app: &mut App| {
                            let attach = &mut app.pages.about.attach;
                            *attach = attach.is_none().then(Attach::default);
                        })
                        .build(k)
                        .key("about-attach"),
                ),
        );
        if let Some(attach) = &state.attach {
            card = card.child(
                row()
                    .key("about-attach-form")
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(input(
                        k,
                        &attach.at,
                        "A link, or a path on the Project's Machine",
                        at_of,
                        "about-attach-at",
                    ))
                    .child(input(
                        k,
                        &attach.title,
                        "Title",
                        title_of,
                        "about-attach-title",
                    ))
                    .child(
                        small("Attach", ButtonVariant::Contrast)
                            .disabled(attach.at.text.trim().is_empty())
                            .on_press(App::attach_given)
                            .build(k)
                            .key("about-attach-save"),
                    ),
            );
        }
    }
    if let Some(why) = &collection.failed {
        card = card.child(muted(k, why.clone()).role("alert"));
    }
    match &collection.items {
        Some(items) if items.is_empty() => card = card.child(muted(k, EMPTY)),
        Some(items) => {
            card = card.children(items.iter().map(|item| {
                listed(
                    k,
                    item,
                    state.menu.as_deref() == Some(&item.id),
                    archived,
                    when,
                )
            }))
        }
        None => card = card.child(muted(k, "Reading the artefacts…").role("status")),
    }
    if let Some(item) = chosen(collection) {
        card = card.child(
            col()
                .w_full()
                .gap(8.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(
                            text(item.title.clone())
                                .font(k.ty.ui_medium)
                                .color(k.c.text_strong)
                                .grow(1.0)
                                .min_w(0.0),
                        )
                        .child(
                            small("Open", ButtonVariant::Outline)
                                .disabled(collection.bytes.is_none())
                                .on_press(|app: &mut App| app.open_on(Shelf::About))
                                .build(k)
                                .key("about-artefact-open"),
                        )
                        .child(
                            small("Save", ButtonVariant::Outline)
                                .disabled(collection.bytes.is_none())
                                .build(k)
                                .key("about-artefact-save")
                                .on_press_tx(|app: &mut App, tx: &mut Tx| {
                                    app.save_on(Shelf::About, tx)
                                }),
                        )
                        .child(
                            small("Close", ButtonVariant::Ghost)
                                .on_press(|app: &mut App| {
                                    app.hide_on(Shelf::About);
                                    app.pages.about.artefacts.selected = None;
                                })
                                .build(k)
                                .key("about-artefact-close"),
                        ),
                )
                .child(preview(Shelf::About, collection, item, 920.0, k)),
        );
    }
    card.child(muted(k, FOOT))
        .on_drop_files(|app: &mut App, files: &[PathBuf], _: &mut Tx| {
            if !app.about_archived() {
                app.attach_dropped(files);
            }
        })
}
