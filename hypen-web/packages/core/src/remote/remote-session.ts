/**
 * RemoteSession - Transport-agnostic per-client session for Hypen remote apps.
 *
 * One `RemoteSession` owns one logical client: a dedicated engine instance,
 * a module instance, a session id, and the logic that drives the Hypen remote
 * protocol (hello → sessionAck → initialTree → streaming patches).
 *
 * It does NOT know how bytes reach the client. That is the job of the
 * `SessionTransport` interface — a minimal `{ send, close }` contract that
 * can be backed by a Bun `ServerWebSocket`, an SSE `ReadableStream`, an
 * in-memory queue (see `AsyncQueueTransport`), or anything else.
 *
 * Backend devs can plug Hypen into an existing Express/Fastify/ws/uWebSockets
 * setup by:
 *
 *   1. Calling `server.prepare()` once (discovery + session manager init).
 *   2. Calling `server.createSession(transport)` per client.
 *   3. Forwarding incoming JSON messages via `session.receive(msg)`.
 *   4. Calling `session.destroy()` when the transport closes.
 *
 * Or, for a pure async-iterator style:
 *
 *   const transport = new AsyncQueueTransport();
 *   const session = server.createSession(transport);
 *   for await (const out of transport.stream()) { ...forward to client... }
 */

import type {
  HypenApp,
  HypenModule,
  HypenModuleDefinition,
} from "../app.js";
import { HypenModuleInstance, HypenApp as HypenAppClass } from "../app.js";
import { HypenGlobalContext } from "../context.js";
import type { I18n } from "../i18n.js";
import type { Theme } from "../theme.js";
import { HypenRouter } from "../router.js";
import { ManagedRouter } from "../managed-router.js";
import type {
  DispatchActionMessage,
  HelloMessage,
  InitialTreeMessage,
  PatchMessage,
  RemoteClient,
  RemoteMessage,
  Session,
  SessionAckMessage,
  SessionExpiredMessage,
  StateUpdateMessage,
  SubscribeStateMessage,
  UpdateStateMessage,
  ViewportMessage,
} from "./types.js";
import { SessionManager } from "./session.js";
import type { Patch } from "../types.js";
import type {
  DeviceRequest as DeviceRequestMessage,
  DeviceEvent as DeviceEventMessage,
  DeviceAck,
} from "./device/generated.js";
import { DevicePlane, systemDeviceClock, type DeviceClock } from "./device/plane.js";
import type { DeviceBrokerConfig, DeviceBrokerFactory } from "./device/port.js";
import { DEFAULT_MAX_RETAINED_BYTES } from "./device/constants.js";
import {
  findTopLevelMember,
  isDeviceTypedText,
  isOversizeDeviceText,
} from "./device/strict-json.js";
import { TemplateExpander } from "../patch-expand.js";
import {
  NodeShadow,
  SESSION_SNAPSHOT_VERSION,
  isSessionSnapshot,
  mergeRestoredState,
  snapshotPath,
  type SessionSnapshot,
  type SnapshotTree,
} from "./snapshot.js";
import { frameworkLoggers } from "../logger.js";
import { BaseEngine } from "../engine-base.js";
import {
  isHostedModuleDefinition,
  type HostedModuleDefinition,
  type HostedModuleInstance,
  type HostedModuleProvider,
  type HostedModuleSession,
} from "../hosted-module.js";
import {
  ClientActionRefused,
  UI_ACTION_ENVELOPE,
  admitUnboundClientAction,
  resolveClientEnvelope,
  type UnboundClientActions,
} from "./client-action.js";

const log = frameworkLoggers.remote;

const U32_MAX = 0xffff_ffff;

/**
 * Validate an inbound `viewport` message (docs/virtualization.md §4):
 * `listId` a non-empty string, `start`/`end` non-negative integers, clamped
 * to `u32` (the engine's index type — `>>> 0` alone would wrap). Anything
 * else is malformed and yields `null`.
 */
function parseViewport(
  msg: unknown
): { listId: string; start: number; end: number } | null {
  const { listId, start, end } = msg as Partial<ViewportMessage>;
  if (typeof listId !== "string" || listId.length === 0) return null;
  const ok = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 0;
  if (!ok(start) || !ok(end)) return null;
  return { listId, start: Math.min(start, U32_MAX), end: Math.min(end, U32_MAX) };
}
/** A client-reported system color scheme, or `undefined` for anything else. */
function parseColorScheme(value: unknown): "light" | "dark" | undefined {
  return value === "light" || value === "dark" ? value : undefined;
}

/** Upper bound on how long the router → `state.location` mirror waits for
 *  the target module to activate before rendering the route anyway. */
const LOCATION_MIRROR_WAIT_MS = 250;

/**
 * Server → client messages emitted by a `RemoteSession`.
 */
export type OutgoingMessage =
  | InitialTreeMessage
  | PatchMessage
  | StateUpdateMessage
  | SessionAckMessage
  | SessionExpiredMessage;

/**
 * Minimal contract a `RemoteSession` needs to reach the client. Implement
 * this to plug Hypen into any transport.
 *
 * `send` receives a structured message — serialize however you like
 * (JSON, MessagePack, protobuf). Built-in adapters use `JSON.stringify`.
 */
export interface SessionTransport {
  send(message: OutgoingMessage): void;
  /**
   * Send a device-plane message (RFC 001 §5). Deliberately a separate method
   * taking a separate union that is NOT assignable to `OutgoingMessage`, so
   * `broadcast()` (typed on `OutgoingMessage`) can never carry a device
   * request. Optional: transports without it do not enable the device plane.
   */
  sendDevice?(message: DeviceOutgoing): void;
  /**
   * Send one device-plane message as the JSON text the broker produced
   * (preferred over `sendDevice` when present: no parse/stringify round
   * trip). Same separation from `send`/`broadcast` as `sendDevice`.
   */
  sendDeviceText?(text: string): void;
  /**
   * Send a raw binary device frame (RFC 001 §2.3). Present only on transports
   * that meet the binary profile; its absence means binary capabilities are
   * not advertised.
   */
  sendBinary?(frame: Uint8Array): void;
  /**
   * Bytes accepted by the transport but not yet written to the network
   * (e.g. Bun `ServerWebSocket.getBufferedAmount()`). The device scheduler
   * stops handing bulk frames to the transport while this is ≥ 256 KiB
   * (RFC 001 §2.3). Absent ⇒ treated as 0 (chunking/turn limits still apply).
   */
  bufferedAmount?(): number;
  close(code?: number, reason?: string): void;
}

/**
 * Server → client device-plane messages. Kept as its own union, structurally
 * disjoint from `OutgoingMessage`, so the UI broadcast path cannot emit one.
 */
export type DeviceOutgoing = DeviceRequestMessage | DeviceEventMessage;

/**
 * The subset of `RemoteServer` state a session needs. Kept as an interface so
 * sessions can be used standalone in tests and so alternate hosts (e.g. a
 * Cloudflare Durable Object wrapper) can satisfy it without subclassing
 * `RemoteServer`.
 */
export interface SessionHost {
  readonly module: HypenModule<any>;
  readonly moduleName: string;
  readonly ui: string;
  readonly resources: Record<string, string>;
  readonly app: HypenApp | null;
  readonly syncActions: boolean;
  /**
   * Bare action names a client may send with no node behind them. By
   * default none: a client action runs only as a `__hypen_dispatch`
   * envelope addressed to a live node that declares it (`router.*` aside).
   * See `client-action.ts`.
   */
  readonly unboundClientActions?: UnboundClientActions;
  /**
   * Whether a client's `updateState` message is applied. Default `false`:
   * the message replaces module state wholesale, on this session and — with
   * `syncActions` — on its peers, so honouring it lets any client write any
   * state. A development tool (Hypen Studio's state editor and time travel)
   * needs it; a server that faces untrusted clients must leave it off.
   */
  readonly clientStateUpdates?: boolean;
  /**
   * Opt-out of the Device Capability Protocol (RFC 001). The device plane is
   * on by default: any client whose hello offers `device` gets one, provided
   * the host supplies a `deviceBrokerFactory`. `true` makes the host behave
   * exactly like a UI-only server (`RemoteServer.disableDevice()`, a
   * Cloudflare `device: false`, or a setting incompatible with the device
   * plane such as `allow-multiple` session fan-out). `syncActions` is NOT
   * one: replayed dispatches carry replay provenance, so their
   * `context.device` refuses (`syncActions.replay`) while the originating
   * client keeps its device plane.
   */
  readonly deviceDisabled?: boolean;
  /**
   * Per-connection budget of retained device upload bytes (RFC 001 §2.4/§5).
   * Defaults to 128 MiB. A host with a smaller in-memory sink (a Cloudflare
   * Durable Object: 16 MiB) sets it lower; revisions whose `maxItemBytes`
   * exceed it are capped to it for this host, so `blobStart` admission and
   * `device.save()` both honor what the host can actually hold.
   */
  readonly deviceMaxRetainedBytes?: number;
  /**
   * Creates the connection's device broker — the Rust `DeviceBroker` through
   * the WASM-free port (RFC 001). Supplied by `@hypen-space/server`
   * (`createWasmDeviceBrokerFactory`) and `@hypen-space/cf`; the factory owns
   * the aggregate retained-bytes pool shared by this host's connections (a
   * process, or one Durable Object). Absent ⇒ the device plane is never
   * admitted (the host is UI-only).
   */
  readonly deviceBrokerFactory?: DeviceBrokerFactory;
  readonly sessionManager: SessionManager;
  /**
   * Durable session snapshots (optional). A host whose process can lose its
   * in-memory sessions while the client stays connected — a Cloudflare
   * Durable Object that hibernates — persists every change through
   * `saveSnapshot` and hands it back through `loadSnapshot` when the session
   * id is re-adopted, so module state, the active route and node identity
   * survive. Hosts without them keep in-memory resume via `SessionManager`.
   */
  loadSnapshot?(sessionId: string): Promise<SessionSnapshot | null | undefined>;
  saveSnapshot?(sessionId: string, snapshot: SessionSnapshot): void | Promise<void>;
  /**
   * The app's i18n instance. Each session forks it (own active locale,
   * shared catalogs) and publishes it to its engine as the `t` / `i18n`
   * data sources; handlers reach the fork as `context.i18n`.
   */
  readonly i18n?: I18n | null;
  /**
   * The app's theme. Each session forks it (own scheme preference, shared
   * tokens) and publishes it to its engine as the `theme` / `appearance`
   * data sources; handlers reach the fork as `context.theme`.
   */
  readonly theme?: Theme | null;
  readonly discoveredComponents: Map<
    string,
    { template: string; module?: HypenModuleDefinition<any> }
  >;
  /**
   * Runs the app's hosted (WASM-component) modules, when it has any
   * (`@hypen-space/server` supplies it once `wasmModule()` definitions are
   * registered). Absent — the default — on hosts without hosted modules or
   * that cannot run them; nothing hosted-related then costs anything.
   */
  readonly hostedModules?: HostedModuleProvider | null;

  /**
   * Construct a fresh engine for this session. Called once per session.
   *
   * Each session owns its own engine instance, so this must return a new
   * engine every call (not a shared singleton). This is the seam that keeps
   * `RemoteSession` engine-agnostic: `@hypen-space/server` returns
   * `new Engine()` (Node/Bun WASM), a Cloudflare Durable Object returns a
   * `CFEngine`, etc. The returned engine may be un-initialised — the session
   * calls `init()` itself.
   */
  createEngine(): BaseEngine;

  /** Other live sessions (for syncActions fan-out and allow-multiple peer broadcast). */
  otherSessions(self: RemoteSession): Iterable<RemoteSession>;

  /** Sessions that currently share `sessionId` (for kick-old / reject-new). */
  sessionsForId(sessionId: string): Iterable<RemoteSession>;

  /** Fired after hello → initialTree completes. */
  onSessionReady(session: RemoteSession, client: RemoteClient): void;

  /** Fired when the session is fully torn down. */
  onSessionDestroyed(session: RemoteSession, client: RemoteClient): void;
}

/**
 * Options passed when constructing a session.
 */
export interface RemoteSessionOptions {
  /** Internal client id (for logs and `RemoteClient.id`). Auto-generated if omitted. */
  clientId?: string;
  /**
   * Grace period in ms before a connected client that has not sent `hello`
   * is auto-initialised as a legacy (no-session-id) client. Set `null` to
   * disable the grace period entirely — useful for transports like SSE where
   * the first message may be deliberately delayed.
   *
   * Applies whether or not the host offers the device plane: a session
   * initialised by the grace timer simply has no device plane (a later hello
   * on it may still negotiate one, RFC 001 §2.2).
   * @default 1000
   */
  helloGraceMs?: number | null;
  /**
   * Handshake timeout: a connection that has not sent `hello` within this
   * many ms is closed (1008). Applies only when no grace timer initialises
   * the session (`helloGraceMs: null`). Off by default; `null` disables it
   * (e.g. a Cloudflare DO, whose timers do not survive hibernation).
   */
  helloTimeoutMs?: number | null;
  /**
   * `socket` value stored on the `RemoteClient` record surfaced to
   * `onConnection`/`onDisconnection` callbacks. Pass through the raw
   * transport handle (e.g. a `ServerWebSocket`) so user code has the
   * escape hatch when it needs it.
   */
  socketHandle?: unknown;
  /**
   * Server-authenticated session id recovered from a transport-owned channel
   * (for example a Cloudflare hibernatable WebSocket attachment). When the
   * in-memory SessionManager has been evicted, this id may be re-adopted.
   * Never populate this from an untrusted client hello payload.
   */
  recoverySessionId?: string;
  /**
   * Extra device broker configuration (RFC 001): bulk scheduling (64 KiB
   * turns, 256 KiB pending, 8 MiB queued by default), rates, revision
   * overrides. `ack` and the retained-bytes budget come from the handshake
   * and the host; the advertisement is the Rust broker's own (the one the
   * handshake selected against), never a per-session value.
   */
  deviceBrokerConfig?: Omit<DeviceBrokerConfig, "ack" | "serverCapabilities">;
  /** Device clock/timer seam driving the broker (tests inject a fake clock). */
  deviceClock?: DeviceClock;
  /**
   * Runs a bulk scheduling turn that is due now, after already-queued work
   * (RFC 001 §2.3: UI traffic first). Defaults to a macrotask; tests inject
   * a manual queue to step turns one at a time.
   */
  deviceDefer?: (fn: () => void) => void;
  /**
   * Overall deadline of the connection-owned `core.capabilities` stream.
   * The session reopens it (fresh snapshot, old stream retired first)
   * shortly before this expires. Defaults to the revision's 24 h maximum.
   */
  deviceControlStreamTimeoutMs?: number;
}

let nextSessionCounter = 1;

/**
 * How long after a restore a message may still address the previous
 * incarnation's node ids (in flight before the client applied the new tree).
 */
const PREVIOUS_TREE_WINDOW_MS = 30_000;

/** Upper bound on waiting for the initial route mount in `initializeLegacy`. */
const LEGACY_NAVIGATION_WAIT_MS = 5_000;

const MODULE_DECL = /^\s*(?:(?:\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*module\b/;

/**
 * A child template whose definition carries state or actions but which
 * does not declare `module Name { ... }` itself (the single-file
 * `app.defineState(...).ui(hypen\`Column { ... }\`)` form) is wrapped in
 * one under its component name. Without the wrapper the engine scopes
 * nothing to it: `@{state.*}` reads the parent module (rendering `null`)
 * and its clicks route to a parent with no such handler.
 */
function scopeTemplate(
  name: string,
  template: string,
  def: HypenModuleDefinition<any> | undefined
): string {
  if (!def || MODULE_DECL.test(template)) return template;
  // A hosted module's state and actions live in its component, so the
  // definition shows neither — it is a module all the same.
  if (isHostedModuleDefinition(def)) return `module ${name} {\n${template}\n}`;
  const state = def.initialState;
  const hasState =
    state !== null && typeof state === "object" && Object.keys(state).length > 0;
  if (!hasState && (def.actions?.length ?? 0) === 0) return template;
  return `module ${name} {\n${template}\n}`;
}

/** A hosted module that could not be given a runtime: every call is a no-op. */
function inertHostedInstance(scope: string): HostedModuleInstance {
  let destroyed = false;
  return {
    kind: "hosted",
    scope,
    get destroyed() {
      return destroyed;
    },
    hasLiveBackgroundDeviceWork: false,
    waitForReady: async () => {},
    activate: async () => {},
    deactivate: async () => {},
    destroy: async () => {
      destroyed = true;
    },
    getState: () => ({}),
    dispatch: async () => {
      throw new Error(`Hosted module "${scope}" is not running on this host`);
    },
    onStateChange: () => {},
  };
}

/**
 * One client's worth of server-side state. Transport-agnostic.
 */
export class RemoteSession {
  readonly id: string;
  readonly connectedAt: Date;

  private readonly host: SessionHost;
  private readonly transport: SessionTransport;
  private readonly socketHandle: unknown;
  private readonly recoverySessionId: string | undefined;

  readonly engine: BaseEngine;
  private _moduleInstance: HypenModuleInstance<any> | null = null;

  /**
   * Session-lifetime template lowering: remote clients of any version
   * receive plain patches only, so every batch captured from the engine
   * is expanded before it is sent. ONE expander spans both capture
   * points (initial-tree and streaming) — a `registerTemplate` consumed
   * while building the initial tree must satisfy `instantiate`s arriving
   * in later streamed batches.
   */
  private readonly templateExpander = new TemplateExpander();

  /**
   * Structure of the tree the client currently shows, kept from every patch
   * sent (initial tree and streaming). Snapshotted with module state so a
   * rebuilt session can re-target messages addressed to the previous
   * engine's node ids.
   */
  private readonly shadow = new NodeShadow();
  /**
   * Module states (lowercase id → state) from the snapshot this session was
   * restored from, not yet consumed by a module instance. Route modules are
   * constructed lazily on navigation, so entries stay here until their
   * route is visited — and are carried into every later snapshot meanwhile.
   */
  private _restoreModules = new Map<string, unknown>();
  /** A refused `updateState` was already logged for this session. */
  private _stateUpdateRefused = false;
  /** Tree of the previous incarnation (restored snapshot) for id re-targeting. */
  private _previousTree: SnapshotTree | null = null;
  private _previousTreeUntil = 0;
  /**
   * The next UI dispatch was sent against the previous incarnation's tree
   * (the message that woke a hibernated host): re-target it unconditionally.
   */
  private _retargetNext = false;
  private _snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private _snapshotDirty = false;
  private _snapshotSaving: Promise<void> | null = null;

  private _sessionId: string | null = null;
  private _helloReceived = false;
  /** True while a `viewport` message is being applied: its patches go to this client only, with no stateUpdate. */
  private _viewportRender = false;
  /**
   * True when the session was initialised by the legacy `helloGrace` timer
   * rather than an explicit hello. Only then may a late hello negotiate the
   * device extension (RFC 001 §2.2); after an explicit hello the device
   * handshake — selected or disabled — is immutable for the socket.
   */
  private _initializedByGrace = false;
  /** `isNew` of the acknowledged session, repeated by a late device re-ack. */
  private _ackIsNew = true;
  private _stateSubscribed = false;
  /**
   * The state subscription asked for every module's state
   * (`subscribeState { modules: true }`): stateUpdates then carry `modules`
   * and are also sent on module state changes that render nothing.
   */
  private _stateModules = false;
  /** JSON of the last `modules` map streamed, to skip duplicate updates. */
  private _lastModulesJson: string | null = null;
  private _stateStreamTimer: ReturnType<typeof setTimeout> | null = null;
  private _revision = 0;
  private _destroyed = false;
  /**
   * Device Capability Protocol plane (RFC 001): the Rust broker of this
   * connection and its host driver, attached once the handshake selects a
   * common protocol. `null` when the device plane is disabled. Bound to this
   * one connection; closed on `destroy()` (broker loss == connection reset,
   * §2.5). The live capability selection (replaced by every
   * `core.capabilities` snapshot) lives in the broker.
   */
  private _deviceBroker: DevicePlane | null = null;
  /**
   * Server-issued resume credential for this session, issued in every ack.
   * Required on resume only for a session that negotiated a device plane.
   */
  private _resumeToken: string | null = null;
  private readonly deviceClock: DeviceClock;
  private readonly deviceDefer: ((fn: () => void) => void) | undefined;
  private readonly deviceControlStreamTimeoutMs: number | undefined;
  /** Extra broker configuration (tests inject small bounds / overrides). */
  private readonly deviceBrokerConfig: Omit<DeviceBrokerConfig, "ack" | "serverCapabilities"> | undefined;
  /**
   * The session's shared global context, constructed unconditionally so every
   * module instance — the primary included — always receives a handler
   * `context` (RFC 001 §6 Phase 2). The auto-wired ManagedRouter reuses it.
   */
  private readonly _globalContext = new HypenGlobalContext();
  /** This session's i18n instance (a fork of `host.i18n`), if the host has one. */
  private _i18n: I18n | null = null;
  /** This session's theme (a fork of `host.theme`), if the host has one. */
  private _theme: Theme | null = null;
  /** The system color scheme this client last reported, if any. */
  private _clientColorScheme: "light" | "dark" | undefined;
  /**
   * True once the hello handshake, primary-module construction and the
   * initial render have all completed — the point at which the engine's
   * declaration tables (routes, bindings, rendered paths) exist. Distinct
   * from `sessionId`, which is assigned earlier in `initializeSession`,
   * before `renderSource` has run; anything that consults the guard (the
   * agent surface's attach mode, for one) must gate on this, not on the id.
   * Never reset: `destroy()` is the exit, reported by `isDestroyed`.
   */
  private _ready = false;
  private helloTimeout: ReturnType<typeof setTimeout> | null = null;
  /**
   * Per-session ManagedRouter auto-wired from `Router {}` blocks found
   * in the primary template. `null` when auto-wiring is disabled, no
   * Routers are present, or no registered modules matched any route's
   * element list. Torn down alongside the session in `destroy()`.
   */
  private _autoManagedRouter: ManagedRouter | null = null;
  /**
   * Instances of named child modules mounted directly in a template (e.g.
   * `module App { Column { Counter() } }`, or a second module inside one
   * Route) rather than as a route's component. Without an instance, no
   * `__hypen_scoped:<name>:*` handlers exist and every click on them fails
   * as "invalid scoped UI action". Route components are left to the
   * ManagedRouter, which owns their lifecycle.
   */
  private _nestedInstances: HypenModuleInstance<any>[] = [];
  /**
   * The session's hosted-module runtime (module host, storage, timers), or
   * `null` when the app has no hosted modules. Opened in
   * `initializeSession`, closed in `destroy()`.
   */
  private _hosted: HostedModuleSession | null = null;
  /** Hosted child modules mounted directly in a template (not by a route). */
  private _nestedHosted: HostedModuleInstance[] = [];
  /** The session's router once the auto-router is wired (hosted `navigate` effects). */
  private _router: HypenRouter | null = null;
  /**
   * Toggled by `RemoteServer.disableAutoRouter()` when the host wants
   * to wire a ManagedRouter by hand via `onSessionCreate` instead.
   */
  autoRouterEnabled: boolean = true;

  // Promises that let callers hook into session lifecycle without racing
  // against the hello handshake or the transport close event.
  //   `ready`  — resolves after the hello handshake, primary module
  //              construction, and initial render have completed.
  //              `moduleInstance` is guaranteed non-null here.
  //   `closed` — resolves after `destroy()` has finished its teardown
  //              (onDisconnect hook, module teardown, session suspend).
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  private _resolveReady!: () => void;
  private _resolveClosed!: () => void;

  constructor(
    host: SessionHost,
    transport: SessionTransport,
    options: RemoteSessionOptions = {}
  ) {
    this.host = host;
    this.transport = transport;
    this.id = options.clientId ?? `client_${nextSessionCounter++}`;
    this.connectedAt = new Date();
    this.socketHandle = options.socketHandle;
    this.recoverySessionId = options.recoverySessionId;
    this.deviceBrokerConfig = options.deviceBrokerConfig;
    this.deviceClock = options.deviceClock ?? systemDeviceClock;
    this.deviceDefer = options.deviceDefer;
    this.deviceControlStreamTimeoutMs = options.deviceControlStreamTimeoutMs;

    this.ready = new Promise<void>((resolve) => {
      this._resolveReady = resolve;
    });
    this.closed = new Promise<void>((resolve) => {
      this._resolveClosed = resolve;
    });

    this.engine = host.createEngine();
    // init() is synchronous for wasm-node but declared async.
    this.engine.init().catch((err) => log.error("Engine init failed:", err));

    this.setupComponentResolver();
    if (Object.keys(host.resources).length > 0) {
      this.engine.registerResources(host.resources);
    }

    log.info(`Session ${this.id} created, engine initialized`);

    // Auto-initialise legacy clients that never send `hello`, whatever the
    // host's device support: a grace-initialised session simply has no
    // device plane (a late hello may still negotiate one, RFC 001 §2.2).
    const graceMs = options.helloGraceMs !== undefined ? options.helloGraceMs : 1000;
    if (graceMs !== null) {
      this.helloTimeout = setTimeout(() => {
        if (!this._helloReceived) {
          this._initializedByGrace = true;
          this.initializeSession(undefined, undefined).catch((err) =>
            log.error("Error initializing legacy session:", err)
          );
        }
      }, graceMs);
    } else {
      const timeoutMs = options.helloTimeoutMs ?? null;
      if (timeoutMs !== null) {
        this.helloTimeout = setTimeout(() => {
          this.helloTimeout = null;
          if (this._helloReceived || this._destroyed) return;
          log.warn(`Session ${this.id}: no hello within ${timeoutMs} ms — closing`);
          try {
            this.transport.close(1008, "hello timeout");
          } catch (err) {
            log.error(`Session ${this.id}: transport close failed`, err);
          }
        }, timeoutMs);
      }
    }
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  /**
   * Initialise a client that never sent `hello` (the legacy path) — what
   * the `helloGrace` timer does, for transports that drive it explicitly
   * (e.g. a Cloudflare DO whose first message is not a hello). `sessionId`
   * must come from a server-authenticated channel (the hibernation
   * attachment), never from client input. A later hello on such a session
   * may still negotiate the device extension (RFC 001 §2.2).
   */
  async initializeLegacy(sessionId?: string): Promise<void> {
    if (this._helloReceived || this._destroyed) return;
    this._initializedByGrace = true;
    // A recovered (hibernation) session: the message that triggered this
    // initialisation was addressed to the previous engine's tree.
    if (sessionId !== undefined && sessionId === this.recoverySessionId) {
      this._retargetNext = true;
    }
    await this.initializeSession(sessionId, undefined);
    // The caller dispatches the triggering message right after this: the
    // restored route's module must be mounted (its handlers registered) by
    // then. Capped so a slow `onActivated` cannot stall the socket.
    const managed = this._autoManagedRouter;
    if (managed) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        managed.waitForNavigation(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, LEGACY_NAVIGATION_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      // Let the mount's state flush render before the dispatch resolves.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  get moduleInstance(): HypenModuleInstance<any> | null {
    return this._moduleInstance;
  }

  get helloReceived(): boolean {
    return this._helloReceived;
  }

  get stateSubscribed(): boolean {
    return this._stateSubscribed;
  }

  get revision(): number {
    return this._revision;
  }

  get isDestroyed(): boolean {
    return this._destroyed;
  }

  /**
   * The device plane (Rust broker + driver) bound to this connection, or
   * null when disabled.
   */
  get deviceBroker(): DevicePlane | null {
    return this._deviceBroker;
  }

  /**
   * Feed a client → server binary device frame (RFC 001 §2.3). Transport
   * adapters call this for binary WebSocket frames; without a broker the
   * frame is dropped (device plane disabled, no storage allocated).
   */
  receiveBinary(frame: Uint8Array): void {
    if (this._destroyed) return;
    this._deviceBroker?.receiveFrame(frame);
  }

  /**
   * Admission for the device plane (RFC 001 §5 / Phase S). On by default:
   * the host must not have opted out, the transport must carry a device
   * route, the host must supply a broker, and `allow-multiple` must be off
   * (it fans one session out across connections, which device work must
   * never ride). `syncActions` is compatible: a dispatch replayed onto
   * another session runs with replay provenance (`runReplayed`), so its
   * `context.device` refuses with `unavailable` / `syncActions.replay`
   * (RFC 001 §1.7) — only the client that dispatched can start device work.
   */
  private deviceAdmitted(): boolean {
    if (this.host.deviceDisabled === true) return false;
    if (
      typeof this.transport.sendDevice !== "function" &&
      typeof this.transport.sendDeviceText !== "function"
    ) {
      return false;
    }
    const factory = this.host.deviceBrokerFactory;
    if (typeof factory !== "function") {
      // A UI-only host (no broker): nothing to negotiate.
      log.debug(`Session ${this.id}: device plane not offered — the host supplies no device broker`);
      return false;
    }
    if (typeof factory.negotiate !== "function") {
      // A factory without the (Rust) handshake cannot negotiate: fail closed.
      log.warn(`Session ${this.id}: device plane refused — the device broker factory has no negotiate()`);
      return false;
    }
    if (this.host.sessionManager.getConcurrentPolicy() === "allow-multiple") {
      log.warn(`Session ${this.id}: device plane refused — allow-multiple is on`);
      return false;
    }
    return true;
  }

  private deviceBudget(): number {
    return this.host.deviceMaxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES;
  }

  /**
   * Negotiate an untrusted `hello.device` (RFC 001 §2.2, decision D7)
   * through the host's broker port — the Rust handshake shared by every
   * server SDK: the §2.1 JSON limits and the handshake-v1 schema with
   * unique names are checked on the member's own RAW text when the hello
   * arrived as text (so duplicate keys and number spellings are judged as
   * sent), then the selection against the Rust broker's advertisement
   * (every registry revision it has a consuming API for). Invalid or
   * no common ground ⇒ `undefined`: the device plane is disabled for this
   * socket, UI-only operation continues.
   *
   * Nothing is negotiated unless this host admits the device plane at all:
   * a UI-only server never spends CPU on an extension it ignores. Pure (no
   * side effects), never throws.
   */
  private negotiateDevice(device: unknown, text: string | null): DeviceAck | undefined {
    if (device === undefined || !this.deviceAdmitted()) return undefined;
    try {
      let helloText: string;
      if (text !== null) {
        const member = findTopLevelMember(text, "device");
        if (!member.found) {
          log.warn(`Session ${this.id}: hello.device unreadable — device plane disabled`);
          return undefined;
        }
        helloText = member.raw;
      } else {
        // A pre-parsed hello: its value, as JSON text (never a JS string
        // handed over as if it were JSON text).
        const serialized = JSON.stringify(device);
        if (typeof serialized !== "string") return undefined;
        helloText = serialized;
      }
      // No advertisement of our own: the Rust handshake selects against
      // what the Rust broker consumes (`server_advertisement`).
      const outcome = this.host.deviceBrokerFactory!.negotiate(
        helloText,
        typeof this.transport.sendBinary === "function"
      );
      if (outcome.ack === null) {
        log.warn(`Session ${this.id}: ${outcome.reason} — device plane disabled`);
        return undefined;
      }
      return outcome.ack;
    } catch (err) {
      log.warn(`Session ${this.id}: device negotiation failed — device plane disabled`, err);
      return undefined;
    }
  }

  /**
   * Every live module instance on this connection: the primary plus the
   * auto-wired router's active and persisted (cached) route modules.
   */
  private liveModuleInstances(): HypenModuleInstance<any>[] {
    const out: HypenModuleInstance<any>[] = [];
    if (this._moduleInstance) out.push(this._moduleInstance);
    for (const instance of this._nestedInstances) {
      if (!out.includes(instance)) out.push(instance);
    }
    for (const instance of this._autoManagedRouter?.liveInstances() ?? []) {
      if (!out.includes(instance)) out.push(instance);
    }
    return out;
  }

  /**
   * Create the connection's broker (the Rust `DeviceBroker` through the
   * host's factory) BEFORE the `sessionAck` is sent: nothing reaches the wire
   * here. `null` when the host cannot build one — the caller then acks
   * WITHOUT `device`, so the client never holds an advertised device plane
   * that has no broker behind it (a device socket never survives
   * without its broker; the plane is simply not negotiated, §2.2).
   */
  private buildDevicePlane(ack: DeviceAck): DevicePlane | null {
    if (this._deviceBroker || this._destroyed) return null;
    const transport = this.transport;
    const budget = this.deviceBudget();
    // `serverCapabilities` is left to the broker (dropped even if an untyped
    // caller passed one): its default is the same Rust advertisement the
    // handshake selected against, so snapshots intersect with what was acked.
    const { serverCapabilities: _advertisement, ...extra } = (this.deviceBrokerConfig ?? {}) as Omit<DeviceBrokerConfig, "ack">;
    void _advertisement;
    const config: DeviceBrokerConfig = {
      ...extra,
      ack,
      maxRetainedBytes: budget,
      // Advertise only limits the host can honor (§2.4): a smaller retained
      // budget also caps every revision's item size.
      ...(budget < DEFAULT_MAX_RETAINED_BYTES ? { maxItemBytes: budget } : {}),
      ...(this.deviceControlStreamTimeoutMs !== undefined
        ? { controlStreamTimeoutMs: this.deviceControlStreamTimeoutMs }
        : {}),
    };
    let plane: DevicePlane;
    try {
      const port = this.host.deviceBrokerFactory!(config, Math.max(0, this.deviceClock.now()));
      plane = new DevicePlane(
        port,
        {
          sendText: (text) => {
            if (this._destroyed) return;
            if (transport.sendDeviceText) transport.sendDeviceText(text);
            // The broker only ever emits requests and events server → client.
            else transport.sendDevice!(JSON.parse(text) as DeviceOutgoing);
          },
          ...(typeof transport.sendBinary === "function"
            ? {
                sendFrame: (frame: Uint8Array) => {
                  if (this._destroyed) return;
                  transport.sendBinary!(frame);
                },
              }
            : {}),
          // Transport write capacity for bulk scheduling (§2.3).
          ...(transport.bufferedAmount ? { bufferedAmount: () => transport.bufferedAmount!() } : {}),
          // The broker closed the plane (repeated violations, core.capabilities
          // ended, id space exhausted): reset the socket.
          closeConnection: (code, reason) => {
            log.warn(`Session ${this.id}: ${reason} — closing`);
            this.closeDevicePlane(reason, code);
          },
        },
        {
          clock: this.deviceClock,
          ...(this.deviceDefer ? { defer: this.deviceDefer } : {}),
          binary: ack.binary,
          onError: (what, err) => log.error(`Session ${this.id}: ${what} failed:`, err),
        }
      );
    } catch (err) {
      log.error(`Session ${this.id}: device broker creation failed — device plane not negotiated`, err);
      return null;
    }
    return plane;
  }

  /**
   * Start a plane built by `buildDevicePlane`, AFTER the `sessionAck` that
   * carries its `device` member: opens the connection-owned
   * `core.capabilities` stream before any module callback can request device
   * work (§2.2), then binds every live module instance to it.
   */
  private startDevicePlane(plane: DevicePlane, ack: DeviceAck): void {
    if (this._destroyed || this._deviceBroker) {
      plane.close("connectionLost");
      return;
    }
    this._deviceBroker = plane;
    if (!plane.start()) {
      log.warn(`Session ${this.id}: core.capabilities could not open — device plane closed`);
      this.closeDevicePlane("device plane closed: core.capabilities unavailable");
      return;
    }
    // From now on a resume of this session must present its resume token
    // (RFC 001 §5): the public id alone never reaches a device session.
    if (this._sessionId) this.host.sessionManager.markDeviceSession(this._sessionId);
    for (const instance of this.liveModuleInstances()) instance.attachDevice(plane);
    log.info(
      `Session ${this.id}: device plane enabled (${ack.capabilities.map((c) => c.name).join(", ")})`
    );
  }

  /**
   * Close the device connection (RFC 001 §2.2/§2.5): reject all live device
   * work, detach every module instance, and reset the socket (1012) — a
   * device socket never survives without its broker, and the client
   * reconnects with a full advertisement.
   */
  private closeDevicePlane(reason: string, code = 1012): void {
    const plane = this._deviceBroker;
    if (!plane) return;
    this._deviceBroker = null;
    plane.close("connectionLost");
    for (const instance of this.liveModuleInstances()) instance.attachDevice(null);
    try {
      this.transport.close(code, reason.slice(0, 120));
    } catch (err) {
      log.error(`Session ${this.id}: transport close failed`, err);
    }
  }

  /** Late hello on an already-initialised session: negotiate + re-ack. */
  private lateDeviceHello(rawDevice: unknown, rawText: string | null): void {
    if (!this._initializedByGrace || rawDevice === undefined || this._deviceBroker || !this._sessionId) {
      return;
    }
    const selected = this.negotiateDevice(rawDevice, rawText);
    const plane = selected ? this.buildDevicePlane(selected) : null;
    const ack = plane ? selected : undefined;
    this.send({
      type: "sessionAck",
      sessionId: this._sessionId,
      // The re-ack describes the same session the legacy ack announced; it
      // never claims a resume the client did not get.
      isNew: this._ackIsNew,
      isRestored: false,
      ...(this._resumeToken ? { resumeToken: this._resumeToken } : {}),
      ...(ack ? { device: ack } : {}),
    });
    if (plane && ack) this.startDevicePlane(plane, ack);
  }

  /**
   * True once hello → initialTree has completed and the engine has
   * rendered. `ready` is the awaitable form; this is the synchronous check
   * for callers that must not wait (a lookup of an *existing* live session
   * has nothing to wait for — either it is ready now or it is not a match).
   * Note `ready` also resolves on a destroy-before-hello, so "`ready`
   * settled" is weaker than this flag.
   */
  get isReady(): boolean {
    return this._ready;
  }

  /**
   * The `RemoteClient` record surfaced to `onConnection`/`onDisconnection`
   * callbacks. Useful to construct consistently from both the Bun adapter
   * and custom transports.
   */
  toRemoteClient(): RemoteClient {
    return {
      id: this.id,
      socket: this.socketHandle,
      connectedAt: this.connectedAt,
    };
  }

  /**
   * Feed a client → server message into this session.
   *
   * Invoked by the transport adapter when it receives a message. Accepts
   * either a parsed `RemoteMessage` or a raw JSON string.
   */
  async receive(raw: RemoteMessage | string | Buffer): Promise<void> {
    if (this._destroyed) return;

    // `Buffer<ArrayBufferLike>`-as-narrowed-union doesn't reliably collapse
    // to `RemoteMessage` in the `else` branch under the current @types/node,
    // so we project the non-raw case through an explicit assertion.
    let msg: RemoteMessage;
    // Raw text is kept for device messages: their strict decode (RFC 001
    // §2.1 JSON limits) needs the text, which `JSON.parse` would normalize.
    let text: string | null = null;
    try {
      if (typeof raw === "string" || raw instanceof Buffer) {
        text = raw.toString();
        const plane = this._deviceBroker;
        if (plane) {
          // Device JSON limits start BEFORE parsing (§2.1): an over-limit
          // text that announces itself as a device message is dropped
          // unparsed — a connection-level violation, attributable to no
          // request.
          if (isOversizeDeviceText(text)) {
            plane.reportViolation("device message over 1 MiB");
            return;
          }
          // Device text is routed by its raw top-level `type` — never by
          // what `JSON.parse` makes of it — to the broker, which strictly
          // decodes EVERY device message type (a client `deviceRequest`
          // included): a JSON-limit breach (`NaN`, `1.0`, a duplicate key,
          // text `JSON.parse` rejects outright) counts against the
          // connection's violation budget, a known-id message in the wrong
          // direction or of the wrong shape terminates that request (D8),
          // an unknown id is ignored.
          if (isDeviceTypedText(text)) {
            plane.receiveText(text);
            return;
          }
        }
        msg = JSON.parse(text) as RemoteMessage;
      } else {
        msg = raw as RemoteMessage;
      }
    } catch (err) {
      log.error(`Invalid message on session ${this.id}:`, err);
      return;
    }
    if (typeof msg !== "object" || msg === null) return;

    // Device plane (RFC 001): routed to the broker, never through the
    // action/state fan-out. Text messages on a live device connection were
    // routed above by their raw `type`; what reaches here is a pre-parsed
    // message from a custom transport (strictly decoded from its JSON form)
    // or device text for a connection without a plane (dropped). EVERY
    // device type goes to the broker — a client `deviceRequest` (which no
    // client may send) on a live id is a wrong-direction violation that
    // terminates that request (D8), on an unknown id it is ignored.
    const type = (msg as { type?: unknown }).type;
    if (type === "deviceRequest" || type === "deviceResponse" || type === "deviceEvent") {
      try {
        this._deviceBroker?.receiveText(text ?? JSON.stringify(msg));
      } catch (err) {
        log.error(`Error handling device message on session ${this.id}:`, err);
      }
      return;
    }

    try {
      switch (msg.type) {
        case "hello": {
          const hello = msg as HelloMessage;
          if (this._helloReceived) {
            // Late hello after the legacy grace path already initialised the
            // session (RFC 001 §2.2): accept the device extension and re-ack
            // without reinitialising app state. Never silently dropped.
            this.lateDeviceHello(hello.device, text);
            break;
          }
          // Everything in a hello is untrusted: shape-check it BEFORE any
          // initializeSession side effect. An invalid device extension
          // disables the device plane; it never throws mid-initialisation.
          await this.initializeSession(
            typeof hello.sessionId === "string" && hello.sessionId ? hello.sessionId : undefined,
            hello.props !== null && typeof hello.props === "object" && !Array.isArray(hello.props)
              ? hello.props
              : undefined,
            this.negotiateDevice(hello.device, text),
            typeof hello.resumeToken === "string" ? hello.resumeToken : undefined,
            parseColorScheme(hello.colorScheme)
          );
          break;
        }

        case "dispatchAction": {
          // Security admission (RFC 001 §5/Phase S): a socket that has not
          // completed the hello handshake may not dispatch — into this
          // session or, via syncActions, into anyone else's.
          if (!this._helloReceived) {
            log.warn(`Session ${this.id}: dispatchAction before hello — rejected`);
            break;
          }
          const action = msg as DispatchActionMessage;
          // Node ids are session-local. Resolve to an engine-validated scoped
          // handler before sending the semantic outcome to another session.
          const retarget = this._retargetNext;
          this._retargetNext = false;
          // Wire input is untrusted: an envelope is authorised against the
          // live tree, anything else against the host's allowlist. What
          // comes out is a resolved action, safe to run here and to replay.
          let resolved: { name: string; payload?: unknown };
          try {
            if (action.action === UI_ACTION_ENVELOPE) {
              resolved = this.resolveUIDispatch(action.payload, retarget);
            } else {
              admitUnboundClientAction(action.action, this.host.unboundClientActions);
              resolved = { name: action.action, payload: action.payload };
            }
          } catch (err) {
            if (!(err instanceof ClientActionRefused)) throw err;
            log.warn(`Session ${this.id}: action "${err.action}" refused — ${err.reason}`);
            break;
          }
          if (this._hosted) {
            // A hosted module whose instance crashed is re-instantiated
            // before its next use; a failing hosted action is reported
            // (diagnostics + the app's error hook), not thrown at the
            // transport.
            await this._hosted.recover();
            if (this._destroyed) return;
            try {
              this.engine.dispatchAction(resolved.name, resolved.payload);
            } catch (err) {
              if (!this._hosted.report(err, { action: resolved.name })) throw err;
            }
          } else {
            this.engine.dispatchAction(resolved.name, resolved.payload);
          }

          if (this.host.syncActions) {
            for (const other of this.host.otherSessions(this)) {
              if (!other._helloReceived) continue;
              // Replayed dispatch: handler contexts constructed inside carry
              // replay provenance, so context.device refuses to open requests
              // (RFC 001 §1.7) — the firewall at the dispatch layer.
              const dispatch = () => {
                try {
                  other.engine.dispatchAction(resolved.name, resolved.payload);
                } catch (err) {
                  if (!other._hosted?.report(err, { action: resolved.name })) throw err;
                }
              };
              if (other._moduleInstance) other._moduleInstance.runReplayed(dispatch);
              else dispatch();
            }
          }
          break;
        }

        case "viewport": {
          // List virtualization (docs/virtualization.md §4). Per client:
          // THIS session's engine only — never replayed to other sessions
          // (syncActions), never an action, never a stateUpdate. The
          // window change streams out through the streaming render
          // callback as ordinary `patch` messages.
          if (!this._helloReceived) break;
          const vp = parseViewport(msg);
          if (!vp) break; // malformed: ignored, no error, no disconnect
          // The engine renders synchronously inside this call; the flag
          // keeps the streaming callback from attaching a stateUpdate to
          // the window's patches (a viewport changes no state) or fanning
          // them out to allow-multiple peers (the window is per client).
          this._viewportRender = true;
          try {
            this.engine.setListViewport(vp.listId, vp.start, vp.end);
          } finally {
            this._viewportRender = false;
          }
          break;
        }

        case "colorScheme": {
          // Per client, like `viewport`: only this session's theme hears
          // it. The theme republishes in a microtask and the change streams
          // out as ordinary `patch` messages; an explicit preference makes
          // it a no-op until the session goes back to "system".
          if (!this._helloReceived) break;
          const scheme = parseColorScheme((msg as { scheme?: unknown }).scheme);
          if (!scheme) break; // malformed: ignored
          this._clientColorScheme = scheme;
          this._theme?.setSystemScheme(scheme);
          break;
        }

        case "updateState": {
          if (!this._helloReceived) {
            log.warn(`Session ${this.id}: updateState before hello — rejected`);
            break;
          }
          // Untrusted like every wire input, and far stronger than an
          // action: it writes state directly. Only a host that asked for it
          // (a development server) applies it.
          if (this.host.clientStateUpdates !== true) {
            if (!this._stateUpdateRefused) {
              this._stateUpdateRefused = true;
              log.warn(
                `Session ${this.id}: updateState refused — clients may not write module state on this server ` +
                  "(a development tool needs `RemoteServer.allowClientStateUpdates()`)"
              );
            }
            break;
          }
          const stateMsg = msg as UpdateStateMessage;
          this.applyStateOverride(stateMsg);

          if (this.host.syncActions) {
            for (const other of this.host.otherSessions(this)) {
              if (!other._helloReceived || !other._moduleInstance) continue;
              other.applyStateOverride(stateMsg);
            }
          }
          break;
        }

        case "subscribeState": {
          this._stateSubscribed = true;
          const wantsModules = (msg as SubscribeStateMessage).modules === true;
          if (wantsModules && !this._stateModules) {
            this._stateModules = true;
            this._lastModulesJson = null;
            // Hand the subscriber the current picture right away (the
            // initial tree predates the subscription).
            if (this._ready) this.flushModulesStream();
          }
          log.info(
            `Session ${this.id} subscribed to state updates${wantsModules ? " (all modules)" : ""}`
          );
          break;
        }

        default:
          // Unknown message type — ignore.
          break;
      }
    } catch (err) {
      log.error(`Error handling message on session ${this.id}:`, err);
    }
  }

  /**
   * Send an outgoing message through this session's transport. Exposed so
   * peer sessions can broadcast to each other (allow-multiple) without
   * touching transport internals.
   */
  send(message: OutgoingMessage): void {
    if (this._destroyed) return;
    try {
      this.transport.send(message);
    } catch (err) {
      log.error(`Failed to send message on session ${this.id}:`, err);
    }
  }

  /**
   * Close the transport WITHOUT expiring the session, so the client's
   * auto-reconnect resumes it (same session id → suspended state restored)
   * against freshly loaded code. Used by hot reload: re-rendering into a
   * live session leaves stale router-cached subtrees and broken reactive
   * wiring, so the reliable reload is a fast reconnect. Close code 1012 =
   * "service restart".
   */
  disconnectForReload(): void {
    this.transport.close(1012, "Hot reload");
  }

  /** The server is stopping: close the transport ("going away"). */
  disconnectForShutdown(): void {
    this.transport.close(1001, "Server stopped");
  }

  /**
   * Notify the client their session is gone and close the transport.
   */
  expireAndClose(reason: "ttl" | "kicked" | "manual"): void {
    if (!this._sessionId) {
      this.transport.close(1000, "Session closed");
      return;
    }
    const expired: SessionExpiredMessage = {
      type: "sessionExpired",
      sessionId: this._sessionId,
      reason,
    };
    this.send(expired);
    this.transport.close(1000, "Session " + reason);
  }

  /**
   * Tear down the session. Call this from the transport adapter when the
   * underlying connection closes, or manually to evict a client.
   *
   * Runs `onDisconnect`, suspends the session so it can be resumed later,
   * and fires the host's `onSessionDestroyed` hook.
   */
  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;

    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }

    const currentState = this._moduleInstance?.getState() ?? {};
    // Take the full snapshot before any teardown mutates module state, and
    // commit it to the host's durable store (if any) so a reconnect within
    // the TTL — even into a fresh process — restores every module.
    const snapshot = this._ready ? this.takeSnapshot() : null;
    if (this._stateStreamTimer) {
      clearTimeout(this._stateStreamTimer);
      this._stateStreamTimer = null;
    }
    if (this._snapshotTimer) {
      clearTimeout(this._snapshotTimer);
      this._snapshotTimer = null;
    }
    if (snapshot && this._sessionId && this.host.saveSnapshot) {
      try {
        await this._snapshotSaving;
        await this.host.saveSnapshot(this._sessionId, snapshot);
      } catch (err) {
        log.error(`Session ${this.id}: snapshot save on close failed:`, err);
      }
    }

    // onDisconnect hook
    if (this._sessionId && this.host.module.handlers.onDisconnect) {
      const session = this.host.sessionManager.getActiveSession(this._sessionId);
      if (session) {
        try {
          await this.host.module.handlers.onDisconnect({
            state: currentState,
            session,
          });
        } catch (err) {
          log.error(`onDisconnect threw on session ${this.id}:`, err);
        }
      }
    }

    // Suspend session if no other connections remain for it
    if (this._sessionId) {
      this.host.sessionManager.untrackConnection(this._sessionId, this);
      if (this.host.sessionManager.getConnectionCount(this._sessionId) === 0) {
        const session = this.host.sessionManager.getActiveSession(
          this._sessionId
        );
        if (session) {
          this.host.sessionManager.suspendSession(
            this._sessionId,
            currentState,
            async (expiredSession) => {
              if (this.host.module.handlers.onExpire) {
                await this.host.module.handlers.onExpire({
                  session: expiredSession,
                });
              }
            },
            snapshot ?? undefined
          );
        }
      }
    }

    // Device broker teardown BEFORE module teardown: loss of broker state is a
    // connection reset (RFC 001 §2.5). Rejects all in-flight device work
    // locally with connectionLost; no cancellation is sent (socket is going).
    if (this._deviceBroker) {
      const plane = this._deviceBroker;
      this._deviceBroker = null;
      plane.close("connectionLost");
    }

    if (this._autoManagedRouter) {
      try {
        await this._autoManagedRouter.stop();
      } catch (err) {
        log.error(`Auto-router stop failed on ${this.id}:`, err);
      }
      this._autoManagedRouter = null;
    }

    const nested = this._nestedInstances;
    this._nestedInstances = [];
    for (const instance of nested) {
      try {
        await instance.destroy();
      } catch (err) {
        log.error(`Nested module destroy() failed on ${this.id}:`, err);
      }
    }

    if (this._moduleInstance) {
      try {
        await this._moduleInstance.destroy();
      } catch (err) {
        log.error(`ModuleInstance.destroy() failed on ${this.id}:`, err);
      }
    }

    // Hosted modules last: in-process teardown hooks above may still read
    // them. Closing destroys every hosted instance (`on_destroyed`) and
    // cancels the session's pending `delay` timers.
    if (this._hosted) {
      const hosted = this._hosted;
      this._hosted = null;
      this._nestedHosted = [];
      try {
        await hosted.close();
      } catch (err) {
        log.error(`Hosted module teardown failed on ${this.id}:`, err);
      }
    }

    this.host.onSessionDestroyed(this, this.toRemoteClient());
    // Ensure `ready` never dangles: if teardown happens before init (e.g.
    // transport dies before hello arrives), unblock any waiter so they can
    // observe `closed` and clean up without deadlocking.
    this._resolveReady();
    this._resolveClosed();
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private setupComponentResolver(): void {
    this.engine.setComponentResolver((componentName, _contextPath) => {
      const comp = this.host.discoveredComponents.get(componentName);
      if (comp) {
        return {
          source: scopeTemplate(componentName, comp.template, comp.module),
          path: componentName,
        };
      }
      // Server-based apps register modules programmatically with inline
      // `.ui()` templates and never populate `discoveredComponents`, so
      // fall back to the HypenApp registry. Without this, a template
      // referencing `Home()` renders an opaque Create the renderer drops.
      const registered = this.host.app?.get(componentName);
      if (registered?.template) {
        return {
          source: scopeTemplate(componentName, registered.template, registered),
          path: componentName,
        };
      }
      return null;
    });
  }

  private registerNestedModules(): void {
    const primary = this.host.moduleName;
    const registered: string[] = [];

    // Route components are mounted (and unmounted / persisted) by the
    // auto-wired ManagedRouter; every other child module with handlers gets
    // one session-lifetime instance here so its actions are routable. With
    // auto-routing disabled the host wires routes itself, so a template that
    // declares Router blocks keeps the legacy register-only behaviour.
    const blocks = this.discoverRouterBlocks();
    const eager = this.autoRouterEnabled || blocks.length === 0;
    const routed = new Set<string>();
    for (const block of blocks) {
      for (const route of block.routes) {
        const component = this.pickComponent(route.elementNames);
        if (component) routed.add(component);
      }
    }
    const mountInstance = (name: string, def: HypenModuleDefinition<any>): boolean => {
      if (isHostedModuleDefinition(def)) {
        // Reserve the scope before the first render, like every other
        // child module: the engine treats a scope nobody registered as a
        // candidate for the primary module, and a routed hosted module is
        // not instantiated until its route is first visited. The runtime
        // swaps the reservation for the component when it mounts.
        this.engine.registerModule(name, [], [], {});
        // A routed one is mounted by the ManagedRouter; any other gets its
        // session-lifetime instance now.
        if (eager && !routed.has(name)) {
          const instance = this.mountHostedModule(def);
          if (instance) this._nestedHosted.push(instance);
        }
        return true;
      }
      if (!eager || routed.has(name) || name.startsWith("__")) return false;
      const instance = new HypenModuleInstance(
        this.engine,
        // The registry key is the engine scope (`module Counter { ... }`);
        // an unnamed definition (`app.defineState(...)`) takes it too.
        // A restored session seeds the instance with its saved state.
        this.seededDefinition(
          { ...def, name: def.name || name } as HypenModuleDefinition<any>,
          name.toLowerCase()
        ),
        undefined,
        this._globalContext,
        this._sessionId ?? undefined
      );
      if (this._deviceBroker) instance.attachDevice(this._deviceBroker);
      this._globalContext.registerModule(name.toLowerCase(), instance);
      instance.onStateChange(() => this.noteModuleStateChange());
      this._nestedInstances.push(instance);
      return true;
    };

    if (this.host.app) {
      for (const [name, def] of this.host.app.components) {
        // The entry is the primary module, whatever name it is served under.
        if (name === primary || def === this.host.module) continue;
        const stateKeys =
          def.initialState !== null && typeof def.initialState === "object"
            ? Object.keys(def.initialState as object)
            : [];
        const snapshot =
          this.peekRestoredState(name.toLowerCase(), def) ??
          (def.initialState !== null && typeof def.initialState === "object"
            ? structuredClone(def.initialState)
            : {});
        if (!mountInstance(name, def)) {
          this.engine.registerModule(
            name,
            def.actions ?? [],
            stateKeys,
            snapshot
          );
        }
        log.debug(
          `Registered nested module "${name}" (${def.actions?.length ?? 0} actions, ${stateKeys.length} state keys)`
        );
        registered.push(name);
      }
    }

    for (const [name, comp] of this.host.discoveredComponents) {
      if (name === primary) continue;
      if (!comp.module) continue;
      if (this.host.app?.has(name)) continue;

      const def = comp.module;

      // Skip pure UI components (no state, no actions, no lifecycle).
      // `loadDiscoveredComponents` creates an auto-stateless module
      // (`app.defineState({}).build()`) for every .hypen file without a
      // sidecar .ts, which means pure UI components like Notifications,
      // Profile, Messages, BottomNav, Feed, etc. all get registered as
      // nested modules. That registration doesn't shadow unscoped
      // `@state.x` bindings (those still hit the primary module), but
      // it does occupy a scope slot the engine may otherwise route
      // dependency updates through — and every extra module carries
      // revision bookkeeping overhead per render. When the module has
      // no state and no actions, registering it is pure noise.
      const hasState =
        def.initialState !== null &&
        typeof def.initialState === "object" &&
        Object.keys(def.initialState as object).length > 0;
      const hasActions = (def.actions?.length ?? 0) > 0;
      if (!hasState && !hasActions) continue;

      const stateKeys =
        def.initialState !== null && typeof def.initialState === "object"
          ? Object.keys(def.initialState as object)
          : [];
      const snapshot =
        this.peekRestoredState(name.toLowerCase(), def) ??
        (def.initialState !== null && typeof def.initialState === "object"
          ? JSON.parse(JSON.stringify(def.initialState))
          : {});
      if (!mountInstance(name, def)) {
        this.engine.registerModule(name, def.actions ?? [], stateKeys, snapshot);
      }
      log.debug(`Registered nested module "${name}" from discovery`);
      registered.push(name);
    }

    // One line per session instead of one per module, and only the
    // modules an app author actually wrote — framework builtins
    // (`__Router`, `__Route`, `__Link`, ...) self-register in the shared
    // app registry on import and are pure noise at info level; the
    // per-module lines above remain available under debug logging.
    const visible = registered.filter((name) => !name.startsWith("__"));
    if (visible.length > 0) {
      log.info(
        `Registered ${visible.length} nested module${visible.length === 1 ? "" : "s"}: ${visible.join(", ")}`
      );
    }
  }

  /**
   * Create the session's instance of a hosted module and make it reachable
   * (`context.getModule`). `null` — after an error naming the module — when
   * this host cannot run hosted modules.
   */
  private mountHostedModule(def: HostedModuleDefinition): HostedModuleInstance | null {
    if (!this._hosted) {
      log.error(
        `Session ${this.id}: "${def.name}" is a hosted (WASM) module (${def.hosted.declaredAt}), but this ` +
          "host cannot run hosted modules. Serve the app with @hypen-space/server's RemoteServer."
      );
      return null;
    }
    const instance = this._hosted.mount(def, this.hostedMountOptions(def));
    this._globalContext.registerModule(def.name.toLowerCase(), instance);
    instance.onStateChange(() => this.noteModuleStateChange());
    return instance;
  }

  /**
   * A route's hosted module. The router registers it in the global context
   * itself; without a runtime the instance is an inert stand-in, so the
   * route still renders its template.
   */
  private mountHostedForRoute(def: HostedModuleDefinition): HostedModuleInstance {
    if (!this._hosted) {
      log.error(
        `Session ${this.id}: "${def.name}" is a hosted (WASM) module (${def.hosted.declaredAt}), but this ` +
          "host cannot run hosted modules. Serve the app with @hypen-space/server's RemoteServer."
      );
      return inertHostedInstance(def.name.toLowerCase());
    }
    const instance = this._hosted.mount(def, this.hostedMountOptions(def));
    instance.onStateChange(() => this.noteModuleStateChange());
    return instance;
  }

  /**
   * A restored session hands a hosted module the state it had in the
   * previous incarnation (consumed: a later re-mount starts from `init`).
   * The state lives in the component, so there is no `initialState` to
   * merge it onto — the module accepts it or is re-initialised.
   */
  private hostedMountOptions(def: HostedModuleDefinition): { state: Record<string, unknown> } | undefined {
    const scope = def.name.toLowerCase();
    if (!this._restoreModules.has(scope)) return undefined;
    const saved = this._restoreModules.get(scope);
    this._restoreModules.delete(scope);
    if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return undefined;
    return { state: JSON.parse(JSON.stringify(saved)) as Record<string, unknown> };
  }

  /** The session's hosted-module runtime, or `null` (no hosted modules). */
  get hostedModules(): HostedModuleSession | null {
    return this._hosted;
  }

  // ------------------------------------------------------------------
  // session snapshots (hibernation wake / hot-reload resume)
  // ------------------------------------------------------------------

  /**
   * Everything needed to rebuild this session elsewhere: every live module's
   * state (plus restored states of route modules not re-mounted yet) and
   * the client-visible tree shape.
   */
  takeSnapshot(): SessionSnapshot {
    const modules: Record<string, unknown> = {};
    for (const [id, state] of this._restoreModules) modules[id] = state;
    try {
      Object.assign(modules, this._globalContext.getGlobalState());
    } catch (err) {
      log.error(`Session ${this.id}: module state snapshot failed:`, err);
    }
    // A hosted module that is not running (it could not start, or crashed)
    // has no state to come back to: resuming it would skip its `init`.
    try {
      for (const [scope, state] of Object.entries(this._hosted?.resumableStates?.() ?? {})) {
        if (state === null) delete modules[scope];
        else modules[scope] = state;
      }
    } catch (err) {
      log.error(`Session ${this.id}: hosted module state snapshot failed:`, err);
    }
    const tree = this.shadow.serialize();
    return {
      v: SESSION_SNAPSHOT_VERSION,
      savedAt: Date.now(),
      modules,
      ...(tree ? { tree } : {}),
      ...(this._i18n ? { locale: this._i18n.locale } : {}),
      ...(this._theme ? { scheme: this._theme.preference } : {}),
      ...(this._sessionId && this.host.sessionManager.requiresResumeToken(this._sessionId)
        ? { device: true as const }
        : {}),
    };
  }

  /**
   * Note a change that the durable snapshot must capture. Coalesced: the
   * save runs once per burst (a macrotask later), or right away when the
   * host calls `flushSnapshot()` after handling a message.
   */
  private markSnapshotDirty(): void {
    if (!this.host.saveSnapshot || this._destroyed || !this._ready) return;
    this._snapshotDirty = true;
    if (this._snapshotTimer) return;
    this._snapshotTimer = setTimeout(() => {
      this._snapshotTimer = null;
      void this.flushSnapshot();
    }, 0);
  }

  /** A module instance's state changed: snapshot it, stream it to subscribers. */
  private noteModuleStateChange(): void {
    this.markSnapshotDirty();
    if (!this._stateSubscribed || !this._stateModules || this._destroyed || !this._ready) return;
    if (this._stateStreamTimer) return;
    // Coalesced a macrotask later: the observable-state flush (a microtask)
    // and the render it triggers land first, so a change that rendered was
    // already streamed with its patch and is skipped as a duplicate here.
    this._stateStreamTimer = setTimeout(() => {
      this._stateStreamTimer = null;
      this.flushModulesStream();
    }, 0);
  }

  /** Lowercase module id → state for every module on this connection. */
  moduleStates(): Record<string, unknown> {
    try {
      return this._globalContext.getGlobalState();
    } catch (err) {
      log.error(`Session ${this.id}: module state read failed:`, err);
      return {};
    }
  }

  /**
   * The `stateUpdate` for the current state. `withModules` adds every
   * module's state (clients that subscribed with `{ modules: true }`).
   */
  private buildStateUpdate(withModules: boolean): StateUpdateMessage {
    const message: StateUpdateMessage = {
      type: "stateUpdate",
      module: this.host.moduleName,
      state: this._moduleInstance?.getState() ?? {},
      revision: this._revision,
    };
    if (withModules) message.modules = this.moduleStates();
    return message;
  }

  /** Send a modules stateUpdate unless nothing changed since the last one. */
  private flushModulesStream(): void {
    if (!this._stateSubscribed || !this._stateModules || this._destroyed) return;
    const modules = this.moduleStates();
    const json = safeJson(modules);
    if (json !== null && json === this._lastModulesJson) return;
    this._lastModulesJson = json;
    this.send({
      type: "stateUpdate",
      module: this.host.moduleName,
      state: this._moduleInstance?.getState() ?? {},
      revision: this._revision,
      modules,
    });
  }

  /**
   * Apply a client `updateState` (e.g. Studio time-travel). `modules`, when
   * present, overrides each listed module (lowercase id) — every live module
   * on the connection, the primary included; `state` patches the primary
   * unless `modules` already carries it (legacy clients send `state` only).
   */
  private applyStateOverride(message: UpdateStateMessage): void {
    const modules = isPlainObject(message.modules) ? message.modules : null;
    const primaryId = this.host.moduleName.toLowerCase();
    if (!modules || !Object.prototype.hasOwnProperty.call(modules, primaryId)) {
      if (isPlainObject(message.state)) this._moduleInstance?.updateState(message.state);
    }
    if (!modules) return;
    for (const [id, state] of Object.entries(modules)) {
      if (!isPlainObject(state)) continue;
      if (this._globalContext.hasModule(id)) {
        try {
          this._globalContext.getModule(id).setState(state);
        } catch (err) {
          log.error(`Session ${this.id}: updateState for module "${id}" failed:`, err);
        }
      } else if (this._restoreModules.has(id)) {
        // A restored route module not constructed yet: seed it instead.
        this._restoreModules.set(id, state);
      }
    }
  }

  /**
   * Commit a pending snapshot to the host's durable store now. Hosts that
   * can be evicted between messages (a hibernating Durable Object) await
   * this after every message so the state that message produced is durable
   * before the runtime may drop the process.
   */
  async flushSnapshot(): Promise<void> {
    // Let the observable-state flush (a microtask) and any patches it
    // renders land first.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await this._snapshotSaving;
    if (!this._snapshotDirty || !this.host.saveSnapshot || !this._sessionId || this._destroyed) {
      return;
    }
    this._snapshotDirty = false;
    const snapshot = this.takeSnapshot();
    const sessionId = this._sessionId;
    const saving = (async () => {
      try {
        await this.host.saveSnapshot!(sessionId, snapshot);
      } catch (err) {
        log.error(`Session ${this.id}: snapshot save failed:`, err);
      }
    })();
    this._snapshotSaving = saving;
    await saving;
    if (this._snapshotSaving === saving) this._snapshotSaving = null;
  }

  /** The host's stored snapshot for `sessionId`, if valid and within the TTL. */
  private async loadHostSnapshot(
    sessionId: string,
    trustedRecovery: boolean
  ): Promise<SessionSnapshot | null> {
    if (!this.host.loadSnapshot) return null;
    let stored: unknown;
    try {
      stored = await this.host.loadSnapshot(sessionId);
    } catch (err) {
      log.error(`Session ${this.id}: snapshot load failed:`, err);
      return null;
    }
    if (!isSessionSnapshot(stored)) return null;
    const ttlMs = this.host.sessionManager.getTtl() * 1000;
    if (Date.now() - stored.savedAt > ttlMs) return null;
    // A device session resumes only with its resume token (RFC 001 §5);
    // the stored snapshot cannot check one, so only the server-owned
    // recovery channel may restore it.
    if (stored.device && !trustedRecovery) return null;
    return stored;
  }

  /** Make `snapshot` the source of this session's module states and old tree. */
  private adoptSnapshot(snapshot: SessionSnapshot): void {
    this._restoreModules = new Map(Object.entries(snapshot.modules ?? {}));
    if (snapshot.tree && Array.isArray(snapshot.tree.ids)) {
      this._previousTree = snapshot.tree;
      this._previousTreeUntil = Date.now() + PREVIOUS_TREE_WINDOW_MS;
    }
    log.info(
      `Session ${this.id}: restoring ${this._restoreModules.size} module state(s) from snapshot`
    );
  }

  /**
   * Consume the restored state for `moduleId`, merged onto the definition's
   * current initial state under the state-shape rule (`mergeRestoredState`).
   */
  private takeRestoredState(
    moduleId: string,
    definition: HypenModuleDefinition<any>
  ): unknown {
    if (!this._restoreModules.has(moduleId)) return undefined;
    const saved = this._restoreModules.get(moduleId);
    this._restoreModules.delete(moduleId);
    return JSON.parse(JSON.stringify(mergeRestoredState(definition.initialState, saved)));
  }

  /**
   * The restored state for `moduleId` WITHOUT consuming it — used to
   * pre-register a routed module's engine scope so the initial tree already
   * renders it with its restored state (the ManagedRouter consumes it when
   * it constructs the instance).
   */
  private peekRestoredState(
    moduleId: string,
    definition: HypenModuleDefinition<any>
  ): unknown {
    if (!this._restoreModules.has(moduleId)) return undefined;
    return JSON.parse(
      JSON.stringify(mergeRestoredState(definition.initialState, this._restoreModules.get(moduleId)))
    );
  }

  /** `def` seeded with the restored state of `moduleId`, or `def` itself. */
  private seededDefinition<D extends HypenModuleDefinition<any>>(def: D, moduleId: string): D {
    const seeded = this.takeRestoredState(moduleId, def);
    return seeded === undefined ? def : ({ ...def, initialState: seeded } as D);
  }

  /**
   * Resolve a `__hypen_dispatch` envelope. Node ids are engine-local: after
   * a hibernation wake the client still addresses the PREVIOUS engine's
   * nodes until it has applied the new initial tree. Such an id is mapped,
   * by its structural position in the snapshotted tree, onto the node at
   * the same position in the rebuilt tree — unconditionally for the
   * message that woke the host, and as a fallback for any other message
   * whose target the new engine rejects as stale (shortly after a wake).
   */
  private resolveUIDispatch(
    payload: unknown,
    retarget: boolean
  ): { name: string; payload?: unknown } {
    if (retarget) {
      const mapped = this.retargetEnvelope(payload);
      if (mapped !== null) {
        try {
          return resolveClientEnvelope(this.engine, mapped);
        } catch (err) {
          log.warn(`Session ${this.id}: re-targeted dispatch rejected, trying as sent`, err);
        }
      }
    }
    try {
      return resolveClientEnvelope(this.engine, payload);
    } catch (err) {
      const mapped = this.retargetEnvelope(payload);
      if (mapped === null) throw err;
      log.info(`Session ${this.id}: re-targeting a dispatch addressed to the previous tree`);
      return resolveClientEnvelope(this.engine, mapped);
    }
  }

  /** The envelope with `node` / `fromNode` mapped onto the current tree, or null. */
  private retargetEnvelope(payload: unknown): Record<string, unknown> | null {
    const tree = this._previousTree;
    if (!tree) return null;
    if (Date.now() > this._previousTreeUntil) {
      this._previousTree = null;
      return null;
    }
    if (payload === null || typeof payload !== "object") return null;
    const envelope = payload as Record<string, unknown>;
    const map = (id: unknown): string | null => {
      if (typeof id !== "string") return null;
      const path = snapshotPath(tree, id);
      return path ? this.shadow.resolvePath(path) : null;
    };
    const node = map(envelope.node);
    if (node === null) return null;
    const out: Record<string, unknown> = { ...envelope, node };
    if (envelope.fromNode !== undefined) {
      const from = map(envelope.fromNode);
      if (from === null) return null;
      out.fromNode = from;
    }
    return out;
  }

  private async initializeSession(
    requestedSessionId: string | undefined,
    props: Record<string, any> | undefined,
    deviceAck?: DeviceAck,
    resumeToken?: string,
    colorScheme?: "light" | "dark"
  ): Promise<void> {
    if (this._helloReceived || this._destroyed) return;
    // `deviceAck` is the handshake selection (RFC 001 §2.2), negotiated
    // before any side effect: a negotiation failure only disables the
    // device plane.
    this._helloReceived = true;
    log.info(
      `Initializing session for ${this.id} (sessionId: ${requestedSessionId ?? "new"})`
    );

    if (this.helloTimeout) {
      clearTimeout(this.helloTimeout);
      this.helloTimeout = null;
    }

    let session: Session;
    let isNew = true;
    let isRestored = false;
    let restoredState: unknown = null;
    let snapshot: SessionSnapshot | null = null;

    const sm = this.host.sessionManager;

    // Resume credential (RFC 001 §5 / Phase S): the public session id alone
    // never resumes (or, under kick-old, takes over) a session that
    // negotiated a device plane — the hello must also present the
    // server-issued resume token. A missing/mismatched token is a NEW
    // session, never an error or a hijack. A UI-only session keeps the
    // legacy id-only resume. The transport-owned recovery id (Cloudflare
    // hibernation attachment) is server-authenticated and needs no token.
    if (
      requestedSessionId &&
      sm.requiresResumeToken(requestedSessionId) &&
      requestedSessionId !== this.recoverySessionId &&
      !sm.verifyResumeToken(requestedSessionId, resumeToken)
    ) {
      log.info(`Session ${this.id}: resume of ${requestedSessionId} without a valid resume token — new session`);
      requestedSessionId = undefined;
    }

    if (requestedSessionId) {
      const resumed = sm.resumeSession(requestedSessionId);
      if (resumed) {
        session = resumed.session;
        restoredState = resumed.savedState;
        snapshot = resumed.snapshot ?? null;
        isNew = false;
        isRestored = true;
      } else {
        const activeSession = sm.getActiveSession(requestedSessionId);
        if (activeSession) {
          const allowed = this.resolveConcurrentConnection(
            activeSession,
            props
          );
          if (!allowed) return;
          session = activeSession;
          isNew = false;
        } else if (requestedSessionId === this.recoverySessionId) {
          // A hibernated host has lost its in-memory SessionManager, but the
          // transport still carries the server-issued id. Re-adopt that id so
          // session-keyed module persistence resolves the same storage key,
          // and restore the session snapshot the host persisted before the
          // eviction (every module's state, the route, the tree shape).
          snapshot = this.host.loadSnapshot
            ? await this.loadHostSnapshot(requestedSessionId, true)
            : null;
          if (this._destroyed) return;
          session = sm.recoverSession(requestedSessionId, props);
          isNew = false;
          isRestored = true;
        } else {
          // Unknown in memory, but a durable host (an evicted Durable
          // Object) may still hold its snapshot: a client reconnecting
          // with a fresh socket resumes it like an in-memory suspended
          // session (UI-only sessions resume by id, RFC 001 §5; a device
          // session's snapshot is never restored by id alone).
          const stored = this.host.loadSnapshot
            ? await this.loadHostSnapshot(requestedSessionId, false)
            : null;
          if (this._destroyed) return;
          if (stored && sm.getActiveSession(requestedSessionId) === null) {
            snapshot = stored;
            session = sm.recoverSession(requestedSessionId, props);
            isNew = false;
            isRestored = true;
          } else {
            session = sm.createSession(props);
          }
        }
      }
    } else {
      session = sm.createSession(props);
    }

    this._sessionId = session.id;
    this._ackIsNew = isNew;
    sm.trackConnection(session.id, this);
    // A fresh resume credential per acknowledged connection (rotated on
    // every resume; the previous one stops working). Always issued; it is
    // required on resume only once the session negotiated a device plane.
    this._resumeToken = sm.issueResumeToken(session.id);

    // i18n: each session gets its own active locale over the host's shared
    // catalogs, published before the module is created and the UI renders.
    // A restored session (in-memory resume or a durable snapshot after
    // hibernation) comes back in the locale it was using.
    if (this.host.i18n && !this._i18n) {
      const i18n = this.host.i18n.fork(snapshot?.locale);
      this._i18n = i18n;
      this._globalContext.setI18n(i18n);
      await i18n.ready;
      if (this._destroyed) return;
      i18n.attach(this.engine);
      // A locale switch is session state the durable snapshot must carry.
      i18n.onChange(() => this.markSnapshotDirty());
    }

    // Theme: same shape as i18n — a per-session scheme preference over the
    // host's shared tokens, published before the first render and restored
    // from the snapshot.
    if (this.host.theme && !this._theme) {
      const theme = this.host.theme.fork(snapshot?.scheme);
      // The client's system scheme (hello, or a `colorScheme` message that
      // raced session setup) applies before the first publish.
      const system = this._clientColorScheme ?? colorScheme;
      if (system) theme.setSystemScheme(system);
      this._theme = theme;
      this._globalContext.setTheme(theme);
      theme.attach(this.engine);
      theme.onChange(() => this.markSnapshotDirty());
    }

    // The broker is built before the ack is sent: `device` is only
    // acknowledged when a broker actually stands behind it.
    const devicePlane = deviceAck ? this.buildDevicePlane(deviceAck) : null;
    const ackedDevice = devicePlane ? deviceAck : undefined;
    const sessionAck: SessionAckMessage = {
      type: "sessionAck",
      sessionId: session.id,
      isNew,
      isRestored,
      ...(this._resumeToken ? { resumeToken: this._resumeToken } : {}),
      ...(ackedDevice ? { device: ackedDevice } : {}),
    };
    try {
      this.send(sessionAck);
      log.info(`Sent sessionAck to ${this.id} (session: ${session.id})`);

      // Create ModuleInstance HERE (not in constructor) so that onCreated fires
      // right before renderSource. See original server.ts comment for why.
      if (snapshot) this.adoptSnapshot(snapshot);
      if (!this._moduleInstance) {
        this._moduleInstance = new HypenModuleInstance(
          this.engine,
          this.seededDefinition(this.host.module, this.host.moduleName.toLowerCase()),
          undefined,
          this._globalContext,
          session.id,
          // The entry backs the engine's primary slot even when it is a
          // named module (`app.module("Counter")…`), so an unwrapped
          // template still binds `@{state.*}` and `@actions.*` to it.
          { primary: true }
        );
        this._globalContext.registerModule(
          this.host.moduleName.toLowerCase(),
          this._moduleInstance
        );
        this._moduleInstance.onStateChange(() => this.noteModuleStateChange());
      }
    } catch (err) {
      // The built-but-unstarted broker owns WASM memory: release it.
      devicePlane?.close("connectionLost");
      throw err;
    }

    if (devicePlane && ackedDevice) this.startDevicePlane(devicePlane, ackedDevice);

    if (isRestored) {
      // With a snapshot the primary was already seeded from it (under the
      // state-shape rule); the raw `savedState` must not be re-applied on
      // top — it could re-add keys the reloaded code removed.
      await this.triggerReconnect(session, snapshot ? null : restoredState);
    }

    await this._moduleInstance.waitForReady();

    // Hosted (WASM-component) modules: the provider installs this session's
    // module host — its own component instances and its own storage — on
    // the engine before any module mounts. Hosts without hosted modules
    // have no provider and skip all of it.
    if (this.host.hostedModules && !this._hosted) {
      try {
        this._hosted = await this.host.hostedModules.openSession({
          engine: this.engine,
          session,
          navigate: (path) => {
            const router = this._router;
            if (!router) return false;
            router.push(path);
            return true;
          },
        });
      } catch (err) {
        // Reported per module by the provider where it can; whatever is
        // left must not take the in-process half of the app down with it.
        log.error(`Session ${this.id}: hosted modules unavailable:`, err);
      }
      if (this._destroyed) return;
    }

    this.registerNestedModules();
    // Child modules' onCreated mutations belong in the initial tree too.
    await Promise.all(this._nestedInstances.map((i) => i.waitForReady()));
    await Promise.all(this._nestedHosted.map((i) => i.waitForReady()));

    // Flush state proxy microtasks so onCreated mutations propagate.
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    // Capture initial render patches (initial tree + any re-render from onCreated state).
    // `batchAnimation` preludes are dropped: a stamp scopes exactly ONE batch
    // (first-patch contract), and concatenating accumulated batches into a
    // single initialTree array would let a stray prelude over-scope onto
    // patches from other batches — the initial tree never animates anyway.
    const initialPatches: Patch[] = [];
    this.shadow.reset();
    this.engine.setRenderCallback((patches) => {
      const expanded = this.templateExpander
        .expand(patches)
        .filter((p) => p.type !== "batchAnimation");
      this.shadow.apply(expanded);
      initialPatches.push(...expanded);
    });

    try {
      this.engine.renderSource(this.host.ui);
    } catch (err) {
      log.error(`Failed to render UI for ${this.id}:`, err);
      this.transport.close(1011, "Render failed");
      return;
    }

    // Switch to the streaming callback for subsequent patches.
    this.setupStreamingRenderCallback();

    const initialMessage: InitialTreeMessage = {
      type: "initialTree",
      module: this.host.moduleName,
      state: this._moduleInstance.getState(),
      patches: initialPatches,
      revision: 0,
    };
    this.send(initialMessage);
    log.info(
      `Sent initialTree to ${this.id} (${initialPatches.length} patches)`
    );

    this.host.onSessionReady(this, this.toRemoteClient());
    this._ready = true;
    this._resolveReady();
    // A modules subscription that arrived before the initial tree gets its
    // first picture now.
    if (this._stateModules) this.flushModulesStream();
    // First durable snapshot: a session that is never touched again must
    // still be restorable (its session id now lives in the client).
    this.markSnapshotDirty();

    // Activate the primary module so single-screen apps have a live
    // activation authority for device work (RFC 001 §6 Phase 2). Under
    // ManagedRouter, route modules are activated by the router as usual.
    // (The core.capabilities stream already opened in startDevicePlane, before
    // this or any other module callback can request device work.)
    try {
      await this._moduleInstance.activate();
    } catch (err) {
      log.error(`Primary module activate() failed on ${this.id}:`, err);
    }
    // Hosted child modules mounted in a template are on screen for the
    // session's lifetime: activate them (`on_activated` is where a
    // component subscribes to other modules' state).
    for (const instance of this._nestedHosted) {
      await instance.activate();
    }

    // Auto-wire a ManagedRouter from the template's own Router {} blocks.
    // The user gets routing "for free" from the DSL — no addRoute calls
    // in their server code. Guarded by `_autoRouterEnabled` so callers
    // that want bespoke wiring can opt out via
    // `RemoteServer.disableAutoRouter()`.
    if (this.autoRouterEnabled) {
      this.autoWireManagedRouter();
    }
  }

  /**
   * Parse Router {} blocks out of the primary template and spin up a
   * per-session ManagedRouter bound to the shared engine, auto-adding
   * one route per Route() — components resolved from the HypenApp
   * registry. The primary module's `location` field (if present) is
   * kept in sync with the router path so the Router IR re-renders on
   * navigation.
   *
   * Both top-level routers (`moduleScope` = primary / unscoped) and
   * routers nested inside per-route module templates are registered
   * here, flattened into a single route table against the session's
   * `HypenRouter`. The URL is a single string, so nested-router routes
   * share the parent's URL space — authors who want sub-path semantics
   * must spell out the full prefix in their `Route(path: ...)`. On
   * pattern conflicts (multiple routes matching the same path),
   * `ManagedRouter` picks first-match, and the engine emits routers
   * in outer→inner order so primary routes win ties naturally.
   */
  private autoWireManagedRouter(): void {
    // A registry is only needed to resolve component-backed routes; inline
    // routes (`Route(path) { ...markup... }`) need none. Fall back to an empty
    // registry so a single-module app with an inline `Router {}` still gets its
    // `@router.push` handler + `state.location` mirror wired.
    const app = this.host.app ?? new HypenAppClass();
    const discovered = this.discoverRouterBlocks();
    if (discovered.length === 0) return;

    // Build a single top-level ManagedRouter covering every route from
    // every discovered router block (primary AND nested). Multiple
    // `Router {}` blocks flatten into one route list — the engine's
    // own Router IR still renders them independently, but the SDK only
    // needs a single `HypenRouter` per session.
    const router = new HypenRouter();
    // Reuse the session's shared global context (the primary module is
    // already registered in it) rather than minting a second one.
    const globalContext = this._globalContext;
    const managed = new ManagedRouter(router, this.engine, app, globalContext, {
      // Routed modules share this connection's device broker (RFC 001 §2.7):
      // each owns its own instance id / activations, swept by its lifecycle.
      onModuleCreated: (instance) => {
        if (this._deviceBroker) instance.attachDevice(this._deviceBroker);
        instance.onStateChange(() => this.noteModuleStateChange());
        // A route module joining the session is news for module-state
        // subscribers too (Studio's State panel), even before it changes.
        this.noteModuleStateChange();
      },
      // A restored session seeds each route module, as it is first
      // constructed, with the state it had in the previous incarnation.
      initialStateFor: (moduleId, definition) => this.takeRestoredState(moduleId, definition),
      createHostedInstance: (_moduleId, definition) => {
        const instance = this.mountHostedForRoute(definition);
        this.noteModuleStateChange();
        return instance;
      },
    });
    this._router = router;
    const primary = this._moduleInstance;

    let added = 0;
    const seenPaths = new Set<string>();
    for (const block of discovered) {
      for (const route of block.routes) {
        // First path wins — outer Router blocks emit first.
        if (seenPaths.has(route.path)) {
          log.debug(
            `Auto-router: path "${route.path}" already registered; ignoring nested duplicate`
          );
          continue;
        }
        const component = this.pickComponent(route.elementNames);
        if (!component) {
          log.debug(
            `Auto-router: no registered module matched route "${route.path}" — skipping`
          );
          continue;
        }
        managed.addRoute({ path: route.path, component });
        seenPaths.add(route.path);
        added += 1;
      }
    }

    // `added` counts component-backed routes (mounted via ManagedRouter).
    // Routes can also be fully INLINE — `Route(path: "/x") { ...markup... }`
    // with no component — in which case the engine's own Router IR renders
    // them straight from `state.location`, and there's nothing for
    // ManagedRouter to mount. We still need the URL→`location` mirror and the
    // `@router.push` action handler so navigation works. So: bail only if no
    // Router blocks were discovered at all; otherwise wire the router even
    // when `added === 0`.
    const locationKey = this.primaryHasLocationKey() ? "location" : null;
    if (added === 0 && !locationKey) {
      // No component routes and no `location` state to drive inline routes —
      // nothing this router could affect.
      log.debug(`Auto-router: nothing to mount for ${this.id}`);
      return;
    }

    // Mirror router path into primary module state's `location` so the
    // engine-level Router IR reconciles to the matching Route subtree.
    // Deferring via `queueMicrotask` keeps the engine write off the
    // synchronous notify path (Rust rejects re-entrant WASM state
    // proxy calls).
    if (locationKey) {
      // Persistence is loaded before auto-wiring. Seed the windowless router
      // from that restored location before any subscribers are attached;
      // otherwise its default `/` is immediately mirrored back into state
      // and a hibernation wake silently replaces the restored detail route
      // with Home before the triggering action runs.
      const restoredLocation = (
        primary?.getState() as Record<string, unknown> | undefined
      )?.[locationKey];
      if (typeof restoredLocation === "string" && restoredLocation) {
        router.replace(restoredLocation);
      }

      router.onNavigate((rs) => {
        const path = rs.currentPath;
        // Write `location` only once ManagedRouter has mounted/activated the
        // target module, so the navigation batch renders the route with the
        // state `onActivated` wrote (e.g. a resolved `.sharedElement` key)
        // instead of an empty first frame. The microtask hop lets
        // `handleRouteChange` chain its navPromise first (this listener is
        // registered before `managed.start()`); the cap keeps a slow
        // `onActivated` (I/O) from stalling navigation.
        queueMicrotask(async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            managed.waitForNavigation(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, LOCATION_MIRROR_WAIT_MS);
            }),
          ]);
          clearTimeout(timer);
          // A newer navigation superseded this one; its own mirror writes.
          if (router.getCurrentPath() !== path) return;
          try {
            const state = this._moduleInstance?.getState() as
              | Record<string, unknown>
              | undefined;
            // Skip when already in sync — this mirror and the state →
            // router one below would otherwise ping-pong.
            if (state?.[locationKey] === path) return;
            this._moduleInstance?.updateState({ [locationKey]: path });
          } catch (err) {
            log.error(`Auto-router: state.${locationKey} sync failed:`, err);
          }
        });
      });

      // Mirror the other direction too: templates commonly navigate by
      // mutating `state.location` from a module action (the scaffold's
      // `@actions.navigate`). The engine's Router IR follows that state
      // directly, but module mount/unmount and per-route action handlers
      // follow the HypenRouter — without this push, navigating via a state
      // mutation renders the new route while its module (and thus its
      // actions) never activates.
      if (primary) {
        primary.onStateChange(() => {
          try {
            const loc = (primary.getState() as Record<string, unknown>)?.[
              locationKey
            ];
            if (typeof loc === "string" && loc && loc !== router.getCurrentPath()) {
              router.push(loc);
            }
          } catch (err) {
            log.error(`Auto-router: ${locationKey} → router sync failed:`, err);
          }
        });
      }
    }

    // `start()` installs the `@router.push`/`@router.back`/... action handlers
    // and subscribes the router. Needed for both component and inline routes.
    // Published before `start()` mounts the first route, so a late device
    // hello racing initialisation still reaches every routed instance.
    this._autoManagedRouter = managed;
    managed.start();
    // HypenRouter doesn't fire onNavigate on subscribe; kick an
    // explicit push so the initial route mounts.
    router.push(router.getCurrentPath());
  }

  /**
   * Router blocks of the primary template AND every child template
   * (primary first). Parsed once per session and shared by nested-module
   * registration and the auto-wired ManagedRouter.
   */
  private _routerBlocks: ReturnType<BaseEngine["discoverRouters"]> | null = null;
  private discoverRouterBlocks(): ReturnType<BaseEngine["discoverRouters"]> {
    if (this._routerBlocks) return this._routerBlocks;
    // Collect router blocks from both the primary template AND every
    // discovered child component template. `discoverRouters` walks a
    // single IR tree and does not resolve `Foo()` component references
    // — child templates live in separate source strings in
    // `host.discoveredComponents`. Running discover on each separately
    // and concatenating (primary first) gives us the true cross-tree
    // router inventory. Without this pass, a nested `module Home {
    // Router { ... } }` block declared in `Home/component.hypen`
    // (the canonical `.source()`-discovery shape) is silently
    // invisible to the SDK and the route never mounts.
    const discovered: ReturnType<BaseEngine["discoverRouters"]> = [];
    const runDiscover = (source: string, label: string): void => {
      try {
        const blocks = this.engine.discoverRouters(source);
        for (const b of blocks) discovered.push(b);
      } catch (err) {
        log.error(`Auto-router: discoverRouters failed on ${label}:`, err);
      }
    };
    runDiscover(this.host.ui, this.id);
    for (const [name, comp] of this.host.discoveredComponents) {
      if (comp.template) runDiscover(comp.template, `${this.id} / ${name}`);
    }
    // Server-based apps carry child templates in the HypenApp registry
    // (`.module("Name").ui(...)`) instead of `discoveredComponents` —
    // scan those too so their nested Router blocks mount.
    if (this.host.app) {
      for (const [name, def] of this.host.app.components) {
        if (name === this.host.moduleName || def === this.host.module) continue;
        if (this.host.discoveredComponents.has(name)) continue;
        if (def.template) runDiscover(def.template, `${this.id} / ${name}`);
      }
    }
    this._routerBlocks = discovered;
    return discovered;
  }

  /** Pick the first element name that resolves to a registered module. */
  private pickComponent(elementNames: string[]): string | null {
    const app = this.host.app;
    if (!app) return null;
    for (const name of elementNames) {
      if (app.has(name)) return name;
    }
    return null;
  }

  /** Does the primary module's initial state have a `location` field? */
  private primaryHasLocationKey(): boolean {
    const state = this._moduleInstance?.getState();
    return (
      state !== null &&
      state !== undefined &&
      typeof state === "object" &&
      "location" in state
    );
  }

  private setupStreamingRenderCallback(): void {
    this.engine.setRenderCallback((patches) => {
      if (this._destroyed) return;
      // Lower template patches ONCE, before the message object is built —
      // the same patchMessage fans out to allow-multiple peers below.
      patches = this.templateExpander.expand(patches);
      this.shadow.apply(patches);
      this.markSnapshotDirty();
      this._revision++;
      log.info(
        `Streaming ${patches.length} patches to ${this.id} (rev ${this._revision})`
      );

      const patchMessage: PatchMessage = {
        type: "patch",
        module: this.host.moduleName,
        patches,
        revision: this._revision,
      };
      this.send(patchMessage);

      // A viewport-driven render only moves THIS client's list window: no
      // state changed, and no peer shares the window (§4).
      if (this._viewportRender) return;

      if (this._stateSubscribed && this._moduleInstance) {
        const stateMessage = this.buildStateUpdate(this._stateModules);
        if (stateMessage.modules) this._lastModulesJson = safeJson(stateMessage.modules);
        this.send(stateMessage);
      }

      // allow-multiple: fan out to other sessions sharing our sessionId.
      if (
        this._sessionId &&
        this.host.sessionManager.getConcurrentPolicy() === "allow-multiple"
      ) {
        for (const peer of this.host.sessionsForId(this._sessionId)) {
          if (peer === this) continue;
          peer.send(patchMessage);
          if (peer._stateSubscribed && this._moduleInstance) {
            peer.send(this.buildStateUpdate(peer._stateModules));
          }
        }
      }
    });
  }

  private resolveConcurrentConnection(
    existingSession: Session,
    _props: Record<string, any> | undefined
  ): boolean {
    const policy = this.host.sessionManager.getConcurrentPolicy();

    switch (policy) {
      case "kick-old": {
        for (const peer of this.host.sessionsForId(existingSession.id)) {
          if (peer === this) continue;
          peer.expireAndClose("kicked");
        }
        return true;
      }
      case "reject-new": {
        this.expireAndClose("kicked");
        return false;
      }
      case "allow-multiple":
      default:
        return true;
    }
  }

  private async triggerReconnect(
    session: Session,
    savedState: unknown
  ): Promise<void> {
    const handler = this.host.module.handlers.onReconnect;
    if (!handler) {
      // No handler: restore the suspended state automatically — resuming a
      // session and then discarding the state it was suspended with would
      // make resume a no-op. Defining `onReconnect` takes over the
      // decision (call `restore()` yourself, or don't).
      if (savedState !== null && typeof savedState === "object") {
        this._moduleInstance?.updateState(
          savedState as Record<string, unknown>
        );
      }
      return;
    }

    const restore = (state: unknown) => {
      if (state === null || typeof state !== "object") {
        log.warn(
          "restore() called with non-object state, ignoring:",
          typeof state
        );
        return;
      }
      this._moduleInstance?.updateState(state as Record<string, unknown>);
    };

    await handler({ session, restore });
    // `savedState` is threaded through for handlers that don't call restore().
    void savedState;
  }
}

// ---------------------------------------------------------------------------
// Built-in transports
// ---------------------------------------------------------------------------

/**
 * Wrap a Bun `ServerWebSocket` as a `SessionTransport`.
 *
 * Each outgoing message is JSON-serialized. The caller is responsible for
 * calling `session.receive()` on incoming messages and `session.destroy()`
 * on close.
 */
export function createBunWebSocketTransport(
  ws: {
    /**
     * Bun `ServerWebSocket.send`: bytes written, `-1` when queued under
     * backpressure, `0` when the message was DROPPED (past Bun's
     * backpressure limit, or the socket is closing).
     */
    send(data: string | Uint8Array): number | void;
    close(code?: number, reason?: string): void;
    /** Bun `ServerWebSocket.getBufferedAmount()`. */
    getBufferedAmount?(): number;
  }
): SessionTransport {
  // A dropped message (UI patch, device control, lease or cancel) must never
  // vanish silently: the connection is closed instead (RFC 001 §2.3 "slow
  // receivers cannot cause unbounded queues … otherwise close the
  // connection"), and the client reconnects with a full state.
  let closedForBackpressure = false;
  const write = (data: string | Uint8Array) => {
    if (closedForBackpressure) return;
    const r = ws.send(data);
    if (r === 0) {
      closedForBackpressure = true;
      log.warn("WebSocket send dropped (backpressure limit) — closing the connection");
      try {
        ws.close(1013, "send buffer overflow");
      } catch {
        /* already closing */
      }
    }
  };
  return {
    send(message) {
      write(JSON.stringify(message));
    },
    // Transport write capacity for the device bulk scheduler (§2.3).
    ...(typeof ws.getBufferedAmount === "function"
      ? { bufferedAmount: () => ws.getBufferedAmount!() }
      : {}),
    // Device plane (RFC 001): its own route, never through `send`.
    sendDevice(message) {
      write(JSON.stringify(message));
    },
    sendDeviceText(text) {
      write(text);
    },
    sendBinary(frame) {
      write(frame);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
  };
}

/**
 * In-memory transport that buffers outgoing messages and exposes them as
 * an async iterator via `.stream()`. Lets you drive a session from code
 * that prefers `for await` over callbacks — e.g. piping to SSE, HTTP/2
 * server push, or gRPC streaming.
 *
 * @example
 * ```ts
 * const transport = new AsyncQueueTransport();
 * const session = server.createSession(transport);
 * for await (const msg of transport.stream()) {
 *   res.write(`data: ${JSON.stringify(msg)}\n\n`); // SSE
 * }
 * ```
 */
export class AsyncQueueTransport implements SessionTransport {
  private queue: OutgoingMessage[] = [];
  private waiters: Array<
    (value: IteratorResult<OutgoingMessage, void>) => void
  > = [];
  private closed = false;

  send(message: OutgoingMessage): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) {
      w({ value: message, done: false });
    } else {
      this.queue.push(message);
    }
  }

  close(_code?: number, _reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length) {
      const w = this.waiters.shift()!;
      w({ value: undefined, done: true });
    }
  }

  /**
   * Async iterator over outgoing messages. Completes once the transport is
   * closed and the queue is drained.
   */
  stream(): AsyncIterableIterator<OutgoingMessage> {
    const self = this;
    const iter: AsyncIterableIterator<OutgoingMessage> = {
      [Symbol.asyncIterator]() {
        return iter;
      },
      async next(): Promise<IteratorResult<OutgoingMessage, void>> {
        if (self.queue.length) {
          return { value: self.queue.shift()!, done: false };
        }
        if (self.closed) {
          return { value: undefined, done: true };
        }
        return new Promise((resolve) => {
          self.waiters.push(resolve);
        });
      },
      async return(): Promise<IteratorResult<OutgoingMessage, void>> {
        self.close();
        return { value: undefined, done: true };
      },
    };
    return iter;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
