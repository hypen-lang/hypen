#!/usr/bin/env bun
/**
 * Hypen CLI
 *
 * Works with both Bun and Node.js runtimes.
 *
 * Commands:
 *   hypen init [name]    Initialize a new Hypen project
 *   hypen dev            Start development server
 *   hypen build          Build for production
 *   hypen generate       Generate component imports
 *   hypen run            Install and launch on device/simulator
 */

import { parseArgs } from "util";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "fs";
import { join, resolve, dirname, basename, relative } from "path";
import { execSync } from "child_process";
import { tmpdir, constants as osConstants } from "os";
import { fileURLToPath } from "url";
import { pink, yellow, dim, boldPink, boldYellow } from "../src/colors.js";
import { promptSkillChoice, installSkills, ensureGitignoreSkillEntries } from "../src/skills.js";
import { renderBanner } from "../src/banner.js";
import { maybeRunOnboarding } from "../src/onboarding.js";
import { promptLanguage, promptModuleLayout, type Language } from "../src/init/prompts.js";
import {
  generateTypescriptProject,
  buildTsPackageJson,
} from "../src/init/typescript.js";
import { generateGoProject } from "../src/init/go.js";
import { generateKotlinProject } from "../src/init/kotlin.js";
import { initTargetProblem } from "../src/init/target.js";
import { nonTsProjectKind, nonTsRunHint, parsePortArg } from "../src/project-kind.js";
import { findLocalCli, findPackageRoot, importFromProject } from "../src/dev-resolve.js";
import { allowDevClientStateUpdates, projectServerFeatureIds } from "../src/server-compat.js";
import { isHypenDebugEnv } from "../src/dev-debug.js";
import { createHypenSourceValidator, formatReloadError } from "../src/dev-diagnostics.js";

/**
 * Detect runtime
 */
const isBun = typeof globalThis.Bun !== "undefined";

/**
 * Read version from package.json.
 *
 * Walks up from this file looking for the nearest package.json that
 * names `@hypen-space/cli`. From source, that's one level up
 * (`bin/hypen.ts` → repo root). From the published bundle, it's two
 * (`dist/bin/hypen.js` → package root), since the build doesn't copy
 * package.json into dist/.
 */
function getVersion(): string {
  try {
    const __filename = fileURLToPath(import.meta.url);
    let dir = dirname(__filename);
    for (let i = 0; i < 6 && dir !== "/" && dir !== "."; i++) {
      const pkgPath = resolve(dir, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
          if (pkg?.name === "@hypen-space/cli" && pkg.version) return pkg.version;
        } catch {}
      }
      dir = dirname(dir);
    }
  } catch {}

  return "0.0.0";
}

const VERSION = getVersion();

const HELP = `${renderBanner(VERSION, "Declarative UI framework CLI")}
  ${boldYellow("Usage:")}
    hypen <command> [options]
    hypen <command> --help      ${dim("that command's own flags and examples")}

  ${boldYellow("Commands:")}
    ${dim("Project")}
      ${pink("init")} [name]       Create a new Hypen project
      ${pink("dev")}               Start the development server (hot reload)
      ${pink("build")}             Build for production (${dim("--target wasm")}: portable WASM modules)
      ${pink("generate")}          Generate component imports
      ${pink("run")} <platform>    Install and launch on a device (android|ios|desktop), or run
                        the wasm build with hypen-runtime (wasm)

    ${dim("WASM module packages")}
      ${pink("add")} <package>     Install a WASM module package (npm name, directory, .tgz)
      ${pink("remove")} <name>     Remove an installed package, or one of its modules
      ${pink("modules")}           List installed packages: granted vs requested ${dim("(alias: list)")}
      ${pink("pack")}              Pack this module project into an npm-publishable package

    ${dim("Checks and tools")}
      ${pink("check")} [path...]   Accessibility + template checks over .hypen files
      ${pink("a11y")} [path...]    Accessibility checks only
      ${pink("theme")} export      Export design tokens (CSS, Android, iOS)
      ${pink("studio")}            Open Hypen Studio IDE
      ${pink("test")}              Open Studio Test Mode (live previews + device mirrors)

  ${boldYellow("General options:")}
    -h, --help          Show this help (${dim("hypen <command> --help")} for one command)
    -v, --version       Show version number
    -p, --port <port>   Server port (dev, studio, test, run)
    -o, --outDir <dir>  Output directory (build, pack, theme export; default: dist)

  ${boldYellow("dev:")}
    -d, --debug         Verbose framework logging (or ${dim("DEBUG=hypen:*")})
    --a11y              Print accessibility findings on every rebuild

  ${boldYellow("build:")}
    -t, --target <t>    spa (default) or wasm (one .wasm component per module)
    -m, --minify        Minify (default on; ${dim("--no-minify")} to disable)
    -s, --sourcemap     Emit external source maps
    --keep-temp         --target wasm: keep the intermediate build directory

  ${boldYellow("add / remove / pack:")}
    -y, --yes           add: grant exactly what the package requests
    --grant <cap>       add: grant one capability (${dim("Pricing.reads:Cart")}, ${dim("Tax.http")}, ${dim("all")})
    --deny <cap>        add: withhold one capability (wins over --yes)
    --only <A,B>        add, pack: only these modules / components
    --as <Name=New>     add: install the exported module Name under the name New
    --map <M.Name=Mod>  add: where module M uses the app's Name, use the app's Mod
    --uninstall         remove: also remove the npm dependency
    --name <npm-name>   pack: the npm name of the package
    --no-build          pack: pack the existing build output without rebuilding;
                        run wasm: run the existing wasm build as is

  ${boldYellow("studio / test / run / theme:")}
    --no-open           studio, test: don't open a browser tab
    --session <id>      studio: load a teleported hypen.space session
    --studio-port <p>   test, run --studio: Studio's own port (default: 5173)
    --url <ws://>       run: connect the runner to an existing server
    --studio            run: open Studio alongside the runner
    --clean             run: re-download the cached runner
    --device <serial>   run android: adb serial to use
    --runner <path>     run desktop / wasm: a hypen-browser / hypen-runtime binary
    --app <app.json>    run wasm: run this manifest (default: <outDir>/wasm/app.json)
    --data-dir <dir>    run wasm: persist module storage under <dir>
    --cache-dir <dir>   run wasm: compiled modules (default: ~/.hypen/runtime-cache)
    --format <f>        theme export: css, android, ios or all (default: all)

  ${boldYellow("Examples:")}
    ${dim("$")} hypen init my-app
    ${dim("$")} hypen dev --port 3000
    ${dim("$")} hypen build
    ${dim("$")} hypen build --target wasm
    ${dim("$")} hypen add @acme/checkout
    ${dim("$")} hypen add ./vendor/checkout --grant Pricing.reads:Cart --deny Tax.http
    ${dim("$")} hypen modules
    ${dim("$")} hypen remove @acme/checkout
    ${dim("$")} hypen pack --name @acme/checkout
    ${dim("$")} hypen check
    ${dim("$")} hypen studio --port 5173
    ${dim("$")} hypen test
    ${dim("$")} hypen run android
    ${dim("$")} hypen run ios --studio
    ${dim("$")} hypen run wasm
`;

/**
 * Per-command help, printed by `hypen <command> --help`. Each entry lists
 * exactly the flags that command reads below — keep them in sync.
 */
const COMMAND_HELP: Record<string, string> = {
  add: `
  ${boldPink("hypen add")} ${dim("-")} Install a WASM module package into this app

  ${boldYellow("Usage:")}
    hypen add <package> [options]

  <package> is one of:
    an npm package      ${dim("@acme/checkout, @acme/checkout@^1.2, file:../checkout/dist/pack")}
                        added with the project's package manager (bun / npm /
                        pnpm / yarn, by lockfile) with lifecycle scripts OFF
    a directory         ${dim("./vendor/checkout")}   used where it is
    a manifest          ${dim("./vendor/checkout/hypen-modules.json")}
    a tarball           ${dim("./checkout-1.2.0.tgz")}   extracted into ./hypen_modules/
    an installed one    ${dim("@acme/checkout")}   reviewed again (after an upgrade)

  Shows every module of the package and what it asks for, then records the
  decision: ONE entry in hypen.json (wasm.packages.<package>, with the
  grants you gave) and what was reviewed in hypen.lock.json. Commit both.
  Nothing from the package is executed, and nothing is granted without a
  decision — interactively, or with the flags below.

  ${boldYellow("Options:")}
    -y, --yes           Grant exactly what the package requests
    --grant <cap>       Grant one capability; repeatable
    --deny <cap>        Withhold one capability; repeatable (wins over --yes)
                        <cap> is [Module.]capability: ${dim("Pricing.reads:Cart")},
                        ${dim("Pricing.dispatches")}, ${dim("Tax.http")}, ${dim("storage:cloud")}, ${dim("Pricing.all")}, ${dim("all")}
    --only <A,B>        Install only these modules / components
    --as <Name=New>     Install the exported module Name as New; repeatable
    --map <M.Name=Mod>  Where module M of the package reads or dispatches to
                        Name (a module the APP provides), use the app's Mod;
                        repeatable. ${dim("--map Pricing.Cart=Basket")}

  A package is self-contained: only what it EXPORTS (by default its entry)
  becomes a name in your app (${dim("Checkout {}")}); its other modules are internal
  and cannot clash with yours, even under the same name.

  Without a terminal (CI, pipes) every requested capability needs a flag;
  otherwise the command fails and lists them.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen add @acme/checkout
    ${dim("$")} hypen add ./vendor/checkout --yes
    ${dim("$")} hypen add @acme/checkout --grant Pricing.reads:Cart --deny Tax.http
`,
  remove: `
  ${boldPink("hypen remove")} ${dim("-")} Remove an installed module package, or one of its modules

  ${boldYellow("Usage:")}
    hypen remove <package | Module> [options]

  ${boldYellow("Options:")}
    --uninstall         Also remove the npm dependency (asked in a terminal
                        when the package is one)

  Removes the hypen.json entry (wasm.packages.<package>) and its record in
  hypen.lock.json. Given a module name, only that module is dropped from its
  package (refused when what stays still uses it). Files are never deleted:
  a package directory stays where it is, and the npm dependency is removed
  only with --uninstall (or when you answer yes in a terminal).

  ${boldYellow("Examples:")}
    ${dim("$")} hypen remove @acme/checkout --uninstall
    ${dim("$")} hypen remove Tax
`,
  modules: `
  ${boldPink("hypen modules")} ${dim("-")} List the app's hosted (WASM) modules by package

  ${boldYellow("Usage:")}
    hypen modules        ${dim("(alias: hypen list)")}

  Per package: where it comes from, its version and whether it still is
  what was reviewed; per module: what it was granted, what it requests and
  what is withheld. Exits 1 when a package needs attention (never reviewed,
  requests more than was reviewed, changed bytes, unreadable). It takes no
  options and changes nothing.

  A package's internal modules are listed by the names its author gave them;
  the namespaced name each is installed under is shown once, as a detail.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen modules
    ${dim("$")} hypen add @acme/checkout      ${dim("# review a package again after it changed")}
`,
  pack: `
  ${boldPink("hypen pack")} ${dim("-")} Pack a module project into an npm-publishable package

  ${boldYellow("Usage:")}
    hypen pack [options]

  Runs ${dim("hypen build --target wasm")} and writes <outDir>/pack/: every
  module (.wasm + .hypen) and template-only component the project builds,
  hypen-modules.json, a package.json marked ${dim('"hypen": { "modules": … }')} and a
  README listing the capabilities each module requests. Nothing is published:
  ${dim("cd dist/pack && npm publish")} is yours to run.

  ${boldYellow("Options:")}
    --name <npm-name>   The package's npm name (default: hypen.json "wasm.npm",
                        then the project's name)
    --only <A,B>        Pack only these modules / components
    -o, --outDir <dir>  Output directory (default: hypen.json "outDir", else dist)
    --no-build          Pack the existing <outDir>/wasm without rebuilding

  The package's identity comes from hypen.json "wasm" (name, version,
  description, exports, external), falling back to package.json / Cargo.toml.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen pack
    ${dim("$")} hypen pack --name @acme/checkout
    ${dim("$")} hypen pack --only Checkout,Cart,Pricing --no-build
`,
  init: `
  ${boldPink("hypen init")} ${dim("-")} Create a new Hypen project

  ${boldYellow("Usage:")}
    hypen init [name]

  Prompts for a language (TypeScript, Go, Kotlin), a module layout, and
  which AI agent skills to install, then scaffolds a Counter starter
  (Router + Home + Counter) into ${dim("./<name>")} (or the current directory)
  and installs dependencies.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen init my-app
`,
  dev: `
  ${boldPink("hypen dev")} ${dim("-")} Start the development server with hot reload

  ${boldYellow("Usage:")}
    hypen dev [options]

  ${boldYellow("Options:")}
    -p, --port <port>   Server port (default: hypen.json "port", else 3000)
    -d, --debug         Verbose framework logging (also: ${dim("DEBUG=hypen:*")})
    --a11y              Print accessibility findings on the initial build and
                        every rebuild (also hypen.json ${dim('"a11y": { "dev": true }')})

  Serves the web client at http://localhost:<port> and a Remote UI endpoint
  at ws://localhost:<port> for native runners.

  WASM modules declared in hypen.json (${dim("wasm.packages")}, written by ${dim("hypen add")};
  ${dim("wasm.modules.<Name>.component")}) run in the same server. A package marked
  ${dim('"source": true')} is built from its module project and rebuilt when its
  sources change; ${dim("hypen add")} / ${dim("hypen remove")} in another terminal are applied
  to the running server (open pages reconnect).

  Server-based projects (hypen.json "entry" is a .ts/.js script) run that
  script with ${dim("bun --hot")} and receive the port as ${dim("PORT")}. The script builds
  its own server, so hypen.json's WASM modules are handed to it instead:
  resolved into .hypen/hosted.json, whose path is in ${dim("HYPEN_HOSTED_MANIFEST")};
  the banner prints the lines that load it.

  Runs under Bun or Node. Under Node the project's ${dim("component.ts")} modules
  are imported directly, which needs Node >= 22.18 (TypeScript type
  stripping); older Node versions exit with instructions to use Bun.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen dev
    ${dim("$")} hypen dev --port 4000 --debug
`,
  build: `
  ${boldPink("hypen build")} ${dim("-")} Build for production

  ${boldYellow("Usage:")}
    hypen build [options]

  ${boldYellow("Options:")}
    -t, --target <t>    Build target: spa (default) or wasm
    -o, --outDir <dir>  Output directory (default: hypen.json "outDir", else dist)
    -m, --minify        Minify output (default: on; ${dim("--no-minify")} to disable)
    -s, --sourcemap     Emit external source maps
    --keep-temp         With --target wasm: keep the intermediate build
                        directory (<outDir>/.wasm-temp) for debugging

  ${boldYellow("Output:")} ${dim("(component projects)")}
    A static site: index.html, main.js, the engine WASM (no CDN at runtime)
    and server.js, a zero-dependency server with SPA fallback:
    ${dim("$")} node dist/server.js        ${dim("# PORT=8080 to change the port")}
    Any static host works if unknown paths fall back to index.html.
    Script-entry projects (hypen.json "entry": "./src/app.ts") get the entry
    bundled to dist/main.js instead (run with bun dist/main.js).

  ${boldYellow("Output:")} ${dim("(--target wasm, component projects only)")}
    <outDir>/wasm/: one <Module>.wasm component per stateful module, the
    <Module>.hypen templates and an app.json manifest, runnable with
    ${dim("hypen run wasm")} (fetches hypen-runtime) or
    ${dim("hypen-runtime --app <outDir>/wasm/app.json")}. The language is detected
    from the project: Cargo.toml (Rust, needs cargo + the wasm32-wasip2
    target), go.mod (Go, needs tinygo >= 0.39 + wit-bindgen-go), else
    TypeScript (needs @bytecodealliance/jco); hypen.json "wasm.language"
    ("ts" | "go" | "rust") overrides detection. --minify / --sourcemap do
    not apply. Go is experimental (not exercised in CI): a Go module gets
    its state, actions and lifecycle; it cannot read or dispatch to other
    modules yet, and "http" cannot be granted to it.
    Also written: hypen-modules.json, the package manifest ${dim("hypen pack")} and
    ${dim("hypen add")} work with.
    Modules are deny-by-default: grant capabilities per module in hypen.json,
    e.g. ${dim('"wasm": { "modules": { "Cart": { "reads": ["Catalog"],')}
    ${dim('"dispatches": ["Catalog"], "storage": ["app"], "http": true } } }')}
    (defaults: no reads/dispatches, local storage only, no HTTP).

  ${boldYellow("Examples:")}
    ${dim("$")} hypen build
    ${dim("$")} hypen build --outDir out --no-minify --sourcemap
    ${dim("$")} hypen build --target wasm
`,
  generate: `
  ${boldPink("hypen generate")} ${dim("-")} Generate component imports

  ${boldYellow("Usage:")}
    hypen generate

  Scans the components directory (hypen.json "components", default
  ./src/components) and writes ${dim(".hypen/components.generated.ts")} in the
  project root.
`,
  theme: `
  ${boldPink("hypen theme")} ${dim("-")} Work with the project's theme file

  ${boldYellow("Usage:")}
    hypen theme export [--format css|android|ios|all] [--outDir <dir>]

  The theme file is the JSON form of createTheme's options
  (${dim('{ "tokens": {…}, "schemes": { "dark": {…} } }')}), found at hypen.json
  "theme" or ./theme.json. ${dim("hypen check")} validates @theme references
  against it; ${dim("export")} writes the same tokens for each platform:
    css      theme.css — custom properties, schemes under [data-hypen-scheme]
    android  values/ and values-night/hypen_theme.xml
    ios      HypenTheme.xcassets (light/dark color sets) + HypenTheme.swift

  ${boldYellow("Options:")}
    --format <f>        One format, or all (default)
    -o, --outDir <dir>  Output directory (default: theme-export)
`,
  check: `
  ${boldPink("hypen check")} ${dim("-")} Check .hypen files: accessibility + template references

  ${boldYellow("Usage:")}
    hypen check [path...]      ${dim("(accessibility only: hypen a11y [path...])")}

  Paths may be files or directories; with none, the project's components
  directory is checked. Besides accessibility conformance, each template is
  checked against its module and the project:
    unknown-state-path   @state.x not in the module's initial state
    unknown-action       @actions.x with no onAction handler
    unknown-component    not built in and not a component in the project
    item-outside-loop    @item… where no ForEach/List/Grid supplies a row
    unknown-theme-token  @theme.x not defined in the project's theme file
  Templates without a TypeScript module get only the module-independent
  rules, and the report says so.

  Suppress a finding with a trailing ${dim("// hypen-a11y-ignore [rule-id, ...]")} or
  ${dim("// hypen-check-ignore [rule-id, ...]")} comment (or one on the line above),
  or project-wide via hypen.json ${dim('"a11y": { "ignoreRules": [...] }')} /
  ${dim('"check": { "ignoreRules": [...] }')}. Suppressed findings are counted.

  ${boldYellow("Exit codes:")}
    0  clean    1  findings    2  could not check (missing path, parse error)

  ${boldYellow("Examples:")}
    ${dim("$")} hypen check
    ${dim("$")} hypen check src/components/App/component.hypen
    ${dim("$")} hypen a11y
`,
  a11y: `
  ${boldPink("hypen a11y")} ${dim("-")} Run accessibility conformance over .hypen files

  ${boldYellow("Usage:")}
    hypen a11y [path...]       ${dim("(hypen check adds template checks)")}

  Paths may be files or directories; with none, the project's components
  directory is checked. Suppress a finding with a trailing
  ${dim("// hypen-a11y-ignore [rule-id, ...]")} comment (or one on the line above),
  or project-wide via hypen.json ${dim('"a11y": { "ignoreRules": ["rule-id"] }')}.

  ${boldYellow("Exit codes:")}
    0  clean    1  findings    2  could not check (missing path, parse error)
`,
  studio: `
  ${boldPink("hypen studio")} ${dim("-")} Open Hypen Studio IDE

  ${boldYellow("Usage:")}
    hypen studio [options]

  ${boldYellow("Options:")}
    -p, --port <port>   Studio port (default: 5173; the next free port is used
                        if it is taken)
    --no-open           Don't open a browser tab
    --session <id>      Load a teleported hypen.space session into a new
                        ./hypen-<id> project and open it

  ${boldYellow("Examples:")}
    ${dim("$")} hypen studio
    ${dim("$")} hypen studio --port 5180 --no-open
`,
  test: `
  ${boldPink("hypen test")} ${dim("-")} Open Studio Test Mode (live previews + device mirrors)

  ${boldYellow("Usage:")}
    hypen test [options]

  ${boldYellow("Options:")}
    -p, --port <port>   Preview server port (default: hypen.json "port", else
                        3000; the next free port is used if it is taken)
    --studio-port <port>
                        Studio's own port (default: 5173; the next free port
                        is used if it is taken)
    --no-open           Don't open a browser tab

  Inside a project, starts a Remote UI server for the entry module and opens
  Test Mode connected to it; elsewhere Studio opens in connect-only mode.
  Edits to the components hot-reload every connected preview.

  ${boldYellow("Examples:")}
    ${dim("$")} hypen test
    ${dim("$")} hypen test --port 4000 --studio-port 5180 --no-open
`,
};

interface Config {
  components: string;
  entry: string;
  port?: number;
  outDir?: string;
  /**
   * Accessibility options: `ignoreRules` suppresses those rule ids
   * project-wide (check + dev loop); `dev: true` enables findings on
   * `hypen dev` rebuilds without the `--a11y` flag.
   */
  a11y?: { ignoreRules?: string[]; dev?: boolean };
  /** Template checks: `ignoreRules` suppresses those rule ids project-wide. */
  check?: { ignoreRules?: string[] };
  /** Path of the project's theme file (default: `theme.json` when present). */
  theme?: string;
  /**
   * `hypen build --target wasm` options, passed through raw and parsed by
   * `parseWasmConfig` (src/wasm/config.ts): `language` override and per-module
   * capability grants (`modules.<Name>.{reads,dispatches,storage,http}`).
   */
  wasm?: unknown;
}

async function loadConfig(): Promise<Config> {

  // Try hypen.json
  const configJsonPath = resolve("hypen.json");
  if (existsSync(configJsonPath)) {
    try {
      const raw = readFileSync(configJsonPath, "utf-8");
      const config = JSON.parse(raw);
      const parsedConfig: Config = {
        components: config.components || "./src/components",
        entry: config.entry || "App",
        port: config.port,
        outDir: config.outDir || config.build?.outDir,
        a11y:
          config.a11y && typeof config.a11y === "object"
            ? {
                // Non-string entries are dropped rather than silently
                // matching nothing at check time.
                ignoreRules: Array.isArray(config.a11y.ignoreRules)
                  ? config.a11y.ignoreRules.filter(
                      (rule: unknown): rule is string => typeof rule === "string",
                    )
                  : undefined,
                // Anything but literal `true` stays off — dev-loop findings
                // are strictly opt-in.
                dev: config.a11y.dev === true,
              }
            : undefined,
        theme: typeof config.theme === "string" && config.theme ? config.theme : undefined,
        check:
          config.check && typeof config.check === "object"
            ? {
                ignoreRules: Array.isArray(config.check.ignoreRules)
                  ? config.check.ignoreRules.filter(
                      (rule: unknown): rule is string => typeof rule === "string",
                    )
                  : undefined,
              }
            : undefined,
        wasm: config.wasm,
      };
      // Validate port from config file
      if (parsedConfig.port !== undefined) {
        const portError = validatePort(parsedConfig.port);
        if (portError) {
          console.error(`\n  Error in hypen.json: ${portError}\n`);
          process.exit(1);
        }
      }
      return parsedConfig;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof SyntaxError) {
        console.error(`\n  Error parsing hypen.json: ${msg}\n`);
      } else {
        console.error(`\n  Error loading hypen.json: ${msg}\n`);
      }
      process.exit(1);
    }
  }

  // Default config
  return {
    components: "./src/components",
    entry: "App",
    port: 3000,
    outDir: "dist",
  };
}

/**
 * Validate a port number
 */
function validatePort(port: number): string | null {
  if (isNaN(port) || !Number.isInteger(port)) {
    return "Port must be a valid integer";
  }
  if (port < 1 || port > 65535) {
    return "Port must be between 1 and 65535";
  }
  return null;
}

/**
 * Validate a project name
 */
function validateProjectName(name: string): string | null {
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) {
    return `Invalid project name "${name}": contains special characters`;
  }
  if (name.startsWith(".") || name.startsWith("-")) {
    return `Invalid project name "${name}": cannot start with "." or "-"`;
  }
  if (name.length > 214) {
    return `Invalid project name "${name}": too long (max 214 characters)`;
  }
  return null;
}

/**
 * Give a Kotlin scaffold a `./gradlew` wrapper using the Gradle on PATH.
 * Generated in an empty scratch project and copied over, so it doesn't
 * configure the scaffold itself (no plugin/dependency downloads during
 * `hypen init`). Returns false when there's no usable Gradle.
 */
function generateGradleWrapper(projectDir: string): boolean {
  const scratch = mkdtempSync(join(tmpdir(), "hypen-gradle-wrapper-"));
  try {
    writeFileSync(join(scratch, "settings.gradle.kts"), "");
    execSync("gradle wrapper --quiet", { cwd: scratch, stdio: "ignore", timeout: 120_000 });
    for (const file of ["gradlew", "gradlew.bat", "gradle/wrapper/gradle-wrapper.jar", "gradle/wrapper/gradle-wrapper.properties"]) {
      const from = join(scratch, file);
      if (!existsSync(from)) return false;
      mkdirSync(dirname(join(projectDir, file)), { recursive: true });
      cpSync(from, join(projectDir, file));
    }
    return true;
  } catch {
    return false;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Initialize a new project
 */
async function initProject(name?: string) {
  const projectDir = name ? resolve(name) : process.cwd();
  const projectName = name || "hypen-app";

  // Validate project name
  if (name) {
    const nameError = validateProjectName(name);
    if (nameError) {
      console.error(`\n  ${nameError}\n`);
      process.exit(1);
    }
  }

  // Refuse to scaffold over an existing project: the generators overwrite
  // package.json, hypen.json and the starter components unconditionally.
  const targetProblem = initTargetProblem(projectDir);
  if (targetProblem) {
    console.error(`\n  Error: ${targetProblem}`);
    console.error(
      name
        ? `  Choose a different name, or remove the directory first.\n`
        : `  Run ${dim("hypen init <name>")} to create a new directory, or run it in an empty one.\n`
    );
    process.exit(1);
  }

  // Render banner once per invocation so the user sees the Hypen wordmark
  // before any prompts fire.
  console.log(renderBanner(VERSION));
  console.log(`  ${boldPink("Creating Hypen project:")} ${yellow(projectName)}`);

  // Ask for language + module layout up front, *before* creating any
  // files — otherwise choosing Go/Kotlin mid-scaffold would leave a
  // half-TypeScript directory behind.
  const language: Language = await promptLanguage();
  const layout = await promptModuleLayout();

  console.log(`\n  ${dim("Language:")}      ${yellow(language)}`);
  console.log(`  ${dim("Module layout:")} ${yellow(layout)}\n`);

  // Create the project root before any generator runs.
  if (!existsSync(projectDir)) {
    mkdirSync(projectDir, { recursive: true });
    console.log(`  ${dim("Created:")} ${projectDir}`);
  }

  // Dispatch to the language-specific generator. Each generator writes
  // a complete runnable scaffold (package manifests, config, modules,
  // UI templates, README as appropriate).
  if (language === "typescript") {
    generateTypescriptProject({ projectDir, projectName, layout });
  } else if (language === "go") {
    generateGoProject({ projectDir, projectName, layout });
  } else if (language === "kotlin") {
    generateKotlinProject({ projectDir, projectName, layout });
  }

  // Offer AI agent skill installation for every language — the skill
  // describes the DSL which is language-agnostic.
  const skillChoice = await promptSkillChoice();
  if (skillChoice !== "none") {
    installSkills(projectDir, skillChoice);
  }

  // Resolve SDK dependencies using each ecosystem's installer.
  if (language === "typescript") {
    // package.json pins @hypen-space/* to "latest"; bun/npm install resolves it.
    const pm = isBun ? "bun" : "npm";
    console.log(`\n  ${dim("Installing dependencies...")}`);
    try {
      if (isBun) {
        const install = Bun.spawnSync([pm, "install"], {
          cwd: projectDir,
          stdout: "inherit",
          stderr: "inherit",
        });
        if (install.exitCode !== 0) {
          console.error(`\n  Failed to install dependencies. Run ${dim(`${pm} install`)} manually.\n`);
        }
      } else {
        execSync(`${pm} install`, { cwd: projectDir, stdio: "inherit" });
      }
    } catch {
      console.error(`\n  Failed to install dependencies. Run ${dim(`${pm} install`)} manually.\n`);
    }
  } else if (language === "go") {
    // go.mod requires github.com/hypen-lang/hypen/hypen-golang at this CLI's
    // version; `go mod tidy` fetches it and writes go.sum + indirect deps.
    console.log(`\n  ${dim("Resolving Go modules...")}`);
    try {
      execSync("go mod tidy", { cwd: projectDir, stdio: "inherit" });
    } catch {
      console.error(`\n  Failed to resolve modules. Run ${dim("go mod tidy")} manually.\n`);
    }
  }
  // Kotlin resolves space.hypen:hypen-kotlin (pinned to this CLI's version,
  // native engine bundled) from Maven Central on the first `./gradlew
  // build`/`run`. The scaffold ships no
  // wrapper jar, so generate `./gradlew` with a local Gradle when there is
  // one; otherwise the hint below says `gradle run`.
  let kotlinRun = "gradle run";
  if (language === "kotlin") {
    if (generateGradleWrapper(projectDir)) kotlinRun = "./gradlew run";
  }

  if (language === "typescript") {
    // Print the package.json scripts, not bare `hypen ...`: the docs use
    // `bunx @hypen-space/cli init` (no global install), so `hypen` is only
    // on PATH inside the project's scripts (node_modules/.bin).
    const run = isBun ? "bun run" : "npm run";
    console.log(`
  ${boldPink("Done!")} To get started:

    ${name ? `${dim("$")} cd ${/\s/.test(name) ? JSON.stringify(name) : name}\n    ` : ""}${dim("$")} ${run} dev     ${dim("# dev server + web client at http://localhost:3000")}

  ${boldYellow("Also try:")}
    ${dim("$")} ${run} studio  ${dim("# Hypen Studio IDE (starts the dev server for you)")}
    ${dim("$")} ${run} test    ${dim("# Test Mode: live web + device previews")}
`);
  } else {
    const nextCommand = language === "go" ? "go run ." : kotlinRun;
    console.log(`
  ${boldPink("Done!")} To get started:

    ${name ? `${dim("$")} cd ${/\s/.test(name) ? JSON.stringify(name) : name}\n    ` : ""}${dim("$")} ${nextCommand}
`);
  }
}

/**
 * Ensure the current directory is a Hypen project with dependencies
 * installed. Writes a `package.json` using the canonical TS shape when
 * the directory looks like a Hypen project (config file or
 * `src/components`) but `package.json` is missing — typically after a
 * teleport that only shipped source files.
 */
async function ensureProjectDeps() {
  const packageJsonPath = resolve("package.json");
  if (existsSync(packageJsonPath)) return;

  // Only scaffold if this looks like an existing Hypen project without package.json
  const hasConfig = existsSync(resolve("hypen.json"));
  const hasComponents = existsSync(resolve("src/components"));
  if (!hasConfig && !hasComponents) {
    console.error("\n  Error: Not a Hypen project (no hypen.json or src/components/ found).");
    console.error("  Run `hypen init` to create a new project, or `cd` into an existing one.\n");
    process.exit(1);
  }

  console.log("  No package.json found, creating one...");
  const projectName = basename(resolve(".")) || "hypen-app";
  writeFileSync(packageJsonPath, buildTsPackageJson(projectName));

  console.log("  Installing dependencies...");
  const pm = isBun ? "bun" : "npm";
  try {
    if (isBun) {
      const install = Bun.spawnSync([pm, "install"], {
        cwd: process.cwd(),
        stdout: "inherit",
        stderr: "inherit",
      });
      if (install.exitCode !== 0) {
        console.error("  Failed to install dependencies.");
        process.exit(1);
      }
    } else {
      execSync(`${pm} install`, { cwd: process.cwd(), stdio: "inherit" });
    }
  } catch {
    console.error("  Failed to install dependencies.");
    process.exit(1);
  }
  console.log("");
}

/**
 * Server-based projects configure `entry` as a script path (e.g.
 * `./src/app.ts`) rather than a component name — the script boots its own
 * `RemoteServer`, so there is no components directory to discover or watch.
 */
function isScriptEntry(entry: string): boolean {
  return /\.(ts|js|mjs)$/.test(entry);
}

/**
 * `hypen dev` for a server-based project: run the entry script with hot
 * reload and hand it the configured port. The script owns the server —
 * discovery, generation, and the component watcher would all crash on the
 * (intentionally absent) components directory.
 */
async function runServerEntry(config: Config, options: { port?: number }) {
  const entryPath = resolve(config.entry);
  if (!existsSync(entryPath)) {
    console.error(`\n  Entry script not found: ${config.entry}\n`);
    process.exit(1);
  }
  if (!isBun) {
    console.error(
      "\n  `hypen dev` for server-based projects requires the Bun runtime. Install from https://bun.sh\n"
    );
    process.exit(1);
  }

  const port = options.port || config.port || 3000;
  const projectDir = process.cwd();
  const hostedLib = await import("../src/hosted-manifest.js");
  const { BuildError, formatBuildError } = await import("../src/build-error.js");

  /**
   * Resolve hypen.json's hosted declarations and write the manifest the
   * script reads. `null`: hypen.json declares none.
   * @throws {BuildError}
   */
  const prepareHosted = async (wasm: unknown): Promise<{ file: string; text: string; lines: string[] } | null> => {
    const resolved = await hostedLib.resolveHostedManifest(projectDir, wasm, { log: (line) => console.log(`  ${dim("│")}${line}`) });
    if (resolved === null) return null;
    for (const line of hostedLib.formatFailedSources(resolved.failed)) console.error(`  ${yellow(line)}`);
    for (const note of resolved.notes) console.log(`  ${yellow("Note:")} ${note}`);
    const file = hostedLib.writeHostedManifest(projectDir, resolved.manifest);
    return {
      file,
      text: JSON.stringify(resolved.manifest),
      lines: hostedLib.hostedInstructions({
        entry: config.entry,
        consumes: hostedLib.entryConsumesHosted(entryPath),
        what: hostedLib.describeHosted(resolved.manifest),
        serverFeatures: await projectServerFeatureIds(projectDir),
      }),
    };
  };

  let hosted: Awaited<ReturnType<typeof prepareHosted>>;
  try {
    hosted = await prepareHosted(config.wasm);
  } catch (err) {
    if (!(err instanceof BuildError)) throw err;
    console.error(`\n${formatBuildError(err).replace("Build failed:", "Error:")}\n`);
    process.exit(1);
  }

  console.log(`\n  ${boldPink("Hypen Dev Server")} ${dim("(server-based)")}\n`);
  console.log(`  ${dim("Entry:")}  ${yellow(config.entry)}`);
  console.log(`  ${dim("Local:")}  ${yellow(`http://localhost:${port}`)}`);
  console.log(`  ${dim("Remote:")} ${yellow(`ws://localhost:${port}`)}`);
  if (hosted !== null) {
    const [first, ...rest] = hosted.lines;
    if (rest.length === 0) {
      console.log(`  ${dim(first ?? "")}`);
    } else {
      console.log(`\n  ${boldYellow("Hosted modules are not loaded yet:")} ${first}`);
      for (const line of rest) console.log(`  ${line}`);
    }
  }
  console.log("");

  const spawnEntry = () =>
    Bun.spawn({
      cmd: ["bun", "--hot", entryPath],
      env: {
        ...process.env,
        PORT: String(port),
        ...(hosted !== null ? { [hostedLib.HOSTED_MANIFEST_ENV]: hosted.file } : {}),
      },
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    });
  let proc = spawnEntry();
  let restarting = false;
  let stopped = false;

  const stop = () => {
    stopped = true;
    try { proc.kill(); } catch { /* already dead */ }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // hypen.json's hosted declarations changed (`hypen add` / `hypen remove`
  // in another terminal, or an edit): resolve them again and, only when
  // that succeeds, restart the script with the new manifest. A change that
  // does not resolve leaves the running server exactly as it was.
  const configFile = resolve("hypen.json");
  let timer: ReturnType<typeof setTimeout> | null = null;
  let applying: Promise<void> = Promise.resolve();
  const apply = async () => {
    let wasm: unknown;
    try {
      wasm = (JSON.parse(readFileSync(configFile, "utf-8")) as { wasm?: unknown } | null)?.wasm;
    } catch {
      return; // mid-write, or a syntax error the next save fixes
    }
    let next: Awaited<ReturnType<typeof prepareHosted>>;
    try {
      next = await prepareHosted(wasm);
    } catch (err) {
      console.error(`\n  ${yellow("hypen.json changed, but was not applied — the server keeps running with the previous hosted modules:")}`);
      if (err instanceof BuildError) console.error(formatBuildError(err).replace("Build failed:", "Error:"));
      else console.error(`  ${err instanceof Error ? err.message : String(err)}`);
      console.error("");
      return;
    }
    if ((next?.text ?? "") === (hosted?.text ?? "") || stopped) return;
    hosted = next;
    console.log(`  ${yellow("Restarting")} ${config.entry} ${dim("(hosted modules in hypen.json changed)")}`);
    restarting = true;
    const old = proc;
    try { old.kill(); } catch { /* already dead */ }
    await old.exited;
    if (stopped) return;
    proc = spawnEntry();
    restarting = false;
  };
  const watcher = watch(dirname(configFile), (_event, filename) => {
    if (filename !== null && String(filename) !== "hypen.json") return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      applying = applying.then(apply).catch((err) => console.error(`  ${err instanceof Error ? err.message : String(err)}`));
    }, 200);
  });
  watcher.on("error", () => {});

  for (;;) {
    const current = proc;
    const code = await current.exited;
    // A restart replaces `proc`; wait for the replacement instead of exiting.
    if (restarting || proc !== current) {
      while (restarting) await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    watcher.close();
    process.exit(code ?? 0);
  }
}

/**
 * Is a HYPEN RemoteServer (not just anything with a `/health` route —
 * that path is far too common to identify one) already listening on the
 * port? Checked via `/stats`, whose JSON shape the RemoteServer controls.
 */
async function isHypenServer(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://localhost:${port}/stats`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return false;
    const stats = await res.json();
    return typeof stats === "object" && stats !== null && "activeSessions" in stats;
  } catch {
    return false;
  }
}

/**
 * Start a server-based project's entry script in the background for
 * `hypen test` / `hypen studio`, so the user doesn't need a second terminal
 * running `hypen dev`. If a Hypen server is already listening on the port
 * (e.g. the user DID start `hypen dev` themselves), reuse it instead of
 * spawning a competing process.
 *
 * Returns the ws:// URL to connect to plus a `stop()` for the spawned child
 * (no-op when an existing server was reused), or `null` when the entry
 * couldn't be started.
 */
async function startServerEntryInBackground(
  config: Config,
  port: number
): Promise<{ wsUrl: string; stop: () => void } | null> {
  const entryPath = resolve(config.entry);
  if (!existsSync(entryPath)) {
    console.error(`  Entry script not found: ${config.entry}`);
    return null;
  }
  if (!isBun) {
    console.error(
      "  Server-based projects require the Bun runtime. Install from https://bun.sh"
    );
    return null;
  }

  // A Hypen server already running (user has `hypen dev` open elsewhere)?
  // Reuse it. Note: this can only tell "a Hypen server", not "THIS
  // project's server" — starting studio for project B while project A's
  // dev server holds the port connects to A.
  if (await isHypenServer(port)) {
    console.log(`  ${dim("Reusing running dev server on port")} ${yellow(String(port))}`);
    return { wsUrl: `ws://localhost:${port}`, stop: () => {} };
  }

  console.log(`  ${dim("Starting dev server:")} ${yellow(config.entry)} ${dim(`(port ${port})`)}`);
  const proc = Bun.spawn({
    cmd: ["bun", "--hot", entryPath],
    env: { ...process.env, PORT: String(port) },
    stdout: "inherit",
    stderr: "inherit",
  });

  const stop = () => {
    try { proc.kill(); } catch { /* already dead */ }
  };

  // Wait for OUR server with the stronger probe: if a foreign process
  // grabbed the port first, the entry script dies on EADDRINUSE and a
  // bare `/health` poll would happily report the foreign server as ours.
  const deadline = Date.now() + 15_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (await isHypenServer(port)) {
      healthy = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!healthy) {
    stop();
    console.error(
      `  Dev server did not come up on port ${port} within 15s — check the entry script for errors.`
    );
    return null;
  }
  return { wsUrl: `ws://localhost:${port}`, stop };
}

async function devServer(options: { port?: number; debug?: boolean; a11y?: boolean }) {
  await ensureProjectDeps();
  const config = await loadConfig();

  if (isScriptEntry(config.entry)) {
    await runServerEntry(config, options);
    return;
  }

  const { dev, isDevA11yEnabled } = await import("../src/dev.js");

  try {
    await dev({
      components: config.components,
      entry: config.entry,
      port: options.port || config.port || 3000,
      debug: options.debug || false,
      hot: true,
      // `--a11y` OR hypen.json `"a11y": { "dev": true }` enables findings on
      // rebuilds; default is fully silent.
      a11y: isDevA11yEnabled(options.a11y, config.a11y)
        ? { ignoreRules: config.a11y?.ignoreRules }
        : undefined,
      // Hosted (WASM) modules: `wasm.packages` and `wasm.modules.<Name>.component`.
      wasm: config.wasm,
      configFile: resolve("hypen.json"),
      root: process.cwd(),
    });
  } catch (err: any) {
    // `dev()` throws (DevServerError for expected cases) instead of
    // exiting — terminating the process is the CLI's call, not the
    // library's.
    const { BuildError, formatBuildError } = await import("../src/build-error.js");
    const { isHostedSetupError, formatHostedSetupError } = await import("../src/dev-hosted.js");
    if (err instanceof BuildError) {
      // A prebuilt module's declaration: same shape as a build failure.
      console.error(`\n${formatBuildError(err).replace("Build failed:", "Error:")}\n`);
    } else if (isHostedSetupError(err)) {
      console.error(`\n  Error: ${formatHostedSetupError(err).join("\n  ")}\n`);
    } else {
      console.error(`\n  Error: ${err?.message ?? err}\n`);
    }
    process.exit(1);
  }
}

/**
 * Build for production.
 *
 * The default target is the in-process browser SPA bundle. `--target wasm`
 * builds the *portable* target instead: one `.wasm` Component per stateful
 * module + the declarative `.hypen` UI assets + an `app.json` manifest,
 * runnable offline via `hypen-runtime --app`. Same authoring API, different
 * artifact shape — selected by the target, not a new noun (see
 * `wit/AUTHORING_MODEL.md`).
 */
async function buildProject(options: {
  target?: string;
  outDir?: string;
  minify?: boolean;
  sourcemap?: boolean;
  keepTemp?: boolean;
}) {
  const config = await loadConfig();

  const target = (options.target || "spa").toLowerCase();
  if (target === "wasm") {
    // The wasm build discovers modules from the components directory; a
    // server-based project registers them programmatically in its entry
    // script, so there is nothing for it to componentize.
    if (isScriptEntry(config.entry)) {
      console.error(
        `\n  \`hypen build --target wasm\` needs a component project ` +
          `(hypen.json "entry" naming a component); "${config.entry}" is a script entry.\n`
      );
      process.exit(1);
    }
    const { buildWasm, BuildError, formatBuildError } = await import("../src/build-wasm.js");
    try {
      await buildWasm({
        root: process.cwd(),
        components: config.components,
        entry: config.entry,
        outDir: options.outDir || config.outDir || "dist",
        keepTemp: options.keepTemp ?? false,
        wasm: config.wasm,
      });
    } catch (err) {
      // buildWasm never exits. Everything a user can fix (config, layout,
      // toolchain, a failed compile) is a BuildError, printed as message /
      // context / hint; anything else is a bug and keeps its stack trace.
      if (err instanceof BuildError) {
        console.error(`\n${formatBuildError(err)}\n`);
      } else {
        console.error(`\n  Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      }
      process.exit(1);
    }
    return;
  }
  if (target !== "spa") {
    console.error(`\n  Unknown build target: "${target}" (expected "spa" or "wasm")\n`);
    process.exit(1);
  }

  // Server-based projects: bundle the entry script (deps stay external so
  // the output runs against the project's node_modules) instead of the
  // component-discovery browser build.
  if (isScriptEntry(config.entry)) {
    if (!isBun) {
      console.error(
        "\n  `hypen build` for server-based projects requires the Bun runtime. Install from https://bun.sh\n"
      );
      process.exit(1);
    }
    const entryPath = resolve(config.entry);
    if (!existsSync(entryPath)) {
      console.error(`\n  Entry script not found: ${config.entry}\n`);
      process.exit(1);
    }
    const outDir = resolve(options.outDir || config.outDir || "dist");
    console.log(`\n  ${boldPink("Hypen Build")} ${dim("(server-based)")}\n`);
    console.log(`  ${dim("Entry:")}  ${config.entry}`);
    console.log(`  ${dim("Output:")} ${outDir}\n`);

    const result = await Bun.build({
      entrypoints: [entryPath],
      outdir: outDir,
      target: "node",
      format: "esm",
      packages: "external",
      naming: "main.[ext]",
      minify: options.minify ?? true,
      sourcemap: options.sourcemap ? "external" : "none",
    });
    if (!result.success) {
      console.error("Build failed:");
      for (const log of result.logs) console.error(log);
      process.exit(1);
    }
    console.log(`  ${pink("Build complete!")}\n`);
    for (const output of result.outputs) {
      console.log(`    ${yellow(output.path)}`);
    }
    // Prebuilt (WASM) modules declared in hypen.json travel with the
    // bundle: their files are copied under the output directory at the same
    // project-relative paths the entry script names them by.
    try {
      const { parseWasmConfig, resolveHosted, copyHostedFiles, declaredPrebuiltNames, declaredPackages, buildSourcePackage } =
        await import("../src/build-wasm.js");
      if (declaredPrebuiltNames(config.wasm).length > 0 || declaredPackages(config.wasm).length > 0) {
        const wasmConfig = parseWasmConfig(config.wasm);
        // Module projects in this repository are built as part of the app build.
        const built = new Map<string, Awaited<ReturnType<typeof buildSourcePackage>>>();
        for (const decl of wasmConfig.packages.values()) {
          if (!decl.source) continue;
          const source = await buildSourcePackage(decl, process.cwd());
          if (source.notice) console.warn(`\n  ${yellow("Notice:")} ${source.notice}`);
          built.set(decl.from, source);
        }
        const hosted = resolveHosted(wasmConfig, process.cwd(), { built });
        for (const note of hosted.notes) console.warn(`\n  ${yellow("Note:")} ${note}`);
        const { copied, outside } = copyHostedFiles(hosted, process.cwd(), outDir, resolve("hypen.lock.json"));
        for (const module of copied) {
          for (const file of module.files) console.log(`    ${yellow(file)} ${dim(`(prebuilt ${module.label})`)}`);
        }
        for (const module of outside) {
          console.warn(
            `\n  ${yellow("Warning:")} prebuilt module ${module.label} lives outside the project ` +
              `(${module.files.join(", ")}); it was not copied — ship it with the build yourself.`
          );
        }
      }
    } catch (err) {
      const { BuildError, formatBuildError } = await import("../src/build-error.js");
      if (!(err instanceof BuildError)) throw err;
      console.error(`\n${formatBuildError(err)}\n`);
      process.exit(1);
    }
    console.log();
    return;
  }

  // Component-based projects: a static site (index.html + main.js + the
  // engine WASM + a tiny SPA server.js). See src/build.ts.
  if (!isBun) {
    console.error("\n  `hypen build` requires the Bun runtime. Install from https://bun.sh\n");
    process.exit(1);
  }
  const { build, BuildError } = await import("../src/build.js");
  try {
    await build({
      components: config.components,
      entry: config.entry,
      outDir: options.outDir || config.outDir || "dist",
      minify: options.minify ?? true,
      sourcemap: options.sourcemap ?? false,
      wasm: config.wasm,
    });
  } catch (err: any) {
    if (!(err instanceof BuildError)) throw err;
    if (err.code === "BUILD_FAILED") {
      console.error(`\n  Build failed: ${err.message}\n`);
    } else {
      const { formatBuildError } = await import("../src/build-error.js");
      console.error(`\n${formatBuildError(err)}\n`);
    }
    process.exit(1);
  }
}

/** `--only A,B` → ["A", "B"]. */
function splitNames(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((n) => n.trim()).filter(Boolean);
}

/**
 * Run one of the module-package commands (`add`, `remove`, `modules`,
 * `pack`). The library throws `BuildError`; printing it and exiting is done
 * here.
 */
async function moduleCommand(run: (m: typeof import("../src/build-wasm.js")) => Promise<void>): Promise<void> {
  const m = await import("../src/build-wasm.js");
  try {
    await run(m);
  } catch (err) {
    if (err instanceof m.BuildError) {
      if (err.code === "CANCELLED") {
        console.error(`\n  ${err.message}\n`);
        process.exit(130);
      }
      console.error(`\n${m.formatBuildError(err).replace("Build failed:", "Error:")}\n`);
      process.exit(1);
    }
    console.error(`\n  Error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  }
}

/**
 * Generate component imports
 */
async function generateComponents() {
  const config = await loadConfig();
  const componentsDir = resolve(config.components);
  if (!existsSync(componentsDir)) {
    console.error(`\n  Error: components directory not found: ${config.components}`);
    console.error(`  Set ${dim('"components"')} in hypen.json to the folder that holds your components.\n`);
    process.exit(1);
  }
  const { generateComponentsCode } = await importFromProject(
    "@hypen-space/server",
    () => import("@hypen-space/server")
  );

  const outputDir = resolve(".hypen");
  const outputPath = join(outputDir, "components.generated.ts");
  // Imports are written relative to the generated file, so it resolves
  // from .hypen/ (e.g. "../src/components/Home/component.js").
  const code = await generateComponentsCode(componentsDir, { outputDir });

  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }

  writeFileSync(outputPath, code);
  console.log(`\n  ${pink("Generated:")} ${outputPath}\n`);
}

/**
 * Run `hypen check [path...]` (accessibility conformance + template checks,
 * see `src/check-template.ts`) or `hypen a11y [path...]` (accessibility
 * only).
 *
 * With positional paths, checks exactly those targets (a file is checked
 * as-is, a directory is scanned for `.hypen` sources), resolved against the
 * CWD. With no paths, globs `.hypen` sources under the configured components
 * directory. Findings print per-file; the exit code distinguishes clean (0),
 * found issues (1), and couldn't-check (2 — missing binding, unparseable
 * file, or a named path that doesn't exist).
 *
 * Suppression: an inline `// hypen-a11y-ignore [rule-id, …]` comment
 * (trailing on the flagged line, or alone on the line above) silences
 * matching findings, and hypen.json's `"a11y": { "ignoreRules": [...] }`
 * silences rules project-wide. Suppressed findings are reported as a count,
 * never counted toward the exit code.
 */
async function checkAccessibility(paths: string[], options: { templates: boolean }) {
  const { runCheck, resolveCheckTargets, COULD_NOT_CHECK } = await import(
    "../src/check.js"
  );
  const { runTemplateCheck, combineOutcomes } = await import("../src/check-template.js");

  const projectRoot = resolve(".");
  const config = await loadConfig();
  const ignoreRules = config.a11y?.ignoreRules;
  const componentsDir = resolve(config.components || "./src/components");
  // A script entry (`./src/app.ts`) names no component.
  const entry = config.entry && !/[./\\]/.test(config.entry) ? config.entry : undefined;
  let files: string[] | undefined;
  let missingPaths: string[] = [];
  if (paths.length > 0) {
    const resolved = resolveCheckTargets(paths, projectRoot);
    files = resolved.files;
    missingPaths = resolved.missing;
    for (const path of missingPaths) {
      console.error(`  ${path}: no such file or directory`);
    }
  }
  let count = files
    ? await runCheck({ files, projectRoot, ignoreRules })
    : await runCheck({ componentsDir, projectRoot, ignoreRules });
  if (options.templates) {
    const templateCount = await runTemplateCheck({
      projectRoot,
      componentsDir,
      files,
      entry,
      ignoreRules: config.check?.ignoreRules,
      theme: config.theme,
    });
    count = combineOutcomes(count, templateCount);
  }

  // Exit codes: 0 = ran & clean, 1 = ran & found issues, 2 = could not
  // check everything asked for (engine binding missing, file failed to
  // read/parse, or a named path doesn't exist) — distinct so CI doesn't
  // read "couldn't check" as a clean pass. Findings win over exit 2.
  if (count > 0) process.exit(1);
  if (count === COULD_NOT_CHECK || missingPaths.length > 0) process.exit(2);
  process.exit(0);
}

/**
 * `hypen theme export` — write the theme file's tokens in each platform's
 * native form (see `src/theme.ts`).
 */
async function themeCommand(args: string[], options: { format?: string; outDir?: string }) {
  const { loadThemeFile, exportTheme, resolveAllSchemes, EXPORT_FORMATS } = await import(
    "../src/theme.js"
  );
  if (args[0] !== "export") {
    console.error(`\n  Error: unknown theme command${args[0] ? ` "${args[0]}"` : ""}.`);
    console.error(`  Run ${dim("hypen theme --help")} for usage.\n`);
    process.exit(1);
  }
  const requested = options.format ?? "all";
  const formats = requested === "all" ? [...EXPORT_FORMATS] : EXPORT_FORMATS.filter((f) => f === requested);
  if (formats.length === 0) {
    console.error(`\n  Error: unknown format "${requested}" (expected css, android, ios or all).\n`);
    process.exit(1);
  }
  const projectRoot = resolve(".");
  const config = await loadConfig();
  const status = loadThemeFile(projectRoot, config.theme);
  if (status.kind === "none") {
    console.error(`\n  Error: no theme file found (theme.json, or hypen.json "theme").\n`);
    process.exit(1);
  }
  if (status.kind === "failed") {
    console.error(`\n  Error: ${status.file}: ${status.reason}\n`);
    process.exit(1);
  }
  // Unresolved aliases would be exported as literal "{path}" strings.
  const problems = new Set(resolveAllSchemes(status.theme).flatMap((s) => s.problems));
  if (problems.size > 0) {
    console.error(`\n  Error: ${status.file} has unresolved aliases:`);
    for (const problem of problems) console.error(`    ${problem}`);
    console.error("");
    process.exit(1);
  }
  const outDir = resolve(options.outDir || "theme-export");
  const notes = new Set<string>();
  console.log("");
  for (const format of formats) {
    const result = exportTheme(status.theme, format);
    for (const [path, contents] of Object.entries(result.files)) {
      const target = join(outDir, format, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    for (const note of result.notes) notes.add(note);
    const count = Object.keys(result.files).length;
    console.log(`  ${pink(format.padEnd(8))} ${count} file${count === 1 ? "" : "s"} → ${dim(join(outDir, format))}`);
  }
  for (const note of notes) console.log(`  ${dim(`Note: ${note}`)}`);
  console.log("");
}

/**
 * Fetch session data from API
 */
async function fetchSession(sessionId: string): Promise<any | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(`https://hypen.space/api/sessions?id=${sessionId}`, {
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = await res.json();
    if (data.success && data.data) {
      return data.data;
    }
    console.error(`  Session not found or expired: ${sessionId}`);
    return null;
  } catch (e: any) {
    if (e.name === "AbortError") {
      console.error(`  Session fetch timed out after 15s — is the API reachable?`);
    } else {
      console.error(`  Failed to fetch session: ${e.message}`);
    }
    return null;
  }
}

/**
 * Start Hypen Studio
 */
async function startStudio(options: { port?: number; open?: boolean; session?: string }) {
  const { studio } = await import("../src/studio/server.js");

  // Fetch session data and scaffold project if provided
  let sessionData = null;
  if (options.session) {
    console.log(`\n  ${dim("Fetching session:")} ${options.session}...`);
    sessionData = await fetchSession(options.session);
    if (!sessionData) {
      // Opening Studio on the current directory instead would look like the
      // session loaded (and the exit message would point at a project that
      // was never created).
      console.error(`  Could not load session ${options.session}; nothing was created.\n`);
      process.exit(1);
    }
    if (sessionData) {
      console.log(`  ${pink("Session loaded:")} ${sessionData.example} example`);

      // Scaffold a fresh file-based TypeScript project at hypen-<sessionId>.
      // Teleported sessions always start from the canonical TypeScript
      // template — no language prompt, no layout prompt.
      const projectDir = resolve(`hypen-${options.session}`);
      if (!existsSync(projectDir)) {
        mkdirSync(projectDir, { recursive: true });
        console.log(`  ${dim("Created project:")} ${projectDir}`);

        generateTypescriptProject({
          projectDir,
          projectName: `hypen-${options.session}`,
          layout: "file-based",
        });

        // Install dependencies (mirrors `hypen init`, but unconditional
        // because teleport is always interactive-enough to wait).
        console.log("  Installing dependencies...");
        const pm = isBun ? "bun" : "npm";
        try {
          if (isBun) {
            const install = Bun.spawnSync([pm, "install"], {
              cwd: projectDir,
              stdout: "inherit",
              stderr: "inherit",
            });
            if (install.exitCode !== 0) {
              console.error("  Failed to install dependencies.");
              process.exit(1);
            }
          } else {
            execSync(`${pm} install`, { cwd: projectDir, stdio: "inherit" });
          }
        } catch {
          console.error("  Failed to install dependencies.");
          process.exit(1);
        }

        // Auto-install AI agent skills for teleported projects.
        installSkills(projectDir, "agents");
        ensureGitignoreSkillEntries(projectDir);
      }

      process.chdir(projectDir);
    }
  }

  const config = await loadConfig();
  const projectDirName = options.session ? `hypen-${options.session}` : null;
  if (!options.session && !existsSync(resolve("hypen.json")) && !existsSync(resolve(config.components))) {
    console.log(
      `  ${yellow("Not inside a Hypen project")} ${dim("(no hypen.json or " + config.components + ").")} ` +
        `${dim("Run")} hypen init <name> ${dim("to create one; Studio opens with an empty preview.")}`
    );
  }

  // Server-based projects: start (or reuse) the entry script so Studio's
  // preview can connect immediately — no second terminal with `hypen dev`.
  let remoteUrl: string | undefined;
  let stopServerEntry: (() => void) | null = null;
  if (!options.session && isScriptEntry(config.entry) && existsSync(resolve(config.entry))) {
    const started = await startServerEntryInBackground(config, config.port || 3000);
    if (started) {
      remoteUrl = started.wsUrl;
      stopServerEntry = started.stop;
    }
  }
  if (stopServerEntry) {
    // 'exit' alone misses default-handled signals (`kill <pid>` would
    // orphan the spawned dev server); the studio's own SIGINT/SIGTERM
    // handlers call process.exit, which then fires 'exit' — so hooking
    // all three keeps the child reaped on every shutdown path.
    process.on("exit", stopServerEntry);
    process.on("SIGINT", stopServerEntry);
    process.on("SIGTERM", stopServerEntry);
  }

  await studio({
    components: config.components,
    entry: config.entry,
    port: options.port || 5173,
    open: options.open ?? true,
    session: sessionData,
    remoteUrl,
  });

  stopServerEntry?.();

  if (projectDirName) {
    console.log(`\n  ${pink("Your project is at:")} ${projectDirName}/`);
    console.log(`\n  To continue working:\n    ${dim("$")} cd ${projectDirName}\n    ${dim("$")} hypen dev\n`);
  }
}

/** Parse-checks the project's .hypen sources (see src/dev-diagnostics.ts). */
function projectSourceValidator(componentsDir: string) {
  return createHypenSourceValidator({
    componentsDir,
    loadServer: () => importFromProject("@hypen-space/server", () => import("@hypen-space/server")),
  });
}

/**
 * Print template parse errors, if any. Returns true when there were some,
 * in which case the caller skips the reload so connected clients keep the
 * last good version instead of reconnecting into a blank page.
 */
async function reportTemplateErrors(validate: () => Promise<string[]>): Promise<boolean> {
  const problems = await validate();
  if (problems.length === 0) return false;
  console.error(`\n  ${yellow("Not reloaded:")} fix the error below; connected previews keep the last good version.`);
  for (const line of problems) console.error(`  ${line}`);
  console.error("");
  return true;
}

function reportReloadFailure(e: unknown) {
  const [first, ...rest] = formatReloadError(e);
  console.error(`  Hot reload failed: ${first}`);
  for (const line of rest) console.error(`  ${line}`);
}

/**
 * Handle test command: hypen test
 *
 * Opens Studio directly into Test Mode (the multi-surface preview window).
 * If the current directory is a Hypen project, a RemoteServer is started for
 * the project's entry module and its `ws://` URL is wired through to the
 * Connect input so the previews come up populated. Otherwise Studio opens in
 * connect-only mode — the user can type any `ws://hypen-dev-url` and connect.
 */
async function testMode(options: { port?: number; open?: boolean; studioPort?: number }) {
  const { studio } = await import("../src/studio/server.js");

  const hasConfig = existsSync(resolve("hypen.json"));
  const hasComponents = existsSync(resolve("src/components"));
  const isProject = hasConfig || hasComponents;

  let remoteWsUrl = "";
  let stopRemoteServer: (() => void) | null = null;
  let stopWatcher: (() => void) | null = null;
  let components = "./src/components";
  let entry = "App";

  if (isProject) {
    const config = await loadConfig();
    components = config.components;
    entry = config.entry;
    const requestedPort = options.port || config.port || 3000;

    // Server-based projects manage their own RemoteServer inside the entry
    // script — detected by a file-extension entry. Start (or reuse) that
    // script ourselves so Test Mode comes up connected without the user
    // running `hypen dev` in a second terminal.
    const isServerBased = isScriptEntry(config.entry);
    if (isServerBased) {
      const started = await startServerEntryInBackground(config, requestedPort);
      if (started) {
        remoteWsUrl = started.wsUrl;
        stopRemoteServer = started.stop;
        console.log(`  ${dim("Server:")}     ${yellow(remoteWsUrl)}`);
      } else {
        console.log(
          `  ${dim("Could not start the dev server — Studio will open in connect-only mode.")}`
        );
      }
    } else {
    try {
      const { RemoteServer } = await importFromProject(
        "@hypen-space/server/remote",
        () => import("@hypen-space/server/remote")
      );
      const { discoverComponents, loadDiscoveredComponents, watchComponents } =
        await importFromProject("@hypen-space/server", () => import("@hypen-space/server"));
      const { configureLogger } = await importFromProject(
        "@hypen-space/core",
        () => import("@hypen-space/core")
      );

      const componentsDir = resolve(config.components || "./src/components");
      const discovered = await discoverComponents(componentsDir);
      const loaded = await loadDiscoveredComponents(discovered);
      const entryComponent = loaded.get(entry);

      if (!entryComponent?.module) {
        console.log(
          `  ${dim("No usable entry module")} ${dim("(\"" + entry + "\" missing or has no module) —")} ${dim("Studio will open in connect-only mode.")}`
        );
      } else {
        // Suppress framework logs while we boot the server — keeps the
        // banner clean even when the engine is chatty on startup.
        configureLogger({ level: "error" });

        const remoteServer = new RemoteServer()
          .module(entry, entryComponent.module)
          .source(componentsDir)
          .syncActions();
        // Test Mode's state editor / time travel write module state
        // (`updateState`, refused by default). A local dev tool: the
        // developer is the client.
        allowDevClientStateUpdates(remoteServer);

        let actualPort = requestedPort;
        const maxRetries = 10;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          try {
            await remoteServer.listen(actualPort);
            break;
          } catch (err: any) {
            if (err?.code === "EADDRINUSE" && attempt < maxRetries) {
              actualPort = requestedPort + attempt + 1;
              continue;
            }
            throw err;
          }
        }
        remoteWsUrl = `ws://localhost:${actualPort}`;
        console.log(`  ${dim("Module:")}     ${entry}`);
        console.log(`  ${dim("Server:")}     ${yellow(remoteWsUrl)}`);
        stopRemoteServer = () => remoteServer.stop();

        // Mirror `hypen dev`: watch the components dir and hot-reload
        // every connected preview (web cells + native runners) when a
        // `.hypen` or sibling module file changes.
        const validateSources = projectSourceValidator(componentsDir);
        let isInitialScan = true;
        const watcher = watchComponents(componentsDir, {
          onChange: async () => {
            if (isInitialScan) {
              isInitialScan = false;
              return;
            }
            if (await reportTemplateErrors(validateSources)) return;
            try {
              await remoteServer.reload();
            } catch (e: any) {
              reportReloadFailure(e);
            }
          },
        });
        stopWatcher = () => watcher.stop();

        configureLogger({ level: process.env.DEBUG ? "info" : "warn" });
      }
    } catch (err: any) {
      console.warn(
        `  ${dim("Could not start preview server:")} ${err?.message ?? err}`
      );
      console.log(`  ${dim("Studio will open in connect-only mode.")}`);
    }
    }
  } else {
    console.log(
      `  ${dim("Not inside a Hypen project — opening Studio in connect-only mode.")}`
    );
    console.log(
      `  ${dim("Tip: type a")} ${yellow("ws://...")} ${dim("URL into the Connect input to attach to a remote dev server.")}`
    );
  }

  const cleanup = () => {
    if (stopWatcher) {
      try { stopWatcher(); } catch { /* already stopped */ }
      stopWatcher = null;
    }
    if (stopRemoteServer) {
      try { stopRemoteServer(); } catch { /* already stopped */ }
      stopRemoteServer = null;
    }
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("exit", cleanup);

  await studio({
    components,
    entry,
    port: options.studioPort ?? 5173,
    open: options.open ?? true,
    remoteUrl: remoteWsUrl || undefined,
    testMode: true,
  });

  cleanup();
}

/**
 * `hypen run wasm`: run the `--target wasm` build (built first when it is
 * missing or older than its sources; `--app` names one directly) with the
 * native hypen-runtime, resolved and fetched by src/runtime.ts. The runtime
 * serves the app on 127.0.0.1:<port> in the foreground.
 */
async function runWasmApp(options: {
  port?: number;
  url?: string;
  clean?: boolean;
  runner?: string;
  app?: string;
  dataDir?: string;
  cacheDir?: string;
  outDir?: string;
  build?: boolean;
}) {
  const runtime = await import("../src/runtime.js");
  const { tildify } = await import("../src/run.js");
  console.log(`\n  ${boldPink("Hypen Run")} ${dim("-")} ${yellow("WASM")} ${dim("(hypen-runtime)")}\n`);
  if (options.url) {
    console.error(`  Error: --url does not apply to ${dim("hypen run wasm")}: hypen-runtime is the server.\n`);
    process.exit(1);
  }
  if (options.clean && runtime.cleanRuntimeCache()) {
    console.log(`  ${dim("Removed the cached hypen-runtime downloads.")}`);
  }

  let app: string;
  let port = options.port;
  if (options.app) {
    app = resolve(options.app);
    if (!existsSync(app)) {
      console.error(`  Error: --app ${options.app}: no such file.\n`);
      process.exit(1);
    }
  } else {
    const config = await loadConfig();
    port ??= config.port;
    if (isScriptEntry(config.entry)) {
      console.error(
        `  Error: \`hypen run wasm\` needs a component project (hypen.json "entry" naming a component); ` +
          `"${config.entry}" is a script entry. Pass --app <app.json> to run a built app.\n`
      );
      process.exit(1);
    }
    const outDir = options.outDir || config.outDir || "dist";
    app = resolve(outDir, "wasm", "app.json");
    if (options.build === false) {
      if (!existsSync(app)) {
        console.error(
          `  Error: --no-build, but there is no ${relative(process.cwd(), app)} yet. Drop --no-build to build it.\n`
        );
        process.exit(1);
      }
    } else {
      // Everything a wasm build reads; the output and tool directories are
      // skipped so a build never makes itself stale.
      const sources = [
        "hypen.json", "hypen.lock.json", "package.json", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum",
        config.components, "src",
      ].map((p) => resolve(p));
      const skip = new Set(["node_modules", ".git", "target", ".hypen", basename(resolve(outDir))]);
      if (runtime.wasmBuildIsStale(app, sources, skip)) {
        console.log(
          `  ${dim(existsSync(app) ? "Sources changed since the last build; rebuilding" : "No wasm build yet; building")} ${dim("(hypen build --target wasm)")}`
        );
        await buildProject({ target: "wasm", outDir });
      } else {
        console.log(`  ${dim("Up to date:")} ${relative(process.cwd(), app)}`);
      }
    }
  }

  let resolved: { binary: string; source: string };
  let cacheDir: string;
  try {
    resolved = await runtime.resolveRuntime({ runner: options.runner }, runtime.defaultRuntimeDeps(VERSION));
    cacheDir = options.cacheDir
      ? resolve(options.cacheDir)
      : runtime.ensurePrivateDir(runtime.RUNTIME_COMPILE_CACHE);
  } catch (err) {
    if (err instanceof runtime.RuntimeSetupError) {
      console.error(`\n${runtime.formatRuntimeSetupError(err)}\n`);
      process.exit(1);
    }
    throw err;
  }
  const sourceLabel: Record<string, string> = {
    flag: "--runner",
    env: `$${runtime.RUNTIME_BIN_ENV}`,
    path: "on PATH",
    cache: "cached",
    download: "downloaded, SHA-256 verified",
  };
  const actualPort = port || 3000;
  console.log(`  ${pink("Runtime:")}  ${tildify(resolved.binary)} ${dim(`(${sourceLabel[resolved.source]})`)}`);
  console.log(`  ${pink("App:")}      ${relative(process.cwd(), app) || app}`);
  console.log(`  ${pink("Open:")}     ${yellow(`http://127.0.0.1:${actualPort}/`)} ${dim("(Ctrl+C to stop)")}\n`);
  const code = await runtime.execRuntime(
    resolved.binary,
    runtime.runtimeArgs({
      app,
      port: actualPort,
      dataDir: options.dataDir ? resolve(options.dataDir) : undefined,
      cacheDir,
    })
  );
  process.exit(code);
}

/**
 * Handle run command: hypen run android|ios|desktop (wasm: runWasmApp)
 *
 * Starts the dev server, installs/launches the runner app on the device,
 * and keeps the server running until the user presses Ctrl+C.
 */
async function handleRun(
  platform: string | undefined,
  options: {
    port?: number;
    url?: string;
    studio?: boolean;
    studioPort?: number;
    clean?: boolean;
    device?: string;
    runner?: string;
    app?: string;
    dataDir?: string;
    cacheDir?: string;
    outDir?: string;
    build?: boolean;
  }
) {
  if (platform === "wasm") {
    await runWasmApp(options);
    return;
  }
  const runOpts = { device: options.device, runner: options.runner };
  const { runAndroid, runIOS, runDesktop, cleanRunners, RUN_HELP } = await import("../src/run.js");
  const config = await loadConfig();
  const port = options.port || config.port || 3000;

  if (!platform || (platform !== "android" && platform !== "ios" && platform !== "desktop")) {
    if (platform) {
      console.error(`\n  Unknown platform: ${platform}\n`);
    }
    console.log(RUN_HELP);
    process.exit(platform ? 1 : 0);
  }

  // Clean cached runners if --clean flag is set
  if (options.clean) {
    cleanRunners(platform as "android" | "ios" | "desktop");
  }

  // --url mode: skip built-in server, just install and launch the runner
  // pointing at an existing server
  if (options.url) {
    const platformLabel =
      platform === "android" ? "Android" : platform === "ios" ? "iOS" : "Desktop";
    console.log(`\n  ${boldPink("Hypen Run")} ${dim("-")} ${yellow(platformLabel)}\n`);
    console.log(`  ${dim("Connecting to:")} ${yellow(options.url)}\n`);

    switch (platform) {
      case "android":
        await runAndroid(port, options.url, runOpts);
        break;
      case "ios":
        await runIOS(port, options.url, runOpts);
        break;
      case "desktop":
        await runDesktop(port, options.url, runOpts);
        break;
    }

    // Keep process alive to allow reconnection
    console.log(`  ${pink("Runner launched.")} ${dim("Press Ctrl+C to stop.")}\n`);
    process.on("SIGINT", () => process.exit(0));
    process.on("SIGTERM", () => process.exit(0));
    return;
  }

  // Ensure package.json exists (e.g., after teleport creates only component files)
  await ensureProjectDeps();

  // Use RemoteServer (WebSocket) for native clients instead of HTTP dev server
  // Project-local packages first: see src/dev-resolve.ts.
  const { RemoteServer } = await importFromProject(
    "@hypen-space/server/remote",
    () => import("@hypen-space/server/remote")
  );
  const { discoverComponents, loadDiscoveredComponents, watchComponents } =
    await importFromProject("@hypen-space/server", () => import("@hypen-space/server"));

  const componentsDir = resolve(config.components || "./src/components");
  const entryName = config.entry || "App";

  // Discover and load components
  const discovered = await discoverComponents(componentsDir);
  const loaded = await loadDiscoveredComponents(discovered);

  const entry = loaded.get(entryName);
  if (!entry) {
    console.error(`\n  Entry component "${entryName}" not found in ${componentsDir}\n`);
    console.error(`  Available components: ${Array.from(loaded.keys()).join(", ") || "(none)"}`);
    process.exit(1);
  }

  if (!entry.module) {
    console.error(`\n  Entry component "${entryName}" has no module definition.`);
    console.error(`  Ensure ${entryName}.ts has a default export using app.defineState(...).build()\n`);
    process.exit(1);
  }

  console.log(`  ${dim("Module:")}     ${entryName} (${entry.module.name || "anonymous"})`);
  const templatePreview = (entry.template ?? "").replace(/\s+/g, " ").trim();
  console.log(
    `  ${dim("Template:")}   ${templatePreview ? (templatePreview.length > 60 ? templatePreview.slice(0, 60) + "..." : templatePreview) : "(empty)"}`
  );

  // Suppress framework logs during runner setup so device picker is visible
  const { configureLogger } = await importFromProject(
    "@hypen-space/core",
    () => import("@hypen-space/core")
  );
  configureLogger({ level: "error" });

  // Start the WebSocket server (quietly)
  const remoteServer = new RemoteServer()
    .module(entryName, entry.module)
    .source(componentsDir)
    .onConnection((client) => {
      console.log(`  ${pink("Device connected:")} ${client.id}`);
    })
    .onDisconnection((client) => {
      console.log(`  ${dim("Device disconnected:")} ${client.id}`);
    });

  // Sync actions across all clients when running with Studio, and let
  // Studio's state editor / time travel write module state (`updateState`,
  // refused by default): a local dev runner, the developer is the client.
  if (options.studio) {
    remoteServer.syncActions();
    allowDevClientStateUpdates(remoteServer);
  }

  let actualPort = port;
  const maxRetries = 10;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await remoteServer.listen(actualPort);
      break;
    } catch (err: any) {
      if (err?.code === "EADDRINUSE" && attempt < maxRetries) {
        actualPort = port + attempt + 1;
        console.log(`  ${dim(`Port ${actualPort - 1} in use, trying ${actualPort}...`)}`);
        continue;
      }
      throw err;
    }
  }
  console.log(`  ${dim("Server:")}     ws://0.0.0.0:${actualPort}`);

  // Install and launch the runner app (before Studio, so interactive
  // prompts and download output are visible without interleaving)
  switch (platform) {
    case "android":
      console.log(`\n  ${boldPink("Hypen Run")} ${dim("-")} ${yellow("Android")}\n`);
      await runAndroid(actualPort, undefined, runOpts);
      break;

    case "ios":
      console.log(`\n  ${boldPink("Hypen Run")} ${dim("-")} ${yellow("iOS")}\n`);
      await runIOS(actualPort, undefined, runOpts);
      break;

    case "desktop":
      console.log(`\n  ${boldPink("Hypen Run")} ${dim("-")} ${yellow("Desktop")}\n`);
      await runDesktop(actualPort, undefined, runOpts);
      break;
  }

  // Restore normal log level now that runner setup is done
  configureLogger({ level: process.env.DEBUG ? "info" : "warn" });

  // Start Studio alongside if --studio flag is set
  if (options.studio) {
    const studioPort = options.studioPort ?? 5173;
    const remoteWsUrl = `ws://localhost:${actualPort}`;
    console.log(`  ${pink("Starting Studio...")} ${dim(`(connected to ${remoteWsUrl})`)}`);

    // Fire-and-forget: studio runs in parallel
    const { studio: startStudioServer } = await import("../src/studio/server.js");
    startStudioServer({
      components: config.components,
      entry: config.entry,
      port: studioPort,
      open: true,
      remoteUrl: remoteWsUrl,
    }).catch((e: any) => {
      console.error(`  Studio error: ${e.message}`);
    });
  }

  // Watch for file changes and hot-reload all connected clients
  const validateSources = projectSourceValidator(componentsDir);
  let isInitialScan = true;
  const watcher = watchComponents(componentsDir, {
    onChange: async () => {
      // Skip the initial scan — components are already loaded
      if (isInitialScan) {
        isInitialScan = false;
        return;
      }
      if (await reportTemplateErrors(validateSources)) return;
      console.log(`  ${yellow("File changed")} — reloading clients...`);
      try {
        await remoteServer.reload();
        console.log(`  ${pink("Hot reload complete")} (${remoteServer.getClientCount()} client(s))`);
      } catch (e: any) {
        reportReloadFailure(e);
      }
    },
  });

  // Clean up on exit
  const cleanup = () => {
    console.log("\n  Stopping server...");
    watcher.stop();
    remoteServer.stop();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  console.log(`  ${pink("Server running.")} ${dim("Press Ctrl+C to stop.")}\n`);
}

// Hand off to the project's own CLI. A globally installed `hypen` resolves
// @hypen-space/* from its global install, while the project's component.ts
// files import the project's copies — two `app` registries, so nested
// modules lose their action handlers ("invalid scoped UI action") and
// Studio's preview can't resolve primitives. When the project depends on
// @hypen-space/cli (every `hypen init` scaffold does), re-run the command
// with that CLI so everything shares the project's packages.
//
// Skipped for `init` (no project yet), help/version output, when running
// this CLI from a source checkout (bin/hypen.ts — contributors run it
// against example projects on purpose), and with HYPEN_NO_LOCAL_CLI=1.
// HYPEN_CLI_REEXEC guards against loops.
await maybeDelegateToLocalCli();

async function maybeDelegateToLocalCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv.find((a) => !a.startsWith("-"));
  if (!command || command === "init") return;
  if (argv.some((a) => a === "-h" || a === "--help" || a === "-v" || a === "--version")) return;
  if (process.env.HYPEN_CLI_REEXEC || process.env.HYPEN_NO_LOCAL_CLI === "1") return;
  const selfFile = fileURLToPath(import.meta.url);
  if (selfFile.endsWith(".ts")) return;

  const selfRoot = findPackageRoot(dirname(selfFile), "@hypen-space/cli");
  const local = findLocalCli(process.cwd(), selfRoot);
  if (!local) return;

  console.error(
    dim(`  Using project-local @hypen-space/cli${local.version ? ` v${local.version}` : ""} (${local.root})`)
  );
  // Older local CLIs reject `--no-open`; every version honors the
  // HYPEN_NO_OPEN env var, so pass the intent that way.
  const env: Record<string, string | undefined> = { ...process.env, HYPEN_CLI_REEXEC: "1" };
  const forwarded = argv.filter((a) => {
    if (a !== "--no-open") return true;
    env.HYPEN_NO_OPEN = "1";
    return false;
  });
  const { spawn } = await import("child_process");
  const child = spawn(process.execPath, [local.bin, ...forwarded], { stdio: "inherit", env });
  // The child owns shutdown: forward signals instead of dying first and
  // orphaning it (Ctrl+C reaches both via the process group anyway).
  const forward = (signal: NodeJS.Signals) => () => {
    try { child.kill(signal); } catch { /* already gone */ }
  };
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  process.on("SIGHUP", forward("SIGHUP"));
  const code: number = await new Promise((done) => {
    // A child killed by a signal (Ctrl+C) exits like a shell reports it:
    // 128 + the signal number (130 for SIGINT), not a generic failure.
    child.on("exit", (exitCode, signal) =>
      done(exitCode ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 0))
    );
    child.on("error", (err) => {
      console.error(`  Failed to start the project-local CLI: ${err.message}`);
      done(1);
    });
  });
  process.exit(code);
}

// Parse command line arguments. `--no-<flag>` negations are peeled off
// first: util.parseArgs only understands them on newer runtimes.
const NEGATABLE = ["open", "minify", "build"] as const;
const negated = new Set<string>();
const rawArgs = process.argv.slice(2).filter((arg) => {
  const m = /^--no-(.+)$/.exec(arg);
  if (m && (NEGATABLE as readonly string[]).includes(m[1]!)) {
    negated.add(m[1]!);
    return false;
  }
  return true;
});

let parsed;
try {
  parsed = parseArgs({
    args: rawArgs,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      port: { type: "string", short: "p" },
      debug: { type: "boolean", short: "d" },
      outDir: { type: "string", short: "o" },
      minify: { type: "boolean", short: "m" },
      sourcemap: { type: "boolean", short: "s" },
      open: { type: "boolean" },
      session: { type: "string" },
      url: { type: "string" },
      studio: { type: "boolean" },
      clean: { type: "boolean" },
      device: { type: "string" },
      runner: { type: "string" },
      app: { type: "string" },
      "data-dir": { type: "string" },
      "cache-dir": { type: "string" },
      a11y: { type: "boolean" },
      "studio-port": { type: "string" },
      format: { type: "string" },
      target: { type: "string", short: "t" },
      "keep-temp": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      grant: { type: "string", multiple: true },
      deny: { type: "string", multiple: true },
      only: { type: "string" },
      as: { type: "string", multiple: true },
      map: { type: "string", multiple: true },
      name: { type: "string" },
      uninstall: { type: "boolean" },
    },
    allowPositionals: true,
  });
} catch (err: any) {
  // Unknown/malformed flags: say which, point at the command's help.
  const cmd = rawArgs.find((a) => !a.startsWith("-"));
  // Node's message continues with advice about `--` positionals, which is
  // noise for a typo'd flag.
  const message = String(err?.message ?? err).replace(/\. To specify a positional argument.*$/s, "");
  console.error(`\n  Error: ${message}`);
  console.error(`  Run ${dim(`hypen ${cmd ? cmd + " " : ""}--help`)} for the available options.\n`);
  process.exit(1);
}
const { values, positionals } = parsed;
for (const flag of negated) (values as Record<string, unknown>)[flag] = false;

// `DEBUG=hypen:*` (or `hypen`, `hypen:dev`, `*`) turns on --debug.
if (!values.debug && isHypenDebugEnv(process.env.DEBUG)) {
  values.debug = true;
}

// Handle global flags. `hypen <command> --help` prints that command's help.
if (values.help) {
  const cmd = positionals[0] === "list" ? "modules" : positionals[0];
  if (cmd === "run") {
    const { RUN_HELP } = await import("../src/run.js");
    console.log(RUN_HELP);
  } else {
    console.log((cmd && COMMAND_HELP[cmd]) || HELP);
  }
  process.exit(0);
}

if (values.version) {
  console.log(`${pink("hypen")} ${dim(`v${VERSION}`)}`);
  process.exit(0);
}

// Validate ports if provided (strictly: `3000abc` is an error, not 3000).
for (const flag of ["port", "studio-port"] as const) {
  const raw = values[flag];
  if (raw === undefined) continue;
  const parsedPort = parsePortArg(raw);
  if ("error" in parsedPort) {
    console.error(`\n  Error: --${flag}: ${parsedPort.error}\n`);
    process.exit(1);
  }
}
const portValue = values.port ? parsePortArg(values.port) : null;
const cliPort = portValue && "port" in portValue ? portValue.port : undefined;
const studioPortValue = values["studio-port"] ? parsePortArg(values["studio-port"]) : null;
const cliStudioPort =
  studioPortValue && "port" in studioPortValue ? studioPortValue.port : undefined;

// Execute command
const command = positionals[0];

// Go/Kotlin projects run on their own SDK. Without this, dev/studio/test
// would "repair" them with a package.json + npm install and serve their
// templates without their modules.
const TS_ONLY_COMMANDS = new Set(["dev", "build", "generate", "studio", "test", "run", "add", "remove", "modules"]);
// `build --target wasm` is the exception: it compiles Go (and Rust) modules
// itself and never writes a package.json into the project.
// So is `run wasm`, which runs that build.
const isWasmBuild =
  (command === "build" && values.target?.toLowerCase() === "wasm") ||
  (command === "run" && positionals[1] === "wasm");
if (
  command &&
  TS_ONLY_COMMANDS.has(command) &&
  !(command === "run" && values.url) &&
  !isWasmBuild
) {
  const kind = nonTsProjectKind(process.cwd());
  if (kind) {
    const lang = kind === "go" ? "Go" : "Kotlin";
    console.error(
      `\n  Error: this is a ${lang} Hypen project; \`hypen ${command}\` works with TypeScript projects.`
    );
    console.error(`  Run it with ${yellow(nonTsRunHint(kind, process.cwd()))} (see README.md).`);
    if (command === "test" || command === "studio") {
      console.error(
        `  To preview it in Test Mode, start the server, then run ${dim("hypen test")} outside the project and connect to ${dim("ws://localhost:<port>")}.`
      );
    }
    console.error("");
    process.exit(1);
  }
}

// First run on this machine? Walk new users through a short tour before
// handing off to the command. No-ops for non-interactive runs and after
// the first time (see src/onboarding.ts).
await maybeRunOnboarding(VERSION);

switch (command) {
  case "init":
    await initProject(positionals[1]);
    break;

  case "dev":
    await devServer({
      port: cliPort,
      debug: values.debug,
      a11y: values.a11y,
    });
    break;

  case "build":
    await buildProject({
      target: values.target,
      outDir: values.outDir,
      minify: values.minify,
      sourcemap: values.sourcemap,
      keepTemp: values["keep-temp"],
    });
    break;

  case "generate":
    await generateComponents();
    break;

  case "add":
    await moduleCommand(async (m) => {
      const prompter = m.terminalPrompter();
      try {
        await m.addPackage({
          projectDir: process.cwd(),
          spec: positionals[1] ?? "",
          yes: values.yes,
          grant: values.grant,
          deny: values.deny,
          only: splitNames(values.only),
          as: values.as,
          map: values.map,
          prompter,
        });
      } finally {
        prompter.close();
      }
    });
    break;

  case "remove":
    await moduleCommand(async (m) => {
      if (!positionals[1]) {
        throw new m.BuildError("hypen remove needs the package (or the one module) to remove.", {
          code: "NOT_INSTALLED",
          hint: "e.g. `hypen remove @acme/checkout`, `hypen remove Tax` — `hypen modules` lists what is installed",
        });
      }
      const prompter = m.terminalPrompter();
      try {
        await m.removePackage({ projectDir: process.cwd(), target: positionals[1], uninstall: values.uninstall, prompter });
      } finally {
        prompter.close();
      }
    });
    break;

  case "modules":
  case "list":
    await moduleCommand(async (m) => {
      const listed = m.listPackages(process.cwd());
      for (const line of m.formatPackages(listed)) console.log(line);
      if (listed.some((p) => p.problem !== undefined)) process.exit(1);
    });
    break;

  case "pack":
    await moduleCommand(async (m) => {
      console.log("");
      await m.packProject({
        projectDir: process.cwd(),
        name: values.name,
        only: splitNames(values.only),
        outDir: values.outDir,
        build: (values as Record<string, unknown>).build !== false,
      });
    });
    break;

  case "check":
    await checkAccessibility(positionals.slice(1), { templates: true });
    break;

  case "theme":
    await themeCommand(positionals.slice(1), {
      format: values.format,
      outDir: values.outDir,
    });
    break;

  case "a11y":
    await checkAccessibility(positionals.slice(1), { templates: false });
    break;

  case "studio":
    await startStudio({
      port: cliPort,
      open: values.open,
      session: values.session,
    });
    break;

  case "test":
    await testMode({
      port: cliPort,
      open: values.open,
      studioPort: cliStudioPort,
    });
    break;

  case "run":
    await handleRun(positionals[1], {
      port: cliPort,
      url: values.url,
      studio: values.studio,
      studioPort: cliStudioPort,
      clean: values.clean,
      device: values.device,
      runner: values.runner,
      app: values.app,
      dataDir: values["data-dir"],
      cacheDir: values["cache-dir"],
      outDir: values.outDir,
      // `--no-build` (peeled off before parseArgs, like pack's).
      build: (values as Record<string, unknown>).build !== false,
    });
    break;

  default:
    if (command) {
      const known = ["init", "dev", "build", "generate", "add", "remove", "modules", "list", "pack", "check", "a11y", "theme", "studio", "test", "run"];
      const guess = known.find((k) => k.startsWith(command.slice(0, 2)));
      console.error(`\n  Unknown command: ${command}${guess ? ` (did you mean ${pink(guess)}?)` : ""}`);
      console.error(`  Run ${dim("hypen --help")} for the list of commands.\n`);
      process.exit(1);
    }
    console.log(HELP);
    process.exit(0);
}
