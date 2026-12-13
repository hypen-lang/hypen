/**
 * Compile-time contract of the adapter. `bun run typecheck` fails if any
 * `@ts-expect-error` below stops being an error: these are the mistakes the
 * types exist to catch.
 */
import { Context, Effect, Layer, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Hypen } from "../src/index.js";

const Message = UiSchema.TaggedEnum({
  ChangedTitle: { value: Schema.String },
  RemovedTask: { id: Schema.String },
  RequestedSave: {},
  SucceededSave: {},
});

class Api extends Context.Service<Api, { readonly save: Effect.Effect<void> }>()("types/Api") {}

class Save extends Command.Service<Save>()("types/Save", { args: {}, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Api;
      return () => api.save.pipe(Effect.as(Message.SucceededSave()));
    })
  );
}

const Def = Component.define({
  name: "Notes",
  props: Schema.Struct({ userId: Schema.String }),
  model: Schema.Struct({
    title: Schema.String,
    tasks: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
    user: Schema.Struct({ name: Schema.String }),
  }),
  message: Message,
});

const Logic = Def.logic({
  init: () => ({ title: "", tasks: [], user: { name: "" } }),
  update: {
    ChangedTitle: ($, { value }) => $.evolve({ title: value }),
    RemovedTask: ($, { id }) => $.evolve({ tasks: (tasks) => tasks.filter((t) => t.id !== id) }),
    RequestedSave: ($) => $.run(Save.make()),
    SucceededSave: ($) => $.model,
  },
}).pipe(Component.provide(Save.layer));

const layer = Layer.succeed(Api, { save: Effect.void });
const props = { userId: "u1" };

// Everything right.
Hypen.component(Logic).make({
  layer,
  props,
  bind: { title: (value) => Message.ChangedTitle({ value: String(value) }) },
  payload: { RemovedTask: (event) => ({ id: event.taskId }) },
  lifecycle: { activated: Message.RequestedSave() },
  view: ({ h, state, actions, forEach }) => h`
    Column {
      Text("${state.title} by ${state.user.name}")
      Input().value(${state.title}).onInput(${actions.ChangedTitle})
      ${forEach(state.tasks, "id", (task) => h`
        Text("${task.label}").onClick(${actions.RemovedTask({ id: task.id })})`)}
    }`,
});

// A Model field that does not exist.
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, view: ({ h, state }) => h`Text("${state.titel}")` });

// A Message that does not exist.
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, view: ({ h, actions }) => h`Button {}.onClick(${actions.Saved})` });

// A Message field that does not exist, and one of the wrong type.
Hypen.component(Logic).make({
  layer,
  props,
  view: ({ h, actions, state }) => {
    // @ts-expect-error
    actions.RemovedTask({ idd: "1" });
    // @ts-expect-error
    actions.RemovedTask({ id: 1 });
    // @ts-expect-error
    actions.RemovedTask({ id: state.tasks });
    // @ts-expect-error
    actions.RemovedTask({ id: state.tasks[0].nope });
    return h`Button {}.onClick(${actions.RemovedTask({ id: state.tasks[0].id })})`;
  },
});

// A list key that is not a field of the item.
Hypen.component(Logic).make({
  layer,
  props,
  view: ({ h, state, forEach }) =>
    // @ts-expect-error
    forEach(state.tasks, "uuid", (task) => h`Text("${task.label}")`),
});

// The component needs Api: leaving the Layer out does not compile.
// @ts-expect-error
Hypen.component(Logic).make({ props, actions: [] });

// The component has required props.
// @ts-expect-error
Hypen.component(Logic).make({ layer, actions: [] });

// `actions`, `payload` and `lifecycle` only take this component's Messages.
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: ["Saved"] });
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], payload: { Saved: () => ({}) } });
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], lifecycle: { activated: { _tag: "Saved" } } });

// A bind must produce one of this component's Messages.
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], bind: { title: (value) => ({ _tag: "Nope", value }) } });

// isRunning takes a Command and gives a boolean reference.
Hypen.component(Logic).make({
  layer,
  props,
  view: ({ h, actions, isRunning }) => {
    // @ts-expect-error
    isRunning("types/Save");
    // @ts-expect-error
    actions.RemovedTask({ id: isRunning(Save) });
    return h`Button {}.disabled(${isRunning(Save)}).onClick(${actions.RequestedSave})`;
  },
});
Hypen.component(Logic).make({ layer, props, actions: [], running: [Save] });
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], running: ["types/Save"] });

// sort and pin must produce this component's Messages, from typed moves.
Hypen.component(Logic).make({
  layer,
  props,
  actions: [],
  sort: { tasks: ({ from, to, fromPath, toPath }) => Message.RemovedTask({ id: `${fromPath}${from}${toPath}${to}` }) },
  pin: { tasks: ({ index, x, y }) => Message.RemovedTask({ id: `${index}${x}${y}` }) },
});
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], sort: { tasks: (move) => ({ _tag: "Moved", ...move }) } });
// @ts-expect-error
Hypen.component(Logic).make({ layer, props, actions: [], sort: { tasks: ({ index }) => Message.RequestedSave() } });

// isRunning per group: the group's fields, as values or references of their type.
class Remove extends Command.Service<Remove>()("types/Remove", {
  args: { id: Schema.String, hard: Schema.Boolean },
  success: Message,
  group: ["id"],
}) {}
Hypen.component(Logic).make({
  layer,
  props,
  view: ({ h, state, forEach, isRunning }) => {
    isRunning(Remove);
    isRunning(Remove, { id: "a" });
    isRunning(Remove, { id: state.title });
    // @ts-expect-error
    isRunning(Remove, { id: 1 });
    // @ts-expect-error
    isRunning(Remove, { id: state.tasks });
    // @ts-expect-error
    isRunning(Remove, { hard: true });
    // @ts-expect-error
    isRunning(Save, { id: "a" });
    return forEach(state.tasks, "id", (task) => h`Text("${isRunning(Remove, { id: task.id })}")`);
  },
});
