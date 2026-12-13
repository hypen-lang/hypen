/**
 * Every failure this package raises is a `HypenEffectError`, so a module's
 * `onError` (or a global "error" listener) can tell adapter problems apart by
 * `code` without parsing messages.
 */
import { HypenError } from "@hypen-space/core";

export type HypenEffectErrorCode =
  /** A template refers to something the component does not have. */
  | "EFFECT_TEMPLATE"
  /** `make` was given options that cannot work together. */
  | "EFFECT_DEFINITION"
  /** An action's payload did not decode to its Message. */
  | "EFFECT_PAYLOAD"
  /** A `.bind(@state.x)` has no `bind` entry to turn it into a Message. */
  | "EFFECT_BIND"
  /** The component could not be mounted (a Layer failed, or `init` threw). */
  | "EFFECT_MOUNT"
  /** `update`, a Command or a Subscription died and the component stopped. */
  | "EFFECT_CRASH"
  /** Saved state did not decode to the Model; the component started fresh. */
  | "EFFECT_RESTORE"
  /** The Model could not be written to Hypen state as JSON. */
  | "EFFECT_MODEL";

export class HypenEffectError extends HypenError {
  override readonly code: HypenEffectErrorCode;

  constructor(
    code: HypenEffectErrorCode,
    message: string,
    options?: { context?: Record<string, unknown>; cause?: unknown }
  ) {
    super(code, message, {
      ...(options?.context ? { context: options.context } : {}),
      ...(options?.cause instanceof Error ? { cause: options.cause } : {}),
    });
    this.name = "HypenEffectError";
    this.code = code;
  }
}

/** Closest candidate by edit distance, for "did you mean" hints. */
export function closest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const candidate of candidates) {
    const d = distance(name.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!;
      row[j] = Math.min(
        row[j]! + 1,
        row[j - 1]! + 1,
        previous + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      previous = current;
    }
  }
  return row[b.length]!;
}

export function hint(name: string, candidates: Iterable<string>): string {
  const all = [...candidates];
  const near = closest(name, all);
  if (near) return ` Did you mean "${near}"?`;
  if (all.length === 0) return "";
  return ` Known: ${all.slice(0, 12).join(", ")}${all.length > 12 ? ", …" : ""}.`;
}
