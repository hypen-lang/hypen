/**
 * Typed Hypen templates.
 *
 * A view written with the `h` tag cannot misspell a Model field or a Message
 * tag (both are property accesses TypeScript checks) and cannot pick the
 * wrong binding syntax: the tag knows whether an interpolation sits inside a
 * string literal and writes `@{state.x}` there and `@state.x` everywhere
 * else.
 *
 * Templates that arrive as plain strings (a `.hypen` file, a string literal)
 * get the same checks at definition time from {@link checkTemplate}.
 */
import { HypenEffectError, hint } from "./errors.js";

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

const RefId = Symbol.for("@hypen-space/effect/Ref");
const ActionId = Symbol.for("@hypen-space/effect/Action");
const TemplateId = Symbol.for("@hypen-space/effect/Template");

declare const RefType: unique symbol;

/** A reference to a state (or list item) value of type `T`. */
export interface Ref<out T> {
  // Required, so a plain value (whose `toString` would otherwise make it
  // look like a Ref) is never accepted where a reference is meant.
  readonly [RefType]: () => T;
  /** The reference as Hypen source, e.g. `@state.user.name`. */
  toString(): string;
}

/** `state` / `item` as the view sees them: every field is a {@link Ref}. */
export type Refs<T> = Ref<T> &
  (T extends ReadonlyArray<infer E>
    ? { readonly [index: number]: Refs<E> }
    : T extends object
      ? { readonly [K in keyof T & string]-?: Refs<T[K]> }
      : unknown);

/** @internal */
export interface RefData {
  readonly root: string;
  readonly path: ReadonlyArray<string>;
  /** For a list item's reference: the state path of the list it is a row of. */
  readonly list?: ReadonlyArray<string> | undefined;
}

/** @internal */
export function refData(u: unknown): RefData | undefined {
  return u !== null && (typeof u === "object" || typeof u === "function")
    ? ((u as Record<symbol, unknown>)[RefId] as RefData | undefined)
    : undefined;
}

export function isRef(u: unknown): u is Ref<unknown> {
  return refData(u) !== undefined;
}

function dotted(data: RefData): string {
  return [data.root, ...data.path].join(".");
}

/** @internal */
export function makeRefs<T>(
  root: string,
  path: ReadonlyArray<string> = [],
  list?: ReadonlyArray<string>
): Refs<T> {
  const data: RefData = { root, path, list };
  return new Proxy(Object.create(null) as object, {
    get(_, prop) {
      if (prop === RefId) return data;
      if (prop === "toString" || prop === Symbol.toPrimitive) return () => `@${dotted(data)}`;
      if (typeof prop === "symbol") return undefined;
      return makeRefs(root, [...path, prop], list);
    },
    has: (_, prop) => prop === RefId,
  }) as Refs<T>;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * An argument of an action written in a view: the field's value, or a
 * reference to state that holds one.
 */
export type ActionArgs<Fields> = {
  readonly [K in keyof Fields]: Fields[K] | Ref<Fields[K]>;
};

/** A Message tag as an action: interpolate it, or call it to fix its fields. */
export interface ActionRef<Fields> {
  /**
   * The action with its Message fields given here, as values or references:
   * `actions.RemovedTask({ id: item.id })`. Fields left out are read from the
   * event that fires the action (an Input's `value`, for instance).
   */
  (args: Partial<ActionArgs<Fields>>): ActionCall;
  toString(): string;
}

export interface ActionCall {
  toString(): string;
}

type FieldsOf<M> = { readonly [K in keyof M as K extends "_tag" ? never : K]: M[K] };

/** `actions` as the view sees it: one {@link ActionRef} per Message tag. */
export type Actions<Msg> = {
  readonly [Tag in Msg extends { readonly _tag: infer T extends string } ? T : never]: ActionRef<
    FieldsOf<Extract<Msg, { readonly _tag: Tag }>>
  >;
};

interface ActionData {
  readonly tag: string;
  readonly args: Readonly<Record<string, unknown>> | undefined;
}

function actionData(u: unknown): ActionData | undefined {
  return u !== null && (typeof u === "object" || typeof u === "function")
    ? ((u as Record<symbol, unknown>)[ActionId] as ActionData | undefined)
    : undefined;
}

/**
 * How a literal action argument becomes the JSON the Message Schema decodes:
 * given by the component so `actions.Set({ at: new Date() })` writes what the
 * field's Schema encodes to.
 * @internal
 */
export type EncodeArg = (tag: string, field: string, value: unknown) => unknown;

function renderAction(data: ActionData, encode: EncodeArg): string {
  let out = `@actions.${data.tag}`;
  for (const [field, value] of Object.entries(data.args ?? {})) {
    if (value === undefined) continue;
    const ref = refData(value);
    out += `, ${field}: ${ref ? `@${dotted(ref)}` : literal(encode(data.tag, field, value))}`;
  }
  return out;
}

/** @internal */
export function makeActions<Msg>(
  tags: ReadonlyArray<string>,
  encode: EncodeArg
): Actions<Msg> {
  const actions: Record<string, unknown> = {};
  for (const tag of tags) {
    const brand = (target: object, data: ActionData) => {
      Object.defineProperty(target, ActionId, { value: data });
      Object.defineProperty(target, "toString", {
        value: () => renderAction(data, encode),
      });
      return target;
    };
    actions[tag] = brand(
      (args: Record<string, unknown>) => brand({}, { tag, args }),
      { tag, args: undefined }
    );
  }
  return new Proxy(actions, {
    get(target, prop) {
      if (typeof prop === "symbol" || prop in target) return target[prop as string];
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        `actions.${prop} is not a Message of this component.${hint(prop, tags)}`
      );
    },
  }) as Actions<Msg>;
}

// ---------------------------------------------------------------------------
// The tag
// ---------------------------------------------------------------------------

/** Hypen source built with the `h` tag. Nest one inside another freely. */
export interface Template {
  readonly [TemplateId]: true;
  readonly source: string;
  toString(): string;
}

export function isTemplate(u: unknown): u is Template {
  return typeof u === "object" && u !== null && (u as Record<symbol, unknown>)[TemplateId] === true;
}

function template(source: string): Template {
  return { [TemplateId]: true, source, toString: () => source };
}

/** A value written as a Hypen literal. */
function literal(value: unknown): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      if (Number.isFinite(value)) return String(value);
      break;
    case "boolean":
      return String(value);
    case "object":
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
      if (Object.getPrototypeOf(value) === Object.prototype) {
        return `{${Object.entries(value)
          .map(([k, v]) => `${k}: ${literal(v)}`)
          .join(", ")}}`;
      }
  }
  throw new HypenEffectError(
    "EFFECT_TEMPLATE",
    `Cannot write ${describe(value)} into a template. Templates take strings, finite numbers, booleans, lists and plain objects; pass anything else through the Model.`
  );
}

function describe(value: unknown): string {
  if (typeof value === "function") return "a function";
  if (typeof value === "object" && value !== null) {
    return `a ${Object.getPrototypeOf(value)?.constructor?.name ?? "object"}`;
  }
  return String(value);
}

/** Where the lexer is: in code, in a string literal, or in a comment. */
interface Lex {
  /** The quote that opened the string literal we are in, if any. */
  quote: string | null;
  /** How many block comments deep; they nest. */
  block: number;
  /** In a line comment. */
  line: boolean;
}

const start = (): Lex => ({ quote: null, block: 0, line: false });

/**
 * Advances the lexer over `text`, calling `emit` for each character with
 * what it is. Comments (line, and nested block) and string literals are told
 * apart, so an apostrophe in a comment doesn't open a string and a `//` in a
 * string doesn't open a comment.
 */
function lex(
  text: string,
  at: Lex,
  emit?: (char: string, kind: "code" | "string" | "comment", index: number) => void
): void {
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (at.line) {
      if (c === "\n") {
        at.line = false;
        emit?.(c, "code", i);
      } else emit?.(c, "comment", i);
    } else if (at.block > 0) {
      if (c === "/" && next === "*") {
        at.block++;
        emit?.(c, "comment", i);
        emit?.(next, "comment", ++i);
      } else if (c === "*" && next === "/") {
        at.block--;
        emit?.(c, "comment", i);
        emit?.(next, "comment", ++i);
      } else emit?.(c, "comment", i);
    } else if (at.quote !== null) {
      emit?.(c, "string", i);
      if (c === "\\" && next !== undefined) emit?.(next, "string", ++i);
      else if (c === at.quote) at.quote = null;
    } else if (c === '"' || c === "'") {
      at.quote = c;
      emit?.(c, "string", i);
    } else if (c === "/" && next === "/") {
      at.line = true;
      emit?.(c, "comment", i);
    } else if (c === "/" && next === "*") {
      at.block = 1;
      emit?.(c, "comment", i);
      emit?.(next, "comment", ++i);
    } else emit?.(c, "code", i);
  }
}

/** Text placed inside a string literal delimited by `quote`. */
function escapeText(text: string, quote: string): string {
  return text.replace(/\\/g, "\\\\").replaceAll(quote, `\\${quote}`).replace(/\n/g, "\\n");
}

/** What a view may interpolate. */
export type Interpolation =
  | Ref<unknown>
  | ActionRef<any>
  | ActionCall
  | Template
  | string
  | number
  | boolean
  | null
  | undefined
  | ReadonlyArray<Interpolation>
  | { readonly [key: string]: Interpolation };

export type Tag = (strings: TemplateStringsArray, ...values: ReadonlyArray<Interpolation>) => Template;

/** @internal */
export function makeTag(encode: EncodeArg): Tag {
  return (strings, ...values) => {
    let out = strings[0]!;
    const at = start();
    lex(out, at);
    for (let i = 0; i < values.length; i++) {
      out += render(values[i], at.quote, encode);
      const next = strings[i + 1]!;
      out += next;
      lex(next, at);
    }
    return template(out);
  };
}

function render(value: unknown, quote: string | null, encode: EncodeArg): string {
  // Nothing to show: `${cond && h`...`}` reads like JSX.
  if (value === null || value === undefined || value === false) {
    if (quote !== null || value === false) return "";
    return value === null ? "null" : "";
  }
  const ref = refData(value);
  if (ref) return quote !== null ? `@{${dotted(ref)}}` : `@${dotted(ref)}`;
  const action = actionData(value);
  if (action) {
    if (quote !== null) {
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        `actions.${action.tag} is interpolated inside a string literal. Write it bare, as in .onClick(\${actions.${action.tag}}).`
      );
    }
    return String(value);
  }
  if (isTemplate(value)) {
    if (quote !== null) {
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        "A nested template is interpolated inside a string literal. Close the string first."
      );
    }
    return value.source;
  }
  if (quote !== null) {
    if (typeof value === "object") {
      throw new HypenEffectError(
        "EFFECT_TEMPLATE",
        `Cannot write ${describe(value)} inside a string literal.`
      );
    }
    return escapeText(String(value), quote);
  }
  // A list of templates is a run of children; any other list is a literal.
  if (Array.isArray(value) && value.length > 0 && value.every((v) => isTemplate(v) || v === false || v == null)) {
    return value.filter(isTemplate).map((t) => t.source).join("\n");
  }
  return literal(value);
}

// ---------------------------------------------------------------------------
// Checking a finished template
// ---------------------------------------------------------------------------

/** A Schema-like node {@link checkTemplate} can walk: structs expose `fields`. */
export interface Shape {
  readonly fields?: Readonly<Record<string, Shape>> | undefined;
}

export interface TemplateFacts {
  /** Every `@actions.X` the template dispatches. */
  readonly actions: ReadonlySet<string>;
  /** Every state path a `.bind(...)` writes. */
  readonly binds: ReadonlySet<string>;
}

/**
 * Two views of a template, both the source's length so indexes agree:
 * `text` without comments, and `code` without comments and without what is
 * inside string literals, except a literal that is exactly an action
 * (`Button("@actions.signIn")` dispatches; `Text("see @actions.x")` is text).
 */
function views(source: string): { readonly text: string; readonly code: string } {
  const text = Array.from({ length: source.length }, () => " ");
  const code = [...text];
  let opened = -1;
  let escaped = false;
  lex(source, start(), (char, kind, index) => {
    if (char === "\n") text[index] = code[index] = "\n";
    if (kind === "comment") return;
    text[index] = char;
    if (kind === "code") code[index] = char;
    else if (opened === -1) opened = index;
    else if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === source[opened]) {
      const inner = source.slice(opened + 1, index);
      if (/^@actions\.[A-Za-z_$][\w$]*$/.test(inner)) {
        for (let i = opened + 1; i < index; i++) code[i] = source[i]!;
      }
      opened = -1;
    }
  });
  return { text: text.join(""), code: code.join("") };
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source[i] === "\n") line++;
  return line;
}

/**
 * Reads what a template uses and reports everything the component doesn't
 * have, all at once, each with its line and the nearest real name.
 * @internal
 */
export function checkTemplate(
  source: string,
  component: {
    readonly name: string;
    readonly model: Shape;
    readonly tags: ReadonlyArray<string>;
    readonly bind: ReadonlyArray<string>;
    /** State keys of the Commands whose running state is projected. */
    readonly running: ReadonlyArray<string>;
  }
): TemplateFacts {
  const { text, code } = views(source);
  const found: Array<readonly [index: number, message: string]> = [];
  const report = (index: number, message: string) =>
    found.push([index, `line ${lineOf(text, index)}: ${message}`]);
  const actions = new Set<string>();
  const binds = new Set<string>();

  for (const match of code.matchAll(/@actions\.([A-Za-z_$][\w$]*)/g)) {
    const tag = match[1]!;
    if (component.tags.includes(tag)) actions.add(tag);
    else {
      report(
        match.index,
        `@actions.${tag} is not a Message of ${component.name}.${hint(tag, component.tags)}`
      );
    }
  }

  const checkPath = (path: string, index: number) => {
    const [head, flag] = path.split(".");
    if (head === "__running") {
      if (flag !== undefined && !component.running.includes(flag)) {
        report(
          index,
          `state.__running.${flag} — no Command is tracked under "${flag}". List it in make({ running: [TheCommand] }).${hint(flag, component.running)}`
        );
      }
      return;
    }
    // Other reserved keys (`__dnd`) are Hypen's, not the Model's.
    if (head!.startsWith("__")) return;
    let shape: Shape | undefined = component.model;
    const walked: Array<string> = [];
    for (const segment of path.split(".")) {
      const fields: Readonly<Record<string, Shape>> | undefined = shape?.fields;
      // Past a non-struct (a list, a record, a union) nothing more is known.
      if (!fields) return;
      if (!(segment in fields)) {
        const at = walked.length ? `state.${walked.join(".")}` : "the Model";
        report(
          index,
          `state.${path} — "${segment}" is not a field of ${at}.${hint(segment, Object.keys(fields))}`
        );
        return;
      }
      walked.push(segment);
      shape = fields[segment];
    }
  };
  // `@state.a.b`, and `state.a.b` anywhere inside an `@{...}` expression.
  const path = "([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)";
  for (const match of text.matchAll(new RegExp(`@state\\.${path}`, "g"))) {
    checkPath(match[1]!, match.index);
  }
  for (const expression of text.matchAll(/@\{([^}]*)\}/g)) {
    for (const hit of expression[1]!.matchAll(new RegExp(`(?<![\\w$.])state\\.${path}`, "g"))) {
      checkPath(hit[1]!, expression.index + 2 + hit.index);
    }
  }

  for (const match of code.matchAll(/\.bind\(\s*@state\.([\w$.]+)\s*\)/g)) {
    const path = match[1]!;
    binds.add(path);
    if (!component.bind.includes(path)) {
      report(
        match.index,
        `.bind(@state.${path}) would write state directly, but ${component.name}'s state is its Model and only Messages change it. Add  bind: { "${path}": (value) => Message }  to make() (sort: or pin: for a .sortable() or .pinboard()), or use .value(@state.${path}) with an .onInput action.`
      );
    }
  }

  const problems = found.sort((a, b) => a[0] - b[0]).map(([, message]) => message);
  if (problems.length > 0) {
    throw new HypenEffectError(
      "EFFECT_TEMPLATE",
      `${component.name}: the view has ${problems.length === 1 ? "a problem" : `${problems.length} problems`}\n  - ${problems.join("\n  - ")}`,
      { context: { component: component.name, problems } }
    );
  }
  return { actions, binds };
}
