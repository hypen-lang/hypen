/* @ts-self-types="./hypen_engine.d.ts" */

/**
 * The server-side device broker for one device-enabled connection.
 *
 * ```js
 * const broker = new WasmDeviceBroker({ ack }, now());
 * const core = broker.start(now());            // {id} | {error}
 * broker.ownerActivated("m1", 1, now());
 * const r = broker.open({ capability: "gallery.pick", params, moduleInstanceId: "m1", activationId: 1 }, now());
 * socket.onmessage = (m) => typeof m.data === "string"
 *   ? broker.onText(m.data, now()) : broker.onFrame(new Uint8Array(m.data), now());
 * for (const o of broker.poll()) { ...sendText / sendFrame / event / data / settled / closeConnection... }
 * const next = broker.tick(now());             // schedule the next tick (or undefined)
 * ```
 *
 * Freeing the object (`free()`, or the `FinalizationRegistry` reclaiming
 * an unreachable one) closes the broker with `connectionLost` if the host
 * did not, so its retained bytes always return to a shared
 * `WasmRetainedBytesPool` (see `device_binding::OwnedBroker`).
 */
export class WasmDeviceBroker {
    static __wrap(ptr) {
        ptr = ptr >>> 0;
        const obj = Object.create(WasmDeviceBroker.prototype);
        obj.__wbg_ptr = ptr;
        WasmDeviceBrokerFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmDeviceBrokerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmdevicebroker_free(ptr, 0);
    }
    /**
     * @param {string} module_instance_id
     * @returns {boolean}
     */
    admitsBackground(module_instance_id) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_admitsBackground(this.__wbg_ptr, ptr0, len0);
        return ret !== 0;
    }
    /**
     * Server-initiated cancel (sends `cancel`, settles `cancelled`).
     * @param {number} id
     * @param {number} now_ms
     */
    cancel(id, now_ms) {
        const ret = wasm.wasmdevicebroker_cancel(this.__wbg_ptr, id, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Close the device plane locally with a wire error code
     * (`"connectionLost"`); throws on an unknown code.
     * @param {string} code
     */
    close(code) {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_close(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The consumer finished the next `chunks` data chunks of stream `id`.
     * @param {number} id
     * @param {number} chunks
     * @param {number} now_ms
     */
    consumedData(id, chunks, now_ms) {
        const ret = wasm.wasmdevicebroker_consumedData(this.__wbg_ptr, id, chunks, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The consumer finished `n` JSON events of stream `id`.
     * @param {number} id
     * @param {number} n
     * @param {number} now_ms
     */
    consumedEvents(id, n, now_ms) {
        const ret = wasm.wasmdevicebroker_consumedEvents(this.__wbg_ptr, id, n, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number | undefined}
     */
    get coreStreamId() {
        const ret = wasm.wasmdevicebroker_coreStreamId(this.__wbg_ptr);
        return ret === 0x100000001 ? undefined : ret;
    }
    /**
     * @param {string} module_instance_id
     * @returns {boolean}
     */
    hasBackgroundWork(module_instance_id) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_hasBackgroundWork(this.__wbg_ptr, ptr0, len0);
        return ret !== 0;
    }
    /**
     * A snapshot of the broker state (see `device_binding::info_json`).
     * @returns {any}
     */
    info() {
        const ret = wasm.wasmdevicebroker_info(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get isClosed() {
        const ret = wasm.wasmdevicebroker_isClosed(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @param {number} id
     * @returns {boolean}
     */
    isLive(id) {
        const ret = wasm.wasmdevicebroker_isLive(this.__wbg_ptr, id);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get liveCount() {
        const ret = wasm.wasmdevicebroker_liveCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * A broker from the configuration (JSON string or object; only `ack`
     * is required). Throws on a malformed configuration.
     * @param {any} config
     * @param {number} now_ms
     */
    constructor(config, now_ms) {
        const ret = wasm.wasmdevicebroker_new(config, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0] >>> 0;
        WasmDeviceBrokerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * The next deadline without running anything, or `undefined`.
     * @returns {number | undefined}
     */
    nextDeadline() {
        const ret = wasm.wasmdevicebroker_nextDeadline(this.__wbg_ptr);
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * Feed one client → server binary frame; true when accepted.
     * @param {Uint8Array} frame
     * @param {number} now_ms
     * @returns {boolean}
     */
    onFrame(frame, now_ms) {
        const ptr0 = passArray8ToWasm0(frame, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_onFrame(this.__wbg_ptr, ptr0, len0, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Feed one client → server device text message; true when it was for
     * a live request.
     * @param {string} text
     * @param {number} now_ms
     * @returns {boolean}
     */
    onText(text, now_ms) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_onText(this.__wbg_ptr, ptr0, len0, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Open a request (spec: JSON string or object); `download` carries
     * `file.save` bytes. Returns `{id}` or `{error: {code, detail?}}`;
     * throws on a malformed spec.
     * @param {any} spec
     * @param {number} now_ms
     * @param {Uint8Array | null} [download]
     * @returns {any}
     */
    open(spec, now_ms, download) {
        var ptr0 = isLikeNone(download) ? 0 : passArray8ToWasm0(download, wasm.__wbindgen_malloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_open(this.__wbg_ptr, spec, now_ms, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {number} id
     * @returns {number | undefined}
     */
    outstandingCredit(id) {
        const ret = wasm.wasmdevicebroker_outstandingCredit(this.__wbg_ptr, id);
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * @param {number} id
     * @returns {number | undefined}
     */
    outstandingEventCredit(id) {
        const ret = wasm.wasmdevicebroker_outstandingEventCredit(this.__wbg_ptr, id);
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * Record a module activation; false for a stale one.
     * @param {string} module_instance_id
     * @param {number} activation_id
     * @param {number} now_ms
     * @returns {boolean}
     */
    ownerActivated(module_instance_id, activation_id, now_ms) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_ownerActivated(this.__wbg_ptr, ptr0, len0, activation_id, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * The activation ended: activation-owned work is cancelled.
     * @param {string} module_instance_id
     * @param {number} activation_id
     * @param {number} now_ms
     */
    ownerDeactivated(module_instance_id, activation_id, now_ms) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_ownerDeactivated(this.__wbg_ptr, ptr0, len0, activation_id, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The module instance was destroyed: all of its work is cancelled.
     * @param {string} module_instance_id
     * @param {number} now_ms
     */
    ownerDestroyed(module_instance_id, now_ms) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_ownerDestroyed(this.__wbg_ptr, ptr0, len0, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {string} module_instance_id
     * @param {number} activation_id
     * @returns {boolean}
     */
    ownerIsActive(module_instance_id, activation_id) {
        const ptr0 = passStringToWasm0(module_instance_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_ownerIsActive(this.__wbg_ptr, ptr0, len0, activation_id);
        return ret !== 0;
    }
    /**
     * Drain every output (and at most one bulk turn) as plain objects.
     * @returns {Array<any>}
     */
    poll() {
        const ret = wasm.wasmdevicebroker_poll(this.__wbg_ptr);
        return ret;
    }
    /**
     * Release a held result's retained-bytes charge (idempotent).
     * @param {number} id
     */
    releaseResult(id) {
        wasm.wasmdevicebroker_releaseResult(this.__wbg_ptr, id);
    }
    /**
     * Planned reopen of `core.capabilities`; the new id or `undefined`.
     * @param {number} now_ms
     * @returns {number | undefined}
     */
    reopenCoreCapabilities(now_ms) {
        const ret = wasm.wasmdevicebroker_reopenCoreCapabilities(this.__wbg_ptr, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] === 0x100000001 ? undefined : ret[0];
    }
    /**
     * Count a connection-level violation the host detected itself.
     * @param {string} reason
     * @param {number} now_ms
     */
    reportViolation(reason, now_ms) {
        const ptr0 = passStringToWasm0(reason, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_reportViolation(this.__wbg_ptr, ptr0, len0, now_ms);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    get retainedBytes() {
        const ret = wasm.wasmdevicebroker_retainedBytes(this.__wbg_ptr);
        return ret;
    }
    /**
     * The revision this broker enforces for `capability@version` (registry
     * revision or its configured override, `maxItemBytes` capped by the
     * broker's), as `{version, mode, data, consent, overflow, lifetimes,
     * maxItemBytes, maxItems, maxInitialCredit, maxOutstandingCredit,
     * maxTimeoutMs}`; `null` when it is not a registry revision.
     * @param {string} capability
     * @param {number} version
     * @returns {any}
     */
    revision(capability, version) {
        const ptr0 = passStringToWasm0(capability, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_revision(this.__wbg_ptr, ptr0, len0, version);
        return ret;
    }
    /**
     * @param {string} capability
     * @returns {number | undefined}
     */
    selectedVersion(capability) {
        const ptr0 = passStringToWasm0(capability, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_selectedVersion(this.__wbg_ptr, ptr0, len0);
        return ret === 0x100000001 ? undefined : ret;
    }
    /**
     * Report the transport's buffered (accepted, unwritten) bytes.
     * @param {number} bytes
     */
    setTransportBuffered(bytes) {
        const ret = wasm.wasmdevicebroker_setTransportBuffered(this.__wbg_ptr, bytes);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Open the connection-owned `core.capabilities` stream:
     * `{id}` or `{error: {code, detail?}}`.
     * @param {number} now_ms
     * @returns {any}
     */
    start(now_ms) {
        const ret = wasm.wasmdevicebroker_start(this.__wbg_ptr, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {string} capability
     * @returns {boolean}
     */
    supports(capability) {
        const ptr0 = passStringToWasm0(capability, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmdevicebroker_supports(this.__wbg_ptr, ptr0, len0);
        return ret !== 0;
    }
    /**
     * Run due timers; the next deadline (absolute ms) or `undefined`.
     * @param {number} now_ms
     * @returns {number | undefined}
     */
    tick(now_ms) {
        const ret = wasm.wasmdevicebroker_tick(this.__wbg_ptr, now_ms);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * As the constructor, sharing `pool`'s aggregate budget.
     * @param {any} config
     * @param {WasmRetainedBytesPool} pool
     * @param {number} now_ms
     * @returns {WasmDeviceBroker}
     */
    static withPool(config, pool, now_ms) {
        _assertClass(pool, WasmRetainedBytesPool);
        const ret = wasm.wasmdevicebroker_withPool(config, pool.__wbg_ptr, now_ms);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return WasmDeviceBroker.__wrap(ret[0]);
    }
}
if (Symbol.dispose) WasmDeviceBroker.prototype[Symbol.dispose] = WasmDeviceBroker.prototype.free;

/**
 * The main Hypen engine interface for JavaScript/WASM runtimes.
 *
 * `WasmEngine` manages the full lifecycle of a Hypen UI: parsing DSL source,
 * maintaining the virtual tree, tracking reactive dependencies, and emitting
 * minimal patches when state changes. It runs in a single-threaded WASM
 * environment (browsers, Node.js, Bun, Deno).
 *
 * # Quick Start
 *
 * ```js
 * import { WasmEngine } from "@hypen-space/core";
 *
 * const engine = new WasmEngine();
 *
 * // 1. Register primitives so the engine doesn't try to resolve them as components
 * engine.registerPrimitive("Text");
 * engine.registerPrimitive("Column");
 *
 * // 2. Receive patches via callback
 * engine.setRenderCallback((patches) => {
 *     for (const patch of patches) {
 *         applyPatch(patch); // Create, SetProp, Insert, Remove, etc.
 *     }
 * });
 *
 * // 3. Optionally set up a module for stateful UI
 * engine.setModule("Counter", ["increment"], ["count"], { count: 0 });
 *
 * // 4. Render DSL source — patches are emitted via the callback
 * engine.renderSource('Column { Text("Count: @{state.count}") }');
 *
 * // 5. Update state — only affected nodes are re-rendered
 * engine.updateState({ count: 1 });
 * ```
 *
 * # Patch Protocol
 *
 * All UI mutations are expressed as [`Patch`] values emitted through the render
 * callback. Patches use camelCase field names for direct JavaScript consumption.
 * See [`Patch`] for the full variant list and field documentation.
 *
 * # Component Resolution
 *
 * Custom components (anything not registered as a primitive) are resolved lazily
 * via the component resolver callback set with [`set_component_resolver`]. The
 * resolver receives `(componentName, contextPath)` and should return
 * `{ source: string, path: string }` or `null`.
 *
 * # Revision Tracking
 *
 * Every render cycle (initial render or state update that produces patches)
 * increments the revision counter. Use [`get_revision`] to detect stale state
 * in async workflows.
 */
export class WasmEngine {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmEngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmengine_free(ptr, 0);
    }
    /**
     * Kebab-case ids of every accessibility rule this engine build's
     * conformance pass checks (from `ir::conformance::ALL_RULES`, so the
     * list cannot drift from the `A11yRule` enum). Hosts compare it against
     * the rule set they were built to expect: a prebuilt WASM that predates
     * a rule still exposes `checkAccessibility` and looks current while
     * silently never firing the newer rule.
     * @returns {string[]}
     */
    a11yRules() {
        const ret = wasm.wasmengine_a11yRules(this.__wbg_ptr);
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * Run the hosted module's `on_activated` and fold its output like a
     * dispatch (this is where a module subscribes to other scopes). Returns
     * `false`, doing nothing, when `scope` hosts no module.
     * @param {string} scope
     * @returns {boolean}
     */
    activateHostedModule(scope) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_activateHostedModule(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Run the dev-mode accessibility conformance pass over a DSL source and
     * return any findings as
     * `[{ rule, elementType, message, span?, line?, col?, suppressed? }]`.
     * Hosts wire this into a dev console / editor diagnostics; an empty
     * array means nothing actionable was found. Flags only un-derivable
     * gaps (icon-only controls, missing alt, unleveled headings, nested
     * interactives). `suppressed: true` marks findings matched by an inline
     * `// hypen-a11y-ignore` directive (resolved by `locate_diagnostics`) —
     * hosts count and report them but must not fail on or squiggle them.
     *
     * `span` is the offending element name token's byte range in `source`;
     * `line`/`col` are its resolved position (1-based; `col` counts Unicode
     * codepoints — the human/CLI convention). Resolution happens here, at
     * the binding, so every host shares one byte→column rule. LSP-style
     * consumers needing 0-based UTF-16 positions should resolve `span`
     * themselves.
     * @param {string} source
     * @returns {any}
     */
    checkAccessibility(source) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_checkAccessibility(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Clear resolved components and caches, preserving primitives and resolver.
     */
    clearResolvedComponents() {
        wasm.wasmengine_clearResolvedComponents(this.__wbg_ptr);
    }
    /**
     * Remove all nodes from the instance tree without emitting Remove patches.
     */
    clearTree() {
        wasm.wasmengine_clearTree(this.__wbg_ptr);
    }
    /**
     * Complete a deferred HTTP request (`hypen:http/deferred`): report how
     * the request an `{ type: "http", id, … }` effect asked for ended, and
     * run the module's completion action with it.
     *
     * `result` is `{ ok: true, status, headers?, body? }` (any status — a
     * 404 is a completed exchange) or `{ ok: false, error: { kind, message? } }`
     * with `kind` one of `"network"`, `"timeout"`, `"denied"`,
     * `"too-large"`, `"invalid-response"`. `headers` is an object or an
     * array of `[name, value]` pairs; `body` a `Uint8Array`, `ArrayBuffer`
     * or string.
     *
     * Returns `true` when the completion action ran, `false` when the
     * module was destroyed or reloaded while the request was in flight (the
     * result is dropped). Call it exactly once per effect, and not from
     * inside the effect handler (the engine is busy there): perform the
     * request asynchronously and complete it when it settles.
     *
     * Throws `invalidArgument` (nothing consumed: the request stays in
     * flight), `unknownHttpRequest`, and — when the completion action ran
     * and failed — `moduleCallFailed` / `cascadeIncomplete` with `report`.
     * @param {number} id
     * @param {any} result
     * @returns {boolean}
     */
    completeHttpRequest(id, result) {
        const ret = wasm.wasmengine_completeHttpRequest(this.__wbg_ptr, id, result);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Return a JSON snapshot of the active module's current state.
     * @returns {any}
     */
    currentState() {
        const ret = wasm.wasmengine_currentState(this.__wbg_ptr);
        return ret;
    }
    /**
     * Run the hosted module's `on_deactivated` and fold its output. Returns
     * `false`, doing nothing, when `scope` hosts no module.
     * @param {string} scope
     * @returns {boolean}
     */
    deactivateHostedModule(scope) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_deactivateHostedModule(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Parse a component and return a human-readable debug string.
     * @param {string} source
     * @returns {string}
     */
    debugParseComponent(source) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.wasmengine_debugParseComponent(this.__wbg_ptr, ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    /**
     * Tear a hosted module down: run `on_destroyed`, remove everything the
     * engine holds for the scope (instance, routing, grants, subscriptions
     * in both directions, the state slot), destroy the host-side instance.
     * Returns `false` when `scope` hosts no module.
     *
     * The teardown always completes; when the hook or the host's `destroy`
     * failed, that is thrown afterwards (`hostError`, `stage`
     * `"onDestroyed"` / `"destroy"`).
     * @param {string} scope
     * @returns {boolean}
     */
    destroyHostedModule(scope) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_destroyHostedModule(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Parse a DSL source and return every `Router { Route ... }` block
     * it contains, for SDKs that want to auto-wire a ManagedRouter
     * against the template without making the user repeat the route
     * table. Returns `[{ moduleScope, routes: [{ path, elementNames }] }]`
     * — `elementNames` is BFS-ordered so the SDK can pick the first
     * name that matches a registered module.
     * @param {string} source
     * @returns {any}
     */
    discoverRouters(source) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_discoverRouters(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Dispatch a named action, invoking the registered handler (if any).
     * @param {string} name
     * @param {any} payload
     */
    dispatchAction(name, payload) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_dispatchAction(this.__wbg_ptr, ptr0, len0, payload);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Dispatch on behalf of an external caller.
     *
     * Authorises against exactly what `listActions` advertises, then routes
     * through the same handler path a UI dispatch would take. Throws when
     * the name is not externally dispatchable, when a built-in is used in an
     * app that does not declare it, or when `set_input` names an undeclared
     * field.
     * @param {string} name
     * @param {any} payload
     */
    dispatchExternal(name, payload) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_dispatchExternal(this.__wbg_ptr, ptr0, len0, payload);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Dispatch `name` straight to the hosted module under `scope`.
     *
     * **Host-trusted**: it skips the renderer's ownership checks, so never
     * feed it a scope or name taken from client input (that is
     * `dispatchAction`). `payload` is any JSON value.
     *
     * Throws `unknownModule` / `actionNotAccepted` before anything runs;
     * `moduleCallFailed` when the module's own call failed (nothing
     * applied); `cascadeIncomplete` when it ran and some follow-ups failed
     * (applied state stands). The last two carry `report`.
     * @param {string} scope
     * @param {string} name
     * @param {any} payload
     */
    dispatchModuleAction(scope, name, payload) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_dispatchModuleAction(this.__wbg_ptr, ptr0, len0, ptr1, len1, payload);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * The built-in external action names, as
     * `{ navigate, back, setInput, bindAction }`.
     *
     * Exported so SDKs bind to these rather than hardcoding the literals.
     * They were hardcoded in four SDKs at once, which is why renaming
     * `navigate` to `hypen.navigate` (to stop it colliding with `Link`'s own
     * declared action) broke all four silently instead of at the call site.
     * @returns {any}
     */
    externalBuiltinNames() {
        const ret = wasm.wasmengine_externalBuiltinNames(this.__wbg_ptr);
        return ret;
    }
    /**
     * The whole current state of the module registered under `scope` (any
     * letter case) — hosted or in-process — or `null` when there is none.
     *
     * **Host-trusted**: unlike `getStateAt`, which serves an external caller
     * only what the rendered templates declare, this returns everything the
     * module holds. A hosted module's state lives only in the engine, so
     * this is how server code reads it.
     * @param {string} scope
     * @returns {any}
     */
    getModuleState(scope) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_getModuleState(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    /**
     * Get the current revision number.
     * @returns {bigint}
     */
    getRevision() {
        const ret = wasm.wasmengine_getRevision(this.__wbg_ptr);
        return BigInt.asUintN(64, ret);
    }
    /**
     * Read module state, whole or at a path.
     *
     * Pass `null`/`undefined` for `module` to read the primary module, or a
     * registered module's name (case-insensitive). Returns `null` when the
     * module is unknown or the path is absent.
     * @param {string | null} [module]
     * @param {string | null} [path]
     * @returns {any}
     */
    getStateAt(module, path) {
        var ptr0 = isLikeNone(module) ? 0 : passStringToWasm0(module, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(path) ? 0 : passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_getStateAt(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        return ret;
    }
    /**
     * Whether a module host is installed.
     * @returns {boolean}
     */
    hasModuleHost() {
        const ret = wasm.wasmengine_hasModuleHost(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * Every hosted module, in registration order:
     * `[{ scope, component, instanceId, actions, wildcard }]`. `actions`
     * are the names the module lists; `wildcard` says it also accepts any
     * other application action.
     * @returns {any}
     */
    hostedModules() {
        const ret = wasm.wasmengine_hostedModules(this.__wbg_ptr);
        return ret;
    }
    /**
     * Whether the deferred HTTP request in flight under `id` may be sent on
     * to `url` — the allowlist check an effect handler makes before it
     * follows a redirect (use `redirect: "manual"` and ask per hop). `false`
     * for a URL the module may not request, one that is not a valid
     * `http(s)` URL, or an id that is not in flight.
     * @param {number} id
     * @param {string} url
     * @returns {boolean}
     */
    httpRedirectAllowed(id, url) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_httpRedirectAllowed(this.__wbg_ptr, id, ptr0, len0);
        return ret !== 0;
    }
    /**
     * Whether `scope` (any letter case) hosts a module.
     * @param {string} scope
     * @returns {boolean}
     */
    isHostedModule(scope) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_isHostedModule(this.__wbg_ptr, ptr0, len0);
        return ret !== 0;
    }
    /**
     * The structured failures of the most recent module cascade — a
     * dispatch (`dispatchAction` reaching a hosted module, or
     * `dispatchModuleAction`), a lifecycle call, or the subscriber
     * notifications of an `updateState*` — or `null` when it had none.
     *
     * `{ root: { kind, scope, action, hook? }, rootFailed, failureCount,
     * failures: [{ scope, action, outcome, isRoot, origin: { kind, … },
     * cause: { code, … }, message }], message }`. It is the only place the
     * failures of a state write's notifications surface, since
     * `updateState*` do not throw for them.
     * @returns {any}
     */
    lastModuleCascadeReport() {
        const ret = wasm.wasmengine_lastModuleCascadeReport(this.__wbg_ptr);
        return ret;
    }
    /**
     * List every action an external caller may dispatch, as
     * `[{ name, module, builtin }]`.
     *
     * Module-declared actions plus `navigate` / `back` / `set_input`, the
     * last three only when the app declares the backing `Router` or
     * `.bind()`. Framework internals never appear.
     * @returns {any}
     */
    listActions() {
        const ret = wasm.wasmengine_listActions(this.__wbg_ptr);
        return ret;
    }
    /**
     * List `.bind()`-declared writable inputs as
     * `[{ path, prop, elementType, moduleScope }]`, backing `set_input`'s
     * argument schema. `prop` is `checked` / `on` for boolean controls.
     * @returns {any}
     */
    listBindings() {
        const ret = wasm.wasmengine_listBindings(this.__wbg_ptr);
        return ret;
    }
    /**
     * List the app's declared routes as `[{ path, params, moduleScope }]`,
     * backing `navigate`'s argument schema.
     * @returns {any}
     */
    listRoutes() {
        const ret = wasm.wasmengine_listRoutes(this.__wbg_ptr);
        return ret;
    }
    /**
     * The full MCP handshake for this app: `{ protocolVersion, instructions,
     * tools, resources, resourceTemplates, degraded }`.
     *
     * Copy the fields straight into `initialize.instructions`, `tools/list`
     * and `resources/list`. Composed in the engine so five SDKs transport
     * bytes and hand-write no prose — re-deriving or re-describing any of it
     * host-side is what the shape exists to prevent.
     * @returns {any}
     */
    mcpManifest() {
        const ret = wasm.wasmengine_mcpManifest(this.__wbg_ptr);
        return ret;
    }
    /**
     * The most reducer invocations (the root included) one dispatch,
     * lifecycle call or state write may cause in hosted modules and
     * in-process handlers reached by cross-dispatch.
     * @returns {number}
     */
    moduleDispatchBudget() {
        const ret = wasm.wasmengine_moduleDispatchBudget(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * How many deferred HTTP requests one hosted module may have in flight.
     * @returns {number}
     */
    moduleHttpInFlightLimit() {
        const ret = wasm.wasmengine_moduleHttpInFlightLimit(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Create a new engine instance with an empty tree and no module.
     *
     * After construction, you typically:
     * 1. Register primitives with [`register_primitive`]
     * 2. Set a render callback with [`set_render_callback`]
     * 3. Optionally set a component resolver with [`set_component_resolver`]
     * 4. Optionally initialize a module with [`set_module`]
     * 5. Render source with [`render_source`]
     */
    constructor() {
        const ret = wasm.wasmengine_new();
        this.__wbg_ptr = ret >>> 0;
        WasmEngineFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Register a JavaScript function as the handler for a named action.
     * @param {string} action_name
     * @param {Function} handler
     */
    onAction(action_name, handler) {
        const ptr0 = passStringToWasm0(action_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wasmengine_onAction(this.__wbg_ptr, ptr0, len0, handler);
    }
    /**
     * Register a handler for data source actions.
     * @param {Function} handler
     */
    onDataSourceAction(handler) {
        wasm.wasmengine_onDataSourceAction(this.__wbg_ptr, handler);
    }
    /**
     * Register all standard Hypen primitives (Text, Column, Row, Button, etc.)
     */
    registerDefaultPrimitives() {
        wasm.wasmengine_registerDefaultPrimitives(this.__wbg_ptr);
    }
    /**
     * Instantiate a hosted module and wire it into the engine under `scope`.
     *
     * - `component`: the name the component is registered (and, for a
     *   `JsModuleHost`, `prepare()`d) under in the module host. Defaults to
     *   `scope` as given.
     * - `manifest`: `{ name?, version?, storage?, reads?, dispatches?,
     *   http?, httpHosts?, aliases? }`. `reads` / `dispatches` become the
     *   scope's grants, enforced by the engine; they may name in-process
     *   modules. Omitted = no cross-module access. `aliases`
     *   (`{ name: scope }`) says which scope a name in those lists stands
     *   for when it is not the scope of that name: the module and the host
     *   keep the names, the engine translates (`ScopeAliases`). The whole
     *   manifest is handed to the host's `register` (with empty bytes: the
     *   component must already be there).
     * - `config`: the module's `init` config — JSON-encoded, or a
     *   `Uint8Array` passed as is. Omitted = `{}`.
     * - `actions`: an action-list override; omitted = the module's own
     *   `actions` export.
     * - `state`: the state the module already has (a JSON object) — a
     *   session being resumed. Omitted (`undefined` / `null`) = a new
     *   module, whose state is what its `init` returns. When given, `init`
     *   is **not** called and `config` is not used: the scope is seeded
     *   with `state` as is, and the module sees it on its next call
     *   (`on_activated` when the scope is activated, as for any module).
     *   Anything but a plain JSON object is refused with `invalidState`
     *   (`stage: "resume"`) before the host is asked for anything.
     *   Engines that have this argument list `"resume-state"` in
     *   `hostedFeatures()`; older ones ignore it and run `init`.
     *
     * Runs `register` → `instantiate` → `init` (unless `state` is given) →
     * `actions` in the host and seeds the scope's state. Returns
     * `{ scope, component, instanceId, actions, wildcard }`. On any failure
     * nothing stays wired and the instance is destroyed again.
     * @param {string} scope
     * @param {string | null | undefined} component
     * @param {any} manifest
     * @param {any} config
     * @param {any} actions
     * @param {any} state
     * @returns {any}
     */
    registerHostedModule(scope, component, manifest, config, actions, state) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(component) ? 0 : passStringToWasm0(component, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_registerHostedModule(this.__wbg_ptr, ptr0, len0, ptr1, len1, manifest, config, actions, state);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Register a named module for multi-module apps.
     * @param {string} name
     * @param {string[]} actions
     * @param {string[]} state_keys
     * @param {any} initial_state
     */
    registerModule(name, actions, state_keys, initial_state) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayJsValueToWasm0(actions, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArrayJsValueToWasm0(state_keys, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_registerModule(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, initial_state);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Register a primitive element (like Text, Button, etc.) to skip component resolution
     * @param {string} name
     */
    registerPrimitive(name) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wasmengine_registerPrimitive(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Register resources from a JavaScript object (name -> SVG string map).
     * @param {any} resources_js
     */
    registerResources(resources_js) {
        const ret = wasm.wasmengine_registerResources(this.__wbg_ptr, resources_js);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Swap the instance behind a hosted scope for a fresh one of its
     * component, **keeping the scope's state** (hot reload): `register` →
     * `instantiate` → `actions` in the host, re-wire, destroy the old
     * instance. `init` does not run. The old instance's subscriptions are
     * dropped; call `activateHostedModule` so the new one can re-subscribe.
     *
     * `component`, `manifest` and `actions` default to what the scope was
     * registered with (the action list is re-queried from the module).
     * Returns the same descriptor as `registerHostedModule`. On failure the
     * old instance stays in charge.
     * @param {string} scope
     * @param {string | null | undefined} component
     * @param {any} manifest
     * @param {any} actions
     * @returns {any}
     */
    reloadHostedModule(scope, component, manifest, actions) {
        const ptr0 = passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(component) ? 0 : passStringToWasm0(component, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_reloadHostedModule(this.__wbg_ptr, ptr0, len0, ptr1, len1, manifest, actions);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Remove a data source context entirely.
     * @param {string} name
     */
    removeContext(name) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wasmengine_removeContext(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Render a component into a specific parent node (subtree rendering)
     * @param {string} source
     * @param {string} parent_node_id_str
     * @param {any} state_js
     */
    renderInto(source, parent_node_id_str, state_js) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(parent_node_id_str, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_renderInto(this.__wbg_ptr, ptr0, len0, ptr1, len1, state_js);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Render a component source on-demand (for lazy-loaded routes).
     * @param {string} source
     */
    renderLazyComponent(source) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_renderLazyComponent(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Parse and render Hypen DSL source code, emitting patches via the render callback.
     *
     * Supports full document syntax including `import` statements. Imports are
     * resolved synchronously through the component resolver callback (if set).
     *
     * This performs a **full reconciliation** -- the existing tree is diffed against
     * the new IR and minimal patches are emitted. Calling this multiple times with
     * different source replaces the previous UI.
     *
     * # Errors
     *
     * Returns a `JsValue` string error if the source fails to parse.
     * @param {string} source
     */
    renderSource(source) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_renderSource(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Fully reset the engine to its initial empty state.
     */
    reset() {
        wasm.wasmengine_reset(this.__wbg_ptr);
    }
    /**
     * Authorise and resolve an action received from an untrusted client
     * (Remote UI wire input): only a `__hypen_dispatch` envelope whose live
     * node carries the binding resolves; scoped and bare names are refused.
     * The result is trusted input for `dispatchAction`.
     * @param {string} name
     * @param {any} payload
     * @returns {any}
     */
    resolveClientAction(name, payload) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_resolveClientAction(this.__wbg_ptr, ptr0, len0, payload);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Resolve session-local node identity before trusted server fan-out.
     * @param {string} name
     * @param {any} payload
     * @returns {any}
     */
    resolveUIAction(name, payload) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_resolveUIAction(this.__wbg_ptr, ptr0, len0, payload);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Set the component resolver callback
     * @param {Function} resolver
     */
    setComponentResolver(resolver) {
        wasm.wasmengine_setComponentResolver(this.__wbg_ptr, resolver);
    }
    /**
     * Set (or replace) a named data source context.
     * @param {string} name
     * @param {any} data_js
     */
    setContext(name, data_js) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_setContext(this.__wbg_ptr, ptr0, len0, data_js);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Report the item range `[start, end)` (visible rows plus overscan) of
     * the lazy list whose element is `listId`; emits the patches that move
     * its window. Ids naming no windowed list are ignored.
     * @param {string} list_id
     * @param {number} start
     * @param {number} end
     */
    setListViewport(list_id, start, end) {
        const ptr0 = passStringToWasm0(list_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wasmengine_setListViewport(this.__wbg_ptr, ptr0, len0, start, end);
    }
    /**
     * Initialize (or replace) the active module with the given configuration.
     * @param {string} name
     * @param {string[]} actions
     * @param {string[]} state_keys
     * @param {any} initial_state
     */
    setModule(name, actions, state_keys, initial_state) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArrayJsValueToWasm0(actions, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArrayJsValueToWasm0(state_keys, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_setModule(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, initial_state);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Set the dispatch budget (at least 1).
     * @param {number} budget
     */
    setModuleDispatchBudget(budget) {
        wasm.wasmengine_setModuleDispatchBudget(this.__wbg_ptr, budget);
    }
    /**
     * Install (or, with `null` / `undefined`, remove) the handler for the
     * effects a hosted reducer returns that only the embedder can perform.
     * Called as `handler(scope, effect)` with
     * `{ type: "navigate", path }`, `{ type: "delay", ms, then }` (after
     * `ms`, dispatch `then` to `scope` with `dispatchModuleAction`) or
     * `{ type: "http", id, request, then, tag, allowedHosts }` (perform the
     * request, then report it with `completeHttpRequest(id, result)`; the
     * shape is documented on `http_effect_js`). `log` effects go to the
     * engine's logger and never reach it. Without a handler, deferred HTTP
     * requests are refused and completed to the module as `denied`.
     *
     * The handler runs while the engine call that produced the effect is
     * still in progress: it must not call the engine synchronously.
     * @param {any} handler
     */
    setModuleEffectHandler(handler) {
        const ret = wasm.wasmengine_setModuleEffectHandler(this.__wbg_ptr, handler);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Install the JS module host that runs hosted modules: an object with
     * the `JsModuleHost` methods (`register`, `instantiate`, `destroy`,
     * `init`, `dispatch`, `onActivated`, `onDeactivated`, `onDestroyed`,
     * `actions`) — `new JsModuleHost()` from `@hypen-space/module-host`.
     *
     * Throws `invalidArgument` when a method is missing, and
     * `modulesRegistered` when hosted modules are wired (their instances
     * live in the current host).
     * @param {any} host
     */
    setModuleHost(host) {
        const ret = wasm.wasmengine_setModuleHost(this.__wbg_ptr, host);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Set the per-module in-flight cap for deferred HTTP (at least 1).
     * @param {number} limit
     */
    setModuleHttpInFlightLimit(limit) {
        wasm.wasmengine_setModuleHttpInFlightLimit(this.__wbg_ptr, limit);
    }
    /**
     * Set the callback that receives UI patches after each render cycle.
     * @param {Function} callback
     */
    setRenderCallback(callback) {
        wasm.wasmengine_setRenderCallback(this.__wbg_ptr, callback);
    }
    /**
     * Kebab-case ids of every template check rule this engine build knows
     * (`ir::refs::ALL_CHECK_RULES`) — the drift-detection counterpart of
     * `a11yRules()` for `templateRefs`.
     * @returns {string[]}
     */
    templateCheckRules() {
        const ret = wasm.wasmengine_templateCheckRules(this.__wbg_ptr);
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * Extract every located reference a DSL source makes, for static
     * template checks (`hypen check`). Returns
     * `{ refs, diagnostics, declaredComponents, importedComponents }`:
     * `refs` are `[{ kind: "state"|"action"|"item"|"dataSource"|"component",
     * name, path, root?, inLoop, inScope?, builtin?, reserved?,
     * fromExpression, moduleScope?, elementType, span?, line?, col?,
     * ignoreAll?, ignoreRules? }]` — facts only; validity against a module
     * is the host's call. `diagnostics` holds the rules the engine decides
     * alone (`[{ rule, elementType, message, span?, line?, col?,
     * suppressed? }]`). `line`/`col` follow the `checkAccessibility`
     * convention (1-based, codepoint columns).
     * @param {string} source
     * @returns {any}
     */
    templateRefs(source) {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_templateRefs(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Return the total number of nodes currently in the instance tree.
     * @returns {number}
     */
    treeSize() {
        const ret = wasm.wasmengine_treeSize(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Drop a module and every action it declared.
     *
     * **Call on destroy only**, never on unmount: under the default
     * `persist: true` an off-screen module stays registered on purpose, so
     * siblings can still read its state. The SDK's three destroy sites —
     * full stop, `persist: false` unmount, LRU eviction — are the correct
     * call sites.
     * @param {string} name
     */
    unregisterModule(name) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.wasmengine_unregisterModule(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Apply a state patch and re-render affected nodes.
     *
     * `scope` selects the target module:
     * - empty string / null / undefined → primary module set via [`set_module`](Self::set_module)
     * - any other string → named module registered via [`register_module`] (lowercased)
     *
     * `animation` is the optional batch-animation context (Option D cheap
     * subset): a spec object (`{curve: "spring", ...}`) or a bare curve
     * string (`"spring"`). Omitted / `undefined` / `null` → unstamped
     * update, byte-identical to the pre-animation wire format. When the
     * update changes state and the render cycle emits patches, the batch is
     * prefixed with a `{"type": "batchAnimation", "spec": {...}}` prelude.
     * @param {string | null | undefined} scope
     * @param {any} state_patch
     * @param {any | null} [animation]
     */
    updateState(scope, state_patch, animation) {
        var ptr0 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_updateState(this.__wbg_ptr, ptr0, len0, state_patch, isLikeNone(animation) ? 0 : addToExternrefTable0(animation));
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Apply a sparse state update using explicit path-value pairs.
     * See [`update_state`] for `scope` and `animation` semantics.
     * @param {string | null | undefined} scope
     * @param {any} paths_js
     * @param {any} values_js
     * @param {any | null} [animation]
     */
    updateStateSparse(scope, paths_js, values_js, animation) {
        var ptr0 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_updateStateSparse(this.__wbg_ptr, ptr0, len0, paths_js, values_js, isLikeNone(animation) ? 0 : addToExternrefTable0(animation));
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * [`update_state_sparse`](Self::update_state_sparse) with the paths
     * and values handed over as JSON text.
     *
     * `paths_json` is a JSON array of path strings, `values_json` a JSON
     * object mapping each path to its new value. Semantics are identical;
     * only the transport differs. Converting a `JsValue` tree with
     * `serde_wasm_bindgen` calls back into JavaScript for every object and
     * copies every key and string across the boundary one at a time, which
     * for a list-sized update (a thousand rows appended) cost more than
     * the reconcile it fed. One string crosses once and is parsed here.
     *
     * Hosts feature-detect this method and fall back to
     * `updateStateSparse` on an engine build without it.
     * @param {string | null | undefined} scope
     * @param {string} paths_json
     * @param {string} values_json
     * @param {any | null} [animation]
     */
    updateStateSparseJson(scope, paths_json, values_json, animation) {
        var ptr0 = isLikeNone(scope) ? 0 : passStringToWasm0(scope, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(paths_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(values_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmengine_updateStateSparseJson(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, isLikeNone(animation) ? 0 : addToExternrefTable0(animation));
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Validate that the engine is in a consistent state.
     * @returns {any}
     */
    validate() {
        const ret = wasm.wasmengine_validate(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) WasmEngine.prototype[Symbol.dispose] = WasmEngine.prototype.free;

/**
 * An aggregate retained-bytes budget shared by several brokers (every
 * connection of one process, or of one Durable Object). Pass it to
 * `WasmDeviceBroker.withPool`.
 */
export class WasmRetainedBytesPool {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmRetainedBytesPoolFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmretainedbytespool_free(ptr, 0);
    }
    /**
     * Bytes currently reserved across every broker using this pool.
     * @returns {number}
     */
    inUse() {
        const ret = wasm.wasmretainedbytespool_inUse(this.__wbg_ptr);
        return ret;
    }
    /**
     * The pool's byte limit.
     * @returns {number}
     */
    get limit() {
        const ret = wasm.wasmretainedbytespool_limit(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} limit
     */
    constructor(limit) {
        const ret = wasm.wasmretainedbytespool_new(limit);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0] >>> 0;
        WasmRetainedBytesPoolFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) WasmRetainedBytesPool.prototype[Symbol.dispose] = WasmRetainedBytesPool.prototype.free;

/**
 * Build a URL from path + JSON object of query params.
 * @param {string} path
 * @param {string} query_json
 * @returns {string}
 */
export function buildUrl(path, query_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(query_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.buildUrl(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Decode a percent-encoded string (`+` → space).
 * @param {string} input
 * @returns {string}
 */
export function decodeUriComponent(input) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(input, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.decodeUriComponent(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Protocol and broker constants.
 * @returns {any}
 */
export function deviceConstants() {
    const ret = wasm.deviceConstants();
    return ret;
}

/**
 * The `file.save@1` announcement params for `bytes`.
 * @param {string} name
 * @param {string} content_type
 * @param {Uint8Array} bytes
 * @returns {any}
 */
export function deviceFileSaveParams(name, content_type, bytes) {
    const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(content_type, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.deviceFileSaveParams(ptr0, len0, ptr1, len1, ptr2, len2);
    return ret;
}

/**
 * The whole server-side handshake for `hello.device` (strict validation —
 * pass the RAW member text when you have it, so duplicate keys and number
 * spellings are judged as sent — then selection): `{ack}` with the
 * `sessionAck.device` object, or `{ack: null, reason}` when the device
 * plane is disabled (reason for the server log). `serverCapabilities`
 * (`[{name, versions}]` or its JSON; `undefined`/`null` = every capability
 * the broker consumes) replaces the default advertisement; a malformed one
 * throws.
 * @param {any} hello
 * @param {boolean} binary_route
 * @param {any} server_capabilities
 * @returns {any}
 */
export function deviceHandshake(hello, binary_route, server_capabilities) {
    const ret = wasm.deviceHandshake(hello, binary_route, server_capabilities);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Whether `text` is device text over the size limit (decided without
 * parsing it): report it with `reportViolation` instead of parsing.
 * @param {string} text
 * @returns {boolean}
 */
export function deviceIsOversizeText(text) {
    const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.deviceIsOversizeText(ptr0, len0);
    return ret !== 0;
}

/**
 * `hello.device` (JSON string or object) → the `sessionAck.device` object
 * of a broker-backed server, or `null` (device disabled).
 * @param {any} hello
 * @param {boolean} binary_route
 * @returns {any}
 */
export function deviceNegotiate(hello, binary_route) {
    const ret = wasm.deviceNegotiate(hello, binary_route);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * `select_device_ack` with explicit server lists (`serverProtocolVersions`:
 * a number array or its JSON; `serverCapabilities`: `[{name, versions}]` or
 * its JSON); the ack object or `null`. Throws on malformed server lists.
 * @param {any} hello
 * @param {any} server_protocol_versions
 * @param {any} server_capabilities
 * @param {boolean} server_binary
 * @returns {any}
 */
export function deviceSelectAck(hello, server_protocol_versions, server_capabilities, server_binary) {
    const ret = wasm.deviceSelectAck(hello, server_protocol_versions, server_capabilities, server_binary);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * What a broker-backed server advertises: `[{name, versions}]`.
 * @returns {any}
 */
export function deviceServerAdvertisement() {
    const ret = wasm.deviceServerAdvertisement();
    return ret;
}

/**
 * Whether a broker-backed server has a consuming API for a capability
 * revision (an object or JSON string with `mode` and `data`, such as a
 * `WasmDeviceBroker.revision()` answer): unary, or a stream whose data
 * plane flows client to server. Throws when `mode`/`data` is missing or
 * unknown.
 * @param {any} revision
 * @returns {boolean}
 */
export function deviceServerConsumes(revision) {
    const ret = wasm.deviceServerConsumes(revision);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Lowercase hex SHA-256.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function deviceSha256Hex(bytes) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.deviceSha256Hex(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Strictly decode `sessionAck.device` (same result shape).
 * @param {any} ack
 * @returns {any}
 */
export function deviceValidateAck(ack) {
    const ret = wasm.deviceValidateAck(ack);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Strictly decode `hello.device`: `{ok: true, value}` or `{ok: false, error}`.
 * @param {any} hello
 * @returns {any}
 */
export function deviceValidateHello(hello) {
    const ret = wasm.deviceValidateHello(hello);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * JSON-in, JSON-out: returns `[{"path": "...", "value": <any>}, ...]`.
 *
 * See [`crate::portable::diff_paths`] for semantics.
 * @param {string} old_json
 * @param {string} new_json
 * @returns {string}
 */
export function diffPaths(old_json, new_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(old_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(new_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.diffPaths(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Percent-encode a string for URL query components.
 * @param {string} input
 * @returns {string}
 */
export function encodeUriComponent(input) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(input, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.encodeUriComponent(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * The optional features of the hosted-module surface this engine build
 * has, for callers that must run against older engines too:
 *
 * - `"resume-state"`: `registerHostedModule` takes a sixth argument, the
 *   state of a module being resumed (no `init`).
 * - `"list-template-components"`: the free function
 *   `listTemplateComponents(source)` exists.
 *
 * An engine without this function has none of them.
 * @returns {string[]}
 */
export function hostedFeatures() {
    const ret = wasm.hostedFeatures();
    var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v1;
}

/**
 * The components a template refers to: the name of every component tag, in
 * document order, each once. The template's own `module` / `component`
 * declaration is not a reference and is left out; names inside strings,
 * comments, bindings and argument values are never listed. See
 * [`crate::template_rename::list_template_components`].
 *
 * Throws `{ type: "parseError" }` when the template does not parse.
 * @param {string} source
 * @returns {string[]}
 */
export function listTemplateComponents(source) {
    const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.listTemplateComponents(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v2;
}

export function main() {
    wasm.main();
}

/**
 * Match a URL pattern against a path. Returns JSON
 * `{"matched": bool, "params": {"id": "42"}}`.
 *
 * See [`crate::portable::match_path`] for semantics.
 * @param {string} pattern
 * @param {string} path
 * @returns {string}
 */
export function matchPath(pattern, path) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(pattern, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.matchPath(ptr0, len0, ptr1, len1);
        deferred3_0 = ret[0];
        deferred3_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Split `/path?k=v` into `{"path": "...", "query": {...}}`.
 * @param {string} full_path
 * @returns {string}
 */
export function parseQuery(full_path) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(full_path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.parseQuery(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Parse Hypen DSL source and return the AST as a pretty-printed JSON string.
 * @param {string} source
 * @returns {string}
 */
export function parseToJson(source) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.parseToJson(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Serialize a patches array to a pretty-printed JSON string.
 * @param {any} patches
 * @returns {string}
 */
export function patchesToJson(patches) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ret = wasm.patchesToJson(patches);
        var ptr1 = ret[0];
        var len1 = ret[1];
        if (ret[3]) {
            ptr1 = 0; len1 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred2_0 = ptr1;
        deferred2_1 = len1;
        return getStringFromWasm0(ptr1, len1);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * Delete whatever lives at `path`; returns JSON
 * `{"json": <updated>, "removed": bool}`.
 * @param {string} value_json
 * @param {string} path
 * @returns {string}
 */
export function pathDelete(value_json, path) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.pathDelete(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Read the JSON value at a dotted path. Returns `"null"` if the
 * path doesn't resolve.
 * @param {string} value_json
 * @param {string} path
 * @returns {string}
 */
export function pathGet(value_json, path) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.pathGet(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Test whether `path` resolves inside `value_json`. Returns a JSON
 * boolean (`"true"` / `"false"`).
 * @param {string} value_json
 * @param {string} path
 * @returns {string}
 */
export function pathHas(value_json, path) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.pathHas(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Move element `from` of the array at `from_path` to index `to` of the
 * array at `to_path` (the `__hypen_reorder` primitive); returns JSON
 * `{"json": <updated>, "moved": bool}`. See [`crate::portable::path_move`].
 * @param {string} value_json
 * @param {string} from_path
 * @param {number} from
 * @param {string} to_path
 * @param {number} to
 * @returns {string}
 */
export function pathMove(value_json, from_path, from, to_path, to) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(from_path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(to_path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.pathMove(ptr0, len0, ptr1, len1, from, ptr2, len2, to);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Set `new_value_json` at `path` inside `value_json`; returns the
 * updated JSON string.
 * @param {string} value_json
 * @param {string} path
 * @param {string} new_value_json
 * @returns {string}
 */
export function pathSet(value_json, path, new_value_json) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passStringToWasm0(value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(path, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(new_value_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.pathSet(ptr0, len0, ptr1, len1, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Rename the components a template refers to: every tag named `from`
 * (and the template's own `module` / `component` declaration) becomes
 * `to`, for each entry of `renames` (`{ from: to }` as a JSON string).
 * Strings, comments, bindings and argument values are never touched. See
 * [`crate::template_rename::rename_template_components`].
 *
 * Throws `{ type: "parseError" }` when the template does not parse and
 * `{ type: "renameError" }` for an invalid or conflicting rename.
 * @param {string} source
 * @param {string} renames_json
 * @returns {string}
 */
export function renameTemplateComponents(source, renames_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(source, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(renames_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.renameTemplateComponents(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Advance the session state machine by one event.
 *
 * `state_json` and `event_json` must deserialise to
 * [`crate::portable::SessionState`] / [`crate::portable::SessionEvent`].
 * Returns the serialised [`crate::portable::SessionEffect`].
 * @param {string} state_json
 * @param {string} event_json
 * @returns {string}
 */
export function sessionStep(state_json, event_json) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(state_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(event_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.sessionStep(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_ecbf49c1b9d07c30: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_Number_7da99b0afe51b89a: function(arg0) {
            const ret = Number(arg0);
            return ret;
        },
        __wbg_String_8564e559799eccda: function(arg0, arg1) {
            const ret = String(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_bigint_get_as_i64_a4925bc53b16f3d6: function(arg0, arg1) {
            const v = arg1;
            const ret = typeof(v) === 'bigint' ? v : undefined;
            getDataViewMemory0().setBigInt64(arg0 + 8 * 1, isLikeNone(ret) ? BigInt(0) : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_boolean_get_4a348b369b009243: function(arg0) {
            const v = arg0;
            const ret = typeof(v) === 'boolean' ? v : undefined;
            return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
        },
        __wbg___wbindgen_debug_string_43c7ccb034739216: function(arg0, arg1) {
            const ret = debugString(arg1);
            const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_in_035107858ad0083e: function(arg0, arg1) {
            const ret = arg0 in arg1;
            return ret;
        },
        __wbg___wbindgen_is_bigint_15e2d080220c7748: function(arg0) {
            const ret = typeof(arg0) === 'bigint';
            return ret;
        },
        __wbg___wbindgen_is_function_18bea6e84080c016: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_c5f5bb76436a9ab1: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_object_8d3fac158b36498d: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_4d5f2c5b2acf65b0: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_4a711ea9d2e1ef93: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_jsval_eq_65f99081d9ee8f4d: function(arg0, arg1) {
            const ret = arg0 === arg1;
            return ret;
        },
        __wbg___wbindgen_jsval_loose_eq_1a2067dfb025b5ec: function(arg0, arg1) {
            const ret = arg0 == arg1;
            return ret;
        },
        __wbg___wbindgen_number_get_eed4462ef92e1bed: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_d09f733449cbf7a2: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_df03e93053e0f4bc: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_actions_faf4828b4ebdc842: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.actions(arg1);
            return ret;
        }, arguments); },
        __wbg_call_2989817bf2a245b5: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            const ret = arg0.call(arg1, arg2, arg3);
            return ret;
        }, arguments); },
        __wbg_call_85e5437fa1ab109d: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_call_df7a43aecab856a8: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_debug_5cd215874b9b39cc: function(arg0) {
            console.debug(arg0);
        },
        __wbg_destroy_c765e940e4cea0d5: function() { return handleError(function (arg0, arg1) {
            arg0.destroy(arg1);
        }, arguments); },
        __wbg_dispatch_5d915140649d97fe: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4, arg5) {
            var v0 = getArrayU8FromWasm0(arg2, arg3).slice();
            wasm.__wbindgen_free(arg2, arg3 * 1, 1);
            const ret = arg0.dispatch(arg1, v0, arg4, arg5);
            return ret;
        }, arguments); },
        __wbg_done_0ad70482cae88a68: function(arg0) {
            const ret = arg0.done;
            return ret;
        },
        __wbg_entries_d58050057c0390ac: function(arg0) {
            const ret = Object.entries(arg0);
            return ret;
        },
        __wbg_error_51679600615c775d: function(arg0) {
            console.error(arg0);
        },
        __wbg_from_291708c278f9eb83: function(arg0) {
            const ret = Array.from(arg0);
            return ret;
        },
        __wbg_get_6f5cf69c8f3f094a: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_c40e2c3262995a8e: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_d0e1306db90b68d9: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_get_unchecked_3de5bfaaea65f86b: function(arg0, arg1) {
            const ret = arg0[arg1 >>> 0];
            return ret;
        },
        __wbg_get_with_ref_key_6412cf3094599694: function(arg0, arg1) {
            const ret = arg0[arg1];
            return ret;
        },
        __wbg_info_3039b9f214340fcd: function(arg0) {
            console.info(arg0);
        },
        __wbg_init_c8edffefb8b7c954: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            var v0 = getArrayU8FromWasm0(arg3, arg4).slice();
            wasm.__wbindgen_free(arg3, arg4 * 1, 1);
            const ret = arg1.init(arg2, v0);
            const ptr2 = passArray8ToWasm0(ret, wasm.__wbindgen_malloc);
            const len2 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len2, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr2, true);
        }, arguments); },
        __wbg_instanceof_ArrayBuffer_d8e4e51f1cf7287a: function(arg0) {
            let result;
            try {
                result = arg0 instanceof ArrayBuffer;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Map_53b6790994271123: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Map;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Uint8Array_6e48d83da6091cc8: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Uint8Array;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instantiate_a6deb9af27e3b177: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.instantiate(getStringFromWasm0(arg1, arg2));
            return ret;
        }, arguments); },
        __wbg_isArray_2efa5973cef6ec32: function(arg0) {
            const ret = Array.isArray(arg0);
            return ret;
        },
        __wbg_isSafeInteger_6709fb28be12d738: function(arg0) {
            const ret = Number.isSafeInteger(arg0);
            return ret;
        },
        __wbg_iterator_e77d2b7575cca5a7: function() {
            const ret = Symbol.iterator;
            return ret;
        },
        __wbg_length_00dd7227fd4626ad: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_length_5e07cf181b2745fb: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_log_91f1dd1dfd5a4ae8: function(arg0) {
            console.log(arg0);
        },
        __wbg_new_58794ce12509602d: function(arg0, arg1) {
            const ret = new Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_62f131e968c83d75: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_66075f8c2ea6575e: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_74eb411a4d7bd3f1: function() {
            const ret = new Map();
            return ret;
        },
        __wbg_new_a0479da6258a0d71: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_from_slice_e98c2bb0a59c32a0: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_typed_e80fe2772bd6059c: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_next_5428439dfc1d0362: function() { return handleError(function (arg0) {
            const ret = arg0.next();
            return ret;
        }, arguments); },
        __wbg_next_d314789a105729f3: function(arg0) {
            const ret = arg0.next;
            return ret;
        },
        __wbg_now_81a04fc60f4b9917: function() {
            const ret = Date.now();
            return ret;
        },
        __wbg_onActivated_7a80866264c35fe4: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            var v0 = getArrayU8FromWasm0(arg2, arg3).slice();
            wasm.__wbindgen_free(arg2, arg3 * 1, 1);
            const ret = arg0.onActivated(arg1, v0, arg4);
            return ret;
        }, arguments); },
        __wbg_onDeactivated_164724c536f9bd11: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            var v0 = getArrayU8FromWasm0(arg2, arg3).slice();
            wasm.__wbindgen_free(arg2, arg3 * 1, 1);
            const ret = arg0.onDeactivated(arg1, v0);
            return ret;
        }, arguments); },
        __wbg_onDestroyed_f36d08b71e609442: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            var v0 = getArrayU8FromWasm0(arg2, arg3).slice();
            wasm.__wbindgen_free(arg2, arg3 * 1, 1);
            arg0.onDestroyed(arg1, v0);
        }, arguments); },
        __wbg_prototypesetcall_d1a7133bc8d83aa9: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_push_960865cda81df836: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_register_d958a008d6600e60: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4, arg5) {
            arg0.register(getStringFromWasm0(arg1, arg2), getArrayU8FromWasm0(arg3, arg4), arg5);
        }, arguments); },
        __wbg_set_3ba5af57f57f831c: function(arg0, arg1, arg2) {
            const ret = arg0.set(arg1, arg2);
            return ret;
        },
        __wbg_set_6be42768c690e380: function(arg0, arg1, arg2) {
            arg0[arg1] = arg2;
        },
        __wbg_set_7bf9e2df46e7632c: function(arg0, arg1, arg2) {
            arg0[arg1 >>> 0] = arg2;
        },
        __wbg_set_8326741805409e83: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_set_name_280167a140c1fb41: function(arg0, arg1, arg2) {
            arg0.name = getStringFromWasm0(arg1, arg2);
        },
        __wbg_stringify_c585a2d825a78689: function() { return handleError(function (arg0) {
            const ret = JSON.stringify(arg0);
            return ret;
        }, arguments); },
        __wbg_value_414b42ce7b3eca22: function(arg0) {
            const ret = arg0.value;
            return ret;
        },
        __wbg_warn_52ab87a85aca283f: function(arg0) {
            console.warn(arg0);
        },
        __wbindgen_cast_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0) {
            // Cast intrinsic for `I64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_cast_0000000000000003: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000004: function(arg0) {
            // Cast intrinsic for `U64 -> Externref`.
            const ret = BigInt.asUintN(64, arg0);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
        __wbindgen_object_is_undefined: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
    };
    return {
        __proto__: null,
        "./hypen_engine_bg.js": import0,
    };
}

const WasmDeviceBrokerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmdevicebroker_free(ptr >>> 0, 1));
const WasmEngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmengine_free(ptr >>> 0, 1));
const WasmRetainedBytesPoolFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmretainedbytespool_free(ptr >>> 0, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(ptr, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasm;
function __wbg_finalize_init(instance, module) {
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('hypen_engine_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
