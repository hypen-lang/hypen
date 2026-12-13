/**
 * Server-entry projects (hypen.json "entry" is a script): hypen.json's
 * hosted declarations are resolved by `hypen dev`, exported to the script
 * through HYPEN_HOSTED_MANIFEST, and the exact lines to consume them are
 * printed — by `hypen dev` and by `hypen add`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawn } from "bun";
import { RemoteServer, loadHostedManifest, wasmModule } from "@hypen-space/server";
import { addPackage, removePackage, scriptedPrompter } from "../src/build-wasm";
import {
  HOSTED_MANIFEST_ENV,
  HOSTED_SNIPPET,
  HOSTED_SNIPPET_SHORT,
  entryConsumesHosted,
  hostedInstructions,
  resolveHostedManifest,
  writeHostedManifest,
  type HostedManifest,
} from "../src/hosted-manifest";
import { projectServerFeatureIds } from "../src/server-compat";
import { countersPackage, fixture, haveFixtures, write, writePackage } from "./helpers/module-package";

const CLI = join(import.meta.dir, "..", "bin", "hypen.ts");
const skip = !haveFixtures("counter_module.wasm", "mirror_module.wasm");

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hypen-hosted-manifest-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const silent = () => scriptedPrompter([], false);

/** A server-entry app: `entry` is a script; the counters package is vendored. */
function serverApp(tag: string, entrySource: string): string {
  const dir = join(root, `${tag}-${n++}`);
  mkdirSync(dir, { recursive: true });
  write(join(dir, "package.json"), JSON.stringify({ name: tag, type: "module" }));
  write(join(dir, "hypen.json"), JSON.stringify({ entry: "./src/app.ts", port: 3000 }, null, 2) + "\n");
  write(join(dir, "src/app.ts"), entrySource);
  writePackage(join(dir, "vendor/counters"), countersPackage());
  return dir;
}

const wasmOf = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "hypen.json"), "utf8")).wasm;

describe.skipIf(skip)("the manifest", () => {
  test("nothing declared → nothing to export", async () => {
    const dir = serverApp("none", "");
    expect(await resolveHostedManifest(dir, undefined)).toBeNull();
    expect(await resolveHostedManifest(dir, { language: "ts" })).toBeNull();
  });

  test("modules are wasmModule() options under their installed names; people-facing names are the package's", async () => {
    const dir = serverApp("shape", "");
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    const resolved = await resolveHostedManifest(dir, {
      ...(wasmOf(dir) as object),
      modules: { Tally: { component: fixture("counter_module.wasm"), storage: ["cloud"] } },
    });
    const manifest = resolved!.manifest;
    expect(manifest.hypenHosted).toBe(1);
    expect(manifest.modules.map((m) => [m.name, m.label])).toEqual([
      ["Tally", undefined],
      ["Mirror", undefined],
      ["AcmeCounters__Counter", "Counter"],
    ]);
    const mirror = manifest.modules[1]!;
    expect(mirror.component).toBe(join(dir, "vendor/counters/Mirror.wasm"));
    expect(mirror.ui).toContain("AcmeCounters__Counter {}");
    expect(mirror.grants).toEqual({ reads: ["Counter"], dispatches: ["Counter"], storage: [], http: false, aliases: { counter: "acmecounters__counter" } });
    expect(mirror.grantsAt).toBe(`hypen.json wasm.packages["./vendor/counters"].grants.Mirror`);
    expect(manifest.components.map((c) => c.name)).toEqual(["AcmeCounters__Stamp"]);
    expect(manifest.packages).toEqual([{ from: "./vendor/counters", name: "@acme/counters", version: "1.2.0", origin: "installed", exports: ["Mirror"] }]);

    const file = writeHostedManifest(dir, manifest);
    expect(file).toBe(join(dir, ".hypen/hosted.json"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(manifest);
  });

  test("the printed snippet works with today's @hypen-space/server: wasmModule(m) + components()", async () => {
    const dir = serverApp("consume", "");
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    const file = writeHostedManifest(dir, (await resolveHostedManifest(dir, wasmOf(dir)))!.manifest);
    // What the snippet does, verbatim.
    const hosted = JSON.parse(readFileSync(file, "utf8")) as HostedManifest;
    const server = new RemoteServer()
      .module("App", { actions: [], stateKeys: [], initialState: {}, handlers: { onAction: new Map() } } as never)
      .ui(`module App {\n  Column {\n    Mirror {}\n  }\n}`);
    server.wasmModules(hosted.modules.map((m) => wasmModule(m))).components(hosted.components);
    expect(server.hostedModuleNames).toEqual(["Mirror", "AcmeCounters__Counter"]);
    await server.prepare();
    server.stop();
    expect(HOSTED_SNIPPET.join("\n")).toContain("server.wasmModules(hosted.modules.map((m) => wasmModule(m))).components(hosted.components);");
  });

  test("the short snippet (a server with loadHostedManifest) registers the same", async () => {
    const dir = serverApp("consume-short", "");
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    const file = writeHostedManifest(dir, (await resolveHostedManifest(dir, wasmOf(dir)))!.manifest);
    const before = process.env[HOSTED_MANIFEST_ENV];
    process.env[HOSTED_MANIFEST_ENV] = file;
    try {
      const server = new RemoteServer()
        .module("App", { actions: [], stateKeys: [], initialState: {}, handlers: { onAction: new Map() } } as never)
        .ui(`module App {\n  Column {\n    Mirror {}\n  }\n}`);
      // What the snippet does, verbatim.
      const hosted = loadHostedManifest();
      server.wasmModules(hosted.modules).components(hosted.components);
      expect(server.hostedModuleNames).toEqual(["Mirror", "AcmeCounters__Counter"]);
      await server.prepare();
      server.stop();
    } finally {
      if (before === undefined) delete process.env[HOSTED_MANIFEST_ENV];
      else process.env[HOSTED_MANIFEST_ENV] = before;
    }
    expect(HOSTED_SNIPPET_SHORT.join("\n")).toContain("const hosted = loadHostedManifest();");
    expect(HOSTED_SNIPPET_SHORT.join("\n")).toContain("server.wasmModules(hosted.modules).components(hosted.components);");
  });

  test("an unreviewed package is an error, not an empty manifest", async () => {
    const dir = serverApp("unreviewed", "");
    await expect(resolveHostedManifest(dir, { packages: { "./vendor/counters": {} } })).rejects.toMatchObject({ code: "NOT_RECORDED" });
  });
});

describe("what the author is told", () => {
  test("an entry that reads the variable gets one quiet line; any other gets the snippet", () => {
    const dir = mkdtempSync(join(tmpdir(), "hypen-entry-"));
    try {
      const entry = join(dir, "app.ts");
      writeFileSync(entry, `new RemoteServer().listen(3000);`);
      expect(entryConsumesHosted(entry)).toBe("no");
      const loud = hostedInstructions({ entry: "./src/app.ts", consumes: "no", what: "@acme/checkout" });
      expect(loud[0]).toContain("hypen.json declares hosted modules (@acme/checkout), but this is a server-entry project");
      for (const line of HOSTED_SNIPPET) expect(loud).toContain(`    ${line}`);
      expect(loud.join("\n")).toContain("loadWasmPackage(");
      // A server with `loadHostedManifest()` gets the short form.
      const short = hostedInstructions({ entry: "./src/app.ts", consumes: "no", what: "@acme/checkout", serverFeatures: new Set(["hosted-manifest"]) });
      for (const line of HOSTED_SNIPPET_SHORT) expect(short).toContain(`    ${line}`);
      expect(short.join("\n")).not.toContain("readFileSync");
      expect(hostedInstructions({ entry: "./src/app.ts", consumes: "no", what: "x", serverFeatures: new Set(["packages"]) })).toEqual(
        hostedInstructions({ entry: "./src/app.ts", consumes: "no", what: "x" })
      );

      // Either snippet, pasted in, counts as wired.
      for (const snippet of [HOSTED_SNIPPET, HOSTED_SNIPPET_SHORT]) {
        writeFileSync(entry, `${snippet.join("\n")}\nserver.listen(3000);\n`);
        expect(entryConsumesHosted(entry)).toBe("manifest");
      }

      writeFileSync(entry, `const c = loadWasmPackage("@acme/checkout", {});`);
      expect(entryConsumesHosted(entry)).toBe("by-hand");
      expect(hostedInstructions({ entry: "./src/app.ts", consumes: "by-hand", what: "x" })[0]).toContain("registers hosted modules by hand");

      writeFileSync(entry, `const m = process.env.${HOSTED_MANIFEST_ENV};`);
      expect(entryConsumesHosted(entry)).toBe("manifest");
      expect(hostedInstructions({ entry: "./src/app.ts", consumes: "manifest", what: "@acme/checkout" })).toEqual([
        `Hosted: @acme/checkout → ${HOSTED_MANIFEST_ENV} (read by ./src/app.ts)`,
      ]);
      expect(entryConsumesHosted(join(dir, "missing.ts"))).toBe("no");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(skip)("hypen add in a server-entry project prints the same instruction", async () => {
    const dir = serverApp("add", `console.log("no hosted modules here");`);
    const prompter = scriptedPrompter([], false);
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter });
    const screen = prompter.screen.join("\n");
    expect(screen).toContain("this is a server-entry project: ./src/app.ts builds");
    // The form that fits the project's server: this repository's has `loadHostedManifest()`.
    expect((await projectServerFeatureIds(dir)).has("hosted-manifest")).toBe(true);
    expect(screen).toContain(HOSTED_SNIPPET_SHORT[HOSTED_SNIPPET_SHORT.length - 1]!);
    expect(screen).not.toContain(HOSTED_SNIPPET[HOSTED_SNIPPET.length - 1]!);

    // Once the script reads the manifest, add says only where it goes.
    await removePackage({ projectDir: dir, target: "./vendor/counters", prompter: silent() });
    write(join(dir, "src/app.ts"), `const file = process.env.${HOSTED_MANIFEST_ENV};`);
    const quiet = scriptedPrompter([], false);
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: quiet });
    expect(quiet.screen.join("\n")).toContain(`Hosted: ./vendor/counters → ${HOSTED_MANIFEST_ENV} (read by ./src/app.ts)`);
    expect(quiet.screen.join("\n")).not.toContain("server-entry project");
  });
});

describe.skipIf(skip)("hypen dev (server entry)", () => {
  const ENTRY = `import { readFileSync } from "node:fs";
const file = process.env.${HOSTED_MANIFEST_ENV};
const hosted = file ? JSON.parse(readFileSync(file, "utf8")) : { modules: [], components: [] };
console.log("BOOTED modules=" + hosted.modules.map((m) => m.name).join("+") + " components=" + hosted.components.length);
setInterval(() => {}, 1000);
`;

  async function until(read: () => string, text: string, timeout = 20_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (read().includes(text)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${JSON.stringify(text)} in:\n${read()}`);
  }

  test("exports the manifest, restarts the script when hypen.json's packages change, and keeps running on a bad change", async () => {
    const dir = serverApp("dev", ENTRY);
    const proc = spawn({
      cmd: ["bun", CLI, "dev"],
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HYPEN_NO_ONBOARDING: "1", [HOSTED_MANIFEST_ENV]: "" },
    });
    let out = "";
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) out += decoder.decode(chunk);
    };
    void pump(proc.stdout);
    void pump(proc.stderr);
    try {
      // Nothing declared yet: the script runs without a manifest.
      await until(() => out, "BOOTED modules= components=0");
      expect(existsSync(join(dir, ".hypen/hosted.json"))).toBe(false);

      // `hypen add` in another terminal → resolved, script restarted with it.
      await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
      await until(() => out, "BOOTED modules=Mirror+AcmeCounters__Counter components=1");
      expect(out).toContain("Restarting ./src/app.ts");
      expect(JSON.parse(readFileSync(join(dir, ".hypen/hosted.json"), "utf8")).packages[0].from).toBe("./vendor/counters");

      // A change that does not resolve is reported and NOT applied.
      const good = readFileSync(join(dir, "hypen.json"), "utf8");
      const boots = out.split("BOOTED").length;
      writeFileSync(join(dir, "hypen.json"), good.replace(`"./vendor/counters"`, `"./vendor/missing"`));
      await until(() => out, "was not applied");
      expect(out).toContain("the server keeps running with the previous hosted modules");
      expect(out.split("BOOTED").length).toBe(boots);
      expect(proc.exitCode).toBeNull();

      // Removing the package tears it down: the script restarts without it.
      writeFileSync(join(dir, "hypen.json"), good);
      await new Promise((r) => setTimeout(r, 400));
      await removePackage({ projectDir: dir, target: "./vendor/counters", prompter: silent() });
      await until(() => out.slice(out.lastIndexOf("Restarting")), "BOOTED modules= components=0");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
    }
  }, 60_000);

  test("the banner carries the snippet when the entry does not consume the manifest", async () => {
    const dir = serverApp("banner", `console.log("PLAIN_BOOT");\nsetInterval(() => {}, 1000);\n`);
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    const proc = spawn({ cmd: ["bun", CLI, "dev"], cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, HYPEN_NO_ONBOARDING: "1" } });
    let out = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) out += decoder.decode(chunk);
    })();
    try {
      await until(() => out, "PLAIN_BOOT");
    } finally {
      proc.kill();
      await proc.exited.catch(() => {});
    }
    expect(out).toContain("Hosted modules are not loaded yet:");
    expect(out).toContain("server.wasmModules(hosted.modules.map((m) => wasmModule(m))).components(hosted.components);");
  }, 30_000);
});
