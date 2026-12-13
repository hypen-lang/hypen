/**
 * RemoteServer - Stream Hypen apps over WebSocket with Session Management
 *
 * Usage with inline UI:
 * ```typescript
 * import { RemoteServer } from "@hypen-space/server/remote";
 * import { app } from "@hypen-space/core";
 *
 * const counter = app
 *   .defineState({ count: 0 })
 *   .onAction("increment", ({ state }) => state.count++)
 *   .build();
 *
 * new RemoteServer()
 *   .module("Counter", counter)
 *   .ui(`Column { Text("Count: @{state.count}") }`)
 *   .listen(3000);
 * ```
 *
 * Usage with directory-based discovery (auto-resolves imports):
 * ```typescript
 * import { RemoteServer } from "@hypen-space/server/remote";
 * import chatModule from "./apps/chat/Chat/component.js";
 *
 * await new RemoteServer()
 *   .source("./apps/chat")
 *   .module("Chat", chatModule)
 *   .listen(3001);
 * ```
 */

import type {
  HypenModule,
  HypenModuleDefinition,
  HypenModuleLike,
} from "@hypen-space/core/app";
import { HypenApp, resolveModuleDefinition } from "@hypen-space/core/app";
import type { I18n } from "@hypen-space/core/i18n";
import type { Theme } from "@hypen-space/core/theme";
import type {
  RemoteMessage,
  RemoteClient,
  RemoteServerConfig,
  SessionConfig,
} from "@hypen-space/core/remote";
import { readFile, readdir } from "fs/promises";
import { resolve, join, extname, basename } from "path";
import type { ServerWebSocket } from "bun";
import { SessionManager } from "@hypen-space/core/remote";
import type { UnboundClientActions } from "@hypen-space/core/remote";
import {
  DEFAULT_PROCESS_RETAINED_BYTES,
  type DeviceBrokerConfig,
} from "@hypen-space/core/remote/device";
import { createWasmDeviceBrokerFactory, type WasmDeviceBrokerFactory } from "../device-broker.js";
import { frameworkLoggers } from "@hypen-space/core/logger";
import {
  discoverComponents,
  loadDiscoveredComponents,
} from "../discovery.js";
import { Engine } from "../engine.js";
import {
  RemoteSession,
  createBunWebSocketTransport,
  type OutgoingMessage,
  type SessionHost,
  type SessionTransport,
} from "./session.js";
import {
  getWebClientBundle,
  renderClientHtml,
  renderFallbackHtml,
} from "./web-client.js";
import { AgentSurface, type AgentOptions } from "./agent-http.js";
import { AgentHandle } from "./agent-handle.js";
import {
  hostedModuleDisplayName,
  isHostedModuleDefinition,
  type HostedModuleDefinition,
} from "@hypen-space/core/hosted-module";
import { HostedModuleSetupError } from "../hosted/errors.js";
import {
  HostedModuleService,
  type HostedModulesOptions,
  type HostedReloadResult,
} from "../hosted/runtime.js";

const log = frameworkLoggers.remote;

/**
 * Device Capability Protocol (RFC 001) tuning for a `RemoteServer` — see
 * `RemoteServer.configureDevice()`. Every field is optional; the defaults
 * are the protocol's.
 */
export interface RemoteDeviceOptions {
  /**
   * Aggregate retained device upload bytes across every connection of this
   * process (default 1 GiB), next to each connection's own budget.
   */
  processRetainedBytes?: number;
  /** Retained device upload bytes per connection (default 128 MiB). */
  connectionRetainedBytes?: number;
  /**
   * Extra broker configuration for every device connection: bulk
   * scheduling, rates, violation budget, revision overrides. A per-session
   * `createSession(…, { deviceBrokerConfig })` takes precedence.
   */
  broker?: Omit<DeviceBrokerConfig, "ack" | "serverCapabilities" | "maxRetainedBytes">;
}

/** Logged once at startup when the upgrade admits every client. */
export const OPEN_ADMISSION_WARNING =
  "no allowedOrigins/authenticate configured — any client can connect; set them in production";

/**
 * Normalize an Origin for allowlist comparison: lowercase scheme + host,
 * default ports dropped, no path. Invalid input normalizes to itself so it
 * simply never matches.
 */
function normalizeOrigin(origin: string): string {
  try {
    const url = new URL(origin);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return origin.trim().toLowerCase();
  }
}

/** Does the request's `Accept` header list `text/html` (a page navigation)? */
function acceptsHtml(req: Request): boolean {
  const accept = req.headers.get("accept");
  return accept !== null && /(^|[,\s])text\/html(\s*[;,]|\s*$)/i.test(accept);
}

/**
 * Is this request a browser navigation to an app route that the HTML shell
 * should answer (SPA fallback)? A GET/HEAD that accepts HTML, outside the
 * reserved `/__hypen__/` prefix, whose last path segment doesn't look like
 * a file (`/logo.png`, `/app.js` stay 404s instead of returning HTML).
 */
function isAppNavigation(req: Request, pathname: string, wantsHtml = acceptsHtml(req)): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!wantsHtml) return false;
  if (pathname.startsWith("/__hypen__/")) return false;
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return !/\.[a-z0-9]+$/i.test(last);
}

/**
 * WebSocket upgrade admission (RFC 001 §5, decision D1). `Origin` is a
 * browser-only defence (cross-site WebSocket hijacking); native clients send
 * none and authenticate through the app's `authenticate` hook instead.
 * Enforced exactly when configured, independent of the device plane:
 *
 *   - an allowlist is configured → an `Origin` must be in it, else 403; a
 *     request without `Origin` is admitted only by `authenticate` returning
 *     true (no authenticator ⇒ 403, fail closed);
 *   - a configured `authenticate` runs for every upgrade (also those WITH an
 *     allowed Origin);
 *   - neither configured → every upgrade is admitted (the server logs one
 *     startup warning, {@link OPEN_ADMISSION_WARNING}).
 *
 * Returns null to admit, or the refusal response.
 */
export async function admitUpgrade(
  req: Request,
  policy: {
    allowedOrigins: ReadonlySet<string> | null;
    authenticate?: (request: Request) => boolean | Promise<boolean>;
  }
): Promise<Response | null> {
  const origin = req.headers.get("origin");
  const forbidden = (why: string) => {
    log.warn(`Rejected WebSocket upgrade: ${why}`);
    return new Response("Forbidden", { status: 403 });
  };
  if (origin !== null) {
    if (policy.allowedOrigins && !policy.allowedOrigins.has(normalizeOrigin(origin))) {
      return forbidden(`origin ${origin} not allowed`);
    }
  } else if (!policy.authenticate && policy.allowedOrigins) {
    return forbidden("no Origin and no authenticator configured");
  }
  if (policy.authenticate) {
    let ok = false;
    try {
      ok = (await policy.authenticate(req)) === true;
    } catch (err) {
      log.warn("authenticate() threw — upgrade refused", err);
      ok = false;
    }
    if (!ok) return forbidden("authenticate() refused the connection");
  }
  return null;
}

/**
 * Builder pattern for hosting Hypen apps over WebSocket.
 *
 * Backs the turnkey `.listen(port)` entry point, but also exposes
 * transport-agnostic primitives — `prepare()`, `createSession(transport)` and
 * `createHandler()` — for plugging Hypen into an existing Express/Fastify/ws
 * setup or into alternate transports (SSE, gRPC, in-process testing).
 */
export class RemoteServer {
  private _module: HypenModule<any> | null = null;
  private _moduleName: string = "App";
  private _ui: string = "";
  private _sourceDir: string | null = null;
  private _discoveredComponents: Map<string, { template: string; module?: HypenModuleDefinition<any> }> = new Map();
  private _extraComponents: Map<string, string> = new Map();
  private _installedExtras: Map<string, { template: string }> = new Map();
  /** Hosted definitions this server put in the app's module registry, by registry key. */
  private _installedHosted: Map<string, HypenModuleDefinition<any>> = new Map();
  private _config: RemoteServerConfig = {};
  private _sessionConfig: SessionConfig = {};
  private _onConnectionCallbacks: Array<(client: RemoteClient) => void> = [];
  private _onDisconnectionCallbacks: Array<(client: RemoteClient) => void> = [];
  // Session-scoped hook: fires the instant a `RemoteSession` is constructed
  // (before hello / initial render). Callbacks get the session directly and
  // can await `session.ready` / `session.closed` for phase-scoped setup
  // (e.g. per-session `ManagedRouter`, HypenRouter, HypenGlobalContext).
  private _onSessionCreateCallbacks: Array<
    (session: RemoteSession) => void | Promise<void>
  > = [];
  private _sessions: Set<RemoteSession> = new Set();
  private _wsToSession: Map<ServerWebSocket<unknown>, RemoteSession> = new Map();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private _sessionManager: SessionManager | null = null;
  private _prepared = false;
  private _syncActions: boolean = false;
  private _unboundClientActions: UnboundClientActions = [];
  private _clientStateUpdates = false;
  /**
   * Device Capability Protocol (RFC 001) opt-out — the plane is on by
   * default. See `disableDevice()`.
   */
  private _deviceDisabled: boolean = false;
  /**
   * Why the device plane is off for this server (`disableDevice()` or an
   * incompatible setting), resolved at `prepare()` / `listen()`; null while
   * it is on.
   */
  private _deviceOffReason: string | null = null;
  private _deviceOptions: RemoteDeviceOptions = {};
  private _deviceBrokerFactory: WasmDeviceBrokerFactory | null = null;
  private _resources: Record<string, string> = {};
  private _i18n: I18n | null = null;
  private _theme: Theme | null = null;
  private _app: HypenApp | null = null;
  private _host: SessionHost | null = null;
  /**
   * When true (default), each new session auto-wires a ManagedRouter
   * from any `Router { Route … }` blocks in the primary template. Flip
   * off via `disableAutoRouter()` when the host wants bespoke wiring.
   */
  private _autoRouter: boolean = true;
  /**
   * Options for the agent REST surface, or `null` — which is the default and
   * stays the default until `agent()` is called. See `agent-http.ts` for why
   * nothing enables it implicitly. Held separately from `_agent` so a
   * `stop()` / `listen()` cycle keeps the grant the caller made instead of
   * silently dropping the surface on restart.
   */
  private _agentOptions: AgentOptions | null = null;
  private _agent: AgentSurface | null = null;
  /**
   * Who `GET /__hypen__/stats` answers. `"local"` (default): only direct
   * loopback requests (the `hypen` CLI on the same machine) — session counts
   * are operational data, not something every visitor should read.
   */
  private _statsAccess: "local" | "public" | "off" = "local";
  /**
   * Hosted (WASM-component) modules: `null` until `wasmModules()` /
   * `hostedModules()` is called, so an app without them never touches the
   * subsystem (no import of `@hypen-space/module-host`, no per-session work).
   */
  private _hosted: HostedModuleService | null = null;

  /**
   * Build (once) the `SessionHost` adapter that `RemoteSession` consumes.
   * Kept as a separate object because `RemoteServer`'s builder methods
   * (`.module(...)`, `.ui(...)`, `.app(...)`, `.resources(...)`,
   * `.syncActions()`) collide name-wise with the `SessionHost` accessors —
   * so we cannot have the class directly implement the interface.
   */
  private getHost(): SessionHost {
    if (this._host) return this._host;
    const server = this;
    this._host = {
      get module() {
        if (!server._module) throw new Error("Module not set");
        return server._module;
      },
      get moduleName() { return server._moduleName; },
      get ui() { return server._ui; },
      get resources() { return server._resources; },
      get i18n() { return server._i18n; },
      get theme() { return server._theme; },
      get app() { return server._app; },
      get syncActions() { return server._syncActions; },
      get unboundClientActions() { return server._unboundClientActions; },
      get clientStateUpdates() { return server._clientStateUpdates; },
      get deviceDisabled() { return server._deviceOffReason !== null; },
      get deviceMaxRetainedBytes() { return server._deviceOptions.connectionRetainedBytes; },
      // The Rust device broker, one per device connection; the factory's pool
      // is one aggregate retained-bytes budget for every device connection
      // this server hosts (RFC 001 §2.4/§5), next to each connection's own.
      get deviceBrokerFactory() { return server.deviceBrokerFactory(); },
      get sessionManager() {
        if (!server._sessionManager) {
          throw new Error(
            "RemoteServer not prepared. Call `await server.prepare()` or `.listen()` first."
          );
        }
        return server._sessionManager;
      },
      get discoveredComponents() { return server._discoveredComponents; },
      get hostedModules() {
        return server._hosted && server._hosted.size > 0 ? server._hosted : null;
      },
      createEngine() {
        return new Engine();
      },
      *otherSessions(self) {
        for (const s of server._sessions) {
          if (s !== self) yield s;
        }
      },
      *sessionsForId(sessionId) {
        for (const s of server._sessions) {
          if (s.sessionId === sessionId) yield s;
        }
      },
      onSessionReady(_session, client) {
        for (const cb of server._onConnectionCallbacks) {
          try { cb(client); } catch (err) { log.error("onConnection callback threw:", err); }
        }
      },
      onSessionDestroyed(session, client) {
        server._sessions.delete(session);
        for (const cb of server._onDisconnectionCallbacks) {
          try { cb(client); } catch (err) { log.error("onDisconnection callback threw:", err); }
        }
      },
    };
    return this._host;
  }

  /**
   * Set the entry (primary) module for this app.
   *
   * Accepts a built definition or a builder not yet built (it is built
   * here). When neither `.ui()` nor a `.source()` entry supplies a
   * template, the definition's own `template` (from `.ui(tpl)`) is used.
   */
  module(name: string, module: HypenModuleLike<any>): this {
    this._moduleName = name;
    this._module = resolveModuleDefinition(module);
    return this;
  }

  /**
   * Set the app instance for auto-discovering named modules.
   *
   * Named modules registered via `app.module("Search").defineState(...).build()`
   * are automatically discovered and registered with each client's engine on
   * connect. The primary module (set via `.module()`) is excluded from
   * auto-registration.
   *
   * `.module()` is optional with `.app()`: without it the entry is the
   * module named `"App"` if the app (or `.source()` discovery) has one,
   * otherwise the app's only module. `new RemoteServer().app(myApp)` alone
   * therefore serves a one-module app.
   *
   * @example
   * ```typescript
   * import { app } from "@hypen-space/core";
   *
   * const searchModule = app.module("Search").defineState({ query: "" }).build();
   * const mainModule = app.defineState({ ... }).build();
   *
   * new RemoteServer()
   *   .app(app)
   *   .module("App", mainModule)
   *   .source("./components")
   *   .listen(3000);
   * ```
   */
  app(appInstance: HypenApp): this {
    this._app = appInstance;
    return this;
  }

  /**
   * Add template-only components by name — templates that do not live in
   * the `.source()` directory, such as the stateless components a module
   * package (`loadWasmPackage()`) brings for its modules' templates. A
   * later call replaces the set. A name the source directory also has is an
   * error: one of the two would silently shadow the other.
   *
   * @example
   * ```typescript
   * const checkout = loadWasmPackage("@acme/checkout", { grants: { Pricing: { reads: ["Cart"] } } });
   * new RemoteServer().source("./src/components").wasmModules(checkout.modules).components(checkout.components)
   * ```
   */
  components(components: Record<string, string> | ReadonlyArray<{ name: string; template: string }>): this {
    const entries: Array<[string, string]> = Array.isArray(components)
      ? (components as ReadonlyArray<{ name: string; template: string }>).map((c) => [c.name, c.template])
      : Object.entries(components as Record<string, string>);
    this._extraComponents = new Map(entries);
    if (this._prepared) this.installExtraComponents();
    return this;
  }

  /** Merge `.components()` into the discovery map. Runs after every discovery pass. */
  private installExtraComponents(): void {
    // Take out what an earlier pass put in (by identity: a rediscovery may
    // have replaced the entry with a real component of the same name).
    for (const [name, entry] of this._installedExtras) {
      if (this._discoveredComponents.get(name) === entry) this._discoveredComponents.delete(name);
    }
    this._installedExtras = new Map();
    for (const [name, template] of this._extraComponents) {
      const clash = [...this._discoveredComponents.keys()].find((n) => n.toLowerCase() === name.toLowerCase());
      if (clash !== undefined) {
        throw new HostedModuleSetupError(
          `Component name collision: "${name}" was added with .components() and the source directory has "${clash}".`,
          {
            code: "DUPLICATE_MODULE",
            module: name,
            hint: "rename the app's own component, or leave the package's out (`only`)",
          }
        );
      }
      const entry = { template };
      this._discoveredComponents.set(name, entry);
      this._installedExtras.set(name, entry);
    }
  }

  /**
   * Add hosted modules — modules whose logic is a prebuilt WASM Component
   * (`wasmModule()` / `loadWasmModules()`) — to run next to the app's
   * TypeScript modules in the same engine. A hosted module is a module like
   * any other: `Pricing {}` in a template renders it, a `Route` can mount
   * it, `context.getModule("pricing")` reads its state and dispatches to it.
   *
   * Needs the optional package `@hypen-space/module-host`, loaded the first
   * time `prepare()` / `listen()` runs with hosted modules; components are
   * transpiled once there, and every session gets its own instances.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .source("./src/components")
   *   .wasmModules(wasmModule({
   *     name: "Pricing",
   *     component: "./modules/pricing/pricing.wasm",
   *     template: "./modules/pricing/Pricing.hypen",
   *     grants: { reads: ["Cart"] },
   *   }))
   *   .listen(3000);
   * ```
   */
  wasmModules(...modules: Array<HostedModuleDefinition | readonly HostedModuleDefinition[]>): this {
    const flat = modules.flat() as HostedModuleDefinition[];
    for (const definition of flat) {
      if (!isHostedModuleDefinition(definition)) {
        throw new HostedModuleSetupError(
          "wasmModules() takes hosted module definitions (the result of wasmModule() / loadWasmModules().modules).",
          {
            code: "INVALID_OPTIONS",
            hint: "TypeScript modules go through .app(app) / .source(dir) / .module(name, def)",
          }
        );
      }
    }
    this._hosted ??= new HostedModuleService();
    this._hosted.define(flat);
    return this;
  }

  /**
   * Configure how hosted modules run: whose storage a session's modules use
   * (`storage`, `storageDir` — by default every session has a private
   * in-memory store, so no user ever sees another's data), storage `quotas`,
   * and `onError`, called for every hosted-module failure at run time.
   *
   * @example
   * ```typescript
   * server.hostedModules({
   *   // One store per signed-in user, persisted under ./data/modules.
   *   storage: (session) => ({ key: session.props?.userId ?? session.id }),
   *   storageDir: "./data/modules",
   *   onError: (failure) => console.error(failure.module, failure.message, failure.hint),
   * });
   * ```
   */
  hostedModules(options: HostedModulesOptions): this {
    if (this._hosted) this._hosted.configure(options);
    else this._hosted = new HostedModuleService(options);
    return this;
  }

  /** The names of the app's hosted modules. */
  get hostedModuleNames(): string[] {
    return this._hosted?.list().map((d) => d.name) ?? [];
  }

  /**
   * Hot-reload one hosted module from a new definition (same name): the new
   * component is prepared and swapped into every live session in place —
   * no client reconnects, and each session's module state is kept when the
   * new component accepts it. Sessions opened afterwards use it too.
   *
   * A changed template is picked up by sessions opened afterwards; pass
   * `{ reconnect: true }` to also send connected clients through `reload()`
   * (they reconnect; a hosted module resumes with its state where the engine
   * build has the `"resume-state"` hosted feature, else it starts again from
   * `init`).
   *
   * Rejects with a `HostedModuleSetupError` — every session keeps running
   * the previous instance — when the new component is missing, is not a
   * component, cannot be prepared, or needs a grant it does not have.
   */
  async reloadWasmModule(
    definition: HostedModuleDefinition,
    options: { reconnect?: boolean } = {}
  ): Promise<HostedReloadResult> {
    if (!this._hosted || !this._hosted.get(definition.name)) {
      throw new HostedModuleSetupError(
        `No hosted module named "${definition.name}" to reload (hosted modules: ${
          this._hosted?.list().map((d) => hostedModuleDisplayName(d, "list")).join(", ") || "none"
        }).`,
        { code: "UNKNOWN_MODULE", module: definition.hosted?.label ?? definition.name, hint: "register it with wasmModules() first" }
      );
    }
    this.assertHostedGrants([definition]);
    const previous = this._hosted.get(definition.name);
    const result = await this._hosted.reload(definition);
    this.installHostedDefinitions();
    if (options.reconnect && previous?.template !== definition.template) await this.reload();
    return result;
  }

  /**
   * Set the UI DSL string
   */
  ui(dsl: string): this {
    this._ui = dsl;
    return this;
  }

  /**
   * Set a source directory for automatic component discovery.
   *
   * All .hypen and .ts components in the directory (and subdirectories) are
   * discovered automatically. The entry component's template is used as the
   * UI, so calling .ui() is optional when .source() is set.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .source("./apps/chat")
   *   .module("Chat", chatModule)
   *   .listen(3001);
   * ```
   */
  source(dir: string): this {
    this._sourceDir = dir;
    return this;
  }

  /**
   * Set server configuration
   */
  config(config: RemoteServerConfig): this {
    this._config = { ...this._config, ...config };
    return this;
  }

  /**
   * Configure session management
   */
  session(config: SessionConfig): this {
    this._sessionConfig = config;
    return this;
  }

  /**
   * Enable action synchronization across all connected clients.
   * When enabled, an action dispatched by any client is also dispatched
   * to every other client's engine, keeping all clients in sync.
   *
   * The device plane stays on. Replayed dispatches must never initiate
   * device work (RFC 001 §1.7): a dispatch replayed onto another session
   * runs with replay provenance, so its `context.device` refuses with
   * `unavailable` (`syncActions.replay`). Only the client that actually
   * dispatched can start device work.
   */
  syncActions(): this {
    this._syncActions = true;
    return this;
  }

  /**
   * Accept these bare action names from clients.
   *
   * A client is untrusted: by default an action it sends runs only as a
   * `__hypen_dispatch` envelope addressed to a live node that declares it
   * (what every Hypen renderer sends for a UI event), plus the four
   * `router.*` actions. A client that sends an action by bare name — the
   * web client's `navigation.backAction`, a custom client's command — needs
   * that name listed here; such an action is then dispatchable by any
   * connected client at any time, whatever is on its screen, so list only
   * names that are safe under that assumption.
   *
   * `"any"` restores the old behaviour for application names (any name
   * exactly one module handles). `__hypen_*` names are never accepted
   * outside an envelope.
   */
  allowUnboundClientActions(names: UnboundClientActions): this {
    this._unboundClientActions = names === "any" ? "any" : [...names];
    return this;
  }

  /**
   * Apply `updateState` messages from clients (default: refuse them).
   *
   * The message replaces module state wholesale — any module of the
   * session, and with `syncActions()` every other session's too. It exists
   * for development tools (Hypen Studio's state editor and time travel).
   * Never enable it on a server that untrusted clients can reach: it lets a
   * client write state no node on its screen is bound to.
   */
  allowClientStateUpdates(allow = true): this {
    this._clientStateUpdates = allow;
    return this;
  }

  /**
   * Tune the Device Capability Protocol (RFC 001). The device plane is on by
   * default — every session whose client's hello offers `device` gets one and
   * module handlers reach it through `context.device` — so this is only for
   * budgets and broker limits; omitted fields keep their defaults. Merges
   * with earlier calls.
   */
  configureDevice(options: RemoteDeviceOptions): this {
    this._deviceOptions = { ...this._deviceOptions, ...options };
    return this;
  }

  /**
   * Opt out of the Device Capability Protocol (RFC 001): no session gets a
   * device plane, whatever its client offers, and the server behaves exactly
   * like a UI-only server (Bun's default payload cap). Compression is the
   * same either way: on by default, one message at a time.
   */
  disableDevice(): this {
    this._deviceDisabled = true;
    return this;
  }

  /**
   * Register resources (name → raw SVG string map) for server-side icon resolution.
   *
   * Each SVG string is parsed eagerly and passed to the WASM engine's
   * `registerResources()`. When the engine encounters `Icon("heart")` in the DSL,
   * it resolves the icon name from registered resources and injects SVG path data
   * into the Create patch.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .resources({ heart: '<svg>...</svg>', star: '<svg>...</svg>' })
   *   .listen(3000);
   * ```
   */
  resources(map: Record<string, string>): this {
    Object.assign(this._resources, map);
    return this;
  }

  /**
   * Register the app's i18n instance (`createI18n(...)`). Every session gets
   * its own fork — an independent active locale over the shared, lazily
   * loaded catalogs — published as the `t` / `i18n` data sources before the
   * first render and reachable from handlers as `context.i18n`.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .module("App", appModule)
   *   .i18n(createI18n({ locale: "en", messages: { en, hr } }))
   *   .listen(3000);
   * ```
   */
  i18n(i18n: I18n): this {
    this._i18n = i18n;
    return this;
  }

  /**
   * Register the app's theme (`createTheme(...)`). Every session gets its
   * own fork — an independent scheme preference over the shared tokens —
   * published as the `theme` / `appearance` data sources before the first
   * render and reachable from handlers as `context.theme`.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .module("App", appModule)
   *   .theme(createTheme({ tokens, schemes: { dark } }))
   *   .listen(3000);
   * ```
   */
  theme(theme: Theme): this {
    this._theme = theme;
    return this;
  }

  /**
   * Load a JSON file containing a name → raw SVG string map and register
   * those resources with the engine.
   *
   * The JSON file should be a flat object: `{ "heart": "<svg>...</svg>", ... }`.
   *
   * This is async — call with `await` before `.listen()`, or chain via `.then()`.
   *
   * @example
   * ```typescript
   * const server = new RemoteServer().module("App", appModule);
   * await server.resourcesFile("./resources.json");
   * server.listen(3000);
   * ```
   */
  async resourcesFile(filePath: string): Promise<this> {
    const content = await readFile(resolve(filePath), "utf-8");
    const map: Record<string, string> = JSON.parse(content);
    return this.resources(map);
  }

  /**
   * Load every `.svg` file from a directory and register each as a resource
   * keyed by filename (without extension).
   *
   * e.g. `dir/heart.svg` → `Icon(@resources.heart)`.
   */
  async resourcesDir(dirPath: string): Promise<this> {
    const absDir = resolve(dirPath);
    const entries = await readdir(absDir, { withFileTypes: true });
    const map: Record<string, string> = {};
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (extname(entry.name).toLowerCase() !== ".svg") continue;
      const name = basename(entry.name, ".svg");
      map[name] = await readFile(join(absDir, entry.name), "utf-8");
    }
    return this.resources(map);
  }

  /**
   * Register connection callback
   */
  onConnection(callback: (client: RemoteClient) => void): this {
    this._onConnectionCallbacks.push(callback);
    return this;
  }

  /**
   * Enable the agent REST surface under `/__hypen__/agent`.
   *
   * Off until this is called, and off in every mode — there is no dev-mode
   * default-on. The surface lets an HTTP caller drive the app, so it is a
   * capability grant, and a grant nobody made is not a grant. Without this
   * call `/__hypen__/agent/*` is indistinguishable from any other unknown
   * path, so a probe cannot even learn the surface exists.
   *
   * Every dispatch goes through the engine's external guard
   * (`agent_core::resolve_external`), so enabling this exposes exactly what
   * the app declared — `.onAction()` names, `Router { Route }` targets,
   * `.bind()` fields, and the state paths the template renders — and nothing
   * the framework owns.
   *
   * @example
   * ```typescript
   * new RemoteServer()
   *   .module("App", appModule)
   *   .ui(template)
   *   .agent()
   *   .listen(3000);
   * ```
   */
  agent(options: AgentOptions = {}): this {
    this._agentOptions = options;
    this._agent = new AgentSurface(this, options);
    return this;
  }

  /**
   * Bind the agent surface to a live user session — attach mode.
   *
   * Returns an `AgentHandle` over the first session with this id that has
   * completed its hello handshake (`isReady`) and is not destroyed, or
   * `null` when there is none. Under `allow-multiple` several sessions may
   * share an id; the first ready one is chosen, and its streaming callback
   * already fans every patch out to its peers, so all of them see the
   * result.
   *
   * **No authorisation happens here.** The caller is the authoriser: a
   * server-side handler that holds this `RemoteServer` already holds every
   * session on it, and on a server without the device plane the session id
   * is also the resume credential of a UI-only session (a session with a
   * device plane is resumed only with its separate `resumeToken`, RFC 001
   * §5), so accept it only from a channel
   * you trust. The REST route
   * (`.agent({ authorize })`) is the one place a *remote* caller can reach
   * this, and it refuses unless an `authorize` callback says otherwise.
   *
   * The handle never owns the session: dropping it, sweeping it, or
   * stopping the agent surface leaves the user's session exactly as it was.
   *
   * @example
   * ```typescript
   * const handle = server.attach(sessionIdFromTrustedChannel);
   * handle?.dispatch("addToCart", { sku: "A1" }); // the user's browser re-renders
   * ```
   */
  attach(sessionId: string): AgentHandle | null {
    const host = this.getHost();
    for (const session of host.sessionsForId(sessionId)) {
      if (session.isReady && !session.isDestroyed) {
        return new AgentHandle(session, host);
      }
    }
    return null;
  }

  /**
   * Turn off automatic ManagedRouter wiring for new sessions. Use when
   * the host wants to construct its own `ManagedRouter` inside
   * `onSessionCreate` — e.g. to share a router across multiple
   * sessions, pre-register nested modules, or use a custom route
   * matcher. Auto-wiring is on by default so the common case needs
   * zero routing code on the server side.
   */
  disableAutoRouter(): this {
    this._autoRouter = false;
    return this;
  }

  /**
   * Who may read session counts as JSON at `GET /__hypen__/stats`
   * (`{ activeSessions, pendingSessions, totalConnections }`).
   *
   * By default only direct loopback requests get them (local tooling such as
   * the `hypen` CLI); everyone else gets a 404, and a request carrying
   * `Forwarded` / `X-Forwarded-For` / `X-Real-IP` counts as remote even from
   * 127.0.0.1, so a same-host reverse proxy doesn't publish them.
   * `exposeStats()` serves them to every client — restrict `/__hypen__/` at
   * your proxy if the server is public; `exposeStats(false)` turns the
   * endpoint off entirely. `getSessionStats()` returns the same data
   * in-process either way.
   *
   * Every internal endpoint lives under `/__hypen__/`, so app routes such as
   * `/stats` or `/health` stay free for `Route(path: ...)`.
   */
  exposeStats(enabled: boolean = true): this {
    this._statsAccess = enabled ? "public" : "off";
    return this;
  }

  /** May this request read `/__hypen__/stats`? See `exposeStats()`. */
  private statsAllowed(
    req: Request,
    server: { requestIP(req: Request): { address: string } | null },
  ): boolean {
    if (this._statsAccess === "public") return true;
    if (this._statsAccess === "off") return false;
    if (
      req.headers.has("forwarded") ||
      req.headers.has("x-forwarded-for") ||
      req.headers.has("x-real-ip")
    ) {
      return false;
    }
    const address = server.requestIP(req)?.address ?? "";
    return (
      address === "::1" ||
      address.startsWith("127.") ||
      address.startsWith("::ffff:127.")
    );
  }

  /**
   * Register a callback that fires when a new `RemoteSession` is created —
   * synchronously, before the hello handshake completes and before the
   * initial render. Use this to wire per-session helpers (routers, shared
   * contexts, background workers) that need access to `session.engine`.
   *
   * Await `session.ready` inside the callback for anything that depends on
   * the primary module being constructed (e.g. registering it in a
   * `HypenGlobalContext` for sibling lookups). Await `session.closed` to
   * clean up on disconnect.
   */
  onSessionCreate(callback: (session: RemoteSession) => void | Promise<void>): this {
    this._onSessionCreateCallbacks.push(callback);
    return this;
  }

  onDisconnection(callback: (client: RemoteClient) => void): this {
    this._onDisconnectionCallbacks.push(callback);
    return this;
  }

  /**
   * Run one-time setup: component discovery (if `.source()` was set) and
   * session-manager initialisation.
   *
   * Call this once before `createSession()` if you're bypassing `.listen()`.
   * `.listen()` invokes it internally. Calling twice is a no-op.
   */
  async prepare(): Promise<this> {
    if (this._prepared) return this;
    if (!this._module && !this._app && !this._sourceDir) {
      throw new Error(
        "Module not set. Call .module(name, def), .app(app) or .source(dir) before prepare()/listen()"
      );
    }
    if (this._sourceDir) {
      await this.discoverFromSource();
      // Discovery imports each component's .ts module, and named modules
      // (`app.module("Home")...`) self-register in the shared HypenApp
      // singleton as a side effect. Default `_app` to that registry so the
      // auto-router can resolve component-backed routes without every
      // caller having to remember `.app(app)`.
      if (!this._app) {
        const { app } = await import("@hypen-space/core/app");
        this._app = app;
      }
    }
    this.installExtraComponents();
    // Hosted modules join the registry before the entry is resolved (so a
    // hosted module is never picked as the entry by accident) and are
    // validated against everything else the app has.
    if (this._hosted && this._hosted.size > 0) {
      this.installHostedDefinitions();
    }
    if (!this._module) this.resolveEntryModule();
    if (this._hosted && this._hosted.size > 0) {
      if (this._module && isHostedModuleDefinition(this._module)) {
        throw new HostedModuleSetupError(
          `The entry module "${this._moduleName}" is a hosted (WASM) module; the entry must be a TypeScript module.`,
          {
            code: "ENTRY_HOSTED",
            module: this._moduleName,
            hint: `give the app a TypeScript entry (it can be as small as a template that renders \`${this._moduleName} {}\`) and name it with .module(name, def)`,
          }
        );
      }
      this.assertHostedGrants(this._hosted.list());
      // The slow step, once: transpile + compile every component.
      await this._hosted.prepare(() => this.getHost().createEngine());
    }
    if (!this._ui && this._module?.template) {
      this._ui = this._module.template;
    }
    if (!this._ui) {
      throw new Error(
        `UI not set for "${this._moduleName}". Give the module a template with .ui(tpl), ` +
          "or call .ui() / .source() before prepare()/listen()"
      );
    }
    this._sessionManager = new SessionManager(this._sessionConfig);
    this.resolveDevicePolicy();
    this._prepared = true;
    return this;
  }

  /**
   * Decide (and log once) whether the device plane is on for this server.
   * It is on by default; `disableDevice()` turns it off, and so does
   * `allow-multiple` session fan-out, which it cannot coexist with. Never
   * throws: an incompatible setting keeps working, the device plane is
   * simply off, and one warning names the setting.
   *
   * Neither `syncActions()` (replayed dispatches carry replay provenance and
   * cannot start device work) nor compression (negotiated one message at a
   * time, see `listen()`) turns the device plane off.
   */
  private resolveDevicePolicy(): void {
    let reason: string | null = null;
    if (this._deviceDisabled) reason = "disableDevice()";
    else if ((this._sessionConfig.concurrent ?? "kick-old") === "allow-multiple") {
      reason = 'session({ concurrent: "allow-multiple" })';
    }
    const changed = reason !== this._deviceOffReason;
    this._deviceOffReason = reason;
    if (!changed || reason === null) return;
    if (reason === "disableDevice()") {
      log.info("Device plane disabled (disableDevice()) — UI-only server");
    } else {
      log.warn(
        `Device plane off: ${reason} is incompatible with the device plane ` +
          "(RFC 001 §1.7: fanned-out dispatches must never initiate device work) — " +
          "sessions stay UI-only"
      );
    }
  }

  /**
   * Create a session driven by the supplied transport.
   *
   * Use this to integrate Hypen with an existing HTTP/WebSocket server.
   * Forward incoming messages via `session.receive()` and call
   * `session.destroy()` when the underlying connection closes.
   *
   * @example Plugging into a third-party WebSocket library
   * ```ts
   * await server.prepare();
   *
   * ws.on("connection", (socket) => {
   *   const transport: SessionTransport = {
   *     send: (msg) => socket.send(JSON.stringify(msg)),
   *     close: (code, reason) => socket.close(code, reason),
   *   };
   *   const session = server.createSession(transport, { socketHandle: socket });
   *   socket.on("message", (raw) => session.receive(raw));
   *   socket.on("close", () => session.destroy());
   * });
   * ```
   */
  createSession(
    transport: SessionTransport,
    options?: {
      clientId?: string;
      helloGraceMs?: number | null;
      socketHandle?: unknown;
      deviceBrokerConfig?: RemoteDeviceOptions["broker"];
    }
  ): RemoteSession {
    if (!this._prepared) {
      throw new Error(
        "RemoteServer not prepared. Call `await server.prepare()` before `createSession()`."
      );
    }
    const broker = this._deviceOptions.broker;
    const session = new RemoteSession(
      this.getHost(),
      transport,
      broker && options?.deviceBrokerConfig === undefined
        ? { ...options, deviceBrokerConfig: broker }
        : options
    );
    session.autoRouterEnabled = this._autoRouter;
    this._sessions.add(session);
    for (const cb of this._onSessionCreateCallbacks) {
      try {
        const result = cb(session);
        if (result && typeof (result as Promise<void>).catch === "function") {
          (result as Promise<void>).catch((err) =>
            log.error("onSessionCreate callback rejected:", err)
          );
        }
      } catch (err) {
        log.error("onSessionCreate callback threw:", err);
      }
    }
    return session;
  }

  /**
   * Return a framework-agnostic handler: given a transport, produce a
   * session-backed pair of `receive`/`destroy` functions. Useful for
   * plumbing Hypen into middleware-style HTTP/WebSocket stacks.
   *
   * @example
   * ```ts
   * await server.prepare();
   * const handle = server.createHandler();
   * // In your WS upgrade handler:
   * const { receive, destroy } = handle(transport);
   * socket.on("message", receive);
   * socket.on("close", destroy);
   * ```
   */
  createHandler(): (transport: SessionTransport, options?: { socketHandle?: unknown }) => {
    session: RemoteSession;
    receive: (msg: RemoteMessage | string | Buffer) => Promise<void>;
    destroy: () => Promise<void>;
  } {
    return (transport, options) => {
      const session = this.createSession(transport, options);
      return {
        session,
        receive: (msg) => session.receive(msg),
        destroy: () => session.destroy(),
      };
    };
  }

  /**
   * Start the default Bun WebSocket server. Convenience wrapper over
   * `prepare()` + `createSession()`; for custom integrations use those
   * primitives directly instead.
   */
  async listen(port?: number): Promise<this> {
    await this.prepare();

    const finalPort = port ?? this._config.port ?? 3000;
    const hostname = this._config.hostname ?? "0.0.0.0";
    // The device plane is on by default (RFC 001).
    this.resolveDevicePolicy();
    const deviceOn = this._deviceOffReason === null;
    // permessage-deflate, on unless `compression: false`: Bun negotiates it
    // during the upgrade handshake, so clients that don't offer the
    // extension just get uncompressed frames. It is negotiated ONE MESSAGE
    // AT A TIME — "shared" (de)compressors mean Bun answers with both
    // `server_no_context_takeover` and `client_no_context_takeover`, so no
    // message (device data included) ever shares a DEFLATE history with
    // another (RFC 001 §2.3: the CRIME/BREACH concern is cross-message
    // context). Never "dedicated": that is context takeover, and clients
    // then keep the connection UI-only.
    const compression = this._config.compression ?? true;
    const perMessageDeflate = compression
      ? ({ compress: "shared", decompress: "shared" } as const)
      : false;
    const allowedOrigins =
      this._config.allowedOrigins && this._config.allowedOrigins.length > 0
        ? new Set(this._config.allowedOrigins.map(normalizeOrigin))
        : null;
    const authenticate = this._config.authenticate;
    if (!allowedOrigins && typeof authenticate !== "function") {
      log.warn(OPEN_ADMISSION_WARNING);
    }
    // Device messages are capped at 1 MiB before parsing (RFC 001 §2.1); the
    // socket-level cap bounds what JSON.parse ever sees on a device server.
    const maxPayloadLength =
      this._config.maxPayloadLength ?? (deviceOn ? 4 * 1024 * 1024 : undefined);

    this.server = Bun.serve({
      port: finalPort,
      hostname,
      websocket: {
        perMessageDeflate,
        ...(maxPayloadLength !== undefined ? { maxPayloadLength } : {}),
        open: (ws) => this.handleOpen(ws),
        message: (ws, message) => this.handleMessage(ws, message),
        close: (ws) => this.handleClose(ws),
      },
      fetch: async (req, server) => {
        const url = new URL(req.url);

        // Upgrade admission (RFC 001 §5, decision D1): Origin allowlist for
        // browsers, the app's authenticator for everyone else — before any
        // session exists.
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const refused = await admitUpgrade(req, { allowedOrigins, authenticate });
          if (refused) return refused;
        }

        // Upgrade to WebSocket
        if (server.upgrade(req, { data: undefined })) {
          return; // Connection upgraded
        }

        const webClient = this._config.webClient !== false;
        const wantsHtml = acceptsHtml(req);
        // What any path the server doesn't serve gets. With the web client
        // on it is a real 404 (the SPA fallback below already answered page
        // navigations); `webClient: false` keeps the historical 200.
        const unknownPath = () =>
          new Response("Hypen Remote Server", { status: webClient ? 404 : 200 });

        // Internal endpoints live under the reserved `/__hypen__/` prefix so
        // they never shadow an app route (`Route(path: "/stats")`).
        // `/__hypen__/health` also identifies the process as a Hypen server
        // (tools probing a port shouldn't mistake any `/health` for one)
        // without revealing anything about its sessions.
        if (url.pathname === "/__hypen__/health") {
          return Response.json({ status: "ok", server: "hypen-remote" });
        }
        // Legacy `/health` and `/stats`, kept for existing probes (curl, load
        // balancers, k8s, older `hypen` CLIs — none ask for HTML). A browser
        // navigating to either gets the app instead, so app routes of those
        // names still deep-link.
        const legacyProbe = !(webClient && wantsHtml);
        if (url.pathname === "/health" && legacyProbe) {
          return new Response("OK", { status: 200 });
        }
        if (
          url.pathname === "/__hypen__/stats" ||
          (url.pathname === "/stats" && legacyProbe)
        ) {
          // Denied looks exactly like an unknown path.
          if (!this.statsAllowed(req, server)) return unknownPath();
          return Response.json(this.getSessionStats());
        }

        // Agent REST surface. `null` unless `.agent()` was called, and
        // `handle()` returns null for any path outside its own mount point,
        // so a disabled surface falls through to the catch-all below exactly
        // as an unknown path does.
        if (this._agent) {
          const agentResponse = await this._agent.handle(req, url);
          if (agentResponse) return agentResponse;
        }

        // Default browser client (on unless config.webClient === false):
        // `/` serves the HTML shell, `/__hypen__/client.js` the bundled
        // RemoteEngine + DOMRenderer client that dials back over WebSocket.
        // Any other page navigation (a GET that accepts HTML, outside
        // `/__hypen__/`, not naming a file) gets the same shell — the SPA
        // fallback that makes deep links and reloads on `/counter` work; the
        // client then starts the session at that path.
        if (webClient) {
          if (url.pathname === "/__hypen__/client.js") {
            const bundle = await getWebClientBundle();
            if (bundle) {
              return new Response(bundle, {
                headers: { "Content-Type": "application/javascript" },
              });
            }
            return new Response("Web client bundle unavailable", { status: 503 });
          }
          if (
            url.pathname === "/" ||
            url.pathname === "/index.html" ||
            isAppNavigation(req, url.pathname, wantsHtml)
          ) {
            const bundle = await getWebClientBundle();
            const wsProto = "ws";
            const html = bundle
              ? renderClientHtml()
              : renderFallbackHtml(`${wsProto}://${url.host}`);
            return new Response(html, {
              headers: { "Content-Type": "text/html" },
            });
          }
        }

        // Assets, `/__hypen__/*` and non-page requests that matched nothing.
        return unknownPath();
      },
    });

    log.info(`Hypen app streaming on ws://${hostname}:${finalPort}`);
    if (this._config.webClient !== false) {
      const displayHost = hostname === "0.0.0.0" ? "localhost" : hostname;
      log.info(`Web client at http://${displayHost}:${finalPort}`);
    }
    log.debug(
      `permessage-deflate ${compression ? "enabled (no context takeover)" : "disabled"}`
    );

    return this;
  }

  /**
   * Stop the server: close the WebSocket connections it accepted (clients
   * are sent a "going away" close and their sessions are torn down), stop
   * listening, and take the hosted definitions this server registered back
   * out of the app's module registry. Idempotent; `prepare()` / `listen()`
   * start it again.
   *
   * A session made with `createSession(transport)` runs on a transport its
   * creator owns and is left to it: close that transport and `destroy()`
   * the session before stopping.
   */
  stop(): void {
    // Sessions first, while the session manager they suspend into is alive.
    const sessions = [...new Set(this._wsToSession.values())];
    const teardown = sessions.map((session) => {
      try {
        session.disconnectForShutdown();
      } catch (err) {
        log.error(`Failed to close client ${session.id}:`, err);
      }
      return session.destroy().catch((err) => log.error("Error tearing down session:", err));
    });
    this._wsToSession.clear();
    if (this.server) {
      // `true`: also close connections still open (a socket whose close
      // handshake has not finished).
      this.server.stop(true);
      this.server = null;
    }
    this.uninstallHostedDefinitions();
    if (this._agent) {
      // Fire-and-forget: `stop()` is synchronous by contract, and every agent
      // session teardown is local bookkeeping plus the module's own destroy.
      this._agent
        .dispose()
        .catch((err) => log.error("Agent surface teardown failed:", err));
      // A disposed surface answers nothing, so a restart gets a fresh one
      // built from the same grant rather than a dead one.
      this._agent = this._agentOptions
        ? new AgentSurface(this, this._agentOptions)
        : null;
    }
    this._prepared = false;
    const manager = this._sessionManager;
    if (!manager) return;
    const release = () => {
      manager.destroy();
      // Not when the server was started again meanwhile (a new manager).
      if (this._sessionManager === manager) this._sessionManager = null;
    };
    if (teardown.length === 0) release();
    // A session's teardown is async (`onDisconnect`, hosted `on_destroyed`)
    // and suspends into the manager: release it once they are done.
    else void Promise.allSettled(teardown).then(release);
  }

  /**
   * Get the server URL
   */
  get url(): string | null {
    if (!this.server) return null;
    const hostname = this._config.hostname ?? "localhost";
    const port = this._config.port ?? 3000;
    return `ws://${hostname}:${port}`;
  }

  /**
   * Discover components from the source directory.
   * Populates _discoveredComponents and sets _ui from the entry component
   * if not already set via .ui().
   */
  private async discoverFromSource(): Promise<void> {
    const dir = this._sourceDir!;
    log.info(`Discovering components from ${dir}...`);

    const discovered = await discoverComponents(dir);
    const loaded = await loadDiscoveredComponents(discovered);

    // Replace — never merge into — the previous discovery: a component
    // deleted from disk must stop resolving after a reload (otherwise a
    // still-referenced, deleted component kept rendering its cached
    // template until the reference was removed too).
    const previous = this._discoveredComponents;
    const next: typeof previous = new Map();
    for (const [name, { module, template }] of loaded) {
      next.set(name, { template, module });
    }
    this._discoveredComponents = next;

    // Discovery imports each component's `.ts`, and named modules
    // self-register in the shared HypenApp registry as a side effect — so a
    // deleted module would still be resolved (and mounted) from there. Drop
    // registry entries discovery itself put there for components that are
    // gone; definitions a host registered by hand are left alone.
    const registry = registryOf(this._app);
    if (registry) {
      for (const [name, entry] of previous) {
        if (next.has(name) || !entry.module) continue;
        if (registry.get(name) === entry.module) {
          registry.delete(name);
          log.info(`Component "${name}" was removed from ${dir}`);
        }
      }
      // A re-added component whose `.ts` is served from the ESM cache (same
      // mtime as before) does not re-run its self-registration: restore it.
      for (const [name, entry] of next) {
        const def = entry.module as (HypenModuleDefinition<any> & { name?: string }) | undefined;
        if (def && def.name === name && !registry.has(name)) registry.set(name, def);
      }
    }

    log.info(
      `Discovered ${this._discoveredComponents.size} components: ${Array.from(this._discoveredComponents.keys()).join(", ")}`
    );

    // If .ui() was not called, use the entry component's template
    if (!this._ui) {
      const entry = this._discoveredComponents.get(this._moduleName);
      if (entry) {
        this._ui = entry.template;
        log.info(`Set UI from discovered "${this._moduleName}" (${this._ui.length} bytes, first 80: ${JSON.stringify(this._ui.substring(0, 80))})`);
      }
    }
  }

  /**
   * Put the hosted module definitions where every other module is found:
   * the `HypenApp` registry (routes, nested mounts, `Pricing {}` resolution)
   * and, for a hosted module whose template is a discovered `.hypen` file,
   * the discovery map. Runs after every discovery pass.
   *
   * @throws {HostedModuleSetupError} `DUPLICATE_MODULE` when a hosted
   *   module shares its name (scope) with a TypeScript module.
   */
  private installHostedDefinitions(): void {
    const hosted = this._hosted;
    if (!hosted || hosted.size === 0) return;
    // A private registry when the app brought none: hosted definitions
    // never leak into the process-wide `app` singleton by themselves.
    this._app ??= new HypenApp();
    const registry = registryOf(this._app);
    if (!registry) {
      throw new HostedModuleSetupError("The app passed to .app() has no module registry.", {
        code: "INVALID_OPTIONS",
        hint: "pass a HypenApp (`app` from @hypen-space/core)",
      });
    }
    const duplicate = (definition: HostedModuleDefinition, other: string, what: string): HostedModuleSetupError =>
      new HostedModuleSetupError(
        `Module name collision: ${hostedModuleDisplayName(definition)} is declared as a hosted (WASM) module (${definition.hosted.declaredAt}) ` +
          `and ${what} "${other}" — both would use the state scope "${definition.name.toLowerCase()}".`,
        {
          code: "DUPLICATE_MODULE",
          module: definition.name,
          field: definition.hosted.declaredAt,
          hint: "rename one of them, or remove the TypeScript module if the component replaces it",
        }
      );
    for (const definition of hosted.list()) {
      const scope = definition.name.toLowerCase();
      if (this._module && !isHostedModuleDefinition(this._module) && this._moduleName.toLowerCase() === scope) {
        throw duplicate(definition, this._moduleName, "the entry module is");
      }
      for (const [name, existing] of registry) {
        if (name.toLowerCase() !== scope || existing === definition) continue;
        if (isHostedModuleDefinition(existing)) {
          // An earlier definition of the same hosted module (a reload).
          if (name !== definition.name) throw duplicate(definition, name, "another hosted module is named");
          continue;
        }
        if (isTemplateOnly(existing)) {
          // Discovery's stand-in for a `.hypen` file without a `.ts`.
          registry.delete(name);
          continue;
        }
        throw duplicate(definition, name, "a TypeScript module is named");
      }
      let resolved = definition;
      for (const [name, component] of this._discoveredComponents) {
        if (name.toLowerCase() !== scope) continue;
        if (component.module && !isHostedModuleDefinition(component.module) && !isTemplateOnly(component.module)) {
          throw duplicate(definition, name, "the components directory has a TypeScript module named");
        }
        // The components directory holds the module's template: use it
        // unless the declaration brought its own.
        if (definition.template === undefined) resolved = { ...definition, template: component.template };
        this._discoveredComponents.set(name, { template: resolved.template ?? component.template, module: resolved });
      }
      registry.set(definition.name, resolved);
      this._installedHosted.set(definition.name, resolved);
    }
  }

  /**
   * Take this server's hosted definitions back out of the app's module
   * registry (which may be the process-wide `app`): an entry is removed
   * only while it is still the object this server put there.
   */
  private uninstallHostedDefinitions(): void {
    const registry = registryOf(this._app);
    for (const [name, definition] of this._installedHosted) {
      if (registry?.get(name) === definition) registry.delete(name);
    }
    this._installedHosted.clear();
  }

  /**
   * Every `reads` / `dispatches` grant must name a module of this app.
   *
   * @throws {HostedModuleSetupError} `UNKNOWN_GRANT_TARGET`
   */
  private assertHostedGrants(definitions: readonly HostedModuleDefinition[]): void {
    // scope → how the module is listed in the message.
    const known = new Map<string, string>();
    const add = (name: string) => {
      if (!name.startsWith("__")) known.set(name.toLowerCase(), name);
    };
    // A package's module is listed by the name its author gave it, with the
    // package; the namespaced name it is registered under comes second.
    const addHosted = (definition: HostedModuleDefinition) =>
      known.set(definition.name.toLowerCase(), hostedModuleDisplayName(definition, "list"));
    add(this._moduleName);
    for (const name of this._app?.components.keys() ?? []) add(name);
    for (const [name, component] of this._discoveredComponents) {
      if (component.module) add(name);
    }
    for (const definition of this._hosted?.list() ?? []) addHosted(definition);
    for (const definition of definitions) addHosted(definition);

    for (const definition of definitions) {
      const { grants, grantsAt } = definition.hosted;
      for (const key of ["reads", "dispatches"] as const) {
        for (const target of grants[key]) {
          // The name the module uses may stand for another module here.
          const scope = grants.aliases?.[target] ?? target;
          if (known.has(scope)) continue;
          const name = definition.hosted.label ?? definition.name;
          const shown = hostedModuleDisplayName(definition);
          throw new HostedModuleSetupError(
            (scope === target
              ? `Hosted module ${shown} is granted ${key} on "${target}", but the app has no such module `
              : `Hosted module ${shown} is granted ${key} on "${target}", which here means "${scope}", but the app has no module "${scope}" `) +
              `(modules: ${[...known.values()].join(", ") || "none"}).`,
            {
              code: "UNKNOWN_GRANT_TARGET",
              module: name,
              field: scope === target ? `${grantsAt}.${key}` : `${grantsAt}.aliases.${target}`,
              hint:
                scope === target
                  ? `use one of the app's module names, point "${target}" at one of them (a map / \`aliases\`), or remove "${target}" from ${grantsAt}.${key}`
                  : `point "${target}" at one of the app's modules, or remove "${target}" from ${grantsAt}.${key}`,
            }
          );
        }
      }
    }
  }

  /**
   * Pick the entry module when `.module()` was not called: the module named
   * `"App"` (the scaffold convention and the `.module()` default name) if
   * the app registry or `.source()` discovery has one, otherwise the only
   * candidate. Framework builtins (`__Router`, …) never count. Anything else
   * is ambiguous and throws, naming the candidates.
   */
  private resolveEntryModule(): void {
    const candidates = new Map<string, { module?: HypenModuleDefinition<any>; template?: string }>();
    for (const [name, comp] of this._discoveredComponents) {
      if (name.startsWith("__")) continue;
      // A hosted module is never the entry (the entry backs the engine's
      // primary slot, which only a TypeScript module can).
      if (isHostedModuleDefinition(comp.module)) continue;
      candidates.set(name, { module: comp.module, template: comp.template });
    }
    if (this._app) {
      for (const [name, def] of this._app.components) {
        if (name.startsWith("__")) continue;
        if (isHostedModuleDefinition(def)) continue;
        const found = candidates.get(name);
        // A registry definition carries the handlers; prefer it over an
        // auto-stateless discovered module, keep the discovered template.
        candidates.set(name, { module: def, template: found?.template ?? def.template });
      }
    }

    let name: string | undefined;
    if (candidates.has(this._moduleName)) name = this._moduleName;
    else if (candidates.size === 1) name = candidates.keys().next().value;

    const picked = name !== undefined ? candidates.get(name) : undefined;
    if (name === undefined || !picked) {
      const names = Array.from(candidates.keys());
      throw new Error(
        names.length === 0
          ? "Module not set. Call .module(name, def), or register a module on the app passed to .app()"
          : `Module not set and the entry is ambiguous (${names.join(", ")}). ` +
              `Name one "App", or call .module(name, def) to choose the entry`
      );
    }
    this._moduleName = name;
    // A template-only candidate becomes a stateless module.
    this._module = picked.module ?? {
      actions: [],
      stateKeys: [],
      initialState: {},
      handlers: { onAction: new Map() },
    };
    if (!this._ui && picked.template) this._ui = picked.template;
    log.info(`Entry module: "${name}" (no .module() call)`);
  }

  /**
   * Bun WebSocket `open` adapter. Creates a transport over the socket,
   * spins up a `RemoteSession`, and tracks both for dispatch.
   */
  private handleOpen(ws: ServerWebSocket<unknown>) {
    try {
      const transport = createBunWebSocketTransport(ws);
      const session = this.createSession(transport, { socketHandle: ws });
      this._wsToSession.set(ws, session);
    } catch (error) {
      log.error("Error handling WebSocket open:", error);
      ws.close(1011, "Internal server error");
    }
  }

  /**
   * The Rust device broker factory (lazily created): one `WasmDeviceBroker`
   * per device connection, all sharing one process-wide retained-bytes pool.
   */
  private deviceBrokerFactory(): WasmDeviceBrokerFactory {
    this._deviceBrokerFactory ??= createWasmDeviceBrokerFactory({
      poolBytes: this._deviceOptions.processRetainedBytes ?? DEFAULT_PROCESS_RETAINED_BYTES,
    });
    return this._deviceBrokerFactory;
  }

  /**
   * Bun WebSocket `message` adapter. Forwards raw messages to the session.
   */
  private handleMessage(ws: ServerWebSocket<unknown>, message: string | Buffer): void {
    const session = this._wsToSession.get(ws);
    if (!session) return;
    // Bun delivers text frames as strings and binary frames as Buffers. A
    // binary frame is device-plane data (RFC 001 §2.3) when the session has a
    // broker; legacy clients never send binary, so the JSON path stays
    // exactly as before for strings.
    if (typeof message !== "string" && session.deviceBroker) {
      session.receiveBinary(new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
      return;
    }
    session.receive(message).catch((err) =>
      log.error("Error handling WebSocket message:", err)
    );
  }

  /**
   * Bun WebSocket `close` adapter. Tears down the session.
   */
  private handleClose(ws: ServerWebSocket<unknown>): void {
    const session = this._wsToSession.get(ws);
    if (!session) return;
    this._wsToSession.delete(ws);
    session.destroy().catch((err) =>
      log.error("Error tearing down session:", err)
    );
  }

  /**
   * Hot reload: refresh discovery, then disconnect every connected client
   * so it reconnects into a fresh session built from the newly loaded
   * code (templates AND module definitions).
   *
   * Reconnect — not re-render-in-place: reconciling new source into a
   * live session proved unreliable (the Router's cached subtrees survive
   * `clearResolvedComponents`, producing empty diffs, and the re-render
   * left nested modules' reactive wiring dead). Disconnected clients
   * auto-reconnect with their session id; the suspended session resumes,
   * and EVERY module's saved state — primary, nested and route modules —
   * is restored from the session snapshot under the state-shape rule
   * (`mergeRestoredState`: keys that still exist with the same kind keep
   * their values). A primary module's `onReconnect` handler still runs.
   */
  async reload(): Promise<void> {
    if (this._sourceDir) {
      // Reset _ui so discoverFromSource picks up the latest entry template
      this._ui = "";
      await this.discoverFromSource();
      this.installExtraComponents();
      this.installHostedDefinitions();
      // Refresh the primary module definition too — discovery re-imports
      // the entry's .ts (mtime-busted), so edited handlers/initial state
      // apply to resumed sessions without a server restart.
      const entry = this._discoveredComponents.get(this._moduleName);
      if (entry?.module) {
        this._module = entry.module as HypenModule<any>;
      }
    }

    if (!this._ui) {
      log.warn("Reload skipped: no UI template available");
      return;
    }

    for (const session of [...this._sessions]) {
      if (!session.helloReceived) continue;
      try {
        session.disconnectForReload();
      } catch (e: any) {
        log.error(`Failed to disconnect client ${session.id} for reload:`, e);
      }
    }
  }

  /**
   * Get current client count
   */
  getClientCount(): number {
    return this._sessions.size;
  }

  /**
   * Get session stats
   */
  getSessionStats(): {
    activeSessions: number;
    pendingSessions: number;
    totalConnections: number;
  } {
    return this._sessionManager?.getStats() ?? {
      activeSessions: 0,
      pendingSessions: 0,
      totalConnections: 0,
    };
  }

  /**
   * Broadcast a server→client message to all ready sessions.
   */
  broadcast(message: OutgoingMessage): void {
    for (const session of this._sessions) {
      if (!session.helloReceived) continue;
      session.send(message);
    }
  }
}

/**
 * Convenience function to create and start a RemoteServer
 */
export async function serve(options: {
  /** A built definition or an unbuilt builder (built here). */
  module: HypenModuleLike<any>;
  moduleName?: string;
  ui?: string;
  source?: string;
  port?: number;
  hostname?: string;
  /** Negotiate permessage-deflate compression (default: true) */
  compression?: boolean;
  session?: SessionConfig;
  onConnection?: (client: RemoteClient) => void;
  onDisconnection?: (client: RemoteClient) => void;
}): Promise<RemoteServer> {
  const server = new RemoteServer()
    .module(options.moduleName ?? "App", options.module);

  if (options.source) {
    server.source(options.source);
  }

  if (options.ui) {
    server.ui(options.ui);
  }

  if (options.port || options.hostname || options.compression !== undefined) {
    server.config({
      port: options.port,
      hostname: options.hostname,
      compression: options.compression,
    });
  }

  if (options.session) {
    server.session(options.session);
  }

  if (options.onConnection) {
    server.onConnection(options.onConnection);
  }

  if (options.onDisconnection) {
    server.onDisconnection(options.onDisconnection);
  }

  return server.listen(options.port);
}

/** The mutable registry behind a `HypenApp` (discovery bookkeeping only). */
/**
 * Whether `definition` is discovery's stand-in for a `.hypen` file with no
 * `.ts` beside it: no state, no actions, no lifecycle.
 */
function isTemplateOnly(definition: HypenModuleDefinition<any>): boolean {
  const state = definition.initialState;
  const hasState = state !== null && typeof state === "object" && Object.keys(state as object).length > 0;
  const handlers = definition.handlers;
  return (
    !hasState &&
    (definition.actions?.length ?? 0) === 0 &&
    handlers.onAction.size === 0 &&
    !handlers.onCreated &&
    !handlers.onActivated &&
    !handlers.onDeactivated &&
    !handlers.onDestroyed
  );
}

function registryOf(
  appInstance: HypenApp | null
): Map<string, HypenModuleDefinition<any>> | null {
  const registry = (appInstance as unknown as { _registry?: unknown } | null)?._registry;
  return registry instanceof Map ? (registry as Map<string, HypenModuleDefinition<any>>) : null;
}
