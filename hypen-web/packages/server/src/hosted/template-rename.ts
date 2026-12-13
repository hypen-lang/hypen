/**
 * Renaming the components a `.hypen` template refers to, with the engine's
 * own parser (`renameTemplateComponents` of the wasm build): component tags
 * and the template's `module X` / `component X` declaration are renamed;
 * strings, comments, bindings and argument values are never touched.
 *
 * This is how a package's templates are made to say `AcmeCheckout__Cart {}`
 * where their author wrote `Cart {}` (see "names" in `module-package.ts`).
 */

import * as wasm from "../../wasm-node/hypen_engine.js";
import { HostedModuleSetupError } from "./errors.js";

type RenameFn = (source: string, renamesJson: string) => string;

/**
 * `template` with every component named by a key of `renames` renamed to
 * its value. Returns `template` itself when nothing in it is renamed.
 *
 * @throws {HostedModuleSetupError} `TEMPLATE_INVALID` when the template does
 *   not parse or a new name is not a component name; `ENGINE_UNSUPPORTED`
 *   when the engine build predates the helper.
 */
export function renameTemplateComponents(
  template: string,
  renames: Readonly<Record<string, string>>,
  where: { module?: string; file?: string } = {}
): string {
  if (Object.keys(renames).length === 0) return template;
  const rename = (wasm as unknown as { renameTemplateComponents?: RenameFn }).renameTemplateComponents;
  if (typeof rename !== "function") {
    throw new HostedModuleSetupError(
      "This engine build cannot rename template components (it predates namespaced module packages).",
      { code: "ENGINE_UNSUPPORTED", ...where, hint: "update @hypen-space/server" }
    );
  }
  try {
    return rename(template, JSON.stringify(renames));
  } catch (cause) {
    const message =
      cause !== null && typeof cause === "object" && "message" in cause
        ? String((cause as { message: unknown }).message)
        : String(cause);
    throw new HostedModuleSetupError(
      `The template${where.module ? ` of "${where.module}"` : ""} could not be installed under the package's names: ${message}`,
      {
        code: "TEMPLATE_INVALID",
        ...where,
        hint: "the package's template is not valid Hypen: rebuild the package (`hypen build --target wasm`) — its build checks templates",
        cause,
      }
    );
  }
}

type ListFn = (source: string) => unknown;

/**
 * The component tags a `.hypen` template uses, in document order, each
 * once — read with the engine's own parser (`listTemplateComponents` of the
 * wasm build), so strings, comments and bindings are never mistaken for
 * tags. Built-in elements and control flow (`Column`, `ForEach`, …) are
 * listed too; the template's own `module X` / `component X` declaration is
 * not.
 *
 * @throws {HostedModuleSetupError} `ENGINE_UNSUPPORTED` when the engine
 *   build predates the helper (callers with their own scanner fall back on
 *   it); `TEMPLATE_INVALID` when the template does not parse.
 */
export function listTemplateComponents(source: string, where: { module?: string; file?: string } = {}): string[] {
  const list = (wasm as unknown as { listTemplateComponents?: ListFn }).listTemplateComponents;
  if (typeof list !== "function") {
    throw new HostedModuleSetupError(
      "This engine build cannot list a template's components (it predates `listTemplateComponents`).",
      { code: "ENGINE_UNSUPPORTED", ...where, hint: "update @hypen-space/server" }
    );
  }
  let names: unknown;
  try {
    names = list(source);
  } catch (cause) {
    const message =
      cause !== null && typeof cause === "object" && "message" in cause
        ? String((cause as { message: unknown }).message)
        : String(cause);
    throw new HostedModuleSetupError(
      `The template${where.module ? ` of "${where.module}"` : ""} could not be read: ${message}`,
      { code: "TEMPLATE_INVALID", ...where, hint: "fix the template: it is not valid Hypen", cause }
    );
  }
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
}
