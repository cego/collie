use super::{
    Record, act,
    view::{markdown, mono, quiet},
};
use crate::App;
use base64::Engine;
use collie_desktop_protocol::generated::{
    Artefact, ArtefactCollection, ArtefactImportPayload, ArtefactReadPayload,
    ArtefactRegisterPayload, ArtefactRegistered, ArtefactSeenPayload, ArtefactsPayload, RunFile,
    Tracking,
};
use rune::edit::TextEdit;
use rune::{El, SurfaceFit, Tx, col, row, text};
use rune_kit::{Button, Kit, TextInput};
use sha2::{Digest, Sha256};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

const LIMIT: usize = 100 * 1024 * 1024;
const TEXT_LIMIT: usize = 256 * 1024;

#[derive(Default)]
pub struct Collection {
    pub report_only: bool,
    pub expected_report: Option<collie_desktop_protocol::generated::Address>,
    pub items: Option<Vec<Artefact>>,
    pub loading: bool,
    pub dirty: bool,
    pub failed: Option<String>,
    pub selected: Option<(String, i64)>,
    pub generation: u64,
    pub preview: Option<Preview>,
    pub bytes: Option<Arc<Vec<u8>>>,
    pub attempted: AtomicBool,
    /// A path on the Run's own Machine to register.
    pub path: TextEdit,
    pub url: TextEdit,
}

pub enum Preview {
    Loading,
    Image(rune::Image),
    Text {
        text: String,
        markdown: bool,
        truncated: bool,
    },
    Unsupported,
    Failed(String),
    Video(crate::video::Player),
    /// A link with no retained copy: it is opened in the browser, never read.
    Link,
}

enum Locator {
    /// A path on the Run's own Machine.
    MachinePath,
    /// A path on this computer, sent to the Run's Machine where that is another.
    HerePath,
    Url,
}

/// Where a preview is drawn: on the open record, for its Run, or on About, for its Project.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Shelf {
    Record,
    About,
}

#[derive(Clone, PartialEq, Eq)]
pub enum Owner {
    Run(String),
    Project(String),
}

impl Owner {
    pub fn id(&self) -> &str {
        match self {
            Owner::Run(id) | Owner::Project(id) => id,
        }
    }

    /// The `runId` and `project` a request names it by.
    pub fn named(&self) -> (Option<Option<String>>, Option<Option<String>>) {
        match self {
            Owner::Run(run) => (Some(Some(run.clone())), None),
            Owner::Project(project) => (None, Some(Some(project.clone()))),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Selection {
    shelf: Shelf,
    installation: String,
    owner: Owner,
    serial: u64,
    generation: u64,
    id: String,
    revision: i64,
}

impl Selection {
    fn current(&self, app: &App) -> bool {
        let shown = match self.shelf {
            Shelf::Record => app.record_tab() == "artefacts",
            Shelf::About => app.nav.page == crate::shell::Page::About,
        };
        shown
            && app
                .artefacts_on(self.shelf)
                .is_some_and(|(at, collection)| {
                    at == (&self.installation, self.owner.clone(), self.serial)
                        && collection.generation == self.generation
                        && collection.selected.as_ref() == Some(&(self.id.clone(), self.revision))
                })
    }
}

fn selection(app: &App, shelf: Shelf) -> Option<Selection> {
    let ((installation, owner, serial), collection) = app.artefacts_on(shelf)?;
    let (id, revision) = collection.selected.clone()?;
    Some(Selection {
        shelf,
        installation: installation.clone(),
        owner,
        serial,
        generation: collection.generation,
        id,
        revision,
    })
}

pub fn selected(record: &Record) -> Option<&Artefact> {
    chosen(&record.artefacts)
}

pub fn chosen(collection: &Collection) -> Option<&Artefact> {
    let (id, revision) = collection.selected.as_ref()?;
    collection
        .items
        .as_ref()?
        .iter()
        .find(|item| &item.id == id && &item.revision == revision)
}

fn prepare(item: &Artefact, bytes: &[u8]) -> Result<Preview, String> {
    if matches!(
        item.media_type.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        let cache = rune::ImageCache::new(Arc::new(|| {}));
        let image = cache.load(bytes.to_vec());
        image
            .wait()
            .map_err(|e| format!("This image could not be decoded: {e}"))?;
        return Ok(Preview::Image(image));
    }
    let md = item.media_type == "text/markdown" || item.title.to_ascii_lowercase().ends_with(".md");
    if md
        || item.media_type.starts_with("text/")
        || matches!(
            item.media_type.as_str(),
            "application/json" | "application/xml" | "application/javascript"
        )
    {
        let source = std::str::from_utf8(bytes)
            .map_err(|_| "This file is not valid UTF-8 text; use Open or Save.")?;
        let mut end = if item.role == "report" {
            source.len()
        } else {
            source.len().min(TEXT_LIMIT)
        };
        while !source.is_char_boundary(end) {
            end -= 1;
        }
        return Ok(Preview::Text {
            text: source[..end].into(),
            markdown: md,
            truncated: end < source.len(),
        });
    }
    Ok(Preview::Unsupported)
}

type Place<'a> = (&'a String, Owner, u64);

impl App {
    /// The artefacts `shelf` shows, and whose they are: an installation, an owner and the
    /// opening they were read for.
    fn artefacts_on(&self, shelf: Shelf) -> Option<(Place<'_>, &Collection)> {
        match shelf {
            Shelf::Record => {
                let r = self.record.open.as_ref()?;
                Some((
                    (&r.installation, Owner::Run(r.run.clone()), r.serial),
                    &r.artefacts,
                ))
            }
            Shelf::About => {
                let about = &self.pages.about;
                let project = about.project.as_ref()?;
                Some((
                    (
                        &project.installation,
                        Owner::Project(project.id.clone()),
                        about.opening(),
                    ),
                    &about.artefacts,
                ))
            }
        }
    }

    fn artefacts_mut(&mut self, shelf: Shelf) -> Option<&mut Collection> {
        match shelf {
            Shelf::Record => self.record.open.as_mut().map(|r| &mut r.artefacts),
            Shelf::About => Some(&mut self.pages.about.artefacts),
        }
    }

    pub fn read_artefacts(&mut self, refresh: bool) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.artefacts.loading {
            return;
        }
        if !refresh && !record.artefacts.dirty && record.artefacts.items.is_some() {
            let again = record
                .artefacts
                .preview
                .is_none()
                .then(|| record.artefacts.selected.clone())
                .flatten();
            if let Some((id, _)) = again {
                self.select_artefact(&id);
            }
            return;
        }
        record.artefacts.loading = true;
        record.artefacts.dirty = false;
        record.artefacts.failed = None;
        let serial = record.serial;
        core.request(
            "artefacts",
            ArtefactsPayload {
                installation: record.installation.clone(),
                run_id: Some(Some(record.run.clone())),
                project: None,
                refresh: Some(Some(refresh)),
            },
            move |app: &mut App, answer: Result<ArtefactCollection, _>| {
                let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) else {
                    return;
                };
                record.artefacts.loading = false;
                match answer {
                    Ok(mut collection) => {
                        let previous = record.artefacts.selected.clone();
                        if let Some(expected) = record.artefacts.expected_report.take()
                            && let Some(item) = collection.items.iter_mut().find(|item| item.id == expected.id)
                            && item.revision != expected.revision
                        {
                            let (Some(digest), Some(size)) = (&expected.digest, expected.size) else {
                                record.artefacts.failed = Some("The owner has no metadata for this selected report revision. Retry its owner or read its legacy detail.".into());
                                record.artefacts.items = Some(collection.items);
                                record.artefacts.expected_report = Some(expected);
                                return;
                            };
                            item.revision = expected.revision;
                            item.digest = digest.clone();
                            item.size = size;
                            item.media_type = "text/markdown".into();
                            item.role = "report".into();
                        }
                        record.artefacts.items = Some(collection.items);
                        let next = previous.as_ref().and_then(|(id, _)| {
                            record
                                .artefacts
                                .items
                                .as_ref()?
                                .iter()
                                .find(|item| &item.id == id)
                                .map(|item| (item.id.clone(), item.revision))
                        });
                        if next != previous {
                            app.hide_artefact();
                            if let Some((id, _)) = next {
                                app.select_artefact(&id);
                            }
                        } else if app.record_tab() == "artefacts"
                            && app
                                .record
                                .open
                                .as_ref()
                                .is_some_and(|r| r.artefacts.preview.is_none())
                            && let Some((id, _)) = previous
                        {
                            app.select_artefact(&id);
                        }
                    }
                    Err(error) => record.artefacts.failed = Some(error.to_string()),
                }
                if app.record.open.as_ref().is_some_and(|r| r.artefacts.dirty) {
                    app.read_artefacts(false);
                }
            },
        );
    }

    /// A file on this computer, sent to the Run's Machine where that is another.
    pub fn pick_artefact(&mut self, tx: &mut Tx) {
        let Some(record) = &self.record.open else {
            return;
        };
        let serial = record.serial;
        let options = rune::FileDialogOptions {
            title: "Register a file".into(),
            ..Default::default()
        };
        tx.open_file(options, move |app: &mut App, chosen, _| {
            if app.record.open.as_ref().is_none_or(|r| r.serial != serial) {
                return;
            }
            match chosen {
                Ok(Some(path)) => {
                    app.register_artefact(Locator::HerePath, path.display().to_string())
                }
                Ok(None) => {}
                Err(why) => {
                    app.record.open.as_mut().unwrap().artefacts.failed =
                        Some(format!("Register failed: {why}"))
                }
            }
        });
    }

    pub fn register_artefact_path(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let path = record.artefacts.path.text.trim().to_string();
        if path.is_empty() {
            return;
        }
        record.artefacts.path = TextEdit::default();
        self.register_artefact(Locator::MachinePath, path);
    }

    pub fn register_artefact_url(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let url = record.artefacts.url.text.trim().to_string();
        if url.is_empty() {
            return;
        }
        record.artefacts.url = TextEdit::default();
        self.register_artefact(Locator::Url, url);
    }

    fn register_artefact(&mut self, locator: Locator, at: String) {
        let (Some(core), Some(record)) = (self.core.clone(), &mut self.record.open) else {
            return;
        };
        record.artefacts.failed = None;
        let serial = record.serial;
        let (installation, run_id, request) = (
            record.installation.clone(),
            record.run.clone(),
            act::new_request(),
        );
        let done = move |app: &mut App, answer: Result<ArtefactRegistered, _>| {
            let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) else {
                return;
            };
            match answer {
                Ok(_) => {
                    record.artefacts.dirty = true;
                    app.read_artefacts(false);
                }
                Err(why) => record.artefacts.failed = Some(format!("Register failed: {why}")),
            }
        };
        let payload = |path, url| ArtefactRegisterPayload {
            installation: installation.clone(),
            run_id: Some(Some(run_id.clone())),
            project: None,
            request: request.clone(),
            path,
            url,
            id: None,
            title: None,
            kind: None,
            role: None,
            description: None,
            snapshot: None,
            provider: None,
            metadata: None,
            created: None,
            updated: None,
        };
        match locator {
            Locator::MachinePath => {
                core.request("artefactRegister", payload(Some(Some(at)), None), done)
            }
            Locator::Url => core.request("artefactRegister", payload(None, Some(Some(at))), done),
            Locator::HerePath => core.request(
                "artefactImport",
                ArtefactImportPayload {
                    installation,
                    run_id: Some(Some(run_id)),
                    project: None,
                    path: at,
                    request,
                },
                done,
            ),
        }
    }

    pub fn hide_artefact(&mut self) {
        self.hide_on(Shelf::Record);
    }

    pub fn hide_on(&mut self, shelf: Shelf) {
        if let Some(collection) = self.artefacts_mut(shelf) {
            collection.generation += 1;
            collection.preview = None;
            collection.bytes = None;
            collection.attempted.store(false, Ordering::Release);
        }
    }

    pub fn select_artefact(&mut self, id: &str) {
        self.select_on(Shelf::Record, id);
    }

    /// Shows `id`'s latest revision on `shelf`, reading a retained copy; a link has none.
    pub fn select_on(&mut self, shelf: Shelf, id: &str) {
        let Some((_, collection)) = self.artefacts_on(shelf) else {
            return;
        };
        let Some(item) = collection
            .items
            .as_ref()
            .and_then(|items| items.iter().find(|one| one.id == id))
            .cloned()
        else {
            return;
        };
        if collection.selected.as_ref() == Some(&(id.into(), item.revision))
            && collection.preview.is_some()
        {
            return;
        }
        self.hide_on(shelf);
        let Some(collection) = self.artefacts_mut(shelf) else {
            return;
        };
        collection.selected = Some((id.into(), item.revision));
        if item.digest.is_empty() {
            collection.preview = Some(Preview::Link);
            return;
        }
        collection.preview = Some(Preview::Loading);
        let key = selection(self, shelf).unwrap();
        self.read_artefact_part(key, item, Vec::new());
    }

    pub fn retry_artefact(&mut self) {
        self.retry_on(Shelf::Record);
    }

    pub fn retry_on(&mut self, shelf: Shelf) {
        let id = self
            .artefacts_on(shelf)
            .and_then(|(_, c)| c.selected.as_ref().map(|(id, _)| id.clone()));
        self.hide_on(shelf);
        if let Some(id) = id {
            self.select_on(shelf, &id);
        }
    }

    fn read_artefact_part(&mut self, key: Selection, item: Artefact, bytes: Vec<u8>) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let (run_id, project) = key.owner.named();
        core.request("artefactRead", ArtefactReadPayload { installation: key.installation.clone(), run_id, project, id: key.id.clone(), revision: key.revision, offset: bytes.len() as i64 }, move |app: &mut App, answer: Result<RunFile, _>| {
            if !key.current(app) { return; }
            let part = answer.map_err(|e| e.to_string()).and_then(|part| {
                if part.size != item.size || part.size < 0 || part.size as usize > LIMIT || part.encoding != collie_desktop_protocol::generated::Encoding::Base64 {
                    return Err("The retained file has an invalid size or encoding".into());
                }
                base64::engine::general_purpose::STANDARD.decode(part.content).map_err(|e| e.to_string())
            });
            let mut bytes = bytes;
            match part {
                Err(why) => { app.artefact_failed(&key, why); return; },
                Ok(part) => {
                    if (part.is_empty() && bytes.len() < item.size as usize) || bytes.len() + part.len() > item.size as usize {
                        app.artefact_failed(&key, "The retained transfer ended at an invalid size".into()); return;
                    }
                    bytes.extend(part);
                }
            }
            if bytes.len() < item.size as usize { app.read_artefact_part(key, item, bytes); return; }
            let Some(core) = app.core.clone() else { return };
            std::thread::spawn(move || {
                let verified = bytes.len() == item.size as usize && format!("{:x}", Sha256::digest(&bytes)) == item.digest;
                let mut content = if verified { prepare(&item, &bytes) } else { Err("The retained file's size or digest does not match this revision. Refresh and try again.".into()) };
                if content.is_ok() && item.media_type.starts_with("video/") {
                    let path = super::evidence::aside(&key.installation, key.owner.id(), &format!("{}-r{}-{}", item.id, item.revision, item.title.rsplit('/').next().unwrap_or("file")));
                    let written = path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::write(&path, &bytes));
                    content = written.map_err(|e| format!("The retained video could not be staged: {e}")).map(|_| {
                        let posted = Arc::new(AtomicBool::new(false));
                        let changes = core.clone();
                        let notify: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                            if posted.swap(true, Ordering::AcqRel) { return; }
                            let posted = posted.clone();
                            changes.post(move |_: &mut App| { posted.store(false, Ordering::Release); });
                        });
                        let player = crate::video::Player::open(&path, notify);
                        if item.url.is_some() || item.provider.is_some() {
                            return Preview::Video(player);
                        }
                        let once = Arc::new(AtomicBool::new(false));
                        let shown = core.clone();
                        let selected = key.clone();
                        player.surface().set_observer(Arc::new(move |timing| {
                            if timing.completed_at.is_none() || once.swap(true, Ordering::AcqRel) { return; }
                            let selected = selected.clone();
                            shown.post(move |app: &mut App| {
                                if selected.current(app) && app.artefacts_on(selected.shelf).is_some_and(|(_, c)| matches!(&c.preview, Some(Preview::Video(player)) if player.state().error.is_none()) && !c.attempted.swap(true, Ordering::AcqRel)) { app.mark_on(selected.shelf, true); }
                            });
                        }));
                        Preview::Video(player)
                    });
                }
                core.post(move |app: &mut App| {
                    if !key.current(app) { return; }
                    let collection = app.artefacts_mut(key.shelf).unwrap();
                    collection.bytes = verified.then(|| Arc::new(bytes));
                    collection.preview = Some(content.unwrap_or_else(Preview::Failed));
                });
            });
        });
    }

    fn artefact_failed(&mut self, key: &Selection, why: String) {
        if key.current(self) {
            self.artefacts_mut(key.shelf).unwrap().preview = Some(Preview::Failed(why));
        }
    }

    pub fn mark_artefact(&self, seen: bool) {
        self.mark_on(Shelf::Record, seen);
    }

    pub fn mark_on(&self, shelf: Shelf, seen: bool) {
        let Some(key) = selection(self, shelf) else {
            return;
        };
        let Some(core) = self.core.clone() else {
            return;
        };
        let (run_id, project) = key.owner.named();
        core.request(
            "artefactSeen",
            ArtefactSeenPayload {
                installation: key.installation.clone(),
                run_id,
                project,
                id: key.id.clone(),
                revision: seen.then_some(key.revision),
                request: act::new_request(),
            },
            move |app: &mut App, answer: Result<Artefact, _>| {
                if !key.current(app) {
                    return;
                }
                match (answer, key.shelf) {
                    (Ok(_), Shelf::Record) => {
                        if let Some(record) = &mut app.record.open {
                            record.artefacts.items = None;
                        }
                        app.read_artefacts(false);
                    }
                    (Ok(_), Shelf::About) => app.read_project_artefacts(),
                    (Err(why), shelf) => {
                        app.artefacts_mut(shelf).unwrap().failed = Some(why.to_string())
                    }
                }
            },
        );
    }

    pub fn open_artefact(&mut self) {
        self.open_on(Shelf::Record);
    }

    pub fn open_on(&mut self, shelf: Shelf) {
        let Some(((installation, owner, _), collection)) = self.artefacts_on(shelf) else {
            return;
        };
        let Some(item) = chosen(collection) else {
            return;
        };
        let Some(bytes) = collection.bytes.clone() else {
            return;
        };
        let path = super::evidence::aside(
            installation,
            owner.id(),
            &format!(
                "{}-r{}-{}",
                item.id,
                item.revision,
                item.title.rsplit('/').next().unwrap_or("file")
            ),
        );
        let report = super::evidence::is_report(&item.title);
        let key = selection(self, shelf).unwrap();
        let Some(core) = self.core.clone() else {
            return;
        };
        std::thread::spawn(move || {
            let written = path
                .parent()
                .map_or(Ok(()), std::fs::create_dir_all)
                .and_then(|_| {
                    if report {
                        std::fs::write(
                            &path,
                            super::evidence::confined(&String::from_utf8_lossy(&bytes)),
                        )
                    } else {
                        std::fs::write(&path, bytes.as_slice())
                    }
                });
            core.post(move |app: &mut App| {
                if !key.current(app) {
                    return;
                }
                match written {
                    Ok(()) => app.open_link_in_record(format!("file://{}", path.display())),
                    Err(why) => {
                        app.artefacts_mut(key.shelf).unwrap().failed =
                            Some(format!("Open failed: {why}"))
                    }
                }
            });
        });
    }

    pub fn save_artefact(&mut self, tx: &mut Tx) {
        self.save_on(Shelf::Record, tx);
    }

    pub fn save_on(&mut self, shelf: Shelf, tx: &mut Tx) {
        let Some((_, collection)) = self.artefacts_on(shelf) else {
            return;
        };
        let Some(item) = chosen(collection) else {
            return;
        };
        let Some(bytes) = collection.bytes.clone() else {
            return;
        };
        let key = selection(self, shelf).unwrap();
        tx.save_file(
            rune::FileDialogOptions {
                title: "Save retained revision".into(),
                file_name: Some(item.title.rsplit('/').next().unwrap_or("file").into()),
                ..Default::default()
            },
            move |app: &mut App, answer, _| {
                if !key.current(app) {
                    return;
                }
                match answer {
                    Ok(Some(path)) => {
                        let Some(core) = app.core.clone() else { return };
                        std::thread::spawn(move || {
                            let result = std::fs::write(path, bytes.as_ref());
                            core.post(move |app: &mut App| {
                                if key.current(app)
                                    && let Err(why) = result
                                {
                                    app.artefacts_mut(key.shelf).unwrap().failed =
                                        Some(format!("Save failed: {why}"));
                                }
                            });
                        });
                    }
                    Err(why) => {
                        app.artefacts_mut(key.shelf).unwrap().failed =
                            Some(format!("Save failed: {why}"))
                    }
                    Ok(None) => {}
                }
            },
        );
    }

    fn player_on(&self, shelf: Shelf) -> Option<&crate::video::Player> {
        match self.artefacts_on(shelf)?.1.preview.as_ref()? {
            Preview::Video(player) => Some(player),
            _ => None,
        }
    }
    pub fn play_artefact(&mut self) {
        self.play_on(Shelf::Record);
    }
    pub fn play_on(&mut self, shelf: Shelf) {
        if let Some(player) = self.player_on(shelf) {
            if player.state().playing {
                player.pause();
            } else {
                player.play();
            }
        }
    }
    pub fn seek_artefact(&mut self, seconds: f64) {
        self.seek_on(Shelf::Record, seconds);
    }
    pub fn seek_on(&mut self, shelf: Shelf, seconds: f64) {
        if let Some(player) = self.player_on(shelf) {
            player.seek(seconds);
        }
    }
    pub fn mute_artefact(&mut self) {
        self.mute_on(Shelf::Record);
    }
    pub fn mute_on(&mut self, shelf: Shelf) {
        if let Some(player) = self.player_on(shelf) {
            player.mute(!player.state().muted);
        }
    }
}

pub fn frame_drawn(runtime: &rune::Runtime<App>) {
    let app = &runtime.state;
    for (shelf, key) in [
        (Shelf::Record, "artefact-preview"),
        (Shelf::About, "about-artefact-preview"),
    ] {
        let Some((_, collection)) = app.artefacts_on(shelf) else {
            continue;
        };
        if shelf == Shelf::Record && app.record_tab() != "artefacts" {
            continue;
        }
        let Some(([x, y, w, h], opacity)) = runtime.presented(key) else {
            continue;
        };
        if opacity <= 0.0
            || w <= 0.0
            || h <= 0.0
            || x >= runtime.viewport.0
            || y >= runtime.viewport.1
            || x + w <= 0.0
            || y + h <= 0.0
        {
            continue;
        }
        let loaded = match &collection.preview {
            Some(Preview::Image(_) | Preview::Text { .. }) => true,
            Some(Preview::Video(player)) => {
                player.surface().counts().1 > 0 && player.state().error.is_none()
            }
            _ => false,
        };
        if !loaded {
            continue;
        }
        // An export's preview is not an inspection of the hosted page it stands beside.
        if chosen(collection).is_none_or(|item| {
            item.url.is_some()
                || item.provider.is_some()
                || item
                    .seen
                    .as_ref()
                    .is_some_and(|seen| seen.revision == item.revision)
        }) {
            continue;
        }
        if !collection.attempted.swap(true, Ordering::AcqRel) {
            app.mark_on(shelf, true);
        }
    }
}

fn path_of(app: &mut App) -> &mut TextEdit {
    &mut app.record.open.as_mut().unwrap().artefacts.path
}

fn url_of(app: &mut App) -> &mut TextEdit {
    &mut app.record.open.as_mut().unwrap().artefacts.url
}

pub fn view(record: &Record, k: &Kit) -> El {
    let state = &record.artefacts;
    let register = row()
        .gap(8.0)
        .center_y()
        .w_full()
        .child(
            Button::new("Refresh")
                .on_press(|app: &mut App| app.read_artefacts(true))
                .build(k)
                .key("artefacts-refresh"),
        )
        .child(
            Button::new("Register file…")
                .build(k)
                .key("artefact-pick")
                .on_press_tx(App::pick_artefact),
        )
        .child(
            TextInput::new(&state.path)
                .width(None)
                .placeholder("Path on the Run's Machine")
                .label("Path on the Run's Machine to register")
                .on_edit(path_of)
                .on_submit(|app: &mut App, _: &mut Tx| app.register_artefact_path())
                .build(k)
                .key("artefact-path")
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            Button::new("Register path")
                .disabled(state.path.text.trim().is_empty())
                .on_press(App::register_artefact_path)
                .build(k)
                .key("artefact-register"),
        );
    let link = row()
        .gap(8.0)
        .center_y()
        .w_full()
        .child(
            TextInput::new(&state.url)
                .width(None)
                .placeholder("https://…")
                .label("URL to register")
                .on_edit(url_of)
                .on_submit(|app: &mut App, _: &mut Tx| app.register_artefact_url())
                .build(k)
                .key("artefact-url")
                .grow(1.0)
                .min_w(0.0),
        )
        .child(
            Button::new("Register link")
                .disabled(state.url.text.trim().is_empty())
                .on_press(App::register_artefact_url)
                .build(k)
                .key("artefact-register-url"),
        );
    let mut body = col()
        .key("artefacts")
        .gap(12.0)
        .w_full()
        .children((!state.report_only).then_some(register))
        .children((!state.report_only).then_some(link));
    if state.report_only {
        body = body.child(
            Button::new("Retry report owner")
                .on_press(|app: &mut App| app.read_artefacts(true))
                .build(k)
                .key("report-refresh"),
        );
    }
    if state.loading {
        body = body.child(quiet("Reading artefacts…", k).role("status"));
    }
    if let Some(why) = &state.failed {
        body = body.child(quiet(why, k).role("alert"));
    }
    if let Some(items) = &state.items {
        if items.is_empty() {
            body = body.child(quiet("This Run has no retained material.", k));
        }
        for item in items {
            if state.report_only {
                continue;
            }
            let id = item.id.clone();
            let status = if item
                .seen
                .as_ref()
                .is_some_and(|seen| seen.revision == item.revision)
            {
                "Seen"
            } else if item.seen.is_some() {
                "Updated"
            } else {
                "Unseen"
            };
            let tracking = match (&item.tracking, item.stale, item.pending) {
                (Some(Tracking::Snapshot), ..) => " · retained snapshot",
                (_, Some(true), Some(true)) => " · stale, refresh pending",
                (_, Some(true), _) => " · stale",
                (_, _, Some(true)) => " · refresh pending",
                _ => "",
            };
            body = body.child(
                Button::new(format!(
                    "{} · {} · {status}{tracking}",
                    item.title, item.role
                ))
                .on_press(move |app: &mut App| app.select_artefact(&id))
                .build(k)
                .key(format!("artefact-{}", item.id)),
            );
        }
    }
    let Some(item) = selected(record) else {
        if state.report_only && state.items.is_some() && !state.loading {
            body = body.child(
                quiet(
                    "Report unavailable: its owner has no retained copy of this selected revision.",
                    k,
                )
                .role("alert"),
            );
        }
        return body;
    };
    let date = item
        .created
        .as_ref()
        .and_then(|d| d.as_ref())
        .map(|d| format!("{} ({})", d.at, d.provenance))
        .unwrap_or_else(|| "Unknown".into());
    let updated = item
        .updated
        .as_ref()
        .and_then(|d| d.as_ref())
        .map(|d| format!("{} ({})", d.at, d.provenance))
        .unwrap_or_else(|| "Unknown".into());
    let held = if item.digest.is_empty() {
        format!("revision {}", item.revision)
    } else {
        format!(
            "{} · {} bytes · revision {}",
            item.media_type, item.size, item.revision
        )
    };
    let hosted = item.provider.as_ref().map_or(String::new(), |p| {
        let version = p.version.as_ref().map_or("version unknown".into(), |v| {
            format!("version {v} ({})", p.provenance)
        });
        format!(
            " · {} {} · {version}",
            p.name,
            p.resource.as_deref().unwrap_or("")
        )
    });
    let source = if item.source_availability == "untracked" {
        "External updates not tracked".to_string()
    } else {
        format!("Source: {}", item.source_availability)
    };
    let header = col()
        .gap(4.0)
        .child(text(item.title.clone()).selectable(true))
        .child(quiet(format!("{}{hosted}", item.kind), k))
        .children(item.url.as_ref().map(|url| {
            text(url.clone())
                .selectable(true)
                .key("artefact-destination")
        }))
        .children(
            item.description
                .as_ref()
                .map(|d| text(d.clone()).selectable(true)),
        )
        .child(quiet(held, k))
        .child(quiet(
            format!("Created: {date} · Observed: {}", item.observed_at),
            k,
        ))
        .child(quiet(
            format!("Updated: {updated} · Detected: {}", item.detected_at),
            k,
        ))
        .child(quiet(format!("Registered: {}", item.registered_at), k))
        .child(quiet(
            format!("{source} · Retained: {}", item.retained_availability),
            k,
        ))
        .children(item.export.as_ref().map(|export| {
            quiet(
                format!("Export: {} ({})", export.source, export.availability),
                k,
            )
        }))
        .children(item.metadata.as_ref().map(|metadata| {
            mono(
                &serde_json::to_string_pretty(metadata).unwrap_or_default(),
                "artefact-metadata",
                k,
            )
        }));
    let header = header.children(item.reason.as_ref().map(|reason| quiet(reason, k)));
    let browser = item.url.clone().map(|url| {
        Button::new("Open in browser")
            .on_press(move |app: &mut App| app.open_link_in_record(url.clone()))
            .build(k)
            .key("artefact-browser")
    });
    let actions = row()
        .gap(8.0)
        .children(browser)
        .child(
            Button::new("Open")
                .disabled(state.bytes.is_none())
                .on_press(App::open_artefact)
                .build(k)
                .key("artefact-open"),
        )
        .child(
            Button::new("Save")
                .disabled(state.bytes.is_none())
                .build(k)
                .key("artefact-save")
                .on_press_tx(App::save_artefact),
        )
        .child(
            Button::new("Mark seen")
                .on_press(|app: &mut App| app.mark_artefact(true))
                .build(k)
                .key("artefact-seen"),
        )
        .child(
            Button::new("Mark unseen")
                .on_press(|app: &mut App| app.mark_artefact(false))
                .build(k)
                .key("artefact-unseen"),
        );
    let preview = preview(Shelf::Record, state, item, record.width, k);
    body.child(header).child(actions).child(preview)
}

/// `item`'s preview on `shelf`, drawn `width` wide.
pub fn preview(shelf: Shelf, state: &Collection, item: &Artefact, width: f32, k: &Kit) -> El {
    let key = |name: &str| match shelf {
        Shelf::Record => format!("artefact-{name}"),
        Shelf::About => format!("about-artefact-{name}"),
    };
    match &state.preview {
        Some(Preview::Image(image)) => rune::el().pixels_fit(image.pixels(), SurfaceFit::Fit).w_full().h(320.0).role("img").label(item.title.clone()),
        Some(Preview::Text { text, markdown: md, truncated }) => col().w_full().child(if text.is_empty() { quiet("This file is empty.", k) } else if *md { markdown(text, k) } else { mono(text, &key("text"), k) }).children(truncated.then(|| quiet("Preview truncated at 256 KiB. Open or Save provides the complete retained file.", k))),
        Some(Preview::Unsupported) => quiet("Inline preview is unavailable for this type. Use Open or Save.", k),
        Some(Preview::Failed(why)) => col().w_full().gap(8.0)
            .child(quiet(format!("Preview failed: {why}"), k).role("alert"))
            .child(Button::new("Retry report").on_press(move |app: &mut App| app.retry_on(shelf)).build(k).key(match shelf { Shelf::Record => "report-read-retry".to_string(), Shelf::About => key("retry") })),
        Some(Preview::Video(player)) => {
            let state = player.state();
            let (w, h) = state.size.unwrap_or((16, 9));
            let width = (width - 64.0).clamp(100.0, 920.0);
            let duration = state.duration.unwrap_or(0.0);
            let seek_back = (state.time - 5.0).max(0.0);
            let seek_forward = (state.time + 5.0).min(duration);
            col().w_full().gap(8.0)
                .child(player.element().w_full().h(width * h as f32 / w.max(1) as f32).label(item.title.clone()))
                .children(state.loading.then(|| quiet("Loading video decoder…", k).role("status")))
                .children(state.error.as_ref().map(|why| quiet(why, k).role("alert")))
                .child(row().gap(8.0)
                    .child(Button::new(if state.playing { "Pause" } else { "Play" }).on_press(move |app: &mut App| app.play_on(shelf)).build(k).key(key("play")))
                    .child(Button::new("Seek back 5 seconds").on_press(move |app: &mut App| app.seek_on(shelf, seek_back)).build(k).key(key("seek-back")))
                    .child(Button::new("Seek forward 5 seconds").on_press(move |app: &mut App| app.seek_on(shelf, seek_forward)).build(k).key(key("seek-forward")))
                    .child(text(format!("{:.1} / {duration:.1} seconds", state.time)).key(key("time")).role("status").label("Elapsed and duration"))
                    .child(Button::new(if state.muted { "Unmute" } else { "Mute" }).on_press(move |app: &mut App| app.mute_on(shelf)).build(k).key(key("mute"))))
        },
        Some(Preview::Link) => quiet("No copy is retained for this link; Open in browser shows it.", k),
        _ => quiet("Loading selected revision…", k).role("status"),
    }.key(key("preview"))
}
