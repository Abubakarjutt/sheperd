import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLE_SANDBOX_SHA256, BUNDLE_VERSION, logEvent, RewireError } from "@rewire/core";
import type { CapabilityProfile } from "./profiles.js";

export type CheckResult = { allowed: true } | { allowed: false; canonical: string; rule: string };
export type ExecResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The output cap was hit: the command was stopped and stdout/stderr hold head + tail. */
  outputCapped?: boolean;
};

const EXIT_DENY = 3;
const EXIT_INTERNAL = 120;
const EXIT_TIMEOUT = 124;
const EXIT_NOT_FOUND = 127;

/** The rewire source checkout (not the target repo): nearest ancestor with Cargo.toml and pnpm-workspace.yaml. */
function rewireRepoRoot(): string | undefined {
  // The npm bundle is never a checkout: walking up from node_modules could land in whatever
  // Rust + pnpm repo shepherd-ai happens to be installed in, and take its target/ binary.
  if (BUNDLE_VERSION !== undefined) return undefined;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "Cargo.toml")) && existsSync(join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function executableFile(p: string): { mtimeMs: number } | undefined {
  try {
    const st = statSync(p);
    if (!st.isFile()) return undefined;
    accessSync(p, constants.X_OK);
    return st;
  } catch {
    return undefined;
  }
}

/** The npm platform packages that carry a prebuilt binary, keyed `<platform>-<arch>`. */
const PLATFORM_PACKAGES = new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);

/** `shepherd-ai-<platform>-<arch>`, or undefined when no prebuilt binary is published for the host. */
export function platformPackageName(platform: string, arch: string): string | undefined {
  const key = `${platform}-${arch}`;
  return PLATFORM_PACKAGES.has(key) ? `shepherd-ai-${key}` : undefined;
}

export type FindBinaryOptions = {
  /** Default `process.env` (REWIRE_SANDBOX_BIN, PATH). */
  env?: NodeJS.ProcessEnv;
  /** The rewire source checkout to look in; `null` skips it. Default: found from this module. */
  sourceRoot?: string | null;
  /**
   * The installed shepherd-ai package's root. Its platform package is looked for only in
   * `<root>/node_modules/<name>` and, when the root sits in a node_modules directory, in the
   * hoisted sibling `<that node_modules>/<name>`; never via NODE_PATH or other global folders.
   * Default: the directory above this module's (dist/main.js in the bundle). `null` skips it.
   */
  packageRoot?: string | null;
  /** Default `process.platform` / `process.arch`. */
  platform?: string;
  arch?: string;
  /** The version the platform package must have. Default: the bundle's own version, if any. */
  expectedVersion?: string;
  /**
   * sha256 (hex) of each platform package binary, keyed `<platform>-<arch>`. When set, a
   * platform package binary must match its entry. Default: the hashes recorded in the bundle
   * at build time; undefined from source.
   */
  expectedSha256?: Readonly<Record<string, string>>;
};

export type SandboxBinarySource = "env" | "checkout" | "platform-package" | "path";
export type SandboxBinary = { path: string; source: SandboxBinarySource; detail?: string };

const defaultPackageRoot = (): string => dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Why the npm install this process runs from is no longer the one it started from (an upgrade, a
 * rename or an uninstall while a session was open): its sandbox binary is then gone or another
 * version's, and every tool call would fail. Undefined when unchanged, or from a source checkout.
 */
export function installChange(
  packageRoot: string = defaultPackageRoot(),
  version: string | undefined = BUNDLE_VERSION,
): string | undefined {
  if (version === undefined) return undefined;
  let now: unknown;
  try {
    now = (
      JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown }
    ).version;
  } catch {
    return `rewire ${version} was removed while it was running`;
  }
  return now === version
    ? undefined
    : `rewire was upgraded from ${version} to ${String(now)} while it was running`;
}

/** The error for a changed install (`install_changed`): what happened and what to do. */
export function installChangedError(why: string): RewireError {
  return new RewireError(
    "install_changed",
    `${why}, so this session cannot use the sandbox any more: quit rewire (Ctrl-C), start it again, then /resume to continue this conversation`,
    "nothing is wrong with the project; only this running session is out of date",
  );
}

/** Where the platform package may be installed relative to the shepherd-ai package root. */
function platformPackageDirs(packageRoot: string, name: string): string[] {
  const dirs = [join(packageRoot, "node_modules", name)];
  const parent = dirname(packageRoot);
  if (basename(parent) === "node_modules") dirs.push(join(parent, name));
  return dirs;
}

const exists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * The installed `shepherd-ai-<platform>-<arch>` package's binary, or undefined when that package is
 * not installed. An installed package that cannot supply a usable binary throws (#22): a broken,
 * mismatched or substituted install never falls through to whatever is on PATH.
 */
function platformPackageBinary(
  name: string,
  target: string,
  packageRoot: string,
  expectedVersion: string | undefined,
  expectedSha256: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const dir = platformPackageDirs(packageRoot, name).find(exists);
  if (dir === undefined) return undefined;
  const broken = (why: string) =>
    new RewireError(
      "binary_missing",
      `the installed ${name} package ${why}`,
      `reinstall shepherd-ai (npm i -g shepherd-ai@${expectedVersion ?? "next"}) or set REWIRE_SANDBOX_BIN`,
    );
  let real: string;
  try {
    real = realpathSync(dir);
  } catch (e) {
    throw broken(`cannot be resolved: ${e instanceof Error ? e.message : String(e)}`);
  }
  let version: unknown;
  try {
    version = (
      JSON.parse(readFileSync(join(real, "package.json"), "utf8")) as { version?: unknown }
    ).version;
  } catch (e) {
    throw broken(`has no readable package.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (expectedVersion !== undefined && version !== expectedVersion) {
    throw broken(`is version ${String(version)}, but shepherd-ai is ${expectedVersion}`);
  }
  const bin = join(real, "rewire-sandbox");
  if (!executableFile(bin)) throw broken(`has no executable regular file at ${bin}`);
  if (expectedSha256 !== undefined) {
    const want = expectedSha256[target];
    if (!want)
      throw broken(`cannot be verified: this shepherd-ai has no recorded sha256 for ${target}`);
    const got = createHash("sha256").update(readFileSync(bin)).digest("hex");
    if (got !== want) {
      throw broken(`binary's sha256 does not match the one shepherd-ai was built with (${got})`);
    }
  }
  return bin;
}

/**
 * Where the rewire-sandbox binary is, in this order: `REWIRE_SANDBOX_BIN` (a missing file is an
 * error, never a fall-through); the newer of `target/release` and `target/debug` in the rewire
 * source checkout (never from the npm bundle); the installed `shepherd-ai-<platform>-<arch>`
 * package next to the installed shepherd-ai (version and, in the bundle, sha256 checked); the first absolute PATH entry that has it (relative entries are skipped, #25).
 * The run (preflight and every SandboxClient) and `rewire doctor` both use exactly this (I1).
 */
export function locateSandboxBinary(opts: FindBinaryOptions = {}): SandboxBinary {
  try {
    return locate(opts);
  } catch (e) {
    // The defaults only: a caller that names its own package root asks about that install.
    const changed = opts.packageRoot === undefined ? installChange() : undefined;
    if (changed !== undefined && e instanceof RewireError && e.code === "binary_missing") {
      throw installChangedError(changed);
    }
    throw e;
  }
}

function locate(opts: FindBinaryOptions): SandboxBinary {
  const env = opts.env ?? process.env;
  const override = env.REWIRE_SANDBOX_BIN;
  if (override) {
    if (existsSync(override)) return { path: override, source: "env" };
    throw new RewireError(
      "binary_missing",
      `REWIRE_SANDBOX_BIN points at a missing file: ${override}`,
      "unset it or run cargo build -p rewire-sandbox",
    );
  }
  const root = opts.sourceRoot === undefined ? rewireRepoRoot() : opts.sourceRoot;
  if (root) {
    let best: { p: string; mtimeMs: number } | undefined;
    for (const profile of ["release", "debug"]) {
      const p = join(root, "target", profile, "rewire-sandbox");
      const st = executableFile(p);
      if (st && (best === undefined || st.mtimeMs > best.mtimeMs))
        best = { p, mtimeMs: st.mtimeMs };
    }
    if (best) return { path: best.p, source: "checkout" };
  }
  const target = `${opts.platform ?? process.platform}-${opts.arch ?? process.arch}`;
  const name = platformPackageName(opts.platform ?? process.platform, opts.arch ?? process.arch);
  const packageRoot = opts.packageRoot === undefined ? defaultPackageRoot() : opts.packageRoot;
  if (name && packageRoot) {
    const version = "expectedVersion" in opts ? opts.expectedVersion : BUNDLE_VERSION;
    const sha = "expectedSha256" in opts ? opts.expectedSha256 : BUNDLE_SANDBOX_SHA256;
    const bin = platformPackageBinary(name, target, packageRoot, version, sha);
    if (bin) return { path: bin, source: "platform-package", detail: name };
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const p = join(dir, "rewire-sandbox");
    if (executableFile(p)) return { path: p, source: "path" };
  }
  const reinstall = name ? `reinstall shepherd-ai so its optional ${name} package installs, ` : "";
  throw new RewireError(
    "binary_missing",
    "rewire-sandbox binary not found",
    `${reinstall}run cargo build -p rewire-sandbox, put rewire-sandbox on PATH, or set REWIRE_SANDBOX_BIN`,
  );
}

/** The path {@link locateSandboxBinary} finds. */
export function findSandboxBinary(opts: FindBinaryOptions = {}): string {
  return locateSandboxBinary(opts).path;
}

/**
 * Whether the sandbox binary can be found, for suites that need it. With
 * `REWIRE_REQUIRE_SANDBOX=1` (CI) a missing binary throws instead, so a suite can never go green
 * by skipping (I2, R40).
 */
export function sandboxAvailable(opts: FindBinaryOptions = {}): boolean {
  const env = opts.env ?? process.env;
  try {
    findSandboxBinary(opts);
    return true;
  } catch (e) {
    if (env.REWIRE_REQUIRE_SANDBOX === "1") {
      throw new Error(
        `REWIRE_REQUIRE_SANDBOX=1 but the sandbox binary is unavailable: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return false;
  }
}

const profileDirs = new Set<string>();
let exitHandlerRegistered = false;

function removeDir(dir: string): void {
  profileDirs.delete(dir);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function registerProfileDir(dir: string): void {
  profileDirs.add(dir);
  if (!exitHandlerRegistered) {
    exitHandlerRegistered = true;
    process.on("exit", () => {
      for (const d of [...profileDirs]) removeDir(d);
    });
  }
}

type Raw = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** The `--status-fd` verdict line, when one was requested and written. */
  status?: string;
  /** exec only: the output cap was hit; stdout/stderr hold head + tail. */
  capped?: boolean;
};

type RunOptions = {
  stdin?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  /** Open fd 3 as a pipe for `--status-fd 3` and return what the binary wrote there. */
  statusFd?: boolean;
  /**
   * exec: on the output cap, keep the head and tail of each stream and stop the binary
   * (SIGTERM, so it sweeps the command's descendants), instead of failing.
   */
  truncateOnCap?: boolean;
  /** Abort: SIGTERM the binary (it kills and sweeps the command), then reject `exec_aborted`. */
  signal?: AbortSignal;
};

/** Head + tail of a capped stream. */
class Capped {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  dropped = 0;
  constructor(private readonly half: number) {}
  push(d: Buffer): void {
    if (this.headBytes < this.half) {
      const take = d.subarray(0, this.half - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      d = d.subarray(take.length);
    }
    if (d.length === 0) return;
    this.tail.push(d);
    this.tailBytes += d.length;
    while (this.tailBytes > this.half) {
      const first = this.tail[0] as Buffer;
      const over = this.tailBytes - this.half;
      if (first.length <= over) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.dropped += first.length;
      } else {
        this.tail[0] = first.subarray(over);
        this.tailBytes -= over;
        this.dropped += over;
      }
    }
  }
  text(): string {
    const head = Buffer.concat(this.head).toString("utf8");
    const tail = Buffer.concat(this.tail).toString("utf8");
    if (this.dropped === 0) return head + tail;
    return `${head}\n[… ${this.dropped} bytes of output omitted (output cap) …]\n${tail}`;
  }
}

function run(
  bin: string,
  limits: { watchdogMs: number; maxOutputBytes: number; killGraceMs: number },
  args: string[],
  opts: RunOptions = {},
): Promise<Raw> {
  return new Promise((res, rej) => {
    const stdio: ("pipe" | "ignore")[] = opts.statusFd
      ? ["pipe", "pipe", "pipe", "pipe"]
      : ["pipe", "pipe", "pipe"];
    const child = spawn(bin, args, { stdio, ...(opts.env ? { env: opts.env } : {}) });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const size = { out: 0, err: 0 };
    const status: Buffer[] = [];
    let stderrTail = "";
    let failure: RewireError | undefined;
    let capped: { out: Capped; err: Capped } | undefined;
    let aborted = false;
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const onAbort = (): void => {
      if (aborted || settled) return;
      aborted = true;
      stop(undefined);
    };
    const settle = (f: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      f();
    };
    // Watchdog / output cap / abort: SIGTERM first so the binary can sweep the command's
    // descendants, SIGKILL only if it has not exited within the grace.
    const stop = (reason: string | undefined): void => {
      clearTimeout(watchdog);
      if (killTimer !== undefined) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (closed) return;
        child.kill("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(() =>
          rej(
            new RewireError(
              "sandbox_unavailable",
              `${reason ?? "aborted"}; no exit within ${limits.killGraceMs}ms of SIGTERM, SIGKILLed`,
            ),
          ),
        );
      }, limits.killGraceMs);
    };
    const fail = (reason: string): void => {
      if (failure || settled) return;
      failure = new RewireError("sandbox_unavailable", reason);
      stop(reason);
    };
    const watchdog = setTimeout(
      () => fail(`rewire-sandbox watchdog fired after ${limits.watchdogMs}ms; child terminated`),
      limits.watchdogMs,
    );
    const collect = (which: "out" | "err", bucket: Buffer[]) => (d: Buffer) => {
      if (which === "err") stderrTail = (stderrTail + d.toString("utf8")).slice(-2000);
      if (failure) return; // keep draining, discard
      if (capped) {
        capped[which].push(d);
        return;
      }
      size[which] += d.length;
      if (size[which] > limits.maxOutputBytes) {
        if (opts.truncateOnCap && !aborted) {
          const half = Math.max(1, Math.floor(limits.maxOutputBytes / 2));
          capped = { out: new Capped(half), err: new Capped(half) };
          for (const b of out) capped.out.push(b);
          for (const b of err) capped.err.push(b);
          capped[which].push(d);
          stop(`rewire-sandbox output exceeded ${limits.maxOutputBytes} bytes`);
          return;
        }
        fail(
          `rewire-sandbox ${which === "out" ? "stdout" : "stderr"} output exceeded ${limits.maxOutputBytes} bytes; child terminated`,
        );
        return;
      }
      bucket.push(d);
    };
    child.stdout?.on("data", collect("out", out));
    child.stderr?.on("data", collect("err", err));
    const statusPipe = opts.statusFd ? (child.stdio[3] as NodeJS.ReadableStream | null) : null;
    statusPipe?.on("data", (d: Buffer) => {
      if (status.reduce((n, b) => n + b.length, 0) < 4096) status.push(d);
    });
    statusPipe?.on("error", () => {});
    if (opts.signal) {
      if (opts.signal.aborted) queueMicrotask(onAbort);
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (e) =>
      settle(() => {
        const changed = installChange();
        rej(
          changed !== undefined
            ? installChangedError(changed)
            : new RewireError("sandbox_unavailable", `cannot run rewire-sandbox: ${e.message}`),
        );
      }),
    );
    child.on("close", (code, signal) => {
      closed = true;
      settle(() => {
        if (failure) {
          const tail = stderrTail.trim();
          rej(
            new RewireError(
              "sandbox_unavailable",
              tail ? `${failure.message}; binary stderr: ${tail}` : failure.message,
            ),
          );
          return;
        }
        if (aborted) {
          rej(
            new RewireError(
              "exec_aborted",
              "the command was stopped because the run was aborted",
              "its processes were killed",
            ),
          );
          return;
        }
        res({
          code,
          signal,
          stdout: capped ? capped.out.text() : Buffer.concat(out).toString("utf8"),
          stderr: capped ? capped.err.text() : Buffer.concat(err).toString("utf8"),
          ...(opts.statusFd ? { status: Buffer.concat(status).toString("utf8") } : {}),
          ...(capped ? { capped: true } : {}),
        });
      });
    });
    child.stdin?.on("error", () => {
      // EPIPE if the binary exits before reading; the exit code tells the story.
    });
    child.stdin?.end(opts.stdin ?? "");
  });
}

function unavailable(what: string, r: Raw): RewireError {
  const detail = r.signal ? `signal ${r.signal}` : `exit ${r.code}`;
  return new RewireError(
    "sandbox_unavailable",
    `rewire-sandbox ${what} failed (${detail}): ${r.stderr.trim()}`,
  );
}

function parseDeny(r: Raw): { canonical: string; rule: string } {
  try {
    const j = JSON.parse(r.stderr.trim().split("\n").pop() ?? "") as {
      denied?: unknown;
      rule?: unknown;
    };
    if (typeof j.denied === "string" && typeof j.rule === "string") {
      return { canonical: j.denied, rule: j.rule };
    }
  } catch {
    // fall through
  }
  throw unavailable("deny output", r);
}

const DEFAULT_WATCHDOG_MS = 30_000;
const EXEC_GRACE_MS = 5_000;
const KILL_GRACE_MS = 5_000;
const DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024;

export type ClientOptions = {
  /** Bound for check-path/fs-read/fs-write (default 30s). */
  watchdogMs?: number;
  /** Added to exec's timeoutMs before the TS-side kill (default 5s). */
  execGraceMs?: number;
  /** After SIGTERM on watchdog/cap, wait this long before SIGKILL (default 5s). */
  killGraceMs?: number;
  /** Per-stream output cap (default 16 MiB). */
  maxOutputBytes?: number;
  /**
   * Give exec'd commands `TMPDIR` = the profile's scratch dir (#54). For the chat: macOS tools
   * that cache in a temp dir (git's xcrun shim) otherwise print errors on every command. Off by
   * default, so the gates' scratch dirs stay exactly what the gates put there.
   */
  tmpdirInScratch?: boolean;
};

function inside(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
}

export class SandboxClient {
  private readonly bin: string;
  private readonly profile: CapabilityProfile;
  private readonly watchdogMs: number;
  private readonly execGraceMs: number;
  private readonly tmpdirInScratch: boolean;
  private readonly maxOutputBytes: number;
  private readonly killGraceMs: number;
  private readonly dir: string;
  readonly profilePath: string;

  constructor(profile: CapabilityProfile, binPath?: string, opts: ClientOptions = {}) {
    this.profile = profile;
    this.watchdogMs = opts.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.execGraceMs = opts.execGraceMs ?? EXEC_GRACE_MS;
    this.killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    this.tmpdirInScratch = opts.tmpdirInScratch === true;
    this.bin = binPath ?? findSandboxBinary();
    this.dir = mkdtempSync(join(tmpdir(), "rewire-profile-"));
    registerProfileDir(this.dir);
    this.profilePath = join(this.dir, "profile.json");
    writeFileSync(this.profilePath, JSON.stringify(profile), { mode: 0o600 });
  }

  private limits(watchdogMs = this.watchdogMs) {
    return {
      watchdogMs,
      maxOutputBytes: this.maxOutputBytes,
      killGraceMs: this.killGraceMs,
    };
  }

  private checkCwd(cwd: string): string {
    let real: string;
    let root: string;
    try {
      real = realpathSync(resolve(cwd));
      root = realpathSync(this.profile.root);
    } catch (e) {
      throw new RewireError("sandbox_unavailable", `cannot resolve exec cwd ${cwd}: ${String(e)}`);
    }
    if (!inside(real, root)) {
      throw new RewireError("path_protected", `${real} is protected (rule <outside-root>)`);
    }
    return real;
  }

  /** Delete the temp profile early. */
  dispose(): void {
    removeDir(this.dir);
  }

  async checkPath(op: "read" | "write", path: string): Promise<CheckResult> {
    const r = await run(this.bin, this.limits(), [
      "check-path",
      "--profile",
      this.profilePath,
      "--op",
      op,
      "--",
      path,
    ]);
    if (r.code === 0) return { allowed: true };
    if (r.code === EXIT_DENY) return { allowed: false, ...parseDeny(r) };
    throw unavailable("check-path", r);
  }

  /**
   * `checkPath` for many paths in one binary run (`check-paths`): the binary's own decision for
   * each, in order. A path the binary cannot resolve is denied (rule `<unresolvable>`).
   */
  async checkPaths(op: "read" | "write", paths: string[]): Promise<CheckResult[]> {
    if (paths.length === 0) return [];
    if (paths.some((p) => p.includes("\0"))) {
      throw new RewireError("sandbox_unavailable", "check-paths: a path contains a NUL byte");
    }
    const stdin = Buffer.from(paths.map((p) => `${p}\0`).join(""), "utf8");
    const r = await run(
      this.bin,
      this.limits(),
      ["check-paths", "--profile", this.profilePath, "--op", op],
      { stdin },
    );
    if (r.code !== 0) throw unavailable("check-paths", r);
    const lines = r.stdout.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (lines.length !== paths.length) {
      throw new RewireError(
        "sandbox_unavailable",
        `rewire-sandbox check-paths returned ${lines.length} verdicts for ${paths.length} paths`,
      );
    }
    return lines.map((l, i): CheckResult => {
      let v: { allow?: unknown; deny?: unknown; canonical?: unknown };
      try {
        v = JSON.parse(l) as typeof v;
      } catch {
        throw new RewireError(
          "sandbox_unavailable",
          `rewire-sandbox check-paths: bad verdict ${l}`,
        );
      }
      if (v.allow === true) return { allowed: true };
      const canonical = typeof v.canonical === "string" ? v.canonical : (paths[i] as string);
      return {
        allowed: false,
        canonical,
        rule: typeof v.deny === "string" ? v.deny : "<unresolvable>",
      };
    });
  }

  async read(path: string): Promise<string> {
    const r = await run(this.bin, this.limits(), [
      "fs-read",
      "--profile",
      this.profilePath,
      "--",
      path,
    ]);
    if (r.code === 0) return r.stdout;
    if (r.code === EXIT_DENY) {
      const d = parseDeny(r);
      throw new RewireError("path_protected", `${d.canonical} is protected (rule ${d.rule})`);
    }
    throw unavailable("fs-read", r);
  }

  async write(path: string, content: string): Promise<void> {
    const r = await run(
      this.bin,
      this.limits(),
      ["fs-write", "--profile", this.profilePath, "--", path],
      { stdin: content },
    );
    if (r.code === 0) return;
    if (r.code === EXIT_DENY) {
      const d = parseDeny(r);
      throw new RewireError("path_protected", `${d.canonical} is protected (rule ${d.rule})`);
    }
    throw unavailable("fs-write", r);
  }

  async exec(
    argv: string[],
    opts: { timeoutMs: number; cwd?: string; signal?: AbortSignal },
  ): Promise<ExecResult> {
    // cwd must be inside profile.root only (extraWrite is a write target, not a cwd), matching
    // the binary's resolve_cwd. Containment is enforced here: exec's exit 3 is the child's own code (the
    // binary's cwd denial would be indistinguishable from it), so it is never a deny.
    const cwd = opts.cwd === undefined ? undefined : this.checkCwd(opts.cwd);
    if (opts.signal?.aborted) {
      throw new RewireError("exec_aborted", "the command was not started: the run was aborted");
    }
    const args = [
      "exec",
      "--profile",
      this.profilePath,
      "--timeout-ms",
      String(opts.timeoutMs),
      "--status-fd",
      "3",
    ];
    if (cwd !== undefined) args.push("--cwd", cwd);
    args.push("--", ...argv);
    // With `tmpdirInScratch`, TMPDIR and the tool caches point into the profile's own scratch
    // (the binary passes them only when they are inside an extraWrite dir).
    const scratch = this.tmpdirInScratch ? this.profile.extraWrite[0] : undefined;
    const devBin = macDeveloperBin();
    const env =
      scratch === undefined && devBin === undefined
        ? undefined
        : {
            ...process.env,
            ...(devBin !== undefined ? { PATH: withDeveloperBin(process.env.PATH, devBin) } : {}),
            ...(scratch !== undefined
              ? {
                  TMPDIR: scratch,
                  XDG_CACHE_HOME: join(scratch, ".cache"),
                  npm_config_cache: join(scratch, ".npm"),
                }
              : {}),
          };
    const started = Date.now();
    const r = await run(this.bin, this.limits(opts.timeoutMs + this.execGraceMs), args, {
      statusFd: true,
      truncateOnCap: true,
      ...(env ? { env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const v = verdictOf(r);
    logEvent("sandbox_exec", {
      command: basename(argv[0] ?? ""),
      ms: Date.now() - started,
      code: r.code,
      ...(v.kind === "timeout" ? { timedOut: true } : {}),
      ...(r.capped ? { capped: true } : {}),
    });
    if (r.capped) {
      // Stopped at the output cap: the binary was SIGTERMed and swept the command's processes.
      return {
        exitCode: v.kind === "exit" ? v.code : 143,
        stdout: r.stdout,
        stderr: `${r.stderr}${r.stderr.endsWith("\n") || r.stderr === "" ? "" : "\n"}[output exceeded ${this.maxOutputBytes} bytes: the command was stopped]`,
        timedOut: false,
        outputCapped: true,
      };
    }
    switch (v.kind) {
      case "exit":
        return { exitCode: v.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
      case "timeout":
        return { exitCode: EXIT_TIMEOUT, stdout: r.stdout, stderr: r.stderr, timedOut: true };
      case "not_found":
        throw new RewireError("binary_missing", r.stderr.trim());
      case "escaped":
        throw new SandboxEscapeError(
          r.stderr
            .trim()
            .split("\n")
            .filter((l) => l.startsWith("sandbox: "))
            .join("; ") || "sandbox: escaped descendant",
          r.stdout,
          r.stderr,
        );
      default:
        throw unavailable("exec", r);
    }
  }
}

/** A process outlived the command (it was killed); the command's own output is kept. */
export class SandboxEscapeError extends RewireError {
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, stdout: string, stderr: string) {
    super("sandbox_escape", message);
    this.stdout = capHeadTail(stdout);
    this.stderr = capHeadTail(stderr);
  }
}

function capHeadTail(s: string, max = 64 * 1024): string {
  if (s.length <= max) return s;
  const half = max / 2;
  return `${s.slice(0, half)}\n[… ${s.length - max} chars omitted …]\n${s.slice(-half)}`;
}

type Verdict =
  | { kind: "exit"; code: number }
  | { kind: "timeout" }
  | { kind: "not_found" }
  | { kind: "escaped" }
  | { kind: "error" };

const ESCAPE_LINE = /^sandbox: escaped descendant /m;
const BINARY_ERROR_LINE = /^rewire-sandbox: (internal )?error/m;

/**
 * The binary's own verdict from `--status-fd`. Linux reports an in-namespace escape as the
 * reaper's exit 120 (`reaper: true`): its `sandbox: escaped descendant` line or a reaper error
 * on stderr decides it; any other 120 is the command's own. Without a verdict line (a binary
 * that crashed before writing one, or a stand-in), the exit code is read as before.
 */
function verdictOf(r: Raw): Verdict {
  if (r.code === null) return { kind: "error" };
  let v: { verdict?: unknown; code?: unknown; reaper?: unknown } | undefined;
  const line = (r.status ?? "").trim().split("\n")[0] ?? "";
  if (line !== "") {
    try {
      v = JSON.parse(line) as typeof v;
    } catch {
      return { kind: "error" };
    }
  }
  if (v === undefined) {
    if (r.code === EXIT_NOT_FOUND && r.stderr.trim().startsWith("command not found: ")) {
      return { kind: "not_found" };
    }
    if (r.code === EXIT_INTERNAL) {
      return ESCAPE_LINE.test(r.stderr) ? { kind: "escaped" } : { kind: "error" };
    }
    if (r.code === EXIT_TIMEOUT) return { kind: "timeout" };
    return { kind: "exit", code: r.code };
  }
  switch (v.verdict) {
    case "exit": {
      if (typeof v.code !== "number" || v.code !== r.code) return { kind: "error" };
      if (v.reaper === true) {
        if (ESCAPE_LINE.test(r.stderr)) return { kind: "escaped" };
        if (BINARY_ERROR_LINE.test(r.stderr)) return { kind: "error" };
      }
      return { kind: "exit", code: v.code };
    }
    case "timeout":
      return { kind: "timeout" };
    case "not_found":
      return { kind: "not_found" };
    case "escaped":
      return { kind: "escaped" };
    case "terminated":
      return ESCAPE_LINE.test(r.stderr) ? { kind: "escaped" } : { kind: "error" };
    default:
      return { kind: "error" };
  }
}

let developerBin: string | null | undefined;

/**
 * macOS only: the active developer directory's `usr/bin` (Xcode or the Command Line Tools), where
 * the `/usr/bin/git`, `make`, `clang`… shims forward every call. Inside the sandbox a shim cannot
 * write its lookup cache, so each call re-runs the Xcode lookup: 1.37 s per `git` call against
 * 0.05 s for the real binary, measured on a Mac with Xcode selected. Putting this directory first
 * on PATH runs the same tools the shims would, without the lookup. Resolved once per process from
 * `xcode-select -p`; undefined elsewhere, or when it does not hold an executable `git`.
 */
export function macDeveloperBin(): string | undefined {
  if (developerBin !== undefined) return developerBin ?? undefined;
  developerBin = null;
  if (process.platform !== "darwin") return undefined;
  try {
    const dir = execFileSync("/usr/bin/xcode-select", ["-p"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const bin = join(dir, "usr", "bin");
    if (isAbsolute(dir) && !dir.includes("\n")) {
      accessSync(join(bin, "git"), constants.X_OK);
      developerBin = bin;
    }
  } catch {
    // No developer tools: the shims (or whatever PATH holds) are used as before.
  }
  return developerBin ?? undefined;
}

/** `bin` first on `path`, once. */
export function withDeveloperBin(path: string | undefined, bin: string): string {
  const rest = (path ?? "").split(delimiter).filter((p) => p !== "" && p !== bin);
  return [bin, ...rest].join(delimiter);
}
