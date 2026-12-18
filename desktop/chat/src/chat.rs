//! The Flock chat's state, and what each thing the human does asks of Desktop's core.

use crate::agui::{Part, Role, Transcript};
use crate::attachments::{Attached, cap_refusal, pasted_name, transfer_key};
use crate::choices::{
    ChatStatus, Draft, Queued, SetChoice, chat_announcement, choice_notices, refusal_said,
    remember_choice, stay_on, stop_draft,
};
use crate::host::{Host, Stop, ask, listen, log};
use crate::images;
use crate::policy::{Opened, opened};
use crate::words::{Question, questions_of};
use base64::Engine;
use collie_desktop_protocol::generated::{
    About, AguiEvent, ChatChoicesSuccess, Choice, Conversation, ConversationsSuccess,
    DesktopTurnsSuccess, FlockSettingsSuccess, ProjectId, SayPayload, Scope, ScopeKind,
    SetSettingsPayload, SettingsSuccess, SetupInventorySuccessItem, StagedOrRefusedItem,
    StagedOrRefusedItem0, TranscriptSuccessItem,
};
use rune::edit::TextEdit;
use rune::{Pixels, Tx};
use rune_kit::ComboboxState;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;

/// Sends the `n`th turn somewhere other than the core's `say`, and gives back what cancels it.
pub type Say = Box<dyn Fn(SayPayload, u64) -> Box<dyn FnOnce()>>;
/// Shows a scope, with its name, in the chat's other window.
pub type Follow = Box<dyn Fn(Option<Scope>, Option<String>)>;

/// The menu of the chat's that is open, one at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Open {
    Earlier,
    Harness,
    Effort,
    Working,
    Waiting,
}

/// A Task the status line lists, and the card it opens.
#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    /// The board's key for its card.
    pub key: String,
    pub about: About,
    pub title: String,
}

/// The Tasks of the chat's scope in the board's Working and Needs you sections.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Background {
    pub working: Vec<Listed>,
    pub waiting: Vec<Listed>,
}

/// The standing-direction offer as the chat holds it.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Setup {
    #[default]
    None,
    Offered,
    /// The human asked what reading their messages would read; none until it is listed.
    Asked(Option<Vec<SetupInventorySuccessItem>>),
}

/// How many bytes of a pasted image go to the core in one `stage` call.
const PART: usize = 1024 * 1024;

/// The key a scope's conversation is held by, as the core keys it: `""` is the Flock's, and a
/// Project's is the board's key for it.
pub fn scope_key(scope: Option<&Scope>) -> String {
    scope
        .map(|s| match s.kind {
            Some(ScopeKind::Task) => format!("task:{}:{}", s.installation, s.id),
            None => format!("{}:{}", s.installation, s.id),
        })
        .unwrap_or_default()
}

/// What one scope's conversation holds while another scope's is shown.
#[derive(Default)]
struct Scoped {
    scope: Option<Scope>,
    name: Option<String>,
    transcript: Transcript,
    composer: TextEdit,
    attached: Vec<Attached>,
    thumbs: HashMap<String, Pixels>,
    refused: Option<String>,
    about: Option<About>,
    queue: Vec<Queued>,
    loaded: bool,
    loading: bool,
    stale: bool,
    desktop_speaking: bool,
    earlier: Option<Result<ConversationsSuccess, String>>,
    picked: HashMap<String, BTreeMap<String, Vec<String>>>,
    answered: HashSet<String>,
    unsent: Vec<Unsent>,
    expanded: HashSet<String>,
    turn: Option<Box<dyn FnOnce()>>,
    live: Option<u64>,
    draft_kept: Option<String>,
}

pub struct Unsent {
    /// Tells this held answer from others to the same question.
    pub n: u64,
    pub id: String,
    answers: BTreeMap<String, String>,
    pub typed: String,
}

#[derive(Default)]
pub struct Chat {
    pub logo: collie_desktop_theme::Logo,
    /// The Project this conversation is scoped to; none is the Flock's own.
    pub scope: Option<Scope>,
    /// The scoped Project's name, as the board shows it.
    pub scope_name: Option<String>,
    /// Shows the board's scope in the chat's own window while it is popped out.
    pub follow: Option<Follow>,
    /// What the status line counts, as the board last gave it.
    pub background: Background,
    /// Gives the chat's own window what the status line counts.
    pub tell_background: Option<Box<dyn Fn(Background)>>,
    /// The Project the main window shows, raw from its `nav.scope`; a message carries it as sent.
    pub open_project: Option<ProjectId>,
    /// Gives the chat's own window the Project the main window shows.
    pub tell_open_project: Option<Box<dyn Fn(Option<ProjectId>)>>,
    /// Every other scope's conversation, by `scope_key`, kept as it was left.
    parked: HashMap<String, Scoped>,
    pub transcript: Transcript,
    pub composer: TextEdit,
    /// Routes turns elsewhere than the core's `say`, as a recorder or a test does.
    pub say: Option<Say>,
    /// The last link pressed that agent markdown may open.
    pub opened: Option<Opened>,
    /// Opens the platform's dialog for several files; Rune's own picks one where it is unset.
    pub pick: Option<Box<dyn Fn()>>,
    /// The platform reports no file drops (Wayland in winit 0.30).
    pub drops_unavailable: bool,
    /// The files the next message carries.
    pub attached: Vec<Attached>,
    /// Each image chip's thumbnail, by its file's id.
    pub thumbs: HashMap<String, Pixels>,
    /// Why the last files given were not all taken.
    pub refused: Option<String>,
    /// The board's card the next message is about (ADR-0012).
    pub about: Option<About>,
    /// Messages said while a turn was under way, sent in order once it ends.
    pub queue: Vec<Queued>,
    /// The conversation has been read from the core at least once.
    pub loaded: bool,
    loading: bool,
    /// The conversation changed under the chat, so it is read again once no turn streams.
    stale: bool,
    /// Desktop is telling the chat about News of its own.
    pub desktop_speaking: bool,
    pub settings: Option<SettingsSuccess>,
    pub choices: Option<ChatChoicesSuccess>,
    remembered: Option<SetChoice>,
    /// Why the last thing the human did in the chat was refused or failed, until dismissed or
    /// another choice is made.
    pub failed: Option<String>,
    /// The chat speaks first about News that matters, unless the Flock's setting says not.
    pub proactive: Option<bool>,
    pub earlier: Option<Result<ConversationsSuccess, String>>,
    pub menu: Option<Open>,
    pub model_menu: ComboboxState,
    pub setup: Setup,
    /// What a screen reader is told of the reply and the notices, once each.
    pub announcement: String,
    status: ChatStatus,
    /// The options picked for each question the chat asks, by tool call and question.
    pub picked: HashMap<String, BTreeMap<String, Vec<String>>>,
    pub answered: HashSet<String>,
    /// A typed answer the core refused while a newer draft was in the composer.
    pub unsent: Vec<Unsent>,
    /// The tool rows and thoughts the human opened.
    pub expanded: HashSet<String>,
    /// Why the chat's subscriptions stopped, until they are taken again.
    pub trouble: Option<String>,
    /// When the stopped subscriptions are taken again on their own (epoch ms).
    pub retry_at: Option<f64>,
    /// The whole seconds the reconnect notice last said were left.
    said_left: Option<i64>,
    /// The log is scrolled up from its latest message.
    pub away: bool,
    /// Where the log's viewport ends, in window points.
    log_bottom: f32,
    /// The chat is in its own window, and this pane stands aside.
    pub popped: bool,
    /// This is the chat in its own window, not the pane beside the board.
    pub alone: bool,
    /// Asks the app to show the chat in its own window, or back beside the board.
    pub pop: Option<Box<dyn Fn(bool)>>,
    /// The message whose words were copied last.
    pub copied: Option<String>,
    turn: Option<Box<dyn FnOnce()>>,
    turns: u64,
    /// The turn whose events are still heard; none once it is cancelled.
    live: Option<u64>,
    /// What the core keeps as the shown scope's draft; none until it is read.
    draft_kept: Option<String>,
    queued: u64,
    unsent_n: u64,
    subscriptions: HashMap<&'static str, Subscription>,
    /// Takings of subscriptions so far, so each has its own number.
    takings: u64,
}

impl Chat {
    /// The key of the scope whose conversation the chat shows.
    pub fn key(&self) -> String {
        scope_key(self.scope.as_ref())
    }

    fn take_scoped(&mut self) -> Scoped {
        Scoped {
            scope: self.scope.take(),
            name: self.scope_name.take(),
            transcript: std::mem::take(&mut self.transcript),
            composer: std::mem::take(&mut self.composer),
            attached: std::mem::take(&mut self.attached),
            thumbs: std::mem::take(&mut self.thumbs),
            refused: self.refused.take(),
            about: self.about.take(),
            queue: std::mem::take(&mut self.queue),
            loaded: std::mem::take(&mut self.loaded),
            loading: std::mem::take(&mut self.loading),
            stale: std::mem::take(&mut self.stale),
            desktop_speaking: std::mem::take(&mut self.desktop_speaking),
            earlier: self.earlier.take(),
            picked: std::mem::take(&mut self.picked),
            answered: std::mem::take(&mut self.answered),
            unsent: std::mem::take(&mut self.unsent),
            expanded: std::mem::take(&mut self.expanded),
            turn: self.turn.take(),
            live: self.live.take(),
            draft_kept: self.draft_kept.take(),
        }
    }

    fn put_scoped(&mut self, held: Scoped) {
        self.scope = held.scope;
        self.scope_name = held.name;
        self.transcript = held.transcript;
        self.composer = held.composer;
        self.attached = held.attached;
        self.thumbs = held.thumbs;
        self.refused = held.refused;
        self.about = held.about;
        self.queue = held.queue;
        self.loaded = held.loaded;
        self.loading = held.loading;
        self.stale = held.stale;
        self.desktop_speaking = held.desktop_speaking;
        self.earlier = held.earlier;
        self.picked = held.picked;
        self.answered = held.answered;
        self.unsent = held.unsent;
        self.expanded = held.expanded;
        self.turn = held.turn;
        self.live = held.live;
        self.draft_kept = held.draft_kept;
    }

    /// Shows `key`'s conversation and parks the one shown; false where no such scope is held.
    fn swap_to(&mut self, key: &str) -> bool {
        if key == self.key() {
            return true;
        }
        let Some(entering) = self.parked.remove(key) else {
            return false;
        };
        let leaving = self.take_scoped();
        self.parked
            .insert(scope_key(leaving.scope.as_ref()), leaving);
        self.put_scoped(entering);
        true
    }

    /// The scope whose conversation still hears turn `turn`.
    fn turn_scope(&self, turn: u64) -> Option<String> {
        if self.live == Some(turn) {
            return Some(self.key());
        }
        self.parked
            .iter()
            .find(|(_, held)| held.live == Some(turn))
            .map(|(key, _)| key.clone())
    }

    /// Whether a scope other than the one shown has a turn under way.
    pub fn parked_running(&self, key: &str) -> bool {
        self.parked
            .get(key)
            .is_some_and(|held| held.transcript.running)
    }

    /// Makes the chip the board's selection, or clears it.
    pub fn choose(&mut self, about: Option<About>) {
        self.about = about;
    }

    /// Shows which Project the main window has open, and tells the chat's own window.
    pub fn set_open_project(&mut self, open: Option<ProjectId>) {
        if self.open_project == open {
            return;
        }
        self.open_project = open.clone();
        if let Some(tell) = &self.tell_open_project {
            tell(open);
        }
    }

    /// The log's viewport was laid out ending at `bottom`.
    pub fn log_laid_out(&mut self, bottom: f32) {
        self.log_bottom = bottom;
    }

    /// The log's end was laid out at `end`; says whether that moves it into or out of view.
    pub fn end_laid_out(&mut self, end: f32) -> bool {
        // A little slack, so a fraction of a line under the edge still counts as the latest.
        let away = end > self.log_bottom + 24.0;
        let changed = away != self.away;
        self.away = away;
        changed
    }

    /// The whole seconds until the subscriptions are taken again, as the notice says them.
    pub fn retry_in(&self, now: f64) -> Option<i64> {
        self.retry_at
            .map(|at| ((at - now) / 1000.0).ceil().max(0.0) as i64)
    }

    pub fn settings(&self) -> SettingsSuccess {
        self.settings.clone().unwrap_or(SettingsSuccess {
            proactive: None,
            gitlab_host: None,
            machine_rule: None,
            zoom: None,
            chat_harness: None,
            chat_model: None,
            chat_effort: None,
            chat_width: None,
            chat_open: None,
            record_timing: None,
            setup_not_now: None,
            setup_never: None,
            projects_shown: None,
        })
    }

    /// The draft as the composer holds it: words, files and chip.
    fn draft(&self) -> Draft {
        Draft {
            text: self.composer.text.trim().to_string(),
            files: self.attached.clone(),
            about: self.about.clone(),
            open: self.open_project.clone(),
        }
    }

    fn clear_draft(&mut self) {
        self.composer.clear();
        self.attached.clear();
        self.about = None;
        self.refused = None;
    }

    /// Starts a turn of the human's message; the core's `say` carries it unless `say` routes it.
    fn begin(&mut self, draft: Draft, now: bool) -> Option<(SayPayload, u64)> {
        self.transcript.said_with(
            &draft.text,
            draft.files.clone(),
            draft.about.clone(),
            draft.open.clone(),
        );
        self.turns += 1;
        self.live = Some(self.turns);
        let payload = SayPayload {
            text: draft.text,
            about: draft.about,
            now: Some(now),
            attachments: Some(draft.files.iter().map(|f| f.id.clone()).collect())
                .filter(|a: &Vec<String>| !a.is_empty()),
            scope: self.scope.clone(),
            open: draft.open,
        };
        match &self.say {
            Some(say) => {
                self.turn = Some(say(payload, self.turns));
                None
            }
            None => Some((payload, self.turns)),
        }
    }

    /// Says the composer's message through `say`, queued while a turn is under way.
    pub fn send(&mut self) {
        let draft = self.draft();
        if draft.text.is_empty() && draft.files.is_empty() {
            return;
        }
        self.clear_draft();
        if self.transcript.running {
            self.enqueue(draft);
        } else {
            self.begin(draft, false);
        }
    }

    fn enqueue(&mut self, draft: Draft) {
        self.queued += 1;
        self.queue.push(Queued {
            id: self.queued,
            text: draft.text,
            files: draft.files,
            about: draft.about,
            open: draft.open,
        });
    }

    pub fn unqueue(&mut self, id: u64) {
        self.queue.retain(|q| q.id != id);
    }

    /// Applies an event of the `turn`th turn, unless that turn was cancelled or replaced;
    /// says whether it did.
    pub fn heard(&mut self, turn: u64, event: Result<AguiEvent, String>) -> bool {
        if self.live != Some(turn) {
            // A turn keeps the scope it was sent in, whichever the chat shows now.
            let Some(key) = self.turn_scope(turn) else {
                return false;
            };
            let shown = self.key();
            self.swap_to(&key);
            let heard = self.heard(turn, event);
            self.swap_to(&shown);
            return heard;
        }
        let turn = turn.to_string();
        match event {
            Ok(event) => {
                if let AguiEvent::RunError(failed) = &event {
                    let why = Some(failed.message.as_str());
                    log::event("chat", "turn failed", why, &[("turn", &turn)]);
                }
                self.transcript.apply(event)
            }
            Err(error) => {
                log::event("chat", "turn failed", Some(&error), &[("turn", &turn)]);
                self.transcript.error = Some(error);
                self.transcript.running = false;
            }
        }
        if !self.transcript.running {
            self.turn = None;
        }
        true
    }

    /// Ends the turn under way where the human stopped it; what came stays.
    pub fn cancel(&mut self) {
        if let Some(cancel) = self.turn.take() {
            cancel();
        }
        self.live = None;
        self.transcript.stop();
    }

    /// Stop: the reply ends, and what was queued comes back to the composer.
    pub fn stop(&mut self) {
        let before = self.status();
        let recovered = stop_draft(&self.queue, self.draft());
        self.queue.clear();
        self.composer = TextEdit::new(&recovered.text);
        self.composer.focused = true;
        self.attached = recovered.files;
        self.about = recovered.about;
        self.cancel();
        self.announce_after(Some(before), true);
    }

    pub fn remove_file(&mut self, id: &str) {
        self.attached.retain(|f| f.id != id);
        self.thumbs.remove(id);
    }

    /// The reply and notices as a screen reader is told of them.
    fn status(&self) -> ChatStatus {
        let notices = choice_notices(&self.settings(), self.choices.as_ref());
        ChatStatus {
            replying: self.transcript.running,
            notices: notices
                .waiting
                .map(|w| w.text)
                .into_iter()
                .chain(notices.reply.map(|r| r.text))
                .collect(),
        }
    }

    fn announce_after(&mut self, before: Option<ChatStatus>, stopped: bool) {
        let after = self.status();
        let said = chat_announcement(before.as_ref(), &after, stopped);
        if !said.is_empty() {
            self.announcement = said;
        }
        self.status = after;
    }

    /// Announces what changed since the last announcement.
    pub fn announce(&mut self) {
        let before = self.status.clone();
        self.announce_after(Some(before), false);
    }

    /// Files the core copied in, held to the message's cap.
    fn took(&mut self, staged: Vec<StagedOrRefusedItem>, also: Vec<String>) {
        let mut said = also;
        for item in staged {
            match item {
                StagedOrRefusedItem::StagedOrRefusedItem1(no) => said.push(no.refused),
                StagedOrRefusedItem::StagedOrRefusedItem0(file) => {
                    if let Some(why) = cap_refusal(&self.attached, &file.name, file.size) {
                        said.push(why);
                        continue;
                    }
                    self.hold(&file, None);
                }
            }
        }
        self.refused = (!said.is_empty()).then(|| said.join(" "));
    }

    fn hold(&mut self, file: &StagedOrRefusedItem0, bytes: Option<&[u8]>) {
        if self.attached.iter().any(|f| f.id == file.id) {
            return;
        }
        if file.media_type.starts_with("image/") {
            let read = bytes
                .map(<[u8]>::to_vec)
                .or_else(|| std::fs::read(&file.path).ok());
            if let Some((w, h, rgba)) = read.as_deref().and_then(images::thumbnail) {
                let pixels = Pixels::new();
                pixels.set(w, h, rgba);
                self.thumbs.insert(file.id.clone(), pixels);
            }
        }
        self.attached.push(Attached::from(file));
    }

    /// A tool row or thought opened or closed.
    pub fn toggle(&mut self, key: &str) {
        if !self.expanded.remove(key) {
            self.expanded.insert(key.into());
        }
    }

    /// Picks `label` for question `q` of the tool call `id`: one only, or one more of many.
    pub fn pick_option(&mut self, id: &str, q: &Question, label: &str) {
        let shown = self.picks(id, q);
        let picks = self.picked.entry(id.into()).or_default();
        let now = picks.entry(q.question.clone()).or_insert(shown);
        if !q.multi_select {
            *now = vec![label.into()];
        } else if let Some(at) = now.iter().position(|l| l == label) {
            now.remove(at);
        } else {
            now.push(label.into());
        }
    }

    /// What is picked for question `q` of tool call `id`: until the human picks, its one
    /// recommended option.
    pub fn picks(&self, id: &str, q: &Question) -> Vec<String> {
        if let Some(picked) = self.picked.get(id).and_then(|p| p.get(&q.question)) {
            return picked.clone();
        }
        let recommended: Vec<String> = q
            .options
            .iter()
            .filter(|o| o.label.ends_with("(Recommended)"))
            .map(|o| o.label.clone())
            .collect();
        if recommended.len() != 1 {
            return Vec::new();
        }
        recommended
    }

    /// The answers to the questions of tool call `id`, once each has a pick.
    pub fn answers(&self, id: &str, args: &str) -> Option<BTreeMap<String, String>> {
        questions_of(args)
            .iter()
            .map(|q| {
                let picked = self.picks(id, q);
                (!picked.is_empty()).then(|| (q.question.clone(), picked.join(", ")))
            })
            .collect()
    }

    /// The refused answer's question is still open, so sending it again can reach it.
    pub fn can_answer_again(&self, n: u64) -> bool {
        self.unsent
            .iter()
            .any(|u| u.n == n && self.open_question().is_some_and(|(open, _)| open == u.id))
    }

    /// A live turn's question or an Escalation still waiting between turns.
    pub fn open_question(&self) -> Option<(String, String)> {
        let messages = &self.transcript.messages;
        let turn = messages
            .iter()
            .rposition(|m| m.role == Role::User)
            .map_or(0, |at| at + 1);
        messages[turn..]
            .iter()
            .flat_map(|m| &m.parts)
            .rev()
            .find_map(|p| match p {
                Part::ToolCall {
                    id,
                    name,
                    arguments,
                    output: None,
                } if name == "AskUserQuestion"
                    && (self.transcript.running || id.starts_with("escalation:"))
                    && !self.answered.contains(id)
                    && !questions_of(arguments).is_empty() =>
                {
                    Some((id.clone(), arguments.clone()))
                }
                _ => None,
            })
    }
}

/// The turns the chat started that the core's `say` carries.
fn start<S: Host>(s: &mut S, begun: Option<(SayPayload, u64)>) {
    let Some((payload, turn)) = begun else {
        return;
    };
    let stop = listen(
        s,
        "say",
        payload,
        move |s: &mut S, event: Result<AguiEvent, String>| heard(s, turn, event),
        move |s: &mut S| turn_ended(s, turn),
    );
    s.chat_mut().turn = stop.map(|stop| stop as Box<dyn FnOnce()>);
}

/// Runs `then` on `key`'s conversation, shown or parked, and shows the one shown before again.
fn within<S: Host>(s: &mut S, key: &str, then: impl FnOnce(&mut S)) {
    let shown = s.chat().key();
    if !s.chat_mut().swap_to(key) {
        return;
    }
    then(s);
    s.chat_mut().swap_to(&shown);
}

/// The payload of a call about the conversation shown: its scope, where it has one.
fn scoped(chat: &Chat) -> Value {
    match &chat.scope {
        Some(scope) => json!({ "scope": scope }),
        None => json!({}),
    }
}

/// Shows `scope`'s conversation beside its board, keeping the one left as it was: its draft, its
/// turn under way and its questions. A reply to the one left still lands in it.
pub fn scope_to<S: Host>(s: &mut S, scope: Option<Scope>, name: Option<String>) {
    keep_draft(s);
    let chat = s.chat_mut();
    if let Some(follow) = &chat.follow {
        follow(scope.clone(), name.clone());
    }
    let key = scope_key(scope.as_ref());
    if key == chat.key() {
        chat.scope_name = name;
        return;
    }
    chat.menu = None;
    chat.model_menu.close();
    chat.parked.entry(key.clone()).or_insert_with(|| Scoped {
        scope,
        ..Scoped::default()
    });
    chat.swap_to(&key);
    chat.scope_name = name;
    if chat.subscriptions.is_empty() {
        return;
    }
    subscribe(s, "chatChoices");
    if s.chat().draft_kept.is_none() {
        read_draft(s);
    }
    if s.chat().loaded {
        maybe_reload(s);
    } else {
        reload(s);
    }
}

/// The draft the core kept for the scope shown; the composer takes it unless typed in since.
fn read_draft<S: Host>(s: &mut S) {
    let key = s.chat().key();
    ask(
        s,
        "draft",
        scoped(s.chat()),
        move |s: &mut S, read: Result<String, String>| {
            within(s, &key, move |s| {
                let chat = s.chat_mut();
                let Ok(text) = read else {
                    return;
                };
                if chat.composer.text.is_empty() {
                    let focused = chat.composer.focused;
                    chat.composer = TextEdit::new(&text);
                    chat.composer.focused = focused;
                }
                chat.draft_kept = Some(text);
            });
        },
    );
}

/// Hands the core the composer's words where they changed since it last kept them.
fn keep_draft<S: Host>(s: &mut S) {
    let chat = s.chat_mut();
    let text = chat.composer.text.clone();
    if chat.draft_kept.as_ref().is_none_or(|kept| *kept == text) {
        return;
    }
    chat.draft_kept = Some(text.clone());
    let mut payload = scoped(chat);
    payload["text"] = json!(text);
    ask(
        s,
        "saveDraft",
        payload,
        |_: &mut S, done: Result<Value, String>| {
            if let Err(why) = done {
                log::event("chat", "draft not kept", None, &[("why", &why)]);
            }
        },
    );
}

/// The `turn`th turn's stream ended with no word of its end: the reply is over all the same.
fn turn_ended<S: Host>(s: &mut S, turn: u64) {
    let Some(key) = s.chat().turn_scope(turn) else {
        return;
    };
    within(s, &key, move |s| turn_ended_here(s, turn));
}

fn turn_ended_here<S: Host>(s: &mut S, turn: u64) {
    let chat = s.chat_mut();
    if chat.live != Some(turn) || !chat.transcript.running {
        return;
    }
    log::event(
        "chat",
        "turn ended unsaid",
        None,
        &[("turn", &turn.to_string())],
    );
    let was = chat.status.clone();
    chat.turn = None;
    chat.transcript.stop();
    chat.announce_after(Some(was), false);
    next_queued(s);
    maybe_reload(s);
}

/// An event of the `turn`th turn, in the scope it was sent in; once the turn ends, that scope's
/// next queued message goes.
pub fn heard<S: Host>(s: &mut S, turn: u64, event: Result<AguiEvent, String>) {
    let Some(key) = s.chat().turn_scope(turn) else {
        return;
    };
    within(s, &key, move |s| heard_here(s, turn, event));
}

fn heard_here<S: Host>(s: &mut S, turn: u64, event: Result<AguiEvent, String>) {
    let chunk = matches!(event, Ok(AguiEvent::TextMessageContent(_)));
    let chat = s.chat_mut();
    let was = chat.status.clone();
    if !chat.heard(turn, event) {
        return;
    }
    if chunk {
        s.heard_chunk(turn);
    }
    let chat = s.chat_mut();
    chat.announce_after(Some(was), false);
    if !chat.transcript.running {
        next_queued(s);
        maybe_reload(s);
    }
}

fn next_queued<S: Host>(s: &mut S) {
    let chat = s.chat_mut();
    if chat.transcript.running || chat.queue.is_empty() {
        return;
    }
    let next = chat.queue.remove(0);
    let begun = chat.begin(
        Draft {
            text: next.text,
            files: next.files,
            about: next.about,
            open: next.open,
        },
        false,
    );
    start(s, begun);
}

/// Sends the composer's message: queued while a turn is under way, or `now`, interrupting it.
/// While a question is open, Enter confirms its picks and typed words answer it.
pub fn send<S: Host>(s: &mut S, now: bool) {
    let chat = s.chat_mut();
    let draft = chat.draft();
    if let Some((id, args)) = chat.open_question()
        && (!id.starts_with("escalation:") || (draft.text.is_empty() && draft.files.is_empty()))
    {
        if !draft.text.is_empty() {
            chat.composer.clear();
            let answers = questions_of(&args)
                .into_iter()
                .map(|q| (q.question, draft.text.clone()))
                .collect();
            answer_with(s, &id, answers, Some(draft.text));
            return;
        }
        if let Some(answers) = chat.answers(&id, &args) {
            answer_with(s, &id, answers, None);
            return;
        }
    }
    if draft.text.is_empty() && draft.files.is_empty() {
        return;
    }
    let before = chat.status.clone();
    chat.clear_draft();
    // Send may have been pressed, so the next message is typed without a click first.
    chat.composer.focused = true;
    if chat.transcript.running && !now {
        chat.enqueue(draft);
        return;
    }
    if chat.transcript.running {
        chat.cancel();
    }
    let begun = chat.begin(draft, now);
    chat.announce_after(Some(before), false);
    start(s, begun);
}

/// Stop pressed: the reply ends, and a conversation that changed under it is read again.
pub fn stop<S: Host>(s: &mut S) {
    s.chat_mut().stop();
    maybe_reload(s);
}

/// Sends the failed turn's message again.
pub fn retry<S: Host>(s: &mut S) {
    let chat = s.chat_mut();
    let Some(last) = chat.transcript.last_said().cloned() else {
        return;
    };
    if chat.transcript.running {
        return;
    }
    let files = last
        .parts
        .iter()
        .filter_map(|p| match p {
            Part::Attached(file) => Some(file.clone()),
            _ => None,
        })
        .collect();
    let open = chat.transcript.last_open().cloned();
    let begun = chat.begin(
        Draft {
            text: last.text(),
            files,
            about: last.about.clone(),
            open,
        },
        false,
    );
    start(s, begun);
}

/// What the chat subscribes to, in the order its trouble is said.
const SUBSCRIPTIONS: [&str; 7] = [
    "settings",
    "chatChoices",
    "flockSettings",
    "conversationChanges",
    "desktopTurns",
    "setupOffer",
    "setupChosen",
];

/// One of the chat's subscriptions: retaken on its own when it fails or ends, as
/// `retrying` in `desktop/src/shared/retrying.ts` retakes a page's.
#[derive(Default)]
pub(crate) struct Subscription {
    /// Which taking of it is current; a stopped one's late values are not heard.
    taking: u64,
    stop: Option<Stop>,
    /// Failures in a row since it last told a value, for the wait before the next try.
    failures: u32,
    /// Ends in a row since it last told a value: the first is taken again at once, quietly.
    renewals: u32,
    /// Why it stopped, until it tells a value again.
    trouble: Option<String>,
    /// When it is taken again (epoch ms).
    retry_at: Option<f64>,
}

/// Reads the conversation from the core and subscribes to what changes it.
pub fn open<S: Host>(s: &mut S) {
    if !s.chat().subscriptions.is_empty() {
        return;
    }
    s.chat_mut().said_left = None;
    for tag in SUBSCRIPTIONS {
        subscribe(s, tag);
    }
    s.chat_mut().refresh_trouble();
    reload(s);
    read_draft(s);
}

/// Takes `tag` (again), ending the taking before it.
fn subscribe<S: Host>(s: &mut S, tag: &'static str) {
    let chat = s.chat_mut();
    chat.takings += 1;
    let taking = chat.takings;
    let sub = chat.subscriptions.entry(tag).or_default();
    if let Some(stop) = sub.stop.take() {
        stop();
    }
    sub.taking = taking;
    sub.retry_at = None;
    let ended = move |s: &mut S| renewed(s, tag, taking);
    let stop = match tag {
        "settings" => listen(
            s,
            tag,
            (),
            move |s: &mut S, v| {
                held(s, tag, taking, v, |chat, settings: SettingsSuccess| {
                    chat.settings = Some(settings);
                    chat.remembered = remember_choice(
                        chat.remembered.take(),
                        &chat.settings(),
                        chat.choices.as_ref(),
                    );
                    chat.announce();
                });
            },
            ended,
        ),
        "chatChoices" => listen(
            s,
            tag,
            scoped(s.chat()),
            move |s: &mut S, v| {
                held(s, tag, taking, v, |chat, choices: ChatChoicesSuccess| {
                    chat.remembered =
                        remember_choice(chat.remembered.take(), &chat.settings(), Some(&choices));
                    chat.choices = Some(choices);
                    chat.announce();
                });
            },
            ended,
        ),
        "flockSettings" => listen(
            s,
            tag,
            (),
            move |s: &mut S, v| {
                held(s, tag, taking, v, |chat, flock: FlockSettingsSuccess| {
                    let set = flock.settings.get("flock_chat.proactive");
                    chat.proactive =
                        Some(set.and_then(|s| s.value.as_ref()) != Some(&Value::Bool(false)));
                });
            },
            ended,
        ),
        "conversationChanges" => listen(
            s,
            tag,
            (),
            move |s: &mut S, v| {
                let mut changed = None;
                held(s, tag, taking, v, |_, key: String| changed = Some(key));
                if let Some(key) = changed {
                    within(s, &key, |s| {
                        s.chat_mut().stale = true;
                        maybe_reload(s);
                    });
                }
            },
            ended,
        ),
        "desktopTurns" => listen(
            s,
            tag,
            (),
            move |s: &mut S, v| {
                let mut told = None;
                held(s, tag, taking, v, |_, turn: DesktopTurnsSuccess| {
                    told = Some(turn)
                });
                // Desktop speaks first only in the Flock's own chat.
                if let Some(turn) = told {
                    within(s, "", move |s| {
                        let chat = s.chat_mut();
                        chat.desktop_speaking = turn == DesktopTurnsSuccess::Started;
                        if !chat.desktop_speaking {
                            chat.stale = true;
                        }
                        maybe_reload(s);
                    });
                }
            },
            ended,
        ),
        "setupOffer" => listen(
            s,
            tag,
            (),
            move |s: &mut S, v| {
                held(s, tag, taking, v, |chat, offered: bool| {
                    chat.setup = match (offered, &chat.setup) {
                        (false, _) => Setup::None,
                        (true, Setup::None) => Setup::Offered,
                        (true, kept) => kept.clone(),
                    };
                });
            },
            ended,
        ),
        _ => listen(
            s,
            tag,
            (),
            move |s: &mut S, v: Result<Option<Choice>, String>| {
                let mut chosen = false;
                held(s, tag, taking, v, |_, choice| chosen = choice.is_some());
                if chosen {
                    take_setup(s);
                }
            },
            ended,
        ),
    };
    if let Some(sub) = s.chat_mut().subscriptions.get_mut(tag)
        && sub.taking == taking
    {
        sub.stop = stop;
    } else if let Some(stop) = stop {
        stop();
    }
}

impl Chat {
    fn current(&mut self, tag: &str, taking: u64) -> Option<&mut Subscription> {
        self.subscriptions
            .get_mut(tag)
            .filter(|sub| sub.taking == taking)
    }

    /// The trouble the chat says: the first subscription's that has one.
    fn refresh_trouble(&mut self) {
        let first = SUBSCRIPTIONS
            .iter()
            .filter_map(|tag| self.subscriptions.get(tag))
            .find(|sub| sub.trouble.is_some());
        self.trouble = first.and_then(|sub| sub.trouble.clone());
        self.retry_at = first.and_then(|sub| sub.retry_at);
    }
}

/// What the `taking` of subscription `tag` told, applied; or why it stopped, kept for the chat to
/// say once while it is taken again. A stopped taking is not heard.
fn held<S: Host, A>(
    s: &mut S,
    tag: &str,
    taking: u64,
    value: Result<A, String>,
    apply: impl FnOnce(&mut Chat, A),
) -> bool {
    let chat = s.chat_mut();
    let Some(sub) = chat.current(tag, taking) else {
        return false;
    };
    match value {
        Ok(value) => {
            sub.failures = 0;
            sub.renewals = 0;
            if sub.trouble.take().is_some() {
                log::event("chat", "subscription back", None, &[("rpc", tag)]);
                chat.refresh_trouble();
            }
            apply(chat, value);
            true
        }
        Err(why) => {
            let wait = backoff(sub.failures);
            sub.failures += 1;
            sub.retry_at = Some(epoch_ms() + wait);
            let attempt = sub.failures.to_string();
            let again = (wait as u64).to_string();
            if sub.trouble.as_ref() != Some(&why) {
                log::event("chat", "subscription failed", Some(&why), &[("rpc", tag)]);
            }
            sub.trouble = Some(why);
            log::event(
                "chat",
                "resubscribe scheduled",
                None,
                &[("rpc", tag), ("attempt", &attempt), ("in_ms", &again)],
            );
            chat.refresh_trouble();
            false
        }
    }
}

/// The `taking` of `tag` ended without an error, as a connection renewed: taken again at once
/// the first time, then after a wait, and quietly.
fn renewed<S: Host>(s: &mut S, tag: &'static str, taking: u64) {
    let Some(sub) = s.chat_mut().current(tag, taking) else {
        return;
    };
    sub.stop = None;
    let renewals = sub.renewals;
    sub.renewals += 1;
    log::event("chat", "subscription ended", None, &[("rpc", tag)]);
    if renewals == 0 {
        log::event("chat", "resubscribe", None, &[("rpc", tag)]);
        subscribe(s, tag);
    } else {
        let wait = backoff(renewals - 1);
        sub.retry_at = Some(epoch_ms() + wait);
        log::event(
            "chat",
            "resubscribe scheduled",
            None,
            &[("rpc", tag), ("in_ms", &(wait as u64).to_string())],
        );
    }
    s.chat_mut().refresh_trouble();
}

/// `min(1 s × 2^failures, 60 s)`, as `backoff` in `src/peers-model.ts`.
pub fn backoff(failures: u32) -> f64 {
    (1000.0 * 2f64.powi(failures.min(16) as i32)).min(60_000.0)
}

fn epoch_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// The app's clock at `now` (epoch ms): each subscription whose wait is over is taken again.
/// Says whether anything the chat shows changed.
pub fn tick<S: Host>(s: &mut S, now: f64) -> bool {
    keep_draft(s);
    let due: Vec<&'static str> = SUBSCRIPTIONS
        .into_iter()
        .filter(|tag| {
            s.chat()
                .subscriptions
                .get(tag)
                .and_then(|sub| sub.retry_at)
                .is_some_and(|at| at <= now)
        })
        .collect();
    for tag in &due {
        log::event("chat", "resubscribe", None, &[("rpc", tag)]);
        subscribe(s, tag);
    }
    let chat = s.chat_mut();
    chat.refresh_trouble();
    let left = chat.trouble.as_ref().and(chat.retry_in(now));
    let changed = !due.is_empty() || left != chat.said_left;
    chat.said_left = left;
    changed
}

/// Retry now: every subscription waiting to be taken again is taken now.
pub fn reconnect<S: Host>(s: &mut S) {
    tick(s, f64::MAX);
}

/// Ends the chat's subscriptions and any turn, as its window closes.
pub fn close<S: Host>(s: &mut S) {
    keep_draft(s);
    let chat = s.chat_mut();
    for (_, mut sub) in std::mem::take(&mut chat.subscriptions) {
        if let Some(stop) = sub.stop.take() {
            stop();
        }
    }
    chat.trouble = None;
    chat.retry_at = None;
    chat.cancel();
    for held in chat.parked.values_mut() {
        if let Some(cancel) = held.turn.take() {
            cancel();
        }
        held.live = None;
        held.transcript.stop();
    }
}

fn maybe_reload<S: Host>(s: &mut S) {
    let chat = s.chat();
    if chat.stale && !chat.transcript.running && !chat.desktop_speaking {
        reload(s);
    }
}

/// The conversation as the core keeps it.
pub fn reload<S: Host>(s: &mut S) {
    let chat = s.chat_mut();
    if chat.loading {
        return;
    }
    chat.loading = true;
    chat.stale = false;
    let key = chat.key();
    ask(
        s,
        "transcript",
        scoped(s.chat()),
        move |s: &mut S, read: Result<Vec<TranscriptSuccessItem>, String>| {
            // What was read lands in the scope it was read for, never the one shown since.
            within(s, &key, move |s| {
                let chat = s.chat_mut();
                chat.loading = false;
                match read {
                    Ok(items) if !chat.transcript.running => {
                        chat.transcript.replace(items);
                        chat.loaded = true;
                    }
                    Ok(_) => chat.stale = true,
                    Err(why) => {
                        chat.loaded = true;
                        chat.failed = Some(format!("The conversation could not be read: {why}"));
                    }
                }
                maybe_reload(s);
            });
        },
    );
}

/// Lists the earlier conversations, as the history menu opens.
pub fn list_earlier<S: Host>(s: &mut S) {
    let chat = s.chat_mut();
    chat.menu = Some(Open::Earlier);
    chat.earlier = None;
    let key = chat.key();
    ask(
        s,
        "conversations",
        scoped(s.chat()),
        move |s: &mut S, listed: Result<ConversationsSuccess, String>| {
            within(s, &key, move |s| s.chat_mut().earlier = Some(listed));
        },
    );
}

/// Makes that conversation current, or a fresh one, and shows it.
pub fn reopen<S: Host>(s: &mut S, conversation: Option<Conversation>) {
    let chat = s.chat_mut();
    chat.menu = None;
    chat.cancel();
    chat.queue.clear();
    let key = chat.key();
    let mut payload = scoped(chat);
    payload["conversation"] = json!(conversation);
    ask(
        s,
        "reopen",
        payload,
        move |s: &mut S, done: Result<Value, String>| {
            within(s, &key, move |s| match done {
                Ok(_) => {
                    let chat = s.chat_mut();
                    chat.transcript = Transcript::default();
                    chat.loaded = false;
                    chat.stale = true;
                    reload(s);
                }
                Err(why) => s.chat_mut().failed = Some(why),
            });
        },
    );
}

/// Saves a harness, model or effort choice; why not, where the core refuses it.
pub fn choose_setting<S: Host>(s: &mut S, change: SetSettingsPayload) {
    let chat = s.chat_mut();
    chat.failed = None;
    chat.menu = None;
    chat.model_menu.close();
    chat.composer.focused = true;
    ask(
        s,
        "setSettings",
        change,
        |s: &mut S, saved: Result<SettingsSuccess, String>| {
            let chat = s.chat_mut();
            match saved {
                Ok(settings) => chat.settings = Some(settings),
                Err(why) => {
                    log::event(
                        "chat",
                        "choice refused",
                        Some(&why),
                        &[("rpc", "setSettings")],
                    );
                    chat.failed = Some(refusal_said(&why));
                }
            }
        },
    );
}

/// Stay on the conversation's harness, with the choice last seen there.
pub fn stay<S: Host>(s: &mut S) {
    let Some(choices) = s.chat().choices.as_ref() else {
        return;
    };
    let change = stay_on(choices, s.chat().remembered.as_ref());
    choose_setting(s, change);
}

pub fn set_proactive<S: Host>(s: &mut S, proactive: bool) {
    let was = s.chat().proactive;
    s.chat_mut().proactive = Some(proactive);
    ask(
        s,
        "setFlockSetting",
        json!({ "key": "flock_chat.proactive", "value": proactive.to_string() }),
        move |s: &mut S, said: Result<String, String>| {
            if let Err(why) = said {
                let chat = s.chat_mut();
                chat.proactive = was;
                chat.failed = Some(why);
            }
        },
    );
}

/// Answers the question the chat asked in tool call `id`.
pub fn answer<S: Host>(s: &mut S, id: &str, args: &str) {
    if let Some(answers) = s.chat().answers(id, args) {
        answer_with(s, id, answers, None);
    }
}

/// Answers tool call `id`; a refused answer gives `typed` back to an empty composer, or holds it to send again.
fn answer_with<S: Host>(
    s: &mut S,
    id: &str,
    answers: BTreeMap<String, String>,
    typed: Option<String>,
) {
    let chat = s.chat_mut();
    chat.answered.insert(id.into());
    let id = id.to_string();
    let key = s.chat().key();
    let mut payload = scoped(s.chat());
    payload["toolCallId"] = json!(id);
    payload["answers"] = json!(answers);
    ask(
        s,
        "answer",
        payload,
        move |s: &mut S, done: Result<Value, String>| {
            if let Err(why) = done {
                within(s, &key, move |s| {
                    let chat = s.chat_mut();
                    chat.answered.remove(&id);
                    chat.failed = Some(why);
                    if let Some(typed) = typed {
                        if chat.composer.text.trim().is_empty() {
                            chat.composer = TextEdit::new(&typed);
                        } else {
                            chat.unsent_n += 1;
                            let n = chat.unsent_n;
                            chat.unsent.push(Unsent {
                                n,
                                id,
                                answers,
                                typed,
                            });
                        }
                    }
                });
            }
        },
    );
}

/// Dismisses the failure notice; a refused answer stays with its own conversation.
pub fn dismiss_failed<S: Host>(s: &mut S) {
    s.chat_mut().failed = None;
}

/// Sends again the typed answer the core refused while a newer draft was being written.
pub fn answer_again<S: Host>(s: &mut S, n: u64) {
    if !s.chat().can_answer_again(n) {
        return;
    }
    let chat = s.chat_mut();
    let Some(at) = chat.unsent.iter().position(|u| u.n == n) else {
        return;
    };
    let Unsent {
        id, answers, typed, ..
    } = chat.unsent.remove(at);
    answer_with(s, &id, answers, Some(typed));
}

/// Drops the held answer `n`.
pub fn discard_unsent<S: Host>(s: &mut S, n: u64) {
    s.chat_mut().unsent.retain(|u| u.n != n);
}

/// Picks an option; one question with one choice is answered by the pick.
pub fn pick_option<S: Host>(s: &mut S, id: &str, args: &str, question: &str, label: &str) {
    let questions = questions_of(args);
    let Some(q) = questions.iter().find(|q| q.question == question) else {
        return;
    };
    s.chat_mut().pick_option(id, q, label);
    if questions.len() == 1 && !q.multi_select {
        answer(s, id, args);
    }
}

/// Opens a link agent markdown may open, through the core.
pub fn follow<S: Host>(s: &mut S, url: &str) {
    let Some(target) = opened(url) else {
        return;
    };
    s.chat_mut().opened = Some(target.clone());
    if let Opened::Web(url) = target {
        ask(
            s,
            "openLink",
            json!({ "url": url }),
            |s: &mut S, done: Result<Value, String>| {
                if let Err(why) = done {
                    s.chat_mut().failed = Some(why);
                }
            },
        );
    }
}

/// Files named by path, as a dialog, a file manager or a drop gives them.
pub fn stage_paths<S: Host>(s: &mut S, paths: Vec<PathBuf>, also: Vec<String>) {
    if paths.is_empty() {
        if !also.is_empty() {
            s.chat_mut().refused = Some(also.join(" "));
        }
        return;
    }
    let paths: Vec<String> = paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    ask(
        s,
        "stagePaths",
        json!({ "paths": paths }),
        move |s: &mut S, staged: Result<Vec<StagedOrRefusedItem>, String>| match staged {
            Ok(staged) => s.chat_mut().took(staged, also),
            Err(why) => s.chat_mut().refused = Some(why),
        },
    );
}

/// The files a dialog lets the human choose: several through the platform's, else one.
pub fn pick<S: Host>(s: &mut S, tx: &mut Tx) {
    if let Some(pick) = &s.chat().pick {
        pick();
        return;
    }
    let options = rune::FileDialogOptions {
        title: "Attach files".into(),
        ..Default::default()
    };
    tx.open_file(options, |s: &mut S, chosen, _| match chosen {
        Ok(Some(path)) => stage_paths(s, vec![path], Vec::new()),
        Ok(None) => {}
        Err(why) => s.chat_mut().refused = Some(why.to_string()),
    });
}

/// What the platform's dialog chose.
pub fn picked<S: Host>(s: &mut S, chosen: Result<Vec<PathBuf>, String>) {
    match chosen {
        Ok(paths) => stage_paths(s, paths, Vec::new()),
        Err(why) => s.chat_mut().refused = Some(why),
    }
}

/// A pasted image, staged in parts with a copy scaled for the model where it is large.
pub fn stage_image<S: Host>(s: &mut S, png: Vec<u8>, at_iso: &str) {
    let name = pasted_name(at_iso, "image/png");
    if let Some(why) = cap_refusal(&s.chat().attached, &name, png.len() as f64) {
        s.chat_mut().refused = Some(why);
        return;
    }
    s.chat_mut().refused = None;
    let key = transfer_key(png.len());
    send_part(s, key, name, png, 0, None);
}

fn send_part<S: Host>(
    s: &mut S,
    key: String,
    name: String,
    bytes: Vec<u8>,
    offset: usize,
    scaled_of: Option<String>,
) {
    let end = (offset + PART).min(bytes.len());
    let content = base64::engine::general_purpose::STANDARD.encode(&bytes[offset..end]);
    let mut payload = json!({
        "key": key, "name": name, "mediaType": "image/png", "size": bytes.len(),
        "offset": offset, "content": content,
    });
    if let Some(of) = &scaled_of {
        payload["scaledOf"] = json!(of);
    }
    ask(
        s,
        "stage",
        payload,
        move |s: &mut S, staged: Result<Option<StagedOrRefusedItem0>, String>| match staged {
            Err(_) => s.chat_mut().refused = Some(format!("{name} could not be attached")),
            Ok(None) if end < bytes.len() => send_part(s, key, name, bytes, end, scaled_of),
            Ok(None) => s.chat_mut().refused = Some(format!("{name} could not be attached")),
            Ok(Some(staged)) if scaled_of.is_none() => {
                if let Some(smaller) = images::scaled_png(&bytes) {
                    let key = format!("{key}-scaled");
                    send_part(
                        s,
                        key,
                        staged.name.clone(),
                        smaller,
                        0,
                        Some(staged.id.clone()),
                    );
                }
                s.chat_mut().hold(&staged, Some(&bytes));
            }
            Ok(Some(_)) => {}
        },
    );
}

/// A paste of the clipboard's files when the paste itself named none.
pub fn clipboard_files<S: Host>(s: &mut S) {
    ask(
        s,
        "clipboardFiles",
        (),
        |s: &mut S, staged: Result<Vec<StagedOrRefusedItem>, String>| match staged {
            Ok(staged) => s.chat_mut().took(staged, Vec::new()),
            Err(why) => s.chat_mut().refused = Some(why),
        },
    );
}

/// "Not now", or "Don't ask again" `for_good`.
pub fn decline_setup<S: Host>(s: &mut S, for_good: bool) {
    s.chat_mut().setup = Setup::None;
    ask(
        s,
        "declineSetup",
        json!({ "forGood": for_good }),
        |s: &mut S, done: Result<Value, String>| {
            if let Err(why) = done {
                s.chat_mut().failed = Some(why);
            }
        },
    );
}

/// Shows what reading the human's messages would read.
pub fn ask_setup<S: Host>(s: &mut S) {
    s.chat_mut().setup = Setup::Asked(None);
    ask(
        s,
        "setupInventory",
        (),
        |s: &mut S, found: Result<Vec<SetupInventorySuccessItem>, String>| {
            let chat = s.chat_mut();
            if !matches!(chat.setup, Setup::Asked(_)) {
                return;
            }
            match found {
                Ok(found) => chat.setup = Setup::Asked(Some(found)),
                Err(why) => {
                    chat.setup = Setup::Offered;
                    chat.failed = Some(why);
                }
            }
        },
    );
}

/// The human's choice of how to write the Standing direction, which the chat takes up.
pub fn choose_setup<S: Host>(s: &mut S, choice: Choice) {
    s.chat_mut().setup = Setup::None;
    ask(
        s,
        "chooseSetup",
        json!({ "choice": choice }),
        |s: &mut S, done: Result<Value, String>| {
            if let Err(why) = done {
                s.chat_mut().failed = Some(why);
            }
        },
    );
}

/// Takes the waiting setup choice, if this chat is the one to, and starts it in the Flock's own
/// conversation.
fn take_setup<S: Host>(s: &mut S) {
    within(s, "", take_setup_here);
}

fn take_setup_here<S: Host>(s: &mut S) {
    ask(
        s,
        "takeSetup",
        (),
        |s: &mut S, taken: Result<Option<Choice>, String>| {
            let Ok(Some(choice)) = taken else {
                return;
            };
            let chat = s.chat_mut();
            chat.cancel();
            chat.queue.clear();
            chat.transcript = Transcript::default();
            chat.transcript.say("Help me write my Standing direction.");
            chat.turns += 1;
            let turn = chat.turns;
            chat.live = Some(turn);
            let stop = listen(
                s,
                "setUp",
                json!({ "choice": choice }),
                move |s: &mut S, event| heard(s, turn, event),
                move |s: &mut S| turn_ended(s, turn),
            );
            s.chat_mut().turn = stop.map(|stop| stop as Box<dyn FnOnce()>);
        },
    );
}

/// Shows the chat in its own window (`out`), or back beside the board; not while a reply
/// streams, which would be cut off.
pub fn pop<S: Host>(s: &mut S, out: bool) {
    let chat = s.chat_mut();
    if out && chat.transcript.running {
        return;
    }
    chat.menu = None;
    chat.model_menu.close();
    chat.popped = out;
    if let (true, Some(follow)) = (out, &chat.follow) {
        follow(chat.scope.clone(), chat.scope_name.clone());
    }
    if let (true, Some(tell)) = (out, &chat.tell_background) {
        tell(chat.background.clone());
    }
    if let (true, Some(tell)) = (out, &chat.tell_open_project) {
        tell(chat.open_project.clone());
    }
    if let Some(pop) = &chat.pop {
        pop(out);
    }
    s.popped(out);
    if !out {
        reload(s);
    }
}

/// The chat's own window closed, so the chat is shown beside the board again.
pub fn came_back<S: Host>(s: &mut S) {
    if !s.chat().popped {
        return;
    }
    s.chat_mut().popped = false;
    s.popped(false);
    reload(s);
}

/// Copies a message's words.
pub fn copy<S: Host>(s: &mut S, tx: &mut Tx, id: &str, text: String) {
    tx.copy(text);
    s.chat_mut().copied = Some(id.into());
}
