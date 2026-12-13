/**
 * @hypen-space/effect — Hypen as an Effect UI host.
 *
 * ```ts
 * import { Hypen } from "@hypen-space/effect"
 *
 * export default Hypen.component(CounterLogic).make({
 *   view: ({ h, state, actions }) => h`
 *     Column {
 *       Text("Count: ${state.count}")
 *       Button { Text("+") }.onClick(${actions.ClickedIncrement})
 *     }`
 * })
 * ```
 */
export * as Hypen from "./Hypen.js";
export { HypenContext } from "./Hypen.js";
export type { AnyCommand, EventPayload, HypenEffectModule, MakeOptions, PinMove, SortMove, ViewArgs } from "./Hypen.js";
export { HypenEffectError, type HypenEffectErrorCode } from "./errors.js";
export type { ActionCall, ActionRef, Actions, Interpolation, Ref, Refs, Tag, Template } from "./template.js";
