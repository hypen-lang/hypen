/**
 * `hypen run wasm` — run a `hypen build --target wasm` app with the native
 * `hypen-runtime`, fetched and cached like the desktop runner.
 *
 * The binary comes from, in order:
 *
 *   1. `--runner <path>`
 *   2. `$HYPEN_RUNTIME_BIN`
 *   3. a `hypen-runtime` on PATH whose `--version` is this CLI's version
 *   4. the cached download for this CLI's version and the host target
 *      (`~/.hypen/runners/hypen-runtime/<version>/<target>/`), downloaded
 *      from the matching GitHub release on first use and checked against
 *      that release's SHA256SUMS before it is ever run.
 *
 * The download reuses the desktop runner's machinery in `run.ts`
 * (`fetchToFile`'s `.part` writes, `exec(["tar", …])` extraction, the
 * `~/.hypen/runners/` cache, `desktopTarget`). Assets are produced by
 * `.github/workflows/runtime-binaries.yml`; the names and archive layout
 * here are that workflow's contract.
 *
 * Everything that touches the network, a subprocess or the clock is a
 * parameter (`RuntimeDeps`), so resolution is unit-tested without either.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { createHash } from "crypto";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "path";
import { homedir } from "os";
import { spawn } from "child_process";
import { type DownloadResult, RUNNERS_DIR, desktopTarget, exec, fetchToFile, tildify } from "./run.js";
import { boldYellow, dim } from "./colors.js";

/** Env var naming a hypen-runtime binary to use (after `--runner`). */
export const RUNTIME_BIN_ENV = "HYPEN_RUNTIME_BIN";

/** Where runtime-binaries.yml attaches the archives: `<base>/v<version>/<asset>`. */
export const RUNTIME_RELEASE_BASE = "https://github.com/hypen-lang/hypen/releases/download";

/** The checksum file attached next to the archives. */
export const SUMS_FILE = "SHA256SUMS";

/** Cache of downloaded runtimes: `<root>/<version>/<target>/`. */
export const RUNTIME_CACHE_ROOT = join(RUNNERS_DIR, "hypen-runtime");

/** Default `--cache-dir` (compiled modules), private to the user. */
export const RUNTIME_COMPILE_CACHE = join(homedir(), ".hypen", "runtime-cache");

/** How to build hypen-runtime when there is nothing to download. */
export const BUILD_FROM_SOURCE =
  "cargo build --release --locked -p hypen-engine --features runtime-bin --bin hypen-runtime";

export function runtimeExe(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "hypen-runtime.exe" : "hypen-runtime";
}

/**
 * The Rust target a prebuilt hypen-runtime exists for on this machine, or
 * null. The desktop runner's targets plus Linux aarch64.
 */
export function runtimeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-gnu";
  return desktopTarget(platform, arch);
}

/** `hypen-runtime-<version>-<target>`: the archive's stem and its top directory. */
export function runtimeAssetStem(version: string, target: string): string {
  return `hypen-runtime-${version}-${target}`;
}

export function runtimeAssetName(version: string, target: string): string {
  return `${runtimeAssetStem(version, target)}${target.includes("windows") ? ".zip" : ".tar.gz"}`;
}

export function runtimeAssetUrl(version: string, file: string): string {
  return `${RUNTIME_RELEASE_BASE}/v${version}/${file}`;
}

export interface RuntimeCacheLayout {
  /** `<root>/<version>/<target>` */
  dir: string;
  /** The binary inside `dir`. */
  binary: string;
  /** `hypen-runtime.json`: what was downloaded and the binary's SHA-256. */
  record: string;
}

export function runtimeCacheLayout(
  version: string,
  target: string,
  root: string = RUNTIME_CACHE_ROOT,
  platform: NodeJS.Platform = process.platform
): RuntimeCacheLayout {
  const dir = join(root, version, target);
  return { dir, binary: join(dir, runtimeExe(platform)), record: join(dir, "hypen-runtime.json") };
}

// ─── Checksums ────────────────────────────────────────────

/** `sha256sum` output (`<hex>  <name>`, `<hex> *<name>`) → name → hex. */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (m) sums.set(m[2]!.trim(), m[1]!.toLowerCase());
  }
  return sums;
}

export function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export type ChecksumCheck =
  | { ok: true; sha256: string }
  | { ok: false; reason: "missing"; asset: string }
  | { ok: false; reason: "mismatch"; asset: string; expected: string; actual: string };

/** Is `file` the `asset` that `sumsText` lists? A missing entry is a failure. */
export function verifyChecksum(file: string, asset: string, sumsText: string): ChecksumCheck {
  const expected = parseSha256Sums(sumsText).get(asset);
  if (!expected) return { ok: false, reason: "missing", asset };
  const actual = sha256OfFile(file);
  if (actual !== expected) return { ok: false, reason: "mismatch", asset, expected, actual };
  return { ok: true, sha256: actual };
}

// ─── Errors ───────────────────────────────────────────────

export type RuntimeSetupCode =
  | "RUNNER_NOT_FOUND"
  | "UNSUPPORTED_TARGET"
  | "DOWNLOAD_FAILED"
  | "CHECKSUM_MISSING"
  | "CHECKSUM_MISMATCH"
  | "EXTRACT_FAILED"
  | "CACHE_DIR_UNSAFE";

/** A user-fixable failure setting up hypen-runtime: message, code, hint. */
export class RuntimeSetupError extends Error {
  constructor(
    readonly code: RuntimeSetupCode,
    message: string,
    readonly hint: string
  ) {
    super(message);
    this.name = "RuntimeSetupError";
  }
}

export function formatRuntimeSetupError(e: RuntimeSetupError): string {
  return [
    `  ${boldYellow("Error:")} ${e.message}`,
    `    code:  ${e.code}`,
    "",
    e.hint
      .split("\n")
      .map((l, i) => (i === 0 ? `  Hint: ${l}` : `  ${l}`))
      .join("\n"),
  ].join("\n");
}

function fallbackHint(intro: string): string {
  return [
    intro,
    "Build hypen-runtime from source (needs Rust) and point hypen at it:",
    "  git clone https://github.com/hypen-lang/hypen.git && cd hypen",
    `  ${BUILD_FROM_SOURCE}`,
    `  hypen run wasm --runner ./target/release/${runtimeExe()}   (or set ${RUNTIME_BIN_ENV})`,
  ].join("\n");
}

// ─── Resolution ───────────────────────────────────────────

export type RuntimeSource = "flag" | "env" | "path" | "cache" | "download";

export interface ResolvedRuntime {
  binary: string;
  source: RuntimeSource;
}

export interface RuntimeDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  /** The CLI's own version: the release to download, the version PATH must match. */
  version: string;
  /** Root of the download cache (default `~/.hypen/runners/hypen-runtime`). */
  cacheRoot: string;
  /** `<bin> --version` → its version, or null when it has none / fails. */
  probeVersion: (binary: string) => Promise<string | null>;
  download: (url: string, dest: string) => Promise<DownloadResult>;
  /** Unpack `archive` (.tar.gz or .zip) into the existing directory `dest`. */
  extract: (archive: string, dest: string) => Promise<{ ok: boolean; error?: string }>;
  log: (line: string) => void;
}

/** `hypen-runtime 0.6.7 — …` (the first line of `--version`) → `0.6.7`. */
export function parseRuntimeVersion(output: string): string | null {
  const first = output.split(/\r?\n/, 1)[0] ?? "";
  return /^hypen-runtime v?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)(\s|$)/.exec(first.trim())?.[1] ?? null;
}

async function probeRuntimeVersion(binary: string): Promise<string | null> {
  try {
    const { stdout, exitCode } = await exec([binary, "--version"]);
    return exitCode === 0 ? parseRuntimeVersion(stdout) : null;
  } catch {
    return null;
  }
}

/** tar extracts .tar.gz everywhere and .zip with bsdtar (macOS, Windows 10+). */
export async function extractArchive(archive: string, dest: string): Promise<{ ok: boolean; error?: string }> {
  const flags = archive.endsWith(".zip") ? "-xf" : "-xzf";
  const { exitCode, stderr } = await exec(["tar", flags, archive, "-C", dest]);
  return exitCode === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `tar exited ${exitCode}` };
}

export function defaultRuntimeDeps(version: string): RuntimeDeps {
  return {
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    version,
    cacheRoot: RUNTIME_CACHE_ROOT,
    probeVersion: probeRuntimeVersion,
    download: fetchToFile,
    extract: extractArchive,
    log: (line) => console.log(line),
  };
}

function expandPath(raw: string): string {
  const expanded = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
  return isAbsolute(expanded) ? expanded : resolvePath(expanded);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The first `name` (with PATHEXT on Windows) in `$PATH`, or null. */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const path = env.PATH ?? env.Path ?? "";
  const sep = platform === "win32" ? ";" : delimiter;
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of path.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

interface CacheRecord {
  version: string;
  target: string;
  asset: string;
  archiveSha256: string;
  binarySha256: string;
}

/** The cached binary when it is there and still the bytes that were verified. */
function cachedRuntime(layout: RuntimeCacheLayout): string | null {
  if (!isFile(layout.binary)) return null;
  try {
    const record = JSON.parse(readFileSync(layout.record, "utf8")) as Partial<CacheRecord>;
    if (record.binarySha256 && record.binarySha256 === sha256OfFile(layout.binary)) return layout.binary;
  } catch {
    // no record, or not JSON: not a verified download
  }
  return null;
}

/** Find the binary in an extracted archive: `<stem>/<exe>`, else `<exe>`. */
function findExtracted(dir: string, stem: string, exe: string): string | null {
  for (const candidate of [join(dir, stem, exe), join(dir, exe)]) {
    if (isFile(candidate)) return candidate;
  }
  for (const entry of readdirSync(dir)) {
    const candidate = join(dir, entry, exe);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Download the release's archive + SHA256SUMS into a scratch directory,
 * verify, extract, and install the binary into the cache. Nothing is left
 * in the cache unless the archive matched its checksum.
 */
async function downloadRuntime(target: string, layout: RuntimeCacheLayout, deps: RuntimeDeps): Promise<string> {
  const { version } = deps;
  const asset = runtimeAssetName(version, target);
  const stage = `${layout.dir}.download-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    const releasePage = `https://github.com/hypen-lang/hypen/releases/tag/v${version}`;
    const fetchOne = async (file: string): Promise<string> => {
      const url = runtimeAssetUrl(version, file);
      const dest = join(stage, file);
      const result = await deps.download(url, dest);
      if (result.ok) return dest;
      const why =
        result.status === 404
          ? `release v${version} has no ${file} (HTTP 404)`
          : result.status !== undefined
            ? `downloading ${file} failed (HTTP ${result.status})`
            : `downloading ${file} failed (${result.error}); offline?`;
      throw new RuntimeSetupError(
        "DOWNLOAD_FAILED",
        `no prebuilt hypen-runtime ${version} for ${target}: ${why}.`,
        fallbackHint(`Download it by hand from ${releasePage} (check it against ${SUMS_FILE}), or:`)
      );
    };

    deps.log(`  ${dim("Downloading hypen-runtime")} ${version} ${dim(`(${target})`)}`);
    deps.log(`  ${dim("From:")} ${runtimeAssetUrl(version, asset)}`);
    const sums = readFileSync(await fetchOne(SUMS_FILE), "utf8");
    const archive = await fetchOne(asset);

    const check = verifyChecksum(archive, asset, sums);
    if (!check.ok) {
      if (check.reason === "missing") {
        throw new RuntimeSetupError(
          "CHECKSUM_MISSING",
          `${SUMS_FILE} of release v${version} does not list ${asset}; refusing to run it.`,
          fallbackHint("The release is incomplete. Try again later, or:")
        );
      }
      throw new RuntimeSetupError(
        "CHECKSUM_MISMATCH",
        `${asset} does not match ${SUMS_FILE} (expected ${check.expected}, got ${check.actual}); refusing to run it.`,
        fallbackHint("The download is corrupt or not the released file. Run `hypen run wasm --clean` to retry, or:")
      );
    }
    deps.log(`  ${dim("SHA-256 verified against")} ${SUMS_FILE}`);

    const unpacked = join(stage, "unpacked");
    mkdirSync(unpacked);
    const extracted = await deps.extract(archive, unpacked);
    const exe = runtimeExe(deps.platform);
    const found = extracted.ok ? findExtracted(unpacked, runtimeAssetStem(version, target), exe) : null;
    if (!found) {
      throw new RuntimeSetupError(
        "EXTRACT_FAILED",
        extracted.ok ? `${asset} does not contain ${exe}.` : `could not unpack ${asset}: ${extracted.error}`,
        fallbackHint("Run `hypen run wasm --clean` to retry, or:")
      );
    }

    mkdirSync(layout.dir, { recursive: true });
    copyFileSync(found, layout.binary);
    if (deps.platform !== "win32") chmodSync(layout.binary, 0o755);
    const record: CacheRecord = {
      version,
      target,
      asset,
      archiveSha256: check.sha256,
      binarySha256: sha256OfFile(layout.binary),
    };
    writeFileSync(layout.record, JSON.stringify(record, null, 2) + "\n");
    return layout.binary;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Pick the hypen-runtime to run (see the file comment for the order).
 * Throws `RuntimeSetupError` when there is none.
 */
export async function resolveRuntime(
  options: { runner?: string },
  deps: RuntimeDeps
): Promise<ResolvedRuntime> {
  const explicit: Array<[RuntimeSource, string | undefined, string]> = [
    ["flag", options.runner?.trim(), "--runner"],
    ["env", deps.env[RUNTIME_BIN_ENV]?.trim(), `$${RUNTIME_BIN_ENV}`],
  ];
  for (const [source, raw, label] of explicit) {
    if (!raw) continue;
    const binary = expandPath(raw);
    if (!isFile(binary)) {
      throw new RuntimeSetupError(
        "RUNNER_NOT_FOUND",
        `${label} points at ${binary}, which is not a file.`,
        fallbackHint(`Pass the path of a hypen-runtime binary, or drop ${label} to use the prebuilt one.`)
      );
    }
    return { binary, source };
  }

  const onPath = findOnPath("hypen-runtime", deps.env, deps.platform);
  if (onPath) {
    const found = await deps.probeVersion(onPath);
    if (found === deps.version) return { binary: onPath, source: "path" };
    deps.log(
      `  ${dim(`Skipping ${onPath}: ${found ? `version ${found}` : "no --version"}, this CLI needs ${deps.version}.`)}`
    );
  }

  const target = runtimeTarget(deps.platform, deps.arch);
  if (!target) {
    throw new RuntimeSetupError(
      "UNSUPPORTED_TARGET",
      `no prebuilt hypen-runtime for ${deps.platform}/${deps.arch}.`,
      fallbackHint("Prebuilt binaries cover Linux x86_64/aarch64 (glibc), macOS arm64/x86_64 and Windows x86_64.")
    );
  }
  const layout = runtimeCacheLayout(deps.version, target, deps.cacheRoot, deps.platform);
  const cached = cachedRuntime(layout);
  if (cached) return { binary: cached, source: "cache" };
  // A binary without a matching record is a partial or altered install.
  rmSync(layout.dir, { recursive: true, force: true });
  return { binary: await downloadRuntime(target, layout, deps), source: "download" };
}

/** `hypen run wasm --clean`: forget every downloaded hypen-runtime. */
export function cleanRuntimeCache(root: string = RUNTIME_CACHE_ROOT): boolean {
  if (!existsSync(root)) return false;
  rmSync(root, { recursive: true, force: true });
  return true;
}

// ─── Running ──────────────────────────────────────────────

/**
 * Create `dir` (and missing parents) private to this user: hypen-runtime
 * executes what its `--cache-dir` holds and refuses a directory others can
 * write to. An existing directory is tightened to 0700.
 */
export function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    chmodSync(dir, 0o700);
    const mode = statSync(dir).mode & 0o777;
    if (mode & 0o077) {
      throw new RuntimeSetupError(
        "CACHE_DIR_UNSAFE",
        `${dir} is not private (mode ${mode.toString(8)}).`,
        `Make it private (chmod 700 ${dir}) or pass --cache-dir <dir> with a private directory.`
      );
    }
  }
  return dir;
}

export interface RuntimeRunOptions {
  app: string;
  port: number;
  dataDir?: string;
  cacheDir: string;
}

export function runtimeArgs(o: RuntimeRunOptions): string[] {
  const args = ["--app", o.app, "--serve", String(o.port), "--cache-dir", o.cacheDir];
  if (o.dataDir) args.push("--data-dir", o.dataDir);
  return args;
}

/**
 * The newest modification time under `paths` (files, or directories walked
 * recursively, skipping `skip` names), 0 when none exist.
 */
export function newestMtime(paths: string[], skip: Set<string> = new Set()): number {
  let newest = 0;
  const visit = (p: string): void => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) if (!skip.has(entry)) visit(join(p, entry));
    } else {
      newest = Math.max(newest, st.mtimeMs);
    }
  };
  for (const p of paths) visit(p);
  return newest;
}

/** Does `appJson` need a (re)build: missing, or older than any source? */
export function wasmBuildIsStale(appJson: string, sources: string[], skip: Set<string> = new Set()): boolean {
  if (!isFile(appJson)) return true;
  return newestMtime(sources, skip) > statSync(appJson).mtimeMs;
}

/** Run `binary args` in the foreground; resolves with its exit code. */
export function execRuntime(binary: string, args: string[]): Promise<number> {
  return new Promise((done) => {
    const child = spawn(binary, args, { stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => () => {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };
    process.on("SIGINT", forward("SIGINT"));
    process.on("SIGTERM", forward("SIGTERM"));
    child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
    child.on("error", (err) => {
      console.error(`\n  Error: could not start ${tildify(binary)}: ${err.message}\n`);
      done(1);
    });
  });
}
