//! An open Run's record: its tabs, read from `runDetail` as the host keeps sending it, its large
//! items read from `runFile` in parts, and the gestures sent from it on `act`.

pub mod act;
pub mod agents;
pub mod artefacts;
pub mod diff;
pub mod evidence;
pub mod findings;
mod overview;
pub(crate) mod plan;
pub mod reports;
pub mod review;
pub mod runs;
pub mod tabs;
pub(crate) mod view;
pub mod when;

use crate::board::model::is_settled;
use crate::calls::{CallError, Stop};
use crate::flow::inspector::{self, PartTab, StepLog};
use crate::shell::panes::{Held, Out, POP_OUTS, Side, Window};

fn pops_full() -> String {
    format!("Desktop holds {POP_OUTS} pop-out windows at once: close one to pop out another")
}
use crate::{App, flow};
use act::Notice;
use base64::Engine;
use collie_desktop_protocol::client::Client;
use collie_desktop_protocol::generated::{
    Activity, CardDetailSuccess, Detail, DetailAgent, DetailFlow, Encoding, KeptRecord, Lane, Node,
    NodeKind, NodeRun, Review, Revision, RunDetailPayload, RunFile, RunFilePayload, Task,
    TaskChangesSuccess, TaskChatSuccessOpenedChat, TaskContextSuccess, TaskRunsSuccess,
    TerminalPayload, Verification,
};
use collie_desktop_terminal::view::Tab;
use review::{Anchor, Draft};
use rune::edit::TextEdit;
use serde_json::{Value, json};
use std::collections::HashMap;
use tabs::{Landing, TabFacts};

pub use diff::DiffTab;
pub use view::view;
pub(crate) use view::{fact, facts_tab};

/// Opens a pane's terminal on the core, named for its Machine, as the `opened`th.
pub type GoTo = Box<dyn Fn(TerminalPayload, String, u64) -> Tab>;

/// The cols and rows a terminal opens at, until its layout says otherwise.
const OPEN_AT: (i64, i64) = (100, 30);

/// A large item of the record, as far as it has been read.
pub enum Item {
    Reading,
    Read(Vec<u8>),
    Image(rune::Image),
    Failed(String),
}

impl Item {
    pub fn text(&self) -> Option<String> {
        match self {
            Item::Read(bytes) => Some(String::from_utf8_lossy(bytes).into_owned()),
            _ => None,
        }
    }
}

/// The form a Flow action opens, filled before it is sent.
// One form is open at a time, so its largest variant costs nothing worth a box.
#[allow(clippy::large_enum_variant)]
pub enum Form {
    /// A note, a word to an agent, or a follow-up Run's ask.
    Text {
        title: String,
        installation: String,
        write: collie_desktop_protocol::generated::ActPayloadAction,
        /// The Run resumed once the note is delivered.
        retry: Option<String>,
        /// The note this one replaces, withdrawn first.
        withdraw: Option<String>,
        /// The revision the target Run was shown at when the form opened.
        revision: Option<Revision>,
        edit: TextEdit,
    },
    /// A Step's open questions, each answered on its own by an option or in words, one at a time.
    Answer {
        installation: String,
        run: String,
        questions: Vec<Asked>,
        /// The question shown.
        at: usize,
    },
    /// What a Step's Start offers, asked of the Run now, and the inputs it takes.
    Offer {
        installation: String,
        run: String,
        /// The offer the Step named, by key or id.
        chosen: String,
        /// None until the Run has said what it offers.
        offer: Option<collie_desktop_protocol::generated::OffersSuccessItem>,
        fields: Vec<crate::board::offer_form::OfferEntry>,
        /// The change it is taken on, at the head its tab showed, for an offer that ships it.
        change: Option<review::Change>,
    },
    /// "Mark superseded by…": the Task's later Runs, one picked.
    Supersede {
        installation: String,
        run: String,
        n: usize,
        state: String,
        later: Vec<runs::Later>,
        picked: usize,
    },
    /// "Take over in a new Run…": the offer started once confirmed.
    TakeOver {
        installation: String,
        run: String,
        n: usize,
        state: String,
        offer: collie_desktop_protocol::generated::Offer,
    },
    /// A proposal waiting for a yes or a no.
    Proposal {
        installation: String,
        proposal: collie_desktop_protocol::generated::Proposal,
    },
}

/// The note a follow-up Run starts with, the drafts composed after it, and why the host refused it.
pub struct SendBack {
    pub note: TextEdit,
    pub refused: Option<String>,
}

/// One question of an answer form, and what was sent for it once it was.
pub struct Asked {
    pub id: String,
    pub asked: String,
    pub options: Vec<collie_desktop_protocol::generated::QuestionOption>,
    pub picked: Option<String>,
    pub edit: TextEdit,
    pub sent: Option<String>,
    /// The question as the board has it, when it does: then it is answered through the
    /// board's questionnaire, with Hold and steering, as `FlowDecision.vue` substitutes it.
    pub board: Option<collie_desktop_protocol::generated::Question>,
    /// Words for the agent instead of an answer.
    pub steer: TextEdit,
}

pub struct Record {
    /// Why a New Task's chat did not open, and the workspace Try again asks for.
    pub chat_refused: Option<(String, Option<String>)>,
    pub artefacts: artefacts::Collection,
    pub installation: String,
    pub run: String,
    pub machine: String,
    /// The `opened` count it was opened under; answers for an earlier one are dropped.
    pub serial: u64,
    pub kept: Option<KeptRecord>,
    /// Why the record stopped coming, once it has.
    pub ended: Option<String>,
    pub chosen: Option<String>,
    pub items: HashMap<String, Item>,
    /// The plan file shown on Plan.
    pub plan_file: Option<String>,
    /// The Task spec's file open in the plan reader; none shows the plan panel.
    pub spec_file: Option<String>,
    /// Whether Plan shows its files' markdown source rather than rendered.
    pub raw: bool,
    /// A followed location the diff does not show, read-only.
    pub source: Option<Landing>,
    /// The inline message typed for the selected Step's or Change's agent.
    pub tell: TextEdit,
    /// The open decision's option picked inline on Flow.
    pub decision: Option<String>,
    pub decision_text: TextEdit,
    /// The Run and question the inline decision's drafts belong to.
    pub decision_for: Option<(String, String)>,
    /// The agent picked on Terminal.
    pub picked: Option<String>,
    /// The agent drawn beside it while Terminal is split.
    pub split: Option<String>,
    /// The side of a split that takes the keys: the one last clicked or chosen.
    pub focus: Side,
    pub pane_menu: Option<Side>,
    /// How each agent of a Run other than this one was launched, by Run, once read.
    pub launches: HashMap<String, Vec<DetailAgent>>,
    /// The tab and control that opened Terminal, which Back returns to and focuses.
    pub launched: Option<(String, String)>,
    /// The card's control that opened the record from the board, which Back to the board focuses.
    pub from_board: Option<String>,
    /// The inspector part chosen on Flow.
    pub part: Option<flow::inspector::Part>,
    /// The span selected in a plan file, which the composer comments on.
    pub anchor: Option<Anchor>,
    pub comment: TextEdit,
    /// What the open comment box makes its draft.
    pub kind: review::Kind,
    /// The draft whose words the composer is editing.
    pub editing: Option<String>,
    /// The delivery choice picked for review comments.
    pub to: Option<String>,
    pub form: Option<Form>,
    /// The Send back form, open while the drafts are to start a follow-up Run.
    pub send_back: Option<SendBack>,
    /// Whether the host offers a follow-up of the Run, and the status it was last asked at.
    pub follows_up: bool,
    pub findings: findings::Picker,
    pub offers_at: Option<String>,
    /// Whether the log was read whole, past what the record carries.
    pub whole_log: bool,
    /// Items to open aside once read.
    pub opening: Vec<String>,
    /// The run or link of the selected Step the inspector shows, by id.
    pub entry: Option<String>,
    /// The micro-step chosen of the Change run `entry` names.
    pub micro: Option<String>,
    /// The record's drawn width, which decides whether the drafts sit beside a tab or under it.
    pub width: f32,
    /// The plan reader's drawn width, which decides whether its drafts sit beside it or under it.
    pub reader_width: f32,
    pub flow_height: f32,
    /// The Flow control bar's status filter.
    pub flow_filter: flow::model::Filter,
    /// Whether Flow swimlanes show their metadata or sit compact.
    pub flow_density: flow::model::Density,
    /// Whether Flow's earlier-Runs history rail is open.
    pub flow_history_open: bool,
    /// The Master–Detail wide split ratio: the graph's share beside the inspector.
    pub flow_split: f32,
    /// The Master–Detail stacked split ratio: the graph's share above the inspector.
    pub flow_split_stacked: f32,
    /// The standalone Run whose overflow menu is open on Flow, by id.
    pub flow_run_menu: Option<String>,
    /// The height Review & test's stacked parts scroll in, which a diff below its rail fills.
    pub review_height: f32,
    /// Whether the Run's active Step is chosen on Flow once its Flow is read.
    pub at_active: bool,
    /// The evidence items opened under their rows: a check's output, a kept log, a note.
    pub expanded: Vec<String>,
    /// The folds open on the Task's page, kept across its tabs.
    pub folds: Vec<String>,
    /// The detail a card's face leaves out: its reports and Check tail.
    pub card: Option<CardDetailSuccess>,
    pub card_asked: bool,
    /// The Task the record was opened through, which gives it an Overview; a queued Task's
    /// record has no Run.
    pub task: Option<String>,
    /// The Task's spec and Activity as its host read them, once read; none where it keeps none.
    pub context: Option<Result<Option<TaskContextSuccess>, String>>,
    /// The Task's open decisions as the Overview shows them, kept once settled.
    pub sitting: Option<crate::board::answers::Sitting>,
    /// The Task's Runs and their evidence as its host read them, once read.
    pub runs: Option<Result<Option<TaskRunsSuccess>, String>>,
    evidence_follows: Vec<Stop>,
    pub live: overview::Live,
    /// The Task's merge requests and review reports as its host read them, once read.
    pub changes: Option<Result<Option<TaskChangesSuccess>, String>>,
    /// The Review tab's finding the Diff tab was opened at, which Back returns to.
    pub from_finding: Option<usize>,
    /// What the Run offers now, read with a change's diff and on Review & test.
    pub offers: Vec<collie_desktop_protocol::generated::OffersSuccessItem>,
    /// The Task as the Archived page listed it, when it was opened from there.
    pub archived: Option<collie_desktop_protocol::generated::FinishedTask>,
}

impl Record {
    fn stop_evidence(&mut self) {
        for stop in self.evidence_follows.drain(..) {
            stop();
        }
    }

    pub(crate) fn new(installation: String, run: String, machine: String, serial: u64) -> Record {
        Record {
            artefacts: artefacts::Collection::default(),
            installation,
            run,
            machine,
            serial,
            kept: None,
            ended: None,
            chosen: None,
            items: HashMap::new(),
            plan_file: None,
            spec_file: None,
            raw: false,
            source: None,
            tell: TextEdit::default(),
            decision: None,
            decision_text: TextEdit::default(),
            decision_for: None,
            picked: None,
            split: None,
            focus: Side::Shown,
            pane_menu: None,
            launches: HashMap::new(),
            launched: None,
            from_board: None,
            part: None,
            anchor: None,
            comment: TextEdit::default(),
            kind: review::Kind::Comment,
            editing: None,
            to: None,
            form: None,
            send_back: None,
            follows_up: false,
            findings: findings::Picker::default(),
            offers_at: None,
            whole_log: false,
            opening: Vec::new(),
            entry: None,
            micro: None,
            width: 0.0,
            reader_width: 0.0,
            flow_height: 0.0,
            flow_filter: flow::model::Filter::All,
            flow_density: flow::model::Density::Detailed,
            flow_history_open: false,
            flow_split: 0.56,
            flow_split_stacked: 0.38,
            flow_run_menu: None,
            review_height: 0.0,
            at_active: false,
            expanded: Vec::new(),
            folds: Vec::new(),
            card: None,
            card_asked: false,
            chat_refused: None,
            task: None,
            context: None,
            sitting: None,
            runs: None,
            evidence_follows: Vec::new(),
            live: overview::Live::default(),
            changes: None,
            from_finding: None,
            offers: Vec::new(),
            archived: None,
        }
    }

    pub fn detail(&self) -> Option<&Detail> {
        self.kept.as_ref()?.detail.as_ref()
    }

    /// A queued Task's record, which has no Run, keeps its drafts as its Task's.
    pub fn key(&self) -> (String, String) {
        match (self.run.is_empty(), &self.task) {
            (true, Some(task)) => (self.installation.clone(), format!("task:{task}")),
            _ => (self.installation.clone(), self.run.clone()),
        }
    }
}

/// The records Desktop holds: the open one, and each Run's review comment drafts and viewed
/// files, kept while the app runs (ADR-0051).
#[derive(Default)]
pub struct Records {
    pub open: Option<Record>,
    pub drafts: HashMap<(String, String), Vec<Draft>>,
    /// Each Run's viewed files, by path, with the tick of the change seen.
    pub viewed: HashMap<(String, String), diff::Ticks>,
    /// Counts the drafts made, for their ids.
    pub made: u64,
    /// The Task each Run with drafts belongs to, whose other Runs' records send them too.
    pub task_of: HashMap<(String, String), String>,
    /// Each Run's threads written to a change's forge, kept with their keys until written.
    pub posts: HashMap<(String, String), Vec<diff::Posting>>,
    pub notice: Option<Notice>,
    pub sending: bool,
    /// The Tasks whose drafts the Task chat is still to take, by installation and Task.
    pub chat_sending: std::collections::HashSet<(String, String)>,
    /// The records of the Task opened before this one, which Back returns to, newest last.
    pub trail: Vec<Trail>,
    /// The cols and rows the last terminal was laid out at, which the next one opens at.
    pub terminal_size: Option<(u16, u16)>,
    /// The tab the record a card opens now opens on; its first tab when none.
    open_on: Option<&'static str>,
    images: Option<rune::ImageCache>,
}

impl Records {
    /// The record's drafts, with those its Task's other Runs keep that say where they are
    /// without their Run: a plan's, named with its Run, and a change's. A Run's own patch
    /// lines mean nothing elsewhere, so they stay with it.
    pub fn drafts_of(&self, record: &Record) -> Vec<Draft> {
        let own = record.key();
        let others = self
            .drafts
            .iter()
            .filter(|(key, _)| {
                **key != own
                    && key.0 == own.0
                    && record
                        .task
                        .as_ref()
                        .is_some_and(|task| self.task_of.get(*key) == Some(task))
            })
            .flat_map(|(key, drafts)| {
                drafts.iter().filter_map(move |draft| {
                    let anchor = match &draft.anchor {
                        Anchor::Plan { file, quote, run } => Anchor::Plan {
                            file: file.clone(),
                            quote: quote.clone(),
                            run: run.clone().or_else(|| Some(key.1.clone())),
                        },
                        Anchor::Diff { of: None, .. } => return None,
                        diff => diff.clone(),
                    };
                    Some(Draft {
                        anchor,
                        ..draft.clone()
                    })
                })
            });
        let mut all: Vec<Draft> = self
            .drafts
            .get(&own)
            .into_iter()
            .flatten()
            .cloned()
            .chain(others)
            .collect();
        all.sort_by_key(|draft| draft.id.trim_start_matches('d').parse::<u64>().unwrap_or(0));
        all
    }

    /// Adds a draft to the record's Run, noting its Task so the Task's other records send it.
    pub fn keep_draft(&mut self, run: (String, String), task: Option<String>, draft: Draft) {
        if let Some(task) = task {
            self.task_of.insert(run.clone(), task);
        }
        let drafts = self.drafts.entry(run).or_default();
        *drafts = review::add_draft(drafts, draft);
    }

    /// What is drawn under a Run's diff lines: its drafts, then its threads still being written.
    pub fn notes_of(&self, record: &Record) -> Vec<Draft> {
        let posts = self
            .posts
            .get(&record.key())
            .into_iter()
            .flatten()
            .filter_map(|post| {
                Some(Draft {
                    id: format!("post:{}", post.key),
                    anchor: post.anchor.clone()?,
                    kind: review::Kind::Comment,
                    text: post.body().into(),
                })
            });
        self.drafts_of(record).into_iter().chain(posts).collect()
    }
}

/// A record of the Task left for another, and the tab it showed.
#[derive(Debug, Clone, PartialEq)]
pub struct Trail {
    pub installation: String,
    pub run: String,
    pub machine: String,
    pub task: String,
    pub tab: String,
    /// The control that left it, focused again on return.
    pub focus: Option<String>,
    pub kept: Kept,
}

/// What a record had read and chosen, given back on return so it is not read again.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Kept {
    pub context: Option<Result<Option<TaskContextSuccess>, String>>,
    pub runs: Option<Result<Option<TaskRunsSuccess>, String>>,
    /// The context mark `context` was read at, and the earlier Activity paged in before it.
    pub asked: Option<f64>,
    pub earlier: Option<Activity>,
    pub changes: Option<Result<Option<TaskChangesSuccess>, String>>,
    /// The artefact chosen, by id and revision.
    pub selected: Option<(String, i64)>,
    pub report_only: bool,
    pub archived: Option<collie_desktop_protocol::generated::FinishedTask>,
    pub folds: Vec<String>,
    /// Whether the plan's files are shown as their markdown source.
    pub raw: bool,
    pub flow_filter: flow::model::Filter,
    pub flow_density: flow::model::Density,
    pub flow_history_open: bool,
    pub flow_split: Option<f32>,
    pub flow_split_stacked: Option<f32>,
}

/// What the Flow's inspector shows: the Step chosen, else the Run's current one; the run or
/// link of it picked; and the part of its work shown.
pub struct StepWork<'a> {
    pub spot: flow::Spot,
    pub parent: &'a Node,
    pub node: NodeRun,
    pub lane: Option<&'a Lane>,
    /// Whether its agent's terminal can be shown.
    pub live: bool,
    pub log: StepLog,
    pub proofs: Vec<&'a Verification>,
    pub parts: Vec<PartTab>,
    pub part: inspector::Part,
}

/// What decides a record's tabs; its Flow is the last one sent, as a later record may leave it out.
/// An ended Task's Agents is offered only while one of its agents lives or its pane is shown.
fn planning(task: &Task) -> bool {
    crate::board::model::column_of(task) == crate::board::model::Column::Planning
}

/// The Task's evidence read from `taskRuns` lists an item of this Run.
fn task_evidence(record: &Record) -> bool {
    matches!(&record.runs, Some(Ok(Some(read))) if read.runs.iter().any(|one| one.run == record.run && !one.evidence.is_empty()))
}

fn facts_of(record: &Record, live: bool, flow: bool, task: Option<&Task>) -> TabFacts {
    let chosen = record.chosen.as_deref();
    let working = task.is_none_or(|task| {
        (!is_settled(&task.state) && !planning(task))
            || task.agents.iter().any(|a| a.status != agents::ENDED)
    });
    let terminal = tabs::offers_terminal(live, chosen) && (working || chosen == Some("terminal"));
    let Some(detail) = record.detail() else {
        return TabFacts {
            task: record.task.is_some(),
            planning: task.is_some_and(planning),
            terminal,
            ..TabFacts::default()
        };
    };
    TabFacts {
        task: record.task.is_some(),
        planning: task.is_some_and(planning),
        flow,
        loaded: true,
        plan: detail.plan.is_some(),
        review_text: matches!(detail.review, Review::Text(_)),
        findings: !detail.findings.is_empty(),
        target: matches!(&record.source, Some(Landing::Source { tab: "review", .. })),
        diff: detail.diff.as_ref().is_some_and(|d| !d.files.is_empty()),
        checks: !detail.verifications.is_empty(),
        evidence: chosen == Some("evidence")
            || !detail.verifications.is_empty()
            || !detail.evidence.is_empty()
            || detail
                .handoff_files
                .clone()
                .flatten()
                .is_some_and(|f| !f.is_empty())
            || matches!(detail.tail, Some(Review::Text(_)))
            || record.artefacts.selected.is_some()
            || record
                .artefacts
                .items
                .as_ref()
                .is_some_and(|i| !i.is_empty())
            || task_evidence(record),
        terminal,
        pending: detail.pending.clone().unwrap_or_default(),
    }
}

impl App {
    /// Goes to a Run's pane: its record, on Terminal.
    pub fn go_to_pane(&mut self, installation: String, run: String, machine: String) {
        self.open_record(installation, run, machine, Some("terminal"));
    }

    /// Opens a card's record, through its Task, as the gesture that opened it asked: its
    /// Overview, unless Go to pane or the Flow strip asked for another tab. A queued Task's
    /// `run` is empty.
    pub fn open_placed(
        &mut self,
        installation: String,
        run: String,
        machine: String,
        task: String,
    ) {
        let tab = self.record.open_on;
        self.record.trail.clear();
        self.nav.returns_to = None;
        self.flow_return = None;
        self.open_record_in(installation, run, machine, Some(task), tab, Kept::default());
    }

    /// Opens another Run of the open record's Task on `tab`; Back returns to the record left.
    pub fn open_in_task(&mut self, run: String, tab: &str) {
        let Some((installation, machine, task, kept)) = self.leave(None) else {
            return;
        };
        self.open_record_in(installation, run, machine, Some(task), Some(tab), kept);
    }

    /// Leaves the open record of a Task for another, kept on the trail with what it read and
    /// the control `focus` that left it: its installation, Machine and Task, and the Task's
    /// reads, which the next record of the Task shows too.
    pub(crate) fn leave(
        &mut self,
        focus: Option<String>,
    ) -> Option<(String, String, String, Kept)> {
        let tab = self.record_tab();
        let record = self.record.open.as_ref()?;
        let task = record.task.clone()?;
        let left = Trail {
            installation: record.installation.clone(),
            run: record.run.clone(),
            machine: record.machine.clone(),
            task: task.clone(),
            tab,
            focus,
            kept: Kept {
                context: record.context.clone(),
                runs: record.runs.clone(),
                asked: record.live.asked,
                earlier: record.live.earlier.clone(),
                changes: record.changes.clone(),
                selected: record.artefacts.selected.clone(),
                report_only: record.artefacts.report_only,
                archived: record.archived.clone(),
                folds: record.folds.clone(),
                raw: record.raw,
                flow_filter: record.flow_filter,
                flow_density: record.flow_density,
                flow_history_open: record.flow_history_open,
                flow_split: Some(record.flow_split),
                flow_split_stacked: Some(record.flow_split_stacked),
            },
        };
        let said = (
            left.installation.clone(),
            left.machine.clone(),
            task,
            Kept {
                selected: None,
                report_only: false,
                ..left.kept.clone()
            },
        );
        self.record.trail.push(left);
        Some(said)
    }

    /// Shows the open record's Task Overview, taking its Task from the board where it was
    /// opened another way.
    pub fn show_overview(&mut self) {
        let task = self.task_of_record().map(|task| task.id.clone());
        if let Some(record) = &mut self.record.open
            && record.task.is_none()
        {
            record.task = task;
        }
        self.show_tab("overview");
    }

    /// Back from the record shown: to the record of its Task it was opened from, else off the
    /// records altogether.
    pub fn go_back(&mut self, tx: &mut rune::Tx) {
        if self.record_tab() == "terminal"
            && let Some((tab, control)) = self.record.open.as_mut().and_then(|r| r.launched.take())
        {
            self.show_tab_tx(&tab, tx);
            tx.focus_when_shown(control, true);
            return;
        }
        if self.record_tab() == "diff"
            && let Some(at) = self
                .record
                .open
                .as_mut()
                .and_then(|r| r.from_finding.take())
        {
            self.show_tab_tx("review", tx);
            tx.focus_when_shown(format!("finding-go-{at}"), true);
            return;
        }
        let Some(left) = self.record.trail.pop() else {
            let control = self.record.open.as_mut().and_then(|r| r.from_board.take());
            self.back();
            if let Some(control) = control {
                tx.focus_when_shown(control, true);
            }
            return;
        };
        let raw = self
            .record
            .open
            .as_ref()
            .filter(|r| r.task.as_ref() == Some(&left.task))
            .map_or(left.kept.raw, |r| r.raw);
        self.flow_return = None;
        self.open_record_in(
            left.installation,
            left.run,
            left.machine,
            Some(left.task),
            Some(&left.tab),
            Kept { raw, ..left.kept },
        );
        if let Some(key) = left.focus {
            tx.focus_when_shown(key, true);
        }
    }

    /// Opens a card's record on its Flow, the Run's active Step chosen, its details shown and
    /// scrolled to; the card is chosen and seen as its name opens it.
    pub fn open_card_at_flow(&mut self, key: &str) {
        self.record.open_on = Some("flow");
        self.open_card(key);
        self.record.open_on = None;
        self.show_active_step();
    }

    /// Back to the board focuses `control`, the card's control that opened the record shown.
    pub fn opened_from_board(&mut self, control: String) {
        if let Some(record) = &mut self.record.open {
            record.from_board = Some(control);
        }
    }

    /// Opens a card's record on its Terminal, or shows that tab if the record is open.
    pub fn open_card_at_pane(&mut self, key: &str) {
        self.record.open_on = Some("terminal");
        self.open_card(key);
        self.record.open_on = None;
        if self.record.open.is_some() && self.record_tab() != "terminal" {
            self.show_tab("terminal");
        }
    }

    /// Shows Flow with the Run's active Step chosen, now or once the Flow is read.
    fn show_active_step(&mut self) {
        if self.record.open.is_none() {
            return;
        }
        if self.record_tab() == "diff" {
            self.diff_left();
        }
        self.show_tab("flow");
        match &mut self.flow {
            Some(map) => {
                map.open_active();
                self.step_chosen();
            }
            None => {
                if let Some(record) = &mut self.record.open {
                    record.at_active = true;
                }
            }
        }
    }

    /// Opens a Run's record on `tab`, or on its first tab.
    pub fn open_record(
        &mut self,
        installation: String,
        run: String,
        machine: String,
        tab: Option<&str>,
    ) {
        self.record.trail.clear();
        self.nav.returns_to = None;
        self.flow_return = None;
        self.open_record_in(installation, run, machine, None, tab, Kept::default());
    }

    pub(crate) fn open_record_in(
        &mut self,
        installation: String,
        run: String,
        machine: String,
        task: Option<String>,
        tab: Option<&str>,
        kept: Kept,
    ) {
        let opening = tab.map(tabs::opening_of);
        let details = opening.as_ref().is_some_and(|o| o.details);
        self.close_record();
        self.opened += 1;
        self.open_run = Some((installation.clone(), run.clone()));
        let mut record = Record::new(installation.clone(), run.clone(), machine, self.opened);
        record.chosen = opening.as_ref().map(|o| o.view.clone());
        record.folds = kept.folds;
        record.raw = kept.raw;
        record.flow_filter = kept.flow_filter;
        record.flow_density = kept.flow_density;
        record.flow_history_open = kept.flow_history_open;
        record.flow_split = kept.flow_split.unwrap_or(0.56);
        record.flow_split_stacked = kept.flow_split_stacked.unwrap_or(0.38);
        if let Some(fold) = opening
            .and_then(|o| o.fold)
            .filter(|f| !record.folds.contains(f))
        {
            record.folds.push(fold);
        }
        record.task = task;
        record.context = kept.context;
        record.runs = kept.runs;
        record.live.asked = kept.asked;
        record.live.earlier = kept.earlier;
        record.changes = kept.changes;
        record.artefacts.selected = kept.selected;
        record.artefacts.report_only = kept.report_only;
        record.archived = kept.archived;
        self.record.open = Some(record);
        self.record.notice = None;
        self.overview_opened();
        if let Some(core) = self.core.clone().filter(|_| !run.is_empty()) {
            let serial = self.opened;
            let payload = RunDetailPayload {
                installation,
                run_id: run,
            };
            let stop = core.stream(
                "runDetail",
                payload,
                move |app: &mut App, heard: Result<KeptRecord, _>| {
                    app.record_heard(serial, heard.map_err(|e| e.to_string()))
                },
            );
            self.stop_record = Some(stop);
        }
        if !kept.report_only {
            self.read_card_detail();
        }
        self.tab_opened();
        if details {
            self.open_record_details();
        }
    }

    /// Opens the Details drawer on the open record's Task and Run.
    pub fn open_record_details(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let (installation, machine, run) = (
            record.installation.clone(),
            record.machine.clone(),
            record.run.clone(),
        );
        let task = self
            .task_of_record()
            .map(|task| task.id.clone())
            .or_else(|| record.task.clone())
            .unwrap_or_default();
        let card = self.placed_at(&machine, &task).map(|p| p.key);
        self.read_card_detail();
        self.show_details(card, installation, machine, task, Some(run));
    }

    fn read_card_detail(&mut self) {
        let Some(task) = self
            .task_of_record()
            .filter(|task| task.narratives.is_none())
            .map(|task| task.id.clone())
        else {
            return;
        };
        let (Some(core), Some(record)) = (self.core.clone(), self.record.open.as_mut()) else {
            return;
        };
        if std::mem::replace(&mut record.card_asked, true) {
            return;
        }
        let serial = record.serial;
        core.request(
            "cardDetail",
            json!({"installation": record.installation, "task": task}),
            move |app: &mut App, read: Result<Option<CardDetailSuccess>, CallError>| match read {
                Ok(read) => {
                    if let Some(record) = app.record.open.as_mut().filter(|r| r.serial == serial) {
                        record.card = read;
                    }
                }
                Err(failed) => app.warn(failed.0),
            },
        );
    }

    /// Closes the open record and leaves its terminal.
    fn close_record(&mut self) {
        self.settle_manager_send();
        self.sending = None;
        self.give_back(Side::Beside);
        self.give_back(Side::Shown);
        self.give_back(Side::Step);
        if let Some(stop) = self.stop_record.take() {
            stop();
        }
        if let Some(mut record) = self.record.open.take() {
            record.stop_evidence();
        }
        self.read_launches();
        self.follow_child();
        self.open_run = None;
        self.diff = None;
        self.kept_diff = None;
        self.flow = None;
    }

    /// Leaves the records for the page they were opened from.
    pub fn back(&mut self) {
        self.flow_return = None;
        self.record.trail.clear();
        self.close_record();
        if let Some(page) = self.nav.returns_to.take() {
            self.nav.page = page;
        }
        // A Task's chat belongs to its record; the board's own comes back with the board.
        if self.chat.scope.as_ref().is_some_and(|s| s.kind.is_some()) {
            self.chat_to_board();
        }
    }

    /// A record the host sent for the `serial`th open Run, or why it stopped.
    pub fn record_heard(&mut self, serial: u64, heard: Result<KeptRecord, String>) {
        let Some(record) = self.record.open.as_mut().filter(|r| r.serial == serial) else {
            return;
        };
        match heard {
            Ok(kept) => {
                let (was, now) = (
                    plan_stamps(record.detail()),
                    plan_stamps(kept.detail.as_ref()),
                );
                record.items.retain(|item, _| {
                    item.strip_prefix("plan:")
                        .is_none_or(|file| was.get(file) == now.get(file))
                });
                record.artefacts.dirty = true;
                let flow = kept.detail.as_ref().and_then(|d| d.flow.clone().flatten());
                if let Some(detail) = &kept.detail {
                    if record
                        .detail()
                        .is_some_and(|was| was.findings != detail.findings)
                    {
                        record.offers_at = None;
                    }
                    record.findings.refresh(&detail.findings);
                }
                record.kept = Some(kept);
                if let Some(flow) = flow {
                    self.flow_read(serial, flow);
                }
                self.diff_files_changed();
                self.tab_opened();
                self.ask_follow_up();
                self.read_catalogue_once();
            }
            Err(why) => record.ended = Some(why),
        }
        self.sync_decision_draft();
    }

    /// Evidence's presence depends on the catalogue, so it is read before its fold opens.
    fn read_catalogue_once(&mut self) {
        let unread = self.record.open.as_ref().is_some_and(|r| {
            r.artefacts.items.is_none() && !r.artefacts.loading && r.artefacts.failed.is_none()
        });
        if unread {
            self.read_artefacts(false);
        }
    }

    /// The Flow of the `opened`th record's Run.
    pub fn flow_read(&mut self, opened: u64, read: DetailFlow) {
        if !self.current(opened) {
            return;
        }
        match &mut self.flow {
            Some(map) => map.set(read),
            None => {
                self.flow = Some(flow::FlowMap::new(read));
            }
        }
        if let Some(record) = self.record.open.as_mut().filter(|r| r.at_active) {
            record.at_active = false;
            record.part = None;
        }
        if self.record_tab() == "flow" {
            let (target, has_selection, consistent) = {
                let Some(record) = self.record.open.as_ref() else {
                    return;
                };
                let Some(map) = self.flow.as_ref() else {
                    return;
                };
                let graph = flow::model::graph(&map.flow, &record.run);
                let selected = if map.selected.is_some() {
                    flow_target_of(record, map)
                } else {
                    None
                };
                let target = flow::model::refocus(&graph, selected.as_ref());
                let consistent = target.as_ref().is_some_and(|target| match target {
                    flow::model::Target::Step(_) => {
                        record.entry.is_none() && record.micro.is_none()
                    }
                    flow::model::Target::Change { entry, micro, .. } => {
                        record.entry.as_deref() == Some(entry.as_str())
                            && record.micro.as_ref() == micro.as_ref()
                    }
                });
                (target, map.selected.is_some(), consistent)
            };
            if let Some(target) = target {
                let current = self.flow_target();
                if !has_selection || !consistent || current.as_ref() != Some(&target) {
                    self.select(target);
                    if let Some(map) = &mut self.flow {
                        map.reveal = map.selected.clone();
                    }
                }
            }
        }
        self.follow_child();
        self.sync_decision_draft();
    }

    fn decision_key(&self) -> Option<(String, String)> {
        if let Some(child) = self.child_work() {
            let run = child.run.clone()?;
            return open_question_of(&child.node).map(|question| (run, question));
        }
        let work = self.step_work()?;
        open_question_of(&work.node).map(|question| (work.spot.run.clone(), question))
    }

    fn sync_decision_draft(&mut self) {
        let key = self.decision_key();
        if let Some(record) = &mut self.record.open
            && record.decision_for != key
        {
            record.decision_for = key;
            record.decision = None;
            record.decision_text = TextEdit::default();
        }
    }

    /// Whether `opened` is the open record's count, or its terminal's.
    pub fn current(&self, opened: u64) -> bool {
        self.record
            .open
            .as_ref()
            .is_some_and(|r| r.serial == opened || opened == self.opened)
    }

    /// Whether the open record's Task has more than one merge request, so a diff draft names its own.
    pub fn many_mrs(&self) -> bool {
        self.task_of_record()
            .and_then(|task| task.mrs.as_ref())
            .is_some_and(|mrs| mrs.len() > 1)
    }

    /// The board's card for the open record's Run, where its Machine lists it.
    pub fn task_of_record(&self) -> Option<&Task> {
        let record = self.record.open.as_ref()?;
        let mut cards = self
            .machines
            .iter()
            .filter(|m| m.machine.installation == record.installation)
            .flat_map(|m| &m.cards);
        if let Some(id) = &record.task {
            return cards.find(|task| task.id == *id);
        }
        cards.find(|task| {
            task.run == record.run
                || task.runs.contains(&record.run)
                || task
                    .children
                    .iter()
                    .any(|child| child.run.as_deref() == Some(record.run.as_str()))
        })
    }

    /// The open record's Task while it is archived: back on the board, as a restore or a steer
    /// from elsewhere puts it, it is no longer read-only.
    pub fn record_archived(&self) -> Option<&collie_desktop_protocol::generated::FinishedTask> {
        self.record
            .open
            .as_ref()?
            .archived
            .as_ref()
            .filter(|_| self.task_of_record().is_none())
    }

    /// Whether the open record's Machine is reached; one the board does not list is taken as
    /// reached, so the host says why where it is not.
    pub fn record_live(&self) -> bool {
        self.record
            .open
            .as_ref()
            .is_some_and(|record| self.installation_live(&record.installation))
    }

    /// Whether `installation`'s Machine is reached; one the board does not list is taken as reached.
    pub fn installation_live(&self, installation: &str) -> bool {
        self.machines
            .iter()
            .find(|m| m.machine.installation == installation)
            .is_none_or(|m| self.is_live(m))
    }

    /// When the open record's Machine was last seen, while it is out of reach.
    pub fn record_seen(&self) -> Option<f64> {
        self.installation_seen(&self.record.open.as_ref()?.installation)
    }

    pub fn installation_seen(&self, installation: &str) -> Option<f64> {
        self.machines
            .iter()
            .find(|m| m.machine.installation == installation)?
            .as_of
    }

    /// The open record's Machine is back: a pane its loss ended reattaches the same agent.
    pub fn route_returned(&mut self) {
        for side in [Side::Shown, Side::Beside, Side::Step] {
            let lost = self.pane(side).is_some_and(|held| {
                matches!(
                    held.link(),
                    collie_desktop_terminal::view::Link::Failed(_)
                        | collie_desktop_terminal::view::Link::Ended(_)
                )
            });
            if lost {
                self.reconnect_side(side);
            }
        }
    }

    /// Why a gesture could not go now, sent along so the host can say so.
    pub fn unsent(&self) -> Option<String> {
        (!self.record_live()).then(|| "its Machine is out of reach".to_string())
    }

    fn tab_facts(&self) -> Option<TabFacts> {
        let record = self.record.open.as_ref()?;
        let mut facts = facts_of(
            record,
            self.record_live(),
            self.flow.is_some(),
            self.task_of_record(),
        );
        // A diff read whole, as `diff_read` hands one, is shown before the record says it has one.
        facts.diff |= self.diff.is_some();
        facts.terminal |= self.chat_tab().is_some();
        Some(facts)
    }

    pub fn record_tabs(&self) -> Vec<tabs::Tab> {
        let Some(record) = &self.record.open else {
            return Vec::new();
        };
        if record.run.is_empty() {
            let queued = TabFacts {
                task: record.task.is_some(),
                planning: self.task_of_record().is_some_and(planning),
                terminal: self.chat_tab().is_some(),
                ..TabFacts::default()
            };
            return tabs::record_tabs(&queued)
                .into_iter()
                .filter(|tab| tab.value != "evidence")
                .collect();
        }
        self.tab_facts()
            .map(|facts| tabs::record_tabs(&facts))
            .unwrap_or_default()
    }

    /// The view shown on the open record: a tab's own, or within Review & test the diff, and
    /// within Agents the terminal. A Run opened outside its Task opens on its Flow.
    pub fn record_tab(&self) -> String {
        let Some(record) = self.record.open.as_ref() else {
            return "log".into();
        };
        let chosen = record
            .chosen
            .as_deref()
            .or(record.task.is_none().then_some("flow"));
        match tabs::tab_shown(&self.record_tabs(), chosen.map(tabs::tab_of)).as_str() {
            "agents" => "terminal".into(),
            "review" if chosen == Some("diff") => "diff".into(),
            shown => self.record_view_of(shown),
        }
    }

    /// Review & test shows its diff while it has no review text to read; its Checks are beside it.
    fn record_view_of(&self, asked: &str) -> String {
        let texts = self
            .tab_facts()
            .is_some_and(|f| f.review_text || f.findings || f.target || (f.checks && !f.diff));
        if asked == "review" && !texts {
            "diff"
        } else {
            asked
        }
        .into()
    }

    /// Shows `tab`, or where a tab of an earlier name went; a comment box or a draft's edit open
    /// on the tab left closes, saving nothing.
    pub fn show_tab(&mut self, tab: &str) {
        let opening = tabs::opening_of(tab);
        if opening.details {
            self.open_record_details();
        }
        let tab = opening.view.as_str();
        if self.record_tab() != self.record_view_of(tab) {
            self.hide_artefact();
            self.close_comment();
            self.close_diff_comment();
        }
        if let Some(record) = &mut self.record.open {
            record.chosen = Some(tab.into());
            if tab != "terminal" {
                record.launched = None;
                self.sending = None;
            }
            if let Some(fold) = opening.fold.filter(|f| !record.folds.contains(f)) {
                record.folds.push(fold);
            }
        }
        if tab == "flow"
            && self.flow.as_ref().is_some_and(|map| map.selected.is_none())
            && let Some(target) =
                self.record
                    .open
                    .as_ref()
                    .zip(self.flow.as_ref())
                    .and_then(|(record, map)| {
                        flow::model::auto_focus(&flow::model::graph(&map.flow, &record.run))
                    })
        {
            self.select(target);
        }
        self.tab_opened();
    }

    /// Opens or closes one of the page's folds; it stays as left while the Task is open.
    pub fn toggle_fold(&mut self, fold: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        match record.folds.iter().position(|one| one == fold) {
            Some(at) => {
                record.folds.remove(at);
                if fold == "artefacts" {
                    self.hide_artefact();
                }
            }
            None => record.folds.push(fold.into()),
        }
        self.tab_opened();
    }

    pub fn fold_open(&self, fold: &str) -> bool {
        self.record
            .open
            .as_ref()
            .is_some_and(|r| r.folds.iter().any(|one| one == fold))
    }

    /// Whether the record's Artefacts are on screen: Evidence, its Artefacts fold open.
    pub fn artefacts_shown(&self) -> bool {
        self.record_tab() == "evidence" && self.fold_open("artefacts")
    }

    /// Shows Terminal from `control` on the tab shown; Back returns there and focuses it.
    pub fn open_terminal_from(&mut self, control: &str) {
        let tab = self.record_tab();
        if tab != "terminal"
            && let Some(record) = &mut self.record.open
        {
            record.launched = Some((tab, control.to_string()));
        }
        self.show_tab("terminal");
    }

    /// Shows `tab`; back on Diff, the file read last is scrolled to again.
    pub fn show_tab_tx(&mut self, tab: &str, tx: &mut rune::Tx) {
        let was = self.record_tab();
        let to = self.record_view_of(&tabs::opening_of(tab).view);
        if was == "diff" && to != "diff" {
            self.diff_left();
        }
        self.show_tab(tab);
        if to == "diff" && was != "diff" {
            self.diff_returned(tx);
        }
    }

    /// Reads what the tab shown needs and has not got: its terminal, its diff, its plan file.
    fn tab_opened(&mut self) {
        self.sync_pane();
        match self.record_tab().as_str() {
            "overview" => {
                self.read_task_context();
                self.read_task_runs();
                self.read_task_changes();
            }
            "flow" => {
                self.read_task_runs();
                self.read_task_changes();
            }
            tab @ ("review" | "diff") => {
                if tab == "diff" {
                    self.read_diff();
                }
                self.read_task_context();
                self.read_task_runs();
                self.read_task_changes();
                self.ask_follow_up();
            }
            "plan" => {
                self.read_plan_file();
                self.read_task_context();
            }
            "evidence" => {
                self.read_shots();
                let loaded = self
                    .record
                    .open
                    .as_ref()
                    .is_some_and(|r| r.detail().is_some());
                if loaded && self.fold_open("artefacts") {
                    self.read_artefacts(false);
                }
            }
            _ => {}
        }
    }

    /// The Flow Step whose work the inspector shows, and which part of it.
    pub fn step_work(&self) -> Option<StepWork<'_>> {
        let record = self.record.open.as_ref()?;
        let map = self.flow.as_ref()?;
        let spot = map.inspected()?;
        let parent = flow::node_at(&map.flow, &spot)?;
        let node = record
            .entry
            .as_ref()
            .and_then(|id| {
                inspector::entries_of(parent)
                    .into_iter()
                    .find(|e| &e.id == id)
            })
            .unwrap_or_else(|| flow::actions::as_run(parent));
        let lane = map.flow.lanes.iter().find(|l| l.run == spot.run);
        let agents = self
            .task_of_record()
            .map_or(&[][..], |t| t.agents.as_slice());
        let live = inspector::step_live(&node, self.record_live(), agents)
            || self.flow_agent(&node, &spot.run).is_some();
        let detail = record.detail();
        let starts: Vec<i64> = map
            .flow
            .lanes
            .iter()
            .flat_map(|l| &l.nodes)
            .filter_map(|n| n.log.flatten())
            .collect();
        let log = inspector::step_lines(
            detail.and_then(|d| d.tail.as_ref()),
            detail.and_then(|d| d.log_start.flatten()).unwrap_or(0),
            node.log.flatten(),
            &starts,
        );
        let checks = detail.map(|d| d.verifications.as_slice()).unwrap_or(&[]);
        let picked = record.entry.as_ref().map(|_| &node);
        let proofs = inspector::step_evidence(checks, &parent.id, picked);
        let slices = inspector::slices_of(&proofs);
        let rounds = inspector::rounds_of(&proofs);
        let outputs = inspector::outputs_of(detail, &node.id, None);
        let parts = inspector::flow_parts(
            &node,
            live,
            log.count,
            proofs.len(),
            slices.len(),
            rounds.len(),
            outputs.len(),
        );
        let chosen = record
            .part
            .unwrap_or_else(|| inspector::flow_default_part(&node, live, proofs.len()));
        let part = inspector::shown_part(chosen, &parts);
        Some(StepWork {
            spot,
            parent,
            node,
            lane,
            live,
            log,
            proofs,
            parts,
            part,
        })
    }

    /// The agent whose pane the Flow draws in its Step's Terminal part, while that Step works;
    /// on Plan & chat, the Task chat.
    pub fn step_pane(&self) -> Option<String> {
        self.step_pane_identity().map(|(agent, _)| agent)
    }

    /// The agent and Run whose pane the Flow draws in the selected Step's or Change's Terminal
    /// part, while that work is under way.
    pub fn step_pane_identity(&self) -> Option<(String, String)> {
        match self.record_tab().as_str() {
            "plan" => {
                return self.chat_tab().map(|chat| {
                    (
                        chat.name,
                        self.record
                            .open
                            .as_ref()
                            .map_or(String::new(), |r| r.run.clone()),
                    )
                });
            }
            "flow" => {}
            _ => return None,
        }
        if let Some(projection) = self.child_projection() {
            let run = projection.work.run.clone()?;
            let live = self.flow_agent(&projection.work.node, &run);
            let drawn = projection.part == inspector::Part::Terminal
                && inspector::at_work(&projection.work.node);
            return live.filter(|_| drawn).map(|agent| (agent, run));
        }
        let work = self.step_work()?;
        let drawn =
            work.part == inspector::Part::Terminal && work.live && inspector::at_work(&work.node);
        let live = self.flow_agent(&work.node, &work.spot.run);
        live.filter(|_| drawn).map(|agent| (agent, work.spot.run))
    }

    /// The agent a Step or Change run is working as now, named by the Task card's agents.
    pub fn flow_agent(&self, node: &NodeRun, run: &str) -> Option<String> {
        if !self.record_live() || node.kind != NodeKind::Agent || !inspector::at_work(node) {
            return None;
        }
        let agents = self
            .task_of_record()
            .map(|t| t.agents.as_slice())
            .unwrap_or(&[]);
        let live: Vec<_> = agents
            .iter()
            .filter(|a| a.status != agents::ENDED && a.run == run)
            .collect();
        if let Some(name) = node.agent.clone().flatten() {
            return live.iter().any(|a| a.name == name).then_some(name);
        }
        live.iter()
            .find(|a| a.status == "working")
            .or_else(|| live.iter().next())
            .map(|a| a.name.clone())
    }

    /// Whether a pane is shown: on the Terminal tab, in a Flow Step's Terminal part, or on Plan & chat.
    pub fn pane_shown(&self) -> bool {
        self.record.open.is_some()
            && (self.record_tab() == "terminal" || self.step_pane().is_some())
    }

    /// Holds each pane exactly while it is drawn, on the agent it shows; gives it back otherwise.
    /// A Step's pane opened in the Terminal tab stays the same pane there.
    pub fn sync_pane(&mut self) {
        self.hold_drawn();
        self.read_launches();
        self.follow_child();
    }

    fn hold_drawn(&mut self) {
        if let Some(record) = &self.record.open
            && self.record_tab() == "terminal"
        {
            let from_step = record
                .launched
                .as_ref()
                .is_some_and(|(_, control)| control == "inspector-terminal");
            if from_step
                && self.terminal.is_none()
                && let Some(step) = self.step.take()
            {
                if let Some(record) = &mut self.record.open {
                    record.picked = step.agent.clone();
                }
                self.terminal = Some(step);
            }
            self.give_back(Side::Step);
            self.open_terminal();
            return;
        }
        self.give_back(Side::Beside);
        self.give_back(Side::Shown);
        let Some((agent, run)) = self.step_pane_identity() else {
            self.give_back(Side::Step);
            return;
        };
        let same = self.step.as_ref().is_some_and(|held| {
            held.agent.as_deref() == Some(agent.as_str())
                && held.run.as_deref() == Some(run.as_str())
        });
        if !same {
            self.attach_pane(Side::Step);
        }
    }

    /// Another Step was chosen on Flow: it opens on its own part, as `StepWork.vue` does.
    pub fn step_chosen(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.part = None;
        }
        self.sync_pane();
    }

    /// Shows `part` of the chosen Step's work.
    pub fn choose_part(&mut self, part: inspector::Part) {
        if let Some(record) = &mut self.record.open {
            record.part = Some(part);
        }
        self.sync_pane();
    }

    /// Shows the Step's run or link `entry`, or the Step itself again.
    pub fn choose_entry(&mut self, entry: Option<String>) {
        if let Some(record) = &mut self.record.open {
            record.entry = entry;
            record.micro = None;
        }
        self.sync_pane();
    }

    /// Opens the shown record's terminal, and the one beside it while split, unless open: an
    /// agent that starts or stops work leaves the pane shown where it is, as Desktop does.
    pub fn open_terminal(&mut self) {
        if self.terminal.is_none() {
            self.attach_pane(Side::Shown);
        }
        let split = self.record.open.as_ref().is_some_and(|r| r.split.is_some());
        if split && self.beside.is_none() {
            self.attach_pane(Side::Beside);
        }
    }

    /// Opens the shown record's terminal again, on the agent picked, else the one it showed.
    pub fn reconnect(&mut self) {
        // WARNING: never the agent at work now, which would take input meant for the one that ended.
        let shown = self.terminal.as_ref().and_then(|held| held.agent.clone());
        if let Some(record) = &mut self.record.open
            && record.picked.is_none()
        {
            record.picked = shown;
        }
        self.attach_pane(Side::Shown);
    }

    pub fn reconnect_side(&mut self, side: Side) {
        match side {
            Side::Shown => self.reconnect(),
            Side::Beside | Side::Step | Side::Popped(_) => self.attach_pane(side),
            Side::Manager => self.attach_manager(),
        }
    }

    /// Gives the pane on `side` back, keeping its size for the next.
    fn give_back(&mut self, side: Side) {
        if let Some(held) = self.slot(side).take() {
            self.record.terminal_size = Some(held.size());
            held.tab.leave();
        }
    }

    /// Asks for the agent's own Run's pane, as `askedFor` does: an agent of a Run under the
    /// card's is found only under its own. Only while a pane is shown, so none is attached unseen.
    fn attach_pane(&mut self, side: Side) {
        if let Side::Popped(n) = side {
            return self.attach_popped(n);
        }
        if !self.pane_shown() || self.go_to.is_none() {
            return;
        }
        let step = self.step_pane_identity();
        let Some(record) = &self.record.open else {
            return;
        };
        let picked = match side {
            Side::Shown => record.picked.as_deref(),
            Side::Beside => match record.split.as_deref() {
                Some(agent) => Some(agent),
                None => return,
            },
            Side::Step => match step.as_ref() {
                Some((agent, _)) => Some(agent.as_str()),
                None => return,
            },
            Side::Popped(_) | Side::Manager => return,
        };
        let pane_run = match side {
            Side::Step => step
                .as_ref()
                .map_or(record.run.as_str(), |(_, run)| run.as_str()),
            _ => record.run.as_str(),
        };
        let tabs = self.terminal_tabs();
        let popped = |name: &str| self.popped_at(&record.installation, name).is_some();
        // WARNING: the host's default agent may be one already popped out, so it is named here.
        let asked = self
            .chat_tab()
            .filter(|chat| Some(chat.name.as_str()) == picked)
            .or_else(|| {
                self.task_of_record()
                    .and_then(|task| agents::asked_for(&task.agents, pane_run, picked))
            })
            .or_else(|| {
                let own = tabs.iter().filter(|tab| tab.run == pane_run);
                let free = own.clone().rev().find(|tab| !popped(&tab.name));
                free.or_else(|| own.clone().find(|tab| popped(&tab.name)))
                    .cloned()
            })
            .or_else(|| self.chat_tab().filter(|_| side == Side::Shown));
        // WARNING: a pane is drawn in one place at a time; one popped out stays in its window.
        if let Some(name) = asked
            .as_ref()
            .map(|tab| tab.name.clone())
            .filter(|name| popped(name))
        {
            if let Some(record) = &mut self.record.open
                && side == Side::Shown
            {
                record.picked.get_or_insert(name);
            }
            return;
        }
        let (cols, rows) = self
            .pane(side)
            .map(|held| held.size())
            .or(self.record.terminal_size)
            .map_or(OPEN_AT, |(cols, rows)| (cols.into(), rows.into()));
        let opened = self.opened + 1;
        let chat = asked
            .as_ref()
            .filter(|tab| tab.chat)
            .map(|tab| tab.name.clone());
        let payload = TerminalPayload {
            installation: record.installation.clone(),
            pane: opened.to_string(),
            run_id: chat.is_none().then(|| {
                asked
                    .as_ref()
                    .map_or_else(|| pane_run.to_string(), |tab| tab.run.clone())
            }),
            agent: asked
                .as_ref()
                .filter(|_| chat.is_none())
                .map(|tab| tab.name.clone()),
            terminal: chat,
            cols,
            rows,
        };
        let machine = record.machine.clone();
        let run = payload.run_id.clone();
        self.give_back(side);
        self.opened = opened;
        let Some(go_to) = &self.go_to else { return };
        let tab = go_to(payload, machine, opened);
        *self.slot(side) = Some(Held {
            id: opened,
            agent: asked.map(|tab| tab.name),
            run: run.clone(),
            said: None,
            tab,
        });
        self.read_launches();
    }

    /// Follows how the agents of each drawn pane's Run were launched, where it is not the open
    /// record's own Run, whose record already says; stops following a Run no pane draws.
    fn read_launches(&mut self) {
        let mut wanted: Vec<(String, String)> = match &self.record.open {
            Some(record) => [&self.terminal, &self.beside, &self.step]
                .into_iter()
                .filter_map(|held| held.as_ref().and_then(|held| held.run.clone()))
                .filter(|run| *run != record.run)
                .filter(|run| self.child.as_ref().is_none_or(|child| child.run != *run))
                .map(|run| (run, record.installation.clone()))
                .collect(),
            None => Vec::new(),
        };
        // A popped-out pane outlives its record, so its own Run is followed for it.
        wanted.extend(
            self.popped
                .iter()
                .zip(&self.pop_outs)
                .filter_map(|pair| match pair {
                    (Some(held), Some(out)) => Some((held.run.clone()?, out.installation.clone())),
                    _ => None,
                }),
        );
        let unwanted: Vec<String> = self
            .launch_reads
            .keys()
            .filter(|run| !wanted.iter().any(|(wanted, _)| wanted == *run))
            .cloned()
            .collect();
        for run in unwanted {
            if let Some((_, stop)) = self.launch_reads.remove(&run) {
                stop();
            }
        }
        let Some(core) = self.core.clone() else {
            return;
        };
        for (run, installation) in wanted {
            if self.launch_reads.contains_key(&run) {
                continue;
            }
            self.launch_read_serial += 1;
            let read = self.launch_read_serial;
            let payload = RunDetailPayload {
                installation,
                run_id: run.clone(),
            };
            let (heard_run, ended_run) = (run.clone(), run.clone());
            let stop = core.stream_until(
                "runDetail",
                payload,
                move |app: &mut App, heard: Result<KeptRecord, _>| match heard {
                    Ok(kept) => app.launches_heard(read, &heard_run, kept),
                    Err(_) => app.launch_read_ended(&heard_run, read),
                },
                move |app: &mut App| app.launch_read_ended(&ended_run, read),
            );
            self.launch_reads.insert(run, (read, stop));
        }
    }

    /// Stops and forgets the read of `run` that ended or failed, so the next pane drawn on it
    /// reads it again.
    fn launch_read_ended(&mut self, run: &str, read: u64) {
        if self
            .launch_reads
            .get(run)
            .is_some_and(|(at, _)| *at == read)
            && let Some((_, stop)) = self.launch_reads.remove(run)
        {
            stop();
        }
    }

    /// Takes `kept` only from the read of `run` still current, never from one stopped with
    /// records it had already queued.
    fn launches_heard(&mut self, read: u64, run: &str, kept: KeptRecord) {
        if !self
            .launch_reads
            .get(run)
            .is_some_and(|(at, _)| *at == read)
        {
            return;
        }
        let Some(detail) = kept.detail.filter(|detail| detail.id == run) else {
            return;
        };
        let agents = detail.agents.flatten().unwrap_or_default();
        for (held, out) in self.popped.iter().zip(self.pop_outs.iter_mut()) {
            if let (Some(held), Some(out)) = (held, out)
                && held.run.as_deref() == Some(run)
                && let Some(said) = runs_said(&agents, held.agent.as_deref())
            {
                out.runs = Some(said);
            }
        }
        if let Some(record) = self.record.open.as_mut() {
            record.launches.insert(run.to_string(), agents);
        }
    }

    pub fn focused_side(&self) -> Side {
        match &self.record.open {
            Some(record) if record.split.is_some() && self.beside.is_some() => record.focus,
            _ => Side::Shown,
        }
    }

    pub fn focus_side(&mut self, side: Side) {
        let other = match side {
            Side::Shown => Side::Beside,
            Side::Beside => Side::Shown,
            Side::Step | Side::Popped(_) | Side::Manager => return,
        };
        if let Some(record) = &mut self.record.open {
            record.focus = side;
        }
        if let Some(held) = self.pane_mut(other) {
            held.focus(false);
        }
    }

    /// Switches the focused pane to another of the Task's agents; an agent already drawn is
    /// focused where it is, keeping its pane.
    pub fn pick_agent(&mut self, agent: String) {
        let popped = self
            .record
            .open
            .as_ref()
            .and_then(|record| self.popped_at(&record.installation, &agent));
        if let Some(n) = popped {
            return self.show_pop_out(n);
        }
        let drawn = [Side::Shown, Side::Beside].into_iter().find(|side| {
            self.pane(*side)
                .is_some_and(|h| h.agent.as_deref() == Some(&agent))
        });
        if let Some(drawn) = drawn {
            return self.focus_side(drawn);
        }
        let side = self.focused_side();
        let Some(record) = &mut self.record.open else {
            return;
        };
        match side {
            Side::Beside => record.split = Some(agent),
            Side::Shown | Side::Step | Side::Popped(_) | Side::Manager => {
                record.picked = Some(agent)
            }
        }
        self.attach_pane(side);
    }

    pub fn toggle_pane_menu(&mut self, side: Side) {
        if let Side::Popped(n) = side {
            if let Some(out) = &mut self.pop_outs[n] {
                out.menu = !out.menu;
            }
        } else if side == Side::Manager {
            self.pages.manager.menu = !self.pages.manager.menu;
        } else if let Some(record) = &mut self.record.open {
            record.pane_menu = (record.pane_menu != Some(side)).then_some(side);
        }
    }

    pub fn close_pane_menu(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.pane_menu = None;
        }
        for out in self.pop_outs.iter_mut().flatten() {
            out.menu = false;
        }
        self.pages.manager.menu = false;
    }

    /// The pop-out window drawing `agent` of `installation`, if one does.
    pub fn popped_at(&self, installation: &str, agent: &str) -> Option<usize> {
        (0..self.pop_outs.len()).find(|n| {
            self.pop_outs[*n]
                .as_ref()
                .is_some_and(|out| out.installation == installation)
                && self.popped[*n]
                    .as_ref()
                    .is_some_and(|held| held.agent.as_deref() == Some(agent))
        })
    }

    /// The pop-out window drawing the agent `side` of `record` would show while it draws none.
    pub(crate) fn popped_agent(&self, record: &Record, side: Side) -> Option<usize> {
        let picked = match side {
            Side::Shown => record.picked.as_deref(),
            Side::Beside => record.split.as_deref(),
            Side::Step | Side::Popped(_) | Side::Manager => None,
        };
        self.pane(side)
            .is_none()
            .then(|| self.popped_at(&record.installation, picked?))
            .flatten()
    }

    /// What ran the agent of the pane on `side`, as its Run's record says: "harness · model".
    pub(crate) fn runs_of(&self, side: Side) -> Option<String> {
        let record = self.record.open.as_ref()?;
        let held = self.pane(side);
        let name = held.and_then(|held| held.agent.as_deref());
        if let Some(chat) = self
            .chat_tab()
            .filter(|chat| Some(chat.name.as_str()) == name)
        {
            return self.chat_runs(&chat.name);
        }
        let launches = match held.and_then(|held| held.run.as_deref()) {
            Some(run) if run != record.run => record.launches.get(run).cloned(),
            _ => record.detail().and_then(|d| d.agents.clone().flatten()),
        };
        runs_said(&launches?, name)
    }

    /// Moves the pane on `side` into a window of its own, still attached, keeping what its
    /// frame names; the record draws the next of the Task's agents in its place, or says where
    /// it went.
    pub fn pop_out(&mut self, side: Side) {
        let (Some(record), Some(held)) = (&self.record.open, self.pane(side)) else {
            return;
        };
        let n = self
            .popped
            .iter()
            .position(Option::is_none)
            .unwrap_or(self.popped.len());
        if n == POP_OUTS {
            if let Some(held) = self.slot(side).as_mut() {
                held.said = Some(pops_full());
            }
            return;
        }
        let agent = held.agent.clone();
        let tab = self
            .terminal_tabs()
            .into_iter()
            .find(|tab| Some(&tab.name) == agent.as_ref());
        let attach = tab
            .as_ref()
            .filter(|tab| tab.chat)
            .map(|tab| self.chat_attach(&tab.name));
        let label = tab.map_or_else(|| "Agent".to_string(), |tab| tab.label);
        let out = Out {
            label: label.clone(),
            installation: record.installation.clone(),
            machine: record.machine.clone(),
            runs: self.runs_of(side),
            menu: false,
            attach,
        };
        let title = format!("{label} · {}", record.machine);
        if n == self.popped.len() {
            self.popped.push(None);
            self.pop_outs.push(None);
        }
        self.popped[n] = self.slot(side).take();
        self.pop_outs[n] = Some(out);
        let next = self.next_agent();
        if let Some(record) = &mut self.record.open {
            record.pane_menu = None;
            record.focus = Side::Shown;
            if record.split.take().is_some() {
                if side == Side::Shown {
                    self.terminal = self.beside.take();
                    record.picked = self.terminal.as_ref().and_then(|held| held.agent.clone());
                }
            } else if side == Side::Shown {
                record.picked = next.or(agent);
            }
        }
        if let Some(window) = &self.pop_window {
            window(n, Window::Open, &title);
        }
        self.sync_pane();
        self.read_launches();
    }

    /// Brings the `n`th pop-out window forward.
    pub fn show_pop_out(&mut self, n: usize) {
        if let Some(window) = &self.pop_window {
            window(n, Window::Focus, "");
        }
    }

    /// The `n`th pop-out window was closed: its pane is given back, and a record that was
    /// waiting on it draws it again.
    pub fn pop_closed(&mut self, n: usize) {
        self.give_back(Side::Popped(n));
        for held in [&mut self.terminal, &mut self.beside, &mut self.step]
            .into_iter()
            .chain(self.popped.iter_mut())
            .flatten()
            .filter(|held| held.said == Some(pops_full()))
        {
            held.said = None;
        }
        self.pop_outs[n] = None;
        self.sync_pane();
        self.read_launches();
    }

    /// Opens the `n`th pop-out's pane again on the agent it showed, as Reconnect asks.
    fn attach_popped(&mut self, n: usize) {
        let (Some(out), Some(go_to)) = (&self.pop_outs[n], &self.go_to) else {
            return;
        };
        let held = self.popped[n].as_ref();
        let (agent, run) = (
            held.and_then(|held| held.agent.clone()),
            held.and_then(|held| held.run.clone()),
        );
        let (cols, rows) = held
            .map(|held| held.size())
            .map_or(OPEN_AT, |(cols, rows)| (cols.into(), rows.into()));
        let opened = self.opened + 1;
        let terminal = run.is_none().then(|| agent.clone()).flatten();
        let payload = TerminalPayload {
            installation: out.installation.clone(),
            pane: opened.to_string(),
            run_id: run.clone(),
            agent: agent.clone().filter(|_| terminal.is_none()),
            terminal,
            cols,
            rows,
        };
        let tab = go_to(payload, out.machine.clone(), opened);
        if let Some(old) = self.popped[n].take() {
            old.tab.leave();
        }
        self.opened = opened;
        self.popped[n] = Some(Held {
            id: opened,
            agent,
            run,
            said: None,
            tab,
        });
    }

    /// Splits the Terminal tab, drawing the next of the Task's agents beside the one shown; or
    /// closes the split, keeping the focused side's pane.
    pub fn toggle_split(&mut self) {
        let side = self.focused_side();
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.split.take().is_some() {
            record.focus = Side::Shown;
            if side == Side::Beside {
                let kept = self.beside.take();
                record.picked = kept.as_ref().and_then(|held| held.agent.clone());
                self.give_back(Side::Shown);
                self.terminal = kept;
            } else {
                self.give_back(Side::Beside);
            }
            self.read_launches();
            return;
        }
        let Some(next) = self.next_agent() else {
            return;
        };
        if let Some(record) = &mut self.record.open {
            record.split = Some(next);
        }
        self.attach_pane(Side::Beside);
    }

    /// The open record's Task chat as a tab: the board's `chat` while it serves one, else the
    /// one its host answered `task_chat` with.
    pub(crate) fn chat_tab(&self) -> Option<agents::AgentTab> {
        let record = self.record.open.as_ref()?;
        let served = self.task_of_record().and_then(|task| task.chat.as_ref());
        let opened = self.chat_opened(record);
        let terminal = served
            .map(|chat| chat.terminal.clone())
            .or_else(|| opened.map(|chat| chat.terminal.clone()))?;
        Some(agents::AgentTab {
            name: terminal,
            run: String::new(),
            label: "Task chat".into(),
            state: served.map_or_else(|| "idle".into(), |chat| chat.status.clone()),
            now: None,
            shown: false,
            chat: true,
        })
    }

    fn chat_opened(&self, record: &Record) -> Option<&TaskChatSuccessOpenedChat> {
        let task = record.task.clone()?;
        self.task_chats.get(&(record.installation.clone(), task))
    }

    /// The Terminal tab's strip: the Task chat first, then the Task's live agents.
    pub(crate) fn terminal_tabs(&self) -> Vec<agents::AgentTab> {
        let agents = self
            .task_of_record()
            .map(|task| agents::agent_tabs(&task.agents, None))
            .unwrap_or_default();
        self.chat_tab().into_iter().chain(agents).collect()
    }

    /// "harness · model" of the open record's Task chat `terminal`.
    fn chat_runs(&self, terminal: &str) -> Option<String> {
        let record = self.record.open.as_ref()?;
        let served = self
            .task_of_record()
            .and_then(|task| task.chat.as_ref())
            .filter(|chat| chat.terminal == terminal)
            .map(|chat| (chat.harness.clone(), chat.model.clone()));
        let opened = self
            .chat_opened(record)
            .filter(|chat| chat.terminal == terminal)
            .map(|chat| (chat.harness.clone(), chat.model.clone()));
        served
            .or(opened)
            .map(|(harness, model)| format!("{harness} · {model}"))
    }

    /// How a terminal attaches to the open record's Task chat `terminal`: as its host answered,
    /// else core's own `hc attach`.
    pub(crate) fn chat_attach(&self, terminal: &str) -> String {
        self.record
            .open
            .as_ref()
            .and_then(|record| self.chat_opened(record))
            .filter(|chat| chat.terminal == terminal)
            .map_or_else(
                || format!("hc attach {terminal}"),
                |chat| chat.attach.clone(),
            )
    }

    /// The agent after the one shown in the Terminal tab's strip, which a split draws beside it.
    pub fn next_agent(&self) -> Option<String> {
        let shown = self
            .terminal
            .as_ref()
            .and_then(|held| held.agent.as_deref());
        let installation = &self.record.open.as_ref()?.installation;
        let tabs = self.terminal_tabs();
        let at = tabs.iter().position(|tab| Some(tab.name.as_str()) == shown);
        let after = at.map_or(0, |at| at + 1);
        tabs.iter()
            .cycle()
            .skip(after)
            .take(tabs.len())
            .find(|tab| {
                Some(tab.name.as_str()) != shown
                    && self.popped_at(installation, &tab.name).is_none()
            })
            .map(|tab| tab.name.clone())
    }

    /// Reads `item` of the open record once, in parts from offset 0, as `run_file` does.
    pub fn read_item(&mut self, item: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.items.contains_key(item) {
            return;
        }
        record.items.insert(item.into(), Item::Reading);
        let (installation, record_run, serial) = (
            record.installation.clone(),
            record.run.clone(),
            record.serial,
        );
        let (run, r#ref) = item_target(&record_run, item);
        self.read_part(
            installation,
            run,
            serial,
            item.to_string(),
            r#ref,
            Vec::new(),
        );
    }

    /// Opens `item` under its Evidence row, read the first time, or closes it.
    pub fn toggle_evidence(&mut self, item: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if let Some(at) = record.expanded.iter().position(|one| one == item) {
            record.expanded.remove(at);
            return;
        }
        record.expanded.push(item.into());
        // One that could not be read is tried again as it is opened again.
        if matches!(record.items.get(item), Some(Item::Failed(_))) {
            self.reread_item(item);
        } else {
            self.read_item(item);
        }
    }

    /// Reads `item` again, as when the host has changed it.
    pub fn reread_item(&mut self, item: &str) {
        if let Some(record) = &mut self.record.open {
            record.items.remove(item);
        }
        self.read_item(item);
    }

    fn read_part(
        &mut self,
        installation: String,
        run: String,
        serial: u64,
        item: String,
        r#ref: String,
        bytes: Vec<u8>,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let payload = RunFilePayload {
            installation: installation.clone(),
            run_id: run.clone(),
            r#ref: r#ref.clone(),
            offset: Some(Some(bytes.len() as i64)),
        };
        core.request(
            "runFile",
            payload,
            move |app: &mut App, part: Result<RunFile, _>| {
                if app
                    .record
                    .open
                    .as_ref()
                    .is_none_or(|r| r.serial != serial || r.installation != installation)
                {
                    return;
                }
                match part_read(bytes, part.map_err(|e| e.to_string())) {
                    Part::Whole(whole) => app.item_read(&item, whole),
                    Part::More(bytes) => {
                        app.read_part(installation, run, serial, item, r#ref, bytes)
                    }
                }
            },
        );
    }

    fn item_read(&mut self, item: &str, whole: Result<Vec<u8>, String>) {
        let image = whole
            .as_ref()
            .ok()
            .filter(|_| evidence::is_image(item))
            .cloned();
        let read = match (whole, image) {
            (Err(why), _) => Item::Failed(why),
            (Ok(_), Some(bytes)) => {
                let cache = self
                    .record
                    .images
                    .get_or_insert_with(|| rune::ImageCache::new(std::sync::Arc::new(|| {})));
                let image = cache.load(bytes);
                // Decoded here, on the view's thread, so the frame after draws it.
                match image.wait() {
                    Ok(_) => Item::Image(image),
                    Err(why) => Item::Failed(format!("This image could not be read: {why}")),
                }
            }
            (Ok(bytes), None) => Item::Read(bytes),
        };
        if let Some(record) = &mut self.record.open {
            record.items.insert(item.into(), read);
        }
        if item.starts_with("diff:") {
            self.diff_part_read(item);
        }
        self.opened_aside(item);
    }
}

/// The Run and `runFile` ref an item key names: `run:{run}:{ref}` for another Run's item,
/// else the open record's Run and the key itself.
pub fn item_target(record_run: &str, key: &str) -> (String, String) {
    if let Some(rest) = key.strip_prefix("run:")
        && let Some((run, r#ref)) = rest.split_once(':')
    {
        return (run.into(), r#ref.into());
    }
    (record_run.into(), key.into())
}

/// Each plan file's stamp as a record gives it, past which a copy of the file read is stale.
pub(crate) fn plan_stamps(detail: Option<&Detail>) -> HashMap<String, String> {
    let Some(plan) = detail.and_then(|d| d.plan.as_ref()) else {
        return HashMap::new();
    };
    let revised = plan.sent.iter().flat_map(|s| &s.revised);
    let tickets = plan.tickets.iter();
    let mut stamps = HashMap::<String, String>::new();
    revised
        .map(|c| (c.file.clone(), format!("{:?}", c.sections)))
        .chain(std::iter::once((
            "SPEC.md".into(),
            format!("{:?}", plan.spec_stamp),
        )))
        .chain(tickets.map(|t| (format!("issues/{}", t.file), format!("{:?}", t.stamp))))
        .for_each(|(file, stamp)| stamps.entry(file).or_default().push_str(&stamp));
    stamps
}

/// What the parts read so far come to: the whole item or why not, or its bytes to read on from.
enum Part {
    Whole(Result<Vec<u8>, String>),
    More(Vec<u8>),
}

fn part_read(mut bytes: Vec<u8>, part: Result<RunFile, String>) -> Part {
    let part = match part {
        Ok(part) => part,
        Err(why) => return Part::Whole(Err(why)),
    };
    if matches!(part.encoding, Encoding::Utf8) && bytes.is_empty() {
        return Part::Whole(Ok(part.content.into_bytes()));
    }
    let read = match base64::engine::general_purpose::STANDARD.decode(part.content) {
        Ok(read) => read,
        Err(e) => return Part::Whole(Err(format!("This part could not be decoded: {e}"))),
    };
    let done = read.is_empty();
    bytes.extend(read);
    if done || bytes.len() as i64 >= part.size {
        Part::Whole(Ok(bytes))
    } else {
        Part::More(bytes)
    }
}

/// A large item of a Run's whole, its parts read from `offset` on as Desktop's view does.
pub fn run_file(client: &Client, installation: &str, run: &str, item: &str) -> Option<String> {
    let mut bytes = Vec::new();
    loop {
        let part: RunFile = client
            .request::<_, RunFile, Value>(
                "runFile",
                RunFilePayload {
                    installation: installation.into(),
                    run_id: run.into(),
                    r#ref: item.into(),
                    offset: Some(Some(bytes.len() as i64)),
                },
            )
            .ok()?;
        match part_read(bytes, Ok(part)) {
            Part::Whole(whole) => return whole.ok().and_then(|b| String::from_utf8(b).ok()),
            Part::More(more) => bytes = more,
        }
    }
}

/// A Run's diff as one patch: its files from `runDetail`, each file's patch from `runFile`;
/// or why there is none.
pub fn run_diff(client: &Client, installation: &str, run: &str) -> Result<String, String> {
    let payload = RunDetailPayload {
        installation: installation.into(),
        run_id: run.into(),
    };
    let mut records = client.stream::<_, KeptRecord, Value>("runDetail", payload);
    let files = loop {
        let kept = records
            .next()
            .ok_or("runDetail ended")?
            .map_err(|e| e.to_string())?;
        if let Some(diff) = kept.detail.and_then(|d| d.diff) {
            break diff.files;
        }
    };
    Ok(files
        .iter()
        .filter_map(|file| run_file(client, installation, run, &format!("diff:{}", file.path)))
        .collect())
}

pub(crate) fn flow_of(board: &mut App) -> Option<&mut flow::FlowMap> {
    board.flow.as_mut()
}

fn flow_target_of(record: &Record, map: &flow::FlowMap) -> Option<flow::model::Target> {
    let spot = map.inspected()?;
    let node = flow::node_at(&map.flow, &spot)?;
    let linked = record.entry.as_ref().filter(|entry| {
        node.runs
            .iter()
            .any(|one| &one.id == *entry && one.link.clone().flatten().is_some())
    });
    Some(match linked {
        Some(entry) => flow::model::Target::Change {
            step: spot,
            entry: entry.clone(),
            micro: record.micro.clone(),
        },
        None => flow::model::Target::Step(spot),
    })
}

/// What ran `agent`, as its Run's record says: "harness · model", "default" for the harness's own.
fn runs_said(launches: &[DetailAgent], agent: Option<&str>) -> Option<String> {
    let ran = launches
        .iter()
        .rev()
        .find(|a| Some(a.agent.as_str()) == agent)?;
    Some(format!(
        "{} · {}",
        ran.harness,
        ran.model.as_deref().unwrap_or("default")
    ))
}

fn open_question_of(node: &NodeRun) -> Option<String> {
    node.questions
        .iter()
        .find(|q| q.id.is_some() && q.open.unwrap_or(q.answered.is_none()))
        .and_then(|q| q.id.clone())
}

/// A Change run chosen on Flow: its embedded summary at once, and its own record once read.
pub struct ChildDetail<'a> {
    pub change: flow::model::Change,
    pub detail: Option<&'a Detail>,
}

/// The selected Change run's node, with its own record's Flow lane where it has arrived.
pub struct ChildWork<'a> {
    pub change: flow::model::Change,
    pub run: Option<String>,
    pub node: NodeRun,
    pub detail: Option<&'a Detail>,
    pub lane: Option<&'a Lane>,
}

pub struct ChildProjection<'a> {
    pub work: ChildWork<'a>,
    pub live: bool,
    pub checks: Vec<&'a Verification>,
    pub slices: Vec<inspector::SliceRow>,
    pub rounds: Vec<inspector::RoundRow>,
    pub outputs: Vec<inspector::OutputRow>,
    pub log: inspector::StepLog,
    pub parts: Vec<inspector::PartTab>,
    pub part: inspector::Part,
}

/// The one read of a chosen Change run's record, beside the parent Run's.
pub struct ChildRead {
    run: String,
    read: u64,
    stop: Option<Stop>,
    kept: Option<KeptRecord>,
}

impl App {
    /// Opens the Flock chat beside Flow scoped to the open record's Task and about the
    /// selected Step's or Change run's breadcrumb.
    pub fn discuss_in_flock(&mut self) {
        let Some(record) = self.record.open.as_ref() else {
            return;
        };
        let installation = record.installation.clone();
        let record_run = record.run.clone();
        let record_task = record.task.clone();
        let record_machine = record.machine.clone();
        let task_id = record_task.or_else(|| self.task_of_record().map(|task| task.id.clone()));
        let Some(task_id) = task_id else {
            return;
        };
        let task_name = self.task_of_record().map(|task| task.name.clone());
        let target = self.flow_target();
        let context = match (&self.flow, target.as_ref()) {
            (Some(map), Some(target)) => {
                let graph = flow::model::graph(&map.flow, &record_run);
                let labels: Vec<String> = flow::model::crumbs(&graph, target)
                    .into_iter()
                    .map(|crumb| crumb.label)
                    .collect();
                if labels.is_empty() {
                    record_machine
                } else {
                    labels.join(" › ")
                }
            }
            _ => record_machine,
        };
        let run = match &target {
            Some(flow::model::Target::Change { .. }) => self
                .child_detail()
                .and_then(|shown| shown.change.run)
                .unwrap_or_else(|| record_run.clone()),
            _ => record_run,
        };
        let machine = overview::machine_of(self, &installation);
        let scope = collie_desktop_protocol::generated::Scope {
            installation,
            id: task_id.clone(),
            kind: Some(collie_desktop_protocol::generated::ScopeKind::Task),
        };
        collie_desktop_chat::chat::scope_to(self, Some(scope), task_name);
        self.chat
            .choose(Some(collie_desktop_protocol::generated::About {
                machine,
                task: task_id,
                run,
                name: context,
            }));
        if self.chat.popped {
            if let Some(front) = &self.nav.chat_window {
                front();
            }
        } else if !self.nav.chat.is_open() {
            self.toggle_chat();
        }
    }

    /// Shows an earlier standalone Run in Flow, remembering the current one to return to.
    pub fn flow_previous(&mut self, run: String) {
        if self.record.open.as_ref().is_some_and(|r| r.run == run) {
            return;
        }
        if self.flow_return.as_deref() == Some(run.as_str()) {
            self.flow_return = None;
        } else if self.flow_return.is_none() {
            self.flow_return = self.record.open.as_ref().map(|r| r.run.clone());
        }
        self.choose_run(run);
    }

    /// Returns from an earlier Run in Flow to the current one it was opened from.
    pub fn flow_return_to_current(&mut self) {
        if let Some(run) = self.flow_return.take() {
            self.choose_run(run);
        }
    }

    pub fn flow_filter_set(&mut self, filter: flow::model::Filter) {
        if let Some(record) = &mut self.record.open {
            record.flow_filter = filter;
        }
    }

    pub fn flow_density_set(&mut self, density: flow::model::Density) {
        if let Some(record) = &mut self.record.open {
            record.flow_density = density;
        }
    }

    pub fn flow_history_toggle(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.flow_history_open = !record.flow_history_open;
        }
    }

    pub fn flow_run_menu_toggle(&mut self, run: &str) {
        if let Some(record) = &mut self.record.open {
            record.flow_run_menu = if record.flow_run_menu.as_deref() == Some(run) {
                None
            } else {
                Some(run.to_string())
            };
        }
    }

    pub fn flow_run_menu_close(&mut self) {
        if let Some(record) = &mut self.record.open {
            record.flow_run_menu = None;
        }
    }

    pub fn flow_split_set(&mut self, ratio: f32) {
        if let Some(record) = &mut self.record.open {
            record.flow_split = ratio.clamp(0.0, 1.0);
        }
    }

    pub fn flow_split_stacked_set(&mut self, ratio: f32) {
        if let Some(record) = &mut self.record.open {
            record.flow_split_stacked = ratio.clamp(0.0, 1.0);
        }
    }

    /// The chosen Step, or the Change run of it and the micro-step chosen.
    pub fn flow_target(&self) -> Option<flow::model::Target> {
        flow_target_of(self.record.open.as_ref()?, self.flow.as_ref()?)
    }

    /// Chooses `target` on Flow, reading the record of the Change run it is in, if any.
    pub fn select(&mut self, target: flow::model::Target) {
        let (spot, entry, micro) = match target {
            flow::model::Target::Step(spot) => (spot, None, None),
            flow::model::Target::Change { step, entry, micro } => (step, Some(entry), micro),
        };
        if let Some(map) = &mut self.flow {
            map.focus = Some(spot.clone());
            map.selected = Some(spot);
        }
        if let Some(record) = &mut self.record.open {
            record.entry = entry;
            record.micro = micro;
            record.tell = TextEdit::default();
            record.decision = None;
            record.decision_text = TextEdit::default();
            record.decision_for = None;
        }
        self.step_chosen();
        self.sync_decision_draft();
    }

    fn chosen_change(&self) -> Option<flow::model::Change> {
        let flow::model::Target::Change { step, entry, .. } = self.flow_target()? else {
            return None;
        };
        let map = self.flow.as_ref()?;
        let node = flow::node_at(&map.flow, &step)?;
        let listed = node.runs.iter().find(|one| one.id == entry)?;
        Some(flow::model::change_of(listed))
    }

    pub fn child_detail(&self) -> Option<ChildDetail<'_>> {
        let change = self.chosen_change()?;
        let detail = self
            .child
            .as_ref()
            .filter(|read| Some(&read.run) == change.run.as_ref())
            .and_then(|read| read.kept.as_ref()?.detail.as_ref());
        Some(ChildDetail { change, detail })
    }

    pub fn child_work(&self) -> Option<ChildWork<'_>> {
        let target = self.flow_target()?;
        let flow::model::Target::Change { micro, .. } = target else {
            return None;
        };
        let child = self.child_detail()?;
        let change = child.change;
        let run = change.run.clone();
        let detail = child.detail;
        let flow = detail
            .and_then(|d| d.flow.as_ref())
            .and_then(|f| f.as_ref());
        let lane = flow.and_then(|f| {
            run.as_deref()
                .and_then(|run| f.lanes.iter().find(|l| l.run == run))
                .or_else(|| f.lanes.first())
        });
        let wanted = micro.or_else(|| flow::model::best_micro(&change));
        let node = wanted
            .as_deref()
            .and_then(|id| {
                lane.and_then(|l| l.nodes.iter().find(|n| n.id == id))
                    .map(flow::actions::as_run)
            })
            .or_else(|| {
                wanted.as_deref().and_then(|id| {
                    change.steps.iter().find(|step| step.id == id).map(|step| {
                        inspector::bare_run(
                            &step.id,
                            &step.label,
                            flow::model::glyph_of(step.shown),
                        )
                    })
                })
            })
            .unwrap_or_else(|| {
                inspector::bare_run(
                    &change.name,
                    &change.name,
                    flow::model::glyph_of(change.shown),
                )
            });
        Some(ChildWork {
            change,
            run,
            node,
            detail,
            lane,
        })
    }

    /// The checks of the selected Change run's Step, from its own record.
    pub fn child_checks<'a>(&self, child: &ChildWork<'a>) -> Vec<&'a Verification> {
        let Some(detail) = child.detail else {
            return Vec::new();
        };
        inspector::step_evidence(&detail.verifications, &child.node.id, None)
    }

    pub fn child_projection(&self) -> Option<ChildProjection<'_>> {
        let work = self.child_work()?;
        let record = self.record.open.as_ref()?;
        let agents = self
            .task_of_record()
            .map_or(&[][..], |t| t.agents.as_slice());
        let live = inspector::step_live(&work.node, self.record_live(), agents)
            || work
                .run
                .as_deref()
                .is_some_and(|run| self.flow_agent(&work.node, run).is_some());
        let checks = self.child_checks(&work);
        let slices = inspector::slices_of(&checks);
        let rounds = inspector::rounds_of(&checks);
        let outputs = inspector::outputs_of(work.detail, &work.node.id, work.change.mr.as_ref());
        let log = inspector::child_log(work.detail, &work.node, work.lane);
        let parts = inspector::flow_parts(
            &work.node,
            live,
            log.count,
            checks.len(),
            slices.len(),
            rounds.len(),
            outputs.len(),
        );
        let chosen = record
            .part
            .unwrap_or_else(|| inspector::flow_default_part(&work.node, live, checks.len()));
        let part = inspector::shown_part(chosen, &parts);
        Some(ChildProjection {
            work,
            live,
            checks,
            slices,
            rounds,
            outputs,
            log,
            parts,
            part,
        })
    }

    /// The parts of the selected Change run's Step work, and which is shown.
    pub fn child_parts(&self) -> Option<(Vec<inspector::PartTab>, inspector::Part)> {
        let projection = self.child_projection()?;
        Some((projection.parts, projection.part))
    }

    /// The parts of whichever work the Inspector shows: the selected Step's or Change run's.
    pub fn target_parts(&self) -> Vec<inspector::PartTab> {
        if let Some(projection) = self.child_projection() {
            return projection.parts;
        }
        self.step_work().map_or_else(Vec::new, |work| work.parts)
    }

    /// The revision the selected target's Run is shown at.
    pub fn flow_revision(&self) -> Option<Revision> {
        let record = self.record.open.as_ref()?;
        if self
            .flow_target()
            .is_some_and(|t| matches!(t, flow::model::Target::Change { .. }))
            && let Some(detail) = self.child_work().and_then(|work| work.detail)
        {
            return detail.revision.clone();
        }
        record.detail().and_then(|d| d.revision.clone())
    }

    /// The revision the Run `run` is shown at, whether it is the open record or the child read.
    pub fn revision_of_run(&self, run: &str) -> Option<Revision> {
        if let Some(record) = self.record.open.as_ref()
            && record.run == run
        {
            return record.detail().and_then(|detail| detail.revision.clone());
        }
        self.child
            .as_ref()
            .filter(|child| child.run == run)
            .and_then(|child| child.kept.as_ref()?.detail.as_ref()?.revision.clone())
    }

    /// Reads the chosen Change run's record, and no other: a read of one no longer chosen stops.
    fn follow_child(&mut self) {
        let wanted = self
            .record
            .open
            .as_ref()
            .zip(self.chosen_change().and_then(|change| change.run))
            .map(|(record, run)| (record.installation.clone(), run));
        let same = self.child.as_ref().is_some_and(|read| {
            Some(&read.run) == wanted.as_ref().map(|(_, run)| run) && read.stop.is_some()
        });
        if same {
            return;
        }
        if let Some(stop) = self.child.take().and_then(|read| read.stop) {
            stop();
        }
        let (Some((installation, run)), Some(core)) = (wanted, self.core.clone()) else {
            return;
        };
        self.launch_read_serial += 1;
        let read = self.launch_read_serial;
        let stop = core.stream_until(
            "runDetail",
            RunDetailPayload {
                installation,
                run_id: run.clone(),
            },
            move |app: &mut App, heard: Result<KeptRecord, _>| match heard {
                Ok(kept) => app.child_heard(read, kept),
                Err(_) => app.child_read_ended(read),
            },
            move |app: &mut App| app.child_read_ended(read),
        );
        self.child = Some(ChildRead {
            run,
            read,
            stop: Some(stop),
            kept: None,
        });
    }

    fn child_heard(&mut self, read: u64, kept: KeptRecord) {
        if let Some(child) = self.child.as_mut().filter(|c| c.read == read)
            && kept.detail.as_ref().is_some_and(|d| d.id == child.run)
        {
            child.kept = Some(kept);
        }
        self.sync_decision_draft();
    }

    /// Drops a child read that failed or ended; the next read or selection opens it again.
    fn child_read_ended(&mut self, read: u64) {
        if !self.child.as_ref().is_some_and(|child| child.read == read) {
            return;
        }
        if let Some(stop) = self.child.take().and_then(|child| child.stop) {
            stop();
        }
    }
}
