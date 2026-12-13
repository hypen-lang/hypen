/**
 * Adding or removing a module package while `hypen dev` runs: the change is
 * applied live by replacing the dev server's RemoteServer as a whole — or
 * not at all. A configuration that does not resolve, or a new server that
 * does not start, leaves (or brings back) the previous one.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as serverPackage from "@hypen-space/server";
import { addPackage, removePackage, scriptedPrompter } from "../src/build-wasm";
import { dev as devBun } from "../src/dev-bun";
import { dev as devNode } from "../src/dev-node";
import { DevPrebuiltModules, swapHostedServer, type HostedServerPackage } from "../src/dev-hosted";
import { captureConsole, devClient, until } from "./helpers/dev-client";
import { countersPackage, haveFixtures, write, writeApp, writePackage } from "./helpers/module-package";

const skip = !haveFixtures("counter_module.wasm", "mirror_module.wasm");

let root: string;
let n = 0;
let nextPort = 20510;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hypen-live-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length) stops.pop()!();
});
const silent = () => scriptedPrompter([], false);

const APP = (body: string): string => `module App {\n  Column {\n    Text("App: @{state.title}")\n    ${body}\n  }\n}`;

function app(tag: string): string {
  const dir = join(root, `${tag}-${n++}`);
  mkdirSync(dir, { recursive: true });
  writeApp(dir);
  writePackage(join(dir, "vendor/counters"), countersPackage());
  return dir;
}

async function start(dir: string, dev: typeof devBun = devBun) {
  const port = nextPort++;
  const output = captureConsole();
  stops.push(output.restore);
  const server = await dev({
    components: join(dir, "src/components"),
    entry: "App",
    port,
    hot: true,
    wasm: JSON.parse(readFileSync(join(dir, "hypen.json"), "utf8")).wasm,
    configFile: join(dir, "hypen.json"),
    root: dir,
  });
  stops.push(() => server.stop());
  const said = (text: string, from = 0): boolean => output.lines.slice(from).join("\n").includes(text);
  const wait = (text: string, from = 0): Promise<void> =>
    until(() => {
      if (!said(text, from)) throw new Error(`waiting for ${JSON.stringify(text)} in:\n${output.lines.slice(from).join("\n")}`);
    }, 15_000);
  return { port, lines: output.lines, said, wait };
}

describe.skipIf(skip)("hypen dev: packages added and removed while it runs", () => {
  // Both dev servers: Bun's (`RemoteServer.listen`) and the node:http one.
  test.each([
    ["dev-bun", devBun],
    ["dev-node", devNode as unknown as typeof devBun],
  ] as const)("%s: hypen add applies live; hypen remove tears it down; open pages reconnect", async (_name, dev) => {
    const dir = app("live");
    const { port, lines, wait, said } = await start(dir, dev);
    const first = await devClient(port);
    stops.push(() => first.close());
    expect(first.texts()).toContain("App: mixed");

    // ── add ──────────────────────────────────────────────────────────────
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    await wait("Applied");
    expect(said("+ Package: ./vendor/counters (v1.2.0): Mirror, Counter, Stamp — use Mirror {}")).toBe(true);
    expect(said("Restart hypen dev")).toBe(false);
    // The page that was open is sent to the new server.
    await until(() => expect(first.closed()).toBe(true));

    // The app can now use the package's ONE tag.
    let mark = lines.length;
    write(join(dir, "src/components/App/component.hypen"), APP("Mirror {}"));
    await wait("Reloaded", mark);
    const second = await devClient(port);
    stops.push(() => second.close());
    await second.until(() => expect(second.texts()).toEqual(expect.arrayContaining(["App: mixed", "Seen: 0", "Count: 0", "from the counters package"])));
    second.click("Bump the counter", "bump");
    await second.until(() => expect(second.texts()).toEqual(expect.arrayContaining(["Count: 1", "Seen: 1"])));

    // A file of the package still hot-reloads in the new server.
    mark = lines.length;
    const manifest = join(dir, "hypen.json");
    writeFileSync(manifest, readFileSync(manifest, "utf8"));
    await new Promise((r) => setTimeout(r, 500));
    expect(said("was not applied", mark)).toBe(false);

    // ── remove ───────────────────────────────────────────────────────────
    mark = lines.length;
    write(join(dir, "src/components/App/component.hypen"), APP(`Text("no package")`));
    await wait("Reloaded", mark);
    mark = lines.length;
    await removePackage({ projectDir: dir, target: "./vendor/counters", prompter: silent() });
    await wait("Applied", mark);
    expect(said("- Package: ./vendor/counters", mark)).toBe(true);
    const third = await devClient(port);
    stops.push(() => third.close());
    expect(third.texts()).toEqual(expect.arrayContaining(["App: mixed", "no package"]));
    expect(third.texts().some((t) => t.startsWith("Seen:"))).toBe(false);

    // …and it can be added again (nothing of the first install lingers).
    mark = lines.length;
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    await wait("Applied", mark);
    mark = lines.length;
    write(join(dir, "src/components/App/component.hypen"), APP("Mirror {}"));
    await wait("Reloaded", mark);
    const fourth = await devClient(port);
    stops.push(() => fourth.close());
    await fourth.until(() => expect(fourth.texts()).toEqual(expect.arrayContaining(["Seen: 0", "Count: 0"])));
  }, 90_000);

  test("a change that does not resolve is reported and nothing is touched", async () => {
    const dir = app("bad");
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    write(join(dir, "src/components/App/component.hypen"), APP("Mirror {}"));
    const { port, lines, wait, said } = await start(dir);
    const open = await devClient(port);
    stops.push(() => open.close());
    await open.until(() => expect(open.texts()).toContain("Seen: 0"));

    // A second package that was never reviewed (no lock entry, and no such directory).
    const file = join(dir, "hypen.json");
    const good = readFileSync(file, "utf8");
    const config = JSON.parse(good);
    config.wasm.packages["./vendor/nowhere"] = {};
    const mark = lines.length;
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
    await wait("was not applied", mark);
    expect(said("the dev server keeps running what it had", mark)).toBe(true);
    expect(said("Applied", mark)).toBe(false);
    // The open page was not disconnected, and the modules still work.
    expect(open.closed()).toBe(false);
    open.click("Bump the counter", "bump");
    await open.until(() => expect(open.texts()).toEqual(expect.arrayContaining(["Count: 1", "Seen: 1"])));

    // Putting the file back is not a change of set: nothing is swapped.
    const after = lines.length;
    writeFileSync(file, good);
    await new Promise((r) => setTimeout(r, 600));
    expect(said("Applied", after)).toBe(false);
    expect(open.closed()).toBe(false);
  }, 60_000);
});

describe.skipIf(skip)("swapHostedServer: all or nothing", () => {
  async function prebuiltFor(dir: string, installed: boolean): Promise<DevPrebuiltModules> {
    if (installed) await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    return DevPrebuiltModules.create({
      wasm: JSON.parse(readFileSync(join(dir, "hypen.json"), "utf8")).wasm,
      projectRoot: dir,
      serverPackage: serverPackage as unknown as HostedServerPackage,
      print: { error: () => {}, info: () => {} },
    });
  }

  test("a new server that fails to start brings the previous one back", async () => {
    const dir = app("rollback");
    const before = await prebuiltFor(dir, false);
    const after = await prebuiltFor(dir, true);
    const events: string[] = [];
    const printed: string[] = [];
    const serving = await swapHostedServer({
      current: { server: "old", prebuilt: before },
      resolve: async () => after,
      stop: (server) => void events.push(`stop ${server}`),
      start: async () => {
        events.push("start new");
        throw new Error("transpile failed");
      },
      resume: async (server) => void events.push(`resume ${server}`),
      forget: (names) => void events.push(`forget ${[...names].join("+") || "-"}`),
      print: { error: (line) => printed.push(line), info: (line) => printed.push(line) },
    });
    expect(serving).toEqual({ server: "old", prebuilt: before });
    expect(events).toEqual(["stop old", "forget -", "start new", "forget Mirror+AcmeCounters__Counter", "resume old"]);
    expect(printed.join("\n")).toContain("did not start — going back to the previous one");
    expect(printed.join("\n")).toContain("transpile failed");
    expect(printed.join("\n")).not.toContain("Applied");
  });

  test("a configuration that does not resolve never stops the running server", async () => {
    const dir = app("noresolve");
    const before = await prebuiltFor(dir, false);
    const events: string[] = [];
    const serving = await swapHostedServer({
      current: { server: "old", prebuilt: before },
      resolve: async () => {
        throw new Error("not reviewed");
      },
      stop: () => void events.push("stop"),
      start: async () => "new",
      resume: async () => void events.push("resume"),
      forget: () => void events.push("forget"),
      print: { error: () => {}, info: () => {} },
    });
    expect(serving.server).toBe("old");
    expect(events).toEqual([]);
  });

  test("success: the old server stops, its modules are forgotten, the new one serves", async () => {
    const dir = app("ok");
    const before = await prebuiltFor(dir, false);
    const after = await prebuiltFor(dir, true);
    const events: string[] = [];
    const printed: string[] = [];
    const serving = await swapHostedServer({
      current: { server: "old", prebuilt: before },
      resolve: async () => after,
      stop: (server) => void events.push(`stop ${server}`),
      start: async () => (events.push("start new"), "new"),
      resume: async () => void events.push("resume"),
      forget: () => void events.push("forget"),
      print: { error: (line) => printed.push(line), info: (line) => printed.push(line) },
    });
    expect(serving).toEqual({ server: "new", prebuilt: after });
    expect(events).toEqual(["stop old", "forget", "start new"]);
    expect(printed.join("\n")).toContain("+ Package: ./vendor/counters (v1.2.0): Mirror, Counter, Stamp — use Mirror {}");
  });
});
