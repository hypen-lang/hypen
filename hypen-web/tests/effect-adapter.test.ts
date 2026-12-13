import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Hypen, HypenContext, HypenEffectError } from "../packages/effect/src/index";
import { mount } from "../packages/effect/src/testing";
import { Engine } from "../packages/server/src/engine";
import { HypenModuleInstance } from "../packages/core/src/app";
import { dispatchUIAction } from "../packages/core/src/ui-action";
import type { Patch } from "../packages/core/src/types";

const Task = Schema.Struct({ id: Schema.String, title: Schema.String, done: Schema.Boolean });

const Message = UiSchema.TaggedEnum({
  ChangedDraft: { value: Schema.String },
  ChangedVolume: { value: Schema.FiniteFromString },
  AddedTask: {},
  ToggledTask: { id: Schema.String },
  RequestedSave: {},
  SucceededSave: { at: Schema.Date },
  FailedSave: { reason: Schema.String },
  Ticked: {},
  Activated: {},
  Deactivated: {},
  Exploded: {},
});

class Api extends Context.Service<Api, { readonly save: (n: number) => Effect.Effect<Date, string> }>()(
  "test/Api"
) {}

class Save extends Command.Service<Save>()("test/Save", { args: { count: Schema.Number }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Api;
      return ({ count }) =>
        api.save(count).pipe(
          Effect.match({
            onSuccess: (at) => Message.SucceededSave({ at }),
            onFailure: (reason) => Message.FailedSave({ reason }),
          })
        );
    })
  );
}

const Model = Schema.Struct({
  draft: Schema.String,
  volume: Schema.Number,
  tasks: Schema.Array(Task),
  saving: Schema.Boolean,
  savedAt: Schema.NullOr(Schema.Date),
  error: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  ticks: Schema.Number,
});

const TodoLogic = Component.define({ name: "Todo", model: Model, message: Message })
  .logic({
    init: () => ({
      draft: "",
      volume: 0,
      tasks: [],
      saving: false,
      savedAt: null,
      error: null,
      active: false,
      ticks: 0,
    }),
    update: {
      ChangedDraft: ($, { value }) => $.evolve({ draft: value }),
      ChangedVolume: ($, { value }) => $.evolve({ volume: value }),
      AddedTask: ($) =>
        $.evolve({
          draft: "",
          tasks: (tasks) => [...tasks, { id: `t${tasks.length + 1}`, title: $.model.draft, done: false }],
        }),
      ToggledTask: ($, { id }) =>
        $.evolve({ tasks: (tasks) => tasks.map((t) => (t.id === id ? { ...t, done: !t.done } : t)) }),
      RequestedSave: ($) =>
        $.evolve({ saving: true, error: null }).run(Save.make({ count: $.model.tasks.length })),
      SucceededSave: ($, { at }) => $.evolve({ saving: false, savedAt: at }),
      FailedSave: ($, { reason }) => $.evolve({ saving: false, error: reason }),
      Ticked: ($) => $.evolve({ ticks: (n) => n + 1 }),
      Activated: ($) => $.evolve({ active: true }),
      Deactivated: ($) => $.evolve({ active: false }),
      Exploded: () => {
        throw new Error("kaboom");
      },
    },
  })
  .pipe(Component.provide(Save.layer));

const apiOk = Layer.succeed(Api, {
  save: () => Effect.sleep("5 millis").pipe(Effect.as(new Date("2026-01-02T03:04:05.000Z"))),
});

const Todo = Hypen.component(TodoLogic).make({
  layer: apiOk,
  lifecycle: { activated: Message.Activated(), deactivated: Message.Deactivated() },
  bind: { draft: (value) => Message.ChangedDraft({ value: String(value) }) },
  view: ({ h, state, actions, forEach }) => h`
    Column {
      // don't trip on the apostrophe
      Text("Draft: ${state.draft} (${state.tasks})")
      Input(placeholder: ${"What's next?"}).value(${state.draft}).onInput(${actions.ChangedDraft})
      Input(placeholder: "bound").bind(${state.draft})
      Slider {}.onChange(${actions.ChangedVolume})
      Button { Text("Add") }.onClick(${actions.AddedTask})
      ${forEach(state.tasks, "id", (task) => h`
        Row {
          Text("${task.title}")
          Checkbox {}.onChange(${actions.ToggledTask({ id: task.id })})
        }`)}
      Button { Text("Save") }.onClick(${actions.RequestedSave})
      Button { Text("Boom") }.onClick(${actions.Exploded})
    }`,
});

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe("@hypen-space/effect", () => {
  test("the view is rendered with the right binding syntax in each position", () => {
    expect(Todo.template).toContain('Text("Draft: @{state.draft} (@{state.tasks})")');
    expect(Todo.template).toContain('Input(placeholder: "What\'s next?").value(@state.draft).onInput(@actions.ChangedDraft)');
    expect(Todo.template).toContain('ForEach(items: @state.tasks, as: "row1", key: "id") {');
    expect(Todo.template).toContain('Text("@{row1.title}")');
    expect(Todo.template).toContain(".onChange(@actions.ToggledTask, id: @row1.id)");
  });

  test("only the Messages the view dispatches are exposed as actions", async () => {
    expect([...Todo.actions].sort()).toEqual(
      ["AddedTask", "ChangedDraft", "ChangedVolume", "Exploded", "RequestedSave", "ToggledTask"].sort()
    );
    const app = await mount(Todo);
    // A client cannot forge the result of a Command.
    expect(app.dispatch("SucceededSave", { at: "2020-01-01T00:00:00.000Z" })).rejects.toThrow(
      /not an action Todo exposes/
    );
  });

  test("init fills state, actions decode to Messages and update the Model", async () => {
    const app = await mount(Todo);
    expect(app.state()).toMatchObject({ draft: "", tasks: [], saving: false, active: true });

    await app.dispatch("ChangedDraft", { type: "input", timestamp: 1, value: "Milk" });
    expect(app.state().draft).toBe("Milk");
    await app.dispatch("AddedTask", { type: "click", timestamp: 2 });
    expect(app.state()).toMatchObject({ draft: "", tasks: [{ id: "t1", title: "Milk", done: false }] });
    await app.dispatch("ToggledTask", { id: "t1" });
    expect((app.state().tasks as Array<{ done: boolean }>)[0]!.done).toBe(true);
  });

  test("the Message Schema decodes the payload: a Slider's string becomes a number", async () => {
    const app = await mount(Todo);
    await app.dispatch("ChangedVolume", { type: "change", value: "73" });
    expect(app.state().volume).toBe(73);
  });

  test("a payload that does not decode is a readable error and changes nothing", async () => {
    const app = await mount(Todo);
    const error = await app.dispatch("ChangedVolume", { value: "loud" }).then(
      () => undefined,
      (e) => e
    );
    expect(error).toBeInstanceOf(HypenEffectError);
    expect(error.code).toBe("EFFECT_PAYLOAD");
    expect(error.message).toContain('action "ChangedVolume" did not decode');
    expect(error.message).toContain('received: {"value":"loud"}');
    expect(app.state().volume).toBe(0);
    // The component is still alive.
    await app.dispatch("ChangedVolume", { value: "5" });
    expect(app.state().volume).toBe(5);
  });

  test("a Command's result reaches state, encoded to JSON by the Model Schema", async () => {
    const app = await mount(Todo);
    await app.dispatch("RequestedSave", {});
    expect(app.state().saving).toBe(true);
    await tick();
    expect(app.state()).toMatchObject({ saving: false, savedAt: "2026-01-02T03:04:05.000Z", error: null });
  });

  test("a typed failure is a Message, not a crash", async () => {
    const Failing = Hypen.component(TodoLogic).make({
      name: "Failing",
      layer: Layer.succeed(Api, { save: () => Effect.fail("offline") }),
      actions: ["RequestedSave"],
    });
    const app = await mount(Failing);
    await app.dispatch("RequestedSave");
    await tick();
    expect(app.state()).toMatchObject({ saving: false, error: "offline" });
    expect(app.errors).toEqual([]);
  });

  test(".bind sends the Message from `bind` instead of writing state", async () => {
    const app = await mount(Todo);
    await app.bind("draft", "Eggs");
    expect(app.state().draft).toBe("Eggs");
    await app.dispatch("AddedTask");
    expect((app.state().tasks as Array<{ title: string }>)[0]!.title).toBe("Eggs");

    const error = await app.bind("volume", 3).then(
      () => undefined,
      (e) => e
    );
    expect(error.code).toBe("EFFECT_BIND");
    expect(app.state().volume).toBe(0);
  });

  test("lifecycle Messages follow activation", async () => {
    const app = await mount(Todo);
    expect(app.state().active).toBe(true);
    await app.deactivate();
    expect(app.state().active).toBe(false);
    await app.activate();
    expect(app.state().active).toBe(true);
  });

  test("an update that throws stops the component, keeps the last Model and says why", async () => {
    const app = await mount(Todo);
    await app.dispatch("ChangedDraft", { value: "keep me" });
    const error = await app.dispatch("Exploded").then(
      () => undefined,
      (e) => e
    );
    expect(error.code).toBe("EFFECT_CRASH");
    expect(error.message).toContain("kaboom");
    expect(app.state().draft).toBe("keep me");
    const later = await app.dispatch("AddedTask").then(
      () => undefined,
      (e) => e
    );
    expect(later.message).toContain("stopped earlier");
  });

  test("Subscriptions run for the life of the instance and stop on destroy", async () => {
    const ClockMessage = UiSchema.TaggedEnum({ Ticked: {} });
    const Clock = Component.define({
      name: "Clock",
      model: Schema.Struct({ ticks: Schema.Number }),
      message: ClockMessage,
    }).logic({
      init: () => ({ ticks: 0 }),
      update: { Ticked: ($) => $.evolve({ ticks: (n) => n + 1 }) },
      subscriptions: () => [
        Subscription.make("ticks", Stream.tick("5 millis").pipe(Stream.as(ClockMessage.Ticked()))),
      ],
    });
    const app = await mount(Hypen.component(Clock).make({ actions: [] }));
    await tick(40);
    const seen = app.state().ticks as number;
    expect(seen).toBeGreaterThan(1);
    await app.destroy();
    await tick(30);
    const after = app.state().ticks as number;
    await tick(30);
    expect(app.state().ticks).toBe(after);
    expect(app.errors).toEqual([]);
  });

  test("Commands reach Hypen through HypenContext", async () => {
    const Msg = UiSchema.TaggedEnum({ RequestedHome: {}, Navigated: { to: Schema.String } });
    const GoHome = Command.make("GoHome", {}, () =>
      Effect.gen(function* () {
        const hypen = yield* HypenContext;
        hypen.current.emit("navigate", "/home");
        return Msg.Navigated({ to: "/home" });
      })
    );
    const Nav = Component.define({
      name: "Nav",
      model: Schema.Struct({ at: Schema.String }),
      message: Msg,
    }).logic({
      init: () => ({ at: "/" }),
      update: {
        RequestedHome: ($) => $.run(GoHome.make()),
        Navigated: ($, { to }) => $.evolve({ at: to }),
      },
    });
    const app = await mount(
      Hypen.component(Nav).make({ view: ({ h, actions }) => h`Button {}.onClick(${actions.RequestedHome})` })
    );
    const seen: Array<unknown> = [];
    app.context.on("navigate", (to) => seen.push(to));
    await app.dispatch("RequestedHome");
    await tick();
    expect(seen).toEqual(["/home"]);
    expect(app.state().at).toBe("/home");
  });

  test("a Layer that fails to build is a mount error naming the cause", async () => {
    const Broken = Hypen.component(TodoLogic).make({
      name: "Broken",
      layer: Layer.effect(Api, Effect.fail("no database")),
      actions: [],
    });
    const error = await mount(Broken).then(
      () => undefined,
      (e) => e
    );
    expect(error.code).toBe("EFFECT_MOUNT");
    expect(error.message).toContain("no database");
  });

  describe("definition-time checks", () => {
    const make = (view: string, extra: object = {}) =>
      Hypen.component(TodoLogic).make({ layer: apiOk, view, ...extra });
    const problem = (run: () => unknown): HypenEffectError => {
      try {
        run();
      } catch (e) {
        return e as HypenEffectError;
      }
      throw new Error("expected a definition error");
    };

    test("a string template is checked against Messages and Model, with suggestions", () => {
      const error = problem(() =>
        make(`Column {
          Text("@{state.draf}")
          Text("@{state.tasks.length > 0 ? state.eror : ''}")
          Input().value(@state.volum)
          Button {}.onClick(@actions.AddTask)
        }`)
      );
      expect(error.code).toBe("EFFECT_TEMPLATE");
      expect(error.message).toContain("4 problems");
      expect(error.message).toContain('line 2: state.draf — "draf" is not a field of the Model. Did you mean "draft"?');
      expect(error.message).toContain('"eror" is not a field of the Model. Did you mean "error"?');
      expect(error.message).toContain('Did you mean "volume"?');
      expect(error.message).toContain('line 5: @actions.AddTask is not a Message of Todo. Did you mean "AddedTask"?');
    });

    test("a valid string template passes and exposes what it dispatches", () => {
      const module = make(`Button { Text("@{state.draft}") }.onClick(@actions.AddedTask) // @actions.Nope`);
      expect(module.actions).toEqual(["AddedTask"]);
    });

    test(".bind without a bind entry is refused up front", () => {
      const error = problem(() => make(`Input().bind(@state.volume)`));
      expect(error.message).toContain(".bind(@state.volume) would write state directly");
    });

    test("a literal action argument is encoded by the field's Schema, and checked", () => {
      const module = Hypen.component(TodoLogic).make({
        layer: apiOk,
        view: ({ h, actions }) => h`Button {}.onClick(${actions.SucceededSave({ at: new Date(0) })})`,
      });
      expect(module.template).toBe('Button {}.onClick(@actions.SucceededSave, at: "1970-01-01T00:00:00.000Z")');
      const error = problem(() =>
        Hypen.component(TodoLogic).make({
          layer: apiOk,
          view: ({ h, actions }) => h`Button {}.onClick(${(actions.ToggledTask as any)({ idd: "x" })})`,
        })
      );
      expect(error.message).toContain('"idd" is not a field of ToggledTask. Did you mean "id"?');
    });

    test("an action inside a string literal is refused", () => {
      const error = problem(() =>
        Hypen.component(TodoLogic).make({
          layer: apiOk,
          view: ({ h, actions }) => h`Button("${actions.AddedTask}")`,
        })
      );
      expect(error.message).toContain("interpolated inside a string literal");
    });

    test("neither view nor actions is refused", () => {
      const error = problem(() => Hypen.component(TodoLogic).make({ layer: apiOk }));
      expect(error.code).toBe("EFFECT_DEFINITION");
    });
  });

  test("the README counter", async () => {
    const Msg = UiSchema.TaggedEnum({
      ClickedIncrement: {},
      ChangedStep: { value: Schema.FiniteFromString },
    });
    const CounterLogic = Component.define({
      name: "Counter",
      model: Schema.Struct({ count: Schema.Number, step: Schema.Number }),
      message: Msg,
    }).logic({
      init: () => ({ count: 0, step: 1 }),
      update: {
        ClickedIncrement: ($) => $.evolve({ count: (n) => n + $.model.step }),
        ChangedStep: ($, { value }) => $.evolve({ step: value }),
      },
    });
    const Counter = Hypen.component(CounterLogic).make({
      view: ({ h, state, actions }) => h`
        Column {
          Text("Count: ${state.count}")
          Slider {}.value(${state.step}).onChange(${actions.ChangedStep})
          Button { Text("+") }.onClick(${actions.ClickedIncrement})
        }`,
    });
    const app = await mount(Counter);
    await app.dispatch("ChangedStep", { type: "change", value: "5" });
    await app.dispatch("ClickedIncrement");
    expect(app.state()).toEqual({ count: 5, step: 5 });
    expect(Counter.logic).toBe(CounterLogic);
  });

  describe("persistence and session restore", () => {
    const Msg = UiSchema.TaggedEnum({
      ClickedIncrement: {},
      Loaded: { n: Schema.Number },
      Started: {},
    });
    let loads = 0;
    const Load = Command.make("Load", {}, () =>
      Effect.sync(() => {
        loads++;
        return Msg.Loaded({ n: loads });
      })
    );
    const Start = Command.make("Start", {}, () => Effect.succeed(Msg.Started()));
    const define = (restore?: false | ((model: any) => any)) =>
      Component.define({
        name: "Saved",
        model: Schema.Struct({
          count: Schema.Number,
          loads: Schema.Number,
          starts: Schema.Number,
          since: Schema.Date,
        }),
        message: Msg,
        ...(restore !== undefined ? { restore } : {}),
      }).logic({
        init: ($) =>
          $.set({ count: 0, loads: 0, starts: 0, since: new Date(0) }).run(
            Load.make(),
            Command.skipOnRestore(Start.make())
          ),
        update: {
          ClickedIncrement: ($) => $.evolve({ count: (n) => n + 1 }),
          Loaded: ($, { n }) => $.evolve({ loads: n }),
          Started: ($) => $.evolve({ starts: (n) => n + 1 }),
        },
      });

    const memoryStore = (data = new Map<string, any>()) => ({
      data,
      resolveKey: () => "saved",
      load: async (key: string) => data.get(key) ?? null,
      save: async (key: string, state: any) => void data.set(key, JSON.parse(JSON.stringify(state))),
      delete: async (key: string) => void data.delete(key),
    });

    test("a store saves the encoded Model and a later instance starts from it", async () => {
      loads = 0;
      const store = memoryStore();
      const Saved = Hypen.component(define()).make({ store, actions: ["ClickedIncrement"] });

      const first = await mount(Saved);
      await first.dispatch("ClickedIncrement");
      await first.dispatch("ClickedIncrement");
      await first.destroy();
      expect(store.data.get("saved")).toEqual({
        count: 2,
        loads: 1,
        starts: 1,
        since: "1970-01-01T00:00:00.000Z",
      });

      const second = await mount(Saved);
      await tick();
      // The Model came back; init's Command ran again, the skipOnRestore one did not.
      expect(second.state()).toMatchObject({ count: 2, loads: 2, starts: 1 });
      await second.dispatch("ClickedIncrement");
      expect(second.state().count).toBe(3);
      expect(second.errors).toEqual([]);
    });

    test("a snapshot that no longer decodes is reported and the component starts fresh", async () => {
      loads = 0;
      const store = memoryStore(new Map([["saved", { count: "many", legacy: true }]]));
      const original = console.error;
      console.error = () => {};
      try {
        const app = await mount(Hypen.component(define()).make({ store, actions: [] }));
        await tick();
        expect(app.state()).toMatchObject({ count: 0, loads: 1, starts: 1 });
        expect(app.state().legacy).toBe(true); // not the Model's; left alone
        expect((app.errors[0] as any).code).toBe("EFFECT_RESTORE");
        expect((app.errors[0] as any).message).toContain("Saved starts fresh");
      } finally {
        console.error = original;
      }
    });

    test("the component's own `restore` shapes what comes back, and `restore: false` opts out", async () => {
      const snapshot = { count: 9, loads: 5, starts: 1, since: "1970-01-01T00:00:00.000Z" };
      const trimmed = await mount(
        Hypen.component(define((model) => ({ ...model, count: 0 }))).make({
          store: memoryStore(new Map([["saved", snapshot]])),
          actions: [],
        })
      );
      await tick();
      expect(trimmed.state()).toMatchObject({ count: 0, starts: 1 });

      const fresh = await mount(
        Hypen.component(define(false)).make({
          store: memoryStore(new Map([["saved", snapshot]])),
          actions: [],
        })
      );
      await tick();
      expect(fresh.state()).toMatchObject({ count: 0, starts: 1 });
      expect(fresh.errors).toEqual([]);
    });

    test("state restored into a live instance (a resumed session) replaces the Model", async () => {
      loads = 0;
      const app = await mount(Hypen.component(define()).make({ actions: ["ClickedIncrement"] }));
      await app.dispatch("ClickedIncrement");
      // What RemoteSession does on reconnect, and what restore() in onReconnect does.
      app.instance.updateState({ count: 40, loads: 0, starts: 1, since: "2026-01-01T00:00:00.000Z" });
      // An action arriving while the restore mounts is applied to the restored Model.
      await app.dispatch("ClickedIncrement");
      await tick();
      expect(app.state()).toMatchObject({ count: 41, starts: 1, since: "2026-01-01T00:00:00.000Z" });
      expect(app.state().loads).toBeGreaterThan(1);
      expect(app.errors).toEqual([]);
    });

    test("a partial update keeps the other fields; fields outside the Model pass through", async () => {
      const app = await mount(Hypen.component(define()).make({ actions: ["ClickedIncrement"] }));
      await app.dispatch("ClickedIncrement");
      app.instance.updateState({ count: 7, __location: "/a" });
      await tick();
      expect(app.state()).toMatchObject({ count: 7, starts: 1, __location: "/a" });
    });

    test("a live update that does not decode is ignored and reported", async () => {
      const app = await mount(Hypen.component(define()).make({ actions: ["ClickedIncrement"] }));
      await app.dispatch("ClickedIncrement");
      const original = console.error;
      console.error = () => {};
      try {
        app.instance.updateState({ count: "many" });
        await tick();
      } finally {
        console.error = original;
      }
      expect(app.state().count).toBe(1);
      expect((app.errors[0] as any).code).toBe("EFFECT_RESTORE");
      await app.dispatch("ClickedIncrement");
      expect(app.state().count).toBe(2);
    });
  });

  describe("drag and drop writes become Messages", () => {
    const Msg = UiSchema.TaggedEnum({
      MovedTask: { from: Schema.Number, to: Schema.Number },
      MovedCard: { fromPath: Schema.String, from: Schema.Number, toPath: Schema.String, to: Schema.Number },
      PlacedSeat: { index: Schema.Number, x: Schema.Number, y: Schema.Number },
    });
    const move = <T,>(list: ReadonlyArray<T>, from: number, to: number) => {
      const next = [...list];
      next.splice(to, 0, ...next.splice(from, 1));
      return next;
    };
    const Board = Component.define({
      name: "Board",
      model: Schema.Struct({
        tasks: Schema.Array(Schema.String),
        columns: Schema.Array(Schema.Struct({ cards: Schema.Array(Schema.String) })),
        seats: Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
        moves: Schema.Number,
      }),
      message: Msg,
    }).logic({
      init: () => ({
        tasks: ["a", "b", "c"],
        columns: [{ cards: ["x", "y"] }, { cards: [] }],
        seats: [{ x: 0, y: 0 }, { x: 0, y: 0 }],
        moves: 0,
      }),
      update: {
        MovedTask: ($, { from, to }) =>
          $.evolve({ tasks: (tasks) => move(tasks, from, to), moves: (n) => n + 1 }),
        MovedCard: ($, { fromPath, from, toPath, to }) => {
          const column = (path: string) => Number(path.split(".")[1]);
          const card = $.model.columns[column(fromPath)]!.cards[from]!;
          return $.evolve({
            columns: (columns) =>
              columns
                .map((c, i) => (i === column(fromPath) ? { cards: c.cards.filter((_, j) => j !== from) } : c))
                .map((c, i) =>
                  i === column(toPath) ? { cards: [...c.cards.slice(0, to), card, ...c.cards.slice(to)] } : c
                ),
          });
        },
        PlacedSeat: ($, { index, x, y }) =>
          $.evolve({ seats: (seats) => seats.map((s, i) => (i === index ? { x, y } : s)) }),
      },
    });
    const module = Hypen.component(Board).make({
      sort: {
        tasks: ({ from, to }) => Msg.MovedTask({ from, to }),
        "columns.*.cards": (m) => Msg.MovedCard(m),
      },
      pin: { seats: ({ index, x, y }) => Msg.PlacedSeat({ index, x, y }) },
      view: ({ h, state, forEach }) => h`
        Column {
          Column { ${forEach(state.tasks, null, (task) => h`Text("${task}").draggable()`)} }
            .sortable(axis: y).bind(${state.tasks})
          Stack { ${forEach(state.seats, null, () => h`Text("seat").draggable()`)} }
            .pinboard(x: "x", y: "y").bind(${state.seats})
        }`,
    });

    test("a reorder goes through update, not around it", async () => {
      const app = await mount(module);
      await app.dispatch("__hypen_reorder", { path: "tasks", from: 0, to: 2 });
      expect(app.state()).toMatchObject({ tasks: ["b", "c", "a"], moves: 1 });
      // The Model agrees, so the next Message builds on the new order.
      await app.dispatch("__hypen_reorder", { path: "tasks", from: 2, to: 0 });
      expect(app.state()).toMatchObject({ tasks: ["a", "b", "c"], moves: 2 });
    });

    test("a move between nested lists matches a `*` path", async () => {
      const app = await mount(module);
      await app.dispatch("__hypen_reorder", {
        fromPath: "columns.0.cards",
        from: 1,
        toPath: "columns.1.cards",
        to: 0,
      });
      expect(app.state().columns).toEqual([{ cards: ["x"] }, { cards: ["y"] }]);
    });

    test("a pin on a bound list is a Message; reserved __dnd positions stay Hypen's", async () => {
      const app = await mount(module);
      await app.dispatch("__hypen_pin", { path: "seats.1", x: 40, y: 8, xKey: "x", yKey: "y" });
      expect(app.state().seats).toEqual([{ x: 0, y: 0 }, { x: 40, y: 8 }]);
      await app.dispatch("__hypen_pin", { path: "__dnd.board.n1", x: 3, y: 4, xKey: "x", yKey: "y" });
      expect(app.state().__dnd).toEqual({ board: { n1: { x: 3, y: 4 } } });
    });

    test("on the real engine, the renderer's reorder reaches update and the list re-renders", async () => {
      const engine = new Engine();
      await engine.init();
      const patches: Array<Patch> = [];
      engine.setRenderCallback((p) => patches.push(...p));
      const instance = new HypenModuleInstance(engine as never, module, null, undefined, undefined, { primary: true });
      await instance.waitForReady();
      await instance.activate();
      engine.renderSource(module.template!);
      const sortable = patches.find(
        (p) => p.type === "create" && Object.keys(p.props ?? {}).some((k) => k.startsWith("__dnd.sort"))
      )!;
      expect(sortable).toBeDefined();
      dispatchUIAction(engine as never, sortable.id, "__hypen_reorder", { path: "tasks", from: 0, to: 2 });
      await tick();
      expect(instance.getState()).toMatchObject({ tasks: ["b", "c", "a"], moves: 1 });
      await instance.destroy();
    });

    test("a bound list without a `sort` entry is refused, when defined and when dropped", async () => {
      expect(() =>
        Hypen.component(Board).make({ view: `Column {}.sortable().bind(@state.tasks)` })
      ).toThrow(/sort: or pin: for a \.sortable\(\)/);
      const app = await mount(Hypen.component(Board).make({ actions: [] }));
      const error = await app.dispatch("__hypen_reorder", { path: "tasks", from: 0, to: 2 }).then(
        () => undefined,
        (e) => e
      );
      expect(error.code).toBe("EFFECT_BIND");
      expect(error.message).toContain('sort: { "tasks": (move) => Message }');
      expect(app.state().tasks).toEqual(["a", "b", "c"]);
    });
  });

  describe("isRunning", () => {
    const Msg = UiSchema.TaggedEnum({ RequestedSync: {}, Synced: {} });
    class Sync extends Command.Service<Sync>()("jobs/Sync", { args: {}, success: Msg }) {
      static readonly layer = this.toLayer(
        Effect.succeed(() => Effect.sleep("40 millis").pipe(Effect.as(Msg.Synced())))
      );
    }
    const Jobs = Component.define({
      name: "Jobs",
      model: Schema.Struct({ synced: Schema.Number }),
      message: Msg,
    })
      .logic({
        init: () => ({ synced: 0 }),
        update: {
          RequestedSync: ($) => $.run(Sync.make()),
          Synced: ($) => $.evolve({ synced: (n) => n + 1 }),
        },
      })
      .pipe(Component.provide(Sync.layer));

    test("a view's isRunning(Command) is a state flag that follows the Command", async () => {
      const module = Hypen.component(Jobs).make({
        view: ({ h, actions, isRunning }) => h`
          Button { Text("Syncing: ${isRunning(Sync)}") }
            .disabled(${isRunning(Sync)})
            .onClick(${actions.RequestedSync})`,
      });
      expect(module.template).toContain('Text("Syncing: @{state.__running.jobs_Sync}")');
      expect(module.template).toContain(".disabled(@state.__running.jobs_Sync)");
      expect(module.initialState).toMatchObject({ __running: { jobs_Sync: false } });

      const app = await mount(module);
      expect(app.state().__running).toEqual({ jobs_Sync: false });
      await app.dispatch("RequestedSync");
      const seen: Array<boolean> = [];
      for (let i = 0; i < 40 && app.state().synced === 0; i++) {
        seen.push((app.state().__running as { jobs_Sync: boolean }).jobs_Sync);
        await tick(5);
      }
      await tick(30);
      expect(seen).toContain(true);
      expect(app.state()).toEqual({ synced: 1, __running: { jobs_Sync: false } });
    });

    describe("per group", () => {
      const M = UiSchema.TaggedEnum({
        RequestedDelete: { id: Schema.String },
        Deleted: { id: Schema.String },
        Selected: { id: Schema.String },
      });
      class Delete extends Command.Service<Delete>()("tasks/Delete", {
        args: { id: Schema.String },
        success: M,
        group: ["id"],
      }) {
        static readonly layer = this.toLayer(
          Effect.succeed(({ id }) => Effect.sleep("40 millis").pipe(Effect.as(M.Deleted({ id }))))
        );
      }
      const Tasks = Component.define({
        name: "Tasks",
        model: Schema.Struct({
          selected: Schema.String,
          tasks: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
        }),
        message: M,
      })
        .logic({
          init: () => ({
            selected: "a",
            tasks: [
              { id: "a", title: "A" },
              { id: "b", title: "B" },
              { id: "c", title: "C" },
            ],
          }),
          update: {
            RequestedDelete: ($, { id }) => $.run(Delete.make({ id })),
            Deleted: ($, { id }) => $.evolve({ tasks: (tasks) => tasks.filter((t) => t.id !== id) }),
            Selected: ($, { id }) => $.evolve({ selected: id }),
          },
        })
        .pipe(Component.provide(Delete.layer));

      const module = Hypen.component(Tasks).make({
        view: ({ h, state, actions, forEach, isRunning }) => h`
          Column {
            Text("any: ${isRunning(Delete)} b: ${isRunning(Delete, { id: "b" })} selected: ${isRunning(Delete, { id: state.selected })}")
            ${forEach(state.tasks, "id", (task) => h`
              Row {
                Text("${task.title}")
                Button { Text("Delete") }
                  .disabled(${isRunning(Delete, { id: task.id })})
                  .onClick(${actions.RequestedDelete({ id: task.id })})
                Text("${isRunning(Delete, { id: task.id })}")
              }`)}
            Button {}.onClick(${actions.Selected({ id: "b" })})
          }`,
      });
      const rows = (app: { state: () => Record<string, unknown> }) =>
        (app.state().tasks as Array<{ id: string; __running: Record<string, boolean> }>).map(
          (t) => `${t.id}:${Object.values(t.__running).join()}`
        );

      test("each question gets one flag, at the right place in the template", () => {
        expect(module.template).toContain(
          'Text("any: @{state.__running.tasks_Delete} b: @{state.__running.tasks_Delete_1} selected: @{state.__running.tasks_Delete_2}")'
        );
        // The same question asked twice in a row is one flag on the row.
        expect(module.template).toContain(".disabled(@row1.__running.tasks_Delete_3)");
        expect(module.template).toContain('Text("@{row1.__running.tasks_Delete_3}")');
      });

      test("a row's flag follows its own group only", async () => {
        const app = await mount(module);
        expect(rows(app)).toEqual(["a:false", "b:false", "c:false"]);
        expect(app.state().__running).toEqual({ tasks_Delete: false, tasks_Delete_1: false, tasks_Delete_2: false });

        await app.dispatch("RequestedDelete", { id: "b" });
        const during: Array<string> = [];
        const flags: Array<string> = [];
        for (let i = 0; i < 40 && (app.state().tasks as Array<unknown>).length === 3; i++) {
          during.push(rows(app).join(" "));
          flags.push(JSON.stringify(app.state().__running));
          await tick(5);
        }
        expect(during).toContain("a:false b:true c:false");
        // any run: yes. group "b": yes. the selected task ("a"): no.
        expect(flags).toContain('{"tasks_Delete":true,"tasks_Delete_1":true,"tasks_Delete_2":false}');
        await tick(30);
        expect(rows(app)).toEqual(["a:false", "c:false"]);
        expect(app.state().__running).toEqual({ tasks_Delete: false, tasks_Delete_1: false, tasks_Delete_2: false });
      });

      test("a group read from the Model follows the Model", async () => {
        const app = await mount(module);
        await app.dispatch("Selected", { id: "b" });
        await app.dispatch("RequestedDelete", { id: "b" });
        const flags: Array<boolean> = [];
        for (let i = 0; i < 40 && (app.state().tasks as Array<unknown>).length === 3; i++) {
          flags.push((app.state().__running as Record<string, boolean>).tasks_Delete_2!);
          await tick(5);
        }
        expect(flags).toContain(true);
      });

      test("row flags do not get in the way of a restore", async () => {
        const app = await mount(module);
        const snapshot = app.state();
        expect((snapshot.tasks as Array<object>)[0]).toHaveProperty("__running");
        app.instance.updateState({ ...snapshot, selected: "c" });
        await tick();
        expect(app.errors).toEqual([]);
        expect(app.state().selected).toBe("c");
        expect(rows(app)).toEqual(["a:false", "b:false", "c:false"]);
      });

      test("a field that is not in the Command's group is refused", () => {
        expect(() =>
          Hypen.component(Tasks).make({
            view: ({ h, isRunning }) => h`Text("${(isRunning as any)(Delete, { idd: "b" })}")`,
          })
        ).toThrow(/"idd" is not one of the Command's group fields. Did you mean "id"\?/);
      });
    });

    test("a string template lists the Commands it reads, and a typo is caught", () => {
      const module = Hypen.component(Jobs).make({
        running: [Sync],
        view: `Button {}.disabled(@state.__running.jobs_Sync).onClick(@actions.RequestedSync)`,
      });
      expect(module.stateKeys).toEqual(["synced", "__running"]);
      expect(() =>
        Hypen.component(Jobs).make({ running: [Sync], view: `Text("@{state.__running.jobs_Sink}")` })
      ).toThrow(/no Command is tracked under "jobs_Sink".*Did you mean "jobs_Sync"/s);
    });
  });

  describe("review regressions", () => {
    const quiet = async <A,>(run: () => Promise<A>): Promise<A> => {
      const original = console.error;
      console.error = () => {};
      try {
        return await run();
      } finally {
        console.error = original;
      }
    };
    const store = (data = new Map<string, any>()) => ({
      data,
      resolveKey: () => "k",
      load: async (key: string) => data.get(key) ?? null,
      save: async (key: string, state: any) => void data.set(key, JSON.parse(JSON.stringify(state))),
      delete: async (key: string) => void data.delete(key),
    });
    const Msg = UiSchema.TaggedEnum({
      Inc: {},
      SetTitle: { value: Schema.String },
      Moved: { from: Schema.Number, to: Schema.Number },
    });
    const define = (restore?: false | ((model: any) => any)) =>
      Component.define({
        name: "R",
        model: Schema.Struct({
          count: Schema.Number,
          title: Schema.String,
          list: Schema.Array(Schema.String),
          note: Schema.optionalKey(Schema.String),
          secret: Schema.optionalKey(Schema.String),
        }),
        message: Msg,
        ...(restore !== undefined ? { restore } : {}),
      }).logic({
        init: () => ({ count: 0, title: "", list: ["a", "b"] }),
        update: {
          Inc: ($) => $.evolve({ count: (n) => n + 1 }),
          SetTitle: ($, { value }) => $.evolve({ title: value }),
          Moved: ($) => $.model,
        },
      });

    test("an optional field the Model leaves out is absent from state, and survives a save and load", async () => {
      const s = store();
      const module = Hypen.component(define()).make({ store: s, actions: ["Inc"] });
      const first = await mount(module);
      expect("note" in first.state()).toBe(false);
      await first.dispatch("Inc");
      await first.dispatch("Inc");
      await first.destroy();
      expect(s.data.get("k")).toEqual({ count: 2, title: "", list: ["a", "b"] });
      const second = await mount(module);
      expect(second.errors).toEqual([]);
      expect(second.state().count).toBe(2);
    });

    test("what `restore` drops is gone from state too", async () => {
      const s = store(new Map([["k", { count: 3, title: "t", list: [], secret: "hunter2" }]]));
      const app = await mount(
        Hypen.component(
          define((model) => {
            const { secret: _, ...rest } = model;
            return rest;
          })
        ).make({ store: s, actions: ["Inc"] })
      );
      expect(app.state()).toEqual({ count: 3, title: "t", list: [] });
      await app.dispatch("Inc");
      expect("secret" in app.state()).toBe(false);
    });

    test("a restore and an action that both arrive while a slow Layer builds are both applied", async () => {
      const module = Hypen.component(define()).make({
        layer: Layer.effectDiscard(Effect.sleep("15 millis")),
        actions: ["Inc"],
      });
      const app = await mount(module);
      // Remount (slow), then a second restore queued behind it, then a click.
      app.instance.updateState({ count: 10 });
      app.instance.updateState({ title: "x" });
      await app.dispatch("Inc");
      await tick(80);
      expect(app.errors).toEqual([]);
      expect(app.state()).toMatchObject({ count: 11, title: "x" });
    });

    test("a .bind that arrives while a restore mounts is sent once it has", async () => {
      const module = Hypen.component(define()).make({
        layer: Layer.effectDiscard(Effect.sleep("10 millis")),
        bind: { title: (value) => Msg.SetTitle({ value: String(value) }) },
        actions: [],
      });
      const app = await mount(module);
      app.instance.updateState({ count: 5 });
      await app.bind("title", "hello");
      await tick(60);
      expect(app.errors).toEqual([]);
      expect(app.state()).toMatchObject({ count: 5, title: "hello" });
    });

    test("state handed over right after creation is the first mount, not a second one", async () => {
      let inits = 0;
      const M = UiSchema.TaggedEnum({ Counted: {} });
      const Count = Command.make("Count", {}, () => Effect.sync(() => (inits++, M.Counted())));
      const logic = Component.define({
        name: "Once",
        model: Schema.Struct({ count: Schema.Number }),
        message: M,
      }).logic({
        init: ($) => $.set({ count: 0 }).run(Count.make()),
        update: { Counted: ($) => $.model },
      });
      const { HypenModuleInstance: Instance } = await import("../packages/core/src/app");
      const engine = { setModule() {}, registerModule() {}, updateStateSparse() {}, onAction() {} };
      const instance = new Instance(engine as never, Hypen.component(logic).make({ actions: [] }));
      instance.updateState({ count: 7 }); // what RemoteSession does on an in-memory resume
      await instance.waitForReady();
      await tick();
      expect(inits).toBe(1);
      expect(instance.getLiveState().count).toBe(7);
    });

    test("a Message a mapper builds from client input is checked like a payload", async () => {
      const module = Hypen.component(define()).make({
        bind: { title: (value) => Msg.SetTitle({ value: value as string }) },
        sort: { list: ({ from, to }) => Msg.Moved({ from, to }) },
        actions: [],
      });
      const app = await mount(module);
      const error = await quiet(() => app.bind("title", 123).then(() => undefined, (e) => e));
      expect(error.code).toBe("EFFECT_PAYLOAD");
      expect(app.state().title).toBe("");
      for (const payload of [
        { path: "list", from: -1, to: 0 },
        { path: "list", from: 0.5, to: 1 },
        { fromPath: "list", from: 0, toPath: "count", to: 0 },
      ]) {
        const refused = await quiet(() => app.dispatch("__hypen_reorder", payload).then(() => undefined, (e) => e));
        expect(refused?.code).toMatch(/EFFECT_(PAYLOAD|BIND)/);
      }
    });

    test("a loop inside a loop reads each row by its own name, on the real engine", async () => {
      const Nest = Component.define({
        name: "Nest",
        model: Schema.Struct({
          columns: Schema.Array(
            Schema.Struct({ title: Schema.String, cards: Schema.Array(Schema.Struct({ title: Schema.String })) })
          ),
        }),
        message: UiSchema.TaggedEnum({ Noop: {} }),
      }).logic({
        init: () => ({ columns: [{ title: "Todo", cards: [{ title: "Buy milk" }] }] }),
        update: { Noop: ($) => $.model },
      });
      const module = Hypen.component(Nest).make({
        view: ({ h, state, forEach }) => h`
          Column {
            ${forEach(state.columns, "title", (column) => h`
              Column {
                ${forEach(column.cards, "title", (card) => h`Text("${column.title} / ${card.title}")`)}
              }`)}
          }`,
      });
      const engine = new Engine();
      await engine.init();
      const patches: Array<Patch> = [];
      engine.setRenderCallback((p) => patches.push(...p));
      const instance = new HypenModuleInstance(engine as never, module, null, undefined, undefined, { primary: true });
      await instance.waitForReady();
      engine.renderSource(module.template!);
      await tick();
      expect(JSON.stringify(patches)).toContain("Todo / Buy milk");
      await instance.destroy();
    });

    test("comments and prose never expose an action or confuse the tag", () => {
      const fromString = Hypen.component(define()).make({
        view: `Column {
          /* Button {}.onClick(@actions.SetTitle) /* nested */ still a comment */
          Text("Press @actions.Moved to move")
          Button("@actions.Inc") { Text("+") }
        }`,
      });
      expect(fromString.actions).toEqual(["Inc"]);
      const tagged = Hypen.component(define()).make({
        view: ({ h, state, actions }) => h`
          /* don't */ Text("n: ${state.count}").onClick(${actions.Inc}) // it's fine
          Input().value(${state.title})`,
      });
      expect(tagged.template).toContain('Text("n: @{state.count}").onClick(@actions.Inc)');
      expect(tagged.template).toContain("Input().value(@state.title)");
    });

    test("`restore: false` starts fresh from storage but still takes a live update", async () => {
      const s = store(new Map([["k", { count: 3, title: "t", list: [] }]]));
      const app = await mount(Hypen.component(define(false)).make({ store: s, actions: [] }));
      expect(app.state().count).toBe(0);
      app.instance.updateState({ count: 9 });
      await tick();
      expect(app.state().count).toBe(9);
    });

    test("two Commands that would share a running flag are refused", () => {
      const A = Command.make("a/Save", {}, () => Effect.succeed(Msg.Inc()));
      const B = Command.make("a_Save", {}, () => Effect.succeed(Msg.Inc()));
      expect(() => Hypen.component(define()).make({ actions: [], running: [A, B] })).toThrow(
        /would both be state.__running.a_Save/
      );
    });
  });

  test("an action's `animate:` stamp lands on the state write its Message causes", async () => {
    const handlers = new Map<string, (action: any) => unknown>();
    const flushes: Array<{ paths: string[]; animation: unknown }> = [];
    const engine = {
      setModule() {},
      registerModule() {},
      updateStateSparse: (_: unknown, paths: string[], __: unknown, animation: unknown) =>
        flushes.push({ paths, animation }),
      onAction: (name: string, handler: (action: any) => unknown) => handlers.set(name, handler),
    };
    const instance = new HypenModuleInstance(engine as never, Todo);
    await instance.waitForReady();
    await instance.activate();
    await tick();
    flushes.length = 0;
    await handlers.get("__hypen_scoped:todo:ChangedDraft")!({
      name: "ChangedDraft",
      payload: { value: "x" },
      animate: "spring",
    });
    await tick();
    expect(flushes).toEqual([{ paths: ["draft"], animation: "spring" }]);
    await instance.destroy();
  });

  test("end to end on the real engine: render, click, patch", async () => {
    const engine = new Engine();
    await engine.init();
    const patches: Array<Patch> = [];
    engine.setRenderCallback((p) => patches.push(...p));
    const instance = new HypenModuleInstance(engine as never, Todo, null, undefined, undefined, { primary: true });
    await instance.waitForReady();
    await instance.activate();
    engine.renderSource(Todo.template!);

    const created = (type: string) =>
      patches.filter((p) => p.type === "create" && p.elementType?.toLowerCase() === type);
    const input = created("input")[0]!;
    const add = created("button")[0]!;
    dispatchUIAction(engine as never, input.id, "ChangedDraft", { type: "input", value: "Bread" });
    await tick();
    dispatchUIAction(engine as never, add.id, "AddedTask", { type: "click" });
    await tick();

    const text = JSON.stringify(patches);
    expect(text).toContain("Draft: Bread");
    expect(text).toContain('"Bread"');
    expect(instance.getState()).toMatchObject({ tasks: [{ id: "t1", title: "Bread", done: false }] });
    await instance.destroy();
  });
});
