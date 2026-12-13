/**
 * Hosted modules for server-entry projects (hypen.json `"entry"` is a
 * script).
 *
 * There the user's script builds the `RemoteServer`, so `hypen dev` cannot
 * register the modules hypen.json declares (`wasm.packages`,
 * `wasm.modules.<Name>.component`) itself. Instead of ignoring them, it
 * resolves them exactly as it does for a components project — source
 * packages built, manifests verified, lock and drift checked, names
 * namespaced, templates rewritten — and hands the result to the script:
 *
 * - the resolved declarations are written to `<project>/.hypen/hosted.json`
 *   (the {@link HostedManifest});
 * - the script's process gets `HYPEN_HOSTED_MANIFEST` = that file's path;
 * - the dev banner (and `hypen add`) print the lines to put in the script.
 *
 * Every entry of `modules` is, verbatim, the options object of
 * `wasmModule()` in `@hypen-space/server`, and `components` is what
 * `RemoteServer.components()` takes — so the manifest is consumed with the
 * server's existing API and no helper is required.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { BuildError, formatBuildError } from "./build-error.js";
import { buildSourcePackage, type BuiltSource } from "./wasm/build.js";
import { parseWasmConfig, type WasmConfig } from "./wasm/config.js";
import { resolveHosted, type ResolvedHosted } from "./wasm/packages.js";
import type { PrebuiltModule } from "./wasm/types.js";

/** The environment variable the server script reads the manifest's path from. */
export const HOSTED_MANIFEST_ENV = "HYPEN_HOSTED_MANIFEST";
/** Where `hypen dev` writes it, relative to the project. */
export const HOSTED_MANIFEST_FILE = join(".hypen", "hosted.json");
export const HOSTED_MANIFEST_VERSION = 1;

/** One hosted module: the options of `wasmModule()` (absolute paths). */
export interface HostedManifestModule {
  /** The name it is installed under (namespaced for a package's internal module). */
  name: string;
  /** Its name in its package, when that differs — what diagnostics say. */
  label?: string;
  /** Absolute path of the `.wasm` Component. */
  component: string;
  /** The template's source (a package module: rewritten to its installed names)… */
  ui?: string;
  /** …or the absolute path of the `.hypen` file (a hand-declared module). */
  template?: string;
  grants: {
    reads: string[];
    dispatches: string[];
    storage: string[];
    http: boolean;
    httpHosts?: string[];
    aliases?: Record<string, string>;
  };
  /** Where it is declared / where its grants are edited, for the server's error messages. */
  declaredAt: string;
  grantsAt: string;
}

/** `hypen dev`'s resolved view of hypen.json's hosted declarations. */
export interface HostedManifest {
  hypenHosted: typeof HOSTED_MANIFEST_VERSION;
  /** The project the paths were resolved in. */
  projectDir: string;
  /** For `RemoteServer.wasmModules(modules.map((m) => wasmModule(m)))`. */
  modules: HostedManifestModule[];
  /** Template-only components packages bring, for `RemoteServer.components(components)`. */
  components: Array<{ name: string; template: string }>;
  /** What the entries above came from (information only). */
  packages: Array<{
    /** The `wasm.packages` key. */
    from: string;
    name: string;
    version: string;
    origin: "installed" | "source" | "fallback";
    /** The names the app's templates may use. */
    exports: string[];
  }>;
}

function manifestModule(module: PrebuiltModule, config: WasmConfig): HostedManifestModule {
  const grants = module.grants ?? config.modules.get(module.name);
  const aliases = module.grants?.aliases ?? {};
  const at = `hypen.json ${module.field}`;
  return {
    name: module.name,
    ...(module.package !== undefined && module.package.name !== module.name ? { label: module.package.name } : {}),
    component: module.componentPath,
    // Same choice as the dev server (`DevPrebuiltModules.define`).
    ...(module.package !== undefined && module.template !== undefined
      ? { ui: module.template }
      : module.templatePath !== undefined
        ? { template: module.templatePath }
        : {}),
    grants: {
      reads: [...(grants?.reads ?? [])],
      dispatches: [...(grants?.dispatches ?? [])],
      storage: [...(grants?.storage ?? [])],
      http: grants?.http ?? false,
      ...(grants?.httpHosts?.length ? { httpHosts: [...grants.httpHosts] } : {}),
      ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
    },
    declaredAt: at,
    grantsAt: module.grants?.editAt ?? at,
  };
}

/** The manifest for an already-resolved set of hosted modules. */
export function hostedManifestOf(hosted: ResolvedHosted, config: WasmConfig, projectDir: string): HostedManifest {
  return {
    hypenHosted: HOSTED_MANIFEST_VERSION,
    projectDir: resolve(projectDir),
    modules: hosted.modules.map((module) => manifestModule(module, config)),
    components: hosted.components.map((c) => ({ name: c.name, template: c.template })),
    packages: hosted.packages.map((use) => ({
      from: use.declaration.from,
      name: use.pkg.manifest.name,
      version: use.pkg.manifest.version,
      origin: use.origin,
      exports: use.exports,
    })),
  };
}

export interface ResolvedHostedManifest {
  manifest: HostedManifest;
  /** Things worth saying once: fallbacks used, harmless unrecorded updates. */
  notes: string[];
  /** Source packages that did not build: they are missing from the manifest. */
  failed: Array<{ from: string; error: unknown }>;
}

/**
 * Resolve everything hypen.json's `wasm` section hosts for the project at
 * `projectDir`, building `source` packages first (a package that fails to
 * build is reported in `failed` and left out, as in `hypen dev`).
 *
 * @returns `null` when hypen.json declares no hosted modules.
 * @throws {BuildError} for a malformed `wasm` section or a package that
 *   cannot be used (unreviewed, drifted, missing files, collisions, …).
 */
export async function resolveHostedManifest(
  projectDir: string,
  wasm: unknown,
  options: { log?: (line: string) => void } = {}
): Promise<ResolvedHostedManifest | null> {
  const config = parseWasmConfig(wasm);
  const declared = config.packages.size > 0 || [...config.modules.values()].some((m) => m.prebuilt !== undefined);
  if (!declared) return null;
  const built = new Map<string, BuiltSource>();
  const notes: string[] = [];
  const failed: ResolvedHostedManifest["failed"] = [];
  for (const decl of config.packages.values()) {
    if (!decl.source) continue;
    try {
      const source = await buildSourcePackage(decl, projectDir, { log: options.log });
      if (source.notice) notes.push(source.notice);
      built.set(decl.from, source);
    } catch (error) {
      failed.push({ from: decl.from, error });
    }
  }
  // No components directory: the app's modules are registered in code, so
  // collisions with them are the server's to report at startup.
  const hosted = resolveHosted(config, projectDir, { built });
  notes.push(...hosted.notes);
  return { manifest: hostedManifestOf(hosted, config, projectDir), notes, failed };
}

/** Write the manifest (atomically) under the project; returns its absolute path. */
export function writeHostedManifest(projectDir: string, manifest: HostedManifest): string {
  const file = resolve(projectDir, HOSTED_MANIFEST_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + "\n");
    renameSync(temp, file);
  } catch (cause) {
    rmSync(temp, { force: true });
    throw new BuildError(`Cannot write ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      code: "CONFIG_NOT_WRITABLE",
      file,
      hint: "check the permissions of the project's .hypen directory",
      cause,
    });
  }
  return file;
}

/**
 * The lines to put in a server script so it hosts what hypen.json declares,
 * for an `@hypen-space/server` without `loadHostedManifest()` (`wasmModule`,
 * `wasmModules`, `components` only); `server` is the script's `RemoteServer`.
 */
export const HOSTED_SNIPPET: readonly string[] = [
  `import { readFileSync } from "node:fs";`,
  `import { wasmModule } from "@hypen-space/server";`,
  ``,
  `// Hosted (WASM) modules declared in hypen.json — resolved by \`hypen dev\`.`,
  `const hosted = process.env.${HOSTED_MANIFEST_ENV}`,
  `  ? JSON.parse(readFileSync(process.env.${HOSTED_MANIFEST_ENV}, "utf8"))`,
  `  : { modules: [], components: [] };`,
  `server.wasmModules(hosted.modules.map((m) => wasmModule(m))).components(hosted.components);`,
];

/**
 * The same, for an `@hypen-space/server` with the `"hosted-manifest"`
 * feature: `loadHostedManifest()` reads the variable (empty lists without it).
 */
export const HOSTED_SNIPPET_SHORT: readonly string[] = [
  `import { loadHostedManifest } from "@hypen-space/server";`,
  ``,
  `// Hosted (WASM) modules declared in hypen.json — resolved by \`hypen dev\`.`,
  `const hosted = loadHostedManifest();`,
  `server.wasmModules(hosted.modules).components(hosted.components);`,
];

/** The snippet for a project whose server has the given `HOSTED_FEATURES` ids. */
export function hostedSnippet(serverFeatures: ReadonlySet<string>): readonly string[] {
  return serverFeatures.has("hosted-manifest") ? HOSTED_SNIPPET_SHORT : HOSTED_SNIPPET;
}

/** Whether the script at `entryPath` already reads the manifest (or wires hosted modules itself). */
export function entryConsumesHosted(entryPath: string): "manifest" | "by-hand" | "no" {
  let source: string;
  try {
    source = readFileSync(entryPath, "utf8");
  } catch {
    return "no";
  }
  if (source.includes(HOSTED_MANIFEST_ENV) || /\bloadHostedManifest\b/.test(source)) return "manifest";
  if (/\b(loadWasmPackage|loadWasmModules|wasmModule)\s*\(/.test(source)) return "by-hand";
  return "no";
}

/**
 * What to tell the author of a server-entry project about its hosted
 * declarations: plain lines (no colour), the snippet included when the
 * entry does not consume the manifest yet.
 */
export function hostedInstructions(options: {
  /** The entry script, as written in hypen.json. */
  entry: string;
  consumes: "manifest" | "by-hand" | "no";
  /** The modules / packages concerned, for the first line. */
  what: string;
  /**
   * The `HOSTED_FEATURES` ids of the project's `@hypen-space/server`
   * (`projectServerFeatureIds`): with `"hosted-manifest"` the snippet is the
   * `loadHostedManifest()` one. Default: none (the long form).
   */
  serverFeatures?: ReadonlySet<string>;
}): string[] {
  const { entry, consumes, what } = options;
  const snippet = hostedSnippet(options.serverFeatures ?? new Set());
  if (consumes === "manifest") return [`Hosted: ${what} → ${HOSTED_MANIFEST_ENV} (read by ${entry})`];
  const lines =
    consumes === "by-hand"
      ? [
          `hypen.json declares hosted modules (${what}), and ${entry} registers hosted modules by hand.`,
          `hypen.json is NOT applied to a server script automatically: keep the two in step yourself, or replace the`,
          `hand-written calls with what \`hypen dev\` resolved from hypen.json (${HOSTED_MANIFEST_ENV}):`,
        ]
      : [
          `hypen.json declares hosted modules (${what}), but this is a server-entry project: ${entry} builds`,
          `the server, so they are NOT loaded until it registers them. \`hypen dev\` resolves them (grants, lock,`,
          `source builds) and passes the result in ${HOSTED_MANIFEST_ENV}; add this to ${entry}, before listen():`,
        ];
  return [
    ...lines,
    "",
    ...snippet.map((line) => `    ${line}`),
    "",
    `Outside \`hypen dev\` (production) the variable is not set: point it at a manifest you ship, or call`,
    `loadWasmPackage("<package>", { grants }) there — see the docs: tooling/cli#server-entry-projects.`,
  ];
}

/** `what` for {@link hostedInstructions}: package keys and hand-declared module names. */
export function describeHosted(manifest: HostedManifest): string {
  const packaged = new Set(manifest.packages.map((p) => p.from));
  const byHand = manifest.modules.filter((m) => m.declaredAt.includes("wasm.modules.")).map((m) => m.name);
  return [...packaged, ...byHand].join(", ") || "none";
}

/** Render the errors of source packages that did not build. */
export function formatFailedSources(failed: ResolvedHostedManifest["failed"]): string[] {
  const lines: string[] = [];
  for (const { from, error } of failed) {
    lines.push(`${from} was not built — its modules are missing from this session:`);
    if (error instanceof BuildError) lines.push(...formatBuildError(error).split("\n"));
    else lines.push(`  ${error instanceof Error ? error.message : String(error)}`);
  }
  return lines;
}
