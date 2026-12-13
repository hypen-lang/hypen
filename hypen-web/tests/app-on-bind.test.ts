import { describe, expect, test } from "bun:test";
import { app, HypenModuleInstance, type IEngine } from "../packages/core/src/app";
import type { Action } from "../packages/core/src/types";

function setup(onBind?: (ctx: { path: string; value: unknown; state: any }) => boolean | void) {
  const handlers = new Map<string, (action: Action) => unknown>();
  const engine = {
    setModule() {},
    registerModule() {},
    updateStateSparse() {},
    onAction: (name: string, handler: (action: Action) => unknown) => handlers.set(name, handler),
  } as unknown as IEngine;
  const definition = app.defineState({ name: "", seen: [] as string[] }).build();
  if (onBind) definition.handlers.onBind = onBind;
  const instance = new HypenModuleInstance(engine, definition);
  const bind = (path: string, value: unknown) =>
    handlers.get("__hypen_scoped::__hypen_bind")!({ name: "__hypen_bind", payload: { path, value } });
  return { instance, bind };
}

describe("handlers.onBind", () => {
  test("without it, a bind writes state", () => {
    const { instance, bind } = setup();
    bind("name", "Ada");
    expect(instance.getLiveState().name).toBe("Ada");
  });

  test("returning true claims the write", () => {
    const { instance, bind } = setup(({ path, value, state }) => {
      state.seen.push(`${path}=${value}`);
      return true;
    });
    bind("name", "Ada");
    expect(instance.getLiveState().name).toBe("");
    expect([...instance.getLiveState().seen]).toEqual(["name=Ada"]);
  });

  test("returning nothing lets the write through", () => {
    const { instance, bind } = setup(() => {});
    bind("name", "Ada");
    expect(instance.getLiveState().name).toBe("Ada");
  });

  test("a throw skips the write and is reported like an action error", async () => {
    const { instance, bind } = setup(() => {
      throw new Error("no");
    });
    const errors: unknown[] = [];
    (instance as any).globalContext.on("error", (e: unknown) => errors.push(e));
    await bind("name", "Ada");
    expect(instance.getLiveState().name).toBe("");
    expect(errors).toHaveLength(1);
  });
});

describe("handlers.onStateUpdate", () => {
  const make = (onStateUpdate?: (ctx: { patch: any; state: any }) => boolean | void) => {
    const engine = { setModule() {}, registerModule() {}, updateStateSparse() {}, onAction() {} } as unknown as IEngine;
    const definition = app.defineState({ name: "", seen: [] as string[] }).build();
    if (onStateUpdate) definition.handlers.onStateUpdate = onStateUpdate;
    return new HypenModuleInstance(engine, definition);
  };

  test("without it, updateState merges", () => {
    const instance = make();
    instance.updateState({ name: "Ada" });
    expect(instance.getLiveState().name).toBe("Ada");
  });

  test("returning true claims the update", () => {
    const instance = make(({ patch, state }) => {
      state.seen.push(Object.keys(patch).join());
      return true;
    });
    instance.updateState({ name: "Ada" });
    expect(instance.getLiveState().name).toBe("");
    expect([...instance.getLiveState().seen]).toEqual(["name"]);
  });

  test("returning nothing lets it merge", () => {
    const instance = make(() => {});
    instance.updateState({ name: "Ada" });
    expect(instance.getLiveState().name).toBe("Ada");
  });
});

describe("handlers.onDnd", () => {
  const make = (onDnd?: (ctx: { write: any; state: any }) => boolean | void) => {
    const handlers = new Map<string, (action: Action) => unknown>();
    const engine = {
      setModule() {},
      registerModule() {},
      updateStateSparse() {},
      onAction: (name: string, handler: (action: Action) => unknown) => handlers.set(name, handler),
    } as unknown as IEngine;
    const definition = app.defineState({ list: ["a", "b", "c"], seats: [{ x: 0, y: 0 }], log: [] as string[] }).build();
    if (onDnd) definition.handlers.onDnd = onDnd;
    const instance = new HypenModuleInstance(engine, definition);
    const fire = (name: string, payload: unknown) =>
      handlers.get(`__hypen_scoped::${name}`)!({ name, payload } as Action);
    return { instance, fire };
  };

  test("without it, reorder and pin write state", () => {
    const { instance, fire } = make();
    fire("__hypen_reorder", { path: "list", from: 0, to: 2 });
    fire("__hypen_pin", { path: "seats.0", x: 5, y: 6 });
    expect([...instance.getLiveState().list]).toEqual(["b", "c", "a"]);
    expect({ ...instance.getLiveState().seats[0] }).toEqual({ x: 5, y: 6 });
  });

  test("returning true claims the write, with the normalised outcome", () => {
    const { instance, fire } = make(({ write, state }) => {
      state.log.push(JSON.stringify(write));
      return true;
    });
    fire("__hypen_reorder", { path: "list", from: 0, to: 2 });
    fire("__hypen_pin", { path: "seats.0", x: 5, y: 6 });
    expect([...instance.getLiveState().list]).toEqual(["a", "b", "c"]);
    expect({ ...instance.getLiveState().seats[0] }).toEqual({ x: 0, y: 0 });
    expect([...instance.getLiveState().log]).toEqual([
      '{"kind":"reorder","fromPath":"list","from":0,"toPath":"list","to":2}',
      '{"kind":"pin","path":"seats.0","x":5,"y":6,"xKey":"x","yKey":"y"}',
    ]);
  });

  test("returning nothing lets it through; a throw does not", () => {
    const through = make(() => {});
    through.fire("__hypen_reorder", { path: "list", from: 0, to: 2 });
    expect([...through.instance.getLiveState().list]).toEqual(["b", "c", "a"]);

    const refused = make(() => {
      throw new Error("no");
    });
    refused.fire("__hypen_reorder", { path: "list", from: 0, to: 2 });
    expect([...refused.instance.getLiveState().list]).toEqual(["a", "b", "c"]);
  });
});

describe("clientState", () => {
  const make = (clientState?: "accept" | "ignore") => {
    const engine = { setModule() {}, registerModule() {}, updateStateSparse() {}, onAction() {} } as unknown as IEngine;
    const definition = app.defineState({ name: "" }).build();
    if (clientState) definition.clientState = clientState;
    return new HypenModuleInstance(engine, definition);
  };

  test("a client override applies by default and with accept", () => {
    for (const setting of [undefined, "accept"] as const) {
      const instance = make(setting);
      expect(instance.applyClientState({ name: "Ada" })).toBe(true);
      expect(instance.getLiveState().name).toBe("Ada");
    }
  });

  test("ignore drops a client override and nothing else", () => {
    const instance = make("ignore");
    expect(instance.applyClientState({ name: "Ada" })).toBe(false);
    expect(instance.getLiveState().name).toBe("");
    instance.updateState({ name: "Grace" }); // the server's own writes still apply
    expect(instance.getLiveState().name).toBe("Grace");
  });
});
