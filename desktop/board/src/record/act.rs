//! A gesture on a record sent as one `act` request, said back in the record: what it did, or
//! why not, with Try again sending the same request. A copy of `actionRunner` in
//! `desktop/src/shared/actions.ts`.

use crate::App;
use crate::board::questionnaire::Event;
use collie_desktop_protocol::generated::Question;
use collie_desktop_protocol::generated::{
    ActPayload, ActPayloadAction, CriterionTick, CriterionTickTag, Dispose, DisposeTag, Settled,
};
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};

/// What the last gesture came to, shown under the record's header.
#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub said: String,
    pub failed: bool,
    /// What Try again sends again, under the same request.
    pub again: Option<Sent>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Sent {
    pub installation: String,
    pub action: ActPayloadAction,
    pub request: String,
    /// An offer's input, which the generated `Invoke` cannot carry.
    pub input: Option<serde_json::Value>,
    /// What follows once it is done, on every try.
    pub after: After,
}

/// What a gesture does once its action is done.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum After {
    #[default]
    Nothing,
    /// The review comment drafts it carried go, those edited since staying.
    ClearDrafts { sent: Vec<super::review::Draft> },
    /// Another action, sent as a gesture of its own.
    Then(Box<(ActPayloadAction, After)>),
    /// The Task post composer empties, unless its words changed since.
    Posted(String),
    /// A follow-up Run started: the drafts it carried go and Send back closes.
    SentBack { sent: Vec<super::review::Draft> },
    /// A Run was marked superseded: the Task's Runs are read again. `took` names the Run a
    /// take-over started and the number of the Run it took over, for a failure to say so.
    Superseded { took: Option<(String, usize)> },
    /// A take-over's offer started: Run `n`, `run`, is marked superseded by the Run it started.
    TookOver { run: String, n: usize },
    /// A criterion was ticked or unticked: the Task's context is read again.
    Ticked,
}

/// `run` marked superseded by `by`.
pub fn superseded(run: &str, by: &str) -> ActPayloadAction {
    ActPayloadAction::Dispose(Dispose {
        tag: DisposeTag::Dispose,
        run_id: run.into(),
        kind: Settled::Superseded,
        r#ref: by.into(),
    })
}

/// The Run an offer's start answered with, as Desktop's core says it: `Started <run>`, then
/// any notice after `. `.
fn started_run(said: &str) -> Option<String> {
    let rest = said.strip_prefix("Started ")?;
    let run = rest.split(". ").next()?.split_whitespace().next()?;
    Some(run.to_string())
}

/// A request id the host takes once, the same on every try of one gesture.
pub fn new_request() -> String {
    let random = |salt: u64| {
        let mut hash = RandomState::new().build_hasher();
        hash.write_u64(salt);
        hash.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos()),
        );
        hash.finish()
    };
    let (a, b) = (random(1), random(2));
    let b = (b & 0x0fff_3fff_ffff_ffff) | 0x4000_8000_0000_0000;
    format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 0xffff,
        b >> 48,
        (b >> 32) & 0xffff,
        b & 0xffff_ffff_ffff
    )
}

impl App {
    /// Sends `action` once, under a new request, and `after` once it is done.
    pub fn act_in_record(&mut self, installation: String, action: ActPayloadAction, after: After) {
        let sent = Sent {
            installation,
            action,
            request: new_request(),
            input: None,
            after,
        };
        self.act_again(sent);
    }

    /// Sends a gesture again, under its own request; the host takes it once.
    pub fn act_again(&mut self, sent: Sent) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let unsent = self.unsent();
        let payload = ActPayload {
            installation: sent.installation.clone(),
            action: sent.action.clone(),
            request: Some(Some(sent.request.clone())),
            unsent: unsent.map(Some),
        };
        let mut payload = serde_json::to_value(payload).unwrap_or_default();
        if let Some(input) = &sent.input {
            payload["action"]["input"] = input.clone();
        }
        self.record.sending = true;
        core.request(
            "act",
            payload,
            move |app: &mut App, answer: Result<String, _>| {
                app.record.sending = false;
                match answer {
                    Ok(said) => {
                        app.record.notice = Some(Notice {
                            said: said.clone(),
                            failed: false,
                            again: None,
                        });
                        app.after(sent.installation, sent.after, &said);
                    }
                    Err(why) => {
                        if let (After::SentBack { .. }, Some(form)) = (
                            &sent.after,
                            app.record.open.as_mut().and_then(|r| r.send_back.as_mut()),
                        ) {
                            form.refused = Some(why.to_string());
                        }
                        let said = match &sent.after {
                            After::Superseded {
                                took: Some((started, n)),
                            } => format!(
                                "{started} started, but Run {n} was not marked superseded: {why}"
                            ),
                            _ => why.to_string(),
                        };
                        app.record.notice = Some(Notice {
                            said,
                            failed: true,
                            again: Some(sent),
                        })
                    }
                }
            },
        );
    }

    fn clear_sent(&mut self, sent: &[super::review::Draft]) {
        // The Task's other Runs keep some of what was sent.
        for drafts in self.record.drafts.values_mut() {
            *drafts = super::review::clear_sent(drafts, sent);
        }
    }

    fn after(&mut self, installation: String, after: After, said: &str) {
        match after {
            After::Superseded { .. } => self.retry_task_runs(),
            After::TookOver { run, n } => {
                self.retry_task_runs();
                let Some(started) = started_run(said) else {
                    self.record.notice = Some(Notice {
                        said: format!(
                            "{said}, but Run {n} was not marked superseded: the new Run was not named"
                        ),
                        failed: true,
                        again: None,
                    });
                    return;
                };
                let took = Some((started.clone(), n));
                self.act_in_record(
                    installation,
                    superseded(&run, &started),
                    After::Superseded { took },
                );
            }
            After::Nothing => {}
            After::Ticked => {
                if let Some(record) = &mut self.record.open {
                    record.live.asked = None;
                }
                self.read_task_context();
            }
            After::ClearDrafts { sent } => self.clear_sent(&sent),
            After::SentBack { sent } => {
                self.clear_sent(&sent);
                if let Some(record) = &mut self.record.open {
                    record.send_back = None;
                }
            }
            After::Posted(said) => {
                if let Some(record) = &mut self.record.open
                    && record.live.post.text.trim() == said
                {
                    record.live.post = rune::edit::TextEdit::default();
                }
            }
            After::Then(next) => {
                let (action, after) = *next;
                self.act_in_record(installation, action, after);
            }
        }
    }
}

use super::{Form, Item};
use crate::board::offer_form;
use crate::flow::actions::{self, Effect};
use collie_desktop_protocol::generated::{
    FollowUp, FollowUpTag, Invoke, InvokeInput, InvokeTag, OffersSuccessItem,
    OffersSuccessItemKind, OpenLinkPayload, TaskChatSuccess, WithdrawNote, WithdrawNoteTag,
};

fn action_run(action: &ActPayloadAction) -> Option<&str> {
    match action {
        ActPayloadAction::Answer(a) => Some(&a.run_id),
        ActPayloadAction::Control(c) => Some(&c.run_id),
        ActPayloadAction::Resume(r) => Some(&r.run_id),
        ActPayloadAction::SetFinding(f) => Some(&f.run_id),
        ActPayloadAction::Dispose(d) => Some(&d.run_id),
        ActPayloadAction::Seen(s) => Some(&s.run_id),
        ActPayloadAction::Steer(s) => Some(&s.run_id),
        ActPayloadAction::Deliver(d) => Some(&d.run_id),
        ActPayloadAction::WithdrawNote(w) => Some(&w.run_id),
        ActPayloadAction::FollowUp(f) => Some(&f.run_id),
        ActPayloadAction::Invoke(i) => Some(&i.run_id),
        _ => None,
    }
}

impl App {
    fn revision_for_action(
        &self,
        action: &ActPayloadAction,
    ) -> Option<collie_desktop_protocol::generated::Revision> {
        match action_run(action) {
            Some(run) => self.revision_of_run(run),
            None => self.flow_revision(),
        }
    }

    /// What pressing a Flow or lane action does: sends it, opens its form, or shows its part.
    pub fn run_effect(&mut self, effect: Effect) {
        // The board's own questions for the open Run, which carry Hold and steering.
        let on_board: Vec<Question> = match &self.record.open {
            Some(record) => self
                .machines
                .iter()
                .filter(|m| m.machine.installation == record.installation)
                .flat_map(|m| &m.cards)
                .flat_map(crate::board::answers::open_questions)
                .filter(|q| q.run == record.run)
                .cloned()
                .collect(),
            None => Vec::new(),
        };
        let revision = match &effect {
            Effect::Write(write) => self.revision_for_action(write),
            Effect::Text { write, .. } => self.revision_for_action(write),
            _ => self.flow_revision(),
        };
        let Some(record) = &mut self.record.open else {
            return;
        };
        let installation = record.installation.clone();
        match effect {
            Effect::Write(write) => {
                let write = actions::shown_at(write, revision.as_ref());
                self.act_in_record(installation, write, After::Nothing);
            }
            Effect::Text {
                write,
                initial,
                retry,
                withdraw,
            } => {
                let title = match &write {
                    ActPayloadAction::FollowUp(_) => "Follow-up run".to_string(),
                    _ if retry.is_some() => "Retry with a note".into(),
                    ActPayloadAction::Deliver(d) if d.agent.is_some() => "Tell the agent".into(),
                    _ => "Note for the Step".into(),
                };
                record.form = Some(Form::Text {
                    title,
                    installation,
                    write,
                    retry,
                    withdraw,
                    revision,
                    edit: rune::edit::TextEdit::new(initial.unwrap_or_default()),
                });
            }
            Effect::Answer(questions) => {
                let run = questions.first().map(|q| q.run.clone()).unwrap_or_default();
                let questions = questions
                    .into_iter()
                    .map(|q| super::Asked {
                        board: on_board
                            .iter()
                            .find(|b| b.run == q.run && b.id == q.id)
                            .cloned(),
                        id: q.id,
                        asked: q.text,
                        options: q.options,
                        picked: None,
                        edit: rune::edit::TextEdit::default(),
                        sent: None,
                        steer: rune::edit::TextEdit::default(),
                    })
                    .collect();
                record.form = Some(Form::Answer {
                    installation,
                    run,
                    questions,
                    at: 0,
                })
            }
            Effect::Proposal(proposal) => {
                record.form = Some(Form::Proposal {
                    installation,
                    proposal,
                })
            }
            Effect::Terminal { agent, .. } => {
                record.picked = Some(agent);
                self.show_tab("terminal");
            }
            Effect::Part { part, .. } => self.show_tab(part),
            Effect::Url(url) => self.open_link_in_record(url),
            Effect::Run { run, machine } => {
                let machine = machine.unwrap_or_else(|| record.machine.clone());
                self.open_record(installation, run, machine, None);
            }
            Effect::Offer { run, offer } => self.open_offer(installation, run, offer, None),
        }
    }

    /// Asks the Run what it offers now, as the board's Start does: its module's decision at
    /// this moment, not the Step's; one that takes nothing is made at once.
    fn open_offer(
        &mut self,
        installation: String,
        run: String,
        chosen: String,
        change: Option<super::review::Change>,
    ) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let Some(record) = &mut self.record.open else {
            return;
        };
        let payload = serde_json::json!({"installation": installation, "runId": run});
        record.form = Some(Form::Offer {
            installation,
            run,
            chosen,
            offer: None,
            fields: Vec::new(),
            change,
        });
        core.request(
            "offers",
            payload,
            |app: &mut App, read: Result<Vec<OffersSuccessItem>, crate::calls::CallError>| {
                let Some(record) = &mut app.record.open else {
                    return;
                };
                let Some(Form::Offer {
                    chosen,
                    offer,
                    fields,
                    ..
                }) = &mut record.form
                else {
                    return;
                };
                let failed = |said: String| Notice {
                    said,
                    failed: true,
                    again: None,
                };
                let named = match read {
                    Ok(read) => read
                        .into_iter()
                        .find(|o| crate::board::offer_key(o) == *chosen || o.id == *chosen),
                    Err(why) => {
                        record.form = None;
                        app.record.notice = Some(failed(why.0));
                        return;
                    }
                };
                let Some(named) = named else {
                    record.form = None;
                    app.record.notice = Some(failed("The Run no longer offers this.".into()));
                    return;
                };
                *fields = offer_form::entries_for(named.arguments.as_ref());
                let at_once =
                    !offer_form::asks_before_taking(&named) && named.unavailable.is_none();
                *offer = Some(named);
                if at_once {
                    app.make_offer_in_record();
                }
            },
        );
    }

    pub fn make_offer_in_record(&mut self) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if let Some(Form::Offer {
            change: Some(change),
            ..
        }) = &record.form
            && moved_from(record, change).is_some()
        {
            return;
        }
        let Some(Form::Offer {
            offer: Some(offer),
            fields,
            ..
        }) = &mut record.form
        else {
            return;
        };
        if offer.unavailable.is_some() {
            return;
        }
        let Some(input) = offer_form::read_form(offer.arguments.as_ref(), fields) else {
            return;
        };
        let Some(Form::Offer {
            installation,
            run,
            offer: Some(offer),
            change,
            ..
        }) = record.form.take()
        else {
            return;
        };
        let run = offer.run.clone().unwrap_or(run);
        let head = change.map(|change| change.head);
        let request = match &head {
            Some(head) => format!("{run}:{}:{head}", offer.id),
            None => new_request(),
        };
        let sent = Sent {
            installation,
            action: ActPayloadAction::Invoke(Invoke {
                tag: InvokeTag::Invoke,
                run_id: run,
                offer: offer.id.clone(),
                input: InvokeInput {},
                head,
                reviewed: None,
            }),
            request,
            input: Some(input),
            after: After::Nothing,
        };
        self.act_again(sent);
    }

    /// Asks what the open Run offers, for a change's tab and Review & test to draw.
    pub(super) fn read_ships(&mut self) {
        let (Some(core), Some(record)) = (self.core.clone(), &mut self.record.open) else {
            return;
        };
        record.offers_at = record.detail().map(|d| d.status.clone());
        let (installation, run, serial) = (
            record.installation.clone(),
            record.run.clone(),
            record.serial,
        );
        let payload = serde_json::json!({"installation": installation, "runId": run});
        core.request(
            "offers",
            payload,
            move |app: &mut App, read: Result<Vec<OffersSuccessItem>, crate::calls::CallError>| {
                let Some(record) = app.record.open.as_mut().filter(|r| {
                    r.serial == serial && r.run == run && r.installation == installation
                }) else {
                    return;
                };
                let read = read.unwrap_or_default();
                record.follows_up = read.iter().any(|offer| {
                    offer.kind == OffersSuccessItemKind::FollowUp
                        && offer.unavailable.is_none()
                        && offer.run.as_ref().is_none_or(|r| *r == record.run)
                });
                record.offers = read;
            },
        );
    }

    /// Takes one of the open Run's offers, asked afresh and confirmed where it says what it does.
    pub fn take_offer(&mut self, offer: String) {
        let Some(record) = &self.record.open else {
            return;
        };
        let (installation, run) = (record.installation.clone(), record.run.clone());
        self.open_offer(installation, run, offer, None);
    }

    /// Ticks the Task's criterion `at`, or unticks it where a human's tick says it is met.
    pub fn tick_criterion(&mut self, at: usize) {
        let Some(record) = &self.record.open else {
            return;
        };
        let (Some(task), Some(Ok(Some(context)))) = (&record.task, &record.context) else {
            return;
        };
        let Some(criterion) = context.criteria.as_deref().and_then(|all| all.get(at)) else {
            return;
        };
        let tick = ActPayloadAction::CriterionTick(CriterionTick {
            tag: CriterionTickTag::CriterionTick,
            task: task.clone(),
            ticket: criterion.ticket.clone(),
            criterion: criterion.criterion.clone(),
            ticked: !super::review::human_ticked(criterion),
        });
        self.act_in_record(record.installation.clone(), tick, After::Ticked);
    }

    /// Takes an offer that ships the change shown, at the head its tab shows, once confirmed.
    pub fn ship_change(&mut self, offer: String) {
        let Some(change) = self.diff.as_ref().and_then(|tab| tab.source.clone()) else {
            return;
        };
        let Some(record) = &self.record.open else {
            return;
        };
        let (installation, run) = (record.installation.clone(), record.run.clone());
        self.open_offer(installation, run, offer, Some(change));
    }

    /// The board's question at `at` of the answer form, with its installation and Machine.
    fn board_question(&self, at: usize) -> Option<(String, String, Question)> {
        let record = self.record.open.as_ref()?;
        let Some(Form::Answer { questions, .. }) = &record.form else {
            return None;
        };
        let question = questions.get(at)?.board.clone()?;
        Some((
            record.installation.clone(),
            record.machine.clone(),
            question,
        ))
    }

    /// Whether the answer form's question `at` has nothing more to send: answered, or gone.
    pub fn question_settled(&self, at: usize) -> bool {
        match self.board_question(at) {
            Some((installation, _, question)) => {
                self.questionnaire_of(&installation, &question)
                    .view()
                    .settled
            }
            None => self
                .record
                .open
                .as_ref()
                .and_then(|r| match &r.form {
                    Some(Form::Answer { questions, .. }) => questions.get(at),
                    _ => None,
                })
                .is_none_or(|q| q.sent.is_some()),
        }
    }

    /// The question the answer form shows: the one chosen, or once it is answered the next
    /// still open; none once every one is, and the form is done.
    pub fn question_shown(&self) -> Option<usize> {
        let Some(Form::Answer { questions, at, .. }) =
            self.record.open.as_ref().and_then(|r| r.form.as_ref())
        else {
            return None;
        };
        let n = questions.len();
        (0..n)
            .map(|step| (at + step) % n)
            .find(|i| !self.question_settled(*i))
    }

    /// Feeds the board's questionnaire for the question shown one event.
    fn step_shown(&mut self, event: Event) {
        let Some(at) = self.question_shown() else {
            return;
        };
        let Some((installation, machine, question)) = self.board_question(at) else {
            return;
        };
        self.step_question(&installation, &machine, &question, event, false);
    }

    /// Picks a row of the question shown, Hold the Run among them.
    pub fn pick_in_record(&mut self, id: String) {
        self.step_shown(Event::Pick(id));
    }

    /// Answers the question shown with the row picked or the words typed.
    pub fn answer_in_record(&mut self) {
        let Some(at) = self.question_shown() else {
            return;
        };
        if self.board_question(at).is_none() {
            self.send_form(None);
            return;
        }
        let typed = self.typed_at(at, |q| &q.edit);
        self.step_shown(Event::Type(typed));
        self.step_shown(Event::Submit(new_request()));
    }

    /// Sends the steering words to the agent instead of an answer.
    pub fn steer_in_record(&mut self) {
        let Some(at) = self.question_shown() else {
            return;
        };
        // Words left in the field are sent; with none, the words kept from a send that failed.
        let draft = self.typed_at(at, |q| &q.steer);
        if !draft.trim().is_empty() {
            self.step_shown(Event::Draft(draft));
        }
        self.step_shown(Event::Steer(new_request()));
        let sending = self
            .board_question(at)
            .is_some_and(|(i, _, q)| self.questionnaire_of(&i, &q).view().sending);
        if sending
            && let Some(Form::Answer { questions, .. }) =
                self.record.open.as_mut().and_then(|r| r.form.as_mut())
        {
            questions[at].steer = rune::edit::TextEdit::default();
        }
    }

    fn typed_at(&self, at: usize, field: fn(&super::Asked) -> &rune::edit::TextEdit) -> String {
        match self.record.open.as_ref().and_then(|r| r.form.as_ref()) {
            Some(Form::Answer { questions, .. }) => questions
                .get(at)
                .map(|q| field(q).text.clone())
                .unwrap_or_default(),
            _ => String::new(),
        }
    }

    /// Shows the answer form's question `at`.
    pub fn show_question(&mut self, to: usize) {
        if let Some(Form::Answer { questions, at, .. }) =
            self.record.open.as_mut().and_then(|r| r.form.as_mut())
            && to < questions.len()
        {
            *at = to;
        }
    }

    /// Edits a note already sent: it is withdrawn, and the new words delivered in its place.
    pub fn edit_note(&mut self, run: String, step: String, note: String, text: String) {
        if !self.record_live() {
            return;
        }
        let revision = self.revision_of_run(&run);
        let Some(record) = &mut self.record.open else {
            return;
        };
        record.form = Some(Form::Text {
            title: "Edit note".into(),
            installation: record.installation.clone(),
            write: actions::deliver(&run, Some(step), None, None, ""),
            retry: None,
            withdraw: Some(note),
            revision,
            edit: rune::edit::TextEdit::new(text),
        });
    }

    /// Opens a fresh steering note for the selected Step or Change run.
    pub fn attach_note(&mut self) {
        if !self.record_live() {
            return;
        }
        let child = self.child_work().and_then(|work| {
            work.run
                .clone()
                .map(|run| (run, work.node.id.clone(), work.node.title.clone()))
        });
        let parent = if child.is_none() {
            self.step_work().map(|work| {
                (
                    work.spot.run.clone(),
                    work.parent.id.clone(),
                    work.parent.title.clone(),
                )
            })
        } else {
            None
        };
        let Some((run, step, title)) = child.or(parent) else {
            return;
        };
        let Some(revision) = self.revision_of_run(&run) else {
            return;
        };
        let Some(record) = &mut self.record.open else {
            return;
        };
        record.form = Some(Form::Text {
            title: format!("Note for {title}"),
            installation: record.installation.clone(),
            write: actions::deliver(&run, Some(step), None, None, ""),
            retry: None,
            withdraw: None,
            revision: Some(revision),
            edit: rune::edit::TextEdit::default(),
        });
    }

    /// Sends the inline message to the selected Step's or Change run's agent.
    pub fn send_tell(&mut self) {
        if !self.record_live() {
            return;
        }
        let Some(record) = self.record.open.as_ref() else {
            return;
        };
        let text = record.tell.text.trim().to_string();
        if text.is_empty() {
            return;
        }
        let installation = record.installation.clone();
        let child = self.child_work().and_then(|work| {
            let run = work.run.clone()?;
            Some((run.clone(), self.flow_agent(&work.node, &run)?))
        });
        let parent = if child.is_none() {
            self.step_work().and_then(|work| {
                Some((
                    work.spot.run.clone(),
                    self.flow_agent(&work.node, &work.spot.run)?,
                ))
            })
        } else {
            None
        };
        let Some((run, agent)) = child.or(parent) else {
            return;
        };
        let revision = self.revision_of_run(&run);
        let action = actions::shown_at(
            actions::deliver(&run, None, Some(agent), None, &text),
            revision.as_ref(),
        );
        if let Some(record) = &mut self.record.open {
            record.tell = rune::edit::TextEdit::default();
        }
        self.act_in_record(installation, action, After::Nothing);
    }

    /// Answers the inline decision of `run` with the option picked or typed.
    pub fn answer_inline(&mut self, run: String, decision: String, value: String) {
        if !self.record_live() {
            return;
        }
        let Some(record) = &mut self.record.open else {
            return;
        };
        if record.decision_for.as_ref() != Some(&(run.clone(), decision.clone())) {
            return;
        }
        let installation = record.installation.clone();
        record.decision = None;
        record.decision_text = rune::edit::TextEdit::default();
        self.act_in_record(
            installation,
            actions::answer(&run, &decision, &value),
            After::Nothing,
        );
    }

    /// Confirms or declines a Step's open proposal inline.
    pub fn answer_proposal(
        &mut self,
        proposal: collie_desktop_protocol::generated::Proposal,
        yes: bool,
    ) {
        if !self.record_live() {
            return;
        }
        let Some(record) = self.record.open.as_ref() else {
            return;
        };
        let installation = record.installation.clone();
        let action = if yes {
            actions::confirm(&proposal)
        } else {
            actions::decline(&proposal)
        };
        self.act_in_record(installation, action, After::Nothing);
    }

    pub fn withdraw_note(&mut self, run: String, note: String) {
        if !self.record_live() {
            return;
        }
        let Some(record) = &self.record.open else {
            return;
        };
        let installation = record.installation.clone();
        let action = ActPayloadAction::WithdrawNote(WithdrawNote {
            tag: WithdrawNoteTag::WithdrawNote,
            run_id: run,
            note,
        });
        self.act_in_record(installation, action, After::Nothing);
    }

    /// Opens "Mark superseded by…" for `run`, picking the Task's newest Run; nothing where no
    /// later Run is listed.
    pub fn mark_superseded(&mut self, run: String) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let Some(Ok(Some(read))) = &record.runs else {
            return;
        };
        let flow = self.flow.as_ref().map(|map| &map.flow);
        let later = super::runs::later_runs(read, &run, flow);
        let Some((n, state)) = super::runs::numbered(read, &run).filter(|_| !later.is_empty())
        else {
            return;
        };
        record.form = Some(Form::Supersede {
            installation: record.installation.clone(),
            run,
            n,
            state,
            later,
            picked: 0,
        });
    }

    /// Opens "Take over in a new Run…" for `run`, the Task's latest Run, with its card's offer.
    pub fn take_over_run(&mut self, run: String) {
        let card = self.task_of_record().cloned();
        let Some(record) = &mut self.record.open else {
            return;
        };
        let Some(Ok(Some(read))) = &record.runs else {
            return;
        };
        let (Some(offer), Some((n, state))) = (
            super::runs::take_over(read, &run, card.as_ref()),
            super::runs::numbered(read, &run),
        ) else {
            return;
        };
        record.form = Some(Form::TakeOver {
            installation: record.installation.clone(),
            run,
            n,
            state,
            offer,
        });
    }

    /// Sends the open form; `retry` sends the note and then resumes the Run.
    pub fn send_form(&mut self, value: Option<String>) {
        if !self.record_live() {
            return;
        }
        let Some(form) = self
            .record
            .open
            .as_mut()
            .and_then(|record| record.form.take())
        else {
            return;
        };
        match form {
            Form::Text {
                title,
                installation,
                write,
                retry,
                withdraw,
                revision: given,
                edit,
            } => {
                let said = edit.text.trim().to_string();
                if said.is_empty() {
                    if let Some(record) = &mut self.record.open {
                        record.form = Some(Form::Text {
                            title,
                            installation,
                            write,
                            retry,
                            withdraw,
                            revision: given,
                            edit,
                        });
                    }
                    return;
                }
                let resolved = given.clone().or_else(|| self.revision_for_action(&write));
                let write = actions::shown_at(actions::with_text(&write, &said), resolved.as_ref());
                if matches!(&write, ActPayloadAction::Deliver(d) if d.shown.is_none()) {
                    if let Some(record) = &mut self.record.open {
                        record.form = Some(Form::Text {
                            title,
                            installation,
                            write,
                            retry,
                            withdraw,
                            revision: given,
                            edit,
                        });
                    }
                    return;
                }
                let after = match retry {
                    Some(run) => After::Then(Box::new((actions::resume(&run), After::Nothing))),
                    None => After::Nothing,
                };
                match withdraw {
                    Some(note) => {
                        let run = match &write {
                            ActPayloadAction::Deliver(d) => d.run_id.clone(),
                            _ => String::new(),
                        };
                        let first = ActPayloadAction::WithdrawNote(WithdrawNote {
                            tag: WithdrawNoteTag::WithdrawNote,
                            run_id: run,
                            note,
                        });
                        self.act_in_record(
                            installation,
                            first,
                            After::Then(Box::new((write, after))),
                        );
                    }
                    None => self.act_in_record(installation, write, after),
                }
            }
            Form::Answer {
                installation,
                run,
                mut questions,
                at,
            } => {
                let Some(one) = questions.get_mut(at) else {
                    return;
                };
                let typed = Some(one.edit.text.trim().to_string()).filter(|t| !t.is_empty());
                let Some(said) = value.or(typed).or(one.picked.clone()) else {
                    if let Some(record) = &mut self.record.open {
                        record.form = Some(Form::Answer {
                            installation,
                            run,
                            questions,
                            at,
                        });
                    }
                    return;
                };
                let action = actions::answer(&run, &one.id, &said);
                one.sent = Some(said);
                // Each question is its own answer: the form stays on the next one still open.
                let n = questions.len();
                let next = (1..n)
                    .map(|step| (at + step) % n)
                    .find(|i| questions[*i].sent.is_none());
                if let Some(next) = next
                    && let Some(record) = &mut self.record.open
                {
                    record.form = Some(Form::Answer {
                        installation: installation.clone(),
                        run,
                        questions,
                        at: next,
                    });
                }
                self.act_in_record(installation, action, After::Nothing);
            }
            form @ Form::Offer { .. } => {
                if let Some(record) = &mut self.record.open {
                    record.form = Some(form);
                }
                self.make_offer_in_record();
            }
            Form::Supersede {
                installation,
                run,
                later,
                picked,
                ..
            } => {
                if let Some(by) = later.get(picked) {
                    let action = superseded(&run, &by.run);
                    self.act_in_record(installation, action, After::Superseded { took: None });
                }
            }
            Form::TakeOver {
                installation,
                run,
                n,
                offer,
                ..
            } => {
                let action = ActPayloadAction::Invoke(Invoke {
                    tag: InvokeTag::Invoke,
                    run_id: offer.run.clone().unwrap_or_else(|| run.clone()),
                    offer: offer.id,
                    input: InvokeInput {},
                    head: None,
                    reviewed: None,
                });
                self.act_in_record(installation, action, After::TookOver { run, n });
            }
            Form::Proposal {
                installation,
                proposal,
            } => {
                let action = if value.as_deref() == Some("decline") {
                    actions::decline(&proposal)
                } else {
                    actions::confirm(&proposal)
                };
                self.act_in_record(installation, action, After::Nothing);
            }
        }
    }

    /// Sends the Run's review comment drafts as one message, to the agent or role chosen
    /// (ADR-0051); they go once the host has taken it.
    pub fn send_review(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let drafts = self.record.drafts_of(record).to_vec();
        if drafts.is_empty() {
            return;
        }
        let Some(choice) = self.delivery_choice() else {
            return;
        };
        if choice.key == super::agents::FOLLOW_UP {
            self.open_send_back();
            return;
        }
        if choice.key == super::agents::TASK_CHAT {
            self.send_to_task_chat(drafts);
            return;
        }
        let revision = record.detail().and_then(|d| d.revision.clone());
        let (agent, to) = (choice.agent, choice.to);
        let text = super::review::compose(&drafts, self.many_mrs());
        let mut deliver = actions::deliver(&record.run, None, agent, to, &text);
        if let ActPayloadAction::Deliver(d) = &mut deliver {
            // The host records this Run's plan as sent, to show what changed since.
            d.plan = drafts
                .iter()
                .any(|d| matches!(d.anchor, super::review::Anchor::Plan { run: None, .. }))
                .then_some(true);
        }
        let write = actions::shown_at(deliver, revision.as_ref());
        let after = After::ClearDrafts { sent: drafts };
        self.act_in_record(record.installation.clone(), write, after);
    }

    /// Sends the drafts as one `task_chat` text; a host that takes no text drops the Task chat
    /// from the choices and keeps them.
    fn send_to_task_chat(&mut self, drafts: Vec<super::review::Draft>) {
        let (Some(core), Some(record), Some(task)) = (
            self.core.clone(),
            self.record.open.as_ref(),
            self.task_of_record().map(|task| task.id.clone()),
        ) else {
            return;
        };
        let installation = record.installation.clone();
        let machine = record.machine.clone();
        let text = super::review::compose(&drafts, self.many_mrs());
        let pending = (installation.clone(), task.clone());
        self.record.chat_sending.insert(pending.clone());
        core.request(
            "taskChat",
            serde_json::json!({"installation": installation, "task": task, "text": text}),
            move |app: &mut App, answer: Result<TaskChatSuccess, crate::calls::CallError>| {
                app.record.chat_sending.remove(&pending);
                let here = app.on_task(&installation, &task);
                let (said, failed) = match answer {
                    Ok(TaskChatSuccess::Opened(opened)) => {
                        app.clear_sent(&drafts);
                        app.hold_task_chat(installation, task, opened.chat);
                        ("Sent to the Task chat.".to_string(), false)
                    }
                    Ok(TaskChatSuccess::NotOffered(_)) => {
                        for shown in &mut app.machines {
                            if shown.machine.installation == installation {
                                shown.task_chat_text = false;
                            }
                        }
                        (
                            format!("{machine}'s Collie cannot send comments to the Task chat. Send them to another recipient."),
                            true,
                        )
                    }
                    Err(why) => (why.to_string(), true),
                };
                if here {
                    app.record.notice = Some(Notice {
                        said,
                        failed,
                        again: None,
                    });
                }
            },
        );
    }

    /// Whether the open record's Task chat is still to take its drafts.
    pub(crate) fn sending_to_task_chat(&self) -> bool {
        self.record.open.as_ref().is_some_and(|record| {
            record.task.as_ref().is_some_and(|task| {
                self.record
                    .chat_sending
                    .contains(&(record.installation.clone(), task.clone()))
            })
        })
    }

    /// Whether the open record's Task is planning on a host whose Task chat takes drafts.
    pub(crate) fn task_chat_takes_drafts(&self) -> bool {
        let Some(record) = &self.record.open else {
            return false;
        };
        let planning = self.task_of_record().is_some_and(|task| {
            crate::board::model::column_of(task) == crate::board::model::Column::Planning
        });
        planning
            && self
                .machines
                .iter()
                .any(|m| m.machine.installation == record.installation && m.task_chat_text)
    }

    /// The delivery choices for the open record's review comments, and the one picked.
    pub fn delivery_choices(&self) -> Vec<super::agents::DeliveryChoice> {
        let Some(record) = &self.record.open else {
            return Vec::new();
        };
        let launches = record
            .detail()
            .and_then(|d| d.agents.clone().flatten())
            .unwrap_or_default();
        let live = self
            .task_of_record()
            .map(|t| t.agents.clone())
            .unwrap_or_default();
        let preferred = match record.chosen.as_deref() {
            Some("plan") => "planner",
            _ => "implementer",
        };
        let choices = super::agents::delivery_choices(&launches, &live, None, Some(preferred));
        let choices = match choices.is_empty() && self.offers_follow_up() {
            true => vec![super::agents::follow_up_choice()],
            false => choices,
        };
        match self.task_chat_takes_drafts() {
            true => std::iter::once(super::agents::task_chat_choice())
                .chain(choices)
                .collect(),
            false => choices,
        }
    }

    /// Whether the open record's Run, reached, has a follow-up its host offers now.
    fn offers_follow_up(&self) -> bool {
        self.record.open.as_ref().is_some_and(|r| r.follows_up) && self.record_live()
    }

    /// Asks the host what the Run offers once it has drafts or Review & test is shown, and again
    /// when its status moves.
    pub(super) fn ask_follow_up(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let status = record.detail().map(|d| d.status.clone());
        let workspace = matches!(self.record_tab().as_str(), "review" | "diff");
        if (!workspace && self.record.drafts_of(record).is_empty()) || record.offers_at == status {
            return;
        }
        self.read_ships();
    }

    /// Opens Send back on a note drafted from the Checks not proved, the drafts and the
    /// criteria nobody ticked.
    pub fn open_send_back(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let drafts = self.record.drafts_of(record);
        let checks = record
            .detail()
            .map(|d| super::review::unproved(&d.verifications))
            .unwrap_or_default();
        let criteria = match &record.context {
            Some(Ok(Some(context))) => {
                super::review::unticked(context.criteria.as_deref().unwrap_or_default())
            }
            _ => Vec::new(),
        };
        let note = super::review::send_back_note(&checks, &drafts, &criteria, self.many_mrs());
        if let Some(record) = &mut self.record.open {
            record.send_back = Some(super::SendBack {
                note: rune::edit::TextEdit::new(note),
                refused: None,
            });
        }
    }

    /// Starts a follow-up Run with the note and the composed drafts; they go once it started.
    pub fn send_back(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let Some(form) = &record.send_back else {
            return;
        };
        let drafts = self.record.drafts_of(record).to_vec();
        let composed =
            (!drafts.is_empty()).then(|| super::review::compose(&drafts, self.many_mrs()));
        let text = std::iter::once(form.note.text.trim().to_string())
            .chain(composed)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        if text.is_empty() {
            return;
        }
        let (installation, run) = (record.installation.clone(), record.run.clone());
        if let Some(form) = self.record.open.as_mut().and_then(|r| r.send_back.as_mut()) {
            form.refused = None;
        }
        let write = ActPayloadAction::FollowUp(FollowUp {
            tag: FollowUpTag::FollowUp,
            run_id: run,
            text,
        });
        self.act_in_record(installation, write, After::SentBack { sent: drafts });
    }

    pub fn delivery_choice(&self) -> Option<super::agents::DeliveryChoice> {
        let choices = self.delivery_choices();
        let picked = self.record.open.as_ref().and_then(|r| r.to.clone());
        choices
            .iter()
            .find(|c| Some(&c.key) == picked.as_ref())
            .or(choices.first())
            .cloned()
    }

    /// Asks the core to open a link in the browser.
    pub fn open_link_in_record(&mut self, url: String) {
        let Some(core) = self.core.clone() else {
            return;
        };
        let serial = self.record.open.as_ref().map(|record| record.serial);
        core.request(
            "openLink",
            OpenLinkPayload { url },
            move |app: &mut App, done: Result<serde_json::Value, _>| {
                if app.record.open.as_ref().map(|record| record.serial) != serial {
                    return;
                }
                if let Err(why) = done {
                    app.record.notice = Some(Notice {
                        said: why.to_string(),
                        failed: true,
                        again: None,
                    });
                }
            },
        );
    }

    /// Opens an evidence file in the browser: read, written aside (a report confined first),
    /// and opened from there.
    pub fn open_aside(&mut self, item: String) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        if !record.opening.contains(&item) {
            record.opening.push(item.clone());
        }
        match record.items.get(&item) {
            Some(Item::Read(_)) => self.opened_aside(&item),
            Some(Item::Reading) => {}
            _ => self.reread_item(&item),
        }
    }

    pub(super) fn opened_aside(&mut self, item: &str) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        let Some(at) = record.opening.iter().position(|one| one == item) else {
            return;
        };
        record.opening.remove(at);
        let Some(Item::Read(bytes)) = record.items.get(item) else {
            return;
        };
        let name = item.split_once(':').map_or(item, |(_, name)| name);
        let path = super::evidence::aside(&record.installation, &record.run, name);
        let bytes = if super::evidence::is_report(name) {
            super::evidence::confined(&String::from_utf8_lossy(bytes)).into_bytes()
        } else {
            bytes.clone()
        };
        let written = path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|_| std::fs::write(&path, bytes));
        match written {
            Ok(()) => self.open_link_in_record(format!("file://{}", path.display())),
            Err(why) => {
                self.record.notice = Some(Notice {
                    said: format!("{name} could not be written aside to open: {why}"),
                    failed: true,
                    again: None,
                })
            }
        }
    }
}

/// The change's head now, where the record reads it at another than the one shown.
pub fn moved_from(record: &super::Record, change: &super::review::Change) -> Option<String> {
    use collie_desktop_protocol::generated::DetailMr;
    let detail = record.detail()?;
    let panels = detail
        .mr
        .iter()
        .chain(detail.mrs.iter().flatten().filter_map(|m| m.panel.as_ref()));
    panels
        .filter_map(|panel| match panel {
            DetailMr::Details(mr) if mr.url == change.mr => Some(mr.head_sha.clone()),
            _ => None,
        })
        .find(|now| !now.is_empty() && *now != change.head)
}
