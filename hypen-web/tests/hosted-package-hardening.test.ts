/**
 * Module packages, the rough edges: names an object prototype also has,
 * symlinks that leave the package, names a built-in element shadows, keys a
 * newer CLI may pass to an older server, and how a package's modules are
 * named in diagnostics.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HypenApp } from "../packages/core/src/app";
import { hostedModuleDisplayName } from "../packages/core/src/hosted-module";
import { RemoteServer } from "../packages/server/src/remote/server";
import * as serverIndex from "../packages/server/src/index";
import { HOSTED_FEATURES, HostedModuleSetupError, loadWasmPackage, wasmModule } from "../packages/server/src/hosted";
import {
  MODULE_LOCK_FILE,
  ModulePackageError,
  PACKAGE_MANIFEST_FILE,
  asRequests,
  integrityOf,
  lockEntryOf,
  moduleAliases,
  moduleNameProblem,
  packageDrift,
  parseModuleLock,
  planPackageNames,
  readModuleLock,
  readModulePackage,
  serializeModuleLock,
  serializePackageManifest,
  type PackageManifest,
} from "../packages/server/src/hosted/module-package";
import { fixture, hasFixtures, hasServerEngine } from "./hosted-modules-harness";

const skip = !hasServerEngine || !hasFixtures("counter_module.wasm", "mirror_module.wasm");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hypen-hosted-hard-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function thrown<T extends Error>(type: new (...args: never[]) => T, run: () => unknown): T {
  try {
    run();
  } catch (err) {
    if (err instanceof type) return err;
    throw err;
  }
  throw new Error(`expected a ${type.name}`);
}

const NONE = { reads: [], dispatches: [], storage: [], http: false, httpHosts: [] };

/** A package of `names` (each the counter component); the first is the entry and only export unless patched. */
function writePackage(dir: string, names: string[], patch: (m: PackageManifest) => void = () => {}): string {
  mkdirSync(dir, { recursive: true });
  const integrity = integrityOf(readFileSync(fixture("counter_module.wasm")));
  for (const name of names) {
    copyFileSync(fixture("counter_module.wasm"), join(dir, `${name}.wasm`));
    writeFileSync(join(dir, `${name}.hypen`), `module ${name} {\n  Text("Count: @{state.count}")\n}`);
  }
  const manifest: PackageManifest = {
    name: "@acme/checkout",
    version: "1.0.0",
    description: undefined,
    entry: names[0],
    exports: [names[0]!],
    modules: names.map((name) => ({
      name,
      component: `${name}.wasm`,
      template: `${name}.hypen`,
      abi: "0.1",
      requests: asRequests({ ...NONE, storage: ["cloud"] }),
      integrity,
    })),
    components: [],
  };
  patch(manifest);
  writeFileSync(join(dir, PACKAGE_MANIFEST_FILE), serializePackageManifest(manifest));
  return dir;
}

describe.skipIf(skip)("names an object prototype also has", () => {
  test("`__proto__` is not a module name", () => {
    expect(moduleNameProblem("__proto__")).toMatch(/reserved/);
    expect(moduleNameProblem("__PROTO__")).toMatch(/reserved/);
    const bytes = readFileSync(fixture("counter_module.wasm"));
    expect(thrown(HostedModuleSetupError, () => wasmModule({ name: "__proto__", component: bytes })).code).toBe("INVALID_NAME");
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout"], (m) => (m.modules[0]!.name = "__proto__"));
    expect(thrown(ModulePackageError, () => readModulePackage(join(base, "pkg", PACKAGE_MANIFEST_FILE))).code).toBe("MANIFEST_INVALID");
  });

  test("modules named `constructor` / `toString` install, rename and lock like any other", () => {
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout", "constructor", "toString"]);
    const loaded = loadWasmPackage("./pkg", { baseDir: base, grants: { Checkout: { reads: ["constructor"] } } });
    expect(loaded.modules.map((m) => m.name)).toEqual(["Checkout", "AcmeCheckout__constructor", "AcmeCheckout__toString"]);
    // The sibling is reached through an alias — a lookup an inherited
    // `Object.prototype.constructor` must not answer.
    expect(loaded.modules[0]!.hosted.grants.aliases).toEqual({ constructor: "acmecheckout__constructor" });
    // No grants were written for them: nothing is taken from the prototype.
    expect(loaded.modules[1]!.hosted.grants).toMatchObject({ reads: [], dispatches: [], storage: [], http: false });

    const pkg = readModulePackage(join(base, "pkg", PACKAGE_MANIFEST_FILE));
    const naming = planPackageNames(pkg.manifest);
    expect(Object.keys(naming.renames).sort()).toEqual(["constructor", "toString"]);
    expect(moduleAliases(naming, "Checkout", { reads: ["constructor"], dispatches: [] })).toEqual({
      constructor: "acmecheckout__constructor",
    });

    // The lock round-trips them, and an unreviewed `toString` is "new", not "tampered".
    const entry = lockEntryOf(pkg);
    const text = serializeModuleLock({ "./pkg": entry });
    const parsed = parseModuleLock(JSON.parse(text), "hypen.lock.json");
    expect(Object.keys(parsed["./pkg"]!.modules).sort()).toEqual(["Checkout", "constructor", "toString"]);
    expect(packageDrift(pkg, parsed["./pkg"])).toEqual({ status: "current" });
    const reviewedTwo = { ...entry, modules: { Checkout: entry.modules.Checkout!, constructor: entry.modules.constructor! } };
    expect(packageDrift(pkg, reviewedTwo).status).toBe("requests");
    const noRequests = readModulePackage(
      join(
        writePackage(join(base, "plain"), ["Checkout", "toString"], (m) => m.modules.forEach((x) => (x.requests = asRequests(NONE)))),
        PACKAGE_MANIFEST_FILE
      )
    );
    const onlyCheckout = { name: "@acme/checkout", version: "1.0.0", modules: { Checkout: lockEntryOf(noRequests).modules.Checkout! } };
    // Same version, a module that was never reviewed: an update, not an integrity failure.
    expect(packageDrift(noRequests, onlyCheckout)).toEqual({ status: "updated", from: "1.0.0", to: "1.0.0" });
  });

  test("a package or lock key named like a prototype member is just a key", () => {
    const base = tempDir();
    writePackage(join(base, "constructor"), ["Checkout"]);
    // `from: "./constructor"` has no lock entry; an inherited `constructor` must not pass for one.
    expect(readModuleLock(base).constructor).toBeUndefined();
    writeFileSync(
      join(base, MODULE_LOCK_FILE),
      `{ "hypenLock": 1, "packages": { "__proto__": { "name": "x", "version": "1.0.0", "modules": {} } } }`
    );
    const lock = readModuleLock(base);
    expect(Object.keys(lock)).toEqual(["__proto__"]);
    expect(lock["toString"]).toBeUndefined();
    expect(() => loadWasmPackage("./constructor", { baseDir: base, grants: { Checkout: { storage: ["cloud"] } } })).not.toThrow();
  });

  test("wasmModule(): an alias for a module named Constructor is not 'aliased twice'", () => {
    const bytes = readFileSync(fixture("mirror_module.wasm"));
    const definition = wasmModule({
      name: "Mirror",
      component: bytes,
      grants: { reads: ["Constructor"], aliases: { Constructor: "Basket" } },
    });
    expect(definition.hosted.grants.aliases).toEqual({ constructor: "basket" });
  });
});

describe.skipIf(skip)("a manifest path that leaves the package through a symlink", () => {
  test("is refused, for a template and for a component", () => {
    const base = tempDir();
    writeFileSync(join(base, "secret.txt"), "TOP SECRET");
    const dir = writePackage(join(base, "pkg"), ["Checkout"]);
    rmSync(join(dir, "Checkout.hypen"));
    symlinkSync(join(base, "secret.txt"), join(dir, "Checkout.hypen"));
    const template = thrown(ModulePackageError, () => readModulePackage(join(dir, PACKAGE_MANIFEST_FILE)));
    expect(template.code).toBe("MANIFEST_PATH_ESCAPES");
    expect(template.field).toBe("modules[0].template");
    expect(thrown(HostedModuleSetupError, () => loadWasmPackage("./pkg", { baseDir: base })).code).toBe("MANIFEST_INVALID");

    const other = writePackage(join(base, "pkg2"), ["Checkout"]);
    copyFileSync(fixture("counter_module.wasm"), join(base, "outside.wasm"));
    rmSync(join(other, "Checkout.wasm"));
    symlinkSync(join(base, "outside.wasm"), join(other, "Checkout.wasm"));
    expect(thrown(ModulePackageError, () => readModulePackage(join(other, PACKAGE_MANIFEST_FILE))).field).toBe("modules[0].component");
  });

  test("a symlink that stays inside the package is fine", () => {
    const base = tempDir();
    const dir = writePackage(join(base, "pkg"), ["Checkout"]);
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real/Checkout.hypen"), `module Checkout { Text("x") }`);
    rmSync(join(dir, "Checkout.hypen"));
    symlinkSync(join(dir, "real/Checkout.hypen"), join(dir, "Checkout.hypen"));
    expect(readModulePackage(join(dir, PACKAGE_MANIFEST_FILE)).modules).toHaveLength(1);
  });
});

describe.skipIf(skip)("a name a built-in element shadows", () => {
  test("an exported package module named Badge is refused, with the way out", () => {
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Badge", "Text"]);
    const error = thrown(HostedModuleSetupError, () => loadWasmPackage("./pkg", { baseDir: base }));
    expect(error.code).toBe("BUILTIN_NAME");
    expect(error.module).toBe("Badge");
    expect(error.message).toContain(`./pkg: its module "Badge" would be installed as "Badge", the name of the built-in Badge element`);
    expect(error.hint).toContain(`as: { Badge: "MyBadge" }`);
    expect(error.hint).toContain("hypen add ./pkg --as Badge=MyBadge");

    // `as` is the way out; the internal `Text` is namespaced and never clashed.
    const loaded = loadWasmPackage("./pkg", { baseDir: base, as: { Badge: "CartBadge" } });
    expect(loaded.modules.map((m) => m.name)).toEqual(["CartBadge", "AcmeCheckout__Text"]);
    // ...and renaming INTO a built-in is refused the same way.
    writePackage(join(base, "ok"), ["Checkout"]);
    expect(thrown(HostedModuleSetupError, () => loadWasmPackage("./ok", { baseDir: base, as: { Checkout: "Column" } })).code).toBe("BUILTIN_NAME");
  });

  test("a template-only component and control-flow names count too", () => {
    const base = tempDir();
    const dir = writePackage(join(base, "pkg"), ["Checkout"], (m) => {
      m.components = [{ name: "Card", template: "Card.hypen" }];
      m.exports = ["Checkout", "Card"];
    });
    writeFileSync(join(dir, "Card.hypen"), `Text("card")`);
    const error = thrown(HostedModuleSetupError, () => loadWasmPackage("./pkg", { baseDir: base }));
    expect(error.code).toBe("BUILTIN_NAME");
    expect(error.message).toContain(`its component "Card"`);
    // Not picked: not installed, not checked.
    expect(loadWasmPackage("./pkg", { baseDir: base, only: ["Checkout"] }).modules).toHaveLength(1);

    const bytes = readFileSync(fixture("counter_module.wasm"));
    for (const name of ["Text", "Column", "ForEach", "Router"]) {
      const direct = thrown(HostedModuleSetupError, () => wasmModule({ name, component: bytes }));
      expect(direct.code).toBe("BUILTIN_NAME");
      expect(direct.hint).toContain(`My${name}`);
    }
  });
});

describe.skipIf(skip)("keys this version does not know", () => {
  const bytes = () => readFileSync(fixture("counter_module.wasm"));

  test("an unknown grant names the key and the version mismatch", () => {
    const error = thrown(HostedModuleSetupError, () =>
      wasmModule({ name: "Pricing", component: bytes(), grants: { reads: [], sockets: true } as never })
    );
    expect(error.code).toBe("INVALID_OPTIONS");
    expect(error.field).toBe(`wasmModule({ name: "Pricing" }).grants.sockets`);
    expect(error.message).toContain("`sockets`, which this version of @hypen-space/server does not know");
    expect(error.message).toContain("reads, dispatches, storage, http, httpHosts, aliases");
    expect(error.hint).toContain("update @hypen-space/server to match @hypen-space/cli");
  });

  test("an unknown option of wasmModule() / loadWasmPackage() is refused, not ignored", () => {
    const option = thrown(HostedModuleSetupError, () => wasmModule({ name: "Pricing", component: bytes(), sandbox: "strict" } as never));
    expect(option.message).toContain("`sandbox`, which this version of @hypen-space/server does not know");
    expect(option.field).toBe("wasmModule().sandbox");
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout"]);
    const load = thrown(HostedModuleSetupError, () => loadWasmPackage("./pkg", { baseDir: base, pin: true } as never));
    expect(load.message).toContain("`pin`");
    expect(load.hint).toContain("update @hypen-space/server to match @hypen-space/cli");
  });

  test("HOSTED_FEATURES is exported from @hypen-space/server and names what this version does", () => {
    expect(serverIndex.HOSTED_FEATURES).toBe(HOSTED_FEATURES);
    expect(Object.isFrozen(HOSTED_FEATURES)).toBe(true);
    for (const id of ["packages", "aliases", "deferred-http", "resume-state"]) expect(HOSTED_FEATURES).toContain(id);
    expect(HOSTED_FEATURES.every((id) => /^[a-z][a-z0-9-]*$/.test(id))).toBe(true);
  });
});

describe.skipIf(skip)("how a package's modules are named in diagnostics", () => {
  test("the display name: package-relative first, the namespaced name second", () => {
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout", "Cart"]);
    const [checkout, cart] = loadWasmPackage("./pkg", { baseDir: base, grants: { Checkout: { storage: ["cloud"] }, Cart: { storage: ["cloud"] } } }).modules;
    expect(cart!.name).toBe("AcmeCheckout__Cart");
    expect(hostedModuleDisplayName(cart!)).toBe(`"Cart" of ./pkg (installed as AcmeCheckout__Cart)`);
    expect(hostedModuleDisplayName(cart!, "list")).toBe("Cart (./pkg, installed as AcmeCheckout__Cart)");
    expect(hostedModuleDisplayName(checkout!, "list")).toBe("Checkout (./pkg)");
    const plain = wasmModule({ name: "Pricing", component: readFileSync(fixture("counter_module.wasm")), grants: { storage: ["cloud"] } });
    expect(hostedModuleDisplayName(plain)).toBe(`"Pricing"`);
    expect(hostedModuleDisplayName(plain, "list")).toBe("Pricing");
  });

  test("UNKNOWN_GRANT_TARGET lists package modules by their own names", async () => {
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout", "Cart"]);
    const loaded = loadWasmPackage("./pkg", {
      baseDir: base,
      grants: { Checkout: { storage: ["cloud"], reads: ["Ghost"] }, Cart: { storage: ["cloud"] } },
    });
    const app = new HypenApp();
    const entry = app.module("App").defineState({}).ui(`module App { Checkout {} }`);
    const server = new RemoteServer().app(app).module("App", entry).wasmModules(loaded.modules);
    const error = (await server.prepare().then(
      () => null,
      (err: unknown) => err
    )) as HostedModuleSetupError;
    expect(error).toBeInstanceOf(HostedModuleSetupError);
    expect(error.code).toBe("UNKNOWN_GRANT_TARGET");
    expect(error.module).toBe("Checkout");
    expect(error.message).toBe(
      `Hosted module "Checkout" of ./pkg is granted reads on "ghost", but the app has no such module ` +
        `(modules: App, Checkout (./pkg), Cart (./pkg, installed as AcmeCheckout__Cart)).`
    );
  });

  test("a setup failure of an internal module says whose it is", () => {
    const base = tempDir();
    writePackage(join(base, "pkg"), ["Checkout", "Cart"]);
    const error = thrown(HostedModuleSetupError, () =>
      loadWasmPackage("./pkg", { baseDir: base, grants: { Cart: { storage: ["disk"] } } as never })
    );
    expect(error.module).toBe("Cart");
    expect(error.field).toBe(`loadWasmPackage("./pkg").grants.Cart.storage`);
  });
});
