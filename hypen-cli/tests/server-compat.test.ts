/**
 * An older `@hypen-space/server` in the project is detected before the dev
 * server passes it something it does not know: one sentence — update, from
 * which version, for what.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as currentServer from "@hypen-space/server";
import { BuildError, addPackage, formatBuildError, scriptedPrompter } from "../src/build-wasm";
import { DevPrebuiltModules } from "../src/dev-hosted";
import { assertServerSupports, cliVersion, projectServerVersion, requiredServerFeatures, serverFeatures } from "../src/server-compat";
import { parseWasmConfig } from "../src/wasm/config";
import { resolveHosted } from "../src/wasm/packages";
import { countersPackage, fixture, haveFixtures, write, writeApp, writePackage } from "./helpers/module-package";

const skip = !haveFixtures("counter_module.wasm", "mirror_module.wasm", "deferred_http_module.wasm");

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hypen-compat-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const fresh = (tag: string): string => {
  const dir = join(root, `${tag}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function failure(run: () => unknown): BuildError {
  try {
    run();
  } catch (err) {
    if (err instanceof BuildError) return err;
    throw err;
  }
  throw new Error("expected a BuildError");
}

const fn = (): void => {};
/** A server from before module packages: it hosts modules, and that is all. */
const HOSTING_ONLY = { wasmModule: fn };
/** …with packages, before namespacing. */
const WITH_PACKAGES = { wasmModule: fn, loadWasmPackage: fn };

describe("what a server supports", () => {
  test("HOSTED_FEATURES is the authority when the server exports it", () => {
    const features = serverFeatures({ wasmModule: fn, HOSTED_FEATURES: ["packages", "resume-state"] });
    expect(features.from).toBe("marker");
    expect(features.has("hosted-modules")).toBe(true);
    expect(features.has("packages")).toBe(true);
    // Not listed → not supported, whatever else it exports.
    expect(features.has("aliases")).toBe(false);
    expect(serverFeatures({ wasmModule: fn, packageNamespace: fn, renameTemplateComponents: fn, HOSTED_FEATURES: [] }).has("aliases")).toBe(false);
  });

  test("without the marker, the exports each feature came with are probed", () => {
    expect(serverFeatures({}).from).toBe("probe");
    expect(serverFeatures({}).has("hosted-modules")).toBe(false);
    expect(serverFeatures(HOSTING_ONLY).has("hosted-modules")).toBe(true);
    expect(serverFeatures(HOSTING_ONLY).has("packages")).toBe(false);
    expect(serverFeatures(WITH_PACKAGES).has("packages")).toBe(true);
    expect(serverFeatures(WITH_PACKAGES).has("aliases")).toBe(false);
    expect(serverFeatures(WITH_PACKAGES).has("deferred-http")).toBe(false);
  });

  test("the server in this repository supports everything the CLI asks for", () => {
    const features = serverFeatures(currentServer);
    expect(features.from).toBe("marker");
    for (const feature of ["hosted-modules", "packages", "aliases", "deferred-http", "http-hosts"] as const) {
      expect([feature, features.has(feature)]).toEqual([feature, true]);
    }
  });

  test("versions: the CLI's own, and the server a project would load", () => {
    expect(cliVersion()).toMatch(/^\d+\.\d+\.\d+/);
    // A project without its own copy runs the CLI's.
    const found = projectServerVersion(fresh("no-server"));
    expect(found.own).toBe(false);
    expect(found.version).toMatch(/^\d+\.\d+\.\d+/);
    const dir = fresh("own-server");
    write(join(dir, "node_modules/@hypen-space/server/package.json"), JSON.stringify({ name: "@hypen-space/server", version: "0.5.1", main: "index.js" }));
    write(join(dir, "node_modules/@hypen-space/server/index.js"), "export {};\n");
    expect(projectServerVersion(dir)).toEqual({ version: "0.5.1", own: true });
  });
});

describe.skipIf(skip)("what a session needs", () => {
  async function appWithCounters(tag: string) {
    const app = fresh(tag);
    writeApp(app, `Mirror {}`);
    writePackage(join(app, "vendor/counters"), countersPackage());
    await addPackage({ projectDir: app, spec: "./vendor/counters", yes: true, prompter: scriptedPrompter([], false) });
    const wasm = JSON.parse(await Bun.file(join(app, "hypen.json")).text()).wasm;
    return { app, wasm };
  }

  test("a hand-declared module needs hosting; one that imports hypen:http/deferred needs deferred HTTP", () => {
    const dir = fresh("legacy");
    const plain = resolveHosted(parseWasmConfig({ modules: { Tally: { component: fixture("counter_module.wasm"), storage: ["cloud"] } } }), dir);
    expect(requiredServerFeatures(plain.modules, plain.components).map((n) => n.feature)).toEqual(["hosted-modules"]);
    const http = resolveHosted(parseWasmConfig({ modules: { Fetcher: { component: fixture("deferred_http_module.wasm"), http: true } } }), dir);
    // A host allowlist is its own feature (older servers reject the key).
    const narrowed = parseWasmConfig({ modules: { Fetcher: { component: fixture("deferred_http_module.wasm"), http: true, httpHosts: ["api.example.com"] } } });
    expect(requiredServerFeatures(resolveHosted(narrowed, dir).modules, [], narrowed).map((n) => n.feature)).toEqual([
      "hosted-modules",
      "deferred-http",
      "http-hosts",
    ]);
    expect(requiredServerFeatures(http.modules, http.components)).toEqual([
      { feature: "hosted-modules", neededBy: "Fetcher", field: "wasm.modules.Fetcher" },
      { feature: "deferred-http", neededBy: "Fetcher", field: "wasm.modules.Fetcher" },
    ]);
  });

  test("a package with internal modules needs packages and aliases, named by the package's own names", async () => {
    const { app, wasm } = await appWithCounters("needs");
    const hosted = resolveHosted(parseWasmConfig(wasm), app);
    const needs = requiredServerFeatures(hosted.modules, hosted.components);
    expect(needs.map((n) => n.feature)).toEqual(["hosted-modules", "packages", "aliases"]);
    expect(needs.find((n) => n.feature === "aliases")!.neededBy).toBe("Mirror of ./vendor/counters");
    expect(JSON.stringify(needs)).not.toContain("AcmeCounters__");
  });

  test("the error: update, from which version, for what", async () => {
    const { app, wasm } = await appWithCounters("outdated");
    const err = failure(
      () => new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: WITH_PACKAGES, serverVersion: "0.5.1" })
    );
    expect(err.code).toBe("SERVER_OUTDATED");
    expect(err.message).toBe(
      `Update @hypen-space/server (project has 0.5.1; this CLI needs ≥ ${cliVersion()} for namespaced package internals (module aliases)).`
    );
    expect(err.hint).toContain(`bun add @hypen-space/server@^${cliVersion()}`);
    const text = formatBuildError(err);
    expect(text).toContain("used by Mirror of ./vendor/counters");
    expect(text).toContain("code:    SERVER_OUTDATED");

    // A server with no package support at all names every missing feature.
    const all = failure(() => new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: HOSTING_ONLY, serverVersion: "0.4.0" }));
    expect(all.message).toContain("for module packages, namespaced package internals (module aliases)");
  });

  test("the marker wins over the probe, in both directions", async () => {
    const { app, wasm } = await appWithCounters("marker");
    // Exports look complete, but the server says it has no aliases.
    const claimsLess = { ...currentServer, HOSTED_FEATURES: ["packages"] };
    expect(failure(() => new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: claimsLess, serverVersion: "9.9.9" })).code).toBe("SERVER_OUTDATED");
    // The marker lists them: accepted without the probed exports.
    const hosted = resolveHosted(parseWasmConfig(wasm), app);
    assertServerSupports({
      serverPackage: { wasmModule: fn, HOSTED_FEATURES: ["packages", "aliases"] },
      needs: requiredServerFeatures(hosted.modules, hosted.components),
    });
  });

  test("same version but the feature is missing: a stale install, said as such", async () => {
    const { app, wasm } = await appWithCounters("stale");
    const err = failure(() => new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: HOSTING_ONLY, serverVersion: cliVersion() }));
    expect(err.hint).toContain("reports that version but lacks the feature");
  });

  test("a package module carries its package label, only to a server that knows the option", async () => {
    const { app, wasm } = await appWithCounters("label");
    const optionsSeen = (serverPackage: Record<string, unknown>): Array<Record<string, unknown>> => {
      const seen: Array<Record<string, unknown>> = [];
      const spy = { ...serverPackage, wasmModule: (options: Record<string, unknown>) => (seen.push(options), {}) };
      const fake = { wasmModules: fn, hostedModules: fn, components: fn, reloadWasmModule: async () => ({}) as never };
      new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: spy }).attach(fake);
      return seen;
    };
    const current = optionsSeen(currentServer);
    expect(current.length).toBeGreaterThan(0);
    for (const options of current) expect(options.packageLabel).toBe("./vendor/counters");
    // A server from before `packageLabel` refuses unknown option keys.
    const older = { ...currentServer, HOSTED_FEATURES: (currentServer.HOSTED_FEATURES as string[]).filter((id) => id !== "builtin-name-check") };
    for (const options of optionsSeen(older)) expect("packageLabel" in options).toBe(false);
  });

  test("the current server passes", async () => {
    const { app, wasm } = await appWithCounters("current");
    expect(new DevPrebuiltModules({ wasm, projectRoot: app, serverPackage: currentServer }).size).toBe(2);
  });
});
