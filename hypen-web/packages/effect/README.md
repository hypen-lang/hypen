# @hypen-space/effect

Hypen as an [Effect UI](https://ui.effect.website/) host.

Effect UI (`effect/ui`, in `effect` 4.2+) splits a component into host-neutral
**logic** — Schemas for the Model and Messages, pure `init`/`update`, Commands,
Subscriptions, Layers — and a **view** that a host adds. Its own hosts are the
DOM, a terminal and React Native. This package adds Hypen: the view is a Hypen
template, and the result is an ordinary Hypen module, rendered by every Hypen
renderer (DOM, Canvas, iOS, Android, Remote UI).

```ts
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Hypen } from "@hypen-space/effect"

const Message = UiSchema.TaggedEnum({
  ClickedIncrement: {},
  ChangedStep: { value: Schema.FiniteFromString }, // a Slider sends "5"
})

const CounterLogic = Component.define({
  name: "Counter",
  model: Schema.Struct({ count: Schema.Number, step: Schema.Number }),
  message: Message,
}).logic({
  init: () => ({ count: 0, step: 1 }),
  update: {
    ClickedIncrement: ($) => $.evolve({ count: (n) => n + $.model.step }),
    ChangedStep: ($, { value }) => $.evolve({ step: value }),
  },
})

export default Hypen.component(CounterLogic).make({
  view: ({ h, state, actions }) => h`
    Column {
      Text("Count: ${state.count}")
      Slider {}.value(${state.step}).onChange(${actions.ChangedStep})
      Button { Text("+") }.onClick(${actions.ClickedIncrement})
    }`,
})
```

The default export is a `HypenModuleDefinition`. Hand it to `Hypen`,
`ManagedRouter`, `RemoteServer` or component discovery like any other module.

## Install

```bash
bun add @hypen-space/effect effect
```

Effect UI needs `strict` and `exactOptionalPropertyTypes` in `tsconfig.json`.

## How it runs

Each module instance mounts the logic on the real Effect UI runtime, with a
host that draws nothing. So Commands, Subscriptions, queries, providers and
`Component.provide` behave exactly as they do in the browser host.

| Hypen | Effect UI |
| --- | --- |
| action `@actions.Tag` + event payload | decoded by the Message Schema, sent to `update` |
| state `@{state.field}` | the Model, encoded to JSON by the Model Schema |
| `onCreated` … `onDestroyed` | the mount's Scope: Layers built, fibers interrupted |
| `onActivated` / `onDeactivated` | optional `lifecycle` Messages |
| `StateStore`, session resume | the component mounts from the saved Model |
| `.bind(@state.field)` | a Message, through `bind` |
| `.sortable().bind(…)`, `.pinboard().bind(…)` | a Message, through `sort` / `pin` |
| `h.isRunning(Command)` | `isRunning(Command)`, a flag in state |
| `context.router`, `context.device`, … | the `HypenContext` service |

The Model is the only source of truth. Hypen state is its projection, written
field by changed field, so Hypen's path-based reactivity re-renders only what
depends on it.

## What it catches for you

**At compile time**, in a `view` function:

- `state.titel` — not a field of the Model.
- `actions.Saved` — not a Message.
- `actions.RemovedTask({ idd })`, `({ id: 1 })`, `({ id: state.tasks })` — a
  field that doesn't exist or has the wrong type, as a value or a reference.
- `forEach(state.tasks, "uuid", …)` — a key the items don't have.
- a missing `layer` when the component still requires a service, and missing
  `props` when the component has required ones.

The `h` tag also removes a choice you could get wrong: it writes
`@{state.x}` inside a string literal and `@state.x` outside one. And
`forEach` names each loop's row (`as: "row1"`, …), so a loop inside a loop
can read the outer row.

**When the module is defined** (at import, before anything renders), for
templates that are plain strings or `.hypen` files — all problems at once,
with line numbers and the nearest real name:

```
Todo: the view has 2 problems
  - line 2: state.draf — "draf" is not a field of the Model. Did you mean "draft"?
  - line 5: @actions.AddTask is not a Message of Todo. Did you mean "AddedTask"?
```

**At run time**, every failure is a `HypenEffectError` with a `code`, raised
through Hypen's normal error path (`onError`, the `"error"` event; for an
action it arrives as the `cause` of Hypen's `ActionError`):

| code | when |
| --- | --- |
| `EFFECT_PAYLOAD` | an action's payload did not decode to its Message. The Model is untouched. |
| `EFFECT_BIND` | a `.bind` control changed with no `bind` entry for its path |
| `EFFECT_MOUNT` | a Layer failed to build |
| `EFFECT_CRASH` | `update` threw, or a Command died instead of returning a Message. The last Model stays on screen. |
| `EFFECT_RESTORE` | saved state did not decode to the Model. Not fatal: the component starts fresh, or ignores a live update. |
| `EFFECT_MODEL` | the Model could not be encoded to JSON |

## Payloads

An action's payload is decoded against the fields of the Message it is named
after, with the Schema's JSON codec. Three ways to line them up:

```ts
// 1. Name the field as the event names it. Inputs, Selects and Sliders send `value`.
ChangedTitle: { value: Schema.String }

// 2. Give the fields in the view, as values or references.
h`Checkbox {}.onChange(${actions.ToggledTask({ id: task.id })})`

// 3. Map the event.
make({ payload: { PickedFile: (event) => ({ name: event.fileName }) } })
```

Extra event fields (`type`, `timestamp`) are ignored.

## Two-way binding and drag and drop

Controls that write state in a plain module send a Message here, so the
Model never falls behind what is on screen:

```ts
Hypen.component(BoardLogic).make({
  bind: { title: (value) => Message.ChangedTitle({ value: String(value) }) },
  sort: {
    tasks: ({ from, to }) => Message.MovedTask({ from, to }),
    "columns.*.cards": (move) => Message.MovedCard(move), // * is an index
  },
  pin: { seats: ({ index, x, y }) => Message.PlacedSeat({ index, x, y }) },
  view: ({ h, state, forEach }) => h`
    Input().bind(${state.title})
    Column { ${forEach(state.tasks, "id", (task) => h`Text("${task.title}").draggable()`)} }
      .sortable(axis: y).bind(${state.tasks})`,
})
```

A bound path with no entry is refused when the module is defined, and as
`EFFECT_BIND` if a host-loaded template does it at run time. A pinboard
without `.bind` keeps positions in Hypen's reserved `__dnd` state and needs
no entry.

## Running Commands

`isRunning(Command)` is `h.isRunning(Command)` for a template: a boolean
that is true while a run of the Command is in flight.

```ts
view: ({ h, actions, isRunning }) => h`
  Button { Text("Save") }
    .disabled(${isRunning(SaveNote)})
    .onClick(${actions.RequestedSave})`
```

It is projected to `state.__running.<name>`, where the name is the
Command's with anything but letters, digits and `_` replaced by `_`
(`notes/SaveNote` → `notes_SaveNote`). For a string template, pass
`running: [SaveNote]` and read `@{state.__running.notes_SaveNote}`. As in
Effect UI, `update` cannot read it: what `update` decides on belongs in the
Model.

For a Command with a `group`, pass the group's fields to ask about one
group. A field can be a value, a Model field, or a list row's field, in
which case every row gets its own flag:

```ts
view: ({ h, state, actions, forEach, isRunning }) => h`
  Text("Deleting the selected one: ${isRunning(DeleteTask, { id: state.selectedId })}")
  ${forEach(state.tasks, "id", (task) => h`
    Button { Text("Delete") }
      .disabled(${isRunning(DeleteTask, { id: task.id })})
      .onClick(${actions.RequestedDelete({ id: task.id })})`)}`
```

Hypen templates have no dynamic lookup, so a row's flag is projected onto
the row itself, as `<row>.__running.<flag>`; the Model does not contain it.
Group keys are the ones Effect UI derives for the runs themselves.

## Which Messages the UI can send

Only the Messages the view dispatches become Hypen actions. A Message that
only a Command produces (`SucceededSave`) is never registered, so a Remote UI
client cannot dispatch it. An action named in a comment or in the middle of
a text string is not exposed either; `Button("@actions.signIn")` is.

Messages built by `bind`, `sort` and `pin` from client input are checked
against the Message Schema like any payload, and a drop's indexes must be
whole and non-negative.

Hypen's protocol also has an `updateState` message (Studio's time travel)
with which a connected client replaces a module's state. Modules made here
ignore it by default, so the Model only ever changes through Messages. To
time-travel one, opt in:

```ts
make({ clientState: "accept", … })
```

It then replaces the Model with any value the Model Schema accepts. State
the server restores itself (a resumed session, a `StateStore`) and a
sibling module's `setState` are not affected by the setting.

## Reaching Hypen from a Command

```ts
import { HypenContext } from "@hypen-space/effect"

const GoHome = Command.make("GoHome", {}, () =>
  Effect.gen(function*() {
    const hypen = yield* HypenContext
    hypen.current.router?.push("/")
    return Message.WentHome()
  }))
```

`hypen.current` is the `GlobalContext` of the latest activation or action:
`router`, `device`, `getModule`, `emit`, `on`.

## Persistence and session restore

Hypen's persistence works on the Model:

```ts
Hypen.component(CartLogic).make({
  store: myStateStore,          // what `.persist(store)` is for a plain module
  onDisconnect: ({ state, session }) => { … },
  onReconnect: ({ session, restore }) => { … restore(saved) … },
  view: …,
})
```

- **What is saved** is the Model's JSON encoding, exactly what state shows.
- **A `StateStore` snapshot** and **a resumed Remote UI session** (in memory,
  or a hibernated host's snapshot) mount the component from the saved Model
  instead of `init`'s. Without `onReconnect`, a resumed session restores what
  it was suspended with.
- **`init`'s Commands run again** on a restore, so data is fetched afresh;
  mark the ones already reflected in the Model with `Command.skipOnRestore`.
  Subscriptions restart from the restored Model.
- **The component's own `restore`** option applies to state coming back
  from storage: `restore: (model) => …` shapes it (clear `saving: true`),
  and `restore: false` always starts from `init`. Unlike Effect UI's
  history, it runs when loading, not when saving: what is stored is the
  whole Model as state shows it, so it is not a way to keep a secret out of
  storage.
- **A snapshot that no longer decodes** (the Model's Schema changed) is
  reported as `EFFECT_RESTORE` and the component starts fresh. Give new
  fields a decoding default in the Schema to carry old snapshots over.
- **State written from outside while the module is live** (a sibling's
  `context.getModule("cart").setState({ … })`, `restore()` in a handler) is
  merged over the current Model, decoded, and the component is mounted again
  from it; in-flight Commands of the old mount are interrupted. The
  `restore` option does not apply to these. Prefer
  sending a Message when you can.

## Testing

Test the logic with `Story` from `effect/ui/testing` on `module.logic`; no
Hypen involved. Test the wiring with the harness:

```ts
import { mount } from "@hypen-space/effect/testing"

const app = await mount(Counter)
await app.dispatch("ChangedStep", { type: "change", value: "5" })
await app.dispatch("ClickedIncrement")
expect(app.state()).toEqual({ count: 5, step: 5 })
```

## Limits

- The Model must be a `Schema.Struct` and Messages a `UiSchema.TaggedEnum`.
- Every Model field is `null` in state until the instance is created, so
  render after `instance.waitForReady()`.
- Per-group `isRunning` needs a `view` function; a string template can
  only read whole-Command flags. Per-row flags need the list to be a field
  of the Model, not a list inside a list row.
- Effect UI is marked experimental upstream, so its API may move.
