/**
 * `hypen run wasm`'s hypen-runtime resolution (src/runtime.ts): target
 * mapping, asset names, cache layout, SHA256SUMS verification and the
 * resolution order, with the downloader stubbed — no network here. The
 * archives are real .tar.gz files made with `tar`, so extraction is the
 * real code path. The last block drives the CLI with a fake runtime.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import {
  RUNTIME_BIN_ENV,
  RuntimeSetupError,
  type RuntimeDeps,
  ensurePrivateDir,
  extractArchive,
  findOnPath,
  parseRuntimeVersion,
  parseSha256Sums,
  resolveRuntime,
  runtimeArgs,
  runtimeAssetName,
  runtimeAssetUrl,
  runtimeCacheLayout,
  runtimeTarget,
  verifyChecksum,
  wasmBuildIsStale,
} from "../src/runtime.js";

const VERSION = "1.2.3";
const TARGET = "x86_64-unknown-linux-gnu";
const ASSET = `hypen-runtime-${VERSION}-${TARGET}.tar.gz`;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hypen-runtime-test-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function executable(path: string, body = "#!/bin/sh\necho hypen-runtime\n"): string {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** A release directory as runtime-binaries.yml lays it out: archive + SHA256SUMS. */
function makeRelease(opts: { sums?: (archiveSha: string) => string; layout?: "dir" | "flat" } = {}): string {
  const release = join(tmp, "release");
  const stem = `hypen-runtime-${VERSION}-${TARGET}`;
  const work = join(tmp, "pack");
  const inner = opts.layout === "flat" ? work : join(work, stem);
  mkdirSync(inner, { recursive: true });
  mkdirSync(release, { recursive: true });
  executable(join(inner, "hypen-runtime"), "#!/bin/sh\necho released\n");
  writeFileSync(join(inner, "LICENSE"), "MIT\n");
  const args = opts.layout === "flat" ? ["hypen-runtime", "LICENSE"] : [stem];
  const tar = Bun.spawnSync(["tar", "-czf", join(release, ASSET), "-C", work, ...args]);
  expect(tar.exitCode).toBe(0);
  const archiveSha = sha(readFileSync(join(release, ASSET)));
  const sums = opts.sums ? opts.sums(archiveSha) : `${archiveSha}  ${ASSET}\n${"0".repeat(64)}  other.zip\n`;
  writeFileSync(join(release, "SHA256SUMS"), sums);
  return release;
}

interface Recorder {
  deps: RuntimeDeps;
  urls: string[];
  probed: string[];
  logs: string[];
}

/** Deps whose downloader copies from `release` (or answers 404 / errors). */
function deps(overrides: Partial<RuntimeDeps> & { release?: string; offline?: boolean } = {}): Recorder {
  const rec: Recorder = { urls: [], probed: [], logs: [], deps: undefined as unknown as RuntimeDeps };
  const { release, offline, ...rest } = overrides;
  rec.deps = {
    env: { PATH: "" },
    platform: "linux",
    arch: "x64",
    version: VERSION,
    cacheRoot: join(tmp, "cache"),
    probeVersion: async (bin) => {
      rec.probed.push(bin);
      return null;
    },
    download: async (url, dest) => {
      rec.urls.push(url);
      if (offline) return { ok: false, error: "getaddrinfo ENOTFOUND github.com" };
      const file = url.split("/").pop()!;
      if (!release || !existsSync(join(release, file))) return { ok: false, status: 404 };
      writeFileSync(dest, readFileSync(join(release, file)));
      return { ok: true, status: 200 };
    },
    extract: extractArchive,
    log: (line) => rec.logs.push(line),
    ...rest,
  };
  return rec;
}

async function setupError(promise: Promise<unknown>): Promise<RuntimeSetupError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof RuntimeSetupError) return e;
    throw e;
  }
  throw new Error("expected a RuntimeSetupError");
}

describe("target mapping and asset names", () => {
  test("every prebuilt target, and null elsewhere", () => {
    expect(runtimeTarget("linux", "x64")).toBe("x86_64-unknown-linux-gnu");
    expect(runtimeTarget("linux", "arm64")).toBe("aarch64-unknown-linux-gnu");
    expect(runtimeTarget("darwin", "arm64")).toBe("aarch64-apple-darwin");
    expect(runtimeTarget("darwin", "x64")).toBe("x86_64-apple-darwin");
    expect(runtimeTarget("win32", "x64")).toBe("x86_64-pc-windows-msvc");
    for (const [platform, arch] of [["win32", "arm64"], ["linux", "ia32"], ["freebsd", "x64"], ["linux", "riscv64"]] as const) {
      expect(runtimeTarget(platform as NodeJS.Platform, arch)).toBeNull();
    }
  });

  test("archives are .tar.gz, .zip on Windows, under the release's tag", () => {
    expect(runtimeAssetName("0.6.7", "aarch64-apple-darwin")).toBe("hypen-runtime-0.6.7-aarch64-apple-darwin.tar.gz");
    expect(runtimeAssetName("0.6.7", "x86_64-pc-windows-msvc")).toBe("hypen-runtime-0.6.7-x86_64-pc-windows-msvc.zip");
    expect(runtimeAssetUrl("0.6.7", "SHA256SUMS")).toBe(
      "https://github.com/hypen-lang/hypen/releases/download/v0.6.7/SHA256SUMS"
    );
  });

  test("the cache is keyed by version and target", () => {
    const layout = runtimeCacheLayout("0.6.7", TARGET, "/c", "linux");
    expect(layout).toEqual({
      dir: join("/c", "0.6.7", TARGET),
      binary: join("/c", "0.6.7", TARGET, "hypen-runtime"),
      record: join("/c", "0.6.7", TARGET, "hypen-runtime.json"),
    });
    expect(runtimeCacheLayout("0.6.7", "x86_64-pc-windows-msvc", "/c", "win32").binary).toEndWith("hypen-runtime.exe");
  });
});

describe("SHA256SUMS", () => {
  test("parses sha256sum's text and binary forms, ignoring junk", () => {
    const a = "a".repeat(64);
    const b = "B".repeat(64);
    const sums = parseSha256Sums(`${a}  one.tar.gz\r\n${b} *two.zip\nnot a line\n${"c".repeat(63)}  short\n`);
    expect([...sums]).toEqual([
      ["one.tar.gz", a],
      ["two.zip", "b".repeat(64)],
    ]);
  });

  test("good, bad and missing entries", () => {
    const file = join(tmp, "x.tar.gz");
    writeFileSync(file, "bytes");
    const good = sha("bytes");
    expect(verifyChecksum(file, "x.tar.gz", `${good}  x.tar.gz\n`)).toEqual({ ok: true, sha256: good });
    expect(verifyChecksum(file, "x.tar.gz", `${"0".repeat(64)}  x.tar.gz\n`)).toEqual({
      ok: false,
      reason: "mismatch",
      asset: "x.tar.gz",
      expected: "0".repeat(64),
      actual: good,
    });
    expect(verifyChecksum(file, "x.tar.gz", `${good}  y.tar.gz\n`)).toEqual({ ok: false, reason: "missing", asset: "x.tar.gz" });
  });

  test("--version's first line is the version", () => {
    expect(parseRuntimeVersion("hypen-runtime 0.6.7 — drive a hypen:module .wasm\nUsage:")).toBe("0.6.7");
    expect(parseRuntimeVersion("hypen-runtime v1.0.0-rc.1\n")).toBe("1.0.0-rc.1");
    expect(parseRuntimeVersion("error: unknown flag: --version")).toBeNull();
    expect(parseRuntimeVersion("hypen-runtime — drive a hypen:module .wasm")).toBeNull();
  });
});

describe("resolution order", () => {
  test("--runner wins over everything, then $HYPEN_RUNTIME_BIN", async () => {
    const flag = executable(join(tmp, "flag-runtime"));
    const env = executable(join(tmp, "env-runtime"));
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    executable(join(bin, "hypen-runtime"));
    const rec = deps({ env: { PATH: bin, [RUNTIME_BIN_ENV]: env } });
    expect(await resolveRuntime({ runner: flag }, rec.deps)).toEqual({ binary: flag, source: "flag" });
    expect(await resolveRuntime({}, rec.deps)).toEqual({ binary: env, source: "env" });
    expect(rec.probed).toEqual([]);
    expect(rec.urls).toEqual([]);
  });

  test("an explicit path that is not a file is an error, not a fallback", async () => {
    const rec = deps({ release: makeRelease() });
    const e = await setupError(resolveRuntime({ runner: join(tmp, "nope") }, rec.deps));
    expect(e.code).toBe("RUNNER_NOT_FOUND");
    expect(e.message).toContain("--runner");
    const e2 = await setupError(resolveRuntime({}, deps({ env: { [RUNTIME_BIN_ENV]: tmp } }).deps));
    expect(e2.code).toBe("RUNNER_NOT_FOUND");
    expect(e2.message).toContain(`$${RUNTIME_BIN_ENV}`);
    expect(rec.urls).toEqual([]);
  });

  test("PATH is used only when its --version is the CLI's", async () => {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const onPath = executable(join(bin, "hypen-runtime"));
    expect(findOnPath("hypen-runtime", { PATH: `${join(tmp, "missing")}:${bin}` }, "linux")).toBe(onPath);

    const match = deps({ env: { PATH: bin }, probeVersion: async () => VERSION });
    expect(await resolveRuntime({}, match.deps)).toEqual({ binary: onPath, source: "path" });
    expect(match.urls).toEqual([]);

    const other = deps({ env: { PATH: bin }, probeVersion: async () => "0.0.1", release: makeRelease() });
    const resolved = await resolveRuntime({}, other.deps);
    expect(resolved.source).toBe("download");
    expect(other.logs.join("\n")).toContain("version 0.0.1, this CLI needs 1.2.3");
  });

  test("downloads, verifies, caches; the next run uses the cache", async () => {
    const release = makeRelease();
    const first = deps({ release });
    const resolved = await resolveRuntime({}, first.deps);
    const layout = runtimeCacheLayout(VERSION, TARGET, join(tmp, "cache"), "linux");
    expect(resolved).toEqual({ binary: layout.binary, source: "download" });
    expect(first.urls).toEqual([runtimeAssetUrl(VERSION, "SHA256SUMS"), runtimeAssetUrl(VERSION, ASSET)]);
    expect(readFileSync(layout.binary, "utf8")).toContain("released");
    expect(statSync(layout.binary).mode & 0o111).not.toBe(0);
    const record = JSON.parse(readFileSync(layout.record, "utf8"));
    expect(record).toMatchObject({ version: VERSION, target: TARGET, asset: ASSET, binarySha256: sha(readFileSync(layout.binary)) });
    // Nothing else is left beside the version directory (no staging dirs).
    expect(Bun.spawnSync(["ls", join(tmp, "cache", VERSION)]).stdout.toString().trim()).toBe(TARGET);

    const second = deps({ release });
    expect(await resolveRuntime({}, second.deps)).toEqual({ binary: layout.binary, source: "cache" });
    expect(second.urls).toEqual([]);
  });

  test("a flat archive (binary at the top level) also installs", async () => {
    const rec = deps({ release: makeRelease({ layout: "flat" }) });
    expect((await resolveRuntime({}, rec.deps)).source).toBe("download");
  });

  test("a cached binary that changed since it was verified is downloaded again", async () => {
    const release = makeRelease();
    const layout = runtimeCacheLayout(VERSION, TARGET, join(tmp, "cache"), "linux");
    await resolveRuntime({}, deps({ release }).deps);
    writeFileSync(layout.binary, "#!/bin/sh\necho tampered\n");
    const again = deps({ release });
    expect((await resolveRuntime({}, again.deps)).source).toBe("download");
    expect(readFileSync(layout.binary, "utf8")).toContain("released");
  });

  test("a binary in the cache without a record is not trusted", async () => {
    const layout = runtimeCacheLayout(VERSION, TARGET, join(tmp, "cache"), "linux");
    mkdirSync(layout.dir, { recursive: true });
    executable(layout.binary, "#!/bin/sh\necho planted\n");
    const rec = deps({ release: makeRelease() });
    expect((await resolveRuntime({}, rec.deps)).source).toBe("download");
    expect(readFileSync(layout.binary, "utf8")).toContain("released");
  });

  test("a checksum mismatch refuses and caches nothing", async () => {
    const rec = deps({ release: makeRelease({ sums: () => `${"f".repeat(64)}  ${ASSET}\n` }) });
    const e = await setupError(resolveRuntime({}, rec.deps));
    expect(e.code).toBe("CHECKSUM_MISMATCH");
    expect(e.message).toContain("refusing to run it");
    expect(existsSync(join(tmp, "cache", VERSION, TARGET))).toBe(false);
    expect(Bun.spawnSync(["ls", join(tmp, "cache", VERSION)]).stdout.toString().trim()).toBe("");
  });

  test("an archive SHA256SUMS does not list refuses", async () => {
    const rec = deps({ release: makeRelease({ sums: () => `${"0".repeat(64)}  something-else.tar.gz\n` }) });
    const e = await setupError(resolveRuntime({}, rec.deps));
    expect(e.code).toBe("CHECKSUM_MISSING");
    expect(existsSync(join(tmp, "cache", VERSION, TARGET))).toBe(false);
  });

  test("no SHA256SUMS on the release: nothing is downloaded beyond it", async () => {
    const release = makeRelease();
    rmSync(join(release, "SHA256SUMS"));
    const rec = deps({ release });
    const e = await setupError(resolveRuntime({}, rec.deps));
    expect(e.code).toBe("DOWNLOAD_FAILED");
    expect(e.message).toContain("release v1.2.3 has no SHA256SUMS (HTTP 404)");
    expect(rec.urls).toEqual([runtimeAssetUrl(VERSION, "SHA256SUMS")]);
  });

  test("offline: a clear error with the manual download and the source build", async () => {
    const e = await setupError(resolveRuntime({}, deps({ offline: true }).deps));
    expect(e.code).toBe("DOWNLOAD_FAILED");
    expect(e.message).toContain("offline?");
    expect(e.hint).toContain("releases/tag/v1.2.3");
    expect(e.hint).toContain("--features runtime-bin --bin hypen-runtime");
  });

  test("an unsupported host names the build-from-source command and downloads nothing", async () => {
    const rec = deps({ platform: "freebsd", arch: "x64", release: makeRelease() });
    const e = await setupError(resolveRuntime({}, rec.deps));
    expect(e.code).toBe("UNSUPPORTED_TARGET");
    expect(e.message).toContain("freebsd/x64");
    expect(e.hint).toContain("cargo build --release --locked -p hypen-engine --features runtime-bin --bin hypen-runtime");
    expect(rec.urls).toEqual([]);
  });
});

describe("running", () => {
  test("the compile cache is created private, and an existing one tightened", () => {
    const dir = join(tmp, "a", "cache");
    ensurePrivateDir(dir, "linux");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const loose = join(tmp, "loose");
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o777);
    ensurePrivateDir(loose, "linux");
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  test("runtime arguments", () => {
    expect(runtimeArgs({ app: "/p/app.json", port: 3000, cacheDir: "/c" })).toEqual([
      "--app", "/p/app.json", "--serve", "3000", "--cache-dir", "/c",
    ]);
    expect(runtimeArgs({ app: "a", port: 1, cacheDir: "c", dataDir: "d" })).toContain("--data-dir");
  });

  test("a build is stale when missing or older than a source; skipped dirs do not count", () => {
    const app = join(tmp, "dist", "wasm", "app.json");
    const src = join(tmp, "src");
    mkdirSync(join(src, "node_modules"), { recursive: true });
    writeFileSync(join(src, "App.ts"), "");
    expect(wasmBuildIsStale(app, [src])).toBe(true);
    mkdirSync(join(tmp, "dist", "wasm"), { recursive: true });
    writeFileSync(app, "{}");
    const now = Date.now() / 1000;
    utimesSync(join(src, "App.ts"), now - 100, now - 100);
    utimesSync(app, now - 50, now - 50);
    expect(wasmBuildIsStale(app, [src, join(tmp, "missing.json")])).toBe(false);
    writeFileSync(join(src, "node_modules", "dep.js"), "");
    expect(wasmBuildIsStale(app, [src], new Set(["node_modules"]))).toBe(false);
    utimesSync(join(src, "App.ts"), now, now);
    expect(wasmBuildIsStale(app, [src], new Set(["node_modules"]))).toBe(true);
  });
});

describe("hypen run wasm", () => {
  const CLI = join(import.meta.dir, "..", "bin", "hypen.ts");

  async function hypen(args: string[], env: Record<string, string> = {}, cwd = tmp) {
    const proc = Bun.spawn({
      cmd: ["bun", CLI, ...args],
      cwd,
      env: { ...process.env, HOME: join(tmp, "home"), HYPEN_NO_ONBOARDING: "1", NO_COLOR: "1", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err };
  }

  test("execs the runner with the app, port, data dir and a private compile cache", async () => {
    const app = join(tmp, "app.json");
    writeFileSync(app, "{}");
    const argsFile = join(tmp, "args.txt");
    const fake = executable(join(tmp, "fake-runtime"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexit 7\n`);
    const { code, out } = await hypen(["run", "wasm", "--app", app, "--runner", fake, "--port", "4321", "--data-dir", "data"]);
    expect(code).toBe(7);
    expect(out).toContain("(--runner)");
    expect(out).toContain("http://127.0.0.1:4321/");
    const cache = join(tmp, "home", ".hypen", "runtime-cache");
    expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual([
      "--app", app, "--serve", "4321", "--cache-dir", cache, "--data-dir", join(tmp, "data"),
    ]);
    expect(statSync(cache).mode & 0o777).toBe(0o700);
  });

  test("$HYPEN_RUNTIME_BIN, and --cache-dir passes through as given", async () => {
    const app = join(tmp, "app.json");
    writeFileSync(app, "{}");
    const argsFile = join(tmp, "args.txt");
    const fake = executable(join(tmp, "fake-runtime"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`);
    const { code, out } = await hypen(["run", "wasm", "--app", app, "--cache-dir", "cc"], { [RUNTIME_BIN_ENV]: fake });
    expect(code).toBe(0);
    expect(out).toContain(`($${RUNTIME_BIN_ENV})`);
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    expect(args.slice(args.indexOf("--cache-dir"), args.indexOf("--cache-dir") + 2)).toEqual(["--cache-dir", join(tmp, "cc")]);
    expect(args).toContain("3000");
  });

  test("a missing --runner and a missing --app are errors", async () => {
    const app = join(tmp, "app.json");
    writeFileSync(app, "{}");
    const runner = await hypen(["run", "wasm", "--app", app, "--runner", join(tmp, "nope")]);
    expect(runner.code).toBe(1);
    expect(runner.out).toMatch(/code:\s+RUNNER_NOT_FOUND/);
    expect(runner.out).toContain("Hint:");
    const missing = await hypen(["run", "wasm", "--app", join(tmp, "none.json"), "--runner", app]);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("no such file");
    const noBuild = await hypen(["run", "wasm", "--no-build", "--runner", app]);
    expect(noBuild.code).toBe(1);
    expect(noBuild.out).toContain("Drop --no-build");
  });

  test("hypen run --help documents wasm", async () => {
    const { code, out } = await hypen(["run", "--help"]);
    expect(code).toBe(0);
    for (const text of ["wasm", "--app", "--data-dir", "--cache-dir", "$HYPEN_RUNTIME_BIN", "SHA256SUMS", "--features runtime-bin"]) {
      expect(out).toContain(text);
    }
  });
});
