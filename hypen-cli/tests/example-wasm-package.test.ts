/**
 * examples/wasm-package, booted for real: a TypeScript app that uses a
 * module PACKAGE — three Rust modules, one exported — with ONE tag, and has
 * a module of its own with the same name as one of the package's internals.
 *
 * Two ways in, both from the example's README:
 *
 * - as the example is committed: the package is a SOURCE package of the app
 *   (`"source": true` + a packed `fallback`). By default the fallback is
 *   used (`HYPEN_NO_SOURCE_BUILD=1`: no toolchain runs); with
 *   `HYPEN_WASM_E2E=1` `hypen dev` builds the three crates with cargo.
 * - the walkthrough: `hypen add` the packed package into a copy of the app,
 *   `hypen modules`, `hypen dev`.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { classifyWasm, readModulePackage } from "../src/build-wasm";
import { devClient, type DevClient } from "./helpers/dev-client";

const REPO = resolve(import.meta.dir, "..", "..");
const EXAMPLE = join(REPO, "examples", "wasm-package");
const FALLBACK = join(EXAMPLE, "modules", "checkout", "prebuilt");
const CLI = join(REPO, "hypen-cli", "bin", "hypen.ts");
const E2E = process.env.HYPEN_WASM_E2E === "1";
const PORT = 19962;
const skip = !["Checkout", "Cart", "Pricing"].every((name) => existsSync(join(FALLBACK, `${name}.wasm`)));

const ENV = { ...process.env, HYPEN_NO_ONBOARDING: "1", NO_COLOR: "1" };

/** Start `hypen dev` in `cwd` and wait until it answers. */
async function startDev(cwd: string, port: number, env: Record<string, string | undefined>, timeout: number) {
  const proc = Bun.spawn({ cmd: ["bun", CLI, "dev", "--port", String(port)], cwd, env, stdout: "pipe", stderr: "pipe" });
  const state = { output: "" };
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) state.output += new TextDecoder().decode(chunk);
  };
  void drain(proc.stdout as ReadableStream<Uint8Array>);
  void drain(proc.stderr as ReadableStream<Uint8Array>);
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill();
      throw new Error(`hypen dev did not come up:\n${state.output}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { proc, state };
}

/** The interaction the README describes, against a connected client. */
async function shop(client: DevClient): Promise<void> {
  const shows = (...expected: string[]) => client.until(() => expect(client.texts()).toEqual(expect.arrayContaining(expected)), 10_000);

  // The app's two modules and the package's three all render — from ONE package tag.
  await shows("Saved for later: 0", "Checkout items: 0", "Subtotal: $0.00", "No order placed yet.", "Orders placed: 0");

  // The app's own Cart. The package's internal Cart — same name — does not move.
  client.click("Save one for later", "save");
  await shows("Saved for later: 1", "Checkout items: 0");

  // The package's Cart; its sibling Pricing follows it (reads + a subscription).
  client.click("Add coffee ($4.50)", "addCoffee");
  await shows("Checkout items: 1", "Subtotal: $4.50", "Total: $4.50", "Saved for later: 1");

  // Internal → internal: crossing $50, Pricing dispatches applyDiscount to the package's Cart.
  client.click("Add grinder ($48.00)", "addGrinder");
  await shows("Checkout items: 2", "Subtotal: $52.50", "Checkout discount: 10%", "Total: $47.25");

  // The root: reads Pricing, dispatches to the APP's Orders (an external
  // module), then clears the package's Cart.
  client.click("Place order", "placeOrder");
  await shows(
    "Order 1 placed for $47.25.",
    "Orders placed: 1",
    'Last order: $47.25 (from the "checkout" module)',
    "Checkout items: 0",
    "Total: $0.00",
    // …and the app's own Cart was never touched by the package.
    "Saved for later: 1"
  );
}

describe.skipIf(skip)("examples/wasm-package", () => {
  let dev: Awaited<ReturnType<typeof startDev>> | null = null;

  beforeAll(async () => {
    dev = await startDev(EXAMPLE, PORT, { ...ENV, ...(E2E ? {} : { HYPEN_NO_SOURCE_BUILD: "1" }) }, E2E ? 280_000 : 60_000);
  }, 300_000);

  afterAll(() => {
    dev?.proc.kill();
  });

  test("the committed fallback is a verified package of three small components, one exported", () => {
    const pkg = readModulePackage(join(FALLBACK, "hypen-modules.json"));
    expect(pkg.manifest).toMatchObject({ name: "hypen-example-checkout", entry: "Checkout", exports: ["Checkout"] });
    expect(pkg.modules.map((m) => m.name)).toEqual(["Cart", "Checkout", "Pricing"]);
    for (const module of pkg.modules) {
      expect(classifyWasm(readFileSync(module.componentPath).subarray(0, 8))).toEqual({ kind: "component" });
      expect(statSync(module.componentPath).size).toBeLessThan(200 * 1024);
    }
    const requests = Object.fromEntries(pkg.modules.map((m) => [m.name, { reads: m.requests.reads, dispatches: m.requests.dispatches }]));
    expect(requests).toEqual({
      Cart: { reads: [], dispatches: [] },
      Checkout: { reads: ["Pricing"], dispatches: ["Cart", "Orders"] },
      Pricing: { reads: ["Cart"], dispatches: ["Cart"] },
    });
  });

  test("the app's template uses ONE tag of the package, and has its own Cart", () => {
    const template = readFileSync(join(EXAMPLE, "src/components/App/component.hypen"), "utf8");
    expect(template).toContain("Checkout {}");
    expect(template).not.toContain("Pricing");
    expect(existsSync(join(EXAMPLE, "src/components/Cart/component.ts"))).toBe(true);
  });

  test(E2E ? "hypen dev built the three crates from source" : "without a toolchain run, hypen dev says it is using the fallback", () => {
    const output = dev!.state.output;
    if (E2E) {
      expect(output).toContain("Building ./modules/checkout");
      expect(output).toContain("./modules/checkout (built from source): Cart, Checkout, Pricing — use Checkout {}");
    } else {
      expect(output).toContain("using the prebuilt fallback ./modules/checkout/prebuilt");
      expect(output).toContain("./modules/checkout (prebuilt fallback): Cart, Checkout, Pricing — use Checkout {}");
    }
  });

  test("the package's modules work together and with the app's; the two Carts never meet", async () => {
    const client = await devClient(PORT);
    try {
      await shop(client);
      expect(dev!.state.output).not.toContain("✖");
    } finally {
      client.close();
    }
  }, 40_000);
});

describe.skipIf(skip)("examples/wasm-package: the README walkthrough (hypen add → hypen modules → hypen dev)", () => {
  // A copy of the app next to the examples (so the SDK paths in its
  // tsconfig.json still resolve), without the module project: the package
  // arrives the way someone else's would — packed, then `hypen add`ed.
  const COPY = join(REPO, "examples", `.wasm-package-walkthrough-${process.pid}`);
  let dev: Awaited<ReturnType<typeof startDev>> | null = null;

  const hypen = async (...args: string[]) => {
    const proc = Bun.spawn({ cmd: ["bun", CLI, ...args], cwd: COPY, env: ENV, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err };
  };

  beforeAll(() => {
    rmSync(COPY, { recursive: true, force: true });
    mkdirSync(COPY, { recursive: true });
    for (const entry of ["src", "tsconfig.json", "package.json"]) cpSync(join(EXAMPLE, entry), join(COPY, entry), { recursive: true });
    // `hypen pack` output, as it would arrive from its author.
    cpSync(FALLBACK, join(COPY, "vendor", "checkout"), { recursive: true });
    writeFileSync(join(COPY, "hypen.json"), JSON.stringify({ components: "./src/components", entry: "App", port: 3000 }, null, 2) + "\n");
  });

  afterAll(() => {
    dev?.proc.kill();
    rmSync(COPY, { recursive: true, force: true });
  });

  test("hypen add shows what each module asks for, and refuses to decide by itself", async () => {
    const undecided = await hypen("add", "./vendor/checkout");
    expect(undecided.code).toBe(1);
    expect(undecided.out).toContain("CONSENT_REQUIRED");
    // The consent screen: internals are marked, siblings and the app's module told apart.
    expect(undecided.out).toContain("hypen-example-checkout 0.1.0");
    expect(undecided.out).toContain("Cart  (internal)");
    expect(undecided.out).toContain("(same package)");
    expect(JSON.parse(readFileSync(join(COPY, "hypen.json"), "utf8")).wasm).toBeUndefined();

    const added = await hypen("add", "./vendor/checkout", "--yes");
    expect(added.code).toBe(0);
    expect(added.out).toContain("Added ./vendor/checkout");
    expect(added.out).toContain("Checkout {}");
    const entry = JSON.parse(readFileSync(join(COPY, "hypen.json"), "utf8")).wasm.packages["./vendor/checkout"];
    expect(entry.grants).toEqual({
      Checkout: { reads: ["Pricing"], dispatches: ["Cart", "Orders"] },
      Pricing: { reads: ["Cart"], dispatches: ["Cart"] },
    });
    expect(existsSync(join(COPY, "hypen.lock.json"))).toBe(true);
  }, 30_000);

  test("hypen modules lists the package: one export, two internals, nothing withheld", async () => {
    const listed = await hypen("modules");
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("./vendor/checkout");
    expect(listed.out).toContain("hypen-example-checkout");
    expect(listed.out).toContain("Checkout");
    expect(listed.out).toContain("(internal)");
  }, 30_000);

  test("hypen dev runs the installed package exactly like the source one", async () => {
    dev = await startDev(COPY, PORT + 1, ENV, 60_000);
    expect(dev.state.output).toContain("./vendor/checkout (v0.1.0): Cart, Checkout, Pricing — use Checkout {}");
    const client = await devClient(PORT + 1);
    try {
      await shop(client);
      expect(dev.state.output).not.toContain("✖");
    } finally {
      client.close();
    }
  }, 90_000);
});
