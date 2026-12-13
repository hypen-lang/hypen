/**
 * What people are shown about a package's names — the name its author
 * wrote, with the package; the namespaced name it is installed under only
 * as a parenthesis — and which component names a template refers to.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BuildError, addPackage, parseWasmConfig, resolveHosted, scriptedPrompter, templateRefs } from "../src/build-wasm";
import { packageNameLabel, scanTemplateRefs, selectFromPackage } from "../src/wasm/packages";
import { readModulePackage } from "../src/wasm/module-package";
import { MIRROR_UI, countersPackage, fixture, haveFixtures, write, writeApp, writePackage } from "./helpers/module-package";

const skip = !haveFixtures("counter_module.wasm", "mirror_module.wasm");

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hypen-names-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const fresh = (tag: string): string => {
  const dir = join(root, `${tag}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const silent = () => scriptedPrompter([], false);

async function failure(run: () => unknown): Promise<BuildError> {
  try {
    await run();
  } catch (err) {
    if (err instanceof BuildError) return err;
    throw err;
  }
  throw new Error("expected a BuildError");
}

describe("template references", () => {
  const scan = (source: string): string[] => [...scanTemplateRefs(source)];

  test("a URL in a string is not a comment: what follows it is still seen", () => {
    const source = `module App {\n  Image("https://cdn.example/x.png")\n  Cart {}\n  Link("http://a/b") { Tail {} }\n}`;
    expect(scan(source)).toEqual(["Image", "Cart", "Link", "Tail"]);
  });

  test("string literals and comments never produce references", () => {
    expect(scan(`Text("Cart {} and Header()")`)).toEqual(["Text"]);
    expect(scan(`Text('Cart {}')`)).toEqual(["Text"]);
    expect(scan(`Text("escaped \\" Cart {} \\" still a string")`)).toEqual(["Text"]);
    expect(scan(`Text('it\\'s // Cart {}') Tail {}`)).toEqual(["Text", "Tail"]);
    expect(scan(`// Cart {}\nText("x")`)).toEqual(["Text"]);
    expect(scan(`/* Cart {}\n   Header() */ Text("x")`)).toEqual(["Text"]);
    // A quote in a comment does not open a string that swallows the next tag.
    expect(scan(`// don't\nCart {}\n// "half\nHeader()`)).toEqual(["Cart", "Header"]);
    // …and a comment marker in a string does not hide the rest of the file.
    expect(scan(`Text("/* not a comment")\nCart {}\nText("*/")`)).toEqual(["Text", "Cart"]);
    // Bindings, applicators, named-argument values and the declaration are not tags.
    expect(scan(`module Shop {\n  Text("@{state.Title}").color(@theme.Primary)\n  Button(onClick: @actions.Buy, tone: Loud)\n}`)).toEqual(["Text", "Button"]);
  });

  test("the engine's parser is used when the server has it; the scan is the fallback", () => {
    const source = `Column { Cart {} }`;
    expect([...templateRefs(source, () => ["Column", "Cart"])]).toEqual(["Column", "Cart"]);
    // A JSON string is accepted too.
    expect([...templateRefs(source, () => `["Cart"]`)]).toEqual(["Cart"]);
    // A template the parser rejects, an engine without the function, or a
    // nonsense answer: scan.
    expect([...templateRefs(source, () => { throw new Error("parse error"); })]).toEqual(["Column", "Cart"]);
    expect([...templateRefs(source, () => 42)]).toEqual(["Column", "Cart"]);
    expect([...templateRefs(source, undefined)]).toEqual(["Column", "Cart"]);
  });

  test.skipIf(skip)("--only: a sibling used after a URL string is not silently left out", () => {
    const dir = fresh("only-url");
    const pkg = countersPackage();
    pkg.modules[0]!.template = MIRROR_UI.replace("    Counter {}", `    Image("https://cdn.example/logo.png")\n    Counter {}`);
    writePackage(dir, pkg);
    const resolved = readModulePackage(join(dir, "hypen-modules.json"));
    expect(() => selectFromPackage(resolved, ["Mirror", "Stamp"], "./pkg", "--only")).toThrow(/uses "Counter", which is left out/);
  });
});

describe.skipIf(skip)("names in messages", () => {
  test("the label: the author's name with the package; the installed name only in parentheses", () => {
    expect(packageNameLabel("Cart", "@acme/checkout", "AcmeCheckout__Cart", false)).toBe(
      `"Cart" of @acme/checkout (internal; installed as AcmeCheckout__Cart)`
    );
    expect(packageNameLabel("Checkout", "@acme/checkout", "Checkout", true)).toBe(`"Checkout" of @acme/checkout`);
    expect(packageNameLabel("Checkout", "@acme/checkout", "Shop", true)).toBe(`"Checkout" of @acme/checkout (installed as Shop)`);
  });

  test("an internal module meeting a hand-declared module of the namespaced name", async () => {
    const app = fresh("internal-legacy");
    writeApp(app, `Mirror {}`);
    writePackage(join(app, "vendor/counters"), countersPackage());
    await addPackage({ projectDir: app, spec: "./vendor/counters", yes: true, prompter: silent() });
    const wasm = JSON.parse(await Bun.file(join(app, "hypen.json")).text()).wasm;
    wasm.modules = { AcmeCounters__Counter: { component: fixture("counter_module.wasm"), storage: ["cloud"] } };
    const err = await failure(() => resolveHosted(parseWasmConfig(wasm), app));
    expect(err.code).toBe("MODULE_NAME_COLLISION");
    // Reported as the package's "Counter", not as the mangled name.
    expect(err.module).toBe("Counter");
    expect(err.message).toBe(
      `Name collision: "Counter" of ./vendor/counters (internal; installed as AcmeCounters__Counter) and ` +
        `"AcmeCounters__Counter" (hypen.json wasm.modules.AcmeCounters__Counter) would both be the component / state scope "acmecounters__counter".`
    );
    expect(err.hint).toContain(`"Counter" is internal to ./vendor/counters`);
  });

  test("an internal component meeting an app component of the namespaced name", async () => {
    const app = fresh("internal-own");
    writeApp(app, `Mirror {}`);
    writePackage(join(app, "vendor/counters"), countersPackage());
    write(join(app, "src/components/AcmeCounters__Stamp/component.hypen"), `Text("mine")`);
    const err = await failure(() => addPackage({ projectDir: app, spec: "./vendor/counters", yes: true, prompter: silent() }));
    expect(err.code).toBe("MODULE_NAME_COLLISION");
    expect(err.module).toBe("Stamp");
    expect(err.message).toContain(
      `./vendor/counters installs its internal component "Stamp" under the name "AcmeCounters__Stamp", and the app has its own "AcmeCounters__Stamp"`
    );
  });
});
