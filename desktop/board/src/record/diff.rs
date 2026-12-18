//! The Diff tab: the Run's changed files as a tree beside rune-kit's Diff, each file's patch read
//! from `runFile`, viewed ticks, big files closed, and selected lines made review comments. Its
//! logic is a copy of `diff-view.ts`, which stays its owner.

use super::review::{Anchor, Change, Draft, Kind, Recorded, diff_anchor, kept, lines_at};
use crate::App;
use collie_desktop_protocol::generated::{ActPayloadAction, TaskPost, TaskPostTag};
use collie_desktop_protocol::generated::{
    ChangeDiffFile, ChangeDiffFileStatus, ChangeDiffPayload, ChangeDiffSuccess,
    ChangeThreadWritePayload, ChangeThreadWriteSuccess, ChangeThreads, ChangeThreadsPayload,
    ChangeThreadsSuccess, File, FileStatus, ReplyThread, ReplyThreadTag, ResolveThread,
    ResolveThreadTag, StartThread, StartThreadFrom, StartThreadFromSide, StartThreadTag, Thread,
    Write,
};
use rune::edit::TextEdit;
use rune::{Drag, El, Phase, Picked, PointerEvent, Tx, col, icon, row, text};
use rune_kit::diff::FileStatus as Drawn;
use rune_kit::diff::{
    Annotation, DiffMode, DiffState, DiffView, FileDiff, Hunk, LineKind, LineRange, LineRef, Side,
    parse,
};
use rune_kit::{Button, ButtonVariant, Checkbox, Kit, SegmentedControl, TextInput};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Clone, PartialEq)]
pub enum TreeNode {
    Folder {
        key: String,
        label: String,
        children: Vec<TreeNode>,
    },
    File {
        key: String,
        label: String,
        file: File,
    },
}

/// The folders a path is in, each as its full path with a trailing `/`.
pub fn folders_on(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path.split('/').collect();
    (1..parts.len())
        .map(|n| format!("{}/", parts[..n].join("/")))
        .collect()
}

fn merged(nodes: Vec<TreeNode>) -> Vec<TreeNode> {
    nodes
        .into_iter()
        .map(|node| match node {
            TreeNode::Folder {
                key,
                label,
                children,
            } => {
                let children = merged(children);
                match children.as_slice() {
                    [
                        TreeNode::Folder {
                            key: inner,
                            label: below,
                            children: deeper,
                        },
                    ] => TreeNode::Folder {
                        key: inner.clone(),
                        label: format!("{label}/{below}"),
                        children: deeper.clone(),
                    },
                    _ => TreeNode::Folder {
                        key,
                        label,
                        children,
                    },
                }
            }
            file => file,
        })
        .collect()
}

fn insert(level: &mut Vec<TreeNode>, folders: &[String], parts: &[&str], file: &File) {
    match folders.split_first() {
        None => level.push(TreeNode::File {
            key: file.path.clone(),
            label: parts.last().copied().unwrap_or("").into(),
            file: file.clone(),
        }),
        Some((key, rest)) => {
            let at = level
                .iter()
                .position(|n| matches!(n, TreeNode::Folder { key: k, .. } if k == key))
                .unwrap_or_else(|| {
                    level.push(TreeNode::Folder {
                        key: key.clone(),
                        label: parts[parts.len() - 1 - folders.len()].into(),
                        children: Vec::new(),
                    });
                    level.len() - 1
                });
            if let TreeNode::Folder { children, .. } = &mut level[at] {
                insert(children, rest, parts, file);
            }
        }
    }
}

/// The changed files as folders, one-child folders merged into their parent's row.
pub fn diff_tree(changed: &[File]) -> Vec<TreeNode> {
    let mut root = Vec::new();
    for file in changed {
        let parts: Vec<&str> = file.path.split('/').collect();
        insert(&mut root, &folders_on(&file.path), &parts, file);
    }
    merged(root)
}

/// The tree's files in drawn order.
pub fn files_of(tree: &[TreeNode]) -> Vec<File> {
    tree.iter()
        .flat_map(|node| match node {
            TreeNode::File { file, .. } => vec![file.clone()],
            TreeNode::Folder { children, .. } => files_of(children),
        })
        .collect()
}

/// Only the files whose path holds `text`, and the folders they are in.
pub fn filter_tree(tree: &[TreeNode], text: &str) -> Vec<TreeNode> {
    let wanted = text.trim().to_lowercase();
    if wanted.is_empty() {
        return tree.to_vec();
    }
    fn kept(nodes: &[TreeNode], wanted: &str) -> Vec<TreeNode> {
        nodes
            .iter()
            .filter_map(|node| match node {
                TreeNode::File { key, .. } => {
                    key.to_lowercase().contains(wanted).then(|| node.clone())
                }
                TreeNode::Folder {
                    key,
                    label,
                    children,
                } => {
                    let children = kept(children, wanted);
                    (!children.is_empty()).then(|| TreeNode::Folder {
                        key: key.clone(),
                        label: label.clone(),
                        children,
                    })
                }
            })
            .collect()
    }
    merged(kept(tree, &wanted))
}

/// Every folder of the tree, by key.
pub fn folders_of(tree: &[TreeNode]) -> Vec<String> {
    tree.iter()
        .flat_map(|node| match node {
            TreeNode::File { .. } => Vec::new(),
            TreeNode::Folder { key, children, .. } => {
                let mut all = vec![key.clone()];
                all.extend(folders_of(children));
                all
            }
        })
        .collect()
}

/// Whether a folder's files are listed: every folder while a filter is in effect, else all but
/// those the human closed, as `openFolders` decides.
pub fn folder_open(key: &str, closed: &HashSet<String>, filtering: bool) -> bool {
    filtering || !closed.contains(key)
}

/// At most this many files' patches are read at once: each has the host run git.
pub const READS_AT_ONCE: usize = 4;

/// What a viewed tick saw, so a file the Run changes again loses it.
#[derive(Debug, Clone, PartialEq)]
pub struct Tick {
    pub status: FileStatus,
    pub added: Option<i64>,
    pub removed: Option<i64>,
    pub base: String,
}

pub type Ticks = HashMap<String, Tick>;

pub fn tick_viewed(ticks: &Ticks, file: &File, base: &str) -> Ticks {
    let mut ticks = ticks.clone();
    ticks.insert(
        file.path.clone(),
        Tick {
            status: file.status.clone(),
            added: file.added,
            removed: file.removed,
            base: base.into(),
        },
    );
    ticks
}

pub fn untick_viewed(ticks: &Ticks, path: &str) -> Ticks {
    let mut ticks = ticks.clone();
    ticks.remove(path);
    ticks
}

fn still_true(seen: Option<&Tick>, file: &File, base: &str) -> bool {
    seen.is_some_and(|seen| {
        seen.status == file.status
            && seen.added == file.added
            && seen.removed == file.removed
            && seen.base == base
    })
}

pub fn is_viewed(ticks: &Ticks, file: &File, base: &str) -> bool {
    still_true(ticks.get(&file.path), file, base)
}

/// The ticks the diff now shown still bears out; the rest are gone even if it changes back.
pub fn ticks_still_true(ticks: &Ticks, files: &[File], base: &str) -> Ticks {
    files
        .iter()
        .filter_map(|file| {
            let seen = ticks.get(&file.path)?;
            still_true(Some(seen), file, base).then(|| (file.path.clone(), seen.clone()))
        })
        .collect()
}

pub fn viewed_count(ticks: &Ticks, files: &[File], base: &str) -> String {
    let viewed = files.iter().filter(|f| is_viewed(ticks, f, base)).count();
    format!("{viewed} of {} viewed", files.len())
}

const BIG_FILE_LINES: i64 = 500;

/// The human's choice for the file, else open for a text file of at most 500 changed lines.
pub fn file_open(file: &File, choices: &HashMap<String, bool>) -> bool {
    choices.get(&file.path).copied().unwrap_or_else(|| {
        file.added
            .is_some_and(|added| added + file.removed.unwrap_or(0) <= BIG_FILE_LINES)
    })
}

/// Expand all or Collapse all: one choice for each file in the diff now.
pub fn choice_for_every(files: &[File], open: bool) -> HashMap<String, bool> {
    files.iter().map(|f| (f.path.clone(), open)).collect()
}

/// The file one step from the active one in drawn order; the first while none is active.
pub fn file_beside(files: &[File], active: Option<&str>, step: isize) -> Option<String> {
    let at = files.iter().position(|f| Some(f.path.as_str()) == active);
    let next = match at {
        None => Some(0),
        Some(at) => at.checked_add_signed(step),
    };
    next.and_then(|n| files.get(n)).map(|f| f.path.clone())
}

/// A file row's status mark, its line counts or `binary`, and its drafts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowFacts {
    pub status: &'static str,
    pub lines: Option<(i64, i64)>,
    pub drafts: usize,
}

fn facts_with_drafts(file: &File, drafts: usize) -> RowFacts {
    RowFacts {
        status: match file.status {
            FileStatus::Added => "A",
            FileStatus::Modified => "M",
            FileStatus::Deleted => "D",
        },
        lines: file.added.map(|added| (added, file.removed.unwrap_or(0))),
        drafts,
    }
}

pub fn row_facts(file: &File, drafts: &[String]) -> RowFacts {
    facts_with_drafts(file, drafts.iter().filter(|p| **p == file.path).count())
}

/// The Diff tab's own state; the drafts are the Run's, in `Records`.
pub struct DiffTab {
    pub state: DiffState,
    pub base: String,
    /// The changed files in the tree's drawn order.
    pub files: Vec<File>,
    /// Whether every file's patch is read and drawn.
    pub built: bool,
    /// Expand or collapse, as the human chose it per file.
    pub choices: HashMap<String, bool>,
    pub filter: TextEdit,
    pub comment: TextEdit,
    /// The tree's folders the human closed.
    pub closed: HashSet<String>,
    /// Files wanted open whose patch is not read yet, in the order they are read.
    pub queued: Vec<String>,
    /// Files whose patch is being read now.
    pub reading: HashSet<String>,
    /// The file read last before the tab was left, which it opens on again.
    pub left_at: Option<String>,
    /// The lines the comment box is open on, drawn under the last of them.
    pub writing: Option<Anchor>,
    /// Why the comment box could not send its words where it was told to.
    pub comment_said: Option<String>,
    /// The control a result hands the keyboard back to, once it is drawn.
    pub refocus: Option<String>,
    /// The diff's window point less its own, as the pointer last moved over it.
    pub origin: (f32, f32),
    /// A press held on the diff's code.
    pub pressed: Option<Pressed>,
    /// Where the patch comes from: a change at one head, or the Run's own branch when none.
    pub source: Option<Change>,
    /// A change's patches, read whole with it, by path.
    pub patches: HashMap<String, String>,
    parsed: HashMap<String, Vec<FileDiff>>,
    unread: HashSet<String>,
    files_version: u64,
    tree_memo: RefCell<Option<(u64, String, Rc<Vec<TreeNode>>)>>,
    /// Why the forge shows a file's diff no further, by path.
    pub omitted: HashMap<String, String>,
    /// What is said of the whole diff: it is being read, could not be, or is cut short.
    pub said: Option<String>,
    /// The finding this change was opened at, where its reviewer recorded it.
    pub recorded: Option<Recorded>,
    /// The finding's lines are chosen and wait to be scrolled to once laid out.
    pub land: bool,
    /// The newest ask of the host for this change; an answer to an earlier one is dropped.
    pub asked: u64,
    /// The change's forge threads as last read with it, or why they could not be.
    pub threads: Option<Result<ChangeThreads, String>>,
    /// The commit the change's diff starts at, which a new thread names.
    pub start: String,
    /// Where the comment box sends its words.
    pub to: To,
    /// The thread a reply is being written to, and its words.
    pub replying: Option<(String, TextEdit)>,
}

/// Where the diff's comment box sends its words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum To {
    /// A private draft, delivered with the others to the agent chosen.
    #[default]
    Private,
    /// A thread on the change, as the Machine's forge login.
    Thread,
    /// A post on the Task's Activity.
    Task,
}

/// A thread written to a change's forge, kept with the key it was made with until written.
#[derive(Debug, Clone, PartialEq)]
pub struct Posting {
    pub key: String,
    pub mr: String,
    /// The lines a new thread is on; none for a reply, which is on its thread.
    pub anchor: Option<Anchor>,
    pub write: Write,
    /// Why it is not written yet; none while it is sent.
    pub said: Option<String>,
}

impl Posting {
    pub fn body(&self) -> &str {
        match &self.write {
            Write::StartThread(start) => &start.body,
            Write::ReplyThread(reply) => &reply.body,
            Write::ResolveThread(_) => "",
        }
    }

    /// The thread it replies to.
    fn reply_to(&self) -> Option<&str> {
        match &self.write {
            Write::ReplyThread(reply) => Some(&reply.thread),
            _ => None,
        }
    }
}

/// A press held on a line of the diff's code, and the lines it has been dragged over.
#[derive(Debug, Clone)]
pub struct Pressed {
    file: usize,
    row: String,
    start: LineRef,
    /// Set once the drag leaves the row it began on.
    lines: Option<LineRange>,
    /// The selection before the press, put back if it is cancelled.
    was: Option<LineRange>,
}

/// The annotation id of the comment box being written.
pub const WRITING: &str = "writing";

impl DiffTab {
    pub fn new(files: Vec<FileDiff>) -> DiffTab {
        DiffTab {
            state: DiffState::new(files),
            base: String::new(),
            files: Vec::new(),
            built: true,
            choices: HashMap::new(),
            filter: TextEdit::default(),
            comment: TextEdit::default(),
            closed: HashSet::new(),
            queued: Vec::new(),
            reading: HashSet::new(),
            left_at: None,
            writing: None,
            comment_said: None,
            refocus: None,
            origin: (0.0, 0.0),
            pressed: None,
            source: None,
            patches: HashMap::new(),
            parsed: HashMap::new(),
            unread: HashSet::new(),
            files_version: 0,
            tree_memo: RefCell::new(None),
            omitted: HashMap::new(),
            said: None,
            recorded: None,
            land: false,
            asked: 0,
            threads: None,
            start: String::new(),
            to: To::Private,
            replying: None,
        }
    }

    /// A change's tab while its diff is read from the forge.
    fn asking(change: Change) -> DiffTab {
        DiffTab {
            said: Some(format!("Reading {}…", change.said())),
            source: Some(change),
            built: false,
            ..DiffTab::new(Vec::new())
        }
    }

    /// A kept change asked again, its patch let go until the host answers; how it was
    /// browsed is kept, while its ticks and drafts live on the record.
    fn asking_again(kept: DiffTab) -> DiffTab {
        let Some(change) = kept.source.clone() else {
            return kept;
        };
        DiffTab {
            choices: kept.choices,
            closed: kept.closed,
            filter: kept.filter,
            left_at: kept.left_at,
            ..DiffTab::asking(change)
        }
    }

    /// The lines selected, as a draft on this tab's source.
    fn anchor(&self) -> Option<Anchor> {
        match diff_anchor(&self.state)? {
            Anchor::Diff {
                path,
                side,
                first,
                last,
                lines,
                ..
            } => Some(Anchor::Diff {
                path,
                side,
                first,
                last,
                lines,
                of: self.source.clone(),
            }),
            plan => Some(plan),
        }
    }

    /// A tab for `files`, keeping what the human chose on the one it replaces.
    fn reading(base: String, files: Vec<File>, was: Option<DiffTab>) -> DiffTab {
        let mut tab = DiffTab {
            base,
            files: files_of(&diff_tree(&files)),
            files_version: 1,
            built: false,
            ..DiffTab::new(Vec::new())
        };
        if let Some(was) = was {
            tab.choices = was.choices;
            tab.closed = was.closed;
            tab.filter = was.filter;
            tab.comment = was.comment;
            tab.left_at = was.left_at;
            tab.writing = was.writing;
            tab.state.set_mode(was.state.mode());
            tab.state.set_wrap(was.state.wrap());
        }
        tab
    }

    /// Whether `path` is drawn open: chosen open, or small enough to open itself.
    pub fn is_open(&self, path: &str) -> bool {
        self.files
            .iter()
            .find(|f| f.path == path)
            .is_some_and(|f| file_open(f, &self.choices))
    }

    /// The file shown at the top of the diff.
    pub fn active(&self) -> Option<String> {
        self.state
            .files()
            .get(self.state.visible_file())
            .map(|f| f.path().to_string())
    }

    /// Draws `drafts` at the last line each is about, and the comment box under its lines.
    pub fn annotate(&mut self, drafts: &[Draft]) {
        let at = |anchor: &Anchor, id: &str| match anchor {
            Anchor::Diff {
                path,
                side,
                last,
                of,
                ..
            } => {
                if *of != self.source {
                    return None;
                }
                let file = self.state.file_index(path)?;
                Some(Annotation::new(file, LineRef::new(*side, *last), id))
            }
            Anchor::Plan { .. } | Anchor::Spec { .. } => None,
        };
        let threads = self.threads().iter().filter_map(|t| self.thread_at(t));
        let notes = drafts
            .iter()
            .filter_map(|draft| at(&draft.anchor, &draft.id))
            .chain(threads)
            .chain(self.writing.as_ref().and_then(|a| at(a, WRITING)))
            .collect();
        self.state.set_annotations(notes);
    }

    /// The threads read for the change shown; none while unread.
    pub fn threads(&self) -> &[Thread] {
        match &self.threads {
            Some(Ok(read)) => &read.threads,
            _ => &[],
        }
    }

    /// Where a thread sits on the lines shown: only one on the head shown, on a file drawn.
    fn thread_at(&self, thread: &Thread) -> Option<Annotation> {
        let head = &self.source.as_ref()?.head;
        if thread.revision.as_ref() != Some(head) {
            return None;
        }
        let file = self.state.file_index(thread.path.as_deref()?)?;
        let side = match thread.side.as_ref()? {
            collie_desktop_protocol::generated::Side::Old => Side::Old,
            collie_desktop_protocol::generated::Side::New => Side::New,
        };
        let line = u32::try_from(thread.end.or(thread.line)?).ok()?;
        Some(Annotation::new(
            file,
            LineRef::new(side, line),
            format!("thread:{}", thread.id),
        ))
    }

    /// A new thread on the lines of `anchor`, both ends counted as a unified diff counts them.
    fn start_thread(&self, anchor: &Anchor, body: &str, key: &str) -> Option<StartThread> {
        let Anchor::Diff {
            path,
            side,
            first,
            last,
            of: Some(change),
            ..
        } = anchor
        else {
            return None;
        };
        let file = self.state.files().get(self.state.file_index(path)?)?;
        let at = |n: u32| {
            file.hunks.iter().find_map(|hunk| {
                let (mut old, mut new) = (hunk.old_start, hunk.new_start);
                for line in &hunk.lines {
                    let here = StartThreadFrom {
                        old: old.into(),
                        new: new.into(),
                        side: match line.kind {
                            LineKind::Context => StartThreadFromSide::Both,
                            LineKind::Added => StartThreadFromSide::New,
                            LineKind::Removed => StartThreadFromSide::Old,
                        },
                    };
                    if line.number(*side) == Some(n) {
                        return Some(here);
                    }
                    match line.kind {
                        LineKind::Context => (old, new) = (old + 1, new + 1),
                        LineKind::Added => new += 1,
                        LineKind::Removed => old += 1,
                    }
                }
                None
            })
        };
        Some(StartThread {
            tag: StartThreadTag::StartThread,
            key: key.into(),
            base: self.base.clone(),
            start: self.start.clone(),
            head: change.head.clone(),
            path: path.clone(),
            old_path: file.old_path.clone().unwrap_or_else(|| path.clone()),
            from: at(*first)?,
            to: at(*last)?,
            body: body.into(),
        })
    }

    /// Closes each file not chosen open; an unread file chosen open shows only its header.
    fn apply_choices(&mut self, read: &HashSet<String>) {
        for file in &self.files {
            let Some(index) = self.state.file_index(&file.path) else {
                continue;
            };
            let open = file_open(file, &self.choices);
            if open && !read.contains(&file.path) {
                continue;
            }
            self.state.set_collapsed(index, !open);
        }
    }
}

fn empty_hunk() -> Hunk {
    static HUNK: std::sync::OnceLock<Hunk> = std::sync::OnceLock::new();
    HUNK.get_or_init(|| {
        parse("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +0,0 @@\n")
            .into_iter()
            .next()
            .and_then(|mut file| file.hunks.pop())
            .expect("an empty hunk")
    })
    .clone()
}

/// A file not read yet: its name and how it changed, with no lines.
fn unread(file: &File, open: bool) -> FileDiff {
    let path = Some(file.path.clone());
    let (old, new) = match file.status {
        FileStatus::Added => (None, path),
        FileStatus::Deleted => (path, None),
        FileStatus::Modified => (path.clone(), path),
    };
    let mut drawn = FileDiff::between(old, new, "", "");
    drawn.status = match file.status {
        FileStatus::Added => Drawn::Added,
        FileStatus::Deleted => Drawn::Deleted,
        FileStatus::Modified => Drawn::Modified,
    };
    if open {
        drawn.hunks.push(empty_hunk());
    }
    drawn
}

fn diff_of(app: &App) -> &DiffState {
    &app.diff.as_ref().expect("an open diff").state
}

fn diff_of_mut(app: &mut App) -> &mut DiffState {
    // The Diff's own header opens a file in place; its rows then change and it asks for the
    // state again here, which is where a file opened before its patch is read gets read.
    app.read_opened_files();
    &mut app.diff.as_mut().expect("an open diff").state
}

impl App {
    /// Shows a diff read whole for the `opened`th record, on its Diff tab.
    pub fn diff_read(&mut self, opened: u64, patch: &str) {
        if !self.current(opened) {
            return;
        }
        self.diff = Some(DiffTab::new(parse(patch)));
        if let Some(record) = &mut self.record.open {
            record.chosen = Some("diff".into());
        }
    }

    /// Starts reading the record's diff, unless it is read for these files: each open file's
    /// patch, a few at a time, drawn as it comes; a closed one only once it is opened.
    pub fn read_diff(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        if self.diff.as_ref().is_some_and(|tab| tab.source.is_some()) {
            return;
        }
        let Some(diff) = record.detail().and_then(|d| d.diff.clone()) else {
            return;
        };
        let sorted = |files: &[File]| {
            let mut files = files.to_vec();
            files.sort_by(|a, b| a.path.cmp(&b.path));
            files
        };
        let same = self
            .diff
            .as_ref()
            .is_some_and(|tab| tab.base == diff.base && sorted(&tab.files) == sorted(&diff.files));
        if same {
            return;
        }
        let key = record.key();
        if let Some(ticks) = self.record.viewed.get_mut(&key) {
            *ticks = ticks_still_true(ticks, &diff.files, &diff.base);
        }
        let was = self.diff.take();
        // A file the Run has not changed since keeps its patch, so the diff does not jump.
        let kept: Vec<String> = was
            .as_ref()
            .filter(|was| was.base == diff.base)
            .map(|was| {
                was.files
                    .iter()
                    .filter(|f| diff.files.contains(f))
                    .map(|f| f.path.clone())
                    .collect()
            })
            .unwrap_or_default();
        let tab = DiffTab::reading(diff.base.clone(), diff.files.clone(), was);
        if let Some(record) = &mut self.record.open {
            record.items.retain(|item, _| {
                item.strip_prefix("diff:")
                    .is_none_or(|path| kept.iter().any(|k| k == path))
            });
        }
        let open: Vec<String> = tab
            .files
            .iter()
            .filter(|f| file_open(f, &tab.choices))
            .map(|f| f.path.clone())
            .collect();
        self.diff = Some(tab);
        for path in open {
            self.want_file(&path);
        }
        self.redraw_diff();
    }

    /// Reads `path`'s patch, in turn, unless it is read or being read.
    pub fn want_file(&mut self, path: &str) {
        let item = format!("diff:{path}");
        let had = self
            .record
            .open
            .as_ref()
            .is_some_and(|r| r.items.contains_key(&item));
        let Some(tab) = &mut self.diff else { return };
        if had
            || tab.source.is_some()
            || tab.reading.contains(path)
            || tab.queued.iter().any(|q| q == path)
        {
            return;
        }
        tab.queued.push(path.to_string());
        self.read_more_files();
    }

    /// Starts the next reads, keeping at most `READS_AT_ONCE` going.
    fn read_more_files(&mut self) {
        loop {
            let Some(tab) = &mut self.diff else { return };
            if tab.reading.len() >= READS_AT_ONCE || tab.queued.is_empty() {
                return;
            }
            let path = tab.queued.remove(0);
            tab.reading.insert(path.clone());
            self.read_item(&format!("diff:{path}"));
        }
    }

    /// Files the human opened or closed in the Diff itself, reading any unread one they opened.
    pub fn read_opened_files(&mut self) {
        let Some(tab) = &mut self.diff else { return };
        let mut opened = Vec::new();
        for file in &tab.files {
            let Some(at) = tab.state.file_index(&file.path) else {
                continue;
            };
            let read = !tab.unread.contains(&file.path);
            let open = !tab.state.collapsed(at);
            if read || open != file_open(file, &tab.choices) {
                tab.choices.insert(file.path.clone(), open);
            }
            if open && !read {
                opened.push(file.path.clone());
            }
        }
        for path in opened {
            self.want_file(&path);
        }
    }

    /// The record's diff changed while open: read it again where its tab is shown.
    pub(super) fn diff_files_changed(&mut self) {
        if self.diff.is_some() && self.record_tab() == "diff" {
            self.read_diff();
        }
    }

    /// A file's patch came: draw it, and read on.
    pub(super) fn diff_part_read(&mut self, item: &str) {
        let branch = [self.diff.as_mut(), self.kept_diff.as_mut()]
            .into_iter()
            .flatten()
            .find(|tab| tab.source.is_none());
        if let (Some(tab), Some(path)) = (branch, item.strip_prefix("diff:")) {
            tab.reading.remove(path);
            tab.parsed.remove(path);
        }
        if self.diff.as_ref().is_some_and(|tab| tab.source.is_some()) {
            return;
        }
        self.redraw_diff();
        self.read_more_files();
    }

    /// Draws every file in the tree's order: those read with their lines, the rest by name.
    fn redraw_diff(&mut self) {
        let (Some(record), Some(tab)) = (&self.record.open, &mut self.diff) else {
            return;
        };
        let mut drawn = Vec::new();
        let mut read = HashSet::new();
        tab.unread.clear();
        for file in &tab.files {
            let parsed = if let Some(cached) = tab.parsed.get(&file.path) {
                cached.clone()
            } else {
                let patch = match &tab.source {
                    Some(_) => tab.patches.get(&file.path).cloned(),
                    None => match record.items.get(&format!("diff:{}", file.path)) {
                        Some(super::Item::Read(bytes)) => {
                            Some(String::from_utf8_lossy(bytes).into_owned())
                        }
                        _ => None,
                    },
                };
                let parsed = match patch {
                    Some(patch) => {
                        let parsed = parse(&patch);
                        tab.parsed.insert(file.path.clone(), parsed.clone());
                        parsed
                    }
                    None => Vec::new(),
                };
                parsed
            };
            if parsed.is_empty() {
                tab.unread.insert(file.path.clone());
                drawn.push(unread(file, file_open(file, &tab.choices)));
            } else {
                read.insert(file.path.clone());
                drawn.extend(parsed);
            }
        }
        for file in &tab.files {
            let Some(at) = tab.state.file_index(&file.path) else {
                continue;
            };
            let open = !tab.state.collapsed(at);
            if open != file_open(file, &tab.choices) {
                tab.choices.insert(file.path.clone(), open);
            }
        }
        // Setting the files lets go of the lines selected; they are chosen again where kept.
        let selected = tab.state.selection().and_then(|range| {
            let path = tab.state.files().get(range.file)?.path().to_string();
            Some((path, range))
        });
        tab.state.set_files(drawn);
        if let Some((path, range)) = selected
            && let Some(file) = tab.state.file_index(&path)
        {
            tab.state.set_selection(Some(LineRange { file, ..range }));
        }
        tab.built = true;
        tab.apply_choices(&read);
        let drafts = self.record.notes_of(record);
        tab.annotate(&drafts);
    }

    /// Back on the Diff tab: the file read last is brought back into view.
    pub fn diff_returned(&mut self, tx: &mut Tx) {
        let Some(tab) = &mut self.diff else { return };
        let Some(path) = tab.left_at.clone() else {
            return;
        };
        if let Some(index) = tab.state.file_index(&path) {
            tab.state.scroll_to_file(index, tx);
        }
    }

    /// Leaving the Diff tab: which file was being read.
    pub fn diff_left(&mut self) {
        if let Some(tab) = &mut self.diff {
            tab.left_at = tab.active();
        }
        self.close_diff_comment();
    }

    /// Opens or closes a folder of the tree.
    pub fn toggle_folder(&mut self, key: &str) {
        let Some(tab) = &mut self.diff else { return };
        if !tab.closed.remove(key) {
            tab.closed.insert(key.to_string());
        }
    }

    fn diff_drafts_changed(&mut self) {
        let Some(record) = &self.record.open else {
            return;
        };
        let drafts = self.record.notes_of(record);
        if let Some(tab) = &mut self.diff {
            tab.annotate(&drafts);
        }
    }

    /// Lines chosen on the diff's numbers or its "+": the comment box opens under them,
    /// focused, keeping what was typed; none chosen closes it.
    pub fn choose_diff_lines(&mut self, range: Option<LineRange>) {
        let Some(tab) = &mut self.diff else { return };
        tab.state.set_selection(range);
        tab.comment_said = None;
        match tab.anchor() {
            Some(anchor) => {
                tab.writing = Some(anchor);
                tab.comment.focused = true;
            }
            None => {
                tab.writing = None;
                tab.comment = TextEdit::default();
            }
        }
        self.diff_drafts_changed();
    }

    /// Closes the diff's comment box, saving nothing, and lets go of its lines.
    pub fn close_diff_comment(&mut self) {
        let Some(tab) = &mut self.diff else { return };
        if tab.writing.is_none() && tab.state.selection().is_none() {
            return;
        }
        tab.writing = None;
        tab.comment = TextEdit::default();
        tab.state.set_selection(None);
        if let Some(record) = &mut self.record.open {
            record.kind = Kind::Comment;
        }
        self.diff_drafts_changed();
    }

    /// A press elsewhere in the diff closes an empty comment box; typed words keep it open.
    pub fn diff_pressed_elsewhere(&mut self) {
        if self
            .diff
            .as_ref()
            .is_some_and(|t| t.writing.is_some() && t.comment.text.trim().is_empty())
        {
            self.close_diff_comment();
        }
    }

    /// Keeps where the diff is in the window, which a drag over it needs to find its lines.
    pub fn diff_pointer(&mut self, at: PointerEvent, tx: &mut Tx) {
        if let Some(tab) = &mut self.diff {
            tab.origin = (at.window_x - at.x, at.window_y - at.y);
        }
        tx.live_only();
    }

    /// A press on the diff's code dragged over other lines chooses them, highlighted as it
    /// goes, and opens the comment box on them when let go. One that stays on its own line is
    /// a press elsewhere; text there is selected by a double or triple click.
    pub fn drag_diff_lines(&mut self, d: &mut Drag, tx: &mut Tx) {
        let Some(tab) = &mut self.diff else { return };
        let (x, y) = (d.x + tab.origin.0, d.y + tab.origin.1);
        match d.phase {
            Phase::Down => {
                tab.pressed = None;
                tx.element_at_in("diff", x, y, |app: &mut App, at, _| {
                    app.diff_line_pressed(at)
                });
            }
            Phase::Move => tx.element_at_in("diff", x, y, |app: &mut App, at, _| {
                app.diff_line_reached(at)
            }),
            Phase::Up => {
                let pressed = tab.pressed.take();
                let lines = pressed.as_ref().and_then(|p| p.lines);
                if d.cancelled() {
                    if let Some(p) = pressed.filter(|p| p.lines.is_some()) {
                        tab.state.set_selection(p.was);
                    }
                } else if lines.is_some() {
                    self.choose_diff_lines(lines);
                } else {
                    self.diff_pressed_elsewhere();
                }
            }
        }
    }

    /// The line a press on the diff's code began on: as the file is now, unless it was removed.
    fn diff_line_pressed(&mut self, at: Option<Picked>) {
        let Some(tab) = &mut self.diff else { return };
        let Some(at) = at.and_then(|p| lines_at(&tab.state, p.path())) else {
            return;
        };
        let side = if at.new.is_some() {
            Side::New
        } else {
            Side::Old
        };
        let Some(line) = at.on(side) else { return };
        tab.pressed = Some(Pressed {
            file: at.file,
            row: at.row,
            start: LineRef::new(side, line),
            lines: None,
            was: tab.state.selection(),
        });
    }

    /// The drag reached the line under the pointer, on the side it began on; a line only on
    /// the other side leaves the range where it was.
    fn diff_line_reached(&mut self, at: Option<Picked>) {
        let Some(tab) = &mut self.diff else { return };
        let Some(pressed) = &mut tab.pressed else {
            return;
        };
        let Some(at) = at.and_then(|p| lines_at(&tab.state, p.path())) else {
            return;
        };
        if at.file != pressed.file || (pressed.lines.is_none() && at.row == pressed.row) {
            return;
        }
        let side = pressed.start.side;
        let end = at
            .on(side)
            .map(|n| LineRef::new(side, n))
            .or(pressed.lines.map(|l| l.end))
            .unwrap_or(pressed.start);
        let lines = LineRange {
            file: pressed.file,
            start: pressed.start,
            end,
        };
        pressed.lines = Some(lines);
        tab.state.set_selection(Some(lines));
    }

    /// Makes the comment written a draft about the lines selected.
    pub fn add_diff_comment(&mut self) {
        let offered = self.comment_destinations();
        let (Some(record), Some(tab)) = (&self.record.open, &mut self.diff) else {
            return;
        };
        let to = if offered.contains(&tab.to) {
            tab.to
        } else {
            To::Private
        };
        let kind = match to {
            To::Private => record.kind,
            _ => Kind::Comment,
        };
        let (Some(anchor), Some(said)) = (
            tab.writing.clone().or_else(|| tab.anchor()),
            kept(kind, &tab.comment.text),
        ) else {
            return;
        };
        let run = record.key();
        let task = record.task.clone();
        let posting = match to {
            To::Thread => {
                let key = super::act::new_request();
                let Some(write) = tab.start_thread(&anchor, &said, &key) else {
                    tab.comment_said = Some(not_in_patch(&anchor));
                    return;
                };
                Some(Posting {
                    key,
                    mr: tab
                        .source
                        .as_ref()
                        .map_or_else(String::new, |c| c.mr.clone()),
                    anchor: Some(anchor.clone()),
                    write: Write::StartThread(write),
                    said: None,
                })
            }
            _ => None,
        };
        tab.comment = TextEdit::default();
        tab.writing = None;
        tab.state.set_selection(None);
        match (to, posting) {
            (To::Thread, Some(posting)) => {
                let key = posting.key.clone();
                self.record.posts.entry(run).or_default().push(posting);
                self.post_thread(key);
            }
            (To::Task, _) => self.post_task(&anchor, &said),
            _ => {
                self.record.made += 1;
                let draft = Draft {
                    id: format!("d{}", self.record.made),
                    anchor,
                    kind,
                    text: said,
                };
                self.record.keep_draft(run, task, draft);
                self.ask_follow_up();
            }
        }
        if let Some(record) = &mut self.record.open {
            record.kind = Kind::Comment;
        }
        self.diff_drafts_changed();
    }

    /// Where the comment box can send its words: a private draft always; a thread where the
    /// change's threads were read and the login may start one; a post where there is a Task.
    pub fn comment_destinations(&self) -> Vec<To> {
        let mut offered = vec![To::Private];
        let Some(tab) = &self.diff else {
            return offered;
        };
        if tab.source.is_some() && matches!(&tab.threads, Some(Ok(read)) if read.can_start) {
            offered.push(To::Thread);
        }
        if self.record.open.as_ref().is_some_and(|r| r.task.is_some()) {
            offered.push(To::Task);
        }
        offered
    }

    /// Chooses where the comment box sends its words, among those offered.
    pub fn comment_to(&mut self, to: To) {
        if !self.comment_destinations().contains(&to) {
            return;
        }
        if let Some(tab) = &mut self.diff {
            tab.to = to;
            tab.comment_said = None;
        }
    }

    /// Writes a kept thread to its change's forge under the key it was made with; it goes once
    /// written, and stays saying why where the forge refused it or may not have taken it.
    pub fn post_thread(&mut self, key: String) {
        let (Some(core), Some(record)) = (self.core.clone(), &self.record.open) else {
            return;
        };
        let run = record.key();
        let Some(posting) = self
            .record
            .posts
            .get_mut(&run)
            .and_then(|posts| posts.iter_mut().find(|p| p.key == key))
        else {
            return;
        };
        posting.said = None;
        let payload = ChangeThreadWritePayload {
            installation: run.0.clone(),
            run_id: run.1.clone(),
            mr: posting.mr.clone(),
            write: posting.write.clone(),
        };
        self.diff_drafts_changed();
        core.request(
            "changeThreadWrite",
            payload,
            move |app: &mut App,
                  done: Result<ChangeThreadWriteSuccess, crate::calls::CallError>| {
                let unknown = "May have landed; Collie checks before sending again.";
                let written = match &done {
                    Ok(ChangeThreadWriteSuccess::Written(w)) => Some(w.thread.clone()),
                    _ => None,
                };
                let said = match done {
                    Ok(ChangeThreadWriteSuccess::Written(_)) => None,
                    Ok(ChangeThreadWriteSuccess::WriteRefused(no)) => {
                        Some(format!("Not posted: {}", no.reason))
                    }
                    Ok(ChangeThreadWriteSuccess::WriteUnknown(maybe)) => {
                        Some(format!("{unknown} {}", maybe.reason))
                    }
                    Err(why) => Some(format!("{unknown} {}", why.0)),
                };
                let Some(posts) = app.record.posts.get_mut(&run) else {
                    return;
                };
                let reply = posts
                    .iter()
                    .find(|p| p.key == key)
                    .and_then(|p| p.reply_to().map(String::from));
                let refocus = match (reply, written) {
                    (Some(thread), _) | (None, Some(Some(thread))) => {
                        Some(format!("thread-{thread}"))
                    }
                    (None, Some(None)) => None,
                    (None, None) => Some(format!("post-{key}")),
                };
                if let Some(tab) = &mut app.diff {
                    tab.refocus = refocus;
                }
                match said {
                    None => {
                        posts.retain(|p| p.key != key);
                        app.read_threads();
                    }
                    Some(said) => {
                        if let Some(posting) = posts.iter_mut().find(|p| p.key == key) {
                            posting.said = Some(said);
                        }
                    }
                }
                app.diff_drafts_changed();
            },
        );
    }

    /// The replies to a thread not written yet.
    pub fn replies_to<'a>(&'a self, thread: &'a str) -> impl Iterator<Item = &'a Posting> + 'a {
        self.record
            .open
            .as_ref()
            .and_then(|record| self.record.posts.get(&record.key()))
            .into_iter()
            .flatten()
            .filter(move |p| p.reply_to() == Some(thread))
    }

    /// Opens the reply box on a thread, closing any other.
    pub fn open_reply(&mut self, thread: &str) {
        if let Some(tab) = &mut self.diff {
            let mut words = TextEdit::default();
            words.focused = true;
            tab.replying = Some((thread.into(), words));
        }
        self.diff_drafts_changed();
    }

    pub fn cancel_reply(&mut self) {
        if let Some(tab) = &mut self.diff {
            tab.replying = None;
        }
        self.diff_drafts_changed();
    }

    /// Keeps the reply under a new key and writes it to its thread.
    pub fn send_reply(&mut self) {
        let (Some(record), Some(tab)) = (&self.record.open, &mut self.diff) else {
            return;
        };
        let Some((thread, words)) = tab.replying.take_if(|(_, w)| !w.text.trim().is_empty()) else {
            return;
        };
        let key = super::act::new_request();
        let posting = Posting {
            key: key.clone(),
            mr: tab
                .source
                .as_ref()
                .map_or_else(String::new, |c| c.mr.clone()),
            anchor: None,
            write: Write::ReplyThread(ReplyThread {
                tag: ReplyThreadTag::ReplyThread,
                key: key.clone(),
                thread,
                body: words.text.trim().into(),
            }),
            said: None,
        };
        tab.refocus = posting.reply_to().map(|t| format!("thread-{t}"));
        self.record
            .posts
            .entry(record.key())
            .or_default()
            .push(posting);
        self.post_thread(key);
    }

    /// Resolves or reopens a thread, saying how it went once.
    pub fn resolve_thread(&mut self, thread: &str, resolved: bool) {
        let (Some(core), Some(record), Some(tab)) =
            (self.core.clone(), &self.record.open, &self.diff)
        else {
            return;
        };
        let by = tab
            .threads()
            .iter()
            .find(|t| t.id == thread)
            .and_then(|t| t.notes.first())
            .map_or_else(|| "the".to_string(), |n| format!("{}'s", n.author));
        let run = record.key();
        let payload = ChangeThreadWritePayload {
            installation: run.0,
            run_id: run.1,
            mr: tab
                .source
                .as_ref()
                .map_or_else(String::new, |c| c.mr.clone()),
            write: Write::ResolveThread(ResolveThread {
                tag: ResolveThreadTag::ResolveThread,
                thread: thread.into(),
                resolved,
            }),
        };
        let thread = thread.to_string();
        let (done, not) = match resolved {
            true => ("Resolved", "Not resolved"),
            false => ("Reopened", "Not reopened"),
        };
        self.record.notice = None;
        core.request(
            "changeThreadWrite",
            payload,
            move |app: &mut App,
                  answer: Result<ChangeThreadWriteSuccess, crate::calls::CallError>| {
                let again = format!(
                    "May have been {}; Collie reads the threads again.",
                    done.to_lowercase()
                );
                let (said, failed, reread) = match answer {
                    Ok(ChangeThreadWriteSuccess::Written(_)) => {
                        (format!("{done} {by} thread."), false, true)
                    }
                    Ok(ChangeThreadWriteSuccess::WriteRefused(no)) => {
                        (format!("{not}: {}", no.reason), true, false)
                    }
                    Ok(ChangeThreadWriteSuccess::WriteUnknown(maybe)) => {
                        (format!("{again} {}", maybe.reason), true, true)
                    }
                    Err(why) => (format!("{again} {}", why.0), true, true),
                };
                app.record.notice = Some(super::act::Notice {
                    said,
                    failed,
                    again: None,
                });
                if let Some(tab) = &mut app.diff {
                    tab.refocus = Some(format!("thread-{thread}"));
                }
                if reread {
                    app.read_threads();
                }
            },
        );
    }

    /// Lets go of a thread not written, its words with it.
    pub fn discard_post(&mut self, key: &str) {
        let Some(record) = &self.record.open else {
            return;
        };
        if let Some(posts) = self.record.posts.get_mut(&record.key()) {
            posts.retain(|p| p.key != key);
        }
        self.diff_drafts_changed();
    }

    /// Posts the words on the Task's Activity, saying where on the change they are about.
    fn post_task(&mut self, anchor: &Anchor, said: &str) {
        let Some(record) = &self.record.open else {
            return;
        };
        let (Some(task), Anchor::Diff { lines, .. }) = (record.task.clone(), anchor) else {
            return;
        };
        let quote: Vec<String> = lines.iter().map(|line| format!("> {line}")).collect();
        let text = format!(
            "{}\n\n{}\n\n{said}",
            super::view::anchor_said(anchor, self.many_mrs()),
            quote.join("\n")
        );
        let action = ActPayloadAction::TaskPost(TaskPost {
            tag: TaskPostTag::TaskPost,
            task,
            text,
        });
        self.act_in_record(
            record.installation.clone(),
            action,
            super::act::After::Nothing,
        );
    }

    /// Ticks a file viewed, or unticks it.
    pub fn toggle_viewed(&mut self, path: &str) {
        let (Some(record), Some(tab)) = (&self.record.open, &mut self.diff) else {
            return;
        };
        let Some(file) = tab.files.iter().find(|f| f.path == path) else {
            return;
        };
        let ticks = self
            .record
            .viewed
            .entry(viewed_key(record, &tab.source))
            .or_default();
        *ticks = if is_viewed(ticks, file, &tab.base) {
            untick_viewed(ticks, path)
        } else {
            tick_viewed(ticks, file, &tab.base)
        };
        // A file ticked viewed closes, as a reviewed file does on a forge.
        let open = !is_viewed(ticks, file, &tab.base);
        tab.choices.insert(path.into(), open);
        self.choices_changed();
    }

    pub fn open_every_file(&mut self, open: bool) {
        if let Some(tab) = &mut self.diff {
            tab.choices = choice_for_every(&tab.files, open);
        }
        self.choices_changed();
    }

    /// The files whose patch is read.
    fn read_files(&self) -> HashSet<String> {
        let Some(record) = &self.record.open else {
            return HashSet::new();
        };
        if let Some(tab) = self.diff.as_ref().filter(|tab| tab.source.is_some()) {
            return tab.files.iter().map(|f| f.path.clone()).collect();
        }
        record
            .items
            .iter()
            .filter(|(_, item)| matches!(item, super::Item::Read(_)))
            .filter_map(|(item, _)| item.strip_prefix("diff:").map(String::from))
            .collect()
    }

    /// Draws each file open or closed as chosen, reading those opened before they are read.
    fn choices_changed(&mut self) {
        let read = self.read_files();
        let Some(tab) = &mut self.diff else { return };
        tab.apply_choices(&read);
        let wanted: Vec<String> = tab
            .files
            .iter()
            .filter(|f| file_open(f, &tab.choices) && !read.contains(&f.path))
            .map(|f| f.path.clone())
            .collect();
        for path in wanted {
            self.want_file(&path);
        }
    }

    /// Scrolls the diff to the file one step from the one shown: `j` and `k`.
    pub fn file_step(&mut self, step: isize, tx: &mut Tx) {
        let Some(tab) = &mut self.diff else { return };
        let Some(next) = file_beside(&tab.files, tab.active().as_deref(), step) else {
            return;
        };
        self.go_to_file(&next, None, tx);
    }

    /// Scrolls the diff to a file, or a line of it as it is now, opening it; an open comment
    /// box closes.
    pub fn go_to_file(&mut self, path: &str, line: Option<u32>, tx: &mut Tx) {
        self.close_diff_comment();
        let Some(tab) = &mut self.diff else { return };
        let Some(index) = tab.state.file_index(path) else {
            return;
        };
        tab.choices.insert(path.into(), true);
        let read = self.read_files().contains(path);
        let Some(tab) = &mut self.diff else { return };
        if !read {
            tab.state.scroll_to_file(index, tx);
            self.want_file(path);
            return;
        }
        tab.state.set_collapsed(index, false);
        match line {
            Some(line) => {
                tab.state
                    .scroll_to_line(index, LineRef::new(rune_kit::diff::Side::New, line), tx)
            }
            None => tab.state.scroll_to_file(index, tx),
        }
    }

    /// Shows a change's diff on the Diff tab, read from its forge the first time it is asked
    /// at this head; the Run's own patch is kept aside as it was.
    pub fn open_change_diff(&mut self, change: Change) {
        let Some(record) = &mut self.record.open else {
            return;
        };
        record.chosen = Some("diff".into());
        if self.diff.as_ref().is_some_and(|tab| tab.source.is_some()) {
            self.close_diff_comment();
        }
        let tabs = [self.diff.take(), self.kept_diff.take()];
        let (mut branch, mut same) = (None, None);
        for tab in tabs.into_iter().flatten() {
            match &tab.source {
                None => branch = Some(tab),
                Some(had) if *had == change => same = Some(tab),
                Some(_) => {}
            }
        }
        if let Some(tab) = &mut branch {
            tab.left_at = tab.active();
            tab.writing = None;
            tab.state.set_selection(None);
        }
        self.kept_diff = branch;
        self.diff = Some(match same {
            Some(kept) => DiffTab::asking_again(kept),
            None => DiffTab::asking(change),
        });
        self.ask_change_diff();
    }

    /// Asks the host for the shown change's diff, rechecking its login, as the newest ask.
    fn ask_change_diff(&mut self) {
        static ASKED: AtomicU64 = AtomicU64::new(0);
        let (Some(record), Some(tab)) = (&self.record.open, &mut self.diff) else {
            return;
        };
        let Some(change) = tab.source.clone() else {
            return;
        };
        let asked = ASKED.fetch_add(1, Ordering::Relaxed) + 1;
        tab.asked = asked;
        let (installation, run, serial) = (
            record.installation.clone(),
            record.run.clone(),
            record.serial,
        );
        self.read_ships();
        let Some(core) = self.core.clone() else {
            return;
        };
        self.read_threads();
        let payload = ChangeDiffPayload {
            installation: installation.clone(),
            run_id: run.clone(),
            mr: change.mr.clone(),
            head: (!change.head.is_empty()).then(|| change.head.clone()),
        };
        core.request(
            "changeDiff",
            payload,
            move |app: &mut App, read: Result<ChangeDiffSuccess, _>| {
                if app.record.open.as_ref().is_none_or(|r| {
                    r.serial != serial || r.run != run || r.installation != installation
                }) {
                    return;
                }
                app.change_read(&change, asked, read.map_err(|e| e.to_string()));
            },
        );
    }

    /// Reads the shown change's forge threads, as part of its newest ask.
    fn read_threads(&mut self) {
        let (Some(core), Some(record), Some(tab)) =
            (self.core.clone(), &self.record.open, &self.diff)
        else {
            return;
        };
        let Some(change) = &tab.source else {
            return;
        };
        let (asked, serial) = (tab.asked, record.serial);
        let (to, of) = (record.installation.clone(), record.run.clone());
        let payload = ChangeThreadsPayload {
            installation: to.clone(),
            run_id: of.clone(),
            mr: change.mr.clone(),
        };
        core.request(
            "changeThreads",
            payload,
            move |app: &mut App, read: Result<ChangeThreadsSuccess, crate::calls::CallError>| {
                if app
                    .record
                    .open
                    .as_ref()
                    .is_none_or(|r| r.serial != serial || r.run != of || r.installation != to)
                {
                    return;
                }
                let read = match read {
                    Ok(ChangeThreadsSuccess::ChangeThreads(read)) => Ok(read),
                    Ok(ChangeThreadsSuccess::Unavailable(none)) => Err(none.reason),
                    Err(why) => Err(why.0),
                };
                let mine = |tab: &&mut DiffTab| tab.asked == asked;
                if let Some(tab) = app.kept_diff.as_mut().filter(mine) {
                    tab.threads = Some(read);
                } else if let Some(tab) = app.diff.as_mut().filter(mine) {
                    tab.threads = Some(read);
                    app.diff_drafts_changed();
                }
            },
        );
    }

    /// A change's diff came, or why it could not: drawn on its tab, wherever that is now.
    fn change_read(
        &mut self,
        asked: &Change,
        number: u64,
        read: Result<ChangeDiffSuccess, String>,
    ) {
        let waiting =
            |tab: &DiffTab| tab.source.as_ref() == Some(asked) && tab.asked == number && !tab.built;
        let shown = self.diff.as_ref().is_some_and(waiting);
        let slot = if shown {
            &mut self.diff
        } else {
            &mut self.kept_diff
        };
        let Some(tab) = slot.as_mut().filter(|tab| waiting(tab)) else {
            return;
        };
        tab.built = true;
        let diff = match read {
            Ok(ChangeDiffSuccess::ChangeDiff(diff)) => diff,
            Ok(ChangeDiffSuccess::Unavailable(none)) => {
                tab.said = Some(none.reason);
                return;
            }
            Err(failed) => {
                tab.said = Some(failed);
                return;
            }
        };
        tab.source = Some(Change {
            head: diff.head.clone(),
            ..asked.clone()
        });
        tab.said = diff.omitted;
        tab.base = diff.base;
        tab.start = diff.start;
        let files: Vec<File> = diff.files.iter().map(file_of).collect();
        tab.files = files_of(&diff_tree(&files));
        tab.parsed.clear();
        tab.files_version += 1;
        *tab.tree_memo.borrow_mut() = None;
        tab.patches = diff
            .files
            .iter()
            .map(|f| (f.path.clone(), f.patch.clone()))
            .collect();
        tab.omitted = diff
            .files
            .into_iter()
            .filter_map(|f| Some((f.path, f.omitted?)))
            .collect();
        if shown {
            self.redraw_diff();
            self.mark_finding();
        }
    }

    /// Opens a finding where its reviewer recorded it: its change at the head reviewed, with
    /// its lines chosen on their side; Back returns to it.
    pub fn open_finding(&mut self, at: usize, change: Change, recorded: Recorded) {
        self.show_finding(change, recorded);
        if let Some(record) = &mut self.record.open {
            record.from_finding = Some(at);
        }
    }

    /// The finding's change at its head, its lines chosen once drawn.
    pub(super) fn show_finding(&mut self, change: Change, recorded: Recorded) {
        self.open_change_diff(change);
        if let Some(tab) = &mut self.diff {
            tab.recorded = Some(recorded);
        }
        self.mark_finding();
    }

    /// Chooses the finding's lines on the change shown, once its diff is drawn.
    fn mark_finding(&mut self) {
        let Some(tab) = self.diff.as_mut().filter(|tab| tab.built) else {
            return;
        };
        let Some(spot) = &tab.recorded else { return };
        let Some(file) = tab.state.file_index(&spot.path) else {
            return;
        };
        let (start, end) = (
            LineRef::new(spot.side, spot.first),
            LineRef::new(spot.side, spot.last),
        );
        tab.state.set_collapsed(file, false);
        tab.state
            .set_selection(Some(LineRange { file, start, end }));
        tab.land = true;
    }

    /// Scrolls to the finding's first line, the once, after the diff is laid out.
    pub fn land_finding(&mut self, tx: &mut Tx) {
        let Some(tab) = &mut self.diff else { return };
        if !std::mem::take(&mut tab.land) {
            return;
        }
        let Some(range) = tab.state.selection() else {
            return;
        };
        tab.state.scroll_to_line(range.file, range.start, tx);
    }

    /// Shows the Run's own patch, or the change kept beside it, each as it was left.
    pub fn show_diff_source(&mut self, change: bool) {
        if self.diff.as_ref().is_some_and(|tab| tab.source.is_some()) == change {
            return;
        }
        self.diff_left();
        let kept = self.kept_diff.take();
        self.kept_diff = self.diff.take();
        self.diff = kept;
        if change {
            self.diff = self.diff.take().map(DiffTab::asking_again);
            self.ask_change_diff();
            return;
        }
        self.read_diff();
        self.redraw_diff();
        self.read_more_files();
    }
}

/// A change's file as the tree lists it; a rename is a change to the file at its new path.
fn file_of(file: &ChangeDiffFile) -> File {
    File {
        path: file.path.clone(),
        status: match file.status {
            ChangeDiffFileStatus::Added => FileStatus::Added,
            ChangeDiffFileStatus::Deleted => FileStatus::Deleted,
            ChangeDiffFileStatus::Modified | ChangeDiffFileStatus::Renamed => FileStatus::Modified,
        },
        added: file.added,
        removed: file.removed,
    }
}

/// Whose viewed ticks a tab shows: the Run's own patch, or each change of the Run apart.
pub fn viewed_key(record: &super::Record, source: &Option<Change>) -> (String, String) {
    match source {
        None => record.key(),
        Some(change) => (
            record.installation.clone(),
            format!("{}\n{}", record.run, change.mr),
        ),
    }
}

fn filtered_tree(tab: &DiffTab) -> Rc<Vec<TreeNode>> {
    let text = tab.filter.text.clone();
    if let Some((version, cached, tree)) = &*tab.tree_memo.borrow()
        && *version == tab.files_version
        && *cached == text
    {
        return Rc::clone(tree);
    }
    let tree = Rc::new(filter_tree(&diff_tree(&tab.files), &text));
    *tab.tree_memo.borrow_mut() = Some((tab.files_version, text, Rc::clone(&tree)));
    tree
}

struct TreeContext<'a> {
    tab: &'a DiffTab,
    ticks: Option<&'a Ticks>,
    drafted: HashMap<String, usize>,
    active: Option<String>,
    filtering: bool,
}

fn tree_rows(nodes: &[TreeNode], depth: usize, k: &Kit, ctx: &TreeContext, out: &mut Vec<El>) {
    let tab = ctx.tab;
    let ticks = ctx.ticks;
    let active = &ctx.active;
    for node in nodes {
        let indent = 8.0 + 12.0 * depth.min(4) as f32;
        match node {
            TreeNode::Folder {
                key,
                label,
                children,
            } => {
                let open = folder_open(key, &tab.closed, ctx.filtering);
                let folder = key.clone();
                out.push(
                    row()
                        .key(format!("tree-{key}"))
                        .role("button")
                        .label(format!("{label}/"))
                        .expanded(open)
                        .focusable(true)
                        .gap(4.0)
                        .center_y()
                        .h(26.0)
                        .pl(indent - 4.0)
                        .pr(8.0)
                        .radius(k.radius.sm)
                        .hover(k.c.surface_hover)
                        .on_press(move |app: &mut App| app.toggle_folder(&folder))
                        .child(
                            icon(
                                if open {
                                    k.glyph.triangle_down
                                } else {
                                    k.glyph.triangle_right
                                },
                                14.0,
                            )
                            .color(k.c.icon_faint),
                        )
                        .child(
                            text(format!("{label}/"))
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_muted)
                                .truncate()
                                .a11y_hidden(),
                        ),
                );
                if open {
                    tree_rows(children, depth + 1, k, ctx, out);
                }
            }
            TreeNode::File { key, label, file } => {
                let facts = facts_with_drafts(file, ctx.drafted.get(key).copied().unwrap_or(0));
                let viewed = ticks.is_some_and(|t| is_viewed(t, file, &tab.base));
                let mark = match file.status {
                    FileStatus::Added => k.c.success.icon,
                    FileStatus::Deleted => k.c.danger.icon,
                    FileStatus::Modified => k.c.warning.icon,
                };
                let omitted = tab.omitted.get(key);
                let counts = match (facts.lines, omitted) {
                    (_, Some(_)) => "not shown".into(),
                    (Some((added, removed)), None) => format!("+{added} −{removed}"),
                    (None, None) => "binary".into(),
                };
                let mut said = vec![label.clone()];
                if let Some(why) = omitted {
                    said.push(why.clone());
                }
                if viewed {
                    said.push("viewed".into());
                }
                if facts.drafts > 0 {
                    said.push(format!("{} drafts", facts.drafts));
                }
                said.push(counts.clone());
                let path = key.clone();
                let shown = active.as_deref() == Some(key.as_str());
                let reading = tab.reading.contains(key) || tab.queued.contains(key);
                out.push(
                    row()
                        .key(format!("tree-file-{key}"))
                        .role("button")
                        .label(said.join(", "))
                        .focusable(true)
                        .checked(shown)
                        .gap(8.0)
                        .center_y()
                        .h(26.0)
                        .pl(indent + 14.0)
                        .pr(8.0)
                        .radius(k.radius.sm)
                        .fill(if shown { k.c.layer_03 } else { k.c.layer_01 })
                        .hover(k.c.surface_hover)
                        .on_press_tx(move |app: &mut App, tx| app.go_to_file(&path, None, tx))
                        .child(
                            text(facts.status)
                                .font(k.ty.text_xsmall_medium)
                                .color(mark)
                                .w(10.0)
                                .a11y_hidden(),
                        )
                        .child(
                            text(label.clone())
                                .font(k.ty.text_xsmall)
                                .color(if viewed {
                                    k.c.text_faint
                                } else {
                                    k.c.text_base
                                })
                                .truncate()
                                .grow(1.0)
                                .min_w(0.0)
                                .a11y_hidden(),
                        )
                        .children((facts.drafts > 0).then(|| {
                            text(format!("✎{}", facts.drafts))
                                .font(k.ty.text_xsmall)
                                .color(k.c.info.icon)
                                .a11y_hidden()
                        }))
                        .children(viewed.then(|| {
                            icon(k.glyph.check_small, 14.0)
                                .color(k.c.success.icon)
                                .a11y_hidden()
                        }))
                        .child(
                            text(if reading { "reading…".into() } else { counts })
                                .font(k.ty.text_xsmall)
                                .color(k.c.text_faint)
                                .a11y_hidden(),
                        ),
                );
            }
        }
    }
}

fn diff_tab_of(app: &mut App) -> &mut DiffTab {
    app.diff.as_mut().expect("an open diff")
}

/// The Diff tab: the tree, the toolbar, the diff, and the composer for a selection.
pub fn view(app: &App, k: &Kit) -> El {
    let Some(tab) = &app.diff else {
        return text("Reading the diff…")
            .color(k.c.text_muted)
            .key("diff-reading");
    };
    let Some(record) = &app.record.open else {
        return col();
    };
    let in_flight = tab.reading.len() + tab.queued.len();
    let reading = (in_flight > 0).then(|| {
        text(format!(
            "Reading {in_flight} {}…",
            if in_flight == 1 { "file" } else { "files" }
        ))
        .key("diff-reading")
        .role("status")
        .font(k.ty.text_xsmall)
        .color(k.c.text_faint)
    });
    let ticks = app
        .record
        .viewed
        .get(&viewed_key(record, &tab.source))
        .cloned()
        .unwrap_or_default();
    let split = tab.state.mode() == DiffMode::Split;
    let layout = SegmentedControl::new(&["Unified", "Split"], Some(split as usize))
        .label("Layout")
        .on_pick(|app: &mut App, at, _| {
            diff_of_mut(app).set_mode(if at == 1 {
                DiffMode::Split
            } else {
                DiffMode::Unified
            })
        })
        .build(k)
        .key("diff-layout");
    let wrap = Checkbox::new(tab.state.wrap())
        .label("Wrap")
        .on_toggle(|app: &mut App| {
            let state = diff_of_mut(app);
            state.set_wrap(!state.wrap());
        })
        .build(k)
        .key("diff-wrap");
    let every = |label: &str, key: &str, open: bool| {
        Button::new(label)
            .variant(ButtonVariant::Ghost)
            .on_press(move |app: &mut App| app.open_every_file(open))
            .build(k)
            .key(key.to_string())
    };
    let change = tab
        .source
        .as_ref()
        .or(app.kept_diff.as_ref().and_then(|kept| kept.source.as_ref()));
    let has_branch = tab.source.is_none()
        || app.kept_diff.is_some()
        || record
            .detail()
            .and_then(|d| d.diff.as_ref())
            .is_some_and(|d| !d.files.is_empty());
    let source = change.map(|change| {
        let said = change.said();
        if !has_branch {
            return text(said)
                .key("diff-source")
                .font(k.ty.text_xsmall_medium)
                .color(k.c.text_muted);
        }
        SegmentedControl::new(
            &["Branch patch", said.as_str()],
            Some(tab.source.is_some() as usize),
        )
        .label("Diff of")
        .on_pick(|app: &mut App, at, _| app.show_diff_source(at == 1))
        .build(k)
        .key("diff-source")
    });
    let said = tab.said.clone().map(|said| {
        text(said)
            .key("diff-said")
            .role("status")
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
    });
    let recorded = tab
        .recorded
        .as_ref()
        .filter(|spot| tab.built && tab.state.file_index(&spot.path).is_none())
        .map(|spot| {
            let place = spot.said(tab.source.as_ref().map_or("", |c| c.head.as_str()));
            col()
                .key("finding-recorded")
                .role("note")
                .label(place.clone())
                .gap(6.0)
                .padding(12.0)
                .w_full()
                .radius(k.radius.md)
                .fill(k.c.layer_02)
                .border(1.0, k.c.border_base)
                .child(
                    text(place)
                        .font(k.ty.ui_medium)
                        .color(k.c.text_strong)
                        .wrap(),
                )
                .child(
                    text("The patch of that revision is not shown here, so the finding is not placed on the file as it is now.")
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .wrap(),
                )
                .children(spot.quote.clone().map(|quote| {
                    text(quote)
                        .key("finding-quote")
                        .font(k.ty.mono)
                        .color(k.c.text_strong)
                        .selectable(true)
                        .wrap()
                }))
        });
    let ships = tab
        .source
        .as_ref()
        .filter(|_| tab.built && !tab.base.is_empty() && app.record_archived().is_none())
        .into_iter()
        .flat_map(|change| {
            record
                .offers
                .iter()
                .filter(|offer| offer.ships.is_some())
                .map(move |offer| {
                    let id = offer.id.clone();
                    Button::new(offer.title.clone())
                        .variant(ButtonVariant::Outline)
                        .disabled(offer.unavailable.is_some())
                        .on_press(move |app: &mut App| app.ship_change(id.clone()))
                        .build(k)
                        .key(format!("diff-ship-{}", offer.id))
                        .label(format!("{} {}", offer.title, change.said()))
                })
        });
    let form = match &record.form {
        Some(super::Form::Offer {
            change: Some(_), ..
        }) => super::view::form_view(app, record, k),
        _ => None,
    };
    let threads_said = match &tab.threads {
        Some(Err(why)) => Some((
            format!("The change's threads could not be read: {why}"),
            "diff-threads-unread",
        )),
        Some(Ok(read)) if !read.can_start => Some((
            "You can read this change's threads, not start one.".to_string(),
            "diff-threads-read-only",
        )),
        _ => None,
    }
    .map(|(said, key)| {
        text(said)
            .key(key)
            .role("status")
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
    });
    let head = tab.source.as_ref().map_or("", |c| c.head.as_str());
    let elsewhere: Vec<El> = tab
        .threads()
        .iter()
        .filter(|thread| tab.thread_at(thread).is_none())
        .map(|thread| thread_view(app, thread, Some(thread_place(thread, head)), k))
        .collect();
    let elsewhere = (!elsewhere.is_empty()).then(|| {
        col()
            .key("diff-threads-elsewhere")
            .role("group")
            .label("Threads not on these lines")
            .gap(8.0)
            .w_full()
            .children(elsewhere)
    });
    let toolbar = row()
        .key("diff-toolbar")
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .w_full()
        .children(source)
        .children(said)
        .children(ships)
        .children(threads_said)
        .child(
            text(viewed_count(&ticks, &tab.files, &tab.base))
                .key("diff-viewed")
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted),
        )
        .children(reading)
        .child(rune::spacer())
        .child(
            row()
                .gap(12.0)
                .center_y()
                .child(every("Expand all", "diff-expand", true))
                .child(every("Collapse all", "diff-collapse", false))
                .child(wrap)
                .child(layout),
        );
    let filter = TextInput::new(&tab.filter)
        .placeholder("Filter files")
        .label("Filter files")
        .on_edit(|app: &mut App| &mut diff_tab_of(app).filter)
        .width(None)
        .build(k)
        .key("diff-filter")
        .w_full();
    let mut drafted = HashMap::new();
    for draft in app.record.drafts_of(record) {
        if let Anchor::Diff { path, of, .. } = &draft.anchor
            && *of == tab.source
        {
            *drafted.entry(path.clone()).or_insert(0) += 1;
        }
    }
    let tree = filtered_tree(tab);
    let ctx = TreeContext {
        tab,
        ticks: Some(&ticks),
        drafted,
        active: tab.active(),
        filtering: !tab.filter.text.trim().is_empty(),
    };
    let mut rows = Vec::new();
    tree_rows(&tree, 0, k, &ctx, &mut rows);
    let tree = col()
        .key("diff-tree")
        .role("group")
        .label("Changed files")
        .w(
            if record.width > 0.0 && record.width < super::view::BESIDE_W {
                220.0
            } else {
                280.0
            },
        )
        .gap(6.0)
        .min_h(0.0)
        .child(filter)
        .child(collie_desktop_chat::glide::smooth::<App>(
            col()
                .key("diff-files")
                .gap(1.0)
                .grow(1.0)
                .min_h(0.0)
                .scroll(rune::ScrollSpec {
                    stick_bottom: false,
                })
                .children(rows),
            "diff-files",
        ));
    let kit = k.clone();
    let header = move |app: &App, file: usize| -> El {
        let Some(tab) = &app.diff else { return row() };
        let Some(path) = tab.state.files().get(file).map(|f| f.path().to_string()) else {
            return row();
        };
        let ticks = app
            .record
            .open
            .as_ref()
            .and_then(|r| app.record.viewed.get(&viewed_key(r, &tab.source)));
        let viewed = tab
            .files
            .iter()
            .find(|f| f.path == path)
            .is_some_and(|f| ticks.is_some_and(|t| is_viewed(t, f, &tab.base)));
        let key = format!("viewed-{path}");
        if let Some(why) = tab.omitted.get(&path) {
            return row()
                .gap(8.0)
                .center_y()
                .child(
                    text(why.clone())
                        .key(format!("omitted-{path}"))
                        .font(kit.ty.text_xsmall)
                        .color(kit.c.text_faint),
                )
                .child(
                    Checkbox::new(viewed)
                        .label("Viewed")
                        .on_toggle(move |app: &mut App| app.toggle_viewed(&path))
                        .build(&kit)
                        .key(key),
                );
        }
        let unread = tab.unread.contains(&path)
            && tab
                .files
                .iter()
                .find(|f| f.path == path)
                .is_some_and(|f| f.added.is_some_and(|a| a + f.removed.unwrap_or(0) > 0));
        if unread {
            let reading = tab.reading.contains(&path) || tab.queued.contains(&path);
            let show = path.clone();
            return row()
                .gap(8.0)
                .center_y()
                .child(
                    text(if reading {
                        "Reading…"
                    } else {
                        "Not read yet"
                    })
                    .font(kit.ty.text_xsmall)
                    .color(kit.c.text_faint),
                )
                .children((!reading).then(|| {
                    Button::new("Show")
                        .variant(ButtonVariant::Ghost)
                        .on_press_tx(move |app: &mut App, tx| app.go_to_file(&show, None, tx))
                        .build(&kit)
                        .key(format!("show-{path}"))
                }));
        }
        Checkbox::new(viewed)
            .label("Viewed")
            .on_toggle(move |app: &mut App| app.toggle_viewed(&path))
            .build(&kit)
            .key(key)
    };
    let kit = k.clone();
    let note = move |app: &App, note: &Annotation| -> El {
        if note.id == WRITING {
            return composer(app, &kit);
        }
        if let Some(key) = note.id.strip_prefix("post:") {
            return app
                .record
                .open
                .as_ref()
                .and_then(|r| app.record.posts.get(&r.key()))
                .and_then(|posts| posts.iter().find(|p| p.key == key))
                .map_or_else(row, |posting| posting_view(posting, &kit));
        }
        if let Some(id) = note.id.strip_prefix("thread:") {
            return app
                .diff
                .as_ref()
                .and_then(|tab| tab.threads().iter().find(|t| t.id == id))
                .map_or_else(row, |thread| thread_view(app, thread, None, &kit));
        }
        let draft = app.record.open.as_ref().and_then(|r| {
            app.record
                .drafts_of(r)
                .iter()
                .find(|d| d.id == note.id)
                .cloned()
        });
        match draft {
            Some(draft) => super::view::draft_note(app, &draft, &kit),
            None => row(),
        }
    };
    let diff = DiffView::new(diff_of, diff_of_mut)
        .on_select(|app: &mut App, range, _| app.choose_diff_lines(range))
        .on_comment(|app: &mut App, range, _| app.choose_diff_lines(Some(range)))
        .header_actions(header)
        .annotation(note)
        .key("diff")
        .build(app, k);
    let root = match tab.refocus.clone() {
        Some(key) => row().on_layout_tx(move |app: &mut App, _, tx| {
            if let Some(tab) = &mut app.diff {
                tab.refocus = None;
            }
            tx.focus_when_shown(key.clone(), true);
        }),
        None => row(),
    };
    root.key("diff-tab")
        .gap(12.0)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .child(tree)
        .child(
            col()
                .gap(8.0)
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .children(form)
                .child(toolbar)
                .children(recorded)
                .children(elsewhere)
                .child(landed(
                    tab.land,
                    col()
                        .key("diff-body")
                        .grow(1.0)
                        .min_h(0.0)
                        .w_full()
                        .on_pointer_move_local(App::diff_pointer)
                        .on_drag(App::drag_diff_lines)
                        .child(diff),
                )),
        )
}

/// A thread being written to the change's forge: its words, and why it is not written yet.
fn posting_view(posting: &Posting, k: &Kit) -> El {
    let key = posting.key.clone();
    let again = key.clone();
    let said = posting.said.clone();
    col()
        .key(format!("post-{key}"))
        .role("group")
        .focusable(true)
        .tab_index(-1)
        .label(format!(
            "{} for the forge, {}",
            if posting.reply_to().is_some() {
                "Reply"
            } else {
                "Thread"
            },
            said.as_deref().unwrap_or("posting")
        ))
        .gap(6.0)
        .padding(10.0)
        .w_full()
        .radius(k.radius.md)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .child(
            text(posting.body().to_string())
                .font(k.ty.ui)
                .color(k.c.text_base)
                .selectable(true)
                .wrap(),
        )
        .child(
            text(said.clone().unwrap_or_else(|| "Posting…".into()))
                .role("status")
                .font(k.ty.text_xsmall)
                .color(if said.is_some() {
                    k.c.warning.fg
                } else {
                    k.c.text_muted
                })
                .wrap(),
        )
        .children(said.map(|_| {
            row()
                .gap(8.0)
                .child(
                    Button::new("Post again")
                        .variant(ButtonVariant::Outline)
                        .on_press(move |app: &mut App| app.post_thread(again.clone()))
                        .build(k)
                        .key(format!("post-again-{key}")),
                )
                .child(
                    Button::new("Discard")
                        .variant(ButtonVariant::Ghost)
                        .on_press(move |app: &mut App| app.discard_post(&key))
                        .build(k)
                        .key(format!("discard-post-{}", posting.key)),
                )
        }))
}

/// Where a thread not on the lines shown sits: its file and lines, and the head it is on.
fn thread_place(thread: &Thread, head: &str) -> String {
    let Some(path) = &thread.path else {
        return "On the change".into();
    };
    let lines = match (thread.line, thread.end) {
        (Some(a), Some(b)) if a != b => format!(" lines {a}–{b}"),
        (Some(a), _) | (None, Some(a)) => format!(" line {a}"),
        (None, None) => String::new(),
    };
    let at = match thread.revision.as_deref() {
        Some(revision) if revision != head => format!(
            " at {}, not the head shown",
            revision.get(..7).unwrap_or(revision)
        ),
        Some(_) => String::new(),
        None => " at a head not recorded".into(),
    };
    format!("{path}{lines}{at}")
}

/// A forge thread: who said what, whether it is resolved, and what the login cannot do on it.
fn thread_view(app: &App, thread: &Thread, place: Option<String>, k: &Kit) -> El {
    let by = thread.notes.first().map_or("no one", |n| n.author.as_str());
    let state = match (thread.resolvable, thread.resolved) {
        (_, true) => ", resolved",
        (true, false) => ", unresolved",
        (false, false) => "",
    };
    let barred = match (thread.can_reply, thread.can_resolve || !thread.resolvable) {
        (false, false) => Some("You can read this thread, not reply to it or resolve it."),
        (false, true) => Some("You can read this thread, not reply to it."),
        (true, false) => Some("You can read this thread, not resolve it."),
        (true, true) => None,
    };
    let faint = |said: String| {
        text(said)
            .font(k.ty.text_xsmall)
            .color(k.c.text_muted)
            .wrap()
    };
    col()
        .key(format!("thread-{}", thread.id))
        .role("group")
        .focusable(true)
        .tab_index(-1)
        .label(format!(
            "Thread by {by}{state}{}",
            place.as_ref().map_or(String::new(), |p| format!(", {p}"))
        ))
        .gap(6.0)
        .padding(10.0)
        .w_full()
        .radius(k.radius.md)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .children(place.map(faint))
        .children(thread.notes.iter().map(|note| {
            col()
                .gap(2.0)
                .child(
                    text(note.author.clone())
                        .font(k.ty.text_xsmall_medium)
                        .color(k.c.text_strong),
                )
                .child(
                    text(note.body.clone())
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .selectable(true)
                        .wrap(),
                )
        }))
        .children(thread.resolved.then(|| faint("Resolved".into())))
        .children(barred.map(|said| faint(said.into())))
        .children(
            app.replies_to(&thread.id)
                .map(|posting| posting_view(posting, k)),
        )
        .children(reply_box(app, thread, by, k))
        .child(thread_acts(app, thread, by, k))
}

/// Reply, and Resolve or Reopen, as far as the login may.
fn thread_acts(app: &App, thread: &Thread, by: &str, k: &Kit) -> El {
    let id = thread.id.clone();
    let replying = app
        .diff
        .as_ref()
        .and_then(|tab| tab.replying.as_ref())
        .is_some_and(|(to, _)| *to == id);
    let reply = (thread.can_reply && !replying).then(|| {
        let to = id.clone();
        Button::new("Reply")
            .variant(ButtonVariant::Outline)
            .on_press(move |app: &mut App| app.open_reply(&to))
            .build(k)
            .key(format!("reply-{id}"))
            .label(format!("Reply to {by}'s thread"))
    });
    let resolve = (thread.resolvable && thread.can_resolve).then(|| {
        let (said, key, resolved) = match thread.resolved {
            true => ("Reopen", "reopen", false),
            false => ("Resolve", "resolve", true),
        };
        let to = id.clone();
        Button::new(said)
            .variant(ButtonVariant::Ghost)
            .on_press(move |app: &mut App| app.resolve_thread(&to, resolved))
            .build(k)
            .key(format!("{key}-{id}"))
            .label(format!("{said} {by}'s thread"))
    });
    row().gap(8.0).children(reply).children(resolve)
}

/// The words of a reply being written to this thread.
fn reply_box(app: &App, thread: &Thread, by: &str, k: &Kit) -> Option<El> {
    let (to, words) = app.diff.as_ref()?.replying.as_ref()?;
    if *to != thread.id {
        return None;
    }
    let id = &thread.id;
    let label = app
        .diff
        .as_ref()
        .and_then(|tab| tab.source.as_ref())
        .map_or("the change", |c| c.label.as_str());
    Some(
        col()
            .gap(8.0)
            .child(
                TextInput::new(words)
                    .width(None)
                    .placeholder("Say what you reply")
                    .label(format!("Reply to {by}'s thread"))
                    .on_edit(|app: &mut App| {
                        &mut diff_tab_of(app)
                            .replying
                            .get_or_insert_with(Default::default)
                            .1
                    })
                    .on_submit(|app: &mut App, _| app.send_reply())
                    .build(k)
                    .key(format!("reply-words-{id}"))
                    .w_full(),
            )
            .child(
                row()
                    .gap(8.0)
                    .child(
                        Button::new("Reply")
                            .variant(ButtonVariant::Submit)
                            .disabled(words.text.trim().is_empty())
                            .on_press(App::send_reply)
                            .build(k)
                            .key(format!("send-reply-{id}"))
                            .description(format!(
                                "It is posted on {by}'s thread on {label} as your forge login."
                            )),
                    )
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .on_press(App::cancel_reply)
                            .build(k)
                            .key(format!("cancel-reply-{id}")),
                    ),
            ),
    )
}

/// Why a thread cannot go on these lines: the forge places a thread only on a line its patch has.
fn not_in_patch(anchor: &Anchor) -> String {
    let Anchor::Diff {
        first, last, of, ..
    } = anchor
    else {
        return "A thread goes on a change's lines; keep it as a private draft.".into();
    };
    let lines = match first == last {
        true => format!("Line {first}"),
        false => format!("Lines {first}–{last}"),
    };
    let label = of.as_ref().map_or("the change", |c| c.label.as_str());
    format!(
        "{lines} is not in {label}'s patch, so the forge cannot place a thread on it. Keep it as a private draft or post it to the Task."
    )
}

/// The diff's body, scrolled to a finding's lines once laid out where one waits.
fn landed(land: bool, body: El) -> El {
    match land {
        true => body.on_layout_tx(|app: &mut App, _, tx| app.land_finding(tx)),
        false => body,
    }
}

/// The comment box under the lines chosen: where it is, the words, Comment and Cancel. Enter
/// saves it and Escape closes it.
fn composer(app: &App, k: &Kit) -> El {
    let Some(tab) = &app.diff else { return row() };
    let Some(anchor) = &tab.writing else {
        return row();
    };
    let offered = app.comment_destinations();
    let to = if offered.contains(&tab.to) {
        tab.to
    } else {
        To::Private
    };
    let kind = match (to, &app.record.open) {
        (To::Private, Some(record)) => record.kind,
        _ => Kind::Comment,
    };
    let ready = kept(kind, &tab.comment.text).is_some();
    let (placeholder, field, save) = super::view::kind_words(kind);
    let many_mrs = app.many_mrs();
    let label = tab
        .source
        .as_ref()
        .map_or("the change", |c| c.label.as_str());
    let (goes, send) = match to {
        To::Private => (
            "kept as a private draft for the agent you send your review to".to_string(),
            save,
        ),
        To::Thread => (
            format!("posted as a thread on {label} as your forge login"),
            "Post thread",
        ),
        To::Task => (
            "posted on the Task's Activity, which everyone on the Task reads".to_string(),
            "Post to Task",
        ),
    };
    let names: Vec<&str> = offered
        .iter()
        .map(|to| match to {
            To::Private => "Private draft",
            To::Thread => "Thread",
            To::Task => "Task post",
        })
        .collect();
    let picker = (offered.len() > 1).then(|| {
        SegmentedControl::new(&names, offered.iter().position(|o| *o == to))
            .label("Send to")
            .on_pick(|app: &mut App, at, _| {
                if let Some(to) = app.comment_destinations().get(at).copied() {
                    app.comment_to(to);
                }
            })
            .build(k)
            .key("comment-to")
    });
    col()
        .key("diff-composer")
        .role("group")
        .label(format!(
            "{}, {goes}",
            super::view::anchor_said(anchor, many_mrs).replacen("On ", "Comment on ", 1)
        ))
        .gap(8.0)
        .padding(10.0)
        .w_full()
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .on_press(|_: &mut App| {})
        .child(
            text(super::view::anchor_said(anchor, many_mrs).replacen("On ", "Comment on ", 1))
                .font(k.ty.small)
                .color(k.c.text_muted),
        )
        .children(picker)
        .children((to == To::Private).then(|| super::view::kind_picker(kind, k)))
        .child(
            text(format!("It is {goes}."))
                .key("comment-goes")
                .font(k.ty.text_xsmall)
                .color(k.c.text_muted),
        )
        .children(tab.comment_said.clone().map(|said| {
            text(said)
                .key("comment-said")
                .role("status")
                .font(k.ty.text_xsmall)
                .color(k.c.warning.fg)
                .wrap()
        }))
        .child(
            TextInput::new(&tab.comment)
                .width(None)
                .placeholder(placeholder)
                .label(match kind {
                    Kind::Comment => "Comment on the selected lines",
                    _ => field,
                })
                .on_edit(|app: &mut App| &mut diff_tab_of(app).comment)
                .on_submit(|app: &mut App, _| app.add_diff_comment())
                .on_key(|app: &mut App, ev: &rune::KeyEvent, tx: &mut Tx| app.comment_key(ev, tx))
                .build(k)
                .key("diff-comment")
                .w_full(),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new(send)
                        .variant(ButtonVariant::Submit)
                        .disabled(!ready)
                        .on_press(App::add_diff_comment)
                        .build(k)
                        .key("add-comment")
                        .description(format!("It is {goes}.")),
                )
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .on_press(App::close_diff_comment)
                        .build(k)
                        .key("cancel-comment"),
                ),
        )
}
