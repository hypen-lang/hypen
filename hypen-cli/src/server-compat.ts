/**
 * Is the project's `@hypen-space/server` new enough for what the CLI is
 * about to ask of it?
 *
 * `hypen dev` runs the PROJECT's copy of the server (see `dev-resolve.ts`),
 * which can be older than this CLI. Passing it an option it does not know
 * (`aliases`, `label`, an inline `ui`) fails deep inside with a message
 * about that option — or is silently ignored. So what a session needs is
 * worked out first and compared with what the server has, and the answer is
 * one sentence: update `@hypen-space/server`, from which version, for what.
 *
 * What the server has: its `HOSTED_FEATURES` list when it exports one (the
 * authority); otherwise — a server from before the marker — the exports
 * each feature came with are probed.
 */

import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { BuildError } from "./build-error.js";
import { findPackageRoot, importFromProject, resolveFromProject } from "./dev-resolve.js";
import { linkRequirements, readComponentImports } from "./wasm/component-imports.js";
import type { WasmConfig } from "./wasm/config.js";
import type { PrebuiltModule } from "./wasm/types.js";

/** A capability of `@hypen-space/server`'s hosted-module support, by its `HOSTED_FEATURES` id. */
export type HostedFeature =
  /** Running a `.wasm` Component as a module at all (`wasmModule`, `RemoteServer.wasmModules`). */
  | "hosted-modules"
  /** Module packages: inline templates, template-only components, labels (`loadWasmPackage`, `RemoteServer.components`). */
  | "packages"
  /** Per-module alias tables: a package's internal modules under its namespace. */
  | "aliases"
  /** `hypen:http/deferred`: host-performed HTTP for hosted modules. */
  | "deferred-http"
  /** `grants.httpHosts`: narrowing `http` to a host allowlist. */
  | "http-hosts";

/** For messages: what each feature is to a person. */
const FEATURE_WORDS: Record<HostedFeature, string> = {
  "hosted-modules": "hosted WASM modules",
  packages: "module packages",
  aliases: "namespaced package internals (module aliases)",
  "deferred-http": "deferred HTTP for hosted modules",
  "http-hosts": "HTTP host allowlists (httpHosts)",
};

/**
 * Exports that arrived with each feature, for servers that predate
 * `HOSTED_FEATURES`. Every listed export must be a function.
 */
const FEATURE_PROBES: Record<HostedFeature, readonly string[]> = {
  "hosted-modules": ["wasmModule"],
  packages: ["wasmModule", "loadWasmPackage"],
  aliases: ["wasmModule", "packageNamespace", "renameTemplateComponents"],
  "deferred-http": ["wasmModule", "httpTargetNetwork"],
  "http-hosts": ["wasmModule", "httpHostsNameExplicitly"],
};

export interface ServerFeatures {
  has(feature: HostedFeature): boolean;
  /** `"marker"`: the server's own `HOSTED_FEATURES`; `"probe"`: inferred from its exports. */
  from: "marker" | "probe";
}

/** What the given `@hypen-space/server` module namespace supports. */
export function serverFeatures(serverPackage: object): ServerFeatures {
  const exports = serverPackage as Record<string, unknown>;
  const marker = exports.HOSTED_FEATURES;
  if (Array.isArray(marker) && marker.every((id) => typeof id === "string")) {
    const ids = new Set(marker as string[]);
    return {
      from: "marker",
      // A server with the marker hosts modules, whatever ids it lists.
      has: (feature) => (feature === "hosted-modules" ? typeof exports.wasmModule === "function" : ids.has(feature)),
    };
  }
  return {
    from: "probe",
    has: (feature) => FEATURE_PROBES[feature].every((name) => typeof exports[name] === "function"),
  };
}

/** A feature a session needs, and the first thing in the project that needs it. */
export interface FeatureNeed {
  feature: HostedFeature;
  /** `Pricing of @acme/checkout`, `wasm.modules.Tally`, … */
  neededBy: string;
  /** The hypen.json field that brings the need. */
  field: string;
}

/**
 * The server features the given hosted modules and package components need.
 * Reads each component's imports (nothing is executed) to tell a module
 * that uses deferred HTTP from one that merely holds the grant.
 */
export function requiredServerFeatures(
  modules: readonly PrebuiltModule[],
  components: ReadonlyArray<{ packageName: string; from: string }>,
  /** Where the grants of hand-declared modules (`wasm.modules.<Name>`) live. */
  config?: Pick<WasmConfig, "modules">
): FeatureNeed[] {
  const needs = new Map<HostedFeature, FeatureNeed>();
  const need = (feature: HostedFeature, neededBy: string, field: string): void => {
    if (!needs.has(feature)) needs.set(feature, { feature, neededBy, field });
  };
  for (const module of modules) {
    const who = module.package !== undefined ? `${module.package.name} of ${module.package.from}` : module.name;
    need("hosted-modules", who, module.field);
    if (module.package !== undefined) need("packages", who, module.field);
    if (Object.keys(module.grants?.aliases ?? {}).length > 0 || (module.package !== undefined && module.package.name !== module.name)) {
      need("aliases", who, module.field);
    }
    let imports: string[] | null = null;
    try {
      imports = readComponentImports(readFileSync(module.componentPath));
    } catch {
      // A missing file is reported by whoever resolved the module.
    }
    if (imports !== null && linkRequirements(imports).http === "hypen:http/deferred") need("deferred-http", who, module.field);
    const hosts = module.grants?.httpHosts ?? config?.modules.get(module.name)?.httpHosts ?? [];
    if (hosts.length > 0) need("http-hosts", who, module.field);
  }
  const first = components[0];
  if (first !== undefined) need("packages", `${first.packageName} of ${first.from}`, "wasm.packages");
  return [...needs.values()];
}

function versionOf(packageRoot: string | null): string | undefined {
  if (packageRoot === null) return undefined;
  try {
    const version: unknown = (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** This CLI's own version (`undefined` when its package.json cannot be found). */
export function cliVersion(): string | undefined {
  return versionOf(findPackageRoot(dirname(fileURLToPath(import.meta.url)), "@hypen-space/cli"));
}

/**
 * The version of the `@hypen-space/server` that `importFromProject` loads
 * for `projectRoot`: the project's own, else the CLI's copy.
 */
export function projectServerVersion(projectRoot: string): { version: string | undefined; own: boolean } {
  const fromProject = resolveFromProject("@hypen-space/server", projectRoot);
  if (fromProject !== null && existsSync(fromProject)) {
    return { version: versionOf(findPackageRoot(dirname(fromProject), "@hypen-space/server")), own: true };
  }
  const fromCli = resolveFromProject("@hypen-space/server", dirname(fileURLToPath(import.meta.url)));
  return { version: fromCli !== null ? versionOf(findPackageRoot(dirname(fromCli), "@hypen-space/server")) : undefined, own: false };
}

export interface ServerCompatOptions {
  serverPackage: object;
  needs: readonly FeatureNeed[];
  /** The version of that server, when known. */
  serverVersion?: string;
  /**
   * The server version this CLI needs. Default: the CLI's own version —
   * `@hypen-space/cli` and `@hypen-space/server` are released together, and
   * `hypen init` pins them to the same one.
   */
  requiredVersion?: string;
}

/**
 * Refuse, up front, a server that lacks a feature the session needs.
 *
 * @throws {BuildError} `SERVER_OUTDATED`: "update @hypen-space/server
 *   (project has X; this CLI needs ≥ Y for <feature>)".
 */
export function assertServerSupports(options: ServerCompatOptions): void {
  const features = serverFeatures(options.serverPackage);
  const missing = options.needs.filter((need) => !features.has(need.feature));
  const first = missing[0];
  if (first === undefined) return;
  const required = options.requiredVersion ?? cliVersion();
  const has = options.serverVersion !== undefined ? `project has ${options.serverVersion}` : "the project's version could not be read";
  const needs = required !== undefined ? `this CLI needs ≥ ${required}` : "this CLI needs a newer one";
  const what = missing.map((need) => FEATURE_WORDS[need.feature]).join(", ");
  throw new BuildError(`Update @hypen-space/server (${has}; ${needs} for ${what}).`, {
    code: "SERVER_OUTDATED",
    file: "hypen.json",
    field: first.field,
    detail: missing.map((need) => `needs:   ${FEATURE_WORDS[need.feature]} — used by ${need.neededBy}`),
    hint:
      (required !== undefined
        ? `bun add @hypen-space/server@^${required} (and keep @hypen-space/core, @hypen-space/module-host and @hypen-space/cli on the same version)`
        : "update @hypen-space/server, @hypen-space/core and @hypen-space/module-host to the version of this CLI") +
      (options.serverVersion !== undefined && required !== undefined && options.serverVersion === required
        ? " — the installed copy reports that version but lacks the feature: reinstall it (a stale build or a linked checkout that was not rebuilt)"
        : ""),
  });
}

/**
 * The feature ids the given `@hypen-space/server` lists in `HOSTED_FEATURES`
 * (empty for a server from before the marker). For an optional behaviour the
 * CLI uses when it is there and goes without otherwise — unlike
 * {@link assertServerSupports}, which refuses a server that lacks a feature.
 */
export function serverFeatureIds(serverPackage: object): ReadonlySet<string> {
  const marker = (serverPackage as Record<string, unknown>).HOSTED_FEATURES;
  return Array.isArray(marker) ? new Set(marker.filter((id): id is string => typeof id === "string")) : new Set();
}

/**
 * Let a DEVELOPMENT server's clients write module state (`updateState`:
 * Studio's state editor and time travel). Safe only on the local dev tools
 * the CLI starts — `hypen dev`, `hypen test`, `hypen run --studio`, Studio's
 * engine — where the developer is the client; never on a server `hypen
 * build` or `hypen init` produces. A server from before the switch applies
 * every `updateState` anyway, so there is nothing to turn on.
 */
export function allowDevClientStateUpdates<S>(server: S): S {
  const s = server as { allowClientStateUpdates?: (allow?: boolean) => unknown };
  if (typeof s.allowClientStateUpdates === "function") s.allowClientStateUpdates();
  return server;
}

/**
 * {@link serverFeatureIds} of the `@hypen-space/server` the project at
 * `projectRoot` would load (its own, else the CLI's). Empty when it cannot
 * be loaded.
 */
export async function projectServerFeatureIds(projectRoot: string): Promise<ReadonlySet<string>> {
  try {
    const server = await importFromProject("@hypen-space/server", () => import("@hypen-space/server"), projectRoot);
    return serverFeatureIds(server as object);
  } catch {
    return new Set();
  }
}
