/**
 * `loadHostedManifest()` — the hosted modules `hypen dev` resolved for a
 * server-entry project, read from `HYPEN_HOSTED_MANIFEST` — and
 * `listTemplateComponents()`, the engine parser's list of a template's tags.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as wasmNode from "../packages/server/wasm-node/hypen_engine.js";
import * as serverIndex from "../packages/server/src/index";
import { HostedModuleSetupError, listTemplateComponents, loadHostedManifest } from "../packages/server/src/hosted";
import { fixture, hasFixtures, hasServerEngine } from "./hosted-modules-harness";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  delete process.env.HYPEN_HOSTED_MANIFEST;
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hypen-hosted-manifest-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupError(run: () => unknown): HostedModuleSetupError {
  try {
    run();
  } catch (err) {
    if (err instanceof HostedModuleSetupError) return err;
    throw err;
  }
  throw new Error("expected a HostedModuleSetupError");
}

describe.skipIf(!hasServerEngine || !hasFixtures("counter_module.wasm"))("loadHostedManifest()", () => {
  /** What hypen-cli's `hosted-manifest.ts` writes. */
  const manifest = (extra: Record<string, unknown> = {}) => ({
    hypenHosted: 1,
    projectDir: "/project",
    modules: [
      {
        name: "AcmeCheckout__Cart",
        label: "Cart",
        component: fixture("counter_module.wasm"),
        ui: `module AcmeCheckout__Cart { Text("Count: @{state.count}") }`,
        grants: { reads: [], dispatches: [], storage: ["cloud"], http: false },
        declaredAt: `hypen.json wasm.packages["@acme/checkout"]`,
        grantsAt: `hypen.json wasm.packages["@acme/checkout"].grants.Cart`,
      },
    ],
    components: [{ name: "AcmeCheckout__Stamp", template: `Text("stamp")` }],
    packages: [{ from: "@acme/checkout" }],
    ...extra,
  });

  test("is exported from the package root", () => {
    expect(serverIndex.loadHostedManifest).toBe(loadHostedManifest);
    expect(serverIndex.listTemplateComponents).toBe(listTemplateComponents);
    expect(serverIndex.HOSTED_FEATURES).toContain("hosted-manifest");
  });

  test("with no path and no variable there is nothing to load", () => {
    expect(loadHostedManifest()).toEqual({ modules: [], components: [] });
    process.env.HYPEN_HOSTED_MANIFEST = "";
    expect(loadHostedManifest()).toEqual({ modules: [], components: [] });
  });

  test("maps every module through wasmModule(), from the variable or a path", () => {
    const file = join(tempDir(), "hosted.json");
    writeFileSync(file, JSON.stringify(manifest()));
    process.env.HYPEN_HOSTED_MANIFEST = file;
    for (const loaded of [loadHostedManifest(), loadHostedManifest(file)]) {
      expect(loaded.components).toEqual([{ name: "AcmeCheckout__Stamp", template: `Text("stamp")` }]);
      expect(loaded.modules).toHaveLength(1);
      const [cart] = loaded.modules;
      expect(cart!.name).toBe("AcmeCheckout__Cart");
      expect(cart!.hosted.label).toBe("Cart");
      expect(cart!.hosted.grants.storage).toEqual(["cloud"]);
      expect(cart!.hosted.grantsAt).toBe(`hypen.json wasm.packages["@acme/checkout"].grants.Cart`);
    }
  });

  test("an unreadable file, a non-manifest and a newer format are MANIFEST_INVALID", () => {
    const dir = tempDir();
    const missing = setupError(() => loadHostedManifest(join(dir, "nope.json")));
    expect(missing.code).toBe("MANIFEST_INVALID");
    expect(missing.file).toBe(join(dir, "nope.json"));

    writeFileSync(join(dir, "bad.json"), "{ not json");
    expect(setupError(() => loadHostedManifest(join(dir, "bad.json"))).code).toBe("MANIFEST_INVALID");

    writeFileSync(join(dir, "other.json"), JSON.stringify({ modules: [] }));
    expect(setupError(() => loadHostedManifest(join(dir, "other.json"))).message).toContain(`"hypenHosted" is undefined`);

    writeFileSync(join(dir, "newer.json"), JSON.stringify(manifest({ hypenHosted: 2 })));
    const newer = setupError(() => loadHostedManifest(join(dir, "newer.json")));
    expect(newer.code).toBe("MANIFEST_INVALID");
    expect(newer.hint).toContain("update @hypen-space/server");

    writeFileSync(join(dir, "shape.json"), JSON.stringify(manifest({ components: [{ name: "X" }] })));
    expect(setupError(() => loadHostedManifest(join(dir, "shape.json"))).message).toContain("components[0]");
  });

  test("a module entry is checked like any wasmModule() call", () => {
    const dir = tempDir();
    const entry = { ...manifest().modules[0]!, sandbox: "strict" };
    writeFileSync(join(dir, "hosted.json"), JSON.stringify(manifest({ modules: [entry] })));
    const error = setupError(() => loadHostedManifest(join(dir, "hosted.json")));
    expect(error.code).toBe("INVALID_OPTIONS");
    expect(error.message).toContain("`sandbox`, which this version of @hypen-space/server does not know");
  });
});

const engineLists = typeof (wasmNode as { listTemplateComponents?: unknown }).listTemplateComponents === "function";

describe.skipIf(!hasServerEngine || !engineLists)("listTemplateComponents() on an engine that has it", () => {
  test("lists tags in document order, once each, without the template's own declaration", () => {
    const source = `module Cart {
  // Ghost {} in a comment
  Column {
    Text("Badge { not a tag }")
    Row { Stamp() Stamp() }
    ForEach(items: @state.items, key: "id") { Line2 {} }
  }
}`;
    expect(listTemplateComponents(source)).toEqual(["Column", "Text", "Row", "Stamp", "ForEach", "Line2"]);
  });

  test("a template that does not parse is TEMPLATE_INVALID, naming the module", () => {
    const error = setupError(() => listTemplateComponents(`Column { Text("unterminated`, { module: "Cart", file: "Cart.hypen" }));
    expect(error.code).toBe("TEMPLATE_INVALID");
    expect(error.module).toBe("Cart");
    expect(error.file).toBe("Cart.hypen");
  });
});

describe.skipIf(!hasServerEngine || engineLists)("listTemplateComponents() on an engine without it", () => {
  test("throws ENGINE_UNSUPPORTED, so a caller can fall back to its own scanner", () => {
    const error = setupError(() => listTemplateComponents(`Column { Text("x") }`));
    expect(error.code).toBe("ENGINE_UNSUPPORTED");
    expect(error.message).toContain("listTemplateComponents");
  });
});
