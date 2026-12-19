//! What a card shows and offers: its actions (`cardActions`, `primaryAction`,
//! `dispositionActions` in `src/board-model.ts`), its merge requests (`card-mrs.ts`) and its
//! Flow strip (`flow-strip.ts`). The TypeScript stays their owner.

use super::model::{can_resume, is_settled};
use crate::status::Status;
use collie_desktop_protocol::generated::{
    Action, ApprovalRule, ApprovalRuleKind, Decision, Flow, Glyph, GlyphState, Kind, Mr, MrState,
    Offer, Park, State, Target, Task, TaskApproval,
};

/// A merge request reference: `host/group/project` (none for an old bare iid) and its number.
#[derive(Debug, Clone, PartialEq)]
pub struct MrRef {
    pub project: Option<String>,
    pub iid: String,
}

impl MrRef {
    pub fn github(&self) -> bool {
        self.project
            .as_deref()
            .and_then(|p| p.split('/').next())
            .is_some_and(|host| host.eq_ignore_ascii_case("github.com"))
    }
    fn sign(&self) -> char {
        if self.github() { '#' } else { '!' }
    }
    /// `group/project` of `host/group/project`.
    fn path(&self) -> String {
        let project = self.project.clone().unwrap_or_default();
        match project.split_once('/') {
            Some((host, rest)) if host.contains('.') && !host.starts_with('.') => rest.into(),
            _ => project,
        }
    }
    pub fn label(&self) -> String {
        match &self.project {
            None => self.iid.clone(),
            Some(_) => format!("{}{}{}", self.path(), self.sign(), self.iid),
        }
    }
    pub fn short(&self) -> String {
        let project = self.project.clone().unwrap_or_default();
        let last = project.rsplit('/').next().unwrap_or_default();
        format!("{last}{}{}", self.sign(), self.iid)
    }
    pub fn url(&self) -> Option<String> {
        let project = self.project.as_ref()?;
        let way = if self.github() {
            "pull"
        } else {
            "-/merge_requests"
        };
        Some(format!("https://{project}/{way}/{}", self.iid))
    }
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn word(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-')
}

/// The one reading of a merge request reference: an `mr:` target, a merge or pull request
/// URL, or GitHub's `owner/repo#30`; none for anything else.
pub fn read_mr_ref(text: &str) -> Option<MrRef> {
    let said = text.trim();
    if let Some(target) = said.strip_prefix("mr:") {
        if digits(target) {
            return Some(MrRef {
                project: None,
                iid: target.into(),
            });
        }
        let at = target.rfind(['!', '#'])?;
        let (project, sign, iid) = (&target[..at], &target[at..at + 1], &target[at + 1..]);
        if !digits(iid) || project.contains(|c: char| c.is_whitespace() || c == ',') {
            return None;
        }
        if project.is_empty() {
            return Some(MrRef {
                project: None,
                iid: iid.into(),
            });
        }
        let one = MrRef {
            project: Some(project.into()),
            iid: iid.into(),
        };
        return ((sign == "#") == one.github()).then_some(one);
    }
    let bare = said
        .strip_prefix("https://")
        .or_else(|| said.strip_prefix("http://"))
        .unwrap_or(said);
    let tail_number = |rest: &str| -> Option<String> {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        digits(&rest[..end]).then(|| rest[..end].to_string())
    };
    if bare.len() > 11 && bare[..11].eq_ignore_ascii_case("github.com/") {
        let parts: Vec<&str> = bare.splitn(5, '/').collect();
        if parts.len() >= 5
            && parts[3].eq_ignore_ascii_case("pull")
            && [parts[1], parts[2]]
                .iter()
                .all(|p| !p.is_empty() && !p.contains(char::is_whitespace))
            && let Some(iid) = tail_number(parts[4])
        {
            return Some(MrRef {
                project: Some(format!("{}/{}/{}", parts[0], parts[1], parts[2])),
                iid,
            });
        }
    }
    if let Some(at) = bare.find("/-/merge_requests/") {
        let project = &bare[..at];
        let host_ok = project
            .split_once('/')
            .is_some_and(|(h, rest)| !h.is_empty() && !rest.is_empty());
        if host_ok
            && !project.contains(char::is_whitespace)
            && let Some(iid) = tail_number(&bare[at + "/-/merge_requests/".len()..])
        {
            return Some(MrRef {
                project: Some(project.into()),
                iid,
            });
        }
    }
    let (repo, iid) = said.split_once('#')?;
    let (owner, name) = repo.split_once('/')?;
    (word(owner) && word(name) && digits(iid)).then(|| MrRef {
        project: Some(format!("github.com/{repo}")),
        iid: iid.into(),
    })
}

/// A merge request's one identity, `host/project!42` in lower case; none where no host can
/// be told.
pub fn mr_id(text: &str) -> Option<String> {
    let said = text.trim();
    let one = read_mr_ref(said).or_else(|| {
        (!said.starts_with("mr:"))
            .then(|| read_mr_ref(&format!("mr:{said}")))
            .flatten()
    })?;
    let project = one.project.clone()?;
    let host = project.split('/').next().unwrap_or_default();
    host.contains('.')
        .then(|| format!("{project}{}{}", one.sign(), one.iid).to_lowercase())
}

pub fn mr_state_said(state: &MrState) -> &'static str {
    match state {
        MrState::Open => "open",
        MrState::Merged => "merged",
        MrState::Closed => "closed",
        MrState::OnStage => "on-stage",
        MrState::InProd => "in-prod",
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Disposition {
    Merged,
    Abandoned,
    Superseded,
}

impl Disposition {
    pub fn said(self) -> &'static str {
        match self {
            Disposition::Merged => "merged",
            Disposition::Abandoned => "abandoned",
            Disposition::Superseded => "superseded",
        }
    }
}

/// One thing a card can be asked for.
#[derive(Debug, Clone, PartialEq)]
pub enum CardAction {
    GoToTab,
    /// A queued Task's own view, where it is read and its first Run is started.
    OpenTask,
    /// A ready plan's summary, confirmed once to start its Run.
    HandToCollie,
    /// The Task's own chat, a fresh agent seeded from its Task context.
    ChatAboutTask,
    Steer,
    Attach,
    OpenMr {
        mr: MrRef,
        named: Option<String>,
    },
    ApproveMr {
        tag: String,
        url: String,
    },
    Offer(Offer),
    ReleaseSet,
    CheckOutput,
    Offers,
    Resume,
    FollowUp,
    Hold {
        set: bool,
    },
    Stop,
    Dispose {
        disposition: Disposition,
        r#ref: String,
        named: Option<String>,
    },
    Acknowledge,
    Archive,
}

/// The Open action's label, in the merge request's own forge's words.
pub fn open_mr_label(mr: &MrRef, primary: bool, named: Option<&str>) -> String {
    let github = mr.github();
    match (named, primary) {
        (Some(named), _) => format!("{} {named}", if github { "Open PR" } else { "Open MR" }),
        (None, true) => (if github { "Open PR" } else { "Open MR" }).into(),
        (None, false) => (if github {
            "Open pull request"
        } else {
            "Open merge request"
        })
        .into(),
    }
}

pub fn dispose_label(disposition: Disposition, named: Option<&str>) -> String {
    match named {
        None => format!("Mark {}", disposition.said()),
        Some(named) => format!("Mark {} {named}", disposition.said()),
    }
}

fn mr_ref_of(task: &Task) -> Option<MrRef> {
    task.mr.as_deref().and_then(read_mr_ref)
}

fn dispose(task: &Task, disposition: Disposition) -> CardAction {
    let r#ref = match (disposition, mr_ref_of(task)) {
        (Disposition::Abandoned, _) | (_, None) => String::new(),
        (_, Some(mr)) => mr.short(),
    };
    CardAction::Dispose {
        disposition,
        r#ref,
        named: None,
    }
}

fn several(task: &Task) -> &[Mr] {
    match &task.mrs {
        Some(mrs) if mrs.len() > 1 => mrs,
        _ => &[],
    }
}

fn open_each(one: &Mr) -> CardAction {
    let recorded = read_mr_ref(&one.mr).filter(|r| r.project.is_some());
    let mr = recorded
        .or_else(|| read_mr_ref(&format!("mr:{}", one.id)))
        .unwrap_or(MrRef {
            project: None,
            iid: one.id.clone(),
        });
    CardAction::OpenMr {
        mr,
        named: Some(one.short.clone()),
    }
}

fn dispose_each(one: &Mr, disposition: Disposition) -> CardAction {
    CardAction::Dispose {
        disposition,
        r#ref: one.id.clone(),
        named: Some(one.short.clone()),
    }
}

/// What this Task can be asked for, in the order a menu shows it.
pub fn card_actions(task: &Task) -> Vec<CardAction> {
    // WARNING: a queued Task has no Run to open, steer, hold or stop.
    if task.queued == Some(true) {
        return vec![CardAction::OpenTask, CardAction::ChatAboutTask];
    }
    let mut actions = vec![CardAction::OpenTask];
    if task
        .agents
        .iter()
        .any(|one| one.status != crate::record::agents::ENDED)
    {
        actions.push(CardAction::GoToTab);
    }
    actions.push(CardAction::ChatAboutTask);
    let settled = is_settled(&task.state);
    if !settled {
        actions.extend([CardAction::Steer, CardAction::Attach]);
    }
    let several = several(task);
    if !several.is_empty() {
        actions.extend(several.iter().map(open_each));
    } else if let Some(mr) = mr_ref_of(task) {
        actions.push(CardAction::OpenMr { mr, named: None });
    }
    if task.release_set.is_some() {
        actions.push(CardAction::ReleaseSet);
    }
    actions.extend(
        task.offers
            .as_deref()
            .unwrap_or(task.offer.as_slice())
            .iter()
            .cloned()
            .map(CardAction::Offer),
    );
    if matches!(task.check, Some(Some(_))) {
        actions.push(CardAction::CheckOutput);
    }
    actions.push(CardAction::Offers);
    if can_resume(&task.state) {
        actions.push(CardAction::Resume);
    }
    if task.state == State::Done {
        actions.push(CardAction::FollowUp);
    }
    if !settled {
        actions.push(CardAction::Hold {
            set: task.held.is_none(),
        });
        actions.push(CardAction::Stop);
    }
    if task.unseen == Some(true) {
        actions.push(CardAction::Acknowledge);
    }
    if archivable(task) {
        actions.push(CardAction::Archive);
    }
    actions
}

/// The groups of a card's menu, in the order it shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuGroup {
    Open,
    Guide,
    Offers,
    Run,
    Last,
}

impl MenuGroup {
    pub const ALL: [MenuGroup; 5] = [
        MenuGroup::Open,
        MenuGroup::Guide,
        MenuGroup::Offers,
        MenuGroup::Run,
        MenuGroup::Last,
    ];

    pub fn heading(self) -> Option<&'static str> {
        match self {
            MenuGroup::Open => Some("Open"),
            MenuGroup::Guide => Some("Guide"),
            MenuGroup::Offers => Some("What it offers"),
            MenuGroup::Run => Some("Run"),
            MenuGroup::Last => None,
        }
    }

    pub fn of(action: &CardAction) -> MenuGroup {
        match action {
            CardAction::OpenTask
            | CardAction::HandToCollie
            | CardAction::GoToTab
            | CardAction::ChatAboutTask
            | CardAction::OpenMr { .. }
            | CardAction::ApproveMr { .. } => MenuGroup::Open,
            CardAction::Steer | CardAction::Attach | CardAction::CheckOutput => MenuGroup::Guide,
            CardAction::Offer(_)
            | CardAction::ReleaseSet
            | CardAction::Offers
            | CardAction::FollowUp => MenuGroup::Offers,
            CardAction::Resume
            | CardAction::Hold { .. }
            | CardAction::Stop
            | CardAction::Dispose { .. } => MenuGroup::Run,
            CardAction::Acknowledge | CardAction::Archive => MenuGroup::Last,
        }
    }
}

/// `notYet` in `src/engine.ts`: the one refusal the Run's finishing lifts.
const UNTIL_FINISHED: &str =
    "a follow-up is a child of a finished run, and this one is still going";

/// Offers refused for one shared reason, said as one line in place of a row each: the line,
/// the reason, and the titles it stands for.
pub fn offer_notes(task: &Task) -> Vec<(String, String, Vec<String>)> {
    let mut by_reason: Vec<(&str, Vec<String>)> = Vec::new();
    for offer in task.offers.as_deref().unwrap_or(task.offer.as_slice()) {
        let Some(why) = offer.unavailable.as_deref() else {
            continue;
        };
        match by_reason.iter_mut().find(|(reason, _)| *reason == why) {
            Some((_, titles)) => titles.push(offer.title.clone()),
            None => by_reason.push((why, vec![offer.title.clone()])),
        }
    }
    let going = !is_settled(&task.state);
    by_reason
        .into_iter()
        .filter(|(_, titles)| titles.len() > 1)
        .map(|(why, titles)| {
            let (last, rest) = titles.split_last().expect("two or more");
            let named = format!("{} and {last}", rest.join(", "));
            let line = if going && why == UNTIL_FINISHED {
                format!("{named} open when this Run finishes.")
            } else {
                format!("{named}: {why}.")
            };
            (line, why.to_string(), titles)
        })
        .collect()
}

/// The step a park leaves the human: the Task's own offer first, else what its kind asks.
pub fn step_left(park: &Park, task: Option<&Task>) -> CardAction {
    let offered = task.and_then(|task| {
        task.offers
            .as_deref()
            .unwrap_or(task.offer.as_slice())
            .iter()
            .find(|offer| offer.unavailable.is_none())
            .cloned()
    });
    offered.map_or(
        match park.kind {
            Kind::AsksAgent => CardAction::Steer,
            Kind::Rechecks => CardAction::Resume,
            Kind::NeedsYou => CardAction::GoToTab,
        },
        CardAction::Offer,
    )
}

/// Whether a card's Task is one the host archives by hand: settled, Landed, with no merge
/// request still open; a lone Run's card, named by its Run, has no Task to archive.
pub fn archivable(task: &Task) -> bool {
    let open = task.mr_state == Some(MrState::Open)
        || task
            .mrs
            .iter()
            .flatten()
            .any(|one| one.state == Some(MrState::Open));
    is_settled(&task.state)
        && task.queued != Some(true)
        && task.landed
        && task.id != task.run
        && !open
}

pub fn ships_by_merge(task: &Task) -> bool {
    task.shipping == Some(Some(Action::Merge))
}

/// The one action that ends a card's wait, drawn first on it.
pub fn primary_action(task: &Task) -> Option<CardAction> {
    if super::hand_over::ready(task) {
        return Some(CardAction::HandToCollie);
    }
    if task.queued == Some(true) {
        return None;
    }
    if task.decision.is_some() {
        return None;
    }
    if let Some(Some(park)) = &task.park {
        return Some(step_left(park, Some(task)));
    }
    if let Some(approval) = active_approval(task).filter(|a| a.mine == Some(true))
        && let Some(url) = mr_url(&approval.mr)
    {
        return Some(CardAction::ApproveMr {
            tag: mr_tag(&approval.mr),
            url,
        });
    }
    if matches!(task.state, State::Active | State::Quiet) {
        return Some(CardAction::GoToTab);
    }
    if task.unseen == Some(true) {
        return Some(CardAction::Acknowledge);
    }
    if task.landed {
        return None;
    }
    if task.release_set.is_some() {
        return Some(CardAction::ReleaseSet);
    }
    if ships_by_merge(task) && task.offer.is_some() {
        return task.offer.clone().map(CardAction::Offer);
    }
    if task.plan_ready {
        return task.offer.clone().map(CardAction::Offer);
    }
    if can_resume(&task.state) {
        return Some(CardAction::Resume);
    }
    let several = several(task);
    if !several.is_empty() {
        if let Some(closed) = several
            .iter()
            .find(|one| one.state == Some(MrState::Closed) && one.disposition.is_none())
        {
            return Some(dispose_each(closed, Disposition::Superseded));
        }
        let first = several.iter().find(|one| one.ready).unwrap_or(&several[0]);
        return Some(open_each(first));
    }
    if task.mr_state == Some(MrState::Closed) {
        return Some(dispose(task, Disposition::Superseded));
    }
    mr_ref_of(task).map(|mr| CardAction::OpenMr { mr, named: None })
}

/// What became of the work, for any settled Task.
pub fn disposition_actions(task: &Task) -> Vec<CardAction> {
    if !is_settled(&task.state) {
        return Vec::new();
    }
    let several = several(task);
    if !several.is_empty() {
        return several
            .iter()
            .flat_map(|one| {
                let mut kinds = vec![Disposition::Merged, Disposition::Abandoned];
                if one.state == Some(MrState::Closed) {
                    kinds.push(Disposition::Superseded);
                }
                kinds.into_iter().map(|kind| dispose_each(one, kind))
            })
            .collect();
    }
    let mut kinds = vec![Disposition::Merged, Disposition::Abandoned];
    if task.mr_state == Some(MrState::Closed) {
        kinds.push(Disposition::Superseded);
    }
    kinds.into_iter().map(|kind| dispose(task, kind)).collect()
}

/// An older host's single merge request, as the list would have named it.
fn scalar_of(task: &Task) -> Vec<Mr> {
    let (Some(text), Some(one)) = (task.mr.as_ref(), mr_ref_of(task)) else {
        return Vec::new();
    };
    vec![Mr {
        id: mr_id(text).unwrap_or_else(|| text.clone()),
        mr: text.clone(),
        label: one.label(),
        short: one.short(),
        url: one.url(),
        run: task.run.clone(),
        state: task.mr_state.clone(),
        checks: task.checks.clone().flatten(),
        head: None,
        ready: task.ready.unwrap_or(false),
        disposition: task.disposition.clone(),
        waits_on: Vec::new(),
        settled: None,
    }]
}

/// The latest merge request's reference, and how many others the Task has, as its foot says.
pub fn mr_foot(task: &Task) -> Option<String> {
    let mrs = task.mrs.clone().unwrap_or_else(|| scalar_of(task));
    // WARNING: the host lists a Run's own merge request before the older one it was given.
    let last_run = &mrs.last()?.run;
    let latest = mrs.iter().find(|mr| &mr.run == last_run)?;
    Some(match mrs.len() {
        1 => latest.short.clone(),
        n => format!("{} +{}", latest.short, n - 1),
    })
}

/// Why a Task needs the human, in a word for its card's chip.
pub fn needs_why(task: &Task) -> &'static str {
    if Status::of_task(task) == Status::Ready {
        return Status::Ready.label();
    }
    if matches!(task.park, Some(Some(_))) {
        return "Parked";
    }
    match task.decision {
        Some(Decision::Question(_)) => "Question",
        Some(Decision::Proposal(_)) => "Proposal",
        None if task.agents.iter().any(|one| one.status == "blocked") => "Stalled",
        None => "Blocked",
    }
}

/// A card's Flow strip: the Run's glyphs (done Steps folded past ten), the release's, and
/// what it is at.
#[derive(Debug, Clone, PartialEq)]
pub struct CardFlow {
    /// Each glyph, and how many done Steps it stands for where it folds them.
    pub run: Vec<(Glyph, Option<usize>)>,
    pub release: Vec<Glyph>,
    pub label: String,
    pub name: String,
}

pub fn card_flow(flow: Option<&Flow>) -> Option<CardFlow> {
    let flow = flow?;
    let end = flow
        .glyphs
        .len()
        .saturating_sub(flow.release.max(0.0) as usize);
    let run = &flow.glyphs[..end];
    let done = run.iter().filter(|g| g.state == GlyphState::Done).count();
    let glyphs: Vec<(Glyph, Option<usize>)> = if run.len() <= 10 {
        run.iter().map(|g| (g.clone(), None)).collect()
    } else {
        let mut folded = false;
        run.iter()
            .filter_map(|g| {
                if g.state != GlyphState::Done {
                    return Some((g.clone(), None));
                }
                if folded {
                    return None;
                }
                folded = true;
                Some((
                    Glyph {
                        title: format!("{done} done"),
                        state: GlyphState::Done,
                    },
                    Some(done),
                ))
            })
            .collect()
    };
    let (label, name) = match &flow.current {
        None if done == run.len() => (
            "Done".to_string(),
            format!("Flow: {} of {} Steps done.", run.len(), run.len()),
        ),
        // No Step is under way, yet not every Step is done: say how far it got, not "Done".
        None => (
            format!("{done} of {} Steps done", run.len()),
            format!(
                "Flow: no Step under way. {done} of {} Steps done.",
                run.len()
            ),
        ),
        Some(current) => {
            let parts: Vec<&str> = [Some(current.title.as_str()), current.said.as_deref()]
                .into_iter()
                .flatten()
                .filter(|p| !p.is_empty())
                .collect();
            (
                parts.join(" · "),
                format!(
                    "Flow: {}. {done} of {} Steps done.",
                    parts.join(", "),
                    run.len()
                ),
            )
        }
    };
    let steps: Vec<String> = glyphs
        .iter()
        .map(|(g, folded)| match folded {
            Some(_) => g.title.clone(),
            None => format!("{} {}", g.title, Status::of_step(&g.state).label()),
        })
        .chain(
            flow.glyphs[end..]
                .iter()
                .map(|g| format!("{} {}", g.title, Status::of_step(&g.state).label())),
        )
        .collect();
    Some(CardFlow {
        run: glyphs,
        release: flow.glyphs[end..].to_vec(),
        label,
        name: format!("{name} Steps: {}.", steps.join(", ")),
    })
}

/// How a card's state reads, and its tone.
pub fn state_label(state: &State) -> &'static str {
    match state {
        State::Blocked => "Needs you",
        State::Active => "Working",
        State::Quiet => "Quiet",
        State::Failed => "Failed",
        State::Stopped => "Stopped",
        State::Abandoned => "Abandoned",
        State::Done => "Done",
    }
}

pub fn mr_tag(raw: &str) -> String {
    read_mr_ref(raw)
        .map(|r| format!("{}{}", if r.github() { '#' } else { '!' }, r.iid))
        .unwrap_or_else(|| raw.to_string())
}

pub fn mr_url(raw: &str) -> Option<String> {
    read_mr_ref(raw).and_then(|r| r.url()).or_else(|| {
        (raw.starts_with("https://") || raw.starts_with("http://")).then(|| raw.to_string())
    })
}

pub fn active_approval(task: &Task) -> Option<&TaskApproval> {
    (task.queued != Some(true)
        && task.decision.is_none()
        && !matches!(task.park, Some(Some(_)))
        && task.held.is_none()
        && !is_settled(&task.state))
    .then_some(task.approval.as_ref())
    .flatten()
}

pub fn approval_needed(approval: &TaskApproval) -> u64 {
    let deficit = |rule: &ApprovalRule| (rule.required - rule.given).max(0.0).ceil() as u64;
    let branch = approval
        .rules
        .iter()
        .filter(|rule| rule.kind == ApprovalRuleKind::Branch)
        .map(deficit)
        .max()
        .unwrap_or(0);
    let other: u64 = approval
        .rules
        .iter()
        .filter(|rule| rule.kind != ApprovalRuleKind::Branch)
        .map(deficit)
        .sum();
    branch.max(other).max(1)
}

pub fn approval_count_said(approval: &TaskApproval) -> String {
    match approval_needed(approval) {
        1 => "1 approval".into(),
        n => format!("{n} approvals"),
    }
}

pub fn approval_wait_label(approval: &TaskApproval) -> String {
    if approval.mine == Some(true) {
        "Needs your approval".into()
    } else {
        format!("Waits for {}", approval_count_said(approval))
    }
}

pub fn card_state_label(task: &Task) -> String {
    let status = Status::of_task(task);
    if status == Status::Done
        && let Some(target) = task.target.as_ref().filter(|t| t.reverted.is_some())
    {
        return format!("Reverted on {}", target.branch);
    }
    if let (Status::Done, Some(MrState::Merged), Some(target)) =
        (status, &task.mr_state, &task.target)
    {
        return format!("Merged into {}", target.branch);
    }
    if let Some(approval) = active_approval(task) {
        return approval_wait_label(approval);
    }
    match status {
        Status::Queued | Status::Parked | Status::Held | Status::Ready => status.label().into(),
        _ if task.state == State::Blocked => "Asks you".into(),
        _ => task
            .waiting
            .clone()
            .unwrap_or_else(|| state_label(&task.state).into()),
    }
}

pub fn merges_into(task: &Task) -> String {
    match &task.target {
        Some(Target {
            branch,
            shared: Some(name),
            ..
        }) => format!("{branch} · shared branch “{name}”"),
        Some(target) => target.branch.clone(),
        None => "the default branch".into(),
    }
}

/// `repo · branch`: the project's last part and the branch.
pub fn repo_and_branch(task: &Task) -> String {
    [
        task.project.rsplit('/').next().filter(|p| !p.is_empty()),
        task.branch.as_deref().filter(|b| !b.is_empty()),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ")
}
