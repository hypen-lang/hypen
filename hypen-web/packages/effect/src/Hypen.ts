/**
 * Hypen as an Effect UI host.
 *
 * `effect/ui` splits a component into host-neutral logic (`Component.define(…)
 * .logic(…)`: Schemas, `init`, `update`, Commands, Subscriptions) and a view a
 * host adds. `Hypen.component(logic).make({ view })` is that last step for
 * Hypen: the view is a Hypen template, and the result is an ordinary Hypen
 * module definition, usable wherever one is.
 *
 * At run time the logic is mounted on the real Effect UI runtime with a host
 * that draws nothing. The module is the bridge:
 *
 * - a Hypen action named after a Message tag decodes its payload with the
 *   Message Schema and sends it to the component;
 * - every new Model is encoded to JSON with the Model Schema and written to
 *   Hypen state, field by changed field.
 *
 * The Model is the only source of truth; Hypen state is its projection.
 */
import {
  type BindContext,
  type GlobalContext,
  type HypenModuleDefinition,
} from "@hypen-space/core";
import { Cause, Context, Effect, Exit, Layer, Schema, Scope } from "effect";
import { type Component, Renderer } from "effect/ui";
import { HypenEffectError, hint } from "./errors.js";
import {
  type Actions,
  type Ref,
  type Refs,
  type Shape,
  type Tag,
  type Template,
  checkTemplate,
  isTemplate,
  makeActions,
  makeRefs,
  makeTag,
} from "./template.js";

// ---------------------------------------------------------------------------
// The service Commands use to reach Hypen
// ---------------------------------------------------------------------------

/**
 * The Hypen side of a mounted component, for Commands and Subscriptions:
 * the router, the device plane, sibling modules and the event bus.
 *
 * `current` is always the context of the latest activation or action, so
 * `device` carries a live owner for as long as the module is on screen.
 *
 * ```ts
 * const GoHome = Command.make("GoHome", {}, () =>
 *   Effect.gen(function*() {
 *     const hypen = yield* HypenContext
 *     hypen.current.router?.push("/")
 *     return Component.noop
 *   }))
 * ```
 */
export class HypenContext extends Context.Service<
  HypenContext,
  { readonly current: GlobalContext }
>()("@hypen-space/effect/HypenContext") {}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

type TagOf<Msg> = Msg extends { readonly _tag: infer T extends string } ? T : never;

/** What a `view` function receives. */
export interface ViewArgs<Model, Msg> {
  /** The template tag. It picks `@{state.x}` or `@state.x` by position. */
  readonly h: Tag;
  /** The Model's fields as references. */
  readonly state: Refs<Model>;
  /** One action per Message tag. */
  readonly actions: Actions<Msg>;
  /**
   * A keyed list: `forEach(state.tasks, "id", (task) => h`Text("${task.title}")`)`.
   * `key` is a field of the item that identifies it.
   */
  readonly forEach: <T>(
    items: Ref<ReadonlyArray<T>>,
    key: (keyof T & string) | null,
    row: (item: Refs<T>) => Template
  ) => Template;
}

/** The fields of an event a Hypen renderer sends with an action. */
export type EventPayload = Readonly<Record<string, unknown>>;

export type MakeOptions<Props, Model, Msg, Events, R> = {
  /**
   * The module's name: what `module <Name> { … }` and routes refer to.
   * Defaults to the component's name.
   */
  readonly name?: string | undefined;
  /**
   * The Hypen template. A function gets typed `state` and `actions`; a
   * string (a `.hypen` file's contents, say) is checked against the
   * component when the module is defined. Leave it out when the host loads
   * the template itself, and list `actions` instead.
   */
  readonly view?: string | ((args: ViewArgs<Model, Msg>) => Template | string) | undefined;
  /**
   * The Message tags the UI may dispatch. Defaults to the ones the view
   * uses, so a Message only Commands produce (`SucceededSave`) can never be
   * forged by a client. Required without a `view`.
   */
  readonly actions?: ReadonlyArray<TagOf<Msg>> | undefined;
  /**
   * Turns an event's payload into a Message's fields, for the tags whose
   * fields aren't named as the event names them:
   * `payload: { ChangedTitle: (e) => ({ title: e.value }) }`.
   * The result is still decoded by the Message Schema.
   */
  readonly payload?:
    | { readonly [T in TagOf<Msg>]?: (event: EventPayload) => unknown }
    | undefined;
  /**
   * What a `.bind(@state.path)` control sends instead of writing state:
   * `bind: { title: (value) => Message.ChangedTitle({ title: String(value) }) }`.
   */
  readonly bind?: { readonly [path: string]: (value: unknown) => Msg } | undefined;
  /** Messages sent when the module gains or loses the active route. */
  readonly lifecycle?:
    | { readonly activated?: Msg | undefined; readonly deactivated?: Msg | undefined }
    | undefined;
  /** Receives the component's events, as a parent's `onEmit` would. */
  readonly onEvent?: ((event: Events, context: GlobalContext) => void) | undefined;
  /** Hypen's route-level persistence for this module. Default `true`. */
  readonly persist?: boolean | undefined;
} & ({} extends Props
  ? { readonly props?: Props | ((context: GlobalContext) => Props) | undefined }
  : {
      /** The root's props, or a function of the context the module is created in. */
      readonly props: Props | ((context: GlobalContext) => Props);
    }) &
  ([Exclude<R, HypenContext>] extends [never]
    ? { readonly layer?: Layer.Layer<never, unknown, HypenContext> | undefined }
    : {
        /**
         * Everything the component still requires. It is built once per
         * module instance and released when the instance is destroyed.
         */
        readonly layer: Layer.Layer<Exclude<R, HypenContext>, unknown, HypenContext>;
      });

/** A Hypen module definition backed by an Effect UI component. */
export interface HypenEffectModule<Model, Msg, Props = {}, Events = never, R = never>
  extends HypenModuleDefinition<Record<string, unknown>> {
  readonly name: string;
  readonly template?: string;
  /** The component's logic, for `Story` tests. */
  readonly logic: Component.Members<string, Props, Model, Msg, Events, R, never, any>;
}

// ---------------------------------------------------------------------------
// A host that draws nothing
// ---------------------------------------------------------------------------

interface Node {
  parent: Node | undefined;
  readonly children: Array<Node>;
}

/**
 * Logic has an empty view, so the host has almost nothing to do. What it is
 * for is `commit`: the runtime calls it after every flush, which is when a
 * Model changed by a Command or a Subscription is ready to read.
 */
function makeHost(commit: () => void): Renderer.Host<Node> {
  const node = (): Node => ({ parent: undefined, children: [] });
  return {
    createElement: node,
    createText: node,
    setText() {},
    setAttr() {},
    setProp() {},
    insertBefore(parent, child, ref) {
      if (child.parent) this.remove(child);
      child.parent = parent;
      const at = ref ? parent.children.indexOf(ref) : -1;
      if (at === -1) parent.children.push(child);
      else parent.children.splice(at, 0, child);
    },
    remove(child) {
      const siblings = child.parent?.children;
      if (siblings) siblings.splice(siblings.indexOf(child), 1);
      child.parent = undefined;
    },
    parentOf: (child) => child.parent,
    nextOf: (child) => {
      const siblings = child.parent?.children;
      return siblings ? siblings[siblings.indexOf(child) + 1] : undefined;
    },
    setEvents() {},
    elements: "any",
    controlled: new Set(),
    runsMounts: false,
    commit,
  };
}

// ---------------------------------------------------------------------------
// component
// ---------------------------------------------------------------------------

const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

const pretty = (cause: Cause.Cause<unknown>): string => {
  try {
    return Cause.pretty(cause);
  } catch {
    return String(Cause.squash(cause));
  }
};

/**
 * Finishes a component's logic with a Hypen view.
 *
 * ```ts
 * export default Hypen.component(CounterLogic).make({
 *   view: ({ h, state, actions }) => h`
 *     Column {
 *       Text("Count: ${state.count}")
 *       Button { Text("+") }.onClick(${actions.ClickedIncrement})
 *     }`
 * })
 * ```
 */
export const component = <Name extends string, Props, Model, Msg, Events, R>(
  logic: Component.Members<Name, Props, Model, Msg, Events, R, never, any>
): {
  readonly make: (
    options: MakeOptions<Props, Model, Msg, Events, R>
  ) => HypenEffectModule<Model, Msg, Props, Events, R>;
} => ({
  make: (options) => define(logic, options as AnyOptions) as never,
});

type AnyOptions = MakeOptions<any, any, any, any, any> & {
  readonly props?: unknown;
  readonly layer?: Layer.Layer<any, unknown, any>;
};

function define(
  logic: Component.Members<string, any, any, any, any, any, never, any>,
  options: AnyOptions
): HypenEffectModule<any, any, any, any, any> {
  const componentName = logic.definition.name;
  const name = options.name ?? componentName;
  const fail = (message: string): never => {
    throw new HypenEffectError("EFFECT_DEFINITION", `${name}: ${message}`, {
      context: { component: name },
    });
  };

  // -- what the component is ------------------------------------------------

  const cases = (logic.message as { cases?: Record<string, Schema.Top & Shape> }).cases;
  if (!isRecord(cases)) {
    return fail(
      "its `message` Schema has no tagged cases. Hypen actions are named after Message tags, so define messages with UiSchema.TaggedEnum({ … })."
    );
  }
  const tags = Object.keys(cases);
  const modelFields = (logic.model as Shape).fields;
  if (!isRecord(modelFields)) {
    return fail(
      "its `model` Schema is not a Schema.Struct. Hypen state is an object of named fields; wrap the Model in a struct."
    );
  }

  const modelJson = Schema.toCodecJson(logic.model as Schema.Codec<unknown, unknown>);
  const encodeModel = Schema.encodeSync(modelJson);
  const decoders = new Map<string, (input: unknown) => unknown>();
  const decoderOf = (tag: string) => {
    let decode = decoders.get(tag);
    if (!decode) {
      decode = Schema.decodeUnknownSync(
        Schema.toCodecJson(cases[tag] as unknown as Schema.Codec<unknown, unknown>)
      );
      decoders.set(tag, decode);
    }
    return decode;
  };

  const encodeArg = (tag: string, field: string, value: unknown): unknown => {
    const fields = cases[tag]?.fields ?? {};
    const schema = fields[field];
    if (schema === undefined || field === "_tag") {
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        `${name}: actions.${tag}({ ${field} }) — "${field}" is not a field of ${tag}.${hint(
          field,
          Object.keys(fields).filter((f) => f !== "_tag")
        )}`
      );
    }
    try {
      return Schema.encodeSync(
        Schema.toCodecJson(schema as unknown as Schema.Codec<unknown, unknown>)
      )(value);
    } catch (cause) {
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        `${name}: actions.${tag}({ ${field} }) — the value is not a valid ${tag}.${field}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { cause }
      );
    }
  };

  // -- the view ---------------------------------------------------------------

  const bindPaths = Object.keys(options.bind ?? {});
  let template: string | undefined;
  if (typeof options.view === "function") {
    const h = makeTag(encodeArg);
    const built = options.view({
      h,
      state: makeRefs("state"),
      actions: makeActions(tags, encodeArg),
      forEach: (items, key, row) =>
        h`ForEach(items: ${items}${key === null ? "" : h`, key: ${key}`}) {
${row(makeRefs("item"))}
}`,
    });
    template = (isTemplate(built) ? built.source : String(built)).trim();
  } else if (typeof options.view === "string") {
    template = options.view.trim();
  }

  for (const tag of options.actions ?? []) {
    if (!tags.includes(tag)) fail(`actions lists "${tag}", which is not a Message.${hint(tag, tags)}`);
  }
  for (const tag of Object.keys(options.payload ?? {})) {
    if (!tags.includes(tag)) fail(`payload has "${tag}", which is not a Message.${hint(tag, tags)}`);
  }
  for (const path of bindPaths) {
    const head = path.split(".")[0]!;
    if (!(head in modelFields)) {
      fail(`bind has "${path}", but "${head}" is not a field of the Model.${hint(head, Object.keys(modelFields))}`);
    }
  }

  let exposed: ReadonlyArray<string>;
  if (template !== undefined) {
    const facts = checkTemplate(template, {
      name,
      model: logic.model as Shape,
      tags,
      bind: bindPaths,
    });
    exposed = [...new Set([...facts.actions, ...(options.actions ?? [])])];
  } else if (options.actions) {
    exposed = options.actions;
  } else {
    return fail(
      "make() has neither `view` nor `actions`. Without a view to read, list the Message tags the UI may dispatch: actions: [\"…\"]."
    );
  }

  // -- one bridge per module instance ---------------------------------------

  /**
   * A definition is shared by every instance of the module (one per session
   * on a server), and the one thing a handler is given that identifies its
   * instance is the state proxy.
   */
  const bridges = new WeakMap<object, Bridge>();

  class Bridge {
    root: Renderer.Root<Record<string, unknown>, unknown, unknown> | undefined;
    ready: Promise<void> = Promise.resolve();
    crashed: HypenEffectError | undefined;
    private scope: Scope.Closeable | undefined;
    private last: Record<string, unknown> | undefined;
    /** True while a handler is running and can throw the crash itself. */
    private dispatching = false;
    private closed = false;

    constructor(
      readonly state: Record<string, unknown>,
      public context: GlobalContext
    ) {}

    mount(): Promise<void> {
      const bridge = this;
      const props =
        typeof options.props === "function"
          ? (options.props as (context: GlobalContext) => unknown)(this.context)
          : (options.props ?? {});
      const scope = Effect.runSync(Scope.make());
      this.scope = scope;

      const hypen = Layer.succeed(HypenContext, {
        get current() {
          return bridge.context;
        },
      });
      const host = Renderer.layer(makeHost(() => this.sync()));
      const layers = options.layer
        ? Layer.mergeAll(host, hypen, Layer.provide(options.layer, hypen))
        : Layer.mergeAll(host, hypen);

      const program = Effect.gen(function* () {
        const services = yield* Layer.buildWithScope(layers, scope);
        return yield* Renderer.mount(logic, props as never, makeHost(() => {}).createElement("", {}), {
          fallback: (failure) => {
            bridge.crash(failure.cause);
            return null as never;
          },
          ...(options.onEvent
            ? { onEmit: (event: unknown) => options.onEvent!(event, bridge.context) }
            : {}),
        }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(services));
      });

      this.ready = Effect.runPromiseExit(program as Effect.Effect<Renderer.Root<any, any, any>, unknown>).then(
        (exit) => {
          if (Exit.isFailure(exit)) {
            this.close();
            throw new HypenEffectError(
              "EFFECT_MOUNT",
              `${name}: could not mount. ${pretty(exit.cause)}\nA Layer given to make({ layer }) failed to build, or the component needs a service no Layer provides.`,
              { context: { component: name }, cause: Cause.squash(exit.cause) }
            );
          }
          if (this.closed) return;
          this.root = exit.value;
          if (this.crashed) throw this.crashed;
          this.sync();
        }
      );
      return this.ready;
    }

    /** Sends a Message and reads the Model `update` returned, synchronously. */
    send(message: unknown): void {
      const root = this.alive();
      this.dispatching = true;
      try {
        root.send(message);
      } finally {
        this.dispatching = false;
      }
      if (this.crashed) throw this.crashed;
      this.sync();
    }

    alive(): Renderer.Root<Record<string, unknown>, unknown, unknown> {
      if (this.crashed) {
        throw new HypenEffectError(
          "EFFECT_CRASH",
          `${name} stopped earlier and no longer takes actions. First failure: ${this.crashed.message}`,
          { context: { component: name } }
        );
      }
      if (!this.root) {
        throw new HypenEffectError("EFFECT_MOUNT", `${name} is not mounted.`, {
          context: { component: name },
        });
      }
      return this.root;
    }

    /** Writes the Model to Hypen state: only the fields whose value changed. */
    sync(): void {
      const model = this.root?.model();
      if (model === undefined || model === this.last || this.closed) return;
      let encoded: Record<string, unknown>;
      try {
        encoded = encodeModel(model) as Record<string, unknown>;
      } catch (cause) {
        this.report(
          new HypenEffectError(
            "EFFECT_MODEL",
            `${name}: the Model could not be written to Hypen state as JSON: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
            { context: { component: name }, cause }
          )
        );
        return;
      }
      const last = this.last;
      const state = this.state;
      // Plain writes, never `batchStateUpdates`: a batch flushes on the spot,
      // and during an action that is inside the engine's own dispatch. The
      // proxy coalesces these into one flush on the next microtask.
      for (const key of Object.keys(encoded)) {
        if (!last || !Object.is(model[key], last[key])) state[key] = encoded[key];
      }
      if (last) {
        for (const key of Object.keys(last)) if (!(key in encoded)) delete state[key];
      }
      this.last = model;
    }

    crash(cause: Cause.Cause<unknown>): void {
      if (this.crashed) return;
      this.crashed = new HypenEffectError(
        "EFFECT_CRASH",
        `${name} stopped: ${pretty(cause)}\nThe last Model stays on screen. An \`update\` handler threw, or a Command or Subscription died instead of returning a Message; return a Failed… Message from it to handle the failure in the Model.`,
        { context: { component: name }, cause: Cause.squash(cause) }
      );
      // A handler that is running throws it; nothing else would surface it.
      if (!this.dispatching && this.root) this.report(this.crashed);
    }

    /** Surfaces an error raised outside any handler, the way Hypen does. */
    report(error: HypenEffectError): void {
      console.error(error);
      try {
        this.context.emit("error", { message: error.message, error, context: `effect:${name}` });
      } catch {
        // An "error" listener that throws must not take the bridge with it.
      }
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      const scope = this.scope;
      this.scope = undefined;
      if (scope) Effect.runFork(Scope.close(scope, Exit.void));
    }
  }

  const bridgeOf = (state: object): Bridge => {
    const bridge = bridges.get(state);
    if (!bridge) {
      throw new HypenEffectError(
        "EFFECT_MOUNT",
        `${name}: an action arrived for an instance that was never created or is already destroyed.`,
        { context: { component: name } }
      );
    }
    return bridge;
  };

  const decode = (tag: string, payload: unknown): unknown => {
    const mapper = (options.payload as Record<string, ((event: EventPayload) => unknown) | undefined> | undefined)?.[tag];
    let fields: unknown = isRecord(payload) ? payload : {};
    if (mapper) {
      try {
        fields = mapper(fields as EventPayload);
      } catch (cause) {
        throw new HypenEffectError(
          "EFFECT_PAYLOAD",
          `${name}: payload.${tag} threw while reading the event: ${cause instanceof Error ? cause.message : String(cause)}`,
          { context: { component: name, action: tag, payload }, cause }
        );
      }
    }
    try {
      return decoderOf(tag)({ ...(isRecord(fields) ? fields : {}), _tag: tag });
    } catch (cause) {
      const expected = Object.keys(cases[tag]?.fields ?? {}).filter((f) => f !== "_tag");
      throw new HypenEffectError(
        "EFFECT_PAYLOAD",
        `${name}: action "${tag}" did not decode to the ${tag} Message.\n${
          cause instanceof Error ? cause.message : String(cause)
        }\n  ${tag} has ${expected.length ? `fields: ${expected.join(", ")}` : "no fields"}\n  received: ${preview(fields)}\nPass the fields in the view, actions.${tag}({ … }), or map the event with make({ payload: { ${tag}: (event) => ({ … }) } }).`,
        { context: { component: name, action: tag, payload }, cause }
      );
    }
  };

  const onAction = new Map<string, (ctx: { action: { payload?: unknown }; state: object; context: GlobalContext }) => void | Promise<void>>();
  for (const tag of exposed) {
    onAction.set(tag, ({ action, state, context }) => {
      const bridge = bridgeOf(state);
      bridge.context = context;
      const run = () => bridge.send(decode(tag, action.payload));
      // Once mounted, the whole dispatch is synchronous: the state write
      // lands in the handler's first flush, where Hypen stamps `animate:`.
      return bridge.root || bridge.crashed ? run() : bridge.ready.then(run);
    });
  }

  const definition: HypenModuleDefinition<Record<string, unknown>> = {
    name,
    actions: [...exposed],
    stateKeys: Object.keys(modelFields),
    initialState: {},
    ...(template !== undefined ? { template } : {}),
    ...(options.persist !== undefined ? { persist: options.persist } : {}),
    handlers: {
      onAction: onAction as never,
      onCreated: (state, context) => {
        const bridge = new Bridge(state, context!);
        bridges.set(state, bridge);
        return bridge.mount();
      },
      onActivated: (state, context) => {
        const bridge = bridgeOf(state);
        bridge.context = context!;
        if (options.lifecycle?.activated !== undefined) bridge.send(options.lifecycle.activated);
      },
      onDeactivated: (state) => {
        const bridge = bridgeOf(state);
        if (options.lifecycle?.deactivated !== undefined && !bridge.crashed) {
          bridge.send(options.lifecycle.deactivated);
        }
      },
      onDestroyed: (state) => {
        bridges.get(state)?.close();
        bridges.delete(state);
      },
      onBind: ({ path, value, state, context }: BindContext<Record<string, unknown>>) => {
        const toMessage = options.bind?.[path];
        if (!toMessage) {
          throw new HypenEffectError(
            "EFFECT_BIND",
            `${name}: a control bound with .bind(@state.${path}) changed, but ${name}'s state is its Model and only Messages change it. Add  bind: { "${path}": (value) => Message }  to make().${hint(path, bindPaths)}`,
            { context: { component: name, path } }
          );
        }
        const bridge = bridgeOf(state);
        bridge.context = context;
        bridge.send(toMessage(value));
        return true;
      },
    },
  };

  return Object.defineProperty(definition, "logic", {
    value: logic,
    enumerable: false,
  }) as HypenEffectModule<any, any, any, any, any>;
}

function preview(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return String(value);
  }
}
