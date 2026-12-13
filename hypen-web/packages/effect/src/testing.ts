/**
 * Drives a module made with `Hypen.component(…).make(…)` the way a Hypen
 * host does, without an engine or a renderer: dispatch actions with raw
 * event payloads and read the state the templates would see.
 *
 * The logic itself (every `update` rule, every Command) is better tested
 * with `Story` from `effect/ui/testing`, on `module.logic`. This harness is
 * for the wiring: payload decoding, exposed actions, binds, lifecycle.
 */
import {
  type Action,
  type GlobalContext,
  type HypenModuleDefinition,
  type IEngine,
  HypenError,
  HypenGlobalContext,
  HypenModuleInstance,
} from "@hypen-space/core";

export interface Harness {
  /** Hypen state as templates read it: the Model, JSON-encoded. */
  readonly state: () => Record<string, unknown>;
  /**
   * Dispatches an action as a renderer would, with the event's payload.
   * Rejects with the error the module raised, if any, and with a plain
   * `Error` when the action is not one the module exposes.
   */
  readonly dispatch: (action: string, payload?: unknown) => Promise<void>;
  /** A `.bind(@state.path)` control changing to `value`. */
  readonly bind: (path: string, value: unknown) => Promise<void>;
  readonly activate: () => Promise<void>;
  readonly deactivate: () => Promise<void>;
  readonly destroy: () => Promise<void>;
  /** Every error the module reported, in order, including background ones. */
  readonly errors: ReadonlyArray<unknown>;
  /** The module instance, for what a host does to it directly (`updateState`). */
  readonly instance: HypenModuleInstance<any>;
  /** The actions the module exposes to the UI. */
  readonly actions: ReadonlyArray<string>;
  readonly context: HypenGlobalContext;
}

/**
 * Hypen wraps whatever an action handler throws in an `ActionError`; the
 * error the module raised is its `cause`.
 */
const unwrap = (error: unknown): unknown =>
  error instanceof HypenError && error.code === "ACTION_ERROR" && error.cause instanceof HypenError
    ? error.cause
    : error;

/**
 * Creates one instance of `module`, waits for it to mount and activates it.
 * `context` can replace parts of what handlers and `HypenContext` see, such
 * as `router`.
 */
export const mount = async (
  module: HypenModuleDefinition<any>,
  options?: { readonly router?: GlobalContext["router"]; readonly activate?: boolean }
): Promise<Harness> => {
  const handlers = new Map<string, (action: Action) => void | Promise<void>>();
  const engine = {
    setModule() {},
    registerModule() {},
    updateStateSparse() {},
    onAction: (name: string, handler: (action: Action) => void | Promise<void>) => {
      handlers.set(name, handler);
    },
  } as unknown as IEngine;

  const context = new HypenGlobalContext();
  const errors: Array<unknown> = [];
  context.on("error", (payload) => {
    errors.push((payload as { error?: unknown } | undefined)?.error ?? payload);
  });

  const instance = new HypenModuleInstance(engine, module, options?.router ?? null, context);
  const settle = async (run: () => unknown) => {
    const before = errors.length;
    await run();
    // A restore that could not be used is reported, and the module carries
    // on from `init`: it is in `errors`, not a failure of what just ran.
    const raised = errors.slice(before).map(unwrap).find((e) => !(e instanceof HypenError && e.code === "EFFECT_RESTORE"));
    if (raised !== undefined) throw raised;
  };
  await settle(() => instance.waitForReady());
  if (options?.activate !== false) await settle(() => instance.activate());

  const key = (module.name ?? "").toLowerCase();
  const fire = async (name: string, payload: unknown) => {
    const handler = handlers.get(`__hypen_scoped:${key}:${name}`);
    if (!handler) {
      throw new Error(
        `"${name}" is not an action ${module.name ?? "this module"} exposes. Exposed: ${module.actions.join(", ") || "none"}.`
      );
    }
    return settle(() => handler({ name, payload } as Action));
  };

  return {
    // The live values, not the last flushed snapshot: a test reads state
    // right after a dispatch, before the proxy's microtask flush.
    state: () => JSON.parse(JSON.stringify(instance.getLiveState())) as Record<string, unknown>,
    dispatch: fire,
    bind: (path, value) => fire("__hypen_bind", { path, value }),
    activate: () => settle(() => instance.activate()),
    deactivate: () => settle(() => instance.deactivate()),
    destroy: () => settle(() => instance.destroy()),
    errors,
    instance,
    actions: module.actions,
    context,
  };
};
