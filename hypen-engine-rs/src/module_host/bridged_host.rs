//! Browser [`ModuleHost`] that delegates to a JS-side shim.
//!
//! When the engine itself runs in wasm32 (browser via the `js` feature),
//! it cannot embed `wasmtime`. Instead it forwards every `ModuleHost`
//! method to a JS object — typically a small class that uses
//! `@bytecodealliance/jco` to instantiate WASM Components in the browser
//! and call their typed methods. The engine never sees module bytes; it
//! just speaks the trait.
//!
//! The contract the JS shim must satisfy is documented in the
//! `extern "C"` block below. The reference implementation is the
//! `@hypen-space/module-host` package (`hypen-web/packages/module-host`).
//!
//! Capability grants ride on the manifest wire object passed to
//! `register` (see [`ManifestWire`]): `storage` lists the granted
//! scopes, `http` says whether HTTP egress is granted and `httpHosts`
//! which hosts it is limited to. The shim enforces them — for
//! `http: false` it withholds its `wasi:http` shim and its
//! `hypen:http/deferred` import, mirroring the native hosts' link-time
//! gate.
//!
//! Deferred HTTP: the shim's `hypen:http/deferred.send` only collects the
//! requests of a call and returns them as `httpRequests` on the reducer
//! output (see [`HttpRequestWire`]). It should validate and allowlist-check
//! at `send` so the guest gets a synchronous error, but need not be trusted
//! to: the engine re-checks every request when it folds the output.

use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use super::{
    Effect, HostAction, HostError, HttpRequest, LogLevel, ModuleHost, ModuleInstanceId,
    ModuleManifest, QueuedHttpRequest, ReducerOutput, SiblingState, StorageScope, SubscribeRequest,
};

#[wasm_bindgen]
extern "C" {
    /// A JS-side object that loads and drives WASM Component modules. Must
    /// implement every method below; missing methods cause a JS TypeError at
    /// call time, which the bridge surfaces as [`HostError::Runtime`].
    pub type JsModuleHost;

    /// `manifest` is a plain JS object shaped like [`ManifestWire`]
    /// (`name`, `version`, `storage`, `reads`, `dispatches`, `http`,
    /// `httpHosts`).
    /// Capability gating is the shim's job: it must only expose the
    /// storage scopes listed in `storage`, and must withhold its
    /// `wasi:http` (fetch) shim when `http` is `false` — the browser
    /// equivalent of the native hosts' link-time `wasi:http` gate.
    #[wasm_bindgen(structural, method, js_name = "register", catch)]
    fn js_register(
        this: &JsModuleHost,
        name: &str,
        bytes: &[u8],
        manifest: JsValue,
    ) -> Result<(), JsValue>;

    #[wasm_bindgen(structural, method, js_name = "instantiate", catch)]
    fn js_instantiate(this: &JsModuleHost, name: &str) -> Result<f64, JsValue>;

    #[wasm_bindgen(structural, method, js_name = "destroy", catch)]
    fn js_destroy(this: &JsModuleHost, id: f64) -> Result<(), JsValue>;

    #[wasm_bindgen(structural, method, js_name = "init", catch)]
    fn js_init(this: &JsModuleHost, id: f64, config: Vec<u8>) -> Result<Vec<u8>, JsValue>;

    #[wasm_bindgen(structural, method, js_name = "dispatch", catch)]
    fn js_dispatch(
        this: &JsModuleHost,
        id: f64,
        state: Vec<u8>,
        action: JsValue,
        siblings: JsValue,
    ) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(structural, method, js_name = "onActivated", catch)]
    fn js_on_activated(
        this: &JsModuleHost,
        id: f64,
        state: Vec<u8>,
        siblings: JsValue,
    ) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(structural, method, js_name = "onDeactivated", catch)]
    fn js_on_deactivated(this: &JsModuleHost, id: f64, state: Vec<u8>) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(structural, method, js_name = "onDestroyed", catch)]
    fn js_on_destroyed(this: &JsModuleHost, id: f64, state: Vec<u8>) -> Result<(), JsValue>;

    #[wasm_bindgen(structural, method, js_name = "actions", catch)]
    fn js_actions(this: &JsModuleHost, id: f64) -> Result<JsValue, JsValue>;
}

// ── wire-format types (serialized via serde-wasm-bindgen) ─────────────────

#[derive(Serialize)]
struct ManifestWire<'a> {
    name: &'a str,
    version: &'a str,
    storage: Vec<&'static str>,
    reads: &'a [String],
    dispatches: &'a [String],
    /// Whether `wasi:http` (outbound HTTP egress) is granted. The JS shim is
    /// expected to gate its `wasi:http` (fetch) shim on this — the browser
    /// analogue of the native hosts' link-time gate. Always present on the
    /// wire; a shim reading a manifest that lacks it (older engine) should
    /// treat absence as `true`, matching `ModuleManifest`'s serde default.
    http: bool,
    /// The `http` allowlist as pattern strings (`api.example.com`,
    /// `*.example.com`, either with `:port`); empty = any host. Always
    /// present; a shim that ignores it is still safe for deferred requests
    /// (the engine enforces the allowlist) but not for its own `wasi:http`
    /// shim, which only it can gate.
    #[serde(rename = "httpHosts")]
    http_hosts: Vec<String>,
}

fn scope_str(s: StorageScope) -> &'static str {
    match s {
        StorageScope::Local => "local",
        StorageScope::App => "app",
        StorageScope::Cloud => "cloud",
    }
}

#[derive(Serialize)]
struct ActionWire<'a> {
    name: &'a str,
    /// base64 is *not* used: serde-wasm-bindgen turns `Vec<u8>` into a JS
    /// `Uint8Array` directly. JS-side shims work with Uint8Arrays natively.
    payload: &'a [u8],
}

#[derive(Serialize)]
struct SiblingWire<'a> {
    module: &'a str,
    state: &'a [u8],
}

#[derive(Deserialize)]
struct ReducerOutputWire {
    #[serde(default)]
    state: Option<Vec<u8>>,
    #[serde(default)]
    effects: Vec<EffectWire>,
    #[serde(default)]
    emit: Vec<ActionWireOwned>,
    #[serde(default, rename = "crossDispatch")]
    cross_dispatch: Vec<CrossDispatchWire>,
    #[serde(default, rename = "subscribeRequests")]
    subscribe_requests: Vec<SubscribeWire>,
    /// Absent = none.
    #[serde(default, rename = "httpRequests")]
    http_requests: Vec<HttpRequestWire>,
}

/// A `hypen:http/deferred.send(req, then, tag)` call the reducer made, as
/// captured by the JS shim host:
/// `{ request: { method, url, headers?, body?, timeoutMs? }, then, tag? }` —
/// `headers` an array of `[name, value]` pairs, `body` a `Uint8Array` (or
/// `null`/absent for none).
#[derive(Deserialize)]
struct HttpRequestWire {
    request: HttpRequestFieldsWire,
    then: String,
    #[serde(default)]
    tag: Option<String>,
}

#[derive(Deserialize)]
struct HttpRequestFieldsWire {
    method: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    body: Option<Vec<u8>>,
    #[serde(default, rename = "timeoutMs")]
    timeout_ms: Option<u32>,
}

#[derive(Deserialize)]
struct ActionWireOwned {
    name: String,
    #[serde(default)]
    payload: Vec<u8>,
}

#[derive(Deserialize)]
struct CrossDispatchWire {
    module: String,
    action: ActionWireOwned,
}

/// A `hypen:engine/state.subscribe(module, path, on-change)` call the reducer
/// made during its dispatch, as captured by the JS shim host. The subscriber
/// is implicit (the module we just ran); the engine tags it when folding.
#[derive(Deserialize)]
struct SubscribeWire {
    module: String,
    #[serde(default)]
    path: String,
    #[serde(rename = "onChange")]
    on_change: String,
}

/// Effects on the wire match the WIT shape: `{tag: "log"|"navigate"|"delay", ...}`.
#[derive(Deserialize)]
#[serde(tag = "tag", rename_all = "lowercase")]
enum EffectWire {
    Log { level: String, message: String },
    Navigate { path: String },
    Delay { ms: u32, then: String },
}

fn level_from_str(s: &str) -> LogLevel {
    match s {
        "trace" => LogLevel::Trace,
        "debug" => LogLevel::Debug,
        "info" => LogLevel::Info,
        "warn" => LogLevel::Warn,
        "error" => LogLevel::Error,
        _ => LogLevel::Info,
    }
}

/// What wasm-bindgen throws at JS code that calls a method of an exported
/// object while another call on that object is still running.
const REENTRANCY_MARKER: &str = "recursive use of an object detected";

/// A readable message for a value JS threw.
///
/// Order: string -> Error.message -> Error.toString() -> JSON.stringify
/// -> debug-display. Real JS errors fall out as readable messages instead
/// of `{}` (which is what JSON.stringify gives for plain Error objects).
///
/// The engine calls into JS (the module host, action handlers, the effect
/// handler, the render callback) while it is mutably borrowed, so JS code that
/// calls back into the engine from inside one of those callbacks is refused by
/// wasm-bindgen with a message that says nothing about engines. When that
/// refusal is what was thrown, say what happened and what to do.
pub(crate) fn describe_js_error(e: &JsValue) -> String {
    let message = raw_js_error_message(e);
    if message.contains(REENTRANCY_MARKER) {
        return format!(
            "the engine was called re-entrantly from a callback it was running (module \
             host, action handler, effect handler or render callback); defer the call \
             until the engine call in progress returns, e.g. with queueMicrotask \
             (wasm-bindgen: {message})"
        );
    }
    message
}

fn raw_js_error_message(e: &JsValue) -> String {
    if let Some(s) = e.as_string() {
        return s;
    }
    if let Ok(msg) = js_sys::Reflect::get(e, &JsValue::from_str("message")) {
        if let Some(s) = msg.as_string() {
            if !s.is_empty() {
                return s;
            }
        }
    }
    if let Ok(to_string) = js_sys::Reflect::get(e, &JsValue::from_str("toString")) {
        if let Ok(func) = to_string.dyn_into::<js_sys::Function>() {
            if let Ok(val) = func.call0(e) {
                if let Some(s) = val.as_string() {
                    return s;
                }
            }
        }
    }
    if let Ok(json) = js_sys::JSON::stringify(e) {
        if let Some(s) = json.as_string() {
            return s;
        }
    }
    format!("{:?}", e)
}

fn js_err(e: JsValue) -> HostError {
    HostError::Runtime(describe_js_error(&e))
}

fn to_js<T: Serialize>(v: &T) -> Result<JsValue, HostError> {
    serde_wasm_bindgen::to_value(v).map_err(|e| HostError::Codec(e.to_string()))
}

fn id_to_f64(id: ModuleInstanceId) -> f64 {
    id.0 as f64
}

/// The instance id a JS host issued. Ids cross the boundary as numbers, so
/// only a non-negative integer JS can represent exactly is one.
fn id_from_f64(v: f64) -> Result<ModuleInstanceId, HostError> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if v.is_finite() && v >= 0.0 && v.fract() == 0.0 && v <= MAX_SAFE_INTEGER {
        Ok(ModuleInstanceId(v as u64))
    } else {
        Err(HostError::Runtime(format!(
            "the JS module host's instantiate() returned {v}, not an instance id (a \
             non-negative integer)"
        )))
    }
}

fn decode_output(raw: JsValue) -> Result<ReducerOutput, HostError> {
    let wire: ReducerOutputWire =
        serde_wasm_bindgen::from_value(raw).map_err(|e| HostError::Codec(e.to_string()))?;
    Ok(ReducerOutput {
        state: wire.state,
        effects: wire
            .effects
            .into_iter()
            .map(|e| match e {
                EffectWire::Log { level, message } => Effect::Log {
                    level: level_from_str(&level),
                    message,
                },
                EffectWire::Navigate { path } => Effect::Navigate(path),
                EffectWire::Delay { ms, then } => Effect::Delay { ms, then },
            })
            .collect(),
        emit: wire
            .emit
            .into_iter()
            .map(|a| HostAction {
                name: a.name,
                payload: a.payload,
            })
            .collect(),
        cross_dispatch: wire
            .cross_dispatch
            .into_iter()
            .map(|c| {
                (
                    c.module,
                    HostAction {
                        name: c.action.name,
                        payload: c.action.payload,
                    },
                )
            })
            .collect(),
        subscribe_requests: wire
            .subscribe_requests
            .into_iter()
            .map(|s| SubscribeRequest {
                target: s.module,
                path: s.path,
                on_change: s.on_change,
            })
            .collect(),
        http_requests: wire
            .http_requests
            .into_iter()
            .map(|h| QueuedHttpRequest {
                request: HttpRequest {
                    method: h.request.method,
                    url: h.request.url,
                    headers: h.request.headers,
                    body: h.request.body,
                    timeout_ms: h.request.timeout_ms,
                },
                then: h.then,
                tag: h.tag,
            })
            .collect(),
    })
}

/// Browser-side `ModuleHost` that delegates to a JS shim.
///
/// `unsafe impl Send`: the `ModuleHost` trait requires `Send`, and `JsValue`
/// isn't normally `Send`. But wasm32 is single-threaded — there's nothing to
/// race with — so asserting `Send` on this target is sound. Same reasoning
/// as `wasm_bindgen::JsValue`'s own annotations.
pub struct BridgedHost {
    js: JsModuleHost,
}

unsafe impl Send for BridgedHost {}

impl BridgedHost {
    pub fn new(js: JsModuleHost) -> Self {
        Self { js }
    }
}

impl ModuleHost for BridgedHost {
    fn register(
        &mut self,
        name: &str,
        bytes: &[u8],
        manifest: ModuleManifest,
    ) -> Result<(), HostError> {
        let wire = ManifestWire {
            name: &manifest.name,
            version: &manifest.version,
            storage: manifest.storage.iter().copied().map(scope_str).collect(),
            reads: &manifest.reads,
            dispatches: &manifest.dispatches,
            http: manifest.grants_http(),
            http_hosts: manifest
                .http_hosts
                .iter()
                .map(ToString::to_string)
                .collect(),
        };
        let manifest_js = to_js(&wire)?;
        self.js
            .js_register(name, bytes, manifest_js)
            .map_err(js_err)
    }

    fn instantiate(&mut self, name: &str) -> Result<ModuleInstanceId, HostError> {
        let id = self.js.js_instantiate(name).map_err(js_err)?;
        id_from_f64(id)
    }

    fn destroy(&mut self, id: ModuleInstanceId) -> Result<(), HostError> {
        self.js.js_destroy(id_to_f64(id)).map_err(js_err)
    }

    fn init(&mut self, id: ModuleInstanceId, config: &[u8]) -> Result<Vec<u8>, HostError> {
        self.js
            .js_init(id_to_f64(id), config.to_vec())
            .map_err(js_err)
    }

    fn dispatch(
        &mut self,
        id: ModuleInstanceId,
        state: &[u8],
        action: HostAction,
        siblings: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        let action_js = to_js(&ActionWire {
            name: &action.name,
            payload: &action.payload,
        })?;
        let siblings_vec: Vec<SiblingWire<'_>> = siblings
            .iter()
            .map(|(m, s)| SiblingWire {
                module: m,
                state: s,
            })
            .collect();
        let siblings_js = to_js(&siblings_vec)?;
        let raw = self
            .js
            .js_dispatch(id_to_f64(id), state.to_vec(), action_js, siblings_js)
            .map_err(js_err)?;
        decode_output(raw)
    }

    fn on_activated(
        &mut self,
        id: ModuleInstanceId,
        state: &[u8],
        siblings: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        let siblings_vec: Vec<SiblingWire<'_>> = siblings
            .iter()
            .map(|(m, s)| SiblingWire {
                module: m,
                state: s,
            })
            .collect();
        let siblings_js = to_js(&siblings_vec)?;
        let raw = self
            .js
            .js_on_activated(id_to_f64(id), state.to_vec(), siblings_js)
            .map_err(js_err)?;
        decode_output(raw)
    }

    fn on_deactivated(
        &mut self,
        id: ModuleInstanceId,
        state: &[u8],
    ) -> Result<ReducerOutput, HostError> {
        let raw = self
            .js
            .js_on_deactivated(id_to_f64(id), state.to_vec())
            .map_err(js_err)?;
        decode_output(raw)
    }

    fn on_destroyed(&mut self, id: ModuleInstanceId, state: &[u8]) -> Result<(), HostError> {
        self.js
            .js_on_destroyed(id_to_f64(id), state.to_vec())
            .map_err(js_err)
    }

    fn actions(&mut self, id: ModuleInstanceId) -> Result<Vec<String>, HostError> {
        let raw = self.js.js_actions(id_to_f64(id)).map_err(js_err)?;
        serde_wasm_bindgen::from_value(raw).map_err(|e| HostError::Codec(e.to_string()))
    }
}
