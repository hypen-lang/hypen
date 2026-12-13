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
