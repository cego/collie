//! The Board: the Flock's Tasks in today's sections, the header sentence, the alerts, and what
//! a card offers. The logic is a copy of Desktop's view logic (`desktop/src/shared/flock.ts`,
//! `board-clicks.ts`, `pending-answer.ts`, `questionnaire.ts`, `card-mrs.ts`, `actions.ts`
//! and the board model in `src/board-model.ts`); the TypeScript stays its owner.

pub mod answers;
pub mod cards;
pub mod clicks;
mod details;
mod dialogs;
pub(crate) mod hand_over;
pub mod model;
mod new_project;
pub(crate) mod new_task;
pub mod offer_form;
pub mod questionnaire;
mod receipts;
pub mod view;

use collie_desktop_protocol::generated::{About, LostState};
pub use dialogs::dialog;
pub(crate) use dialogs::form as question_form;
pub use model::{Flock, Placed, Shown};
pub use new_project::dialog as new_project_dialog;
pub use view::{view, view_in};

use crate::App;
use crate::calls::{CallError, Failure, Stop};
use answers::{Answering, Sitting, answer_key, open_questions};
use cards::{CardAction, Disposition};
use clicks::{BoardState, Gesture, Landed};
use collie_desktop_protocol::generated::{
    CardDetailSuccess, CardDetailSuccessCheck, CredentialsSuccess, FlockItem, KeptRecord,
    OffersSuccessItem, Proposal, Question, ReleaseSet, TaskRunsSuccess, WorkflowsSuccessItem,
};
use questionnaire::{Does, Event, Questionnaire};
use rune::TextEdit;

/// What a start's checkout says when the Run begins at the Projects root itself.
pub const PROJECTS_ROOT_OPTION: &str = "projects-root";
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// How long a card's answer waits for Undo before it is sent.
pub const HOLD_MS: f64 = 5_000.0;

/// Why the board's own subscription failed, which try comes next, and when (epoch ms).
#[derive(Debug, Clone, PartialEq)]
pub struct Trouble {
    pub said: String,
    pub attempt: u32,
    pub at: f64,
}

/// What came of an action, said for a while; a failure can be tried again.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub id: u64,
    pub title: String,
    pub detail: Option<String>,
    pub ok: bool,
    again: Option<Again>,
    /// What Undo sends: the inverse of the action it said went well.
    undo: Vec<Again>,
    receipt: bool,
    pub shown: crate::toasts::Shown,
}

#[derive(Debug, Clone, PartialEq)]
struct Again {
    installation: String,
    action: Value,
    request: String,
    unsent: Option<String>,
    tried: Tried,
    /// A filing: what it carries is worked out again when it is actually sent, so a Machine
    /// that was away gets its own Projects.
    plan: Option<FilePlan>,
    /// The action that undoes this one, offered once it has gone well.
    undo: Option<Value>,
}
pub struct MovedCard(pub String);
/// What a pick is to be filed into: the Project's identity on the Machine that owns it.
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub installation: String,
    pub id: String,
    pub name: String,
}
/// A picked Task to file: its id and the membership the board showed when it was picked.
#[derive(Debug, Clone, PartialEq)]
pub struct Pick {
    pub task: String,
    pub expected: Option<f64>,
}
/// The filings one Machine's share of a selection carries, kept until it can be sent.
#[derive(Debug, Clone, PartialEq)]
pub struct FilePlan {
    pub picks: Vec<Pick>,
    pub target: Option<Target>,
}

/// Who hears how a try went.
#[derive(Debug, Clone, PartialEq)]
enum Tried {
    Plain,
    /// A questionnaire's send; `send` is the answer's, where it is one.
    Question {
        installation: String,
        question: Box<Question>,
        send: Option<u64>,
    },
}

/// Words a Steer or a Follow-up needs before it can be sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Words {
    Steer,
    FollowUp,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Startable {
    pub id: String,
    pub title: String,
    pub arguments: Value,
}

/// The board's one open dialog.
pub enum Dialog {
    Words {
        /// The card it was opened on, by key.
        card: String,
        kind: Words,
        installation: String,
        run: String,
        title: String,
        edit: TextEdit,
        as_of: Option<f64>,
    },
    ReleaseSet {
        card: String,
        set: ReleaseSet,
        selected: HashSet<usize>,
    },
    Offers {
        card: String,
        installation: String,
        run: String,
        heads: HashMap<String, String>,
        as_of: Option<f64>,
        /// The offer a button named already, by its key.
        chosen: Option<String>,
        offers: Option<Vec<OffersSuccessItem>>,
        picked: Option<OffersSuccessItem>,
        fields: Vec<offer_form::OfferEntry>,
    },
    Questions {
        card: String,
        installation: String,
        machine: String,
        title: String,
        sitting: Sitting,
    },
    Check {
        card: String,
        detail: Option<CardDetailSuccessCheck>,
        read: u64,
        read_for: Option<collie_desktop_protocol::generated::Check>,
    },
    NewProject(Box<new_project::NewProject>),
    Repository {
        installation: String,
        project: String,
        read: Option<Result<Vec<collie_desktop_protocol::generated::CheckoutsSuccessItem>, String>>,
    },
    LinkLinear {
        installation: String,
        project: String,
        edit: TextEdit,
    },
    NewTask(Box<new_task::NewTask>),
    HandOver(Box<hand_over::HandOverForm>),
    /// Moves the picked cards, or only the card whose menu opened it.
    FileTasks {
        only: Option<String>,
    },
    /// A queued Task's own view: the instruction as it was given, and what its first Run is
    /// started with. A queued Task has no Run to open a record on.
    Queued {
        /// None leaves Task placement to the host.
        card: Option<String>,
        instruction: String,
        installation: String,
        /// The Workflows the Machine has, once they are read.
        workflows: Option<Vec<Startable>>,
        chosen: Option<String>,
        checkout: TextEdit,
        inputs: Vec<offer_form::OfferEntry>,
        why: Option<String>,
        /// Which read of this checkout's Workflows is the one that counts.
        opened: u64,
        read_for: Option<String>,
        /// The Workflow chosen again whenever this checkout's Workflows are read.
        preset: Option<String>,
    },
    /// A Task's raw facts, and its record's where it was opened from one (`run`).
    Details {
        card: Option<String>,
        installation: String,
        machine: String,
        task: String,
        run: Option<String>,
        runs: Option<Result<Option<TaskRunsSuccess>, String>>,
        /// Its Run's record, read for the drawer where no open record is that Run's.
        facts: Option<Box<crate::record::Record>>,
        /// Which opening of the drawer this is; a reply to an earlier one is dropped.
        read: u64,
    },
    Proposal {
        card: String,
        installation: String,
        proposal: Proposal,
        as_of: Option<f64>,
        /// A yes is consent to what was read, so it waits until all of it has been on screen.
        seen: bool,
        shown: [f32; 2],
        end: f32,
    },
    RevertMerge {
        installation: String,
        project: String,
        entry: String,
        mr: String,
        branch: String,
    },
}

/// A card's answer Desktop holds until Undo can no longer take it back.
struct Held {
    key: String,
    /// The questionnaire as it was before the answer, for Undo.
    before: Questionnaire,
    again: Again,
    /// On the window's clock, in milliseconds; set by the first poll that sees it.
    due: Option<f64>,
}

#[derive(Default)]
pub struct Board {
    /// The Flock but its Machines' boards, which are `App::machines`.
    pub flock: Flock,
    /// The card whose record the board opened, by key.
    pub opened: Option<String>,
    pub trouble: Option<Trouble>,
    pub credentials: Option<CredentialsSuccess>,
    pub answering: Answering,
    /// Each question's questionnaire, by `answer_key`.
    pub asking: HashMap<String, Questionnaire>,
    /// A question's typed answer and steering words, by `answer_key` and which.
    pub edits: HashMap<String, TextEdit>,
    /// The keys of the questions the last board showed open; none before the first board.
    on_board: Option<HashSet<String>>,
    sends: u64,
    held: Vec<Held>,
    /// Each read of a queued Task's Workflows, so a late one lands only where it was asked for.
    lookups: u64,
    /// Each read of a card's Check detail, so a late one lands only in the dialog that asked.
    check_reads: u64,
    details_reads: u64,
    details_stop: Option<Stop>,
    pub dialog: Option<Dialog>,
    /// Machines whose host answered that it takes no `task_start`, by installation.
    pub no_task_start: HashSet<String>,
    /// The card whose actions menu is open, by key.
    pub menu: Option<String>,
    /// The cards picked to be filed, by key, in the order they were picked.
    pub filing: Vec<String>,
    pub notices: Vec<Notice>,
    /// The Projects Collie created whose receipt this Desktop has said, as its settings keep them.
    receipts_shown: Option<HashSet<String>>,
    receipts_waiting: std::collections::VecDeque<String>,
    receipts_read: Option<Stop>,
    /// `kssh login` is running from a Machine's callout.
    pub logging_in: bool,
    /// Why the last `kssh login` failed.
    pub login_refused: Option<String>,
    told: usize,
    /// Needs you only: every card that does not need the human is dimmed.
    pub needs_only: bool,
    /// The folds of the Done list that are open, by key.
    pub done_open: std::collections::HashSet<String>,
    /// The board's width, for its columns.
    pub width: f32,
    /// The column width last drawn, so a change of it lands at once rather than springing.
    pub lane: std::cell::Cell<f32>,
    /// How far the columns are scrolled sideways, as their viewport last said.
    pub lanes_x: std::rc::Rc<std::cell::Cell<f32>>,
    /// The control the keyboard last had, and the card and place it was in, as a frame drew it.
    pub focus_seen: std::cell::RefCell<Option<view::FocusSeen>>,
    /// A control to put focus back on once the card it is in shows again.
    pub refocus: Option<String>,
    /// A fixed now for tests, which a timed flock retry never reaches; the wall clock otherwise.
    pub clock: Option<f64>,
    /// Minutes east of UTC, for a test; this computer's own otherwise.
    pub utc_offset: Option<i32>,
    flock_stop: Arc<Mutex<Option<Stop>>>,
    /// The subscription whose values count; a newer one makes an older one's late values moot.
    flock_attempt: Arc<AtomicU64>,
    failures: u32,
    /// Subscriptions the core cut off in a row since the last value.
    renewals: u32,
    credentials_stop: Option<Stop>,
    /// The five seconds the cards' ages were last drawn in.
    ages_drawn: u64,
}

fn subscribe_flock(core: &crate::calls::Core<App>, attempt: u64) -> Stop {
    core.stream_until(
        "flock",
        (),
        move |app: &mut App, item: Result<FlockItem, CallError>| app.flock_heard(attempt, item),
        move |app: &mut App| app.flock_ended(attempt),
    )
}

/// `min(1 s × 2^failures, 60 s)`, as `backoff` in `src/peers-model.ts`.
pub fn backoff(failures: u32) -> f64 {
    (1000.0 * 2f64.powi(failures.min(16) as i32)).min(60_000.0)
}

/// A gesture's request, sent again on every Try again.
pub fn new_request() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    let (a, b) = (h.finish(), {
        h.write_u8(1);
        h.finish()
    });
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 0xffff,
        a & 0xfff,
        0x8000 | (b >> 48 & 0x3fff),
        b & 0xffff_ffff_ffff
    )
}

impl Board {
    pub fn now(&self) -> f64 {
        self.clock.unwrap_or_else(collie_desktop_protocol::epoch_ms)
    }

    /// A card says its ages as times, so the board is drawn again as they move.
    pub fn ages_moved(&mut self, now: f64) -> bool {
        let drawn = (now / 5000.0) as u64;
        let moved = drawn != self.ages_drawn;
        self.ages_drawn = drawn;
        moved
    }
}

/// `as of 14:05`, in this computer's time.
pub fn as_of_said(at: f64, offset_minutes: i32) -> String {
    let minutes = ((at / 60_000.0).floor() as i64 + offset_minutes as i64).rem_euclid(24 * 60);
    format!("as of {:02}:{:02}", minutes / 60, minutes % 60)
}

/// Minutes east of UTC here, read once.
pub fn local_offset() -> i32 {
    static OFFSET: std::sync::OnceLock<i32> = std::sync::OnceLock::new();
    // std has no time zones; `date` says this computer's offset as `+0100`.
    *OFFSET.get_or_init(|| {
        std::process::Command::new("date")
            .arg("+%z")
            .output()
            .ok()
            .and_then(|out| {
                let said = String::from_utf8(out.stdout).ok()?;
                let said = said.trim();
                let sign = if said.starts_with('-') { -1 } else { 1 };
                let digits = said.trim_start_matches(['+', '-']);
                let hours: i32 = digits.get(..2)?.parse().ok()?;
                let minutes: i32 = digits.get(2..4)?.parse().ok()?;
                Some(sign * (hours * 60 + minutes))
            })
            .unwrap_or(0)
    })
}

/// Days from the epoch of a `YYYY-MM-DD` date, as GitLab gives a token's expiry.
fn epoch_day(date: &str) -> Option<i64> {
    let mut parts = date.get(..10)?.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

/// Whether a token expiring on `expires` is due for renewal at `now`: within 14 days.
pub fn renewal_due(expires: Option<&str>, now: f64) -> bool {
    let Some(day) = expires.and_then(epoch_day) else {
        return false;
    };
    ((day as f64 * 86_400_000.0 - now) / 86_400_000.0).floor() < 14.0
}

/// What tells one run of a Check from another; its sentence and timing move within one.
fn invocation(
    check: &collie_desktop_protocol::generated::Check,
) -> (
    &str,
    &collie_desktop_protocol::generated::Pass,
    Option<f64>,
    &str,
    Option<&str>,
    Option<&str>,
) {
    (
        &check.name,
        &check.pass,
        check.round,
        &check.revision,
        check.base.as_deref(),
        check.job.as_deref(),
    )
}

pub fn offer_key(offer: &OffersSuccessItem) -> String {
    match &offer.run {
        Some(run) => format!("{run}:{}", offer.id),
        None => offer.id.clone(),
    }
}

/// An empty field that takes focus when its dialog opens.
fn focused_edit() -> TextEdit {
    let mut edit = TextEdit::new("");
    edit.focused = true;
    edit
}

impl App {
    /// One `flock` item: folded into the Flock, and what the board holds settled against it.
    pub fn apply(&mut self, item: FlockItem) {
        let seen = self.board.focus_seen.borrow().clone();
        let live_before: Vec<(String, bool)> = self
            .machines
            .iter()
            .map(|m| (m.machine.profile.clone(), self.is_live(m)))
            .collect();
        let lost_before: Vec<String> = self.board.flock.lost.keys().map(str::to_string).collect();
        self.pages.machines.heard(&item);
        let was_live = self.record_live();
        let manager = self.scoped_manager().cloned();
        model::apply_item(&mut self.machines, &mut self.board.flock, item);
        let returned: Vec<String> = self
            .machines
            .iter()
            .filter(|m| {
                let profile = &m.machine.profile;
                let was_live = live_before
                    .iter()
                    .any(|(known, live)| known == profile && *live);
                let was_lost = lost_before.contains(profile);
                (self.is_live(m) && !was_live) || (was_lost && !self.board.flock.lost.has(profile))
            })
            .map(|m| m.machine.profile.clone())
            .collect();
        self.pages.settings.catalogues_returned(&returned);
        self.manager_heard(manager);
        if !was_live && self.record_live() {
            self.route_returned();
        }
        self.keep_focus(seen);
        self.settle_task_chats();
        self.settle_answers();
        self.read_credentials();
        let notices = self.board.flock.notices.len();
        let fresh: Vec<String> = self.board.flock.notices[self.board.told.min(notices)..].to_vec();
        for text in fresh {
            self.notify(text, true, None);
        }
        self.board.told = notices;
        self.settle_dialog();
        self.settle_check();
        self.about_heard();
        self.shared_heard();
        self.say_receipts();
        // A record closes when its card leaves the Flock, except a Task's whose Machine is still
        // listed: an archived Task's host still holds its records.
        if let (Some(_), Some(key)) = (&self.open_run, self.board.opened.clone())
            && self.placed_by(&key).is_none()
        {
            let kept = self.record.open.as_ref().is_some_and(|record| {
                record.task.is_some()
                    && self
                        .machines
                        .iter()
                        .any(|m| m.machine.installation == record.installation)
            });
            if kept {
                self.board.opened = None;
            } else {
                self.gesture(Gesture::Close);
            }
        }
    }

    /// Puts focus back on the control a frame last had, where the card it is in has moved.
    fn keep_focus(&mut self, seen: Option<view::FocusSeen>) {
        let Some(seen) = seen else {
            return;
        };
        if self.board.refocus.is_some() {
            return;
        }
        if view::placed_at(self, &seen.card).is_some_and(|at| at != seen.place) {
            self.board.refocus = Some(seen.key);
        }
    }

    /// The board's own subscription to `flock`, tried again after each failure and each end,
    /// folding into what it holds.
    pub fn follow_flock(&mut self) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let attempt = self.board.flock_attempt.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(stop) = self.board.flock_stop.lock().unwrap().take() {
            stop();
        }
        self.ended = None;
        *self.board.flock_stop.lock().unwrap() = Some(subscribe_flock(&core, attempt));
    }

    fn flock_heard(&mut self, attempt: u64, item: Result<FlockItem, CallError>) {
        if self.board.flock_attempt.load(Ordering::SeqCst) != attempt {
            return;
        }
        match item {
            Ok(item) => {
                self.board.trouble = None;
                self.board.failures = 0;
                self.board.renewals = 0;
                self.apply(item);
            }
            Err(error) => {
                let wait = backoff(self.board.failures);
                self.board.failures += 1;
                self.board.trouble = Some(Trouble {
                    said: error.0.trim_end_matches('.').to_string(),
                    attempt: self.board.failures,
                    at: self.board.now() + wait,
                });
                self.follow_flock_after(attempt, wait);
            }
        }
    }

    /// A host restarted under the core ends `flock` quietly, as Desktop's `retrying` takes
    /// it: followed again at once, and after a growing wait while it keeps ending unheard.
    fn flock_ended(&mut self, attempt: u64) {
        if self.board.flock_attempt.load(Ordering::SeqCst) != attempt {
            return;
        }
        let renewals = self.board.renewals;
        self.board.renewals += 1;
        if renewals == 0 {
            self.follow_flock();
        } else {
            self.follow_flock_after(attempt, backoff(renewals));
        }
    }

    fn follow_flock_after(&mut self, attempt: u64, wait: f64) {
        let Some(core) = self.core.clone() else {
            return;
        };
        // A fixed now never reaches the retry's time.
        if self.board.clock.is_some() {
            return;
        }
        let (slot, counter) = (
            self.board.flock_stop.clone(),
            self.board.flock_attempt.clone(),
        );
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(wait as u64));
            // Retry now, or another subscription, came first.
            let next = attempt + 1;
            if counter
                .compare_exchange(attempt, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return;
            }
            *slot.lock().unwrap() = Some(subscribe_flock(&core, next));
        });
    }

    /// Retry now: a new subscription at once, whatever wait is under way.
    pub fn retry_flock(&mut self) {
        self.follow_flock();
    }

    /// Runs `kssh login` on this computer, which opens a browser login; Desktop then retries.
    pub fn kssh_login(&mut self) {
        let Some(core) = &self.core else { return };
        self.board.logging_in = true;
        self.board.login_refused = None;
        core.request(
            "ksshLogin",
            (),
            |app: &mut App, said: Result<String, CallError>| {
                app.board.logging_in = false;
                app.board.login_refused = said.err().map(|why| why.0);
            },
        );
    }

    /// Which credentials Desktop holds, read once the board has a core.
    fn read_credentials(&mut self) {
        if self.board.credentials_stop.is_some() {
            return;
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        self.board.credentials_stop = Some(core.stream(
            "credentials",
            (),
            |app: &mut App, held: Result<CredentialsSuccess, CallError>| {
                if let Ok(held) = held {
                    app.board.credentials = Some(held);
                }
            },
        ));
    }

    /// The date the GitLab token expires on, while it is due for renewal.
    pub fn renew_by(&self) -> Option<String> {
        let expires = self
            .board
            .credentials
            .as_ref()?
            .gitlab
            .as_ref()?
            .expires
            .clone()?;
        renewal_due(Some(&expires), self.board.now()).then_some(expires)
    }

    /// Every card on the board, in its order.
    pub fn placed(&self) -> Vec<Placed<'_>> {
        model::placed(&self.machines)
    }

    pub fn placed_by(&self, key: &str) -> Option<Placed<'_>> {
        self.placed().into_iter().find(|p| p.key == key)
    }

    /// The selected card's key. The chat's chip is the selection (ADR-0012), so a chip whose
    /// card has left the board keeps a key no card has.
    pub fn selected_key(&self) -> Option<String> {
        let about = self.chat.about.as_ref()?;
        Some(
            self.placed_at(&about.machine, &about.task)
                .map(|p| p.key)
                .unwrap_or_else(|| format!("gone:{}:{}", about.machine, about.task)),
        )
    }

    pub fn placed_at(&self, machine: &str, task: &str) -> Option<Placed<'_>> {
        self.placed()
            .into_iter()
            .find(|p| p.machine == machine && p.task.id == task)
    }

    fn page(&self) -> Option<String> {
        self.open_run.as_ref().and(self.board.opened.clone())
    }

    /// Every board gesture, decided by `after_gesture` and applied to the selection and the
    /// open record.
    pub fn gesture(&mut self, done: Gesture) {
        let before = BoardState {
            selected: self.selected_key(),
            page: self.page(),
        };
        let after = clicks::after_gesture(&before, &done);
        match &after.selected {
            None if before.selected.is_some() => self.chat.choose(None),
            None => {}
            // Chosen again even when unchanged, so the chip follows the card's latest Run and name.
            Some(key) => {
                if let Some(card) = self.placed_by(key) {
                    let about = About {
                        machine: card.machine.clone(),
                        task: card.task.id.clone(),
                        run: card.task.run.clone(),
                        name: card.task.name.clone(),
                    };
                    self.chat.choose(Some(about));
                }
            }
        }
        if after.page == before.page {
            return;
        }
        let seen = clicks::seen_on_opening(&before, &after, |key| {
            self.placed_by(key)
                .is_some_and(|p| p.task.unseen == Some(true))
        });
        match after.page {
            None => {
                self.board.opened = None;
                self.back();
            }
            Some(key) => {
                let Some((installation, run, machine, task)) = self.placed_by(&key).map(|p| {
                    (
                        p.installation.to_string(),
                        p.task.run.clone(),
                        p.machine.clone(),
                        p.task.id.clone(),
                    )
                }) else {
                    return;
                };
                if seen && !run.is_empty() {
                    self.act(&installation, json!({"_tag": "Seen", "runId": run}), None);
                }
                self.board.opened = Some(key);
                self.open_placed(installation, run, machine, task);
                if self.nav.page == crate::shell::Page::Unsorted {
                    self.nav.page = crate::shell::Page::Board;
                    self.nav.returns_to = Some(crate::shell::Page::Unsorted);
                }
            }
        }
    }

    pub fn click_card(&mut self, key: &str, double: bool) {
        // WARNING: a scope's Following hides an unfollowed Task, so choosing one shows it rather than nothing.
        let followed = self
            .placed_by(key)
            .is_some_and(|one| one.task.following == Some(true));
        if !followed && self.following() {
            self.toggle_following();
        }
        let as_of = self.placed_by(key).is_some_and(|p| p.as_of.is_some());
        let landed = Landed::Card {
            card: key.into(),
            as_of,
        };
        self.gesture(if double {
            Gesture::DoubleClick(landed)
        } else {
            Gesture::Click(landed)
        });
    }

    /// Opens the Details drawer on the card `key`.
    pub fn open_details(&mut self, key: &str) {
        let Some(p) = self.placed_by(key) else {
            return;
        };
        let (installation, machine, task) = (
            p.installation.to_string(),
            p.machine.clone(),
            p.task.id.clone(),
        );
        let run = Some(p.task.run.clone()).filter(|run| !run.is_empty());
        self.board.menu = None;
        self.show_details(Some(key.to_string()), installation, machine, task, run);
    }

    pub(crate) fn show_details(
        &mut self,
        card: Option<String>,
        installation: String,
        machine: String,
        task: String,
        run: Option<String>,
    ) {
        self.stop_details();
        self.board.details_reads += 1;
        let asked = self.board.details_reads;
        let unread = run.clone().filter(|run| {
            self.record
                .open
                .as_ref()
                .is_none_or(|open| open.run != *run)
        });
        self.board.dialog = Some(Dialog::Details {
            card,
            installation: installation.clone(),
            machine: machine.clone(),
            task: task.clone(),
            run,
            runs: None,
            facts: unread.clone().map(|run| {
                Box::new(crate::record::Record::new(
                    installation.clone(),
                    run,
                    machine,
                    0,
                ))
            }),
            read: asked,
        });
        if let (Some(core), Some(run)) = (self.core.clone(), unread) {
            let payload = json!({"installation": installation, "runId": run});
            self.board.details_stop = Some(core.stream(
                "runDetail",
                payload,
                move |app: &mut App, heard: Result<KeptRecord, CallError>| {
                    if let (
                        Some(Dialog::Details {
                            facts: Some(record),
                            read,
                            ..
                        }),
                        Ok(kept),
                    ) = (&mut app.board.dialog, heard)
                        && *read == asked
                    {
                        record.kept = Some(kept);
                    }
                },
            ));
        }
        if !task.is_empty() {
            self.read_details_runs(installation, task, None, asked);
        }
    }

    /// Ends the drawer's read of its Run's record.
    pub(crate) fn stop_details(&mut self) {
        if let Some(stop) = self.board.details_stop.take() {
            stop();
        }
    }

    /// Reads the Task's Runs a page at a time, newest first, until none older is left.
    fn read_details_runs(
        &mut self,
        installation: String,
        task: String,
        before: Option<String>,
        asked: u64,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let mut payload = json!({"installation": installation, "task": task});
        if let Some(before) = before {
            payload["before"] = json!(before);
        }
        core.request(
            "taskRuns",
            payload,
            move |app: &mut App, read: Result<Option<TaskRunsSuccess>, CallError>| {
                let Some(Dialog::Details {
                    runs, read: open, ..
                }) = &mut app.board.dialog
                else {
                    return;
                };
                if *open != asked {
                    return;
                }
                let more = match (runs.as_mut(), read) {
                    (Some(Ok(Some(had))), Ok(Some(page))) => {
                        let more = !page.runs.is_empty();
                        had.runs.extend(page.runs);
                        had.older = page.older;
                        had.unreadable = page.unreadable.or(had.unreadable.take());
                        more
                    }
                    (_, read) => {
                        *runs = Some(read.map_err(|failed| failed.0));
                        true
                    }
                };
                let next = match runs {
                    Some(Ok(Some(had))) if more && had.older > 0.0 => {
                        had.runs.last().map(|last| last.run.clone())
                    }
                    _ => None,
                };
                if let Some(before) = next {
                    app.read_details_runs(installation, task, Some(before), asked);
                }
            },
        );
    }

    pub fn open_card(&mut self, key: &str) {
        self.gesture(Gesture::Name(key.into()));
    }

    /// Carries one board action to its card's Machine under one request, which Try again sends
    /// again; what came of it is said.
    pub fn act(&mut self, installation: &str, action: Value, request: Option<String>) -> String {
        let request = request.unwrap_or_else(new_request);
        self.send(Again {
            installation: installation.into(),
            action,
            request: request.clone(),
            unsent: None,
            tried: Tried::Plain,
            plan: None,
            undo: None,
        });
        request
    }

    /// Acts as `act` does, and offers `undo` on the toast once the action has gone well.
    pub fn act_undoable(&mut self, installation: &str, action: Value, undo: Value) {
        self.send(Again {
            installation: installation.into(),
            action,
            request: new_request(),
            unsent: None,
            tried: Tried::Plain,
            plan: None,
            undo: Some(undo),
        });
    }

    /// Why a Machine's board cannot take an action now, if it cannot: a saved board, whose time
    /// is read again each try so a Machine that is back is sent to.
    fn unsent_of(&self, installation: &str) -> Option<String> {
        let as_of = self
            .machines
            .iter()
            .find(|shown| shown.machine.installation == installation)
            .and_then(|shown| shown.as_of);
        as_of.map(|at| {
            format!(
                "its board is a saved one, {}",
                as_of_said(at, self.offset())
            )
        })
    }

    /// The filings one Machine's share of a selection carries: every entry names the same
    /// destination, because a Project that belongs to another Machine is resolved at its owner.
    fn filings_of(&self, plan: &FilePlan) -> Value {
        let filings: Vec<Value> = plan
            .picks
            .iter()
            .map(|pick| {
                // WARNING: the membership the operator saw, so a move made since loses rather than undoing it.
                let mut filing = json!({ "task": pick.task });
                if let Some(target) = &plan.target {
                    filing["project"] =
                        json!({ "installation": target.installation, "id": target.id });
                }
                if let Some(expected) = pick.expected {
                    filing["expected"] = json!(expected);
                }
                filing
            })
            .collect();
        json!({ "_tag": "TaskFile", "filings": filings })
    }

    /// A refused filing in names: each Task another move reached first says where it went.
    fn filing_lost(&self, installation: &str, said: &str) -> String {
        let named = |task: &str, project: &str| {
            let task = self
                .placed_at_installation(installation, task)
                .unwrap_or_else(|| task.to_string());
            let project = if project == "no Project" {
                "Unsorted".to_string()
            } else {
                self.machines
                    .iter()
                    .flat_map(|shown| &shown.projects)
                    .find(|one| one.id == project)
                    .map_or_else(|| project.to_string(), |one| one.name.clone())
            };
            format!("“{task}” was moved to {project} first, so it stays there.")
        };
        said.split("; ")
            .map(|part| {
                part.split_once(": stale, in ")
                    .and_then(|(task, rest)| {
                        rest.rsplit_once(" at membership ")
                            .map(|(project, _)| named(task, project))
                    })
                    .unwrap_or_else(|| part.to_string())
            })
            .collect::<Vec<_>>()
            .join(" ")
    }
    fn placed_at_installation(&self, installation: &str, task: &str) -> Option<String> {
        self.placed_by(&model::card_key(installation, task))
            .map(|card| card.task.name.clone())
    }

    pub(crate) fn offset(&self) -> i32 {
        self.board.utc_offset.unwrap_or_else(local_offset)
    }

    fn send(&mut self, again: Again) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let mut again = again;
        // WARNING: both are decided at the moment of sending, so Try again follows a Machine that
        // has come back rather than the board it had when it was first asked.
        again.unsent = self.unsent_of(&again.installation);
        if let Some(plan) = &again.plan {
            again.action = self.filings_of(plan);
        }
        self.tried(&again.tried, &again.request, None);
        if again.action["_tag"] == "ManagerSet"
            && let Some(id) = again.action["project"].as_str()
        {
            self.pages.manager.saving.insert(
                again.request.clone(),
                model::Scope {
                    installation: again.installation.clone(),
                    id: id.into(),
                },
            );
        }
        let mut payload = json!({
            "installation": again.installation,
            "action": again.action,
            "request": again.request,
        });
        if let Some(unsent) = &again.unsent {
            payload["unsent"] = Value::String(unsent.clone());
        }
        core.request_refusable(
            "act",
            payload,
            move |app: &mut App, answer: Result<String, Failure>| app.acted(again, answer),
        );
    }

    /// What came of an act is said; a host's refusal gets no Try again, since the same
    /// request would be refused again.
    fn acted(&mut self, again: Again, answer: Result<String, Failure>) {
        let saved = self.pages.manager.saving.remove(&again.request);
        match answer {
            Ok(said) => {
                self.tried(&again.tried, &again.request, Some(Ok(())));
                let tag = again.action["_tag"].as_str().unwrap_or_default();
                if tag == "ProjectCreate" {
                    self.new_project_answered(&again.request, Ok(&said));
                }
                if tag == "ManagerTell" {
                    self.manager_told(&again.request, &again.action, true);
                }
                let refreshed_merge = if tag == "ManagerUndo" {
                    let project = again.action["project"].as_str();
                    let entry = again.action["entry"].as_str();
                    self.refresh_merge_entry(&again.installation, project, entry)
                } else {
                    false
                };
                let undo_for_loaded_manager = tag == "ManagerUndo"
                    && !refreshed_merge
                    && self.pages.manager.project.as_ref().is_some_and(|scope| {
                        scope.installation == again.installation
                            && again.action["project"].as_str() == Some(scope.id.as_str())
                    });
                if (saved.is_some() && saved == self.nav.scope)
                    || undo_for_loaded_manager
                    || (tag.starts_with("Manager") && self.nav.page == crate::shell::Page::Manager)
                {
                    crate::pages::manager::Manager::read(self);
                }
                let said = if tag == "ProjectArchive" {
                    format!("{said} Its open Tasks stay on the board and keep running.")
                } else if tag == "ProjectCreate" && again.action.get("suggestion").is_some() {
                    self.created_from_suggestion(&again.installation, &again.action, &said)
                } else if again.plan.is_some() {
                    self.filing_lost(&again.installation, &said)
                } else {
                    said
                };
                let id = self.notify(said, true, None);
                let undo = again.undo.clone().map(|action| Again {
                    installation: again.installation.clone(),
                    action,
                    request: new_request(),
                    unsent: None,
                    tried: Tried::Plain,
                    plan: None,
                    undo: None,
                });
                if let Some(notice) = self.board.notices.iter_mut().find(|n| n.id == id) {
                    notice.undo = undo.into_iter().collect();
                }
                let archived = Some(crate::shell::Page::Archived);
                if (Some(self.nav.page) == archived || self.nav.returns_to == archived)
                    && matches!(tag, "TaskArchive" | "TaskRestore")
                {
                    self.read_archived();
                }
            }
            Err(failed) => {
                self.tried(&again.tried, &again.request, Some(Err(failed.clone())));
                if again.action["_tag"] == "ManagerTell" {
                    self.manager_told(&again.request, &again.action, false);
                }
                if again.action["_tag"] == "ProjectCreate"
                    && self.new_project_answered(&again.request, Err(&failed))
                {
                    return;
                }
                let said = if again.plan.is_some() {
                    self.filing_lost(&again.installation, &failed.said)
                } else {
                    failed.said.clone()
                };
                let again = (!failed.refused).then_some(again);
                self.notify(said, false, again);
            }
        }
    }

    fn tried(&mut self, tried: &Tried, request: &str, done: Option<Result<(), Failure>>) {
        let Tried::Question {
            installation,
            question,
            send,
        } = tried
        else {
            return;
        };
        let key = answer_key(installation, &question.run, &question.id);
        if let Some(send) = send {
            self.board
                .answering
                .tried(&key, *send, done.as_ref().map(Result::is_ok));
        }
        let event = match done {
            None => Event::Trying(request.into()),
            Some(outcome) => Event::Replied {
                request: request.into(),
                outcome: outcome.map_err(|failed| (failed.refused, failed.said)),
            },
        };
        let mut asked = self.questionnaire_of(installation, question);
        let was_settled = asked.view().settled;
        asked.step(event);
        let settled = asked.view().settled;
        self.board.asking.insert(key, asked);
        self.sitting_sees();
        if settled && !was_settled {
            self.sitting_answered();
        }
    }

    pub(crate) fn warn(&mut self, title: String) {
        self.notify(title, false, None);
    }

    fn notify(&mut self, title: String, ok: bool, again: Option<Again>) -> u64 {
        // What went well is said once; the next news takes its place.
        self.board.notices.retain(|n| !n.ok || n.receipt);
        self.push_notice(title, None, ok, again, Vec::new(), false)
    }

    fn push_notice(
        &mut self,
        title: String,
        detail: Option<String>,
        ok: bool,
        again: Option<Again>,
        undo: Vec<Again>,
        receipt: bool,
    ) -> u64 {
        let id = self.board.notices.iter().map(|n| n.id).max().unwrap_or(0) + 1;
        self.board.notices.push(Notice {
            id,
            title,
            detail,
            ok,
            again,
            undo,
            receipt,
            shown: Default::default(),
        });
        // WARNING: a notice with something to try again is kept until it is tried or dismissed.
        let mut excess = self
            .board
            .notices
            .iter()
            .filter(|n| !n.receipt)
            .count()
            .saturating_sub(3);
        self.board.notices.retain(|n| {
            if excess > 0 && n.again.is_none() && !n.receipt {
                excess -= 1;
                false
            } else {
                true
            }
        });
        id
    }

    pub fn dismiss(&mut self, id: u64) {
        self.board.notices.retain(|n| n.id != id);
        self.draw_receipts();
    }

    pub fn try_again(&mut self, id: u64) {
        let Some(at) = self.board.notices.iter().position(|n| n.id == id) else {
            return;
        };
        let notice = self.board.notices.remove(at);
        if let Some(again) = notice.again {
            self.manager_retold(&again.request);
            self.send(again);
        }
    }

    pub fn undo(&mut self, id: u64) {
        let Some(at) = self.board.notices.iter().position(|n| n.id == id) else {
            return;
        };
        for undo in self.board.notices.remove(at).undo {
            self.send(undo);
        }
        self.draw_receipts();
    }

    pub fn open_queued(&mut self, key: &str) {
        let Some(card) = self.placed_by(key) else {
            return;
        };
        let installation = card.installation.to_string();
        let instruction = card.task.sentence.clone();
        let mut checkout = TextEdit::new(PROJECTS_ROOT_OPTION);
        checkout.focused = false;
        self.board.dialog = Some(Dialog::Queued {
            card: Some(key.into()),
            instruction,
            installation,
            workflows: None,
            chosen: None,
            checkout,
            inputs: Vec::new(),
            why: None,
            opened: 0,
            read_for: None,
            preset: None,
        });
        self.read_workflows();
    }

    pub fn start_workflow(&mut self, installation: &str, workflow: &str) {
        let mut checkout = TextEdit::new(PROJECTS_ROOT_OPTION);
        checkout.focused = false;
        self.board.dialog = Some(Dialog::Queued {
            card: None,
            instruction: String::new(),
            installation: installation.into(),
            workflows: None,
            chosen: None,
            checkout,
            inputs: Vec::new(),
            why: None,
            opened: 0,
            read_for: None,
            preset: Some(workflow.into()),
        });
        self.read_workflows();
    }

    fn read_workflows(&mut self) {
        let Some(Dialog::Queued {
            installation,
            checkout,
            ..
        }) = &self.board.dialog
        else {
            return;
        };
        let installation = installation.clone();
        let named = checkout.text.trim().to_string();
        let Some(core) = self.core.clone() else {
            return;
        };
        self.board.lookups += 1;
        let asked = self.board.lookups;
        if let Some(Dialog::Queued {
            opened,
            workflows,
            chosen,
            inputs,
            why,
            read_for,
            ..
        }) = &mut self.board.dialog
        {
            *opened = asked;
            *workflows = None;
            *chosen = None;
            inputs.clear();
            *why = None;
            *read_for = Some(named.clone());
        }
        core.request(
            "workflows",
            json!({ "installation": installation, "project": named }),
            move |app: &mut App, read: Result<Vec<WorkflowsSuccessItem>, CallError>| {
                let Some(Dialog::Queued {
                    opened,
                    workflows,
                    why,
                    preset,
                    ..
                }) = &mut app.board.dialog
                else {
                    return;
                };
                if *opened != asked {
                    return;
                }
                let preset = preset.clone();
                match read {
                    Ok(wanted) => {
                        let startable: Vec<Startable> = wanted
                            .into_iter()
                            .map(|one| Startable {
                                id: one.id,
                                title: one.title,
                                arguments: arguments_of(one.inputs),
                            })
                            .collect();
                        if startable.is_empty() {
                            *why = Some(format!("{named} has no Workflow to start"));
                        }
                        let offered = preset.filter(|id| startable.iter().any(|one| one.id == *id));
                        *workflows = Some(startable);
                        if let Some(id) = offered {
                            app.choose_workflow(&id);
                        }
                    }
                    Err(failed) => *why = Some(failed.0),
                }
            },
        );
    }

    pub fn checkout_changed(&mut self) {
        let Some(Dialog::Queued {
            checkout, read_for, ..
        }) = &self.board.dialog
        else {
            return;
        };
        if read_for.as_deref() == Some(checkout.text.trim()) {
            return;
        }
        self.read_workflows();
    }

    pub fn choose_workflow(&mut self, id: &str) {
        let Some(Dialog::Queued {
            workflows,
            chosen,
            inputs,
            instruction,
            ..
        }) = &mut self.board.dialog
        else {
            return;
        };
        *chosen = Some(id.to_string());
        let arguments = workflows
            .as_ref()
            .and_then(|all| all.iter().find(|one| one.id == id))
            .map(|one| one.arguments.clone());
        let mut fresh = offer_form::entries_for(arguments.as_ref());
        let only = fresh.iter().filter(|e| e.field.required).count() == 1;
        for entry in &mut fresh {
            entry.edit.focused = false;
            if let Some(typed) = inputs.iter().find(|one| one.field.name == entry.field.name) {
                entry.edit.text = typed.edit.text.clone();
                entry.keep_choice_from(typed);
            } else if matches!(
                entry.field.control,
                offer_form::Control::Text | offer_form::Control::NumberOrText { .. }
            ) && (entry.field.name == "goal" || (only && entry.field.required))
            {
                // WARNING: what a Task is was said once, so its goal — or a Workflow's only required Input — is the instruction.
                entry.edit.text = instruction.clone();
            }
        }
        *inputs = fresh;
    }

    pub fn start_queued(&mut self) {
        let Some(Dialog::Queued {
            card,
            installation,
            workflows,
            chosen,
            checkout,
            inputs,
            why,
            ..
        }) = &mut self.board.dialog
        else {
            return;
        };
        let Some(workflow) = chosen.clone() else {
            *why = Some("Choose a Workflow first".into());
            return;
        };
        let checkout = checkout.text.trim().to_string();
        if checkout.is_empty() {
            *why = Some("Name the checkout the Run starts in".into());
            return;
        }
        let arguments = workflows
            .as_ref()
            .and_then(|all| all.iter().find(|one| one.id == workflow))
            .map(|one| one.arguments.clone());
        let Some(Value::Object(mut asked)) = offer_form::read_form(arguments.as_ref(), inputs)
        else {
            *why = inputs.iter().find_map(|entry| entry.error.clone());
            return;
        };
        for entry in inputs.iter() {
            if matches!(
                entry.field.control,
                offer_form::Control::NumberOrText { .. }
            ) && let Some(number @ Value::Number(_)) = asked.get_mut(&entry.field.name)
            {
                *number = Value::String(entry.edit.text.clone());
            }
        }
        let (card, installation) = (card.clone(), installation.clone());
        let task = match &card {
            Some(card) => match self.placed_by(card) {
                Some(one) => Some(one.task.id.clone()),
                None => return,
            },
            None => None,
        };
        self.board.dialog = None;
        let mut input = json!({ "workspace": checkout });
        for (name, value) in asked {
            input[name] = match value {
                text @ Value::String(_) => text,
                other => Value::String(other.to_string()),
            };
        }
        let mut action = json!({
            "_tag": "Start",
            "workflow": workflow,
            "input": input,
        });
        if let Some(task) = task {
            action["task"] = json!(task);
        }
        self.act(&installation, action, None);
    }

    /// A card's action, as this board does it.
    pub fn do_action(&mut self, key: &str, action: &CardAction) {
        self.board.menu = None;
        let Some(card) = self.placed_by(key) else {
            return;
        };
        let installation = card.installation.to_string();
        let (run, name, as_of, unseen, task) = (
            card.task.run.clone(),
            card.task.name.clone(),
            card.as_of,
            card.task.unseen == Some(true),
            card.task.id.clone(),
        );
        match action {
            CardAction::OpenTask => self.open_card(key),
            CardAction::HandToCollie => self.open_hand_over(key),
            // The chat sits beside its Task, so going back brings the board's own.
            CardAction::ChatAboutTask => {
                self.open_card(key);
                self.chat_about_task();
            }
            CardAction::GoToTab => {
                if as_of.is_none() {
                    self.open_card_at_pane(key);
                }
            }
            CardAction::CheckOutput => {
                self.board.dialog = Some(Dialog::Check {
                    card: key.into(),
                    detail: None,
                    read: 0,
                    read_for: None,
                });
                self.settle_check();
            }
            CardAction::Attach => {
                self.attach_to(key);
                if let Some(pick) = &self.chat.pick {
                    pick();
                }
            }
            CardAction::Steer => {
                self.board.dialog = Some(Dialog::Words {
                    card: key.into(),
                    kind: Words::Steer,
                    installation,
                    run,
                    title: format!("What should {name} do?"),
                    edit: focused_edit(),
                    as_of,
                })
            }
            CardAction::FollowUp => {
                self.board.dialog = Some(Dialog::Words {
                    card: key.into(),
                    kind: Words::FollowUp,
                    installation,
                    run,
                    title: format!("What still needs doing on {name}?"),
                    edit: focused_edit(),
                    as_of,
                })
            }
            CardAction::OpenMr { mr, .. } => {
                if let Some(url) = mr.url() {
                    self.open_link(url);
                }
            }
            CardAction::ApproveMr { url, .. } => {
                self.open_link(url.clone());
            }
            // An offer of another Run of the Task is that Run's to make.
            CardAction::Offer(offer) => {
                let run = offer.run.clone().unwrap_or(run);
                self.open_offers(key, installation, run, as_of, Some(offer.id.clone()))
            }
            CardAction::Offers => self.open_offers(key, installation, run, as_of, None),
            CardAction::ReleaseSet => {
                if as_of.is_none()
                    && let Some(set) = card.task.release_set.clone()
                {
                    self.board.dialog = Some(Dialog::ReleaseSet {
                        card: key.into(),
                        set,
                        selected: HashSet::new(),
                    });
                }
            }
            CardAction::Resume => {
                self.act(&installation, json!({"_tag": "Resume", "runId": run}), None);
            }
            CardAction::Hold { set } => {
                self.act(
                    &installation,
                    json!({"_tag": "Control", "runId": run, "control": "hold", "set": set}),
                    None,
                );
            }
            CardAction::Stop => {
                self.act(
                    &installation,
                    json!({"_tag": "Control", "runId": run, "control": "stop", "set": true}),
                    None,
                );
            }
            CardAction::Dispose {
                disposition: Disposition::Superseded,
                r#ref,
                ..
            } if task != run => {
                self.supersede_from_card(key, installation, task, run, r#ref.clone())
            }
            CardAction::Dispose {
                disposition, r#ref, ..
            } => {
                self.act(
                    &installation,
                    json!({"_tag": "Dispose", "runId": run, "kind": disposition.said(), "ref": r#ref}),
                    None,
                );
            }
            CardAction::Acknowledge => {
                if unseen {
                    self.act(&installation, json!({"_tag": "Seen", "runId": run}), None);
                }
            }
            CardAction::Archive => {
                let task = self.placed_by(key).map(|card| card.task.id.clone());
                if let Some(task) = task {
                    self.act_undoable(
                        &installation,
                        json!({"_tag": "TaskArchive", "task": task}),
                        json!({"_tag": "TaskRestore", "task": task}),
                    );
                }
            }
        }
    }

    /// A card's Superseded opens the Task's Flow with "Mark superseded by…" for its Run where
    /// the Task has a later one, and otherwise records it naming `fallback`, as it always has.
    fn supersede_from_card(
        &mut self,
        key: &str,
        installation: String,
        task: String,
        run: String,
        fallback: String,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let key = key.to_string();
        core.request(
            "taskRuns",
            json!({"installation": installation, "task": task}),
            move |app: &mut App, read: Result<Option<TaskRunsSuccess>, CallError>| match read {
                Ok(Some(read)) if !crate::record::runs::later_runs(&read, &run).is_empty() => {
                    app.open_card(&key);
                    app.show_tab("flow");
                    if let Some(record) = app.record.open.as_mut().filter(|r| r.run == run) {
                        record.runs = Some(Ok(Some(read)));
                    }
                    app.mark_superseded(run);
                }
                _ => {
                    app.act(
                        &installation,
                        json!({"_tag": "Dispose", "runId": run, "kind": "superseded", "ref": fallback}),
                        None,
                    );
                }
            },
        );
    }

    /// Attaching is the chat's: the card becomes its chip and the chat opens, for the files
    /// its dialog picks.
    pub fn attach_to(&mut self, key: &str) {
        if self.selected_key().as_deref() != Some(key) {
            self.gesture(Gesture::Click(Landed::Card {
                card: key.into(),
                as_of: true,
            }));
        }
        self.nav.chat.set_open(true);
    }

    /// Why a Machine's route is not live, by herdr profile; none while it is.
    pub fn lost_of(&self, profile: &str) -> Option<&LostState> {
        self.board.flock.lost.get(profile).map(|lost| &lost.state)
    }

    /// Whether a Machine is live: its route reached and its board its own, not a saved one.
    pub fn is_live(&self, shown: &Shown) -> bool {
        self.lost_of(&shown.machine.profile).is_none() && shown.as_of.is_none()
    }

    pub fn open_link(&mut self, url: String) {
        if let Some(core) = &self.core {
            core.request(
                "openLink",
                json!({ "url": url }),
                |_: &mut App, _: Result<Value, CallError>| {},
            );
        }
    }

    /// Another invocation's tail is not shown while the card's detail is read again.
    fn settle_check(&mut self) {
        let Some(Dialog::Check { card, read_for, .. }) = &self.board.dialog else {
            return;
        };
        let Some(placed) = self.placed_by(card) else {
            return;
        };
        let check = placed.task.check.clone().flatten();
        if check
            .as_ref()
            .is_none_or(|check| check.last_lines.is_some())
            || *read_for == check
        {
            return;
        }
        let (installation, task) = (placed.installation.to_string(), placed.task.id.clone());
        self.board.check_reads += 1;
        let asked = self.board.check_reads;
        if let Some(Dialog::Check {
            read,
            read_for,
            detail,
            ..
        }) = &mut self.board.dialog
        {
            if read_for.as_ref().map(invocation) != check.as_ref().map(invocation) {
                *detail = None;
            }
            *read = asked;
            *read_for = check;
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        core.request(
            "cardDetail",
            json!({"installation": installation, "task": task}),
            move |app: &mut App, got: Result<Option<CardDetailSuccess>, CallError>| match got {
                Ok(got) => {
                    if let Some(Dialog::Check { detail, read, .. }) = &mut app.board.dialog
                        && *read == asked
                    {
                        *detail = got.and_then(|got| got.check);
                    }
                }
                Err(failed) => {
                    app.notify(failed.0, false, None);
                }
            },
        );
    }

    /// Asks the Run what it offers now: its module's decision at this moment, not the card's.
    fn open_offers(
        &mut self,
        card: &str,
        installation: String,
        run: String,
        as_of: Option<f64>,
        chosen: Option<String>,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let payload = json!({"installation": installation, "runId": run});
        let heads = self
            .placed_by(card)
            .into_iter()
            .flat_map(|one| one.task.mrs.iter().flatten())
            .filter(|mr| mr.ready)
            .filter_map(|mr| Some((mr.run.clone(), mr.head.clone()?)))
            .collect();
        self.board.dialog = Some(Dialog::Offers {
            card: card.into(),
            installation,
            run,
            heads,
            as_of,
            chosen,
            offers: None,
            picked: None,
            fields: Vec::new(),
        });
        core.request(
            "offers",
            payload,
            |app: &mut App, offers: Result<Vec<OffersSuccessItem>, CallError>| match offers {
                Ok(offers) => app.offers_read(offers),
                Err(failed) => {
                    app.board.dialog = None;
                    app.notify(failed.0, false, None);
                }
            },
        );
    }

    fn release_selected(&mut self) {
        let Some(Dialog::ReleaseSet {
            card,
            set,
            selected,
        }) = &self.board.dialog
        else {
            return;
        };
        let Some(placed) = self.placed_by(card) else {
            return;
        };
        if placed.as_of.is_some() || placed.task.release_set.as_ref() != Some(set) {
            return;
        }
        let mut members = set
            .members
            .iter()
            .enumerate()
            .filter_map(|(at, member)| selected.contains(&at).then_some(member));
        let Some(first) = members.next() else { return };
        let mut action =
            json!({"_tag": "Invoke", "runId": first.run, "offer": first.offer, "input": {}});
        if selected.len() == 1 {
            action["head"] = json!(first.head);
        } else {
            let reviewed: serde_json::Map<String, Value> = std::iter::once(first)
                .chain(members)
                .map(|one| (one.mr.clone(), json!(one.head)))
                .collect();
            action["reviewed"] = Value::Object(reviewed);
        }
        let installation = placed.installation.to_string();
        self.board.dialog = None;
        self.act(&installation, action, None);
    }

    fn offers_read(&mut self, mut read: Vec<OffersSuccessItem>) {
        let Some(Dialog::Offers {
            offers,
            chosen,
            heads,
            run,
            ..
        }) = &mut self.board.dialog
        else {
            return;
        };
        read.retain(|offer| {
            offer.ships.is_none()
                || offer.unavailable.is_some()
                || heads.contains_key(offer.run.as_ref().unwrap_or(run))
        });
        let named = chosen
            .as_ref()
            .and_then(|chosen| read.iter().find(|o| &offer_key(o) == chosen).cloned());
        *offers = Some(read);
        if let Some(named) = named {
            self.pick_offer(named);
        }
    }

    /// Why an offer cannot be made now, or none.
    pub fn refusal(&self, unavailable: Option<&str>, as_of: Option<f64>) -> Option<String> {
        unavailable.map(String::from).or_else(|| {
            as_of.map(|at| {
                format!(
                    "Not current: showing what it last said, {}",
                    as_of_said(at, self.offset())
                )
            })
        })
    }

    pub fn pick_offer(&mut self, offer: OffersSuccessItem) {
        if offer.selects.is_some()
            && let Some(Dialog::Offers {
                card,
                installation,
                run,
                ..
            }) = &self.board.dialog
            && let Some(placed) = self.placed_by(card)
        {
            let machine = placed.machine.clone();
            let installation = installation.clone();
            let run = offer.run.unwrap_or_else(|| run.clone());
            self.board.dialog = None;
            self.open_record(installation, run, machine, Some("review"));
            return;
        }
        let at_once = !offer_form::asks_before_taking(&offer);
        if let Some(Dialog::Offers { picked, fields, .. }) = &mut self.board.dialog {
            *fields = offer_form::entries_for(offer.arguments.as_ref());
            *picked = Some(offer);
        }
        if at_once {
            self.make_offer();
        }
    }

    pub fn make_offer(&mut self) {
        let Some(Dialog::Offers {
            as_of,
            picked: Some(offer),
            ..
        }) = &self.board.dialog
        else {
            return;
        };
        if self.refusal(offer.unavailable.as_deref(), *as_of).is_some() {
            return;
        }
        let Some(Dialog::Offers {
            installation,
            run,
            heads,
            picked: Some(offer),
            fields,
            ..
        }) = &mut self.board.dialog
        else {
            return;
        };
        let Some(input) = offer_form::read_form(offer.arguments.as_ref(), fields) else {
            return;
        };
        let owner = offer.run.as_ref().unwrap_or(run);
        let mut action = json!({
            "_tag": "Invoke",
            "runId": owner,
            "offer": offer.id,
            "input": input,
        });
        if offer.pins_head == Some(true)
            && let Some(head) = heads.get(owner)
        {
            action["head"] = json!(head);
        }
        let installation = installation.clone();
        self.board.dialog = None;
        self.act(&installation, action, None);
    }

    /// Sends a Steer's or a Follow-up's words, once there are some.
    /// Stars or unstars a Project, or archives and restores it, on the Machine that owns it.
    pub fn change_project(&mut self, installation: String, project: String, change: &str) {
        let action = |tag: &str| json!({"_tag": tag, "project": project});
        match change {
            "star" => {
                self.act(&installation, action("ProjectStar"), None);
            }
            "unstar" => {
                self.act(&installation, action("ProjectUnstar"), None);
            }
            "archive" => self.act_undoable(
                &installation,
                action("ProjectArchive"),
                action("ProjectRestore"),
            ),
            _ => self.act_undoable(
                &installation,
                action("ProjectRestore"),
                action("ProjectArchive"),
            ),
        };
    }
    pub fn follow_task(&mut self, installation: String, task: String, following: bool) {
        let tag = if following {
            "TaskFollow"
        } else {
            "TaskUnfollow"
        };
        self.act(&installation, json!({"_tag": tag, "task": task}), None);
    }
    /// Picks a card to be filed, or unpicks it; a card on a saved board can be picked too, since
    /// picking asks no host for anything.
    pub fn select_for_filing(&mut self, key: &str) {
        self.board.menu = None;
        if let Some(at) = self.board.filing.iter().position(|picked| picked == key) {
            self.board.filing.remove(at);
            return;
        }
        if self.placed_by(key).is_some() {
            self.board.filing.push(key.into());
        }
    }
    pub fn picking(&self) -> usize {
        self.board
            .filing
            .iter()
            .filter(|key| self.placed_by(key).is_some())
            .count()
    }
    pub fn picked_for_filing(&self, key: &str) -> bool {
        self.board.filing.iter().any(|picked| picked == key)
    }
    pub fn clear_filing(&mut self) {
        self.board.filing.clear();
    }
    pub fn file_tasks(&mut self) {
        if self.picking() == 0 {
            return;
        }
        self.board.dialog = Some(Dialog::FileTasks { only: None });
    }
    /// Opens Move to Project for the one card `key`, whatever else is picked.
    pub fn move_card(&mut self, key: &str) {
        self.board.menu = None;
        if self.placed_by(key).is_some() {
            self.board.dialog = Some(Dialog::FileTasks {
                only: Some(key.into()),
            });
        }
    }
    /// A card dropped on a sidebar row: filed there, unless it is there already.
    pub fn drop_card(&mut self, key: &str, target: Option<Target>) {
        let Some(card) = self.placed_by(key) else {
            return;
        };
        let now = card.task.project_id.clone().flatten();
        let same = match (&now, &target) {
            (None, None) => true,
            (Some(now), Some(to)) => now.installation == to.installation && now.id == to.id,
            _ => false,
        };
        if !same {
            self.file_cards(&[key.to_string()], target);
        }
    }
    pub fn unsorted_count(&self) -> usize {
        model::unsorted(&self.machines).len()
    }
    /// The Projects a pick may be filed into: the live ones starred first, as the sidebar lists
    /// them, and no archived one, which has to be restored before it takes work.
    pub fn filing_targets(&self) -> Vec<Target> {
        model::project_rows(&self.machines)
            .0
            .into_iter()
            .map(|row| Target {
                installation: row.installation.to_string(),
                id: row.project.id.clone(),
                name: row.project.name.clone(),
            })
            .collect()
    }
    /// Files each picked card with the Machine that owns it, one action each, so that a Machine
    /// which cannot take it now is tried again on its own.
    pub fn file_into(&mut self, target: Option<Target>) {
        let keys = match &self.board.dialog {
            Some(Dialog::FileTasks { only: Some(key) }) => vec![key.clone()],
            _ => {
                let keys = self.board.filing.clone();
                self.board.filing.clear();
                keys
            }
        };
        self.board.dialog = None;
        self.file_cards(&keys, target);
    }
    fn file_cards(&mut self, keys: &[String], target: Option<Target>) {
        let mut groups: Vec<(String, Vec<Pick>)> = Vec::new();
        for card in model::placed(&self.machines) {
            if !keys.contains(&card.key) {
                continue;
            }
            let installation = card.installation.to_string();
            let pick = Pick {
                task: card.task.id.clone(),
                expected: card.task.membership_seq,
            };
            match groups.iter_mut().find(|(owner, _)| *owner == installation) {
                Some((_, picks)) => picks.push(pick),
                None => groups.push((installation, vec![pick])),
            }
        }
        for (installation, picks) in groups {
            let plan = FilePlan {
                picks,
                target: target.clone(),
            };
            self.send(Again {
                installation,
                action: Value::Null,
                request: new_request(),
                unsent: None,
                tried: Tried::Plain,
                plan: Some(plan),
                undo: None,
            });
        }
    }
    pub fn send_words(&mut self) {
        let Some(Dialog::Words {
            kind,
            installation,
            run,
            edit,
            ..
        }) = &self.board.dialog
        else {
            return;
        };
        let text = edit.text.trim().to_string();
        if text.is_empty() {
            return;
        }
        let tag = match kind {
            Words::Steer => "Steer",
            Words::FollowUp => "FollowUp",
        };
        let action = json!({"_tag": tag, "runId": run, "text": text});
        let installation = installation.clone();
        self.board.dialog = None;
        self.act(&installation, action, None);
    }

    pub fn confirm_revert_merge(&mut self) {
        let Some(Dialog::RevertMerge {
            installation,
            project,
            entry,
            ..
        }) = self.board.dialog.take()
        else {
            return;
        };
        self.act(
            &installation,
            json!({ "_tag": "ManagerUndo", "project": project, "entry": entry }),
            None,
        );
    }

    pub fn review(&mut self, key: &str) {
        let Some(card) = self.placed_by(key) else {
            return;
        };
        let Some(collie_desktop_protocol::generated::Decision::Proposal(proposal)) =
            card.task.decision.clone()
        else {
            return;
        };
        self.board.dialog = Some(Dialog::Proposal {
            card: key.into(),
            installation: card.installation.to_string(),
            proposal,
            as_of: card.as_of,
            seen: false,
            shown: [0.0, 0.0],
            end: f32::MAX,
        });
    }

    /// Where the proposal's text is shown, and where its end is: read to the end, it is seen.
    /// Whether this made the proposal read to its end.
    pub fn proposal_drawn(&mut self, shown: Option<[f32; 2]>, end: Option<f32>) -> bool {
        if let Some(Dialog::Proposal {
            seen,
            shown: at,
            end: last,
            ..
        }) = &mut self.board.dialog
        {
            if let Some(shown) = shown {
                *at = shown;
            }
            if let Some(end) = end {
                *last = end;
            }
            if !*seen && at[1] > 0.0 && *last <= at[0] + at[1] + 2.0 {
                *seen = true;
                return true;
            }
        }
        false
    }

    /// Confirm (`yes`) or Decline what was read, not whatever the card holds by now.
    pub fn decide(&mut self, yes: bool) {
        let Some(Dialog::Proposal { seen, .. }) = &self.board.dialog else {
            return;
        };
        if yes && !seen {
            return;
        }
        let Some(Dialog::Proposal {
            installation,
            proposal,
            ..
        }) = self.board.dialog.take()
        else {
            return;
        };
        let tag = if yes { "Confirm" } else { "Decline" };
        self.act(
            &installation,
            json!({"_tag": tag, "proposal": proposal.id, "hash": proposal.hash}),
            None,
        );
    }

    /// A dialog whose card has left the board closes, and a proposal's follows its card: a new
    /// one is read from the start, and one decided elsewhere is no longer asked.
    fn settle_dialog(&mut self) {
        if self.dialog_project_archived() {
            self.board.dialog = None;
            return;
        }
        let card = match &self.board.dialog {
            Some(
                Dialog::Words { card, .. }
                | Dialog::Offers { card, .. }
                | Dialog::ReleaseSet { card, .. }
                | Dialog::Proposal { card, .. }
                | Dialog::Check { card, .. },
            ) => card.clone(),
            _ => return,
        };
        let Some(placed) = self.placed_by(&card) else {
            self.board.dialog = None;
            return;
        };
        if let Some(Dialog::ReleaseSet { set, .. }) = &self.board.dialog
            && (placed.as_of.is_some() || placed.task.release_set.as_ref() != Some(set))
        {
            self.board.dialog = None;
            return;
        }
        if let Some(Dialog::Offers {
            run, heads, picked, ..
        }) = &self.board.dialog
        {
            let stale =
                |(owner, head): (&String, &String)| {
                    placed.as_of.is_some()
                        || !placed.task.mrs.iter().flatten().any(|mr| {
                            mr.ready && mr.run == *owner && mr.head.as_ref() == Some(head)
                        })
                };
            let expired = match picked {
                Some(offer) => {
                    offer.ships.is_some()
                        && heads
                            .get_key_value(offer.run.as_ref().unwrap_or(run))
                            .is_none_or(stale)
                }
                None => heads.iter().any(stale),
            };
            if expired {
                self.board.dialog = None;
                return;
            }
        }
        let now = match &placed.task.decision {
            Some(collie_desktop_protocol::generated::Decision::Proposal(p)) => Some(p.clone()),
            _ => None,
        };
        if let Some(Dialog::Proposal {
            proposal,
            seen,
            shown,
            end,
            ..
        }) = &mut self.board.dialog
        {
            match now {
                Some(now) if now.id == proposal.id => {
                    if now.hash != proposal.hash {
                        *proposal = now;
                        (*seen, *shown, *end) = (false, [0.0, 0.0], f32::MAX);
                    }
                }
                _ => self.board.dialog = None,
            }
        }
    }

    /// The question dialog for a card's open questions.
    pub fn answer_questions(&mut self, key: &str) {
        let Some(card) = self.placed_by(key) else {
            return;
        };
        let (installation, machine, title) = (
            card.installation.to_string(),
            card.machine.clone(),
            card.task.name.clone(),
        );
        let sitting = Sitting::starts(&answers::Now {
            installation: &installation,
            open: open_questions(card.task),
            answering: &self.board.answering,
        });
        self.board.dialog = Some(Dialog::Questions {
            card: key.into(),
            installation,
            machine,
            title,
            sitting,
        });
    }

    /// The questions a card has open now.
    fn open_of(&self, card: &str) -> Vec<Question> {
        self.placed_by(card)
            .map(|p| open_questions(p.task).into_iter().cloned().collect())
            .unwrap_or_default()
    }

    /// The sitting sees the board and the answers as they now stand.
    fn sitting_sees(&mut self) {
        self.overview_sees();
        let Some(Dialog::Questions {
            card, installation, ..
        }) = &self.board.dialog
        else {
            return;
        };
        let open = self.open_of(card);
        let installation = installation.clone();
        let now_answering = self.board.answering.clone();
        if let Some(Dialog::Questions { sitting, .. }) = &mut self.board.dialog {
            let now = answers::Now {
                installation: &installation,
                open: open.iter().collect(),
                answering: &now_answering,
            };
            *sitting = sitting.sees(&now);
        }
    }

    pub fn move_sitting(&mut self, by: isize) {
        if let Some(Dialog::Questions { sitting, .. }) = &mut self.board.dialog {
            *sitting = sitting.moved(by);
        }
    }

    /// A question's questionnaire as it stands: one off the last board starts unseen.
    pub fn questionnaire_of(&self, installation: &str, question: &Question) -> Questionnaire {
        let key = answer_key(installation, &question.run, &question.id);
        if let Some(kept) = self.board.asking.get(&key) {
            return kept.clone();
        }
        let mut opened = Questionnaire::new(question.clone());
        if self
            .board
            .on_board
            .as_ref()
            .is_some_and(|keys| !keys.contains(&key))
        {
            opened.step(Event::Seen(None));
        }
        opened
    }

    /// Feeds a question's questionnaire one event, and carries what it sends; an answer given
    /// `on_card` is held for Undo first.
    pub fn step_question(
        &mut self,
        installation: &str,
        machine: &str,
        question: &Question,
        event: Event,
        on_card: bool,
    ) -> Option<Does> {
        let key = answer_key(installation, &question.run, &question.id);
        let mut asked = self.questionnaire_of(installation, question);
        let before = asked.clone();
        let was_settled = asked.view().settled;
        let does = asked.step(event);
        self.board.asking.insert(key.clone(), asked);
        let does = match does {
            Some(Does::Submit) => {
                return self.step_question(
                    installation,
                    machine,
                    question,
                    Event::Submit(new_request()),
                    on_card,
                );
            }
            Some(Does::Steer) => {
                return self.step_question(
                    installation,
                    machine,
                    question,
                    Event::Steer(new_request()),
                    on_card,
                );
            }
            Some(Does::Close) => {
                self.board.dialog = None;
                return Some(Does::Close);
            }
            other => other,
        };
        if let Some(Does::Send { request, action }) = &does {
            let send = (action["_tag"] == "Answer").then(|| {
                self.board.sends += 1;
                let value = action["value"].as_str().unwrap_or_default();
                let shown = question
                    .options
                    .iter()
                    .find(|o| o.id == value)
                    .map_or_else(|| value.to_string(), |o| o.title.clone());
                self.board
                    .answering
                    .sent(&key, shown, machine.into(), self.board.sends);
                self.board.sends
            });
            let as_of = self
                .machines
                .iter()
                .find(|m| m.machine.installation == installation)
                .and_then(|m| m.as_of);
            let unsent = as_of.map(|at| {
                format!(
                    "its board is a saved one, {}",
                    as_of_said(at, self.offset())
                )
            });
            let again = Again {
                installation: installation.into(),
                action: action.clone(),
                request: request.clone(),
                unsent,
                plan: None,
                undo: None,
                tried: Tried::Question {
                    installation: installation.into(),
                    question: Box::new(question.clone()),
                    send,
                },
            };
            if on_card && send.is_some() {
                self.board.answering.hold(&key, true);
                self.board.held.push(Held {
                    key: key.clone(),
                    before,
                    again,
                    due: None,
                });
                self.sitting_sees();
                self.sitting_answered();
                return does;
            }
            self.send(again);
        }
        self.sitting_sees();
        // Answered: the dialog moves on to the next unanswered question.
        let settled = self
            .board
            .asking
            .get(&key)
            .is_some_and(|a| a.view().settled);
        if settled && !was_settled {
            self.sitting_answered();
        }
        does
    }

    /// Sends each held answer whose Undo window has closed by `clock`, in seconds.
    pub fn send_held(&mut self, clock: f64, tx: &mut rune::Tx) -> bool {
        let now = (clock * 1000.0).round();
        let (due, kept): (Vec<Held>, Vec<Held>) = std::mem::take(&mut self.board.held)
            .into_iter()
            .map(|mut held| {
                held.due.get_or_insert(now + HOLD_MS);
                held
            })
            .partition(|held| held.due.is_some_and(|due| due <= now));
        for held in &kept {
            tx.wake_at(held.due.unwrap_or(now) / 1000.0);
        }
        self.board.held = kept;
        let sent = !due.is_empty();
        for held in due {
            self.board.answering.hold(&held.key, false);
            self.send(held.again);
        }
        sent
    }

    /// Answers Run `run`'s question `question` on the card with `option` in one click, held for Undo.
    pub fn answer_on_card(&mut self, card: &str, run: &str, question: &str, option: &str) {
        let Some((installation, machine)) = self
            .placed_by(card)
            .map(|p| (p.installation.to_string(), p.machine.clone()))
        else {
            return;
        };
        let Some(question) = self
            .open_of(card)
            .into_iter()
            .find(|q| q.run == run && q.id == question)
        else {
            return;
        };
        let before = self.questionnaire_of(&installation, &question);
        self.step_question(
            &installation,
            &machine,
            &question,
            Event::Pick(option.into()),
            true,
        );
        self.step_question(
            &installation,
            &machine,
            &question,
            Event::Submit(new_request()),
            true,
        );
        let key = answer_key(&installation, &question.run, &question.id);
        if let Some(held) = self.board.held.iter_mut().find(|h| h.key == key) {
            held.before = before;
        }
    }

    /// Takes back one held answer, leaving its question as it was.
    pub fn undo_answer(&mut self, key: &str) {
        let Some(at) = self.board.held.iter().position(|h| h.key == key) else {
            return;
        };
        let held = self.board.held.remove(at);
        self.board.answering.undone(key);
        self.board.asking.insert(held.key, held.before);
    }

    fn sitting_answered(&mut self) {
        let Some(Dialog::Questions {
            card, installation, ..
        }) = &self.board.dialog
        else {
            return;
        };
        let open = self.open_of(card);
        let installation = installation.clone();
        let answering = self.board.answering.clone();
        let now = answers::Now {
            installation: &installation,
            open: open.iter().collect(),
            answering: &answering,
        };
        let Some(Dialog::Questions { sitting, .. }) = &mut self.board.dialog else {
            return;
        };
        *sitting = sitting.answered(&now);
        if sitting.view(&now).done {
            self.board.dialog = None;
        }
    }

    /// What is held for questions settles against every Task on the Flock's board.
    fn settle_answers(&mut self) {
        let placed = model::placed(&self.machines);
        let board: Vec<(&str, &collie_desktop_protocol::generated::Task)> =
            placed.iter().map(|p| (p.installation, p.task)).collect();
        let mut answering = std::mem::take(&mut self.board.answering);
        answering.settled(board.iter().copied());
        let open: HashMap<String, Question> = board
            .iter()
            .flat_map(|(installation, task)| {
                open_questions(task)
                    .into_iter()
                    .map(move |q| (answer_key(installation, &q.run, &q.id), q.clone()))
            })
            .collect();
        drop(placed);
        self.board.answering = answering;
        self.board.held.retain(|held| open.contains_key(&held.key));
        self.board.on_board = Some(open.keys().cloned().collect());
        for (key, asked) in self.board.asking.iter_mut() {
            let question = open.get(key).cloned();
            if question.as_ref() == Some(&asked.question) && asked.on_board {
                continue;
            }
            asked.step(Event::Seen(question.map(Box::new)));
        }
        self.sitting_sees();
    }
}

fn arguments_of(
    inputs: Vec<collie_desktop_protocol::generated::WorkflowsSuccessItemInput>,
) -> Value {
    let required: Vec<&str> = inputs
        .iter()
        .filter(|input| input.required)
        .map(|input| input.name.as_str())
        .collect();
    let properties: serde_json::Map<String, Value> = inputs
        .iter()
        .map(|input| {
            let schema = input
                .schema
                .clone()
                .filter(|s| !s.is_null())
                .unwrap_or_else(|| json!({ "type": "string" }));
            (input.name.clone(), schema)
        })
        .collect();
    json!({ "properties": properties, "required": required })
}
