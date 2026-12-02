//! `rewire-sandbox exec`: run a command under the OS sandbox built from a
//! profile (macOS Seatbelt via `sandbox-exec`, Linux bubblewrap).
//!
//! Order of checks, each failing closed before the command can run:
//! 1. profile loads (120), 2. `--cwd` is inside root (3, deny JSON),
//! 3. the command resolves via PATH (127, `command not found: <cmd>`),
//! 4. missing deny-glob literal dirs inside root are created (120),
//! 5. the sandbox is built and preflighted with a no-op (120),
//! 6. the command runs in its own process group with a scrubbed
//!    environment; its exit code, stdout and stderr pass through (stdio is
//!    inherited, nothing is buffered). A signal death maps to 128+signal.
//!    `--timeout-ms` → SIGKILL the group and every tracked descendant, 124.
//!    SIGTERM/SIGINT/SIGHUP → the handler SIGKILLs the group at once and
//!    flags the signal; the wait loop then runs the same full sweep and
//!    exits 120 `sandbox: terminated by signal <n>` (plus any escaped
//!    descendant). A second signal `_exit(120)`s from the handler (last resort).
//!
//! Descendants (macOS): a child can leave the process group (`setsid`,
//! `detached: true`) and outlive us. While the command runs we poll its
//! process tree every [`POLL_INTERVAL`] and remember every descendant (pid +
//! start time); after it exits we also sweep for any process inside this
//! run's Seatbelt sandbox (per-run tag rule, see `exec_track`). Any
//! descendant still alive after [`SETTLE_GRACE`] is SIGKILLed (with its own group), sweeps repeat
//! until several in a row are empty (bounded, see `exec_track`), and exec
//! fails with 120 `sandbox: escaped descendant <pid>`. Before the command
//! runs, the detector is self-tested against a probe in the same sandbox
//! (a failing `sandbox_check` means 120, never "no descendants"). The tag
//! lives outside the write space. KNOWN LIMITATION: a
//! process that detaches faster than one poll interval is only found by the
//! post-exit sweep, so it runs (sandboxed) until the command exits. Linux:
//! the command runs in its own pid namespace, which the kernel tears down
//! when bwrap exits; a trusted reaper inside it (`reap.rs`) reports any
//! process the command left behind the same way (120 `sandbox: escaped
//! descendant <pid>`) and kills them all at once.

use crate::profile::{self, Anchor, Profile};
use anyhow::{bail, Context, Result};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const EXIT_TIMEOUT: u8 = 124;

/// How long a process the command leaves behind may take to exit on its
/// own before it counts as an escaped descendant (a test runner's workers
/// still shutting down when it returns). It stays sandboxed meanwhile.
pub const SETTLE_GRACE: Duration = Duration::from_millis(300);
pub const EXIT_NOT_FOUND: u8 = 127;

/// Descendant-tracking poll interval.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Fixed, trusted bwrap locations; PATH is never consulted for it.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const BWRAP_CANDIDATES: [&str; 2] = ["/usr/bin/bwrap", "/usr/local/bin/bwrap"];

/// Setting this makes exec behave as if bwrap were missing. It can only
/// make exec refuse to run (fail closed), so honoring it is safe.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const DISABLE_BWRAP_VAR: &str = "REWIRE_SANDBOX_DISABLE_BWRAP";

/// Environment passed through to the sandboxed command; everything else is
/// dropped. `LC_*` is matched as a prefix. `TMPDIR`, `XDG_CACHE_HOME` and
/// `npm_config_cache` pass only when inside an `extraWrite` dir (see
/// [`SCRATCH_ENV`]); the no-daemon switches are always set ([`NO_DAEMON_ENV`]). Secrets are additionally rejected by [`is_secret_var`] even if a
/// future edit widens this list.
const ENV_ALLOW: [&str; 12] = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "TERM",
    "TZ",
    "NODE_ENV",
    "CI",
    "NO_COLOR",
    "FORCE_COLOR",
];

pub enum ExecOutcome {
    /// The sandboxed command ran; exit with this code.
    Exited(u8),
    /// The command ran past the timeout; everything was killed (124).
    TimedOut,
    /// `--cwd` (canonical) is outside root.
    Denied { canonical: PathBuf, rule: String },
    /// The command could not be resolved; the string is the name as given.
    NotFound(String),
    /// A descendant outlived the command (it has been killed).
    Escaped(i32),
    /// We got SIGTERM/SIGINT/SIGHUP: everything was killed and swept (120).
    Terminated { signal: i32, escaped: Option<i32> },
}

pub struct ExecArgs {
    pub profile: PathBuf,
    pub timeout_ms: Option<u64>,
    pub cwd: Option<PathBuf>,
    pub cmd: Vec<OsString>,
}

pub fn run(args: ExecArgs) -> Result<ExecOutcome> {
    let profile = Profile::load(&args.profile)?;
    let cwd = match resolve_cwd(&profile, args.cwd.as_deref())? {
        Ok(c) => c,
        Err(denied) => return Ok(denied),
    };
    let (name, rest) = args.cmd.split_first().context("exec: no command given")?;
    let path_var = std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    let Some(program) = resolve_command(name, &cwd, &path_var) else {
        return Ok(ExecOutcome::NotFound(name.to_string_lossy().into_owned()));
    };
    let created = create_deny_dirs(&profile)?;
    let outcome = (|| {
        let tag = RunTag::create(&run_token(), &profile)?;
        let env = scrubbed_env(std::env::vars_os(), &profile);
        // `_keep` (Linux: the fds bwrap reads) lives until the command has ended.
        let (mut command, _keep) = sandboxed(&profile, &cwd, &program, rest, &env, &tag)?;
        command.current_dir(&cwd).env_clear().envs(env);
        spawn_and_wait(command, args.timeout_ms.map(Duration::from_millis), &tag)
    })();
    remove_created_dirs(&created);
    outcome
}

/// Remove the deny dirs this exec created, deepest first, each only while
/// it is still empty (`rmdir`), so a run leaves no phantom `tests/` or
/// `.github/` behind. The command has ended (and on Linux its mount
/// namespace with it) by now; an exec only ever protects with them while it runs.
fn remove_created_dirs(created: &[PathBuf]) {
    for d in created.iter().rev() {
        let _ = fs::remove_dir(d);
    }
}

/// Canonical working directory: default root; relative is relative to root.
/// `Ok(Err(..))` is a policy denial.
fn resolve_cwd(profile: &Profile, cwd: Option<&Path>) -> Result<Result<PathBuf, ExecOutcome>> {
    let root = profile.root();
    let Some(cwd) = cwd else {
        return Ok(Ok(root.to_path_buf()));
    };
    let resolved = profile
        .resolve(cwd)
        .with_context(|| format!("canonicalizing --cwd {}", cwd.display()))?;
    let canonical = resolved.canonical;
    if !canonical.starts_with(root) {
        return Ok(Err(ExecOutcome::Denied {
            canonical,
            rule: profile::RULE_OUTSIDE_ROOT.to_owned(),
        }));
    }
    if !canonical.is_dir() {
        bail!("--cwd is not a directory: {}", canonical.display());
    }
    Ok(Ok(canonical))
}

/// Resolve a command like `execvp` would, so "not found" is reported by us
/// (127) rather than guessed from the sandbox launcher's exit code. Names
/// containing `/` are taken relative to the child's cwd. Only absolute PATH
/// entries are searched: empty and relative entries (implicit `.`, which
/// would let files in the writable tree shadow real tools) are skipped.
pub fn resolve_command(name: &OsStr, cwd: &Path, path_var: &OsStr) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    if name.as_encoded_bytes().contains(&b'/') {
        let p = cwd.join(name);
        return is_executable(&p).then_some(p);
    }
    std::env::split_paths(path_var)
        .filter(|d| d.is_absolute())
        .map(|d| d.join(name))
        .find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// First trusted bwrap candidate that exists and is not inside a tree the
/// sandboxed command (or an agent) can write.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn find_bwrap(p: &Profile, candidates: &[&str]) -> Option<PathBuf> {
    if std::env::var_os(DISABLE_BWRAP_VAR).is_some() {
        return None;
    }
    candidates
        .iter()
        .map(PathBuf::from)
        .filter(|c| is_executable(c))
        .find(|c| match fs::canonicalize(c) {
            Ok(real) => !p.in_write_space(&real) && !p.in_write_space(c),
            Err(_) => false,
        })
}

/// Keep only allowlisted, non-secret variables.
pub fn scrubbed_env(
    vars: impl Iterator<Item = (OsString, OsString)>,
    p: &Profile,
) -> Vec<(OsString, OsString)> {
    vars.filter(|(k, v)| {
        let Some(k) = k.to_str() else {
            return false;
        };
        if is_secret_var(k) {
            return false;
        }
        if k == "PATH" {
            return true; // filtered to absolute entries below (row 13)
        }
        if SCRATCH_ENV.contains(&k) {
            return crate::canonical::canonicalize_maybe_missing(Path::new(v))
                .is_ok_and(|t| p.extra_write().iter().any(|d| t.starts_with(d)));
        }
        if NO_DAEMON_ENV.iter().any(|(n, _)| *n == k) {
            return false; // set to fixed values below
        }
        ENV_ALLOW.contains(&k) || k.starts_with("LC_")
    })
    .map(|(k, v)| {
        if k == "PATH" {
            (k, absolute_path_entries(&v))
        } else {
            (k, v)
        }
    })
    .chain(
        NO_DAEMON_ENV
            .iter()
            .map(|(k, v)| (OsString::from(k), OsString::from(v))),
    )
    .collect()
}

/// Temp and cache locations: passed only when they point inside an
/// `extraWrite` dir (anywhere else they would name an unwritable dir).
const SCRATCH_ENV: [&str; 3] = ["TMPDIR", "XDG_CACHE_HOME", "npm_config_cache"];

/// Always set: build tools that would otherwise start a background daemon
/// (which outlives the command and is killed and reported as an escaped
/// descendant) run in-process instead.
const NO_DAEMON_ENV: [(&str, &str); 3] = [
    ("NX_DAEMON", "false"),
    ("TURBO_DAEMON", "false"),
    ("GRADLE_OPTS", "-Dorg.gradle.daemon=false"),
];

/// PATH without empty or relative entries: those resolve against the child's
/// cwd (inside the worktree), where a planted binary could shadow a tool.
fn absolute_path_entries(v: &OsString) -> OsString {
    let kept: Vec<PathBuf> = std::env::split_paths(v)
        .filter(|p| p.is_absolute())
        .collect();
    std::env::join_paths(kept).unwrap_or_default()
}

/// Never passed, whatever the allowlist says.
fn is_secret_var(k: &str) -> bool {
    let u = k.to_ascii_uppercase();
    matches!(u.as_str(), "SSH_AUTH_SOCK" | "DBUS_SESSION_BUS_ADDRESS")
        || ["TOKEN", "KEY", "SECRET", "PASSWORD", "CREDENTIAL"]
            .iter()
            .any(|w| u.contains(w))
        || ["AWS_", "GH_", "GITHUB_"]
            .iter()
            .any(|pre| u.starts_with(pre))
}

/// Unique per run: pid + nanos + a stack address.
fn run_token() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let local = 0u8;
    format!(
        "{}-{nanos}-{:x}",
        std::process::id(),
        &local as *const u8 as usize
    )
}

/// Split a glob into its literal (glob-free) leading segments and the rest.
pub fn literal_prefix(glob: &str) -> (String, &str) {
    let mut prefix = Vec::new();
    let mut rest = "";
    let mut remaining = glob;
    loop {
        let (seg, tail) = match remaining.split_once('/') {
            Some((s, t)) => (s, Some(t)),
            None => (remaining, None),
        };
        if seg.contains(['*', '?', '[', ']', '{', '}', '\\']) {
            rest = remaining;
            break;
        }
        prefix.push(seg);
        match tail {
            Some(t) => remaining = t,
            None => break,
        }
    }
    (prefix.join("/"), rest)
}

/// Absolute form of a glob source's literal prefix, or `None` when the
/// prefix is empty and the source floats (a relative-anchored `**/x` that
/// is also applied absolutely).
pub fn absolute_prefix(root: &Path, anchor: Anchor, glob: &str) -> Option<(PathBuf, String)> {
    let (prefix, rest) = literal_prefix(glob);
    let base = match anchor {
        Anchor::Rel if prefix.is_empty() => root.to_path_buf(),
        Anchor::Rel => root.join(&prefix),
        Anchor::Abs if glob.starts_with('/') => {
            PathBuf::from(if prefix.is_empty() { "/" } else { &prefix })
        }
        Anchor::Abs => return None,
    };
    Some((base, rest.to_owned()))
}

/// For every writeDeny/readDeny glob with a literal directory prefix inside
/// root (`tests/**`, `src/sub/tests/**`, `config/*/key`), create that
/// directory if missing. Files created there later then sit under an
/// existing, denied directory, and (macOS) the anti-rename denials on the
/// prefix nodes don't block creating it. Never creates anything outside root.
/// Returns every directory it created, parents before children, for
/// [`remove_created_dirs`] once the command has ended.
fn create_deny_dirs(p: &Profile) -> Result<Vec<PathBuf>> {
    let mut created = Vec::new();
    for (anchor, glob) in p
        .write_deny_sources()
        .into_iter()
        .chain(p.read_deny_sources())
    {
        let Some((dir, rest)) = absolute_prefix(p.root(), anchor, glob) else {
            continue;
        };
        if rest.is_empty() {
            continue; // fully literal: it names a file or dir, not a parent
        }
        let canonical = crate::canonical::canonicalize_maybe_missing(&dir)
            .with_context(|| format!("canonicalizing deny dir {}", dir.display()))?;
        if canonical == p.root() || !canonical.starts_with(p.root()) {
            continue;
        }
        if fs::symlink_metadata(&canonical).is_err() {
            let mut missing: Vec<PathBuf> = canonical
                .ancestors()
                .take_while(|a| *a != p.root() && fs::symlink_metadata(a).is_err())
                .map(Path::to_path_buf)
                .collect();
            missing.reverse();
            fs::create_dir_all(&canonical)
                .with_context(|| format!("creating deny dir {}", canonical.display()))?;
            created.extend(missing);
        }
    }
    Ok(created)
}

#[cfg(target_os = "macos")]
fn sandboxed(
    p: &Profile,
    _cwd: &Path,
    program: &Path,
    args: &[OsString],
    _env: &[(OsString, OsString)],
    tag: &RunTag,
) -> Result<(Command, Keep)> {
    use crate::exec_macos::{build_sbpl, tag_rule, SANDBOX_EXEC};
    let bases = crate::exec_track::canonical_tag_bases();
    let sbpl = build_sbpl(p)? + &tag_rule(&tag.denied, &tag.dir, &bases)?;
    // Preflight: sandbox-exec's own failures (bad policy, sandbox_init
    // refused) exit non-zero without running anything, indistinguishable
    // from the child's exit code. The tracking self-test runs its probe
    // under this exact policy and needs it to print `ready`, so it proves
    // the policy applies too (one sandbox-exec start instead of two).
    self_test_tracking(&sbpl, tag)?;
    let mut c = Command::new(SANDBOX_EXEC);
    c.arg("-p").arg(sbpl).arg("--").arg(program).args(args);
    Ok((c, Keep))
}

/// N2: descendant detection rests on `sandbox_check`; prove it works (a
/// probe in this run's sandbox is seen, we are not) before running the
/// command, so a broken or interposed checker fails closed (120).
#[cfg(target_os = "macos")]
fn self_test_tracking(sbpl: &str, tag: &RunTag) -> Result<()> {
    use crate::exec_macos::SANDBOX_EXEC;
    use std::io::{BufRead, BufReader};
    let mut probe = Command::new(SANDBOX_EXEC)
        .arg("-p")
        .arg(sbpl)
        .arg("--")
        .args(["/bin/sh", "-c", "echo ready; read x"])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("running {SANDBOX_EXEC}"))?;
    let result = (|| {
        let mut line = String::new();
        let out = probe.stdout.take().context("probe stdout")?;
        BufReader::new(out).read_line(&mut line)?;
        if line.trim() != "ready" {
            bail!("sandbox-exec could not apply the sandbox profile (probe did not start)");
        }
        let pid = i32::try_from(probe.id()).context("probe pid out of range")?;
        // SAFETY: getpid cannot fail.
        let me = unsafe { libc::getpid() };
        crate::exec_track::Probe::new(tag).self_test(pid, me)
    })();
    let _ = probe.kill();
    let _ = probe.wait();
    result
}

#[cfg(target_os = "linux")]
fn sandboxed(
    p: &Profile,
    cwd: &Path,
    program: &Path,
    args: &[OsString],
    env: &[(OsString, OsString)],
    _tag: &RunTag,
) -> Result<(Command, Keep)> {
    use crate::exec_linux::{build_bwrap_argv, BindFds};
    let bwrap = find_bwrap(p, &BWRAP_CANDIDATES).with_context(|| {
        format!(
            "no trusted bwrap ({}): cannot sandbox, refusing to run",
            BWRAP_CANDIDATES.join(", ")
        )
    })?;
    let to_string = |o: &OsStr| {
        o.to_str()
            .map(str::to_owned)
            .with_context(|| format!("non-UTF-8 argument {o:?}"))
    };
    let mut cmd = vec![to_string(program.as_os_str())?];
    for a in args {
        cmd.push(to_string(a)?);
    }
    let mut env_s = Vec::new();
    for (k, v) in env {
        env_s.push((to_string(k)?, to_string(v)?));
    }
    // Preflight with a no-op: bwrap's setup failures exit 1, which would
    // otherwise look like the child's own exit code.
    // Every bind source is opened here (no symlink components, S10) and
    // handed over as an fd, plus the seccomp program (S9); each bwrap run
    // gets fresh fds, inheritable only in that bwrap child.
    let prepare = |cmd: &[String]| -> Result<(Command, BindFds)> {
        let mut fds = BindFds::default();
        let seccomp = fds.seccomp_program()?;
        let reaper = fds.self_exe()?;
        let argv = build_bwrap_argv(p, cwd, cmd, &env_s, &seccomp, &reaper, &mut |src| {
            fds.open(src)
        })?;
        let mut c = Command::new(&bwrap);
        c.args(argv);
        fds.inherit_in(&mut c);
        Ok((c, fds))
    };
    let noop: Vec<String> = vec!["/bin/sh".into(), "-c".into(), ":".into()];
    let (mut probe, probe_fds) = prepare(&noop)?;
    let ok = probe
        .env_clear()
        .envs(env.iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .status()
        .with_context(|| format!("running {}", bwrap.display()))?
        .success();
    drop(probe_fds);
    if !ok {
        bail!("bwrap could not apply the sandbox");
    }
    let (c, fds) = prepare(&cmd)?;
    Ok((c, Keep { _fds: Some(fds) }))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn sandboxed(
    _: &Profile,
    _: &Path,
    _: &Path,
    _: &[OsString],
    _: &[(OsString, OsString)],
    _: &RunTag,
) -> Result<(Command, Keep)> {
    bail!("exec is not supported on this platform: no OS sandbox")
}

/// Resources that must outlive the spawn (Linux: the fds bwrap reads).
#[derive(Default)]
#[cfg(target_os = "linux")]
pub struct Keep {
    _fds: Option<crate::exec_linux::BindFds>,
}

#[derive(Default)]
#[cfg(not(target_os = "linux"))]
pub struct Keep;

/// Process group of the running child, for the signal handler (0 = none).
static CHILD_PGID: AtomicI32 = AtomicI32::new(0);
/// First termination signal received (0 = none), for the main loop.
static PENDING_SIGNAL: AtomicI32 = AtomicI32::new(0);

const TERM_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

/// First SIGTERM/SIGINT/SIGHUP: SIGKILL the command's group at once and
/// record the signal; the main loop then runs the full descendant sweep
/// and exits 120. A second signal (main thread stuck) is the last resort:
/// kill the group again and `_exit(120)` immediately.
extern "C" fn on_fatal_signal(sig: libc::c_int) {
    let pg = CHILD_PGID.load(Ordering::SeqCst);
    let first = PENDING_SIGNAL
        .compare_exchange(0, sig, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok();
    // SAFETY: kill and _exit are async-signal-safe.
    unsafe {
        if pg > 0 {
            libc::kill(-pg, libc::SIGKILL);
        }
        if !first {
            // Row 22: the sandbox's own failure code, never a child-looking 128+sig.
            libc::_exit(120); // EXIT_INTERNAL in main.rs
        }
    }
}

/// Block (or restore) the termination signals on this thread, so none can
/// arrive between spawning the child and publishing its pgid. The child
/// starts with an empty mask (std resets it).
fn mask_term_signals(how: libc::c_int) {
    // SAFETY: plain sigset manipulation on a local set.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for sig in TERM_SIGNALS {
            libc::sigaddset(&mut set, sig);
        }
        libc::pthread_sigmask(how, &set, std::ptr::null_mut());
    }
}

fn pending_signal() -> Option<i32> {
    match PENDING_SIGNAL.load(Ordering::SeqCst) {
        0 => None,
        s => Some(s),
    }
}

/// macOS: a new session (I1). The command has no controlling terminal, so
/// it cannot open /dev/tty, and it leads a new process group whose pgid is
/// its pid, exactly as `process_group(0)` gives (the kill and tracking code
/// relies on pgid == child pid). Linux: its own process group; bwrap's
/// `--new-session` already detaches the command from the terminal.
fn start_detached(command: &mut Command) {
    if cfg!(target_os = "macos") {
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    } else {
        command.process_group(0);
    }
}

fn spawn_and_wait(
    mut command: Command,
    timeout: Option<Duration>,
    tag: &RunTag,
) -> Result<ExecOutcome> {
    for sig in TERM_SIGNALS {
        // SAFETY: installing a handler that only calls async-signal-safe fns.
        unsafe {
            libc::signal(sig, on_fatal_signal as *const () as libc::sighandler_t);
        }
    }
    mask_term_signals(libc::SIG_BLOCK);
    start_detached(&mut command);
    let spawned = command
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            mask_term_signals(libc::SIG_UNBLOCK);
            return Err(e).context("spawning sandboxed command");
        }
    };
    let pgid = i32::try_from(child.id()).context("child pid out of range")?;
    CHILD_PGID.store(pgid, Ordering::SeqCst);
    // A signal that arrived meanwhile is delivered now, pgid known.
    mask_term_signals(libc::SIG_UNBLOCK);
    let kill_group = || {
        // SAFETY: plain syscall; ESRCH (group already gone) is fine.
        unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        }
    };
    let mut tracker = Tracker::new(pgid, tag);

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    // Kill everything (command group + every descendant, until quiet) and
    // reap the command. Returns the escaped pids found.
    let shut_down = |tracker: &mut Tracker| -> Result<Vec<i32>> {
        kill_group();
        let first = tracker.kill_until_quiet();
        let _ = rx.recv_timeout(Duration::from_secs(1));
        kill_group();
        let second = tracker.kill_until_quiet();
        CHILD_PGID.store(0, Ordering::SeqCst);
        let mut all = first?;
        all.extend(second?);
        all.sort_unstable();
        all.dedup();
        Ok(all)
    };
    let terminated = |sig: i32, escaped: Vec<i32>| ExecOutcome::Terminated {
        signal: sig,
        escaped: escaped.first().copied(),
    };
    let deadline = timeout.map(|d| Instant::now() + d);
    let status = loop {
        if let Some(sig) = pending_signal() {
            let escaped = shut_down(&mut tracker)?;
            return Ok(terminated(sig, escaped));
        }
        tracker.poll();
        let wait = match deadline {
            Some(d) => {
                let left = d.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    let escaped = shut_down(&mut tracker)?;
                    // A signal during the timeout shutdown wins: report it.
                    if let Some(sig) = pending_signal() {
                        return Ok(terminated(sig, escaped));
                    }
                    return Ok(ExecOutcome::TimedOut);
                }
                left.min(tracker.interval())
            }
            None => tracker.interval(),
        };
        match rx.recv_timeout(wait) {
            Ok(s) => break s,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => bail!("lost the child waiter"),
        }
    }
    .context("waiting for sandboxed command")?;
    // Leftover background processes must not outlive the command: sweep
    // and kill until quiet (bounded; still finding them is an error).
    // Leftovers get SETTLE_GRACE to exit on their own; then sweep before
    // killing the group, so group members still alive count as escaped.
    // A settle that already saw a validated quiet sweep has met the same
    // criterion `kill_until_quiet` would check again: skip the second loop.
    let escaped = tracker.settle(SETTLE_GRACE).and_then(|quiet| {
        if quiet {
            Ok(Vec::new())
        } else {
            tracker.kill_until_quiet()
        }
    });
    kill_group();
    CHILD_PGID.store(0, Ordering::SeqCst);
    let escaped = escaped?;
    if let Some(sig) = pending_signal() {
        return Ok(terminated(sig, escaped));
    }
    if let Some(&pid) = escaped.first() {
        return Ok(ExecOutcome::Escaped(pid));
    }
    Ok(ExecOutcome::Exited(
        match (status.code(), status.signal()) {
            (Some(c), _) => (c & 0xff) as u8,
            (None, Some(sig)) => (128 + sig).clamp(0, 255) as u8,
            (None, None) => bail!("child ended without status"),
        },
    ))
}

#[cfg(target_os = "macos")]
use crate::exec_track::{RunTag, Tracker};

/// Linux: the pid namespace already confines every descendant.
#[cfg(not(target_os = "macos"))]
struct RunTag;

#[cfg(not(target_os = "macos"))]
impl RunTag {
    fn create(_token: &str, _p: &Profile) -> Result<RunTag> {
        Ok(RunTag)
    }
}

#[cfg(not(target_os = "macos"))]
struct Tracker;

#[cfg(not(target_os = "macos"))]
impl Tracker {
    fn new(_root: i32, _tag: &RunTag) -> Tracker {
        Tracker
    }
    fn poll(&mut self) {}
    fn interval(&self) -> Duration {
        Duration::from_secs(3600)
    }
    fn settle(&mut self, _grace: Duration) -> Result<bool> {
        Ok(true)
    }
    fn kill_until_quiet(&mut self) -> Result<Vec<i32>> {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::{Network, ProfileSpec};
    use tempfile::TempDir;

    fn profile_with_extra(extra: Vec<PathBuf>) -> (TempDir, Profile) {
        let t = TempDir::new().unwrap();
        let root = fs::canonicalize(t.path()).unwrap().join("root");
        fs::create_dir_all(&root).unwrap();
        let p = Profile::from_spec(ProfileSpec {
            root,
            write: vec!["**".into()],
            write_deny: vec![],
            read_deny: vec![],
            network: Network::Deny,
            extra_write: extra,
        })
        .unwrap();
        (t, p)
    }

    #[test]
    fn literal_prefix_splits_at_first_glob_segment() {
        assert_eq!(literal_prefix("tests/**"), ("tests".into(), "**"));
        assert_eq!(literal_prefix("a/b/*.ts"), ("a/b".into(), "*.ts"));
        assert_eq!(literal_prefix("**/.env*"), ("".into(), "**/.env*"));
        assert_eq!(literal_prefix("/x/y"), ("/x/y".into(), ""));
        assert_eq!(literal_prefix("src/a{b,c}/d"), ("src".into(), "a{b,c}/d"));
    }

    #[test]
    fn resolve_command_uses_absolute_path_entries_only() {
        let t = TempDir::new().unwrap();
        let base = fs::canonicalize(t.path()).unwrap();
        fs::create_dir(base.join("bin")).unwrap();
        let tool = base.join("bin/tool");
        fs::write(&tool, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        let r = |name: &str, path: &str| resolve_command(OsStr::new(name), &base, OsStr::new(path));
        assert_eq!(
            r("tool", base.join("bin").to_str().unwrap()),
            Some(tool.clone())
        );
        // Relative and empty entries are never searched (no implicit `.`).
        assert_eq!(r("tool", "bin"), None);
        assert_eq!(r("tool", ""), None);
        assert_eq!(r("tool", ":bin:"), None);
        // Explicit paths are relative to the child's cwd.
        assert_eq!(r("bin/tool", ""), Some(base.join("bin/tool")));
        assert!(r("sh", "/bin:/usr/bin").is_some());
        assert_eq!(r("no-such-cmd-xyz", "/bin:/usr/bin"), None);
        assert_eq!(r("", "/bin"), None);
        // A directory is not a command.
        assert_eq!(r("/usr/bin", "/bin"), None);
    }

    #[test]
    fn bwrap_candidates_inside_write_space_are_refused() {
        let t = TempDir::new().unwrap();
        let extra = fs::canonicalize(t.path()).unwrap();
        let (_t, p) = profile_with_extra(vec![extra.clone()]);
        let mk = |p: &Path| {
            fs::write(p, "#!/bin/sh\n").unwrap();
            fs::set_permissions(p, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let in_root = p.root().join("bwrap");
        let in_extra = extra.join("bwrap");
        mk(&in_root);
        mk(&in_extra);
        let s = |x: &Path| x.to_str().unwrap().to_owned();
        assert_eq!(find_bwrap(&p, &[&s(&in_root), &s(&in_extra)]), None);
        assert_eq!(find_bwrap(&p, &["/nonexistent/bwrap"]), None);
        // A trusted executable outside the write space is accepted.
        assert_eq!(
            find_bwrap(&p, &[&s(&in_root), "/bin/sh"]),
            Some("/bin/sh".into())
        );
    }

    #[test]
    fn env_is_allowlisted_and_secrets_dropped() {
        let t = TempDir::new().unwrap();
        let scratch = fs::canonicalize(t.path()).unwrap();
        let (_t, p) = profile_with_extra(vec![scratch.clone()]);
        let vars = [
            ("PATH", "/bin"),
            ("HOME", "/h"),
            ("LANG", "C"),
            ("LC_CTYPE", "C"),
            ("TERM", "xterm"),
            ("SSH_AUTH_SOCK", "/s"),
            ("DBUS_SESSION_BUS_ADDRESS", "x"),
            ("GH_TOKEN", "x"),
            ("GITHUB_ACTIONS", "x"),
            ("AWS_REGION", "x"),
            ("NPM_TOKEN", "x"),
            ("MY_KEY", "x"),
            ("DB_SECRET", "x"),
            ("OTHER", "x"),
            ("TMPDIR", "/somewhere/else"),
        ]
        .map(|(k, v)| (OsString::from(k), OsString::from(v)));
        let out = scrubbed_env(vars.into_iter(), &p);
        let names: Vec<&str> = out.iter().map(|(k, _)| k.to_str().unwrap()).collect();
        assert_eq!(
            names,
            [
                "PATH",
                "HOME",
                "LANG",
                "LC_CTYPE",
                "TERM",
                "NX_DAEMON",
                "TURBO_DAEMON",
                "GRADLE_OPTS"
            ]
        );
        let tmp = [(OsString::from("TMPDIR"), scratch.join("t").into_os_string())];
        assert_eq!(
            scrubbed_env(tmp.into_iter(), &p).len(),
            1 + NO_DAEMON_ENV.len()
        );
        assert!(is_secret_var("lc_api_key"));
    }

    #[test]
    fn cache_dirs_pass_only_inside_scratch_and_daemons_stay_off() {
        let t = TempDir::new().unwrap();
        let scratch = fs::canonicalize(t.path()).unwrap();
        let (_t, p) = profile_with_extra(vec![scratch.clone()]);
        let inside = scratch.join("cache").into_os_string();
        let vars = [
            (OsString::from("XDG_CACHE_HOME"), inside.clone()),
            (OsString::from("npm_config_cache"), inside.clone()),
            (OsString::from("XDG_CONFIG_HOME"), inside.clone()),
            (OsString::from("NX_DAEMON"), OsString::from("true")),
            (OsString::from("GRADLE_OPTS"), OsString::from("-Dx=1")),
        ];
        let out = scrubbed_env(vars.into_iter(), &p);
        let get = |k: &str| out.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert_eq!(get("XDG_CACHE_HOME"), Some(inside.clone()));
        assert_eq!(get("npm_config_cache"), Some(inside));
        assert_eq!(get("XDG_CONFIG_HOME"), None);
        assert_eq!(get("NX_DAEMON"), Some("false".into()));
        assert_eq!(get("TURBO_DAEMON"), Some("false".into()));
        assert_eq!(get("GRADLE_OPTS"), Some("-Dorg.gradle.daemon=false".into()));
        assert_eq!(out.iter().filter(|(n, _)| n == "NX_DAEMON").count(), 1);
        let outside = [(
            OsString::from("XDG_CACHE_HOME"),
            OsString::from("/elsewhere"),
        )];
        assert!(scrubbed_env(outside.into_iter(), &p)
            .iter()
            .all(|(n, _)| n != "XDG_CACHE_HOME"));
    }

    #[test]
    fn child_path_keeps_only_absolute_entries() {
        // Row 13: a relative PATH entry (".", "", "node_modules/.bin") resolves against the
        // child's cwd inside the worktree, so a planted binary could shadow a gate tool.
        let (_t, p) = profile_with_extra(vec![]);
        let vars = [(
            OsString::from("PATH"),
            OsString::from("node_modules/.bin:/usr/bin::.:/bin:rel/dir"),
        )];
        let out = scrubbed_env(vars.into_iter(), &p);
        assert_eq!(
            out[0],
            (OsString::from("PATH"), OsString::from("/usr/bin:/bin"))
        );
    }
}
