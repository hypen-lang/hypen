/**
 * Declaring hosted modules. Two documented entry points:
 *
 * - `loadWasmPackage(from, { grants })` — a module package (what
 *   `hypen build --target wasm` / `hypen pack` produce and `hypen add`
 *   installs): every module and template-only component of it, integrity
 *   verified, names namespaced, grants decided by the app.
 * - `wasmModule({ name, component, template, grants })` — one component by
 *   hand.
 *
 * `wasmModule({ from })` / `wasmModuleFromManifest()` (one module of a
 * package) and `loadWasmModules()` (the `app.json` of an app's own
 * `dist/wasm`, grants taken from that file) are conveniences over the two.
 *
 * All are cheap and synchronous: they validate what can be validated
 * without running anything (the name, that the files exist, that the
 * `.wasm` is a Component) and return plain definitions. The expensive part
 * — transpiling the component — happens once, in `RemoteServer.prepare()`.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  HostedComponentSource,
  HostedModuleDefinition,
  HostedModuleGrants,
  HostedStorageGrant,
} from "@hypen-space/core/hosted-module";
import { formatHostPattern, parseHostPattern } from "@hypen-space/core/http";
import { BUILT_IN_PRIMITIVES } from "../discovery.js";
import { HostedModuleSetupError, type HostedModuleSetupCode } from "./errors.js";
import {
  ModulePackageError,
  assertNoDrift,
  installedNameOf,
  ownEntry,
  locateModulePackage,
  moduleAliases,
  packageDrift,
  planPackageNames,
  readModuleLock,
  readModulePackage,
  type InstalledName,
  type ModulePackageErrorCode,
  type PackageManifest,
  type PackageNaming,
  type ResolvedPackage,
} from "./module-package.js";
import { renameTemplateComponents } from "./template-rename.js";

/** The grants of a hosted module, as written (module names in any case). */
export interface WasmModuleGrants {
  /** Modules (hosted or TypeScript) whose state it may read and subscribe to. */
  reads?: readonly string[];
  /** Modules (hosted or TypeScript) it may dispatch actions to. */
  dispatches?: readonly string[];
  /** Storage tiers beyond the always-granted, module-private `local`. */
  storage?: readonly HostedStorageGrant[];
  /** Outbound HTTP: blocking `wasi:http` and deferred `hypen:http/deferred`. */
  http?: boolean;
  /**
   * Hosts `http` is limited to: `"api.example.com"`, `"*.example.com"` (any
   * subdomain, not the apex), either with `:port`. Omitted or empty: any
   * host. Needs `http: true`.
   */
  httpHosts?: readonly string[];
  /**
   * What a name in `reads` / `dispatches` means in this app when it is not
   * the module of that name: `{ Cart: "Basket" }` hands the module the
   * state of `Basket` when its code reads `Cart`, and delivers what it
   * dispatches to `Cart` to `Basket`. The module's code and its `reads` /
   * `dispatches` keep the module's own names. An alias grants nothing.
   */
  aliases?: Readonly<Record<string, string>>;
}

/** The options of {@link wasmModule}: one hosted module, by hand or (`from`) out of a package. */
export interface WasmModuleOptions {
  /**
   * The component tag (`Pricing {}` in templates); lowercased, the state
   * scope. With `from`: which module of the package (default: the package's
   * entry, or its only module).
   */
  name?: string;
  /**
   * The component: its bytes, a filesystem path (relative paths resolve
   * against `baseDir`), or an `http(s):` / `file:` URL (fetched once at
   * server startup). Omit it when `from` names a package.
   */
  component?: Uint8Array | string | URL;
  /**
   * A module package to take the module from instead of `component` /
   * `template`: an installed npm package (`"@acme/checkout"`) or a path to a
   * package directory / its `hypen-modules.json`. The manifest names the
   * files; the component's integrity is verified. To load EVERY module of a
   * package (and its template-only components) use `loadWasmPackage()`.
   */
  from?: string;
  /** Path of the module's `.hypen` template (relative to `baseDir`). */
  template?: string;
  /** The template source inline — instead of `template`. */
  ui?: string;
  /** What the module may do. Everything omitted is denied. */
  grants?: WasmModuleGrants;
  /** The module's `init` config (JSON-serialisable). Default `{}`. */
  config?: unknown;
  /**
   * `false`: as a route's module it is destroyed on navigating away instead
   * of kept in the router's persist cache. Default: persisted.
   */
  persist?: boolean;
  /** Directory relative paths resolve against. Default: `process.cwd()`. */
  baseDir?: string;
  /** Where this declaration lives, for error messages. Set by tooling. */
  declaredAt?: string;
  /** Where its grants are written (prefix of the grant key). Set by tooling. */
  grantsAt?: string;
  /**
   * The name people know the module by when it is registered under another
   * (an internal module of a namespaced package). Set by tooling.
   */
  label?: string;
  /** The module package it comes from, for diagnostics. Set by tooling. */
  packageLabel?: string;
}

const WASM_MODULE_OPTIONS: readonly string[] = [
  "name", "component", "from", "template", "ui", "grants", "config", "persist", "baseDir",
  "declaredAt", "grantsAt", "label", "packageLabel",
];

/**
 * What this version of `@hypen-space/server` understands of hosted modules,
 * as stable feature ids. Tooling that may be newer than the server a project
 * has installed (`@hypen-space/cli`) checks it before passing an option the
 * server might not know:
 *
 * - `"wasm-modules"`: `wasmModule()`, `RemoteServer.wasmModules()`
 * - `"packages"`: `loadWasmPackage()`, `wasmModule({ from })`, `hypen.lock.json`
 * - `"aliases"`: `grants.aliases`, `loadWasmPackage({ as, map, namespace })`
 * - `"http-hosts"`: `grants.httpHosts`
 * - `"deferred-http"`: `hypen:http/deferred` performed by the server
 * - `"module-output"`: `hostedModules({ onModuleOutput })`
 * - `"resume-state"`: a hosted module's state survives a session resume and a dev reload
 * - `"builtin-name-check"`: a hosted module named like a built-in element is refused
 * - `"hosted-manifest"`: `loadHostedManifest()` (`HYPEN_HOSTED_MANIFEST`)
 * - `"list-template-components"`: `listTemplateComponents()` is exported (it still needs
 *   an engine build that has the helper, and throws `ENGINE_UNSUPPORTED` otherwise)
 * - `"client-state-updates"`: `RemoteServer.allowClientStateUpdates()` — a client's
 *   `updateState` is refused without it
 * - `"stop-cleanup"`: `RemoteServer.stop()` closes the connections `listen()` accepted
 *   (their sessions torn down) and unregisters the hosted definitions it registered
 *
 * An id is never removed or redefined; new capabilities add new ids.
 */
export const HOSTED_FEATURES: readonly string[] = Object.freeze([
  "wasm-modules",
  "packages",
  "aliases",
  "http-hosts",
  "deferred-http",
  "module-output",
  "resume-state",
  "builtin-name-check",
  "hosted-manifest",
  "list-template-components",
  "client-state-updates",
  "stop-cleanup",
]);

/**
 * `key` is not something this version understands. The caller may be newer
 * tooling (the CLI ships separately from the server a project installs), so
 * the message names the key and says so, instead of a bare "unknown".
 */
function unknownKey(key: string, where: string, known: readonly string[], module: string | undefined): HostedModuleSetupError {
  return new HostedModuleSetupError(
    `${where} has the key \`${key}\`, which this version of @hypen-space/server does not know ` +
      `(it knows: ${known.join(", ")}).`,
    {
      code: "INVALID_OPTIONS",
      ...(module !== undefined ? { module } : {}),
      field: `${where}.${key}`,
      hint:
        `if \`${key}\` comes from a newer @hypen-space/cli (or newer docs), update @hypen-space/server to match ` +
        `@hypen-space/cli; if it is a typo, fix or remove it`,
    }
  );
}

function assertKnownKeys(value: object, where: string, known: readonly string[], module?: string): void {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) throw unknownKey(key, where, known, module);
  }
}

/**
 * Elements the engine and the renderers handle themselves. The engine never
 * asks the component resolver for a primitive, and the structural names are
 * consumed by its control flow, so a module or component with one of these
 * names would be silently shadowed.
 */
const STRUCTURAL_ELEMENTS: readonly string[] = ["ForEach", "When", "If", "Case", "Else", "Fallback", "Router", "Route", "Link"];

/** The built-in element `name` would be shadowed by, if any. */
export function builtInElementNamed(name: string): string | undefined {
  return BUILT_IN_PRIMITIVES.has(name) || STRUCTURAL_ELEMENTS.includes(name) ? name : undefined;
}

/** What the first eight bytes of a file say it is. */
export type WasmKind = "component" | "core-module" | "empty" | "not-wasm";

/**
 * Classify a binary by its preamble: `\0asm`, then `version: u16` +
 * `layer: u16`. Core modules are layer 0, components layer 1.
 */
export function classifyWasm(header: Uint8Array): WasmKind {
  if (header.length === 0) return "empty";
  const magic = [0x00, 0x61, 0x73, 0x6d];
  if (header.length < 8 || magic.some((b, i) => header[i] !== b)) return "not-wasm";
  const layer = (header[6] ?? 0) | ((header[7] ?? 0) << 8);
  return layer === 1 ? "component" : "core-module";
}

const KIND_TEXT: Record<Exclude<WasmKind, "component">, string> = {
  empty: "an empty file",
  "core-module": "a core WebAssembly module, not a Component",
  "not-wasm": "not a WebAssembly binary",
};

/** Throw `COMPONENT_INVALID` unless `header` starts a WebAssembly Component. */
export function assertComponentBytes(
  header: Uint8Array,
  module: string,
  where: { file?: string; field: string }
): void {
  const kind = classifyWasm(header);
  if (kind === "component") return;
  throw new HostedModuleSetupError(
    `The component of hosted module "${module}" is ${KIND_TEXT[kind]}` +
      (where.file ? ` (${where.file}).` : "."),
    {
      code: "COMPONENT_INVALID",
      module,
      file: where.file,
      field: where.field,
      hint:
        kind === "core-module"
          ? "build it as a component: `cargo build --release --target wasm32-wasip2` for Rust, " +
            "or `hypen build --target wasm`"
          : "point it at the `.wasm` Component built for this module",
    }
  );
}

function readHeader(path: string): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buf = new Uint8Array(8);
    return buf.subarray(0, readSync(fd, buf, 0, 8, 0));
  } finally {
    closeSync(fd);
  }
}

function assertName(name: unknown, declaredAt: string): asserts name is string {
  const problem =
    typeof name !== "string" || name === ""
      ? "a module needs a non-empty name"
      : name.includes(":")
        ? `"${name}" contains ":" (the engine's scope separator)`
        : name.toLowerCase().startsWith("__hypen_")
          ? `"${name}" uses the reserved "__hypen_" prefix`
          : name.toLowerCase() === "__proto__"
            ? `"${name}" is a reserved name`
          : !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
            ? `"${name}" is not a component name (letters, digits and "_", not starting with a digit)`
            : null;
  if (problem === null) return;
  throw new HostedModuleSetupError(`Invalid hosted module name: ${problem}.`, {
    code: "INVALID_NAME",
    module: typeof name === "string" ? name : undefined,
    field: `${declaredAt}`,
    hint: 'name it like a component, e.g. "Pricing" — templates use it as `Pricing {}` and the engine keys its state by the lowercased name',
  });
}

function stringList(value: unknown, field: string, module: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string" && v !== "")) {
    throw new HostedModuleSetupError(`${field} must be a list of module names.`, {
      code: "INVALID_OPTIONS",
      module,
      field,
      hint: `e.g. ["Cart"]`,
    });
  }
  return value;
}

function normalizeGrants(grants: WasmModuleGrants | undefined, grantsAt: string, module: string): HostedModuleGrants {
  if (grants !== undefined && (grants === null || typeof grants !== "object" || Array.isArray(grants))) {
    throw new HostedModuleSetupError(`${grantsAt} must be an object.`, {
      code: "INVALID_OPTIONS",
      module,
      field: grantsAt,
      hint: `e.g. { reads: ["Cart"], storage: ["app"] }`,
    });
  }
  const known = ["reads", "dispatches", "storage", "http", "httpHosts", "aliases"];
  assertKnownKeys(grants ?? {}, grantsAt, known, module);
  const scopes = (key: "reads" | "dispatches"): string[] => [
    ...new Set(stringList(grants?.[key], `${grantsAt}.${key}`, module).map((n) => n.toLowerCase())),
  ];
  const storage: HostedStorageGrant[] = [];
  const rawStorage: unknown = grants?.storage ?? [];
  if (!Array.isArray(rawStorage)) {
    throw new HostedModuleSetupError(`${grantsAt}.storage must be a list of "app" / "cloud".`, {
      code: "INVALID_OPTIONS",
      module,
      field: `${grantsAt}.storage`,
      hint: `e.g. ["app"]`,
    });
  }
  for (const tier of rawStorage) {
    if (tier === "local") continue; // always granted; harmless to list
    if (tier !== "app" && tier !== "cloud") {
      throw new HostedModuleSetupError(
        `${grantsAt}.storage has unknown tier ${JSON.stringify(tier)} (expected "app" or "cloud").`,
        { code: "INVALID_OPTIONS", module, field: `${grantsAt}.storage`, hint: `use "app" and/or "cloud"` }
      );
    }
    if (!storage.includes(tier)) storage.push(tier);
  }
  if (grants?.http !== undefined && typeof grants.http !== "boolean") {
    throw new HostedModuleSetupError(`${grantsAt}.http must be true or false.`, {
      code: "INVALID_OPTIONS",
      module,
      field: `${grantsAt}.http`,
    });
  }
  const http = grants?.http === true;
  const reads = scopes("reads");
  const dispatches = scopes("dispatches");
  const aliases = normalizeAliases(grants?.aliases, { reads, dispatches }, grantsAt, module);
  return {
    reads,
    dispatches,
    storage,
    http,
    httpHosts: normalizeHttpHosts(grants?.httpHosts, http, grantsAt, module),
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
  };
}

/** Why `name` cannot be an engine scope, or `null`. The engine's `ScopeName` rules. */
function scopeProblem(name: string): string | null {
  if (name === "") return "it is empty";
  if (name.includes(":")) return `it contains ":" (the engine's scope separator)`;
  if (name.toLowerCase().startsWith("__hypen_")) return `it uses the reserved "__hypen_" prefix`;
  return null;
}

/**
 * An alias table as the engine takes it (lowercase name → lowercase scope),
 * checked the way the engine checks it — here, so the error names the field
 * to edit instead of surfacing when the first session mounts the module.
 */
function normalizeAliases(
  raw: unknown,
  lists: { reads: readonly string[]; dispatches: readonly string[] },
  grantsAt: string,
  module: string
): Record<string, string> {
  if (raw === undefined) return {};
  const at = `${grantsAt}.aliases`;
  const bad = (message: string, field: string, hint: string): HostedModuleSetupError =>
    new HostedModuleSetupError(message, { code: "NAMING_INVALID", module, field, hint });
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Object.values(raw).every((v) => typeof v === "string")) {
    throw new HostedModuleSetupError(`${at} must map a name the module uses to the module it means.`, {
      code: "INVALID_OPTIONS",
      module,
      field: at,
      hint: `e.g. { Cart: "Basket" }`,
    });
  }
  const aliases = Object.create(null) as Record<string, string>;
  for (const [name, target] of Object.entries(raw as Record<string, string>)) {
    const field = `${at}.${name}`;
    const nameProblem = scopeProblem(name);
    if (nameProblem !== null) throw bad(`${field}: "${name}" cannot be aliased: ${nameProblem}.`, field, "an alias key is a name from `reads` / `dispatches`");
    const targetProblem = scopeProblem(target);
    if (targetProblem !== null) throw bad(`${field}: "${target}" cannot be a module: ${targetProblem}.`, field, `point "${name}" at one of the app's modules`);
    const key = name.toLowerCase();
    const scope = target.toLowerCase();
    if (aliases[key] !== undefined && aliases[key] !== scope) {
      throw bad(
        `${at} aliases "${key}" twice, to "${aliases[key]}" and to "${scope}" (names compare case-insensitively).`,
        field,
        "keep one of the two entries"
      );
    }
    if (key !== scope) aliases[key] = scope;
  }
  // Each module a hosted module can reach has ONE name in it: the engine
  // refuses a table where two granted names mean the same scope.
  for (const key of ["reads", "dispatches"] as const) {
    const means = new Map<string, string>();
    for (const name of lists[key]) {
      const scope = aliases[name] ?? name;
      const other = means.get(scope);
      if (other !== undefined) {
        throw bad(
          `${grantsAt}.${key} names "${other}" and "${name}", which both mean the module "${scope}".`,
          at,
          `remove one of them from ${grantsAt}.${key}, or point the alias somewhere else`
        );
      }
      means.set(scope, name);
    }
  }
  return aliases;
}

/**
 * `httpHosts` as canonical pattern strings, deduplicated. Strict: a wrong
 * shape or a malformed pattern is an error (an entry silently dropped would
 * widen the grant — an empty allowlist means any host), and so is an
 * allowlist without `http: true`.
 */
function normalizeHttpHosts(raw: unknown, http: boolean, grantsAt: string, module: string): string[] {
  const field = `${grantsAt}.httpHosts`;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((v): v is string => typeof v === "string")) {
    throw new HostedModuleSetupError(`${field} must be a list of host patterns.`, {
      code: "INVALID_OPTIONS",
      module,
      field,
      hint: `e.g. ["api.example.com", "*.example.org", "localhost:8080"]`,
    });
  }
  const hosts: string[] = [];
  for (const entry of raw) {
    const pattern = parseHostPattern(entry);
    if (!pattern.ok) {
      throw new HostedModuleSetupError(`${field}: ${pattern.error}.`, {
        code: "INVALID_OPTIONS",
        module,
        field,
        hint: `entries look like "api.example.com", "*.example.com" or "localhost:8080"; leave the list out to allow any host`,
      });
    }
    const text = formatHostPattern(pattern.value);
    if (!hosts.includes(text)) hosts.push(text);
  }
  if (hosts.length > 0 && !http) {
    throw new HostedModuleSetupError(
      `${field} narrows the \`http\` grant, but ${grantsAt}.http is not true for "${module}".`,
      { code: "INVALID_OPTIONS", module, field, hint: `set ${grantsAt}.http to true, or remove httpHosts` }
    );
  }
  return hosts;
}

/**
 * A module or component named like a built-in element never renders: the
 * engine resolves the built-in first. Refuse it where it is declared.
 *
 * @throws {HostedModuleSetupError} `BUILTIN_NAME`
 */
function assertNotBuiltIn(
  name: string,
  where: { kind: "module" | "component"; declaredAt: string; from?: string; original?: string }
): void {
  const builtIn = builtInElementNamed(name);
  if (builtIn === undefined) return;
  const what = where.kind === "module" ? "module" : "component";
  const inPackage = where.from !== undefined;
  throw new HostedModuleSetupError(
    (inPackage
      ? `${where.from}: its ${what} "${where.original ?? name}" would be installed as "${name}", the name of the built-in ${builtIn} element. `
      : `Hosted module "${name}" has the name of the built-in ${builtIn} element. `) +
      `The built-in takes precedence: \`${name} {}\` would render it, never this ${what}.`,
    {
      code: "BUILTIN_NAME",
      module: where.original ?? name,
      field: where.declaredAt,
      hint: inPackage
        ? `install it under another name — \`as: { ${where.original ?? name}: "My${name}" }\` (\`hypen add ${where.from} --as ${where.original ?? name}=My${name}\`) — or rename the export in the package`
        : `rename it (e.g. "My${name}")`,
    }
  );
}

function componentSource(
  component: WasmModuleOptions["component"],
  baseDir: string,
  module: string,
  field: string
): HostedComponentSource {
  if (component instanceof Uint8Array) {
    assertComponentBytes(component.subarray(0, 8), module, { field });
    return { kind: "bytes", bytes: component };
  }
  let text: string;
  if (component instanceof URL) text = component.href;
  else if (typeof component === "string" && component !== "") text = component;
  else {
    throw new HostedModuleSetupError(
      `Hosted module "${module}" needs a component: its bytes, a path to its .wasm, or a URL.`,
      { code: "INVALID_OPTIONS", module, field, hint: `e.g. component: "./modules/${module.toLowerCase()}.wasm"` }
    );
  }
  if (/^https?:\/\//i.test(text)) return { kind: "url", url: text };
  const path = /^file:\/\//i.test(text) ? fileURLToPath(text) : resolve(baseDir, text);
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new HostedModuleSetupError(
      `The component of hosted module "${module}" was not found: ${path}`,
      {
        code: "COMPONENT_MISSING",
        module,
        file: path,
        field,
        hint: "build the module (or copy its .wasm there), or fix the path — relative paths resolve against the project root",
      }
    );
  }
  assertComponentBytes(readHeader(path), module, { file: path, field });
  return { kind: "file", path };
}

/**
 * Define a module whose logic is a prebuilt WASM Component — a Rust, Go or
 * TypeScript `hypen:module` — to run next to the app's TypeScript modules:
 *
 * ```ts
 * new RemoteServer()
 *   .source("./src/components")
 *   .wasmModules(
 *     wasmModule({
 *       name: "Pricing",
 *       component: "./modules/pricing/pricing.wasm",
 *       template: "./modules/pricing/Pricing.hypen",
 *       grants: { reads: ["Cart"] },
 *     })
 *   )
 * ```
 *
 * The result is an ordinary module definition: `Pricing {}` in any template
 * renders it, a `Route` can mount it, and `context.getModule("pricing")`
 * reads its state and dispatches to it.
 *
 * @throws {HostedModuleSetupError} for an unusable name, a missing or
 *   non-component file, a missing template, or malformed grants.
 */
export function wasmModule(options: WasmModuleOptions): HostedModuleDefinition {
  if (options === null || typeof options !== "object") {
    throw new HostedModuleSetupError("wasmModule() takes an options object.", {
      code: "INVALID_OPTIONS",
      hint: 'e.g. wasmModule({ name: "Pricing", component: "./pricing.wasm" })',
    });
  }
  assertKnownKeys(options, "wasmModule()", WASM_MODULE_OPTIONS, typeof options.name === "string" ? options.name : undefined);
  if (options.from !== undefined) return moduleFromPackage(options);
  const label = typeof options.name === "string" && options.name ? options.name : "?";
  const declaredAt = options.declaredAt ?? `wasmModule({ name: "${label}" })`;
  assertName(options.name, declaredAt);
  const name = options.name;
  assertNotBuiltIn(name, { kind: "module", declaredAt, from: options.packageLabel });
  // In messages: the name people know it by (a package's internal module is
  // registered under a namespaced one).
  const said = typeof options.label === "string" && options.label !== "" ? options.label : name;
  const grantsAt = options.grantsAt ?? `${declaredAt}.grants`;
  const baseDir = resolve(options.baseDir ?? process.cwd());

  const component = componentSource(
    options.component as Uint8Array | string | URL,
    baseDir,
    said,
    `${declaredAt}.component`
  );

  let template: string | undefined;
  let templatePath: string | undefined;
  if (options.template !== undefined && options.ui !== undefined) {
    throw new HostedModuleSetupError(
      `Hosted module "${said}" has both \`template\` (a path) and \`ui\` (inline source).`,
      { code: "INVALID_OPTIONS", module: said, field: `${declaredAt}.template`, hint: "keep one of them" }
    );
  }
  if (options.template !== undefined) {
    templatePath = resolve(baseDir, options.template);
    if (!existsSync(templatePath) || !statSync(templatePath).isFile()) {
      throw new HostedModuleSetupError(
        `The template of hosted module "${said}" was not found: ${templatePath}`,
        {
          code: "TEMPLATE_MISSING",
          module: said,
          file: templatePath,
          field: `${declaredAt}.template`,
          hint: `create ${said}.hypen there, or fix the path — relative paths resolve against the project root`,
        }
      );
    }
    template = readFileSync(templatePath, "utf8").trim();
  } else if (options.ui !== undefined) {
    template = String(options.ui).trim();
  }

  let config: unknown = options.config ?? {};
  try {
    config = JSON.parse(JSON.stringify(config));
  } catch (cause) {
    throw new HostedModuleSetupError(`The config of hosted module "${said}" is not JSON-serialisable.`, {
      code: "INVALID_OPTIONS",
      module: said,
      field: `${declaredAt}.config`,
      cause,
    });
  }

  return {
    name,
    actions: [],
    stateKeys: [],
    initialState: {},
    ...(options.persist === false ? { persist: false } : {}),
    ...(template !== undefined ? { template } : {}),
    handlers: { onAction: new Map() },
    hosted: {
      component,
      grants: normalizeGrants(options.grants, grantsAt, said),
      config,
      ...(templatePath !== undefined ? { templatePath } : {}),
      declaredAt,
      grantsAt,
      ...(typeof options.label === "string" && options.label !== "" && options.label !== name ? { label: options.label } : {}),
      ...(typeof options.packageLabel === "string" && options.packageLabel !== "" ? { package: options.packageLabel } : {}),
    },
  };
}

// ── module packages (hypen-modules.json) ────────────────────────────────────

const PACKAGE_CODES: Record<ModulePackageErrorCode, HostedModuleSetupCode> = {
  MANIFEST_NOT_FOUND: "MANIFEST_INVALID",
  MANIFEST_INVALID: "MANIFEST_INVALID",
  MANIFEST_VERSION_UNSUPPORTED: "MANIFEST_INVALID",
  MANIFEST_PATH_ESCAPES: "MANIFEST_INVALID",
  MODULE_FILE_MISSING: "COMPONENT_MISSING",
  COMPONENT_INVALID: "COMPONENT_INVALID",
  INTEGRITY_MISMATCH: "INTEGRITY_MISMATCH",
  PACKAGE_NOT_FOUND: "PACKAGE_NOT_FOUND",
  PACKAGE_NOT_HYPEN: "MANIFEST_INVALID",
  LOCK_INVALID: "MANIFEST_INVALID",
  REQUESTS_CHANGED: "REQUESTS_CHANGED",
  NOT_RECORDED: "REQUESTS_CHANGED",
  UNKNOWN_PACKAGE_MODULE: "UNKNOWN_MODULE",
  NAMING_INVALID: "NAMING_INVALID",
};

function packageError(err: unknown): unknown {
  if (!(err instanceof ModulePackageError)) return err;
  return new HostedModuleSetupError(err.message, {
    code: PACKAGE_CODES[err.code],
    module: err.module,
    file: err.file,
    field: err.field,
    hint: err.hint,
    cause: err,
  });
}

/** The options of {@link loadWasmPackage}. */
export interface LoadWasmPackageOptions {
  /**
   * What each module may do, by module name. A module without an entry is
   * granted nothing — the manifest's `requests` are what the module ASKS
   * for and are never applied by themselves.
   */
  grants?: Readonly<Record<string, WasmModuleGrants>>;
  /** Load only these modules / components. Default: everything in the package. */
  only?: readonly string[];
  /** Per-module `init` config, by module name. */
  config?: Readonly<Record<string, unknown>>;
  /**
   * Install an EXPORTED name under another name: `{ Checkout: "Shop" }`
   * makes the app's templates say `Shop {}`. Internal names never need it —
   * they are namespaced.
   */
  as?: Readonly<Record<string, string>>;
  /**
   * Point a name a module expects the APP to provide at one of the app's
   * modules, per package module: `{ Pricing: { Cart: "Basket" } }` — where
   * Pricing's code reads / dispatches to `Cart`, it reaches the app's
   * `Basket`. The name must be granted to the module (`grants`) and must
   * not be a module of the package itself.
   */
  map?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * The namespace the package's internal names are installed under.
   * Default: derived from the manifest's name (`@acme/checkout` →
   * `AcmeCheckout`). Only needed when two packages derive the same one.
   */
  namespace?: string;
  /** Directory `from` and `hypen.lock.json` resolve against. Default: `process.cwd()`. */
  baseDir?: string;
  /**
   * Compare the package with what `hypen add` recorded in
   * `<baseDir>/hypen.lock.json` and refuse one that now requests more than
   * was reviewed (or whose bytes changed under the reviewed version).
   * Default: `true` when the lock has an entry for `from`.
   */
  checkLock?: boolean;
}

const LOAD_PACKAGE_OPTIONS: readonly string[] = ["grants", "only", "config", "as", "map", "namespace", "baseDir", "checkLock"];

/** What {@link loadWasmPackage} read. */
export interface LoadedWasmPackage {
  /** The package's manifest (name, version, entry, exports, requests). */
  manifest: PackageManifest;
  /** The manifest's directory. */
  dir: string;
  /**
   * One hosted module per stateful module of the package, under its
   * INSTALLED name: an exported module keeps its name (or takes the one
   * `as` gives it); an internal one is namespaced
   * (`AcmeCheckout__Cart`) so it cannot clash with the app's or another
   * package's. Templates and cross-module names are already translated.
   */
  modules: HostedModuleDefinition[];
  /** Its template-only components (installed names), for `RemoteServer.components()`. */
  components: Array<{ name: string; template: string }>;
  /** The names the app's own templates may use (after `as`). */
  exports: string[];
  /** The namespace its internal names were installed under. */
  namespace: string;
  /** Every name of the package and the name it was installed under. */
  names: InstalledName[];
}

function resolvePackage(from: string, baseDir: string, checkLock: boolean | undefined, names?: readonly string[]): ResolvedPackage {
  const located = locateModulePackage(from, baseDir);
  const pkg = readModulePackage(located.manifestPath);
  if (checkLock !== false) {
    const locked = ownEntry(readModuleLock(baseDir), from);
    if (locked !== undefined) assertNoDrift(from, pkg, packageDrift(pkg, locked, names));
    else if (checkLock === true) {
      throw new ModulePackageError(`${from} is not recorded in ${baseDir}/hypen.lock.json.`, {
        code: "NOT_RECORDED",
        package: from,
        hint: `run \`hypen add ${from}\` to review what it requests and record the decision`,
      });
    }
  }
  return pkg;
}

/**
 * Load a module package — what `hypen build --target wasm` / `hypen pack`
 * produce and `hypen add` installs: `from` is an installed npm package
 * name, or a path to a package directory or its `hypen-modules.json`.
 * Every component's integrity is verified against the manifest.
 *
 * ```ts
 * const checkout = loadWasmPackage("@acme/checkout", {
 *   grants: { Pricing: { reads: ["Cart"], dispatches: ["Cart"] } },
 * });
 * new RemoteServer()
 *   .source("./src/components")
 *   .wasmModules(checkout.modules)
 *   .components(checkout.components)
 * ```
 *
 * @throws {HostedModuleSetupError} `MANIFEST_INVALID`, `PACKAGE_NOT_FOUND`,
 *   `INTEGRITY_MISMATCH`, `REQUESTS_CHANGED`, `UNKNOWN_MODULE`, and
 *   everything `wasmModule()` throws.
 */
export function loadWasmPackage(from: string, options: LoadWasmPackageOptions = {}): LoadedWasmPackage {
  assertKnownKeys(options, "loadWasmPackage() options", LOAD_PACKAGE_OPTIONS);
  const baseDir = resolve(options.baseDir ?? process.cwd());
  let pkg: ResolvedPackage;
  try {
    pkg = resolvePackage(from, baseDir, options.checkLock, options.only);
  } catch (err) {
    throw packageError(err);
  }
  const all = [...pkg.modules.map((m) => m.name), ...pkg.components.map((c) => c.name)];
  const unknown = (name: string, where: string): HostedModuleSetupError =>
    new HostedModuleSetupError(`${from} has no module named "${name}" (it has: ${all.join(", ")}).`, {
      code: "UNKNOWN_MODULE",
      module: name,
      file: pkg.manifestPath,
      hint: `fix the name in \`${where}\``,
    });
  for (const name of options.only ?? []) if (!all.includes(name)) throw unknown(name, "only");
  for (const [where, names] of [["grants", options.grants], ["map", options.map]] as const) {
    for (const name of Object.keys(names ?? {})) {
      if (!pkg.modules.some((m) => m.name === name)) throw unknown(name, where);
    }
  }
  const picked = (name: string): boolean => options.only === undefined || options.only.includes(name);
  const at = `loadWasmPackage(${JSON.stringify(from)})`;
  let naming: PackageNaming;
  try {
    naming = planPackageNames(pkg.manifest, { namespace: options.namespace, as: options.as, from });
  } catch (err) {
    throw packageError(err);
  }
  // `installedNameOf` cannot miss: `naming` covers every name of the manifest.
  const installed = (name: string): string => installedNameOf(naming, name)?.installed ?? name;
  // Before anything is read or built: a name the built-in would shadow.
  for (const entry of naming.names) {
    if (!picked(entry.name)) continue;
    assertNotBuiltIn(entry.installed, {
      kind: pkg.modules.some((m) => m.name === entry.name) ? "module" : "component",
      declaredAt: `${at} ${entry.name}`,
      from,
      original: entry.name,
    });
  }
  const install = (name: string, path: string): { text: string; renamed: boolean } => {
    const text = readFileSync(path, "utf8").trim();
    const renamed = renameTemplateComponents(text, naming.renames, { module: name, file: path });
    return { text: renamed, renamed: renamed !== text };
  };
  return {
    manifest: pkg.manifest,
    dir: pkg.dir,
    modules: pkg.modules
      .filter((m) => picked(m.name))
      .map((m) => {
        const given = ownEntry(options.grants, m.name);
        let aliases: Record<string, string>;
        try {
          aliases = moduleAliases(
            naming,
            m.name,
            { reads: [...(given?.reads ?? [])], dispatches: [...(given?.dispatches ?? [])] },
            ownEntry(options.map, m.name),
            from
          );
        } catch (err) {
          throw packageError(err);
        }
        const template = m.templatePath !== undefined ? install(m.name, m.templatePath) : undefined;
        return wasmModule({
          name: installed(m.name),
          label: m.name,
          component: m.componentPath,
          // A template that needed no renaming stays a file (hot reload
          // watches it); a rewritten one is passed as source.
          ...(template === undefined ? {} : template.renamed ? { ui: template.text } : { template: m.templatePath }),
          grants: { ...given, aliases: { ...given?.aliases, ...aliases } },
          config: ownEntry(options.config, m.name),
          packageLabel: from,
          declaredAt: `${at} ${m.name}`,
          grantsAt: `${at}.grants.${m.name}`,
        });
      }),
    components: pkg.components
      .filter((c) => picked(c.name))
      .map((c) => ({ name: installed(c.name), template: install(c.name, c.templatePath).text })),
    exports: naming.names.filter((n) => n.exported && picked(n.name)).map((n) => n.installed),
    namespace: naming.namespace,
    names: naming.names.filter((n) => picked(n.name)),
  };
}

/** `wasmModule({ from, name?, grants })`: one module of a package. */
function moduleFromPackage(options: WasmModuleOptions): HostedModuleDefinition {
  const from = options.from as string;
  if (options.component !== undefined || options.template !== undefined) {
    throw new HostedModuleSetupError("wasmModule(): `from` names a package; `component` / `template` come from its manifest.", {
      code: "INVALID_OPTIONS",
      field: "from",
      hint: "pass either `from` (a module package) or `component` + `template` (the low-level form)",
    });
  }
  const baseDir = resolve(options.baseDir ?? process.cwd());
  let pkg: ResolvedPackage;
  try {
    pkg = resolvePackage(from, baseDir, undefined, options.name !== undefined ? [options.name] : undefined);
  } catch (err) {
    throw packageError(err);
  }
  const wanted = options.name ?? pkg.manifest.entry ?? (pkg.modules.length === 1 ? pkg.modules[0]?.name : undefined);
  const module = pkg.modules.find((m) => m.name === wanted);
  if (module === undefined) {
    throw new HostedModuleSetupError(
      wanted === undefined
        ? `${from} has several modules (${pkg.modules.map((m) => m.name).join(", ")}) and no entry: say which one with \`name\`.`
        : `${from} has no module named "${wanted}" (it has: ${pkg.modules.map((m) => m.name).join(", ") || "none"}).`,
      { code: "UNKNOWN_MODULE", module: wanted, file: pkg.manifestPath, hint: "set `name` to one of its modules, or use loadWasmPackage() for all of them" }
    );
  }
  const at = options.declaredAt ?? `wasmModule({ from: ${JSON.stringify(from)}, name: "${module.name}" })`;
  return wasmModule({
    name: module.name,
    component: module.componentPath,
    ...(options.ui !== undefined ? { ui: options.ui } : module.templatePath !== undefined ? { template: module.templatePath } : {}),
    grants: options.grants,
    config: options.config,
    persist: options.persist,
    declaredAt: at,
    grantsAt: options.grantsAt ?? `${at}.grants`,
    packageLabel: from,
  });
}

/**
 * One module from a package manifest: `wasmModuleFromManifest("./vendor/checkout", { reads: ["Cart"] })`.
 * Shorthand for `wasmModule({ from, name, grants })`.
 */
export function wasmModuleFromManifest(
  from: string,
  grants?: WasmModuleGrants,
  options: { name?: string; baseDir?: string; config?: unknown } = {}
): HostedModuleDefinition {
  return wasmModule({ from, grants, ...options });
}

/** What {@link loadHostedManifest} read. */
export interface LoadedHostedManifest {
  /** One definition per entry of the manifest's `modules`. */
  modules: HostedModuleDefinition[];
  /** Template-only components, for `RemoteServer.components()`. */
  components: Array<{ name: string; template: string }>;
}

/** The environment variable `hypen dev` hands a server script the manifest's path in. */
export const HOSTED_MANIFEST_ENV = "HYPEN_HOSTED_MANIFEST";

/**
 * The hosted modules `hypen dev` resolved from `hypen.json` for a
 * server-entry project (packages verified and namespaced, source packages
 * built, grants applied), for the script that builds the server:
 *
 * ```ts
 * const hosted = loadHostedManifest();
 * server.wasmModules(hosted.modules).components(hosted.components);
 * ```
 *
 * `path` defaults to the `HYPEN_HOSTED_MANIFEST` environment variable; with
 * neither there is nothing to load and both lists are empty (the script
 * runs outside `hypen dev`). The file is JSON,
 * `{ "hypenHosted": 1, "modules": [...], "components": [...] }`, each
 * `modules` entry the options of {@link wasmModule}.
 *
 * @throws {HostedModuleSetupError} `MANIFEST_INVALID` for a file that cannot
 *   be read, is not JSON or is not a format-1 manifest, and everything
 *   `wasmModule()` throws for an entry.
 */
export function loadHostedManifest(path?: string): LoadedHostedManifest {
  const file = path ?? process.env[HOSTED_MANIFEST_ENV];
  if (file === undefined || file === "") return { modules: [], components: [] };
  const manifestPath = resolve(file);
  const invalid = (message: string, hint: string, cause?: unknown): HostedModuleSetupError =>
    new HostedModuleSetupError(message, { code: "MANIFEST_INVALID", file: manifestPath, hint, cause });
  const rerun = "it is written by `hypen dev`: run it again";
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw invalid(
      `The hosted-module manifest ${manifestPath} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      path === undefined ? `${HOSTED_MANIFEST_ENV} points at it; ${rerun}, or unset the variable` : rerun,
      cause
    );
  }
  const manifest = raw as { hypenHosted?: unknown; modules?: unknown; components?: unknown } | null;
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest) || manifest.hypenHosted !== 1) {
    const format = (manifest as { hypenHosted?: unknown } | null)?.hypenHosted;
    throw invalid(
      `${manifestPath} is not a format-1 hosted-module manifest ("hypenHosted" is ${JSON.stringify(format)}).`,
      typeof format === "number" && format > 1
        ? "it was written by a newer @hypen-space/cli: update @hypen-space/server to match"
        : rerun
    );
  }
  if (!Array.isArray(manifest.modules ?? []) || !Array.isArray(manifest.components ?? [])) {
    throw invalid(`${manifestPath}: "modules" and "components" must be arrays.`, rerun);
  }
  const modules = ((manifest.modules ?? []) as unknown[]).map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw invalid(`${manifestPath}: modules[${index}] must be an object (the options of wasmModule()).`, rerun);
    }
    return wasmModule(entry as WasmModuleOptions);
  });
  const components = ((manifest.components ?? []) as unknown[]).map((entry, index) => {
    const component = entry as { name?: unknown; template?: unknown } | null;
    if (component === null || typeof component.name !== "string" || typeof component.template !== "string") {
      throw invalid(`${manifestPath}: components[${index}] must be { "name", "template" }.`, rerun);
    }
    return { name: component.name, template: component.template };
  });
  return { modules, components };
}

/** The stateful entry of an `app.json` (see `hypen build --target wasm`). */
interface ManifestModule {
  name: string;
  wasm?: string;
  ui?: string;
  reads?: string[];
  dispatches?: string[];
  storage?: HostedStorageGrant[];
  http?: boolean;
  httpHosts?: string[];
}

/** What {@link loadWasmModules} read. */
export interface LoadedWasmModules {
  /** The manifest's entry component name. */
  entry: string;
  /** The manifest's directory. */
  dir: string;
  /** One hosted module per manifest entry that has a `wasm`. */
  modules: HostedModuleDefinition[];
  /** The manifest's template-only components (no wasm): name + template source. */
  templates: Array<{ name: string; template: string }>;
}

/** The options of {@link loadWasmModules}. */
export interface LoadWasmModulesOptions {
  /** Load only these modules (by name). Default: every module in the manifest. */
  only?: readonly string[];
  /** Per-module `init` config, by module name. */
  config?: Readonly<Record<string, unknown>>;
}

/**
 * Load the modules a `hypen build --target wasm` produced: `source` is the
 * output directory or its `app.json`. Each entry's grants come from the
 * manifest; paths must stay inside the manifest's directory.
 *
 * ```ts
 * const { modules } = loadWasmModules("./vendor/pricing");
 * server.wasmModules(modules);
 * ```
 *
 * @throws {HostedModuleSetupError} `MANIFEST_INVALID` and everything
 *   `wasmModule()` throws.
 */
export function loadWasmModules(source: string | URL, options: LoadWasmModulesOptions = {}): LoadedWasmModules {
  const given = source instanceof URL ? fileURLToPath(source) : resolve(source);
  const manifestPath = existsSync(given) && statSync(given).isDirectory() ? join(given, "app.json") : given;
  const invalid = (message: string, hint: string, cause?: unknown): HostedModuleSetupError =>
    new HostedModuleSetupError(message, { code: "MANIFEST_INVALID", file: manifestPath, hint, cause });

  if (!existsSync(manifestPath)) {
    throw invalid(
      `No app.json at ${manifestPath}.`,
      "pass the directory `hypen build --target wasm` wrote (default dist/wasm), or the path of its app.json"
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw invalid(`${manifestPath} is not valid JSON.`, "rebuild it with `hypen build --target wasm`", cause);
  }
  const manifest = raw as { entry?: unknown; modules?: unknown } | null;
  if (manifest === null || typeof manifest !== "object" || !Array.isArray(manifest.modules)) {
    throw invalid(
      `${manifestPath} has no "modules" list.`,
      'expected { "entry": "...", "modules": [{ "name", "wasm", "ui", ... }] }'
    );
  }
  const dir = dirname(manifestPath);
  const inside = (file: unknown, field: string): string => {
    if (typeof file !== "string" || file === "") {
      throw invalid(`${manifestPath}: ${field} must be a file path.`, "rebuild the manifest");
    }
    const path = resolve(dir, file);
    const rel = relative(dir, path);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw invalid(
        `${manifestPath}: ${field} ("${file}") points outside the manifest's directory.`,
        "keep a module's files next to its app.json"
      );
    }
    return path;
  };

  const only = options.only ? new Set(options.only) : null;
  const modules: HostedModuleDefinition[] = [];
  const templates: Array<{ name: string; template: string }> = [];
  const seen = new Set<string>();
  (manifest.modules as unknown[]).forEach((entry, index) => {
    const at = `modules[${index}]`;
    if (entry === null || typeof entry !== "object" || typeof (entry as ManifestModule).name !== "string") {
      throw invalid(`${manifestPath}: ${at} must be an object with a "name".`, "rebuild the manifest");
    }
    const module = entry as ManifestModule;
    seen.add(module.name);
    if (only && !only.has(module.name)) return;
    const label = `${manifestPath} ${at} (${module.name})`;
    if (module.wasm === undefined) {
      if (module.ui !== undefined) {
        const uiPath = inside(module.ui, `${at}.ui`);
        if (!existsSync(uiPath)) {
          throw new HostedModuleSetupError(`The template of "${module.name}" was not found: ${uiPath}`, {
            code: "TEMPLATE_MISSING",
            module: module.name,
            file: uiPath,
            field: `${label}.ui`,
          });
        }
        templates.push({ name: module.name, template: readFileSync(uiPath, "utf8").trim() });
      }
      return;
    }
    modules.push(
      wasmModule({
        name: module.name,
        component: inside(module.wasm, `${at}.wasm`),
        ...(module.ui !== undefined ? { template: inside(module.ui, `${at}.ui`) } : {}),
        grants: {
          reads: module.reads,
          dispatches: module.dispatches,
          storage: module.storage,
          http: module.http,
          httpHosts: module.httpHosts,
        },
        config: ownEntry(options.config, module.name),
        baseDir: dir,
        declaredAt: label,
        grantsAt: label,
      })
    );
  });
  for (const name of only ?? []) {
    if (!seen.has(name)) {
      throw new HostedModuleSetupError(
        `${manifestPath} has no module named "${name}" (it has: ${[...seen].join(", ") || "none"}).`,
        { code: "UNKNOWN_MODULE", module: name, file: manifestPath, hint: "fix the name in `only`" }
      );
    }
  }
  return {
    entry: typeof manifest.entry === "string" ? manifest.entry : "",
    dir,
    modules,
    templates,
  };
}
