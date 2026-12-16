//! Builds libghostty-vt from vendor/ghostty with Zig and generates bindings from its headers.
//! Adapted from herdr-app's `crates/ghostty-sys` (Apache-2.0; see THIRD-PARTY-NOTICES).

use std::path::{Path, PathBuf};
use std::process::Command;

// Zig builds for the machine it runs on unless told otherwise: its CPU's
// newest instructions, which crash older CPUs, and never another target's.
fn zig_target(target: &str) -> &'static str {
    match target {
        "x86_64-unknown-linux-gnu" => "x86_64-linux-gnu",
        "aarch64-unknown-linux-gnu" => "aarch64-linux-gnu",
        "x86_64-apple-darwin" => "x86_64-macos",
        "aarch64-apple-darwin" => "aarch64-macos",
        "x86_64-pc-windows-msvc" => "x86_64-windows-msvc",
        "aarch64-pc-windows-msvc" => "aarch64-windows-msvc",
        other => panic!("ghostty-sys: no Zig target for {other}"),
    }
}

// Zig 0.17.1's build maker sometimes crashes (a general protection fault on an
// undefined string) when it fetches packages itself, so they are fetched here
// and `--system` keeps it from fetching, as PACKAGING-LIBGHOSTTY.md builds offline.
fn fetch_packages(src: &Path, dir: &Path) -> PathBuf {
    let read = |name: &str| std::fs::read_to_string(src.join("deps").join(name)).unwrap();
    // deps/packages.json is generated and formatted: each package is a key
    // indented by two spaces, followed by its "url" indented by four.
    let index = read("packages.json");
    let mut key = "";
    let mut hashes = std::collections::HashMap::new();
    for line in index.lines() {
        if let Some(k) = line
            .strip_prefix("  \"")
            .and_then(|l| l.strip_suffix("\": {"))
        {
            key = k;
        } else if let Some(url) = line
            .strip_prefix("    \"url\": \"")
            .map(|l| l.trim_end_matches(','))
            .and_then(|l| l.strip_suffix('"'))
        {
            hashes.insert(url, key);
        }
    }
    std::fs::create_dir_all(dir).unwrap();
    for url in read("libghostty-vt.txt")
        .lines()
        .filter(|l| !l.trim().is_empty())
    {
        let hash = hashes
            .get(url.trim())
            .unwrap_or_else(|| panic!("deps/packages.json has no hash for {url}"));
        let package = dir.join(hash);
        if package.exists() {
            continue;
        }
        // Renamed into place, so an interrupted download never looks complete.
        let partial = dir.join(format!(".{hash}.{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&partial);
        std::fs::create_dir_all(partial.join("x")).unwrap();
        let archive = partial.join("archive");
        run(Command::new("curl")
            .args(["-fsSL", "-o"])
            .arg(&archive)
            .arg(url.trim()));
        run(Command::new("tar")
            .arg("-xf")
            .arg(&archive)
            .args(["--strip-components=1", "-C"])
            .arg(partial.join("x")));
        if std::fs::rename(partial.join("x"), &package).is_err() && !package.exists() {
            panic!("cannot move {hash} into {}", dir.display());
        }
        std::fs::remove_dir_all(&partial).unwrap();
    }
    dir.to_path_buf()
}

fn run(command: &mut Command) {
    let status = command
        .status()
        .unwrap_or_else(|e| panic!("cannot run {command:?}: {e}"));
    assert!(status.success(), "{command:?} failed: {status}");
}

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let lib_name = if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        "ghostty-vt.lib"
    } else {
        "libghostty-vt.a"
    };
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_PREBUILT_DIR");
    let prebuilt_dir = std::env::var_os("GHOSTTY_VT_PREBUILT_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    if let Some(ref prebuilt) = prebuilt_dir {
        let prebuilt_lib = prebuilt.join(lib_name);
        let prebuilt_bindings = prebuilt.join("bindings.rs");
        if prebuilt_lib.exists() && prebuilt_bindings.exists() {
            let lib = out.join("lib");
            std::fs::create_dir_all(&lib).unwrap();
            std::fs::copy(&prebuilt_lib, lib.join(lib_name)).unwrap();
            std::fs::copy(&prebuilt_bindings, out.join("bindings.rs")).unwrap();
            println!("cargo:rerun-if-changed={}", prebuilt_lib.display());
            println!("cargo:rerun-if-changed={}", prebuilt_bindings.display());
            println!("cargo:rustc-link-search=native={}", lib.display());
            println!("cargo:rustc-link-lib=static=ghostty-vt");
            return;
        }
    }

    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let src = manifest
        .join("../vendor/ghostty")
        .canonicalize()
        .expect("vendor/ghostty missing: run `git submodule update --init --depth 1`");
    // Windows' canonical form is `\\?\C:\...`, which clang can't resolve includes against.
    let src = PathBuf::from(src.to_string_lossy().trim_start_matches(r"\\?\").to_owned());
    for path in ["src", "build.zig", "build.zig.zon", "include", "deps"] {
        println!("cargo:rerun-if-changed={}", src.join(path).display());
    }
    println!("cargo:rerun-if-env-changed=ZIG");
    println!("cargo:rerun-if-env-changed=ZIG_LOCAL_CACHE_DIR");

    let cache = std::env::var_os("ZIG_LOCAL_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| out.join("zig-cache"));
    let packages = fetch_packages(&src, &cache.join("ghostty-pkg"));

    let zig = std::env::var("ZIG").unwrap_or_else(|_| "zig".into());
    let status = Command::new(&zig)
        .current_dir(&src)
        // Only the static library is linked. Ghostty builds the xcframework whenever it finds
        // xcodebuild, and with only the Command Line Tools /usr/bin/xcodebuild exists but fails.
        .args([
            "build",
            "-Demit-lib-vt",
            "-Demit-xcframework=false",
            "-Doptimize=ReleaseFast",
        ])
        .arg(format!(
            "-Dtarget={}",
            zig_target(&std::env::var("TARGET").unwrap())
        ))
        .arg("--prefix")
        .arg(out.join("zig-out"))
        .arg("--cache-dir")
        .arg(&cache)
        // Zig 0.17.1 aborts unpacking package tarballs another build left in ~/.cache/zig/p.
        // `zig build` has no --global-cache-dir, so the variable it reads is set instead.
        .env("ZIG_GLOBAL_CACHE_DIR", cache.join("global"))
        .arg("--system")
        .arg(&packages)
        .status()
        .unwrap_or_else(|e| panic!("cannot run {zig:?} (Zig 0.17 required): {e}"));
    assert!(
        status.success(),
        "zig build of libghostty-vt failed: {status}"
    );

    // Only the static archive in the search path, so the linker can't pick the shared one.
    let lib = out.join("lib");
    std::fs::create_dir_all(&lib).unwrap();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        std::fs::copy(
            out.join("zig-out/lib/ghostty-vt-static.lib"),
            lib.join("ghostty-vt.lib"),
        )
        .unwrap();
    } else {
        std::fs::copy(
            out.join("zig-out/lib/libghostty-vt.a"),
            lib.join("libghostty-vt.a"),
        )
        .unwrap();
    }
    println!("cargo:rustc-link-search=native={}", lib.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");

    // libclang without a full clang install lacks its builtin headers; Zig ships the same ones.
    let zig_env = Command::new(&zig).arg("env").output().expect("zig env");
    let zig_env = String::from_utf8_lossy(&zig_env.stdout);
    let zig_lib = zig_env
        .lines()
        .find_map(|l| l.trim().strip_prefix(".lib_dir = \""))
        .and_then(|l| l.strip_suffix("\","))
        .expect("zig env has no lib_dir");

    let include = src.join("include");
    let mut builder = bindgen::Builder::default()
        .header(include.join("ghostty/vt.h").to_string_lossy())
        .clang_arg(format!("-I{}", include.display()));
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Apple's libclang has its builtin headers but needs the SDK for the C
        // library (Zig's builtin headers clash with it there).
        if let Ok(sdk) = Command::new("xcrun").args(["--show-sdk-path"]).output() {
            builder = builder.clang_arg(format!(
                "-isysroot{}",
                String::from_utf8_lossy(&sdk.stdout).trim()
            ));
        }
    } else if Command::new("clang").arg("--version").output().is_err() {
        // With a clang installed, bindgen asks it for its own builtin headers,
        // which match its libclang; Zig's newer ones break older ones (Ubuntu
        // 22.04's clang 14 can't parse them).
        builder = builder.clang_arg(format!("-isystem{zig_lib}/include"));
    }
    builder
        .allowlist_function("ghostty_.*")
        .allowlist_type("Ghostty.*")
        .allowlist_var("GHOSTTY_.*")
        .prepend_enum_name(false)
        // Evaluates the style flag macros, whose casts bindgen cannot parse alone.
        .clang_macro_fallback()
        .derive_default(true)
        .layout_tests(false)
        .generate()
        .expect("bindgen failed on ghostty/vt.h")
        .write_to_file(out.join("bindings.rs"))
        .unwrap();

    if let Some(ref prebuilt) = prebuilt_dir
        && std::env::var("GHOSTTY_VT_WRITE_PREBUILT").as_deref() == Ok("1")
    {
        std::fs::create_dir_all(prebuilt).unwrap();
        std::fs::copy(lib.join(lib_name), prebuilt.join(lib_name)).unwrap();
        std::fs::copy(out.join("bindings.rs"), prebuilt.join("bindings.rs")).unwrap();
    }
}
