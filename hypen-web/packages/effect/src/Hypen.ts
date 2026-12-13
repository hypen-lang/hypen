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
  type DndWrite,
  type DisconnectHandler,
  type ExpireHandler,
  type GlobalContext,
  type HypenModuleDefinition,
  type ReconnectHandler,
  type StateStore,
} from "@hypen-space/core";
import { Cause, Context, Effect, Exit, Layer, Schema, Scope } from "effect";
import { Command, type Component, Renderer } from "effect/ui";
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
  refData,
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
   * Whether a run of the Command is in flight, as `h.isRunning` is in an
   * Effect UI view: `Button { … }.disabled(${isRunning(SaveNote)})`.
   *
   * For a Command with a `group`, pass the group's fields to ask about one
   * group, as values or references. With a list item's field, each row
   * gets its own flag: `isRunning(DeleteTask, { id: task.id })`.
   */
  readonly isRunning: <Args, G extends string>(
    command: Command.Definition<Args, any, boolean, any, G>,
    ...group: [G] extends [never]
      ? []
      : [group?: { readonly [K in G & keyof Args]: Args[K] | Ref<Args[K]> }]
  ) => Ref<boolean>;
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

/** A Command as `isRunning` takes it: a `Command.make` factory or a `Command.Service` class. */
export type AnyCommand = Command.Definition<any, any, boolean, any, any>;

/** A `.sortable().bind(@state.list)` drop: the item at `from` goes to `to`. */
export interface SortMove {
  readonly from: number;
  readonly to: number;
  /** The list the item left and the one it entered; the same for a reorder. */
  readonly fromPath: string;
  readonly toPath: string;
}

/** A `.pinboard().bind(@state.list)` drop: where item `index` was placed. */
export interface PinMove {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  /** The item's state path, `<list>.<index>`. */
  readonly path: string;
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
  /**
   * What dropping an item in a `.sortable().bind(@state.list)` sends, by
   * list path: `sort: { tasks: (move) => Message.MovedTask(move) }`. For
   * lists inside lists, `*` stands for an index: `"columns.*.cards"`.
   */
  readonly sort?: { readonly [path: string]: (move: SortMove) => Msg } | undefined;
  /**
   * What dropping an item on a `.pinboard().bind(@state.list)` sends, by
   * list path. A pinboard without `.bind` keeps its positions in Hypen's
   * reserved `__dnd` state and needs nothing here.
   */
  readonly pin?: { readonly [path: string]: (pin: PinMove) => Msg } | undefined;
  /**
   * The Commands whose in-flight state the template reads as
   * `@{state.__running.<name>}`. A `view` function's `isRunning(Command)`
   * adds to it by itself; list them here for a string template.
   */
  readonly running?: ReadonlyArray<AnyCommand> | undefined;
  /** Messages sent when the module gains or loses the active route. */
  readonly lifecycle?:
    | { readonly activated?: Msg | undefined; readonly deactivated?: Msg | undefined }
    | undefined;
  /** Receives the component's events, as a parent's `onEmit` would. */
  readonly onEvent?: ((event: Events, context: GlobalContext) => void) | undefined;
  /**
   * Whether a connected Remote UI client may replace the Model with the
   * protocol's `updateState` message (Studio's time travel). Default
   * `"ignore"`, unlike a plain module: the Model then only changes through
   * Messages, so what a client can do is exactly the actions the view
   * exposes. Set `"accept"` for a module you want to time-travel.
   */
  readonly clientState?: "accept" | "ignore" | undefined;
  /** Hypen's route-level persistence for this module. Default `true`. */
  readonly persist?: boolean | undefined;
  /**
   * Saves the Model across sessions, as `.persist(store)` does for a plain
   * module. What is stored is the Model's JSON encoding; loading it mounts
   * the component from that Model instead of `init`'s.
   */
  readonly store?: StateStore<Record<string, unknown>> | undefined;
  /**
   * Session hooks of a Remote UI module, passed through. `state` is the
   * Model's JSON encoding, and `restore(saved)` mounts from it. Without
   * `onReconnect`, a resumed session restores what it was suspended with.
   */
  readonly onDisconnect?: DisconnectHandler<Record<string, unknown>> | undefined;
  readonly onReconnect?: ReconnectHandler<Record<string, unknown>> | undefined;
  readonly onExpire?: ExpireHandler | undefined;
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
  const decodeModel = Schema.decodeUnknownSync(modelJson);
  const modelKeys = Object.keys(modelFields);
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

  const encoders = new Map<string, (input: unknown) => unknown>();
  const encoderOf = (tag: string) => {
    let encode = encoders.get(tag);
    if (!encode) {
      encode = Schema.encodeSync(Schema.toCodecJson(cases[tag] as unknown as Schema.Codec<unknown, unknown>));
      encoders.set(tag, encode);
    }
    return encode;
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

  const bindPaths = [
    ...Object.keys(options.bind ?? {}),
    ...Object.keys(options.sort ?? {}),
    ...Object.keys(options.pin ?? {}),
  ];
  // What `state.__running.<key>` stands for: a Command, or one group of it
  // whose fields are values or read from the Model.
  const tracked = new Map<string, Flag>();
  // Per-row flags, `item.__running.<key>`, by the state path of the list.
  const rowFlags = new Map<string, { readonly path: ReadonlyArray<string>; readonly flags: Map<string, Flag> }>();
  const signatures = new Map<string, string>();
  const nameOf = (command: AnyCommand): string => {
    const named = command as unknown as { key?: unknown; name?: unknown };
    const commandName = typeof named.key === "string" ? named.key : named.name;
    if (typeof commandName !== "string" || commandName === "") {
      return fail("isRunning/running was given something that is not a Command.");
    }
    return commandName;
  };
  const slug = (commandName: string) => commandName.replace(/[^\w$]/g, "_");
  const track = (command: AnyCommand): string => {
    const commandName = nameOf(command);
    claim(slug(commandName), commandName);
    tracked.set(slug(commandName), { name: commandName });
    return slug(commandName);
  };
  // Two Commands whose names differ only in punctuation would share a flag.
  const claimed = new Map<string, string>();
  const claim = (key: string, owner: string) => {
    const other = claimed.get(key);
    if (other !== undefined && other !== owner) {
      fail(`isRunning: "${owner}" and "${other}" would both be state.__running.${key}. Rename one of the Commands.`);
    }
    claimed.set(key, owner);
  };
  /** A flag for one group. Returns the reference the template reads. */
  const trackGroup = (command: AnyCommand, group: Record<string, unknown>): Ref<boolean> => {
    const commandName = nameOf(command);
    const declared = (command as unknown as { group?: ReadonlyArray<string> }).group ?? [];
    for (const field of Object.keys(group)) {
      if (!declared.includes(field)) {
        fail(
          `isRunning(${commandName}, { ${field} }) — "${field}" is not one of the Command's group fields.${hint(field, declared)}`
        );
      }
    }
    const fields: Record<string, GroupField> = {};
    let list: ReadonlyArray<string> | undefined;
    let rowName = "";
    for (const [field, value] of Object.entries(group)) {
      const ref = refData(value);
      if (!ref) fields[field] = { value };
      else if (ref.root === "state") fields[field] = { state: ref.path };
      else {
        if (!ref.list) {
          fail(
            `isRunning(${commandName}, { ${field} }) reads a row of a list that is itself inside a list row. Per-row flags need the list to be a field of the Model: forEach(state.list, …).`
          );
        }
        if (list && list.join(".") !== ref.list!.join(".")) {
          fail(`isRunning(${commandName}, …) reads rows of two different lists.`);
        }
        list = ref.list!;
        rowName = ref.root;
        fields[field] = { item: ref.path };
      }
    }
    // One flag per distinct question, however often the view asks it.
    const signature = JSON.stringify([commandName, list, rowName, fields]);
    let key = signatures.get(signature);
    if (key === undefined) {
      key = `${slug(commandName)}_${signatures.size + 1}`;
      signatures.set(signature, key);
      claim(key, signature);
    }
    const flag: Flag = { name: commandName, command, fields };
    if (!list) {
      tracked.set(key, flag);
      return makeRefs<boolean>("state", [RUNNING, key]);
    }
    const at = list.join(".");
    if (!rowFlags.has(at)) rowFlags.set(at, { path: list, flags: new Map() });
    rowFlags.get(at)!.flags.set(key, flag);
    return makeRefs<boolean>(rowName, [RUNNING, key], list);
  };
  for (const command of options.running ?? []) track(command);
  let template: string | undefined;
  let loops = 0;
  if (typeof options.view === "function") {
    const h = makeTag(encodeArg);
    const built = options.view({
      h,
      state: makeRefs("state"),
      actions: makeActions(tags, encodeArg),
      isRunning: ((command: AnyCommand, group?: Record<string, unknown>) =>
        group === undefined
          ? makeRefs<boolean>("state", [RUNNING, track(command)])
          : trackGroup(command, group)) as ViewArgs<any, any>["isRunning"],
      forEach: (items, key, row) => {
        // Each loop names its row, so a loop inside a loop can still read
        // the outer row: with the default `item` both would mean the same.
        const as = `row${++loops}`;
        const list = refData(items)?.root === "state" ? refData(items)!.path : undefined;
        return h`ForEach(items: ${items}, as: ${as}${key !== null && h`, key: ${key}`}) {
${row(makeRefs(as, [], list))}
}`;
      },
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
  for (const path of Object.keys(options.bind ?? {})) {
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
      running: [...tracked.keys()],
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
    private abort: AbortController | undefined;
    /** Saved state that arrived before the first mount began. */
    private pending: Record<string, unknown> | undefined;
    private started = false;
    private last: Record<string, unknown> | undefined;
    /** Which tracked Commands are running, as the last view saw them. */
    private running: Record<string, boolean> = {};
    private lastRunning: Record<string, boolean> | undefined;
    /** Per-row flags by list path: one record per row, in order. */
    private rows: Record<string, ReadonlyArray<Record<string, boolean>>> = {};
    private lastRows: Record<string, string> = {};
    private props: unknown;
    /** Which mount is current: a restore replaces it, and the old one must stay quiet. */
    private generation = 0;
    /** True while a handler is running and can throw the crash itself. */
    private dispatching = false;
    private closed = false;

    constructor(
      readonly state: Record<string, unknown>,
      public context: GlobalContext
    ) {
      this.props =
        typeof options.props === "function"
          ? (options.props as (context: GlobalContext) => unknown)(context)
          : (options.props ?? {});
    }

    /** The first mount: from saved state if any is there, else from `init`. */
    start(): Promise<void> {
      this.started = true;
      if (this.closed) return Promise.resolve();
      const state = this.state;
      const pending = this.pending;
      this.pending = undefined;
      // A StateStore loads its snapshot into state before onCreated runs,
      // and a hibernated session's comes through `initialState`. Either way
      // a Model field that is no longer the `null` placeholder was saved.
      const saved =
        pending || modelKeys.some((key) => state[key] != null)
          ? this.decodeSaved({ ...state, ...pending }, `${name} starts fresh`, true)
          : undefined;
      return this.mount(saved);
    }

    /** Sends now, or once the mount in progress (a restore) is done. */
    sendWhenMounted(message: unknown): void {
      if (this.root || this.crashed) return this.send(message);
      this.ready = this.ready
        .catch(() => {})
        .then(() => this.send(message))
        .catch((error) => this.report(asReportable(error)));
    }

    /** Mounts the logic: from `init`, or from `restored` when given. */
    mount(restored?: Record<string, unknown>): Promise<void> {
      const bridge = this;
      const generation = ++this.generation;
      const scope = Effect.runSync(Scope.make());
      this.scope = scope;
      this.root = undefined;
      this.last = undefined;
      this.crashed = undefined;
      this.running = Object.fromEntries([...tracked.keys()].map((key) => [key, false]));
      this.lastRunning = undefined;
      this.rows = {};
      this.lastRows = {};

      const current = () => generation === this.generation;
      const mounted = hosted(logic, {
        ...(restored === undefined ? {} : { model: restored }),
        // The runtime tells a view which Commands are running, and renders
        // again when that changes. Logic's view is empty; this reads it.
        ...(tracked.size === 0 && rowFlags.size === 0
          ? {}
          : {
              running: (isRunning: IsRunning, model: unknown) => {
                if (!current()) return;
                const next: Record<string, boolean> = {};
                for (const [key, flag] of tracked) next[key] = ask(isRunning, flag, model, undefined);
                this.running = next;
                const rows: Record<string, ReadonlyArray<Record<string, boolean>>> = {};
                for (const [at, { path, flags }] of rowFlags) {
                  const list = read(model, path);
                  rows[at] = Array.isArray(list)
                    ? list.map((item) => {
                        const row: Record<string, boolean> = {};
                        for (const [key, flag] of flags) row[key] = ask(isRunning, flag, model, item);
                        return row;
                      })
                    : [];
                }
                this.rows = rows;
              },
            }),
      });

      const hypen = Layer.succeed(HypenContext, {
        get current() {
          return bridge.context;
        },
      });
      const host = Renderer.layer(makeHost(() => current() && this.sync()));
      const layers = options.layer
        ? Layer.mergeAll(host, hypen, Layer.provide(options.layer, hypen))
        : Layer.mergeAll(host, hypen);

      const program = Effect.gen(function* () {
        const services = yield* Layer.buildWithScope(layers, scope);
        return yield* Renderer.mount(mounted, bridge.props as never, makeHost(() => {}).createElement("", {}), {
          fallback: (failure) => {
            if (current()) bridge.crash(failure.cause);
            return null as never;
          },
          ...(options.onEvent
            ? { onEmit: (event: unknown) => options.onEvent!(event, bridge.context) }
            : {}),
        }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(services));
      });

      // Aborted when this mount is closed, so a Layer that never finishes
      // building does not outlive the instance.
      const abort = new AbortController();
      this.abort = abort;
      return Effect.runPromiseExit(program as Effect.Effect<Renderer.Root<any, any, any>, unknown>, {
        signal: abort.signal,
      }).then(
        (exit) => {
          if (!current() || this.closed) {
            Effect.runFork(Scope.close(scope, Exit.void));
            return;
          }
          if (Exit.isFailure(exit)) {
            this.closeScope();
            throw new HypenEffectError(
              "EFFECT_MOUNT",
              `${name}: could not mount. ${pretty(exit.cause)}\nA Layer given to make({ layer }) failed to build, or the component needs a service no Layer provides.`,
              { context: { component: name }, cause: Cause.squash(exit.cause) }
            );
          }
          this.root = exit.value;
          if (this.crashed) throw this.crashed;
          this.sync();
        }
      );
    }

    /**
     * Replaces the Model with a saved one by mounting again from it: Effect
     * UI has no "set Model", and this is what its own history restore does.
     * Commands and Subscriptions of the old mount are interrupted; `init`'s
     * Commands run again unless marked `Command.skipOnRestore`.
     *
     * `patch` is merged over the current Model's encoding, so a partial
     * update (a sibling's `setState({ count: 5 })`) keeps the other fields.
     */
    restore(patch: Record<string, unknown>): void {
      if (this.closed) return;
      const failed = (error: unknown) =>
        this.report(
          error instanceof HypenEffectError
            ? error
            : new HypenEffectError("EFFECT_MOUNT", `${name}: could not mount again after a restore: ${String(error)}`, {
                context: { component: name },
                cause: error,
              })
        );
      // Before the first mount has begun (a session resumed in memory hands
      // its state over right after creating the instance): start from it,
      // rather than mount from `init` and then again.
      if (!this.started) {
        this.pending = { ...this.pending, ...patch };
        return;
      }
      // Still mounting (the first time, or from an earlier restore): this
      // one applies to whatever that mount produces. Whoever waits on
      // `ready` waits for the new mount too.
      if (!this.root && !this.crashed) {
        this.ready = this.ready.catch(() => {}).then(() => {
          if (!this.root && !this.crashed) return;
          this.restore(patch);
          return this.ready;
        });
        return;
      }
      const model = this.root?.model();
      let base: Record<string, unknown> = {};
      if (model !== undefined) {
        try {
          base = encodeModel(model) as Record<string, unknown>;
        } catch {
          // An unencodable Model was already reported by sync().
        }
      }
      // A patch that doesn't decode leaves the running component alone.
      const restored = this.decodeSaved({ ...base, ...patch }, "is ignored", false);
      if (restored === undefined) return;
      // Unmounted from this moment, so an action that arrives while the new
      // mount builds waits for it instead of reaching the old Model.
      this.closeScope();
      this.crashed = undefined;
      this.ready = this.mount(restored).catch(failed);
    }

    /**
     * The Model a saved JSON encoding stands for, or `undefined` when it
     * cannot be used. That is reported, never thrown: a stale snapshot must
     * not keep the app from starting.
     */
    decodeSaved(
      saved: Record<string, unknown>,
      otherwise: string,
      /**
       * Whether this is state coming back from storage, where the
       * component's own `restore` option applies, or a live update, which
       * is taken as given.
       */
      loading: boolean
    ): Record<string, unknown> | undefined {
      const keep = loading
        ? (logic.definition.restore as false | ((model: unknown, props: unknown) => unknown) | undefined)
        : undefined;
      // The component opted out of restoring, as it would for history.
      if (keep === false) return undefined;
      try {
        let model: Record<string, unknown>;
        try {
          model = decodeModel(saved) as Record<string, unknown>;
        } catch (cause) {
          // A field still holding the `null` placeholder was not in the
          // snapshot: an optional field the saved Model did not have.
          const present = Object.fromEntries(
            Object.entries(saved).filter(([key, value]) => !(value === null && modelKeys.includes(key)))
          );
          if (!loading || Object.keys(present).length === Object.keys(saved).length) throw cause;
          model = decodeModel(present) as Record<string, unknown>;
        }
        return (keep ? keep(model, this.props) : model) as Record<string, unknown>;
      } catch (cause) {
        this.report(
          new HypenEffectError(
            "EFFECT_RESTORE",
            `${name}: saved state does not decode to the Model and ${otherwise}.\n${
              cause instanceof Error ? cause.message : String(cause)
            }\n  saved: ${preview(saved)}\nThis is expected once after the Model's Schema changes. To carry old snapshots over, give the new fields a decoding default in the Schema.`,
            { context: { component: name, saved }, cause }
          )
        );
        return undefined;
      }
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
      if (this.closed || !this.root) return;
      if (tracked.size > 0) {
        const running = this.running;
        const lastRunning = this.lastRunning;
        if (!lastRunning || Object.keys(running).some((key) => running[key] !== lastRunning[key])) {
          this.state[RUNNING] = { ...running };
          this.lastRunning = running;
        }
      }
      const model = this.root.model();
      if (model === undefined) return;
      // A list whose rows carry flags is written again when a flag changes,
      // even though the Model's list did not.
      const stale = new Set<string>();
      const rowsNow: Record<string, string> = {};
      for (const [at, { path }] of rowFlags) {
        rowsNow[at] = JSON.stringify(this.rows[at] ?? []);
        if (rowsNow[at] !== this.lastRows[at]) stale.add(path[0]!);
      }
      if (model === this.last && stale.size === 0) return;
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
      for (const [at, { path }] of rowFlags) {
        encoded = withRows(encoded, path, this.rows[at] ?? []) as Record<string, unknown>;
      }
      const last = this.last;
      const state = this.state;
      // Plain writes, never `batchStateUpdates`: a batch flushes on the spot,
      // and during an action that is inside the engine's own dispatch. The
      // proxy coalesces these into one flush on the next microtask.
      for (const key of Object.keys(encoded)) {
        if (!last || stale.has(key) || !Object.is(model[key], last[key])) state[key] = encoded[key];
      }
      // A Model field the encoding leaves out (an optional one that is
      // absent) must be absent from state too, not left as its placeholder
      // or as what an earlier Model had there.
      for (const key of modelKeys) if (!(key in encoded) && key in state) delete state[key];
      this.lastRows = rowsNow;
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

    private closeScope(): void {
      const scope = this.scope;
      this.scope = undefined;
      this.root = undefined;
      this.abort?.abort();
      this.abort = undefined;
      if (scope) Effect.runFork(Scope.close(scope, Exit.void));
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.generation++;
      this.closeScope();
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

  /**
   * A Message a `bind`, `sort` or `pin` entry built. Its input came from a
   * client, and a TaggedEnum constructor checks nothing, so it gets the
   * check an action's payload gets: it must be a valid Message.
   */
  const checked = (message: unknown, from: string): unknown => {
    const tag = isRecord(message) && typeof message._tag === "string" ? message._tag : undefined;
    try {
      if (tag === undefined || !tags.includes(tag)) throw new Error("it has no _tag of this component's Messages");
      encoderOf(tag)(message);
      return message;
    } catch (cause) {
      throw new HypenEffectError(
        "EFFECT_PAYLOAD",
        `${name}: ${from} produced something that is not a valid Message: ${
          cause instanceof Error ? cause.message : String(cause)
        }\n  produced: ${preview(message)}`,
        { context: { component: name }, cause }
      );
    }
  };

  /** A drop's indexes come from the client: whole and not negative, or nothing happens. */
  const index = (value: unknown, what: string): number => {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
    throw new HypenEffectError("EFFECT_PAYLOAD", `${name}: a drop arrived with ${what} = ${preview(value)}, which is not a list index.`, {
      context: { component: name },
    });
  };

  /** The Message a drop on a bound list stands for. */
  const dndMessage = (write: DndWrite): unknown => {
    const lookup = <M>(table: { readonly [path: string]: M } | undefined, path: string): M | undefined =>
      table?.[path] ?? table?.[path.replace(/(^|\.)\d+(?=\.|$)/g, "$1*")];
    if (write.kind === "reorder") {
      const toMessage = lookup(options.sort, write.fromPath);
      // Both ends must be lists this module sorts: the destination is the
      // client's word too.
      if (toMessage && lookup(options.sort, write.toPath)) {
        return toMessage({
          from: index(write.from, "from"),
          to: index(write.to, "to"),
          fromPath: write.fromPath,
          toPath: write.toPath,
        });
      }
      throw new HypenEffectError(
        "EFFECT_BIND",
        `${name}: an item was dropped in the list bound with .sortable().bind(@state.${write.fromPath}), but ${name}'s state is its Model and only Messages change it. Add  sort: { "${write.fromPath}": (move) => Message }  to make().${hint(write.fromPath, Object.keys(options.sort ?? {}))}`,
        { context: { component: name, path: write.fromPath } }
      );
    }
    const at = write.path.lastIndexOf(".");
    const list = write.path.slice(0, at);
    const toMessage = lookup(options.pin, list);
    if (toMessage) {
      const row = write.path.slice(at + 1);
      return toMessage({
        index: index(/^\d+$/.test(row) ? Number(row) : row, "index"),
        x: write.x,
        y: write.y,
        path: write.path,
      });
    }
    throw new HypenEffectError(
      "EFFECT_BIND",
      `${name}: an item was placed on the pinboard bound with .bind(@state.${list}), but ${name}'s state is its Model and only Messages change it. Add  pin: { "${list}": (pin) => Message }  to make().${hint(list, Object.keys(options.pin ?? {}))}`,
      { context: { component: name, path: write.path } }
    );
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
    stateKeys: tracked.size > 0 ? [...modelKeys, RUNNING] : modelKeys,
    // Every Model field, as `null` until the component mounts. The keys
    // have to be here: Hypen restores a session snapshot only into fields
    // the initial state declares, and `null` accepts any saved value. The
    // real check is the Model Schema's, when the snapshot is decoded.
    initialState: {
      ...Object.fromEntries(modelKeys.map((key) => [key, null])),
      ...(tracked.size > 0
        ? { [RUNNING]: Object.fromEntries([...tracked.keys()].map((key) => [key, false])) }
        : {}),
    },
    ...(template !== undefined ? { template } : {}),
    ...(options.persist !== undefined ? { persist: options.persist } : {}),
    ...(options.store ? { stateStore: options.store } : {}),
    clientState: options.clientState ?? "ignore",
    handlers: {
      onAction: onAction as never,
      onCreated: (state, context) => {
        const bridge = new Bridge(state, context!);
        bridges.set(state, bridge);
        // A StateStore loads its snapshot into state before onCreated runs.
        // So does a resumed session, through `initialState`. Either way a
        // Model field that is no longer the `null` placeholder was saved.
        // The mount begins a microtask later: a session resumed in memory
        // hands its state to `updateState` right after creating the
        // instance, and that must be the Model `init`'s Commands see.
        bridge.ready = Promise.resolve().then(() => bridge.start());
        return bridge.ready;
      },
      onActivated: (state, context) => {
        const bridge = bridgeOf(state);
        bridge.context = context!;
        const message = options.lifecycle?.activated;
        if (message === undefined) return;
        // A restore may be mounting again; the Message waits for it.
        return bridge.root ? bridge.send(message) : bridge.ready.then(() => bridge.send(message));
      },
      onDeactivated: (state) => {
        const bridge = bridgeOf(state);
        const message = options.lifecycle?.deactivated;
        if (message === undefined || bridge.crashed) return;
        return bridge.root ? bridge.send(message) : bridge.ready.then(() => bridge.send(message));
      },
      onDestroyed: (state) => {
        bridges.get(state)?.close();
        bridges.delete(state);
      },
      onStateUpdate: ({ patch, state }) => {
        const bridge = bridges.get(state);
        if (!bridge) return;
        const forModel: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch)) {
          // Fields the Model doesn't have (a router's location key, say)
          // are Hypen's own and go straight to state.
          if (modelKeys.includes(key)) forModel[key] = value;
          else if (key !== RUNNING) state[key] = value;
        }
        if (Object.keys(forModel).length > 0) bridge.restore(forModel);
        return true;
      },
      ...(options.onDisconnect ? { onDisconnect: options.onDisconnect } : {}),
      ...(options.onReconnect ? { onReconnect: options.onReconnect } : {}),
      ...(options.onExpire ? { onExpire: options.onExpire } : {}),
      onDnd: ({ write, state, context }) => {
        const path = write.kind === "reorder" ? write.fromPath : write.path;
        // Not the Model's (a pinboard's reserved `__dnd` positions): Hypen's own.
        if (!modelKeys.includes(path.split(".")[0]!)) return;
        const bridge = bridgeOf(state);
        bridge.context = context;
        bridge.sendWhenMounted(checked(dndMessage(write), "sort/pin"));
        return true;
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
        bridge.sendWhenMounted(checked(toMessage(value), `bind.${path}`));
        return true;
      },
    },
  };

  return Object.defineProperty(definition, "logic", {
    value: logic,
    enumerable: false,
  }) as HypenEffectModule<any, any, any, any, any>;
}

/** The state key running Commands are projected under. */
const RUNNING = "__running";

type IsRunning = (name: string, groupKey: string | undefined) => boolean;

/** Where one field of a Command's group comes from. */
type GroupField =
  | { readonly value: unknown }
  | { readonly state: ReadonlyArray<string> }
  | { readonly item: ReadonlyArray<string> };

/** One question the template asks: is this Command (or this group of it) running? */
interface Flag {
  readonly name: string;
  readonly command?: AnyCommand;
  readonly fields?: Readonly<Record<string, GroupField>>;
}

const read = (from: unknown, path: ReadonlyArray<string>): unknown => {
  let at = from;
  for (const segment of path) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[segment];
  }
  return at;
};

/**
 * Answers a flag from the runtime's running signal. A group's key is the
 * one Effect UI itself derives: `Command.interrupt` names a Command's group
 * exactly as a run of it is named. Values are read from the Model, so they
 * are the types the Command's args take.
 */
function ask(isRunning: IsRunning, flag: Flag, model: unknown, item: unknown): boolean {
  if (!flag.fields || !flag.command) return isRunning(flag.name, undefined);
  const group: Record<string, unknown> = {};
  for (const [field, source] of Object.entries(flag.fields)) {
    group[field] =
      "value" in source ? source.value : "state" in source ? read(model, source.state) : read(item, source.item);
  }
  try {
    const groupKey = Command.interrupt(flag.command as never, group as never).groupKey;
    return groupKey !== undefined && isRunning(flag.name, groupKey);
  } catch {
    // Values that aren't a valid group (a row still loading) name no run.
    return false;
  }
}

/** `encoded` with each row of the list at `path` carrying its flags. */
function withRows(
  encoded: unknown,
  path: ReadonlyArray<string>,
  rows: ReadonlyArray<Record<string, boolean>>
): unknown {
  if (path.length === 0) {
    return Array.isArray(encoded)
      ? encoded.map((item, index) => (isRecord(item) ? { ...item, [RUNNING]: rows[index] ?? {} } : item))
      : encoded;
  }
  if (!isRecord(encoded)) return encoded;
  const [head, ...rest] = path;
  return { ...encoded, [head!]: withRows(encoded[head!], rest, rows) };
}

/**
 * The logic as this host mounts it.
 *
 * With `model`, it starts from that Model instead of `init`'s. `init` still
 * runs, for the Commands it issues; the ones marked `Command.skipOnRestore`
 * are dropped, as history restore drops them.
 *
 * With `running`, each render hands over the runtime's "is this Command
 * running" function before the (empty) view runs.
 */
function hosted<L extends Component.Members<string, any, any, any, any, any, never, any>>(
  logic: L,
  options: {
    readonly model?: unknown;
    readonly running?: (isRunning: IsRunning, model: unknown) => void;
  }
): L {
  if (!("model" in options) && !options.running) return logic;
  return new Proxy(logic, {
    get(target, prop, receiver) {
      if (prop === "init" && "model" in options) {
        return (props: unknown) => {
          const next = target.init(props) as unknown;
          if (isRecord(next) && Array.isArray(next.commands)) {
            return {
              ...next,
              model: options.model,
              commands: next.commands.filter((command) => !(command as { skipOnRestore?: boolean }).skipOnRestore),
            };
          }
          return options.model;
        };
      }
      if (prop === "view" && options.running) {
        const report = options.running;
        const view = target.view as (...args: Array<unknown>) => unknown;
        return (...args: Array<unknown>) => {
          const isRunning = args[2] as IsRunning | undefined;
          // The first render has none: nothing can be running yet.
          report(isRunning ?? (() => false), args[0]);
          return view(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function asReportable(error: unknown): HypenEffectError {
  return error instanceof HypenEffectError
    ? error
    : new HypenEffectError("EFFECT_CRASH", error instanceof Error ? error.message : String(error), { cause: error });
}

function preview(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return String(value);
  }
}
