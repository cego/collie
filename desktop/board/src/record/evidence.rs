//! A Run's evidence files as the record shows them, and how far its plan is: copies of
//! `evidence.ts` and `planProgress` in `plan-view.ts`. Rune has no web view, so a report or a
//! video opens in the browser, written aside first (ADR-0066).

use collie_desktop_protocol::generated::{
    EvidenceItem, Expect, Ticket, Verification, VerificationResult,
};
use std::ffi::CString;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::{Path, PathBuf};

const MEDIA: [(&str, &str); 11] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("svg", "image/svg+xml"),
    ("avif", "image/avif"),
    ("mp4", "video/mp4"),
    ("webm", "video/webm"),
    ("mov", "video/quicktime"),
    ("ogv", "video/ogg"),
];

/// Whether a check's attempt did what it was expected to; a check is proved by its newest.
pub fn proved(attempt: &Verification) -> bool {
    matches!(
        (&attempt.result, &attempt.expect),
        (VerificationResult::Pass, Expect::Pass) | (VerificationResult::Fail, Expect::Fail)
    )
}

/// Each check's attempts, newest first, the checks in the order they first ran.
pub fn check_groups(all: &[Verification]) -> Vec<Vec<&Verification>> {
    let mut groups: Vec<Vec<&Verification>> = Vec::new();
    for attempt in all {
        match groups
            .iter_mut()
            .find(|group| group[0].name == attempt.name)
        {
            Some(group) => group.insert(0, attempt),
            None => groups.push(vec![attempt]),
        }
    }
    for group in &mut groups {
        group.sort_by(|a, b| b.at.cmp(&a.at));
    }
    groups
}

/// An image's or a video's media type, by its extension; none for anything else.
pub fn media_type(name: &str) -> Option<&'static str> {
    let ext = name.rsplit('.').next()?.to_ascii_lowercase();
    MEDIA
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, media)| *media)
}

fn kind(name: &str) -> Option<&'static str> {
    media_type(name).and_then(|m| m.split('/').next())
}

/// Whether an item ref (`evidence:shot.png`) names an image Rune draws: SVG and AVIF open aside.
pub fn is_image(item: &str) -> bool {
    matches!(
        media_type(item),
        Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
    )
}

pub fn is_report(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

/// One place in the gallery: a before/after pair, or a shot on its own.
#[derive(Debug, Clone, PartialEq)]
pub struct GalleryItem {
    pub key: String,
    pub before: Option<EvidenceItem>,
    pub after: Option<EvidenceItem>,
    pub alone: Option<EvidenceItem>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Sorted {
    pub gallery: Vec<GalleryItem>,
    pub videos: Vec<EvidenceItem>,
    pub reports: Vec<EvidenceItem>,
    pub files: Vec<EvidenceItem>,
}

/// `before` or `after` as a word of a name, `home.before.png`: the word and the name without it.
fn side_of(name: &str) -> Option<(&'static str, String)> {
    let lower = name.to_ascii_lowercase();
    let sep = |c: Option<char>| c.is_none_or(|c| matches!(c, '.' | '_' | '-'));
    for word in ["before", "after"] {
        let mut from = 0;
        while let Some(at) = lower[from..].find(word).map(|at| at + from) {
            let end = at + word.len();
            let ahead = sep(lower[..at].chars().last());
            if ahead && sep(lower[end..].chars().next()) {
                let start = if at > 0 { at - 1 } else { at };
                let rest = format!("{}{}", &name[..start], &name[end..]);
                let rest = rest
                    .strip_prefix(['.', '_', '-'])
                    .unwrap_or(&rest)
                    .to_string();
                return Some((word, rest));
            }
            from = end;
        }
    }
    None
}

pub fn sort_evidence(files: &[EvidenceItem]) -> Sorted {
    let mut by_name = files.to_vec();
    by_name.sort_by(|a, b| a.name.cmp(&b.name));
    let mut pairs: Vec<(String, Option<EvidenceItem>, Option<EvidenceItem>)> = Vec::new();
    let mut shots: Vec<GalleryItem> = Vec::new();
    let alone = |file: &EvidenceItem| GalleryItem {
        key: file.name.clone(),
        before: None,
        after: None,
        alone: Some(file.clone()),
    };
    for file in by_name.iter().filter(|f| kind(&f.name) == Some("image")) {
        let Some((word, key)) = side_of(&file.name) else {
            shots.push(alone(file));
            continue;
        };
        let at = match pairs.iter().position(|(k, _, _)| *k == key) {
            Some(at) => at,
            None => {
                pairs.push((key, None, None));
                pairs.len() - 1
            }
        };
        let slot = if word == "before" {
            &mut pairs[at].1
        } else {
            &mut pairs[at].2
        };
        if slot.is_some() {
            shots.push(alone(file));
        } else {
            *slot = Some(file.clone());
        }
    }
    for (key, before, after) in pairs {
        match (before, after) {
            (Some(before), Some(after)) => shots.push(GalleryItem {
                key,
                before: Some(before),
                after: Some(after),
                alone: None,
            }),
            (one, other) => shots.extend(one.or(other).as_ref().map(alone)),
        }
    }
    shots.sort_by(|a, b| a.key.cmp(&b.key));
    let rest: Vec<EvidenceItem> = by_name
        .into_iter()
        .filter(|f| kind(&f.name) != Some("image"))
        .collect();
    Sorted {
        gallery: shots,
        videos: rest
            .iter()
            .filter(|f| kind(&f.name) == Some("video"))
            .cloned()
            .collect(),
        reports: rest
            .iter()
            .filter(|f| is_report(&f.name))
            .cloned()
            .collect(),
        files: rest
            .iter()
            .filter(|f| kind(&f.name) != Some("video") && !is_report(&f.name))
            .cloned()
            .collect(),
    }
}

/// Nothing the report may fetch, first in its head so it holds before its own scripts run.
const POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";

fn is_html_space(byte: u8) -> bool {
    matches!(byte, b'\t' | b'\n' | 0x0c | b'\r' | b' ')
}

fn is_tag_delimiter(byte: u8) -> bool {
    is_html_space(byte) || matches!(byte, b'>' | b'/')
}

fn tag_name(bytes: &[u8], start: usize) -> &[u8] {
    let mut end = start;
    while end < bytes.len() && !is_tag_delimiter(bytes[end]) {
        end += 1;
    }
    &bytes[start..end]
}

fn scan_tag(bytes: &[u8], start: usize) -> Option<usize> {
    #[derive(Clone, Copy)]
    enum State {
        TagName,
        BeforeAttrName,
        AttrName,
        AfterAttrName,
        BeforeAttrValue,
        DoubleQuoted,
        SingleQuoted,
        Unquoted,
        AfterQuoted,
        SelfClosing,
    }
    let mut state = State::TagName;
    let mut at = start + 1;
    while at < bytes.len() {
        let byte = bytes[at];
        match state {
            State::TagName => {
                if byte == b'>' {
                    return Some(at + 1);
                }
                if byte == b'/' {
                    state = State::SelfClosing;
                    at += 1;
                } else if is_html_space(byte) {
                    state = State::BeforeAttrName;
                    at += 1;
                } else {
                    at += 1;
                }
            }
            State::BeforeAttrName => {
                if is_html_space(byte) {
                    at += 1;
                } else if byte == b'/' {
                    state = State::SelfClosing;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else {
                    if byte == b'=' {
                        at += 1;
                    }
                    state = State::AttrName;
                }
            }
            State::AttrName => {
                if is_html_space(byte) {
                    state = State::AfterAttrName;
                    at += 1;
                } else if byte == b'/' {
                    state = State::SelfClosing;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else if byte == b'=' {
                    state = State::BeforeAttrValue;
                    at += 1;
                } else {
                    at += 1;
                }
            }
            State::AfterAttrName => {
                if is_html_space(byte) {
                    at += 1;
                } else if byte == b'/' {
                    state = State::SelfClosing;
                    at += 1;
                } else if byte == b'=' {
                    state = State::BeforeAttrValue;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else {
                    state = State::AttrName;
                }
            }
            State::BeforeAttrValue => {
                if is_html_space(byte) {
                    at += 1;
                } else if byte == b'"' {
                    state = State::DoubleQuoted;
                    at += 1;
                } else if byte == b'\'' {
                    state = State::SingleQuoted;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else {
                    state = State::Unquoted;
                }
            }
            State::DoubleQuoted => {
                if byte == b'"' {
                    state = State::AfterQuoted;
                }
                at += 1;
            }
            State::SingleQuoted => {
                if byte == b'\'' {
                    state = State::AfterQuoted;
                }
                at += 1;
            }
            State::Unquoted => {
                if is_html_space(byte) {
                    state = State::BeforeAttrName;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else {
                    at += 1;
                }
            }
            State::AfterQuoted => {
                if is_html_space(byte) {
                    state = State::BeforeAttrName;
                    at += 1;
                } else if byte == b'/' {
                    state = State::SelfClosing;
                    at += 1;
                } else if byte == b'>' {
                    return Some(at + 1);
                } else {
                    state = State::BeforeAttrName;
                }
            }
            State::SelfClosing => {
                if byte == b'>' {
                    return Some(at + 1);
                }
                state = State::BeforeAttrName;
            }
        }
    }
    None
}

fn skip_comment(bytes: &[u8], start: usize) -> usize {
    #[derive(Clone, Copy)]
    enum State {
        Start,
        StartDash,
        Body,
        EndDash,
        End,
        EndBang,
    }
    let mut state = State::Start;
    let mut at = start;
    while at < bytes.len() {
        let byte = bytes[at];
        match state {
            State::Start => match byte {
                b'>' => return at + 1,
                b'-' => state = State::StartDash,
                _ => state = State::Body,
            },
            State::StartDash => match byte {
                b'>' => return at + 1,
                b'-' => state = State::End,
                _ => state = State::Body,
            },
            State::Body => {
                if byte == b'-' {
                    state = State::EndDash;
                }
            }
            State::EndDash => {
                if byte == b'-' {
                    state = State::End;
                } else {
                    state = State::Body;
                }
            }
            State::End => match byte {
                b'>' => return at + 1,
                b'!' => state = State::EndBang,
                b'-' => state = State::End,
                _ => state = State::Body,
            },
            State::EndBang => match byte {
                b'>' => return at + 1,
                b'-' => state = State::EndDash,
                _ => state = State::Body,
            },
        }
        at += 1;
    }
    bytes.len()
}

fn skip_bogus(bytes: &[u8], start: usize) -> usize {
    bytes[start..]
        .iter()
        .position(|&byte| byte == b'>')
        .map_or(bytes.len(), |offset| start + offset + 1)
}

fn csp_at(html: &str) -> usize {
    let bytes = html.as_bytes();
    let mut at = if bytes.starts_with(b"\xEF\xBB\xBF") {
        3
    } else {
        0
    };
    while at < bytes.len() {
        let byte = bytes[at];
        if is_html_space(byte) {
            at += 1;
            continue;
        }
        if byte != b'<' {
            return at;
        }
        if bytes[at..].starts_with(b"<!--") {
            at = skip_comment(bytes, at + 4);
            continue;
        }
        let Some(&next) = bytes.get(at + 1) else {
            break;
        };
        if next == b'!' || next == b'?' {
            at = skip_bogus(bytes, at + 2);
            continue;
        }
        if next == b'/' {
            return at;
        }
        if !next.is_ascii_alphabetic() {
            return at;
        }
        let name = tag_name(bytes, at + 1);
        let ahead = at + 1 + name.len();
        let bounded = ahead < bytes.len() && is_tag_delimiter(bytes[ahead]);
        if bounded && name.eq_ignore_ascii_case(b"head") {
            return scan_tag(bytes, at).unwrap_or(0);
        }
        if bounded && name.eq_ignore_ascii_case(b"html") {
            let Some(end) = scan_tag(bytes, at) else {
                break;
            };
            at = end;
            continue;
        }
        return at;
    }
    0
}

/// A report with the policy that confines it first in its head.
pub fn confined(html: &str) -> String {
    let meta = format!("<meta http-equiv=\"Content-Security-Policy\" content=\"{POLICY}\">");
    let at = csp_at(html);
    format!("{}{meta}{}", &html[..at], &html[at..])
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions.
    unsafe { libc::geteuid() }
}

fn c_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))
}

fn open_dir(path: &Path) -> io::Result<File> {
    let path = c_path(path)?;
    // SAFETY: the C string is valid and the descriptor is owned by the returned File.
    let fd = unsafe {
        libc::open(
            path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: open returned a fresh descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn chmod(file: &File, mode: u32) -> io::Result<()> {
    // SAFETY: the descriptor belongs to file.
    if unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn trusted_base(path: &Path, private_only: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != euid() {
        return false;
    }
    let mode = meta.mode() & 0o777;
    if private_only {
        mode & 0o077 == 0
    } else {
        mode & 0o022 == 0
    }
}

fn root_candidates() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        && trusted_base(&dir, true)
    {
        roots.push(dir.join("collie-desktop-evidence"));
    }
    if let Some(dir) = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        && trusted_base(&dir, false)
    {
        roots.push(dir.join("collie-desktop-evidence"));
    }
    if let Some(home) = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        && trusted_base(&home, false)
    {
        roots.push(home.join(".cache").join("collie-desktop-evidence"));
    }
    roots.push(std::env::temp_dir().join(format!("collie-desktop-evidence-{}", euid())));
    roots
}

fn ensure_private_root(candidate: &Path) -> io::Result<PathBuf> {
    match fs::symlink_metadata(candidate) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != euid() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "evidence root is not a private directory owned by this user",
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(candidate)?;
        }
        Err(error) => return Err(error),
    }
    let root = open_dir(candidate)?;
    let meta = root.metadata()?;
    if !meta.is_dir() || meta.uid() != euid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "evidence root is not a private directory owned by this user",
        ));
    }
    chmod(&root, 0o700)?;
    fs::canonicalize(candidate)
}

fn resolve_root() -> io::Result<PathBuf> {
    let mut last = None;
    for candidate in root_candidates() {
        match ensure_private_root(&candidate) {
            Ok(root) => return Ok(root),
            Err(error) => last = Some(error),
        }
    }
    Err(last.unwrap_or_else(|| io::Error::other("no private evidence directory")))
}

/// The canonical private directory a Run's evidence files are written aside under.
pub fn aside_root() -> io::Result<PathBuf> {
    resolve_root()
}

fn safe_component(raw: &str, fallback: &str) -> String {
    let mapped: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if mapped.is_empty() || mapped == "." || mapped == ".." {
        fallback.to_string()
    } else {
        mapped
    }
}

fn safe_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    safe_component(last, "evidence")
}

fn open_child_dir(parent: &File, name: &str) -> io::Result<File> {
    let name = CString::new(name)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid evidence path"))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: the C string and parent descriptor are valid.
    let mut fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
    if fd < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::NotFound {
            return Err(error);
        }
        // SAFETY: the C string and parent descriptor are valid.
        if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error);
            }
        }
        // SAFETY: the C string and parent descriptor are valid.
        fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // SAFETY: openat returned a fresh descriptor.
    let dir = unsafe { File::from_raw_fd(fd) };
    if dir.metadata()?.uid() != euid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "evidence directory belongs to another user",
        ));
    }
    chmod(&dir, 0o700)?;
    Ok(dir)
}

/// Where an evidence file of a Run is written to open aside, under this user's private root.
pub fn aside(installation: &str, run: &str, name: &str) -> io::Result<PathBuf> {
    Ok(aside_root()?
        .join(safe_component(installation, "_"))
        .join(safe_component(run, "_"))
        .join(safe_name(name)))
}

/// Writes an evidence file privately under the root, without following symlinks.
pub fn write_aside(installation: &str, run: &str, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    let root = resolve_root()?;
    let installation_name = safe_component(installation, "_");
    let run_name = safe_component(run, "_");
    let file_name = safe_name(name);
    let root_dir = open_dir(&root)?;
    let installation_dir = open_child_dir(&root_dir, &installation_name)?;
    let run_dir = open_child_dir(&installation_dir, &run_name)?;
    let c_file = CString::new(file_name.as_str())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid evidence file name"))?;
    // SAFETY: the C string and run directory descriptor are valid.
    let fd = unsafe {
        libc::openat(
            run_dir.as_raw_fd(),
            c_file.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openat returned a fresh descriptor.
    let mut file = unsafe { File::from_raw_fd(fd) };
    chmod(&file, 0o600)?;
    file.write_all(bytes)?;
    let path = root
        .join(&installation_name)
        .join(&run_name)
        .join(&file_name);
    let canonical_root = fs::canonicalize(&root)?;
    let canonical = fs::canonicalize(&path)?;
    if !canonical.starts_with(&canonical_root) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "evidence path escapes its root",
        ));
    }
    Ok(path)
}

/// `3 of 5 tickets done`; none for a plan without tickets.
pub fn plan_progress(tickets: &[Ticket]) -> Option<String> {
    (!tickets.is_empty()).then(|| {
        let done = tickets.iter().filter(|t| t.done).count();
        format!("{done} of {} tickets done", tickets.len())
    })
}

/// `said` without its terminal escapes (colours, cursor moves, titles), as plain text shows it;
/// `AnsiText.vue` draws the colours, which Rune's text here leaves out.
pub fn without_escapes(said: &str) -> String {
    let mut plain = String::with_capacity(said.len());
    let mut chars = said.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            if c != '\r' {
                plain.push(c);
            }
            continue;
        }
        match chars.next() {
            // CSI: parameters, then one final byte from @ to ~.
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            // OSC: up to BEL or ST.
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    plain
}
