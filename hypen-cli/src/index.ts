/**
 * @hypen-space/cli
 *
 * CLI tools for creating and managing Hypen applications.
 * Works with both Bun and Node.js runtimes.
 *
 * Entry points of the package:
 *
 * - `@hypen-space/cli` (this file) — the dev server and the production
 *   build `hypen dev` / `hypen build` run;
 * - `@hypen-space/cli/dev` — the dev server alone;
 * - `@hypen-space/cli/build-wasm` — `hypen build --target wasm` and the
 *   module-package commands as a library: `buildWasm`, `addPackage`,
 *   `removePackage`, `listPackages`, `packProject`, `resolveHosted`, the
 *   `hypen-modules.json` / `hypen.lock.json` model, and `BuildError` with
 *   its stable codes. Kept out of this entry so importing the dev server
 *   does not load the wasm toolchain code.
 */

// Unified API (auto-detects runtime)
export { dev, build, hypen } from "./dev.js";
export type { DevOptions, BuildOptions, BuildResult } from "./dev.js";
/** Thrown by `build` (and everything under `/build-wasm`): `code`, `file`, `field`, `hint`. */
export { BuildError } from "./build.js";

// Direct access to runtime-specific implementations. Note: their `build`
// exports are the legacy browser-SPA build and are deprecated — use the
// top-level `build` above (what `hypen build` runs).
export * as bun from "./dev-bun.js";
export * as node from "./dev-node.js";
