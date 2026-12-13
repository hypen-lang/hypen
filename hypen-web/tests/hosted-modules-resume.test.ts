/**
 * A hosted module's state across a session resume (a client reconnect, a
 * dev reload): the session snapshot carries it like an in-process module's,
 * and the resumed session hands it back — the engine seeds the scope with
 * it and skips the module's `init` — where the engine build has the
 * `"resume-state"` hosted feature. Without the feature the module starts
 * from `init`, as before, and says so once at debug level.
 *
 * Engine contract (hypen-engine-rs `wasm/js_modules.rs`):
 *   - free function `hostedFeatures(): string[]` lists `"resume-state"`;
 *   - `WasmEngine.registerHostedModule(scope, component, manifest, config,
 *     actions, state)`: a sixth argument, a plain JSON object.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { HypenApp } from "../packages/core/src/app";
import { BaseEngine } from "../packages/core/src/engine-base";
import { isHostedModuleError } from "../packages/core/src/types";
import { configureLogger, getLogLevel, setLogLevel } from "../packages/core/src/logger";
import { Engine } from "../packages/server/src/engine";
import { RemoteServer } from "../packages/server/src/remote/server";
import { wasmModule } from "../packages/server/src/hosted";
import type { HostedModuleDefinition } from "../packages/core/src/hosted-module";
import { connect, failureLog, fixture, hasFixtures, hasServerEngine } from "./hosted-modules-harness";

const skip = !hasServerEngine || !hasFixtures("seeded_module.wasm", "limits_module.wasm");

/** Whether the engine artifact in the tree can resume a hosted module. */
const resumeSupported = await (async () => {
  if (skip) return false;
  const probe = new Engine();
  await probe.init();
  return probe.supportsHostedResume;
})();

const SEEDED_UI = `Column {
  Text("Seeded: @{state.count}")
  Button { Text("Seeded +1") }.onClick(@actions.increment)
}`;

const seeded = (extra: Partial<Parameters<typeof wasmModule>[0]> = {}): HostedModuleDefinition =>
  wasmModule({ name: "Seeded", component: fixture("seeded_module.wasm"), ui: SEEDED_UI, config: { start: 7 }, ...extra });

function serverWith(ui: string, modules: HostedModuleDefinition[]) {
  const app = new HypenApp();
  const entry = app
    .module("App")
    .defineState({ clicks: 0 })
    .onAction("click", ({ state }) => {
      state.clicks += 1;
    })
    .ui(ui);
  const log = failureLog();
  const server = new RemoteServer().app(app).module("App", entry).wasmModules(modules).hostedModules({ onError: log.onError });
  return { server, failures: log.failures };
}

const APP_UI = `module App { Column { Text("Clicks: @{state.clicks}") Button { Text("Click") }.onClick(@actions.click) Seeded {} } }`;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Two clicks on the in-process module, two on the hosted one, then a reconnect. */
async function bumpAndResume(server: RemoteServer) {
  const first = await connect(server);
  await first.click(first.button("Seeded +1"), "increment");
  await first.click(first.button("Seeded +1"), "increment");
  await first.click(first.button("Click"), "click");
  expect(first.state("seeded")).toEqual({ count: 9 });
  const sessionId = first.session.sessionId!;
  await first.close();
  const resumed = await connect(server, { sessionId });
  cleanups.push(() => resumed.close());
  expect(resumed.session.sessionId).toBe(sessionId);
  return resumed;
}

describe.skipIf(skip)("the snapshot of a session with hosted modules", () => {
  test("holds a running module's state, and nothing for one that is not running", async () => {
    const broken = wasmModule({
      name: "Broken",
      component: fixture("counter_module.wasm"),
      ui: `Text("Broken")`,
      grants: { storage: ["cloud"] },
    });
    const { server } = serverWith(`module App { Column { Seeded {} Broken {} } }`, [seeded(), broken]);
    await server.prepare();
    const client = await connect(server);
    cleanups.push(() => client.close());
    await client.click(client.button("Seeded +1"), "increment");
    const runtime = client.session.hostedModules!;
    expect(runtime.resumableStates!()).toEqual({ seeded: { count: 8 }, broken: { count: 0 } });
    expect(client.session.takeSnapshot().modules).toMatchObject({ seeded: { count: 8 }, app: { clicks: 0 } });

    // A module that is mounted but not running (here: marked so by hand —
    // it could not start, or it crashed) is left out: resuming it from `{}`
    // would skip the `init` it still needs.
    const instances = (runtime as unknown as { instances: Map<string, { registered: boolean }> }).instances;
    instances.get("broken")!.registered = false;
    expect(runtime.resumableStates!().broken).toBeNull();
    const snapshot = client.session.takeSnapshot();
    expect("broken" in snapshot.modules).toBe(false);
    expect(snapshot.modules.seeded).toEqual({ count: 8 });
    instances.get("broken")!.registered = true;
  });
});

describe.skipIf(skip || !resumeSupported)("resume with the engine's resume-state feature", () => {
  test("a hosted module keeps its state across a reconnect, like the in-process module next to it", async () => {
    const { server, failures } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const resumed = await bumpAndResume(server);
    expect(resumed.state("app")).toMatchObject({ clicks: 1 });
    // Not 7 (`init` from the config): the state the session was suspended with.
    expect(resumed.state("seeded")).toEqual({ count: 9 });
    expect(resumed.texts()).toContain("Seeded: 9");
    // It is a live module, not a frozen picture of one.
    await resumed.click(resumed.button("Seeded +1"), "increment");
    expect(resumed.state("seeded")).toEqual({ count: 10 });
    expect(failures).toEqual([]);
  });

  test("the state is consumed once: a fresh session starts from init", async () => {
    const { server } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    await bumpAndResume(server);
    const other = await connect(server);
    cleanups.push(() => other.close());
    expect(other.state("seeded")).toEqual({ count: 7 });
  });

  test("a full reload (every client reconnects) keeps hosted state too", async () => {
    const { server } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const first = await connect(server);
    await first.click(first.button("Seeded +1"), "increment");
    const sessionId = first.session.sessionId!;
    await server.reload();
    // The reload closed the transport (1012); a real socket's close event
    // then tears the session down, which the in-memory transport leaves to us.
    await first.close();
    const resumed = await connect(server, { sessionId });
    cleanups.push(() => resumed.close());
    expect(resumed.state("seeded")).toEqual({ count: 8 });
  });
});

/**
 * The TypeScript half on its own, whatever the engine artifact can do: the
 * engine is told it can resume, and its `registerHostedModule` is watched
 * (and, with a state, answered by the test).
 */
describe.skipIf(skip)("resume: what the session hands the engine", () => {
  type Register = Engine["registerHostedModule"];
  function intercept(withState: (state: Record<string, unknown>, scope: string) => "init" | "refuse") {
    const seen: Array<{ scope: string; state: unknown }> = [];
    const original = BaseEngine.prototype.registerHostedModule;
    const getter = Object.getOwnPropertyDescriptor(BaseEngine.prototype, "supportsHostedResume")!;
    Object.defineProperty(BaseEngine.prototype, "supportsHostedResume", { configurable: true, get: () => true });
    BaseEngine.prototype.registerHostedModule = function (this: BaseEngine, scope, options = {}) {
      seen.push({ scope, state: options.state });
      if (options.state === undefined) return original.call(this, scope, options);
      if (withState(options.state, scope) === "refuse") {
        throw Object.assign(new Error(`[${scope}] the state to resume the module with must be a JSON object`), {
          name: "HostedModuleError",
          code: "invalidState",
          scope,
          stage: "resume",
        });
      }
      const { state: _state, ...rest } = options;
      return original.call(this, scope, rest);
    } as Register;
    cleanups.push(() => {
      BaseEngine.prototype.registerHostedModule = original;
      Object.defineProperty(BaseEngine.prototype, "supportsHostedResume", getter);
    });
    return seen;
  }

  test("the suspended state of each hosted module, once, as a plain object", async () => {
    const seen = intercept(() => "init");
    const { server } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const resumed = await bumpAndResume(server);
    expect(seen).toEqual([
      { scope: "seeded", state: undefined },
      { scope: "seeded", state: { count: 9 } },
    ]);
    // A later session of another client gets none.
    const other = await connect(server);
    cleanups.push(() => other.close());
    expect(seen[2]).toEqual({ scope: "seeded", state: undefined });
    expect(resumed.state("app")).toMatchObject({ clicks: 1 });
  });

  test("a state the engine refuses: the module starts from init, and it is reported", async () => {
    intercept(() => "refuse");
    const { server, failures } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const resumed = await bumpAndResume(server);
    expect(resumed.state("seeded")).toEqual({ count: 7 });
    await resumed.click(resumed.button("Seeded +1"), "increment");
    expect(resumed.state("seeded")).toEqual({ count: 8 });
    expect(failures.map((f) => [f.kind, f.module])).toEqual([["recovered", "Seeded"]]);
    expect(failures[0]!.message).toContain("could not be resumed with the state of the suspended session");
  });

  test("a module that does not accept the state at its first activation is re-initialised", async () => {
    intercept(() => "init");
    const original = BaseEngine.prototype.activateHostedModule;
    let failNext = false;
    BaseEngine.prototype.activateHostedModule = function (this: BaseEngine, scope: string) {
      if (failNext) {
        failNext = false;
        throw new Error("on_activated: state has no field `total`");
      }
      return original.call(this, scope);
    } as typeof original;
    cleanups.push(() => void (BaseEngine.prototype.activateHostedModule = original));

    const { server, failures } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const first = await connect(server);
    await first.click(first.button("Seeded +1"), "increment");
    const sessionId = first.session.sessionId!;
    await first.close();
    failNext = true;
    const resumed = await connect(server, { sessionId });
    cleanups.push(() => resumed.close());
    expect(resumed.state("seeded")).toEqual({ count: 7 });
    await resumed.click(resumed.button("Seeded +1"), "increment");
    expect(resumed.state("seeded")).toEqual({ count: 8 });
    expect(failures.map((f) => f.kind)).toEqual(["recovered"]);
    expect(failures[0]!.message).toContain("did not accept the state of the suspended session");
  });
});

describe.skipIf(skip)("resume without the engine's resume-state feature", () => {
  test("the module starts from init, in-process state is still restored, and it is said once", async () => {
    const getter = Object.getOwnPropertyDescriptor(BaseEngine.prototype, "supportsHostedResume")!;
    Object.defineProperty(BaseEngine.prototype, "supportsHostedResume", { configurable: true, get: () => false });
    cleanups.push(() => void Object.defineProperty(BaseEngine.prototype, "supportsHostedResume", getter));
    const said: string[] = [];
    const level = getLogLevel();
    const record = (tag: string, ...args: unknown[]) => void (tag === "HostedModules" && said.push(String(args[0])));
    configureLogger({ handler: { debug: record, info: () => {}, warn: () => {}, error: () => {} } });
    setLogLevel("debug");
    cleanups.push(() => {
      configureLogger({ handler: undefined });
      setLogLevel(level);
    });

    const { server, failures } = serverWith(APP_UI, [seeded()]);
    await server.prepare();
    const resumed = await bumpAndResume(server);
    expect(resumed.state("app")).toMatchObject({ clicks: 1 });
    expect(resumed.state("seeded")).toEqual({ count: 7 });
    await resumed.click(resumed.button("Seeded +1"), "increment");
    expect(resumed.state("seeded")).toEqual({ count: 8 });
    expect(failures).toEqual([]);

    // A second resume does not say it again.
    const sessionId = resumed.session.sessionId!;
    await resumed.close();
    const again = await connect(server, { sessionId });
    cleanups.push(() => again.close());
    expect(again.state("seeded")).toEqual({ count: 7 });
    expect(said.filter((line) => line.includes('"resume-state"'))).toHaveLength(1);
  });
});

describe("BaseEngine.registerHostedModule({ state })", () => {
  class FakeEngine extends BaseEngine {
    calls: unknown[][] = [];
    constructor(features: unknown) {
      super();
      this.wasmEngine = {
        registerHostedModule: (...args: unknown[]) => {
          this.calls.push(args);
          return { scope: args[0], component: null, instanceId: 1, actions: [] };
        },
      };
      this.initialized = true;
      this.hostedFeatureProbe =
        features === undefined
          ? null
          : () => {
              if (features === "throws") throw new Error("boom");
              return features;
            };
    }
    async init(): Promise<void> {}
    protected unwrapForWasm<T>(value: T): T {
      return value;
    }
  }

  test("the probe never throws, and an engine without the list has no features", () => {
    expect(new FakeEngine(undefined).hostedFeatures()).toEqual([]);
    expect(new FakeEngine("throws").hostedFeatures()).toEqual([]);
    expect(new FakeEngine({ not: "a list" }).hostedFeatures()).toEqual([]);
    expect(new FakeEngine(["resume-state", 7, "x"]).hostedFeatures()).toEqual(["resume-state", "x"]);
    expect(new FakeEngine(["x"]).supportsHostedResume).toBe(false);
    expect(new FakeEngine(["resume-state"]).supportsHostedResume).toBe(true);
  });

  test("the state is the sixth argument, and only when there is one", () => {
    const engine = new FakeEngine(["resume-state"]);
    engine.registerHostedModule("pricing", { component: "pricing", config: { a: 1 } });
    expect(engine.calls[0]).toHaveLength(5);
    engine.registerHostedModule("pricing", { component: "pricing", config: { a: 1 }, state: { count: 3 } });
    expect(engine.calls[1]).toHaveLength(6);
    expect(engine.calls[1]![5]).toEqual({ count: 3 });
  });

  test("an engine without the feature refuses a state instead of silently running init", () => {
    const engine = new FakeEngine([]);
    let thrown: unknown;
    try {
      engine.registerHostedModule("pricing", { state: { count: 3 } });
    } catch (err) {
      thrown = err;
    }
    expect(isHostedModuleError(thrown) && thrown.code).toBe("hostedModulesUnsupported");
    expect(engine.calls).toEqual([]);
  });
});
