<p align="center">
  <a href="https://hypen.space">
    <img alt="Hypen" src="./.github/hypen-logo.svg" height="80">
  </a>
</p>

<p align="center">
  <a href="https://docs.hypen.space/docs">
    <img alt="Docs" src="https://img.shields.io/badge/docs-hypen.space-FFA7E1?style=flat-square&labelColor=161616" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/blob/main/LICENSE">
    <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-FFECA7?style=flat-square&labelColor=161616" />
  </a>
  <a href="https://www.npmjs.com/package/@hypen-space/core">
    <img alt="npm" src="https://img.shields.io/npm/v/@hypen-space/core?style=flat-square&labelColor=161616&color=A7D8FF&label=npm" />
  </a>
  <a href="https://crates.io/crates/hypen-engine">
    <img alt="crates.io" src="https://img.shields.io/crates/v/hypen-engine?style=flat-square&labelColor=161616&color=B5FFA7&label=crates.io" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/releases">
    <img alt="Release" src="https://img.shields.io/github/v/release/hypen-lang/hypen?style=flat-square&labelColor=161616&color=FFA7E1&label=release" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/discussions">
    <img alt="Discussions" src="https://img.shields.io/badge/discussions-join-FFECA7?style=flat-square&labelColor=161616" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/actions/workflows/rust.yml">
    <img alt="Rust CI" src="https://img.shields.io/github/actions/workflow/status/hypen-lang/hypen/rust.yml?branch=main&style=flat-square&labelColor=161616&label=rust" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/actions/workflows/typescript.yml">
    <img alt="TypeScript CI" src="https://img.shields.io/github/actions/workflow/status/hypen-lang/hypen/typescript.yml?branch=main&style=flat-square&labelColor=161616&label=typescript" />
  </a>
  <a href="https://github.com/hypen-lang/hypen/actions/workflows/cross-platform.yml">
    <img alt="Cross-platform SDK CI" src="https://img.shields.io/github/actions/workflow/status/hypen-lang/hypen/cross-platform.yml?branch=main&style=flat-square&labelColor=161616&label=sdks" />
  </a>
</p>

<p align="center">
  An open-source declarative UI language and engine. Write the UI once, keep state and logic in Rust, TypeScript, Go, Kotlin or Swift, and stream it to web, iOS, Android and desktop renderers as native UI. Reactivity, routing, hot reload, a preview studio and Tailwind shorthands are built in.
</p>

<p align="center">
  <a href="https://hypen-home-screen.ian-dae.workers.dev/"><b>Try it in the browser</b></a>
  &nbsp;·&nbsp; <a href="https://hypen.space">Website</a>
  &nbsp;·&nbsp; <a href="https://docs.hypen.space/docs">Docs</a>
  &nbsp;·&nbsp; <a href="https://github.com/hypen-lang/hypen/releases">Releases</a>
  &nbsp;·&nbsp; <a href="https://github.com/hypen-lang/hypen/discussions">Discussions</a>
  &nbsp;·&nbsp; <a href="https://hypen.space/blog">Blog</a>
</p>

<p align="center">
  <img alt="One Hypen template rendered by five renderers: web DOM, web Canvas, desktop (Vello), iOS (SwiftUI) and Android (Compose). Actual renderer captures." src="./.github/five-renderers.png" width="100%">
</p>

## Why Hypen?
- **Native UI Streaming and portable (coming soon)** - Hypen supports native UI streaming from different languages - Rust, TS, Go, Kotlin, Swift and more coming soon
- **Crossplatform native rendering** - Render Hypen on the web (DOM or canvas), Android, desktop and iOS, all native. (iOS is in preview: try it with the `hypen run ios` Simulator runner, or add the `HypenSwift` package from [hypen-lang/hypen-swiftui](https://github.com/hypen-lang/hypen-swiftui) to your own app.)
- **Declarative and familiar** — Hypen is a declarative language that will be familiar to both developers and machines.
- **Highly portable** — Hypen clients are thin layers over native UI, enabling you to automatically support any platform that Hypen supports.
- **Reactivity, Tailwind, routing, hot reload** — All of your favorite features, out of the box. Develop faster than ever with Hypen.
- **Modular and expressive** — Use Hypen to build live components, screens, apps or mini-apps, and stream them anywhere with 1 line of code.
- **Developer and LLM friendly** — Hypen was designed to be easy to learn and use for both humans and machines, allowing your LLM to easily learn to build and use Hypen apps.
- **Agent native** — An agent drives a Hypen app through its state and actions instead of a browser. On the same app, that [measured](https://hypen.space/blog/device-capabilities) at about 6× fewer tokens than driving the React version through Playwright.

## Try it in the browser

No install needed. These are real Hypen apps from [`examples/`](examples/), each deployed as a Cloudflare Worker and streamed to your browser over WebSocket:

<table>
<tr>
<td width="300" valign="top"><img alt="The Todo example running live: adding a task and clearing done tasks" src="./.github/todo-demo.gif" width="300"></td>
<td valign="top">

- **[Home Screen](https://hypen-home-screen.ian-dae.workers.dev/)** — a phone-style launcher that embeds every other app below with one `HypenApp("wss://…")` line each. Start here.
- **[Movie Discovery](https://hypen-movie-discovery.ian-dae.workers.dev)** · **[Social](https://hypen-social.ian-dae.workers.dev/)** · **[Food Ordering](https://hypen-food-ordering.ian-dae.workers.dev/)**
- **[Calorie Counter](https://hypen-calorie-counter.ian-dae.workers.dev/)** · **[Calculator](https://hypen-calculator.ian-dae.workers.dev/)** · **[Todo](https://hypen-todo.ian-dae.workers.dev/)**

The Todo app on the left, trimmed from [`examples/todo`](examples/todo/cloudflare/src/todo.ts) (styling applicators cut, logic intact):

```typescript
export default app
  .defineState<TodoState>({ tasks: [...], newTask: "" })
  .onAction("addTask", async ({ state }) => {
    state.tasks.unshift({ id: Date.now().toString(), text: state.newTask, done: false });
    state.newTask = "";
  })
  .onAction<{ id: string }>("toggleTask", async ({ action, state }) => {
    const task = state.tasks.find((t) => t.id === action.payload?.id);
    if (task) task.done = !task.done;
  })
  .ui(`
    Column {
      Input(placeholder: "Add a task… (Enter)").bind(@state.newTask).onKey(@actions.addTask)
      Text("@{state.tasks.length} tasks")
      List(@state.tasks) {
        Row {
          Text("@{item.text}").textDecoration("@{item.done ? 'line-through' : 'none'}")
          Button { Text("Remove") }.onClick(@actions.removeTask, id: "@{item.id}")
        }
          .enter(slide, fade, from: top).exit(fade, slide, to: trailing).layout(spring)
          .onClick(@actions.toggleTask, id: "@{item.id}", animate: spring)
      }
    }
  `);
```

</td>
</tr>
</table>


## Example apps

Built with Hypen. Explore the apps below or launch them together from the [Home Screen](https://hypen-home-screen.ian-dae.workers.dev/).

<table>
  <tr>
    <td width="33%" align="center"><a href="https://hypen-home-screen.ian-dae.workers.dev/"><img src=".github/screenshots/apps/home-screen.webp" width="260" alt="Hypen home screen with app icons and a weather widget"></a></td>
    <td width="33%" align="center"><a href="https://hypen-movie-discovery.ian-dae.workers.dev/"><img src=".github/screenshots/apps/movies.webp" width="260" alt="MovieDB showing its featured film and recommendations"></a></td>
    <td width="33%" align="center"><a href="https://hypen-food-ordering.ian-dae.workers.dev/"><img src=".github/screenshots/apps/food.webp" width="260" alt="Food Ordering showing restaurant categories and a sushi restaurant"></a></td>
  </tr>
  <tr valign="top">
    <td><a href="https://hypen-home-screen.ian-dae.workers.dev/"><b>Home Screen</b></a> · <a href="examples/home-screen">Source</a><br>A launcher that embeds independent Hypen apps, with live weather, wallpapers and settings.</td>
    <td><a href="https://hypen-movie-discovery.ian-dae.workers.dev/"><b>MovieDB</b></a> · <a href="examples/movie-discovery">Source</a><br>Browse movies, search the catalog and keep a watchlist.</td>
    <td><a href="https://hypen-food-ordering.ian-dae.workers.dev/"><b>Food Ordering</b></a> · <a href="examples/food-ordering">Source</a><br>Explore restaurants and menus, customize dishes and build a cart.</td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="https://hypen-social.ian-dae.workers.dev/"><img src=".github/screenshots/apps/social.webp" width="260" alt="Hypengram social feed with a photo post"></a></td>
    <td width="33%" align="center"><a href="https://hypen-hypeflix.ian-dae.workers.dev/"><img src=".github/screenshots/apps/hypeflix.webp" width="260" alt="Hypeflix featuring Big Buck Bunny and a movie playlist"></a></td>
    <td width="33%" align="center"><a href="https://hypen-calorie-counter.ian-dae.workers.dev/"><img src=".github/screenshots/apps/calories.webp" width="260" alt="Calorie Counter showing daily goals, macros and meals"></a></td>
  </tr>
  <tr valign="top">
    <td><a href="https://hypen-social.ian-dae.workers.dev/"><b>Social</b></a> · <a href="examples/social">Source</a><br>A photo feed with stories, profiles, likes and comments.</td>
    <td><a href="https://hypen-hypeflix.ian-dae.workers.dev/"><b>Hypeflix</b></a> · <a href="examples/hypeflix">Source</a><br>Browse open movies and public-domain films, then play a film or a playlist.</td>
    <td><a href="https://hypen-calorie-counter.ian-dae.workers.dev/"><b>Calorie Counter</b></a> · <a href="examples/calorie-counter">Source</a><br>Track meals, daily calories, macros and activity across several screens.</td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="https://hypen-todo.ian-dae.workers.dev/"><img src=".github/screenshots/apps/todo.webp" width="260" alt="Todo with three sample tasks, one completed"></a></td>
    <td width="33%" align="center"><a href="https://hypen-calculator.ian-dae.workers.dev/"><img src=".github/screenshots/apps/calculator.webp" width="260" alt="Calculator with a numeric result and arithmetic keypad"></a></td>
    <td width="33%" align="center"><a href="https://hypen-home-screen.ian-dae.workers.dev/"><img src=".github/screenshots/apps/files.webp" width="260" alt="Files app showing its toolbar and empty-folder state"></a></td>
  </tr>
  <tr valign="top">
    <td><a href="https://hypen-todo.ian-dae.workers.dev/"><b>Todo</b></a> · <a href="examples/todo">Source</a><br>A small reactive task list with two-way input binding and animated updates.</td>
    <td><a href="https://hypen-calculator.ian-dae.workers.dev/"><b>Calculator</b></a> · <a href="examples/calculator">Source</a><br>A familiar keypad with arithmetic, percent and sign controls.</td>
    <td><a href="https://hypen-home-screen.ian-dae.workers.dev/"><b>Files</b></a> · <a href="examples/home-screen/cloudflare/src/files.ts">Source</a><br>Open Files in the launcher for folders, uploads, downloads and grid or list views.</td>
  </tr>
</table>

## Documentation

Learn more about using Hypen here:

[ [Docs](https://docs.hypen.space/docs) ] [ [TS Server SDK](https://docs.hypen.space/docs/servers/typescript) ] [ [Go Server SDK](https://docs.hypen.space/docs/servers/golang) ] [ [Swift Server SDK](https://docs.hypen.space/docs/servers/swift) ] [ [Kotlin Server SDK](https://docs.hypen.space/docs/servers/kotlin) ] [ [Rust Server SDK](https://docs.hypen.space/docs/servers/rust) ] [ [Language references](https://docs.hypen.space/docs/hypen/basics) ]

## Quick Start

The CLI runs on [Bun](https://bun.sh) 1.2 or newer (Node.js alone can't run it).

```bash
# Create a new project (no global install needed)
bunx @hypen-space/cli init my-app
cd my-app

# Start developing: web preview with hot reload at http://localhost:3000
bun run dev
```

Prefer an IDE? Run `bun run studio` instead of `bun run dev`. Hypen Studio starts the dev server for you and opens an editor with a live preview, state inspector and time-travel debugging at `http://localhost:5173`. You don't need both.

To preview on a device, run `bunx hypen run android` or `bunx hypen run ios` (Simulator) while the project is open. You can also install the CLI globally with `bun add -g @hypen-space/cli`; a global `hypen` (0.6.7+) hands project commands to the project's own CLI, so `hypen dev` and `bun run dev` behave the same.

See the [Getting Started guide](https://docs.hypen.space/docs/getting-started/installation) for the full walkthrough.

## What It Looks Like

Define modules on a `HypenApp` registry, then serve the whole app from the root module.
Define your state, actions to change it and write your normal backend code, Hypen does the rest.
View your app in any Hypen client, the Hypen gallery app, preview it in Hypen studio or create your own client - the choice is yours.


<details open>
<summary><b>TypeScript</b> — <code>@hypen-space/core</code> + <code>@hypen-space/server</code></summary>

```typescript
// server.ts — run with `bun server.ts`
import { HypenApp } from "@hypen-space/core";
import { RemoteServer } from "@hypen-space/server/remote";

const myApp = new HypenApp();

myApp.module("Counter")
  .defineState<{ count: number }>({ count: 0 })
  .onAction("increment", ({ state }) => { state.count += 1; })
  .onAction<{ amount: number }>("add", ({ action, state }) => {
    state.count += action.payload?.amount ?? 0;
  })
  .ui(`
    Column {
      Text("Count: @{state.count}")
      Button { Text("+") }.onClick(@actions.increment)
      Button { Text("+5") }.onClick(@actions.add, amount: 5)
    }
  `);

new RemoteServer().app(myApp).listen(3000);
```

Open `http://localhost:3000`: the server ships a built-in web client. Native clients connect to `ws://localhost:3000`.

> `new RemoteServer().app(myApp)` (no `.module()` call) and named modules as the entry need `@hypen-space/server` 0.6.7 or newer.

To render in your own page instead, write a small client and let Bun bundle it (browsers can't load bare package imports or TypeScript directly):

```typescript
// client.ts
import { RemoteEngine } from "@hypen-space/core";
import { DOMRenderer } from "@hypen-space/web";

const container = document.getElementById("app")!;
const engine = new RemoteEngine("ws://localhost:3000");

// Pass the engine so the renderer can send clicks back to the server.
const renderer = new DOMRenderer(container, engine);

// Each (re)connection streams a complete tree, so start from a clean slate.
engine.onSessionEstablished(() => renderer.clear());
engine.onPatches((patches) => renderer.applyPatches(patches));

await engine.connect();
```

```html
<!-- index.html -->
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <!-- Same base styles as the built-in client -->
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { font-family: system-ui, -apple-system, sans-serif; }
    </style>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="./client.ts"></script>
  </body>
</html>
```

```bash
bun add @hypen-space/web
bun --port=8080 ./index.html   # then open http://localhost:8080
```

`client.ts` uses `document`, so type-checking it needs the browser libs. The `tsconfig.json` that `bun init` writes has `"lib": ["ESNext"]`, which gives `TS2584: Cannot find name 'document'` in the editor or `bunx tsc`; change it to:

```json
{
  "compilerOptions": {
    "lib": ["ESNext", "DOM", "DOM.Iterable"]
  }
}
```

(only the `lib` line changes; keep the other options). Bun runs and bundles the page either way.

Or render to a web canvas, with the same setup:

```typescript
// canvas.ts — load it from <canvas id="app" width="800" height="600"></canvas>
//             plus <script type="module" src="./canvas.ts"></script>
import { RemoteEngine } from "@hypen-space/core";
import { CanvasRenderer } from "@hypen-space/web/canvas";

const canvas = document.getElementById("app") as HTMLCanvasElement;
const engine = new RemoteEngine("ws://localhost:3000");
const renderer = new CanvasRenderer(canvas, engine);

engine.onSessionEstablished(() => renderer.clear());
engine.onPatches((patches) => renderer.applyPatches(patches));

await engine.connect();
```

The canvas renderer fetches its layout engine from `/taffy_wasm_bg.wasm` on the page's origin. `bun ./canvas.html` answers that path with HTML, so the browser warns that `WebAssembly.instantiateStreaming` got the wrong MIME type and the renderer falls back to a CDN copy. To serve it locally, run the page from `Bun.serve` with a route for the file: `"/taffy_wasm_bg.wasm": Bun.file("node_modules/taffy-layout/pkg/taffy_wasm_bg.wasm")` next to `"/": page` (where `import page from "./canvas.html"`). The [remote app guide](https://docs.hypen.space/docs/getting-started/remote-app) has the full script.

</details>

<details>
<summary><b>Go</b> — <code>github.com/hypen-lang/hypen/hypen-golang</code></summary>

Go auto-registers every named module onto the package-level `core.App` singleton. Serve the entry module with `RemoteServer.WithDefinition(...)`; nested modules are discovered from the registry. Requires Go 1.25+ (on older toolchains, `GOTOOLCHAIN=go1.25.0`).

```bash
go get github.com/hypen-lang/hypen/hypen-golang@v0.6.7
```

```go
// main.go — run with `go run .`
package main

import (
	core "github.com/hypen-lang/hypen/hypen-golang"
	"github.com/hypen-lang/hypen/hypen-golang/remote"
)

type CounterState struct {
	Count int `json:"count"`
}

func main() {
	counter := core.NewApp(CounterState{Count: 0}).
		Name("Counter").
		OnAction("increment", func(ctx core.TypedActionContext[CounterState]) {
			ctx.State.Count++
		}).
		OnAction("decrement", func(ctx core.TypedActionContext[CounterState]) {
			ctx.State.Count--
		}).
		UI(`
            Column {
                Text("@{state.count}").fontSize(48)
                Row {
                    Button { Text("-") }.onClick(@actions.decrement)
                    Button { Text("+") }.onClick(@actions.increment)
                }
            }
        `)

	// Blocks until stopped. Open http://localhost:3000 for the built-in web client.
	remote.NewRemoteServer().WithDefinition(counter).Listen(3000)
}
```

> The Go SDK is the `hypen-golang/` subdirectory module, released as tags `hypen-golang/vX.Y.Z` in lockstep with Hypen; its package name is `core`, hence the import alias. To build against a local checkout instead:
>
> ```bash
> go mod edit -replace=github.com/hypen-lang/hypen/hypen-golang=/path/to/hypen/hypen-golang
> go mod tidy
> ```

</details>

<details>
<summary><b>Rust</b> — crate <code>hypen-server</code></summary>

Rust uses `HypenApp::builder()` with route-based module registration. Add `hypen-server = "0.6.7"` and `serde = { version = "1", features = ["derive"] }` to `Cargo.toml`.

```rust
use hypen_server::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
struct Counter {
    count: i32,
}

#[derive(Deserialize)]
struct AddPayload {
    amount: i32,
}

fn main() {
    let app = HypenApp::builder()
        .route("/", HypenApp::module::<Counter>("Counter")
            .state(Counter { count: 0 })
            .on_action::<()>("increment", |state, _, _| { state.count += 1; })
            .on_action::<AddPayload>("add", |state, payload, _| {
                state.count += payload.amount;
            })
            .ui(r#"
                Column {
                    Text("Count: @{state.count}")
                    Button { Text("+") }.onClick(@actions.increment)
                }
            "#)
            .build())
        .build();

    // `app` holds the routes and modules. Serve it from your HTTP framework's
    // WebSocket route (see the hypen-server README, "Framework Integration").
    let _ = app;
}
```

The crate is transport-agnostic: it doesn't open a socket itself. You plug its `RemoteSession` into your own WebSocket server (Axum, Actix, ...). See [Framework Integration](hypen-sdk-rs/README.md#framework-integration), and `examples/social/rust` for a complete Axum server.

</details>

<details>
<summary><b>Swift</b> — <code>HypenServer</code></summary>

> Add the package from its mirror repository: `.package(url: "https://github.com/hypen-lang/hypen-server-swift.git", from: "0.6.7")`, product `HypenServer`. It links the native engine (`libhypen_engine`), which you build from a Hypen checkout at the same version; see the [HypenServer README](hypen-server-swift/README.md#installation).

```swift
struct CounterState: Codable { var count: Int = 0 }
struct AddPayload: Codable { let amount: Int }

let myApp = HypenApp()

let _ = hypen(CounterState())
    .name("Counter")
    .app(myApp)
    .onAction("increment") { state in state.count += 1 }
    .onAction("add", payload: AddPayload.self) { state, payload in
        state.count += payload.amount
    }
    .ui("""
        Column {
            Text("Count: @{state.count}")
            Button("@actions.increment") { Text("+") }
        }
    """)
    .build()

let server = RemoteServer().app(myApp)
try server.listen(3000)
```

</details>

<details>
<summary><b>Kotlin</b> — <code>space.hypen:hypen-kotlin</code></summary>

Kotlin uses a `HypenServer { ... }` DSL to register modules. Modules built with `name(...)` also auto-register on the global `HypenApp` singleton.

The SDK is on Maven Central as `space.hypen:hypen-kotlin` (`implementation("space.hypen:hypen-kotlin:0.6.7")`). The jar bundles the native engine for Linux (x86-64, arm64), macOS (Apple Silicon, Intel) and Windows (x86-64), so no Rust toolchain or library path is needed.

```kotlin
@Serializable
data class CounterState(var count: Int = 0)

sealed interface CounterAction : HypenAction {
    data object Increment : CounterAction
    data object Decrement : CounterAction
}

val counterDef = hypen(CounterState()) {
    name("Counter")
    onAction<CounterAction.Increment> { _, state, _ -> state.count += 1 }
    onAction<CounterAction.Decrement> { _, state, _ -> state.count -= 1 }
    ui("""
        Column {
            Text("Count: @{state.count}")
            Row {
                Button("@actions.decrement") { Text("-") }
                Button("@actions.increment") { Text("+") }
            }
        }
    """.trimIndent())
}

val server = HypenServer {
    module("Counter", counterDef)
}
// server.install(ktorApplication)
```

</details>

> **Just one module for a demo?** Every SDK also accepts a single-module shortcut (TS: `new RemoteServer().module(name, def)`, where `def` comes from `app.defineState(...).ui(template)`; Swift: `RemoteServer(moduleDefinition:)`, etc.). Prefer the `HypenApp` registry once you have more than one module or want routing/nesting.

## WASM modules

A module's logic can also be a **WebAssembly Component** — written in Rust, Go or TypeScript against the [`hypen:module` contract](wit/README.md) — that runs sandboxed next to your TypeScript modules, with only the capabilities you grant it. Build and publish one from a module project, then install it in an app:

```bash
hypen build --target wasm     # in the module project: dist/wasm/*.wasm + templates + hypen-modules.json
hypen pack                    # dist/pack/: an npm-publishable package (publishes nothing)
hypen add @acme/checkout      # in the app: review what each module requests, grant, record in hypen.json + hypen.lock.json
```

Then use it like any module (`Checkout {}` in a template) under `hypen dev` or `RemoteServer` (add `@hypen-space/module-host` to the app). See the [WASM Modules guide](https://docs.hypen.space/docs/guide/wasm-modules), the [security model](https://docs.hypen.space/docs/guide/wasm-module-security), and [`examples/wasm-module`](examples/wasm-module) / [`examples/wasm-http`](examples/wasm-http).

A component project built with `hypen build --target wasm` also runs with no Node or Bun server, in the native `hypen-runtime`:

```bash
hypen run wasm                # builds if needed, fetches hypen-runtime, serves http://127.0.0.1:3000/
```

`hypen run wasm` downloads the prebuilt `hypen-runtime` for the CLI's own version from the GitHub release (Linux x86_64/aarch64, macOS arm64/x86_64, Windows x86_64), checks it against the release's `SHA256SUMS` and caches it under `~/.hypen/runners/`. To do it by hand, download `hypen-runtime-<version>-<target>.tar.gz` (`.zip` on Windows) and `SHA256SUMS` from the [release page](https://github.com/hypen-lang/hypen/releases), run `sha256sum --check --ignore-missing SHA256SUMS` (macOS: `shasum -a 256 --check --ignore-missing SHA256SUMS`), unpack, and run `hypen-runtime --app dist/wasm/app.json --serve 3000`. Elsewhere, build it from source: `cargo build --release --locked -p hypen-engine --features runtime-bin --bin hypen-runtime`, then `hypen run wasm --runner ./target/release/hypen-runtime`.

## How It Works

```
Hypen DSL → Parser (AST) → Engine (IR) → Reconciler → Patches → Native Renderer
                                ↑
                          State / Actions
```

1. You write UI in Hypen's declarative DSL.
2. The **parser** (Rust) turns it into an AST.
3. The **engine** (Rust, compiled to WASM) expands the AST into an intermediate representation, tracks reactive dependencies, and diffs against the previous tree.
4. Minimal **patches** are sent to the platform renderer — DOM, Canvas, Compose, SwiftUI or the native desktop renderer.

The engine is renderer-agnostic. All platforms receive the same patch format.

## Repository Structure

| Directory | What it does | Language |
|-----------|-------------|----------|
| `parser/` | Hypen DSL parser (Chumsky combinators) | Rust |
| `hypen-sdk-rs/` | Rust server SDK (crate: `hypen-server`) | Rust |
| `hypen-engine-rs/` | Core reactive engine, reconciler, WASM build | Rust |
| `hypen-web/` | Web SDK — @hypen-space/core (runtime), @hypen-space/web (DOM & Canvas), @hypen-space/web-engine (browser WASM), @hypen-space/server (Node.js WASM), @hypen-space/module-host (host for WASM-component modules), plus cf, device-web, device-fake, agent | TypeScript |
| `hypen-cli/` | CLI tools (`init`, `dev`, `build`, `build --target wasm`, `add` / `remove` / `modules` / `pack`, `studio`) | TypeScript |
| `wit/`, `wit-v0_2/` | The `hypen:module` WIT contract for WASM-component modules (v0.1 sync, v0.2 Component Model async) and its docs | WIT |
| `hypen-renderer-swift/` | iOS/macOS native renderer | Swift |
| `hypen-renderer-android/` | Android native renderer | Kotlin |
| `hypen-renderer-desktop/` | Native desktop renderer | Rust |
| `hypen-browser/` | Hypen Browser: native desktop shell and `hypen run desktop` runner | Rust |
| `hypen-ios-streamer/` | Stream and control iOS Simulators over HTTP (macOS) | TypeScript |
| `hypen-server-swift/` | Swift server SDK (`HypenServer`) | Swift |
| `hypen-kotlin/` | Kotlin/JVM SDK with Kotlin DSL | Kotlin |
| `hypen-golang/` | Go SDK (module system) | Go |
| `hypen-host-kotlin/` | Kotlin/JVM host library for WASM-component modules over UniFFI — **experimental, unverified** (stale generated bindings, not built in CI) | Kotlin |
| `hypen-lsp/` | Language Server Protocol implementation | TypeScript |
| `tailwind-parse/` | Tailwind CSS class parser | Rust |
| `hypen-docs/` | Documentation site (Fumadocs) | Markdown |
| `benchmarks/` | React vs Hypen runtime benchmark | TypeScript |
| `releases/` | Cloudflare Worker that serves gallery app downloads | JavaScript |
| `engine-compatibility-tests/` | Cross-SDK compatibility test suite | Multi |
| `examples/` | Example apps | Multi |
| `component-gallery-server/` | Server for x-platform screenshot tests | TypeScript |

## Platform SDKs

Hypen has SDKs for multiple platforms, all driven by the same engine:

### UI Renderers

- **iOS/macOS** (`hypen-renderer-swift`) — SwiftUI native renderer (preview; Swift package `HypenSwift` from [hypen-lang/hypen-swiftui](https://github.com/hypen-lang/hypen-swiftui))
- **Android** (`hypen-renderer-android`) — Jetpack Compose native renderer (`space.hypen:hypen-renderer:0.6.7` on Maven Central)
- **Desktop** (`hypen-renderer-desktop`, `hypen-browser`) — native desktop renderer and shell (`hypen run desktop` downloads a prebuilt Hypen Browser for macOS, Windows x86-64 and Linux x86-64 from the [GitHub releases](https://github.com/hypen-lang/hypen/releases); the `hypen-renderer-desktop` crate is not on crates.io, use it from a checkout)
- **Web** (`@hypen-space/web`) — DOM and Canvas renderers for the browser

### Server SDKs

All server SDKs share the same module system (typed state, typed actions, lifecycle hooks, nested modules, session persistence) and speak the same WebSocket patch protocol.

- **Node.js / Bun** (`@hypen-space/server` + `@hypen-space/core`) — [README](hypen-web/packages/server/README.md)
- **Go** (`github.com/hypen-lang/hypen/hypen-golang@v0.6.7`) — [README](hypen-golang/README.md)
- **Rust** (crate: `hypen-server`) — [README](hypen-sdk-rs/README.md)
- **Swift** (`HypenServer` from [hypen-lang/hypen-server-swift](https://github.com/hypen-lang/hypen-server-swift), 0.6.7) — [README](hypen-server-swift/README.md)
- **Kotlin / JVM** (`space.hypen:hypen-kotlin:0.6.7` on Maven Central, native engine bundled) — [README](hypen-kotlin/README.md)

### Browser client

- **Web client** (`@hypen-space/web-engine`) — Browser WASM engine. For shipping a browser app, use `hypen build`, which bundles the engine and your modules into a static site.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for detailed development workflows and guidelines. To rebuild the engine WASM, run `bun run build:wasm` from the repository root. It needs `wasm-pack` and the `wasm32-wasip1` target, and exits with install instructions if they are missing (pass `--install-tools` to `hypen-engine-rs/build-wasm.sh` to install them automatically).

## Reference docs in this repo

- [SPEC.md](SPEC.md) — RFC-0001: Stateful module system specification
- [Parser README](parser/README.md) — Parser architecture and usage
- [Engine README](hypen-engine-rs/README.md) — Engine architecture and API
- [WIT contract](wit/README.md) and [module hosting architecture](wit/ENGINE_INTEGRATION.md) — WASM-component modules
- [CLI README](hypen-cli/README.md) — CLI commands and project structure
- [Core SDK README](hypen-web/packages/core/README.md) — TypeScript SDK documentation
- [Node Server SDK README](hypen-web/packages/server/README.md)
- [Go Server SDK README](hypen-golang/README.md)
- [Rust Server SDK README](hypen-sdk-rs/README.md)
- [Swift Server SDK README](hypen-server-swift/README.md)
- [Kotlin Server SDK README](hypen-kotlin/README.md)

## Community

- [Discussions](https://github.com/hypen-lang/hypen/discussions) — questions, show-and-tell, design threads.
- [Issues](https://github.com/hypen-lang/hypen/issues) — bugs and feature requests.
- [Releases](https://github.com/hypen-lang/hypen/releases) — versioned changelog; every SDK ships in lockstep.
- [Blog](https://hypen.space/blog) — release write-ups and measurements.

## License

MIT
