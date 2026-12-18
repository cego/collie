//! Evidence report confinement and private aside storage, headless.

use collie_desktop_board::record::evidence::{aside, aside_root, confined, write_aside};
use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

static ENV: Mutex<()> = Mutex::new(());
static NEXT: AtomicUsize = AtomicUsize::new(0);

fn locked() -> MutexGuard<'static, ()> {
    ENV.lock().unwrap_or_else(|error| error.into_inner())
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "collie-evidence-test-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct EnvGuard {
    saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvGuard {
    fn set(vars: &[(&'static str, &Path)]) -> Self {
        let saved = vars
            .iter()
            .map(|(key, _)| (*key, std::env::var_os(key)))
            .collect();
        // SAFETY: every storage test holds ENV, and no other test in this binary reads these variables.
        unsafe {
            for (key, value) in vars {
                std::env::set_var(*key, *value);
            }
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        // SAFETY: every storage test holds ENV, and no other test in this binary reads these variables.
        unsafe {
            for (key, value) in self.saved.drain(..) {
                match value {
                    Some(value) => std::env::set_var(key, value),
                    None => std::env::remove_var(key),
                }
            }
        }
    }
}

fn mode(path: &Path) -> u32 {
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

fn private_runtime() -> (TempDir, EnvGuard) {
    let temp = TempDir::new("home");
    let runtime = temp.path().join("run");
    fs::create_dir(&runtime).unwrap();
    fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
    let guard = EnvGuard::set(&[("XDG_RUNTIME_DIR", runtime.as_path())]);
    (temp, guard)
}

fn meta_policy(html: &str) -> String {
    let policy = html
        .split_once("Content-Security-Policy\" content=\"")
        .expect("no policy")
        .1;
    policy.split('"').next().unwrap().to_string()
}

fn assert_strong_policy(html: &str) {
    let policy = meta_policy(html);
    assert!(policy.contains("base-uri 'none'"), "{policy}");
    assert!(policy.contains("form-action 'none'"), "{policy}");
}

fn assert_csp_before(html: &str, source: &str, marker: &str) {
    let meta = html.find("Content-Security-Policy").expect("no policy");
    let early = html.find(marker).expect("marker kept");
    assert!(meta < early, "{source}: {html}");
    assert_strong_policy(html);
}

#[test]
fn csp_policy_forbids_base_and_form_submission() {
    let html = confined("<html><head></head><body></body></html>");
    assert_strong_policy(&html);
}

#[test]
fn csp_skips_head_in_a_comment_and_inserts_in_the_real_head() {
    let html = confined("<!-- <head> --><html><head><script>x()</script></head></html>");
    assert!(html.contains("<!-- <head> --><html><head><meta"), "{html}");
    assert!(html.find("Content-Security-Policy") < html.find("<script>"));
    assert_strong_policy(&html);
}

#[test]
fn csp_does_not_treat_header_as_head() {
    let source = "<html><header>H</header><head><title>T</title></head></html>";
    let html = confined(source);
    let meta = html
        .find("<meta http-equiv=\"Content-Security-Policy\"")
        .unwrap();
    assert_eq!(&html[..meta], "<html>", "{html}");
    assert!(html.ends_with(&source["<html>".len()..]), "{html}");
    assert_strong_policy(&html);
}

#[test]
fn csp_does_not_split_a_quoted_attribute_containing_gt() {
    let opened = "<head data-x=\">\">";
    let html = confined(&format!("<html>{opened}<script>x()</script></head></html>"));
    assert!(html.contains(&format!("<html>{opened}<meta")), "{html}");
    assert!(html.find("Content-Security-Policy") < html.find("<script>"));
    assert_strong_policy(&html);
}

#[test]
fn csp_keeps_original_offsets_with_case_expanding_utf8_before_head() {
    let prefix = "<!-- İstanbul -->";
    assert_eq!(prefix.to_lowercase().len(), prefix.len() + 1);
    let html = confined(&format!("{prefix}<head></head>"));
    assert!(html.starts_with(&format!("{prefix}<head><meta ")), "{html}");
    assert!(html.ends_with("</head>"), "{html}");
    assert_strong_policy(&html);
}

#[test]
fn csp_keeps_original_offsets_with_case_shrinking_utf8_before_head() {
    let prefix = "<!-- ẞ -->";
    assert_eq!(prefix.to_lowercase().len() + 1, prefix.len());
    let html = confined(&format!("{prefix}<head></head>"));
    assert!(html.starts_with(&format!("{prefix}<head><meta ")), "{html}");
    assert!(html.ends_with("</head>"), "{html}");
    assert_strong_policy(&html);
}

#[test]
fn csp_precedes_early_script_base_and_link_before_head() {
    for tag in [
        "<script>x()</script>",
        "<base href=\"/\">",
        "<link rel=\"stylesheet\">",
    ] {
        let source = format!("<html>{tag}<head></head></html>");
        let html = confined(&source);
        let meta = html.find("Content-Security-Policy").expect("no policy");
        let early = html.find(tag).expect("tag kept");
        assert!(meta < early, "{tag}: {html}");
        assert!(html.ends_with(">"), "{html}");
        assert_strong_policy(&html);
    }
}

#[test]
fn csp_is_at_the_start_when_there_is_no_head() {
    let html = confined("<p>bare</p>");
    assert!(
        html.starts_with("<meta http-equiv=\"Content-Security-Policy\""),
        "{html}"
    );
    assert!(html.ends_with("<p>bare</p>"), "{html}");
    assert_strong_policy(&html);
}

#[test]
fn csp_does_not_treat_a_header_or_comment_as_head_in_a_headless_document() {
    let source = "<!-- <head> --><header>H</header><p>bare</p>";
    let html = confined(source);
    assert!(html.starts_with("<!-- <head> --><meta "), "{html}");
    assert!(html.ends_with("<header>H</header><p>bare</p>"), "{html}");
    assert_strong_policy(&html);
}

#[test]
fn csp_respects_tag_name_boundaries_before_head() {
    let payloads = [
        "<head_x><script>evil()</script><head></head>",
        "<style_x><script>evil()</script></style><head></head>",
        "<title_x><script>evil()</script></title><head></head>",
        "<textarea_x><script>evil()</script></textarea><head></head>",
        "<xmp_x><script>evil()</script></xmp><head></head>",
    ];
    for source in payloads {
        let html = confined(source);
        assert_csp_before(&html, source, "<script>");
        let first_tag = &source[..=source.find('>').unwrap()];
        let meta = html.find("Content-Security-Policy").unwrap();
        assert!(meta < html.find(first_tag).unwrap(), "{source}: {html}");
    }
}

#[test]
fn csp_does_not_treat_stray_quotes_as_quoted_attribute_values() {
    let payloads = [
        r#"<html '><script>evil()</script><x '><head></head>"#,
        r#"<?'><script>evil()</script><?'><head></head>"#,
        r#"</div "><script>evil()</script><div "><head></head>"#,
        r#"<html a=1"><script>evil()</script><x a=1"><head></head>"#,
        r#"<html "a"><script>evil()</script><x "a"><head></head>"#,
        r#"<!x "><script>evil()</script><!x "><head></head>"#,
        r#"<div="><script>evil()</script><div="><head></head>"#,
        r#"<html ='><script>evil()</script><x '><head></head>"#,
        r#"<html a="1"='><script>evil()</script><x '><head></head>"#,
        r#"<html /='><script>evil()</script><x '><head></head>"#,
    ];
    for source in payloads {
        let html = confined(source);
        assert_csp_before(&html, source, "<script>");
    }
    let source = r#"<head =">"><script>evil()</script></head>"#;
    let html = confined(source);
    assert_csp_before(&html, source, "<script>");
    let first_gt = source.find('>').unwrap();
    assert!(
        html.starts_with(&format!("{}<meta ", &source[..=first_gt])),
        "{html}"
    );
}

#[test]
fn csp_closes_comments_and_cdata_like_html5() {
    let payloads = [
        "<!--><script>evil()</script><!-- --><head></head>",
        "<!---><script>evil()</script><!-- --><head></head>",
        "<!-- --!><script>evil()</script><!-- --><head></head>",
        "<![CDATA[><script>evil()</script>]]><head></head>",
    ];
    for source in payloads {
        let html = confined(source);
        assert_csp_before(&html, source, "<script>");
    }
}

#[test]
fn csp_precedes_body_and_resource_tags_and_text_before_head() {
    let payloads = [
        ("hello<head><script>evil()</script></head>", "hello"),
        (
            "<title>T</title><head><script>evil()</script></head>",
            "<title>",
        ),
        (
            "<style>@import url(https://evil.example/x.css);</style><head></head>",
            "@import",
        ),
        ("<img src=x onerror=evil()><head></head>", "<img"),
        ("<svg onload=evil()><head></head>", "<svg"),
        (
            "<iframe src=\"https://evil.example\"></iframe><head></head>",
            "<iframe",
        ),
        (
            "<body onload=evil()><head><script>evil()</script></head></body>",
            "<body",
        ),
    ];
    for (source, marker) in payloads {
        let html = confined(source);
        assert_csp_before(&html, source, marker);
    }
}

#[test]
fn aside_creates_a_private_per_user_root_not_the_shared_tmp_directory() {
    let _lock = locked();
    let (temp, _env) = private_runtime();
    let root = fs::canonicalize(temp.path().join("run"))
        .unwrap()
        .join("collie-desktop-evidence");
    let expected = root.join("inst").join("run-1").join("report.html");
    let path = aside("inst", "run-1", "report.html").unwrap();
    assert_eq!(path, expected);
    assert_eq!(aside_root().unwrap(), root);
    assert_ne!(root, std::env::temp_dir().join("collie-desktop-evidence"));
    assert!(root.is_dir(), "aside created the root: {root:?}");
    assert_eq!(mode(&root), 0o700);
}

#[test]
fn aside_writes_private_files_without_following_preplaced_symlinks() {
    let _lock = locked();
    let (temp, _env) = private_runtime();
    let root = aside_root().unwrap();
    let path = write_aside("inst", "run-1", "report.html", b"<p>ok</p>").unwrap();
    assert_eq!(path, root.join("inst").join("run-1").join("report.html"));
    assert_eq!(mode(&path), 0o600);
    assert_eq!(fs::read(&path).unwrap(), b"<p>ok</p>");

    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    write_aside("inst", "run-1", "report.html", b"replaced").unwrap();
    assert_eq!(mode(&path), 0o600);
    assert_eq!(fs::read(&path).unwrap(), b"replaced");

    let target = temp.path().join("outside.txt");
    fs::write(&target, b"untouched").unwrap();
    let linked = aside("inst", "run-1", "link.html").unwrap();
    symlink(&target, &linked).unwrap();
    assert!(write_aside("inst", "run-1", "link.html", b"evil").is_err());
    assert_eq!(fs::read(&target).unwrap(), b"untouched");

    let outside_dir = temp.path().join("outside-dir");
    fs::create_dir(&outside_dir).unwrap();
    let linked_run = aside_root().unwrap().join("inst").join("linked-run");
    fs::create_dir_all(linked_run.parent().unwrap()).unwrap();
    symlink(&outside_dir, &linked_run).unwrap();
    assert!(write_aside("inst", "linked-run", "report.html", b"evil").is_err());
    assert!(!outside_dir.join("report.html").exists());
}

#[test]
fn aside_paths_cannot_escape_the_evidence_root() {
    let _lock = locked();
    let (_temp, _env) = private_runtime();
    let root = aside_root().unwrap();
    let cases = [
        ("..", "..", "../../escape.txt"),
        (".", ".", "."),
        ("", "", ""),
        ("a/b\\c", "x/../../y", "..\\..\\evil.html"),
        ("/", "\\", "a/b\\c.txt"),
        ("..\\..", "...", "/"),
    ];
    for (installation, run, name) in cases {
        let path = write_aside(installation, run, name, b"kept").unwrap();
        let relative = path.strip_prefix(&root).unwrap_or_else(|_| {
            panic!("{path:?} is outside the evidence root {root:?}");
        });
        let parts: Vec<&str> = relative
            .components()
            .map(|part| match part {
                Component::Normal(name) => name.to_str().unwrap(),
                other => panic!("unsafe part {other:?} in {path:?}"),
            })
            .collect();
        assert_eq!(
            parts.len(),
            3,
            "{parts:?} for ({installation:?}, {run:?}, {name:?})"
        );
        for part in parts {
            assert!(!part.is_empty() && part != "." && part != "..", "{path:?}");
            assert!(!part.contains('/') && !part.contains('\\'), "{path:?}");
        }
        let canonical = fs::canonicalize(&path).unwrap();
        assert!(
            canonical.starts_with(fs::canonicalize(&root).unwrap()),
            "{canonical:?} escaped {:?}",
            fs::canonicalize(&root).unwrap()
        );
        assert_eq!(fs::read(&path).unwrap(), b"kept");
    }
}

#[test]
fn aside_root_refuses_to_export_an_unverified_fallback() {
    let _lock = locked();
    let temp = TempDir::new("unverified");
    let not_a_dir = temp.path().join("not-a-dir");
    fs::write(&not_a_dir, b"x").unwrap();
    let uid = fs::metadata(temp.path()).unwrap().uid();
    let elsewhere = temp.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    let unverified = temp.path().join(format!("collie-desktop-evidence-{uid}"));
    symlink(&elsewhere, &unverified).unwrap();
    let _env = EnvGuard::set(&[
        ("XDG_RUNTIME_DIR", not_a_dir.as_path()),
        ("XDG_CACHE_HOME", not_a_dir.as_path()),
        ("HOME", not_a_dir.as_path()),
        ("TMPDIR", temp.path()),
    ]);
    assert!(aside_root().is_err());
    assert!(aside("inst", "run", "report.html").is_err());
}
