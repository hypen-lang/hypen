# wasm-package

A TypeScript Hypen app that uses a **module package**: three Rust modules
that ship together and are used with **one tag**.

```hypen
module App {
    Column {
        Cart {}        // the app's own TypeScript module
        Checkout {}    // the package: one tag
        Orders {}      // the app's own TypeScript module
    }
}
```

The package (`modules/checkout/`, published name `hypen-example-checkout`)
has three modules, each a Rust crate built to a WebAssembly Component:

| Module | Role | Asks for |
|--------|------|----------|
| `Checkout` | The package's **root** and its only export. Its template places the other two; "Place order" reads the total and hands the order to the app. | `reads: Pricing` · `dispatches: Cart, Orders` |
| `Cart` | **Internal.** The items being bought. | nothing |
| `Pricing` | **Internal.** Follows `Cart`, computes the total, tells `Cart` its discount. | `reads: Cart` · `dispatches: Cart` |

Three things to notice:

- **One tag.** The app writes `Checkout {}`. It never names `Cart` or
  `Pricing` of the package — they are not exported, so it could not.
- **The same name twice.** The app has its *own* module called `Cart`
  ("Saved for later", `src/components/Cart/`). The package's internal `Cart`
  is installed under the package's namespace, and when the package's code
  says `"cart"` it means its own. The two never meet: saving an item for
  later does not change the checkout, and placing an order does not clear
  what you saved.
- **A module the app provides.** `Checkout` dispatches `placed` to `Orders`,
  which is *not* in the package: the package declares it
  (`"external": ["Orders"]`) and the app has it (`src/components/Orders/`).
  An app whose module is called something else points the name at it:
  `hypen add … --map Checkout.Orders=Sales`.

## Run

From this directory, with the in-repo CLI:

```bash
bun ../../hypen-cli/bin/hypen.ts dev          # http://localhost:3000
```

```
  Package:    ./modules/checkout (built from source): Cart, Checkout, Pricing — use Checkout {}
```

Open the page and click around, or drive it from a second terminal over the
same WebSocket protocol a renderer uses:

```bash
bun scripts/drive.ts ws://localhost:3000
```

```
  click "Save one for later"
    <- Saved for later: 1

  click "Add grinder ($48.00)"
    <- Checkout items: 2
    <- Subtotal: $52.50
    <- Total: $47.25
    <- Checkout discount: 10%

  click "Place order"
    <- Order 1 placed for $47.25.
    <- Checkout items: 0
    <- Orders placed: 1
    <- Last order: $47.25 (from the "checkout" module)
```

In this repository `tsconfig.json` points `@hypen-space/*` at the SDK sources
next to the example. In your own project, drop those `paths` and install the
packages: `bun add @hypen-space/core @hypen-space/server @hypen-space/module-host`.

## How the app uses the package

Here the package is a **source package**: a module project in the same
repository that `hypen dev` builds. The app's `hypen.json` has one entry:

```json
"wasm": {
  "packages": {
    "./modules/checkout": {
      "source": true,
      "fallback": "./modules/checkout/prebuilt"
    }
  }
}
```

With a Rust toolchain (`rustup target add wasm32-wasip2`), `hypen dev`
builds the three crates at startup, watches `modules/checkout/` and, when a
source file changes, rebuilds and reloads the modules in the open page. A
source package is granted what its own `hypen.json` declares, so nothing is
repeated in the app.

**Without a toolchain** — or with `HYPEN_NO_SOURCE_BUILD=1` — `hypen dev`
uses the committed `fallback` (a packed copy, about 320 KB for the three
components) and says so. The example runs on a machine with only Bun.

## The package story: pack → add → modules → dev

The same package, the way someone *else's* app would get it.

**1. Pack it** (in the module project; needs the Rust toolchain):

```bash
cd modules/checkout
bun ../../../../hypen-cli/bin/hypen.ts pack     # → dist/pack/
```

`dist/pack/` is an npm-publishable directory: the three `.wasm` components,
their templates, `hypen-modules.json` (every module, the SHA-256 of its
component and what it requests) and a README listing those requests.
Nothing is published — `cd dist/pack && npm publish` is yours to run. The
committed `prebuilt/` directory is a copy of it.

**2. Add it** to an app. In an app that has `Orders` (a copy of this one
without the `wasm` section of `hypen.json` will do):

```bash
cp -r /path/to/modules/checkout/dist/pack vendor/checkout
hypen add ./vendor/checkout                         # or: hypen add hypen-example-checkout, once published
```

```
  hypen-example-checkout 0.1.0  3 modules, 318 KB
  from ./vendor/checkout
  Hypen example: a checkout made of three modules, installed with one tag

  Cart  (internal) 102 KB — requests nothing
  Checkout 108 KB requests to:
     1. read the state of the Pricing module (same package)
     2. dispatch actions to the Cart module (same package)  ! it can run Cart's action handlers
     3. dispatch actions to the Orders module (this app's module)  ! it can run Orders's action handlers
  Pricing  (internal) 108 KB requests to:
     4. read the state of the Cart module (same package)
     5. dispatch actions to the Cart module (same package)  ! it can run Cart's action handlers

  Grant: [a] all of the above   [m] choose per module   [c] choose per capability   [n] cancel  ›
```

Nothing from the package runs, and nothing is granted without an answer
(`--yes`, or `--grant` / `--deny` per capability, where there is no
terminal). Note line 2: "the Cart module (same package)" — the package's
own, although this app has a `Cart` too. The decision is written as ONE
entry in `hypen.json` (`wasm.packages`, with the grants) and recorded in
`hypen.lock.json`; commit both.

**3. See what is installed:**

```bash
hypen modules
```

```
  ./vendor/checkout (hypen-example-checkout) 0.1.0  current
    Cart  (internal)
      granted:   nothing
      requested: nothing
    Checkout
      granted:   reads:Pricing, dispatches:Cart, dispatches:Orders
      requested: reads:Pricing, dispatches:Cart, dispatches:Orders
    Pricing  (internal)
      granted:   reads:Cart, dispatches:Cart
      requested: reads:Cart, dispatches:Cart
    use: Checkout {}
    internal names are private to the package (installed as HypenExampleCheckout__Cart, …; they cannot clash with the app's)
```

**4. Run it:** `hypen dev`. Adding or removing a package while `hypen dev`
is running is applied live; `hypen remove <package>` undoes the add.

## Working on the package

`modules/checkout/` is a Hypen project of its own (a Cargo workspace, one
crate per module under `ui/<Name>/`). What each module may do is declared
once, in `modules/checkout/hypen.json`:

```json
"wasm": {
  "language": "rust",
  "name": "hypen-example-checkout",
  "exports": ["Checkout"],
  "external": ["Orders"],
  "modules": {
    "Checkout": { "reads": ["Pricing"], "dispatches": ["Cart", "Orders"] },
    "Pricing": { "reads": ["Cart"], "dispatches": ["Cart"] }
  }
}
```

```bash
cd modules/checkout
bun ../../../../hypen-cli/bin/hypen.ts build --target wasm   # dist/wasm/: three components, templates, app.json, hypen-modules.json
```

The first build provisions each crate's `wit/` directory (the `hypen:module`
WIT; git-ignored here). Refresh the committed fallback after changing a
crate:

```bash
bun run build:checkout      # hypen pack, then copies dist/pack to modules/checkout/prebuilt
git add -f modules/checkout/prebuilt/*.wasm    # *.wasm is git-ignored repository-wide
```

## Files

```
hypen.json                          the app; one entry for the package
src/components/App/                 entry (TypeScript): Cart, Checkout {}, Orders
src/components/Cart/                the app's OWN Cart
src/components/Orders/              the module the package expects the app to provide
modules/checkout/hypen.json         the module project: exports, external, what each module requests
modules/checkout/ui/Checkout/       the package's root (Rust) and its template
modules/checkout/ui/Cart/           internal (Rust)
modules/checkout/ui/Pricing/        internal (Rust)
modules/checkout/prebuilt/          the committed fallback package (hypen pack output)
scripts/drive.ts                    a small protocol client
```

The example is booted and clicked through by
`hypen-cli/tests/example-wasm-package.test.ts`: as committed (on the fallback
by default, building the crates with `HYPEN_WASM_E2E=1`), and through the
`hypen add` → `hypen modules` → `hypen dev` walkthrough above.
