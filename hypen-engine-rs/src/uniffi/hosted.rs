//! Hosted (WASM-component) modules on [`HypenEngine`] — builds with both
//! `uniffi` and `module-loader`.
//!
//! `HypenEngine` composes [`crate::hosted::HostedModules`] with its
//! `EngineCore` the way the native `Engine` and the JS `WasmEngine` do, so one
//! engine runs both kinds of module side by side:
//!
//! - **in-process modules** — Kotlin / Swift handlers. The engine never calls
//!   them: it queues their actions (`get_pending_actions`) and the SDK writes
//!   state back with `update_state*`;
//! - **hosted modules** — reducers inside the engine's own wasmtime host (a
//!   [`DualHost`], both ABIs), registered from component bytes with
//!   `register_hosted_module`.
//!
//! Routing, the cascade, the ACLs, subscriptions, deferred HTTP and the
//! failure report are the Rust subsystem's; this file adapts the binding to it
//! ([`Closures`], [`Outlet`], [`EffectOutbox`]) and marshals values and
//! errors.
//!
//! # What reaches the embedder, and how
//!
//! | what | how |
//! |---|---|
//! | patches of a hosted module's re-render | queued; [`take_module_patches`](HypenEngine::take_module_patches). `update_state*` append the ones their own call caused to what they return |
//! | an action for an in-process handler (a routed UI action, or a hosted module's cross-dispatch) | queued; `get_pending_actions`. A cross-dispatched one carries `sender` |
//! | `navigate` / `delay` / deferred-HTTP effects | the [`ModuleEffectHandler`] callback, after the engine lock is released |
//! | failures | `HypenError::Module` (see [`Fault`]) and [`last_module_cascade_report`](HypenEngine::last_module_cascade_report) |
//!
//! # Locking and re-entrancy
//!
//! The engine is one `Mutex`. **No foreign code ever runs while it is held**:
//! nothing in this binding calls out to Kotlin / Swift from inside an engine
//! operation. Actions and patches are queued and polled, as they always were;
//! effects are queued while the cascade runs and handed to the effect handler
//! only after the lock is released ([`EffectOutbox`]). So:
//!
//! - an effect handler may call the engine synchronously (dispatch, complete
//!   an HTTP request, read state, register a module); nothing deadlocks and
//!   nothing is refused;
//! - calls from several threads serialize on the lock; each is atomic;
//! - effects are delivered **one at a time, in the order the engine produced
//!   them**, by whichever thread is delivering: a call's effects may be
//!   handed over on another thread that was already delivering, and then
//!   possibly after that call has returned. Effects produced by a handler's
//!   own re-entrant call are delivered after the handler returns;
//! - a handler that fails (an exception, or `Err`) is logged; the effect is
//!   gone and the engine is unaffected.
//!
//! Because in-process handlers are queued rather than called, a hosted
//! module's cross-dispatch to an in-process scope is *accepted* by the
//! cascade — grant, depth, budget and payload are checked there and a refusal
//! is in the report — and *run* later, when the SDK polls. What the handler
//! then does (and whether it fails) is not part of that cascade; its state
//! writes notify hosted subscribers as host writes of their own.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use super::module_host::{denied_capabilities_json, parse_host_config};
use super::{lower_patches, Action, EngineState, HypenEngine, HypenError, Patch};
use crate::engine_core::EngineCore;
use crate::error::EngineError;
use crate::hosted::{
    wiring_error_code, ClosureActions, EngineCtx, HostWriteNotice, HostedModules,
    HttpCompletionError, HttpDelivery, LifecycleHook, ModuleGrants, PatchOutlet, ScopeName,
};
use crate::module_host::{
    DualHost, Effect, HostError, HttpEffect, HttpFailure, HttpFailureKind, HttpOutcome,
    HttpRequestId, HttpResponse, HttpUrl, InstanceStatus, ModuleInstanceId, ModuleManifest,
};
use crate::reconcile::Patch as InternalPatch;

// ── the FFI types ───────────────────────────────────────────────────────────

/// A hosted module as the engine has it wired.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct HostedModule {
    /// The scope it is wired under (lowercase).
    pub scope: String,
    /// The name its component is registered under in the module host.
    pub component: String,
    /// The host's id of the live instance.
    pub instance_id: u64,
    /// The actions it lists by name (never `"*"`).
    pub actions: Vec<String>,
    /// Whether it also accepts any other application action.
    pub wildcard: bool,
}

/// Whether a hosted module's instance can still be called — answered from
/// the module host's bookkeeping, without running module code.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum HostedModuleStatus {
    Live,
    /// A trap or a deadline overrun killed the instance; `reason` names the
    /// module, the export and the cause. Every call on it fails until the
    /// scope is reloaded (`reload_hosted_module`) or destroyed.
    Dead {
        reason: Option<String>,
    },
    /// The host has no such instance any more.
    Gone,
    /// The host cannot tell (no module host installed).
    Unknown,
}

/// One HTTP header.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ModuleHttpHeader {
    pub name: String,
    pub value: String,
}

/// A deferred HTTP request (`hypen:http/deferred`) the engine admitted and
/// the embedder now performs.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ModuleHttpRequest {
    /// Pass to `complete_http_request` (exactly once) and
    /// `http_redirect_allowed`.
    pub id: u64,
    pub method: String,
    pub url: String,
    pub headers: Vec<ModuleHttpHeader>,
    pub body: Option<Vec<u8>>,
    /// The effective time budget (defaulted and clamped).
    pub timeout_ms: u32,
    /// The action the completion is dispatched as (informational).
    pub then: String,
    pub tag: Option<String>,
    /// The module's `httpHosts` allowlist; `None` = any host. Do not follow
    /// a redirect to a host outside it: ask `http_redirect_allowed` per hop.
    pub allowed_hosts: Option<Vec<String>>,
}

/// An effect a hosted reducer returned that only the embedder can perform.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum ModuleEffect {
    /// Navigate the app's router to `path`.
    Navigate { path: String },
    /// After `ms` milliseconds, `dispatch_module_action(scope, then, null)`.
    Delay { ms: u32, then: String },
    /// Perform the request, then `complete_http_request(request.id, result)`.
    Http { request: ModuleHttpRequest },
}

/// Why a deferred HTTP request produced no response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum ModuleHttpFailureKind {
    Network,
    Timeout,
    /// Refused by policy (a redirect outside the allowlist, …).
    Denied,
    TooLarge,
    InvalidResponse,
}

/// How a deferred HTTP request ended.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum ModuleHttpResult {
    /// A response was read — whatever its status (a 404 is a response).
    Response {
        status: u16,
        headers: Vec<ModuleHttpHeader>,
        body: Vec<u8>,
    },
    Failure {
        kind: ModuleHttpFailureKind,
        message: String,
    },
}

/// The embedder's handler for [`ModuleEffect`]s, implemented in Kotlin /
/// Swift (`set_module_effect_handler`).
///
/// Called with the scope of the module that produced the effect, **outside
/// the engine lock**: the handler may call the engine. Calls are serialized
/// and in engine order, on whichever thread is delivering (see the module
/// docs). An `Err` (or a foreign exception) is logged and otherwise ignored.
#[uniffi::export(with_foreign)]
pub trait ModuleEffectHandler: Send + Sync {
    fn on_effect(&self, scope: String, effect: ModuleEffect) -> Result<(), HypenError>;
}

/// A foreign exception that is not a `HypenError` (a Kotlin
/// `RuntimeException`, a Swift error of another type) thrown by a callback.
impl From<uniffi::UnexpectedUniFFICallbackError> for HypenError {
    fn from(error: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Fault::new("callbackFailed", error.reason).into()
    }
}

/// The optional features of the hosted-module surface this engine build has:
///
/// - `"resume-state"`: `register_hosted_module` takes the state of a module
///   being resumed (no `init`) — as in the JS engine's `hostedFeatures()`;
/// - `"component-bytes"`: the engine owns its module host; modules are
///   registered from component bytes;
/// - `"instance-status"`: `hosted_module_status` / `denied_capabilities`;
/// - `"effect-callback"`: effects are delivered to a `ModuleEffectHandler`
///   outside the engine lock.
///
/// The function exists only in builds with the module loader.
#[uniffi::export]
pub fn hosted_features() -> Vec<String> {
    HOSTED_FEATURES.iter().map(ToString::to_string).collect()
}

const HOSTED_FEATURES: [&str; 4] = [
    "resume-state",
    "component-bytes",
    "instance-status",
    "effect-callback",
];

// ── errors ──────────────────────────────────────────────────────────────────

/// A hosted-module failure, on its way to `HypenError::Module`.
///
/// | `code` | meaning | extra fields |
/// |---|---|---|
/// | `invalidArgument` | an argument has the wrong shape (host config, manifest, payload, component name) | |
/// | `invalidName` | the scope or an action name cannot be wired | `scope` |
/// | `noModuleHost` | no module host yet (`enable_module_host`) | |
/// | `modulesRegistered` | the host cannot be replaced while hosted modules are wired | |
/// | `alreadyRegistered` | the scope already hosts a module | `scope` |
/// | `scopeInUse` | the scope is an in-process module's | `scope` |
/// | `unknownModule` | no hosted module under the scope | `scope` |
/// | `unknownComponent` | no component registered under that name, and no bytes given | `scope` |
/// | `actionNotAccepted` | the hosted module does not accept that action | `scope` |
/// | `hostError` | the module host failed outside a cascade (the message carries the host's own error; `hosted_module_status` / `denied_capabilities` have the data) | `scope`, `stage` |
/// | `invalidState` | `init` returned, or a resume was given, something that is not a JSON object | `scope`, `stage` |
/// | `moduleCallFailed` | the root call of a cascade failed; nothing was applied | `scope`, `report_json` |
/// | `cascadeIncomplete` | the root ran, some follow-ups failed; applied state stands | `scope`, `report_json` |
/// | `unknownHttpRequest` | `complete_http_request` with an id that is not in flight | |
/// | `callbackFailed` | a foreign callback threw something that is not a `HypenError` (only ever seen in logs) | |
/// | `enginePoisoned` | an earlier engine call panicked; the engine is unusable | |
/// | `moduleError` | anything else the engine refused | `scope` |
///
/// The codes shared with the JS engine's `HypenModuleError` mean the same.
struct Fault {
    code: &'static str,
    message: String,
    scope: Option<String>,
    stage: Option<&'static str>,
    report: Option<serde_json::Value>,
}

impl Fault {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            scope: None,
            stage: None,
            report: None,
        }
    }

    fn scope(mut self, scope: &str) -> Self {
        self.scope = Some(scope.to_string());
        self
    }

    fn stage(mut self, stage: &'static str) -> Self {
        self.stage = Some(stage);
        self
    }

    /// A module-host call that failed outside a cascade.
    fn host(scope: &str, stage: &'static str, error: &HostError) -> Self {
        Self::new(
            "hostError",
            format!("[{scope}] the module host failed at '{stage}': {error}"),
        )
        .scope(scope)
        .stage(stage)
    }

    fn invalid(what: &str, why: impl std::fmt::Display) -> Self {
        Self::new("invalidArgument", format!("{what}: {why}"))
    }

    fn no_host() -> Self {
        Self::new(
            "noModuleHost",
            "no module host: call enable_module_host first",
        )
    }

    fn unknown_module(scope: &str) -> Self {
        Self::new(
            "unknownModule",
            format!("no hosted module under scope '{scope}'"),
        )
        .scope(scope)
    }
}

impl From<Fault> for HypenError {
    fn from(fault: Fault) -> Self {
        HypenError::Module {
            code: fault.code.to_string(),
            detail: fault.message,
            scope: fault.scope,
            stage: fault.stage.map(str::to_string),
            report_json: fault.report.map(|report| report.to_string()),
        }
    }
}

fn poisoned<T>(_: PoisonError<T>) -> HypenError {
    Fault::new(
        "enginePoisoned",
        "an earlier engine call panicked; this engine can no longer be used",
    )
    .into()
}

// ── argument marshalling ────────────────────────────────────────────────────

/// A manifest (`{ name?, version?, storage?, reads?, dispatches?, http?,
/// httpHosts?, aliases? }`); `None` or blank is the deny-everything default.
fn manifest_arg(manifest_json: Option<&str>) -> Result<Option<ModuleManifest>, Fault> {
    let Some(text) = manifest_json.filter(|text| !text.trim().is_empty()) else {
        return Ok(None);
    };
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| Fault::invalid("manifest", e))?;
    if !value.is_object() {
        return Err(Fault::invalid("manifest", "expected a JSON object"));
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|e| Fault::invalid("manifest", e))
}

/// A JSON payload; `None` or blank is `null`.
fn payload_arg(payload_json: Option<&str>) -> Result<serde_json::Value, Fault> {
    match payload_json.filter(|text| !text.trim().is_empty()) {
        None => Ok(serde_json::Value::Null),
        Some(text) => serde_json::from_str(text).map_err(|e| Fault::invalid("payload", e)),
    }
}

/// The state of a module being resumed: `None` is a new module (run `init`),
/// a JSON object is the state to seed, anything else is refused — before the
/// host is asked for an instance, so a refusal leaves nothing behind.
fn resume_state_arg(
    scope: &str,
    state_json: Option<&str>,
) -> Result<Option<serde_json::Value>, Fault> {
    let Some(text) = state_json else {
        return Ok(None);
    };
    let refuse = |why: String| {
        Fault::new(
            "invalidState",
            format!("[{scope}] the state to resume the module with {why}"),
        )
        .scope(scope)
        .stage("resume")
    };
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| refuse(format!("is not JSON ({e})")))?;
    if !value.is_object() {
        return Err(refuse("must be a JSON object".into()));
    }
    Ok(Some(value))
}

fn module_effect(effect: &Effect) -> Option<ModuleEffect> {
    match effect {
        Effect::Navigate(path) => Some(ModuleEffect::Navigate { path: path.clone() }),
        Effect::Delay { ms, then } => Some(ModuleEffect::Delay {
            ms: *ms,
            then: then.clone(),
        }),
        Effect::Http(http) => Some(ModuleEffect::Http {
            request: http_request(http),
        }),
        // Handled engine-side; never forwarded.
        Effect::Log { .. } => None,
    }
}

fn http_request(http: &HttpEffect) -> ModuleHttpRequest {
    ModuleHttpRequest {
        id: http.id.0,
        method: http.request.method.clone(),
        url: http.request.url.clone(),
        headers: http
            .request
            .headers
            .iter()
            .map(|(name, value)| ModuleHttpHeader {
                name: name.clone(),
                value: value.clone(),
            })
            .collect(),
        body: http.request.body.clone(),
        timeout_ms: http.request.effective_timeout_ms(),
        then: http.then.clone(),
        tag: http.tag.clone(),
        allowed_hosts: http
            .grant
            .patterns()
            .map(|patterns| patterns.iter().map(ToString::to_string).collect()),
    }
}

fn http_outcome(result: ModuleHttpResult) -> HttpOutcome {
    match result {
        ModuleHttpResult::Response {
            status,
            headers,
            body,
        } => HttpOutcome::Response(HttpResponse {
            status,
            headers: headers
                .into_iter()
                .map(|header| (header.name, header.value))
                .collect(),
            body,
        }),
        ModuleHttpResult::Failure { kind, message } => {
            let kind = match kind {
                ModuleHttpFailureKind::Network => HttpFailureKind::Network,
                ModuleHttpFailureKind::Timeout => HttpFailureKind::Timeout,
                ModuleHttpFailureKind::Denied => HttpFailureKind::Denied,
                ModuleHttpFailureKind::TooLarge => HttpFailureKind::TooLarge,
                ModuleHttpFailureKind::InvalidResponse => HttpFailureKind::InvalidResponse,
            };
            HttpOutcome::Failure(HttpFailure::new(kind, message))
        }
    }
}

// ── effects on their way out ────────────────────────────────────────────────

#[derive(Default)]
struct Outbox {
    handler: Option<Arc<dyn ModuleEffectHandler>>,
    queue: VecDeque<(String, ModuleEffect)>,
    /// A thread is delivering. Only that thread calls the handler; everyone
    /// else just queues.
    delivering: bool,
}

/// The effects hosted modules produced, between the cascade that produced
/// them (which runs under the engine lock and only queues) and the embedder's
/// handler (which runs with no engine lock held).
///
/// Lock order: the engine lock, then this one — and this one is never held
/// across a call to the handler or into the engine.
#[derive(Clone, Default)]
pub(super) struct EffectOutbox(Arc<Mutex<Outbox>>);

impl EffectOutbox {
    /// The queue is plain data: a panic elsewhere cannot leave it half
    /// written, so a poisoned lock is simply taken.
    fn lock(&self) -> MutexGuard<'_, Outbox> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, scope: &str, effect: &Effect) {
        if let Some(effect) = module_effect(effect) {
            self.lock().queue.push_back((scope.to_string(), effect));
        }
    }
}

/// Clears `delivering` if delivery unwinds. (A normal end clears it under the
/// same lock that saw the queue empty, and forgets this guard.)
struct Delivering<'a>(&'a EffectOutbox);

impl Drop for Delivering<'_> {
    fn drop(&mut self) {
        self.0.lock().delivering = false;
    }
}

// ── the binding as the subsystem's collaborators ────────────────────────────

/// What the binding remembers about a hosted scope besides what the
/// subsystem holds.
struct HostedRecord {
    /// The name the component is registered under in the module host.
    component: String,
}

/// Everything `HypenEngine` holds for hosted modules.
pub(super) struct HostedState {
    modules: HostedModules,
    records: HashMap<String, HostedRecord>,
    /// The manifest each component name is registered with in the module
    /// host (its grants are the scope's grants in the engine).
    components: HashMap<String, ModuleManifest>,
    /// The names the SDK registered handlers under (`register_action`).
    /// `EngineCore::registered_actions` cannot serve: it also lists the
    /// scoped names of hosted modules.
    handler_names: HashSet<String>,
    /// Patches of hosted re-renders nobody has taken yet.
    patches: Vec<Patch>,
}

impl HostedState {
    pub(super) fn new() -> Self {
        Self {
            modules: HostedModules::new(),
            records: HashMap::new(),
            components: HashMap::new(),
            handler_names: HashSet::new(),
            patches: Vec::new(),
        }
    }

    /// Whether no hosted module is wired — the fast-path check of every
    /// hooked method.
    pub(super) fn is_empty(&self) -> bool {
        self.modules.is_empty()
    }

    pub(super) fn is_hosted(&self, scope: &str) -> bool {
        self.modules.instance_id(scope).is_some()
    }

    pub(super) fn note_handler(&mut self, name: &str) {
        self.handler_names.insert(name.to_string());
    }

    pub(super) fn forget_handlers(&mut self, names: &[String]) {
        for name in names {
            self.handler_names.remove(name);
        }
    }

    /// See [`HostedModules::host_write_notice`].
    pub(super) fn host_write_notice(
        &self,
        core: &EngineCore,
        scope: Option<&str>,
        collect: impl FnOnce(&serde_json::Value, &mut Vec<String>),
    ) -> Option<HostWriteNotice> {
        self.modules.host_write_notice(core, scope, collect)
    }

    fn describe(&self) -> Vec<HostedModule> {
        self.modules
            .describe()
            .into_iter()
            .filter_map(|info| {
                let id = self.modules.instance_id(&info.scope)?;
                let component = self
                    .records
                    .get(&info.scope)
                    .map_or_else(|| info.scope.clone(), |record| record.component.clone());
                Some(HostedModule {
                    scope: info.scope,
                    component,
                    instance_id: id.0,
                    actions: info.actions,
                    wildcard: info.wildcard,
                })
            })
            .collect()
    }
}

/// The SDK's in-process handlers as the hosted subsystem sees them. They
/// live in Kotlin / Swift and are never called from here: an action for one
/// is put on the polling queue.
struct Closures<'a> {
    handlers: &'a HashSet<String>,
    pending: RefCell<&'a mut Vec<Action>>,
    /// The action was resolved by the external surface, which queues what it
    /// resolved whether or not a handler name was registered for it.
    external: bool,
}

impl ClosureActions for Closures<'_> {
    fn has_handler(&self, name: &str) -> bool {
        self.handlers.contains(name)
    }

    fn dispatch_ui(
        &self,
        core: &EngineCore,
        action: crate::dispatch::Action,
    ) -> Result<(), EngineError> {
        // Exactly what the binding does without hosted modules.
        if self.external || core.registered_actions.contains(&action.name) {
            self.pending.borrow_mut().push(Action::queued(action));
        }
        Ok(())
    }

    /// A hosted module's cross-dispatch to an in-process handler: queued,
    /// with the sending scope. It cannot fail here — the handler runs when
    /// the SDK polls.
    fn deliver(&self, action: &crate::dispatch::Action) -> Result<(), String> {
        self.pending.borrow_mut().push(Action {
            name: action.name.clone(),
            payload_json: action.payload.as_ref().map(ToString::to_string),
            sender: action.sender.clone(),
        });
        Ok(())
    }
}

/// The arguments of `register_hosted_module` besides the scope.
struct Registration {
    component: Option<String>,
    component_bytes: Option<Vec<u8>>,
    manifest_json: Option<String>,
    config_json: Option<String>,
    actions: Option<Vec<String>>,
    state_json: Option<String>,
}

/// Where a hosted re-render goes: lowered like every batch of this binding,
/// onto the module-patch queue.
struct Outlet<'a> {
    expander: &'a mut crate::portable::TemplateExpander,
    queue: &'a mut Vec<Patch>,
}

impl PatchOutlet for Outlet<'_> {
    fn emit(&mut self, _core: &EngineCore, mut patches: Vec<InternalPatch>) {
        EngineCore::filter_spurious_removes(&mut patches);
        self.queue.extend(lower_patches(self.expander, patches));
    }
}

// ── engine internals (under the lock) ───────────────────────────────────────

impl EngineState {
    /// Run `f` with the hosted subsystem and the engine parts it works on.
    fn with_hosted<R>(
        &mut self,
        external: bool,
        f: impl FnOnce(&mut HostedModules, &mut EngineCtx<'_>) -> R,
    ) -> R {
        let closures = Closures {
            handlers: &self.hosted.handler_names,
            pending: RefCell::new(&mut self.pending_actions),
            external,
        };
        let mut outlet = Outlet {
            expander: &mut self.template_expander,
            queue: &mut self.hosted.patches,
        };
        let mut ctx = EngineCtx {
            core: &mut self.core,
            closures: &closures,
            patches: &mut outlet,
        };
        f(&mut self.hosted.modules, &mut ctx)
    }

    /// Run a call that may start a cascade and turn its failure into the
    /// error to return: with the cascade's report when one ran (under
    /// `scope`, or the scope the cascade's root ran in), else as `otherwise`
    /// classifies it.
    fn cascade_call(
        &mut self,
        scope: Option<&str>,
        external: bool,
        call: impl FnOnce(&mut HostedModules, &mut EngineCtx<'_>) -> Result<(), EngineError>,
        otherwise: impl FnOnce(EngineError) -> HypenError,
    ) -> Result<(), HypenError> {
        let before = self.hosted.modules.cascades_concluded();
        let Err(error) = self.with_hosted(external, call) else {
            return Ok(());
        };
        let Some((code, report)) = self.hosted.modules.cascade_failure_since(before) else {
            return Err(otherwise(error));
        };
        let mut fault =
            Fault::new(code, error.to_string()).scope(scope.unwrap_or(report.root().scope()));
        fault.report = Some(report.to_json());
        Err(fault.into())
    }

    /// `dispatch_action` once a hosted module is wired: route, then the
    /// owning hosted module or the polling queue. A routing refusal is the
    /// same `ActionError` as without hosted modules.
    pub(super) fn dispatch_ui_with_hosted(
        &mut self,
        action: crate::dispatch::Action,
    ) -> Result<(), HypenError> {
        self.cascade_call(
            None,
            false,
            |hosted, ctx| hosted.dispatch_ui_action(ctx, action),
            |error| HypenError::ActionError(error.to_string()),
        )
    }

    /// An action routing already resolved (`route_client_action`, the
    /// external surface): the owning hosted module, or the polling queue.
    pub(super) fn dispatch_routed_with_hosted(
        &mut self,
        action: crate::dispatch::Action,
        external: bool,
    ) -> Result<(), HypenError> {
        self.cascade_call(
            None,
            external,
            |hosted, ctx| hosted.dispatch_routed(ctx, action),
            |error| HypenError::ActionError(error.to_string()),
        )
    }

    /// Tell the hosted subscribers of an applied host write, and move the
    /// patches that caused onto `patches` (the write's own return value).
    pub(super) fn notify_host_write(&mut self, notice: HostWriteNotice, patches: &mut Vec<Patch>) {
        let mark = self.hosted.patches.len();
        self.with_hosted(false, |hosted, ctx| hosted.notify_host_write(ctx, notice));
        patches.extend(self.hosted.patches.drain(mark..));
    }

    /// Tear a hosted scope down completely: `on_destroyed`, everything the
    /// engine holds for it, then the host-side instance. `Ok(false)` when the
    /// scope hosts nothing. A failing hook is returned after the teardown.
    pub(super) fn destroy_hosted(&mut self, scope: &str) -> Result<bool, HypenError> {
        let Some(id) = self.hosted.modules.instance_id(scope) else {
            return Ok(false);
        };
        let scope = scope.to_lowercase();
        let hook = self.with_hosted(false, |hosted, ctx| hosted.destroy(ctx, &scope));
        self.hosted.records.remove(&scope);
        let released = match self.hosted.modules.host_mut() {
            Some(host) => host.destroy(id),
            None => Ok(()),
        };
        if let Err(error) = hook {
            return Err(Fault::new("hostError", error.to_string())
                .scope(&scope)
                .stage("onDestroyed")
                .into());
        }
        released.map_err(|error| Fault::host(&scope, "destroy", &error))?;
        Ok(true)
    }

    fn describe_one(&self, scope: &str) -> Result<HostedModule, Fault> {
        self.hosted
            .describe()
            .into_iter()
            .find(|module| module.scope == scope)
            .ok_or_else(|| Fault::unknown_module(scope))
    }

    /// Ask the module for its action list unless the caller forced one.
    fn hosted_actions(
        &mut self,
        scope: &str,
        id: ModuleInstanceId,
        forced: Option<Vec<String>>,
    ) -> Result<Vec<String>, Fault> {
        if let Some(actions) = forced {
            return Ok(actions);
        }
        let host = self.hosted.modules.host_mut().ok_or_else(Fault::no_host)?;
        host.actions(id)
            .map_err(|error| Fault::host(scope, "actions", &error))
    }

    /// Put a component into the module host under `component`, or check it
    /// is there already; either way, the manifest it is registered with.
    fn ensure_component(
        &mut self,
        scope: &str,
        component: &str,
        bytes: Option<&[u8]>,
        manifest: Option<ModuleManifest>,
    ) -> Result<ModuleManifest, Fault> {
        let Some(bytes) = bytes else {
            if manifest.is_some() {
                return Err(Fault::invalid(
                    "manifest",
                    "a manifest is registered together with the component's bytes; pass \
                     the bytes too, or register the component again",
                ));
            }
            return self
                .hosted
                .components
                .get(component)
                .cloned()
                .ok_or_else(|| {
                    Fault::new(
                        "unknownComponent",
                        format!(
                            "[{scope}] no component is registered under '{component}' and no \
                         component bytes were given"
                        ),
                    )
                    .scope(scope)
                });
        };
        let mut manifest = manifest.unwrap_or_default();
        if manifest.name.is_empty() {
            manifest.name = component.to_string();
        }
        let host = self.hosted.modules.host_mut().ok_or_else(Fault::no_host)?;
        host.register(component, bytes, manifest.clone())
            .map_err(|error| Fault::host(scope, "register", &error))?;
        self.hosted
            .components
            .insert(component.to_string(), manifest.clone());
        Ok(manifest)
    }

    fn register_hosted(
        &mut self,
        scope: &str,
        request: Registration,
    ) -> Result<HostedModule, Fault> {
        let Registration {
            component,
            component_bytes,
            manifest_json,
            config_json,
            actions,
            state_json,
        } = request;
        let scope_name = ScopeName::parse(scope)
            .map_err(|e| Fault::new("invalidName", e.to_string()).scope(scope))?;
        let scope = scope_name.as_str();
        if self.hosted.is_hosted(scope) {
            return Err(Fault::new(
                "alreadyRegistered",
                format!(
                    "[{scope}] a hosted module is already registered under this scope; \
                     destroy it first, or reload it"
                ),
            )
            .scope(scope));
        }
        // (A scope a rendered template merely mentions is a placeholder, not
        // a module.)
        if self.core.modules.contains_key(scope) && !self.core.placeholder_scopes.contains(scope) {
            return Err(Fault::new(
                "scopeInUse",
                format!("[{scope}] an in-process module is registered under this scope"),
            )
            .scope(scope));
        }
        if self.hosted.modules.host_mut().is_none() {
            return Err(Fault::no_host());
        }
        let component = component
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| scope.to_string());
        let manifest = manifest_arg(manifest_json.as_deref())?;
        let resumed = resume_state_arg(scope, state_json.as_deref())?;
        let config = config_json
            .filter(|config| !config.trim().is_empty())
            .map_or_else(|| b"{}".to_vec(), String::into_bytes);

        let manifest =
            self.ensure_component(scope, &component, component_bytes.as_deref(), manifest)?;
        let grants = ModuleGrants::from(&manifest);
        let host = self.hosted.modules.host_mut().ok_or_else(Fault::no_host)?;
        let id = host
            .instantiate(&component)
            .map_err(|error| Fault::host(scope, "instantiate", &error))?;

        // From here on a failure must not leak the instance.
        let wired = (|| {
            let state = match resumed {
                // A resumed module already has its state: `init` would
                // replace it (and redo whatever `init` does once).
                Some(state) => state,
                None => {
                    let host = self.hosted.modules.host_mut().ok_or_else(Fault::no_host)?;
                    let state = host
                        .init(id, &config)
                        .map_err(|error| Fault::host(scope, "init", &error))?;
                    serde_json::from_slice(&state).map_err(|e| {
                        Fault::new(
                            "invalidState",
                            format!(
                                "[{scope}] the module's init returned state that is not JSON: {e}"
                            ),
                        )
                        .scope(scope)
                        .stage("init")
                    })?
                }
            };
            let actions = self.hosted_actions(scope, id, actions)?;
            self.with_hosted(false, |hosted, ctx| {
                hosted.register(ctx, scope, id, actions, grants, state)
            })
            .map_err(|error| Fault::new(wiring_error_code(&error), error.to_string()).scope(scope))
        })();
        if let Err(fault) = wired {
            if let Some(host) = self.hosted.modules.host_mut() {
                let _ = host.destroy(id);
            }
            return Err(fault);
        }

        self.hosted
            .records
            .insert(scope.to_string(), HostedRecord { component });
        self.describe_one(scope)
    }

    fn reload_hosted(
        &mut self,
        scope: &str,
        component: Option<String>,
        component_bytes: Option<Vec<u8>>,
        manifest_json: Option<String>,
        actions: Option<Vec<String>>,
    ) -> Result<HostedModule, Fault> {
        let scope = scope.to_lowercase();
        let scope = scope.as_str();
        let (Some(old_id), Some(record)) = (
            self.hosted.modules.instance_id(scope),
            self.hosted.records.get(scope),
        ) else {
            return Err(Fault::unknown_module(scope));
        };
        let component = component
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| record.component.clone());
        let manifest = manifest_arg(manifest_json.as_deref())?;
        let manifest =
            self.ensure_component(scope, &component, component_bytes.as_deref(), manifest)?;
        let grants = ModuleGrants::from(&manifest);

        let host = self.hosted.modules.host_mut().ok_or_else(Fault::no_host)?;
        let new_id = host
            .instantiate(&component)
            .map_err(|error| Fault::host(scope, "instantiate", &error))?;

        let wired = (|| {
            let actions = self.hosted_actions(scope, new_id, actions)?;
            self.with_hosted(false, |hosted, ctx| {
                hosted.rewire(ctx, scope, new_id, actions, grants)
            })
            .map_err(|error| Fault::new(wiring_error_code(&error), error.to_string()).scope(scope))
        })();
        if let Err(fault) = wired {
            if let Some(host) = self.hosted.modules.host_mut() {
                let _ = host.destroy(new_id);
            }
            return Err(fault);
        }
        if old_id != new_id {
            if let Some(host) = self.hosted.modules.host_mut() {
                let _ = host.destroy(old_id);
            }
        }
        self.hosted
            .records
            .insert(scope.to_string(), HostedRecord { component });
        self.describe_one(scope)
    }

    fn run_hosted_lifecycle(
        &mut self,
        scope: &str,
        hook: LifecycleHook,
    ) -> Result<bool, HypenError> {
        let scope = scope.to_lowercase();
        if !self.hosted.is_hosted(&scope) {
            return Ok(false);
        }
        self.cascade_call(
            Some(&scope),
            false,
            |hosted, ctx| hosted.run_lifecycle(ctx, &scope, hook),
            |error| {
                Fault::new("moduleError", error.to_string())
                    .scope(&scope)
                    .into()
            },
        )?;
        Ok(true)
    }
}

// ── the FFI surface ─────────────────────────────────────────────────────────

impl HypenEngine {
    /// Run `f` under the engine lock, then — with the lock released — hand
    /// the effects it produced to the embedder.
    fn hosted_call<R>(
        &self,
        f: impl FnOnce(&mut EngineState) -> Result<R, HypenError>,
    ) -> Result<R, HypenError> {
        let result = {
            let mut state = self.state.lock().map_err(poisoned)?;
            f(&mut state)
        };
        self.deliver_module_effects();
        result
    }

    /// Hand queued effects to the embedder's handler, in order, one at a
    /// time, with no lock held during a call. If another thread (or an outer
    /// frame of this one — a handler that called the engine) is already
    /// delivering, it will deliver these too: return at once.
    pub(super) fn deliver_module_effects(&self) {
        {
            let mut outbox = self.effects.lock();
            if outbox.delivering || outbox.queue.is_empty() {
                return;
            }
            outbox.delivering = true;
        }
        let delivering = Delivering(&self.effects);
        loop {
            let (scope, effect, handler) = {
                let mut outbox = self.effects.lock();
                let Some((scope, effect)) = outbox.queue.pop_front() else {
                    // Checked and cleared under one lock, so an effect queued
                    // by another thread is either seen here or finds
                    // `delivering` false.
                    outbox.delivering = false;
                    std::mem::forget(delivering);
                    return;
                };
                (scope, effect, outbox.handler.clone())
            };
            let Some(handler) = handler else {
                // The handler was removed after the effect was queued. A
                // request already admitted must still end, or it would hold
                // its in-flight slot for good.
                if let ModuleEffect::Http { request } = effect {
                    let _ = self.complete_http_request(
                        request.id,
                        ModuleHttpResult::Failure {
                            kind: ModuleHttpFailureKind::Denied,
                            message: "no effect handler is installed".into(),
                        },
                    );
                }
                continue;
            };
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                handler.on_effect(scope.clone(), effect)
            }));
            let failure = match outcome {
                Ok(Ok(())) => continue,
                Ok(Err(error)) => error.to_string(),
                Err(_) => "the handler panicked".to_string(),
            };
            crate::logger::log(
                crate::logger::LogLevel::Warn,
                crate::logger::LogScope::Engine,
                &format!("[{scope}] the module effect handler failed: {failure}"),
            );
        }
    }
}

#[uniffi::export]
impl HypenEngine {
    /// Give the engine a module host, so it can run hosted (WASM-component)
    /// modules: a wasmtime host for both module ABIs, owned by the engine.
    ///
    /// `config_json` is the same JSON `HypenModuleHost.with_config` takes —
    /// `{"maxMemoryBytes"?, "maxCallMs"?, "maxStorageValueBytes"?,
    /// "maxStorageBytes"?, "interpreter"?, "dataDir"?, "cacheDir"?}`, all
    /// optional; blank = defaults (JIT, in-memory storage). `interpreter:
    /// true` runs modules on Pulley — required on iOS.
    ///
    /// Errors: `invalidArgument` (the config), `hostError` with stage
    /// `create`, and `modulesRegistered` when hosted modules are wired (their
    /// instances live in the current host).
    pub fn enable_module_host(&self, config_json: String) -> Result<(), HypenError> {
        let config = parse_host_config(&config_json)
            .map_err(|error| Fault::invalid("config", error.to_string()))?;
        self.hosted_call(|state| {
            if !state.hosted.is_empty() {
                return Err(Fault::new(
                    "modulesRegistered",
                    "the module host cannot be replaced while hosted modules are registered; \
                     destroy them first",
                )
                .into());
            }
            let host = DualHost::with_config(&config).map_err(|error| {
                Fault::new(
                    "hostError",
                    format!("the module host could not be created: {error}"),
                )
                .stage("create")
            })?;
            state.hosted.modules.set_host(Box::new(host));
            state.hosted.components.clear();
            Ok(())
        })
    }

    /// Whether the engine has a module host.
    pub fn has_module_host(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|mut state| state.hosted.modules.host_mut().is_some())
    }

    /// Put a component into the module host under `component` without
    /// instantiating it: compile it (once per distinct bytes — the host keys
    /// compiled code by content, so the same bytes under several names
    /// compile once), check it is a `hypen:module` component, and record its
    /// manifest. `register_hosted_module` / `reload_hosted_module` can then
    /// name it and pass no bytes — one component under several scopes.
    ///
    /// Scopes that share a component name share its manifest and its
    /// module-private `local` storage (which is partitioned by this name).
    /// Registering a name again replaces it for later instances; live ones
    /// keep the code and manifest they were created with.
    pub fn register_module_component(
        &self,
        component: String,
        component_bytes: Vec<u8>,
        manifest_json: Option<String>,
    ) -> Result<(), HypenError> {
        if component.is_empty() {
            return Err(Fault::invalid("component", "the name is empty").into());
        }
        let manifest = manifest_arg(manifest_json.as_deref())?;
        self.hosted_call(|state| {
            state
                .ensure_component(&component, &component, Some(&component_bytes), manifest)
                .map(|_| ())
                .map_err(|mut fault| {
                    // Not a scope: a component name.
                    fault.scope = None;
                    fault.into()
                })
        })
    }

    /// Instantiate a hosted module and wire it into the engine under `scope`.
    ///
    /// - `component`: the name the component is (or gets) registered under
    ///   in the module host. `None` = `scope`.
    /// - `component_bytes`: the WASM component. `None` = the component
    ///   already registered under that name (`register_module_component`, or
    ///   an earlier call with bytes); `unknownComponent` if there is none.
    /// - `manifest_json`: `{ name?, version?, storage?, reads?, dispatches?,
    ///   http?, httpHosts?, aliases? }`, deny-by-default; given together with
    ///   the bytes. `reads` / `dispatches` become the scope's grants,
    ///   enforced by the engine; they may name in-process modules.
    /// - `config_json`: the module's `init` config, passed as is. `None` =
    ///   `{}`.
    /// - `actions`: an action-list override; `None` = the module's own
    ///   `actions` export.
    /// - `state_json`: the state the module already has (a JSON object) — a
    ///   session being resumed. When given, `init` is **not** called and
    ///   `config_json` is unused; anything but a JSON object is refused with
    ///   `invalidState` (stage `resume`) before the host is asked for
    ///   anything.
    ///
    /// Runs `register` → `instantiate` → `init` (unless resuming) →
    /// `actions` in the host and seeds the scope's state. On any failure
    /// nothing stays wired and the instance is destroyed again.
    #[allow(clippy::too_many_arguments)]
    pub fn register_hosted_module(
        &self,
        scope: String,
        component: Option<String>,
        component_bytes: Option<Vec<u8>>,
        manifest_json: Option<String>,
        config_json: Option<String>,
        actions: Option<Vec<String>>,
        state_json: Option<String>,
    ) -> Result<HostedModule, HypenError> {
        self.hosted_call(|state| {
            let request = Registration {
                component,
                component_bytes,
                manifest_json,
                config_json,
                actions,
                state_json,
            };
            state.register_hosted(&scope, request).map_err(Into::into)
        })
    }

    /// Swap the instance behind a hosted scope for a fresh one, **keeping
    /// the scope's state**: hot reload (pass the new `component_bytes`), or
    /// recovery of a crashed instance (pass nothing). `init` does not run.
    /// The old instance's subscriptions are dropped; call
    /// `activate_hosted_module` so the new one can re-subscribe.
    ///
    /// `component`, the manifest and the action list default to what the
    /// scope has. On failure the old instance stays in charge.
    pub fn reload_hosted_module(
        &self,
        scope: String,
        component: Option<String>,
        component_bytes: Option<Vec<u8>>,
        manifest_json: Option<String>,
        actions: Option<Vec<String>>,
    ) -> Result<HostedModule, HypenError> {
        self.hosted_call(|state| {
            state
                .reload_hosted(&scope, component, component_bytes, manifest_json, actions)
                .map_err(Into::into)
        })
    }

    /// Run the hosted module's `on_activated` and fold its output like a
    /// dispatch (this is where a module subscribes to other scopes). `false`,
    /// doing nothing, when `scope` hosts no module.
    pub fn activate_hosted_module(&self, scope: String) -> Result<bool, HypenError> {
        self.hosted_call(|state| state.run_hosted_lifecycle(&scope, LifecycleHook::Activated))
    }

    /// Run the hosted module's `on_deactivated` and fold its output. `false`
    /// when `scope` hosts no module.
    pub fn deactivate_hosted_module(&self, scope: String) -> Result<bool, HypenError> {
        self.hosted_call(|state| state.run_hosted_lifecycle(&scope, LifecycleHook::Deactivated))
    }

    /// Tear a hosted module down: run `on_destroyed`, remove everything the
    /// engine holds for the scope, destroy the host-side instance. `false`
    /// when `scope` hosts no module.
    ///
    /// The teardown always completes; when the hook or the host's `destroy`
    /// failed (a crashed instance fails its hook), that is returned
    /// afterwards (`hostError`, stage `onDestroyed` / `destroy`).
    pub fn destroy_hosted_module(&self, scope: String) -> Result<bool, HypenError> {
        self.hosted_call(|state| state.destroy_hosted(&scope))
    }

    /// Dispatch `name` straight to the hosted module under `scope`.
    ///
    /// **Host-trusted**: it skips the renderer's ownership checks, so never
    /// feed it a scope or name taken from client input (that is
    /// `dispatch_client_action`). `payload_json` is any JSON; `None` = null.
    ///
    /// Errors `unknownModule` / `actionNotAccepted` before anything runs;
    /// `moduleCallFailed` when the module's own call failed (nothing
    /// applied); `cascadeIncomplete` when it ran and some follow-ups failed
    /// (applied state stands). The last two carry `report_json`.
    pub fn dispatch_module_action(
        &self,
        scope: String,
        name: String,
        payload_json: Option<String>,
    ) -> Result<(), HypenError> {
        let payload = payload_arg(payload_json.as_deref())?;
        let scope = scope.to_lowercase();
        self.hosted_call(|state| {
            if !state.hosted.is_hosted(&scope) {
                return Err(Fault::unknown_module(&scope).into());
            }
            state.cascade_call(
                Some(&scope),
                false,
                |hosted, ctx| hosted.dispatch_trusted(ctx, &scope, &name, payload),
                |error| {
                    let code = match error {
                        EngineError::ActionNotFound(_) => "actionNotAccepted",
                        _ => "moduleError",
                    };
                    Fault::new(code, error.to_string()).scope(&scope).into()
                },
            )
        })
    }

    /// Every hosted module, in registration order.
    pub fn hosted_modules(&self) -> Vec<HostedModule> {
        self.state
            .lock()
            .map(|state| state.hosted.describe())
            .unwrap_or_default()
    }

    /// Whether `scope` (any letter case) hosts a module.
    pub fn is_hosted_module(&self, scope: String) -> bool {
        self.state
            .lock()
            .is_ok_and(|state| state.hosted.is_hosted(&scope))
    }

    /// The whole current state of the module registered under `scope` (any
    /// letter case) — hosted or in-process — as JSON, or `None`.
    ///
    /// **Host-trusted**: unlike `get_state_at`, which serves an external
    /// caller only what the rendered templates declare, this returns
    /// everything the module holds. A hosted module's state lives only in
    /// the engine, so this is how server code reads (and saves) it.
    pub fn get_module_state(&self, scope: String) -> Option<String> {
        let state = self.state.lock().ok()?;
        let scope = scope.to_lowercase();
        if state.core.placeholder_scopes.contains(&scope) {
            return None;
        }
        state.core.get_module_state(&scope).map(ToString::to_string)
    }

    /// Whether the instance behind a hosted scope is still callable; `None`
    /// when `scope` hosts no module. After a failed dispatch
    /// (`moduleCallFailed`), `Dead` says the module crashed (a trap, a
    /// timeout) rather than returned an error — recover with
    /// `reload_hosted_module(scope)` (state kept) or destroy and register it
    /// again (fresh `init`).
    pub fn hosted_module_status(&self, scope: String) -> Option<HostedModuleStatus> {
        let mut state = self.state.lock().ok()?;
        let id = state.hosted.modules.instance_id(&scope)?;
        let Some(host) = state.hosted.modules.host_mut() else {
            return Some(HostedModuleStatus::Unknown);
        };
        Some(match host.instance_status(id) {
            InstanceStatus::Live => HostedModuleStatus::Live,
            InstanceStatus::Dead { reason } => HostedModuleStatus::Dead { reason },
            InstanceStatus::Gone => HostedModuleStatus::Gone,
            InstanceStatus::Unknown => HostedModuleStatus::Unknown,
        })
    }

    /// The capabilities the component registered under `component` imports
    /// but its manifest does not grant, as JSON: `[{"import":
    /// "hypen:storage/cloud@0.1.0", "grant": "storage", "scope": "cloud"},
    /// {"import": "wasi:http/types@0.2.6", "grant": "http"}]`. Non-empty
    /// exactly when instantiating it fails for missing grants (`hostError`,
    /// stage `instantiate`); `[]` otherwise.
    pub fn denied_capabilities(&self, component: String) -> String {
        let denied = self
            .state
            .lock()
            .ok()
            .and_then(|mut state| {
                let host = state.hosted.modules.host_mut()?;
                Some(host.denied_capabilities(&component))
            })
            .unwrap_or_default();
        denied_capabilities_json(&denied)
    }

    /// The structured failures of the most recent module cascade — a
    /// dispatch reaching a hosted module, a lifecycle call, an HTTP
    /// completion, or the subscriber notifications of an `update_state*` —
    /// as JSON (`CascadeReport::to_json`, the same object as the JS engine's
    /// `lastModuleCascadeReport()`), or `None` when it had none. The only
    /// place the failures of a state write's notifications surface.
    pub fn last_module_cascade_report(&self) -> Option<String> {
        let state = self.state.lock().ok()?;
        state
            .hosted
            .modules
            .last_report()
            .map(|report| report.to_json().to_string())
    }

    /// Take the patches hosted modules' re-renders produced since the last
    /// call (clears the queue). Call it after every engine call that can run
    /// a hosted module — `dispatch_action`, `dispatch_client_action`,
    /// `dispatch_external`, `dispatch_module_action`, the lifecycle calls,
    /// `complete_http_request` — **including when that call returned an
    /// error** (a `cascadeIncomplete` leaves applied state, and its patches,
    /// behind). `update_state*` already return the patches their own call
    /// caused. Apply batches in the order the engine calls were made.
    pub fn take_module_patches(&self) -> Vec<Patch> {
        self.state
            .lock()
            .map(|mut state| std::mem::take(&mut state.hosted.patches))
            .unwrap_or_default()
    }

    /// Install (or, with `None`, remove) the handler for the effects a
    /// hosted reducer returns that only the embedder can perform: navigate,
    /// delay (a timer, then `dispatch_module_action`) and deferred HTTP
    /// (perform it, then `complete_http_request`). `log` effects go to the
    /// engine's logger. Without a handler, navigate and delay effects are
    /// dropped (logged) and deferred HTTP requests are refused and completed
    /// to the module as `denied`.
    pub fn set_module_effect_handler(&self, handler: Option<Arc<dyn ModuleEffectHandler>>) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        let installed = handler.is_some();
        self.effects.lock().handler = handler;
        if installed {
            let outbox = self.effects.clone();
            state
                .hosted
                .modules
                .set_effect_handler(Box::new(move |scope, effect| outbox.push(scope, effect)));
        } else {
            state.hosted.modules.clear_effect_handler();
        }
    }

    /// Complete a deferred HTTP request: report how the request a
    /// `ModuleEffect::Http` asked for ended, and run the module's completion
    /// action with it. Call it exactly once per request, from any thread
    /// (also from inside the effect handler).
    ///
    /// `true` when the completion action ran, `false` when the module was
    /// destroyed or reloaded while the request was in flight (the result is
    /// dropped). Errors: `unknownHttpRequest`, and — when the completion
    /// action ran and failed — `moduleCallFailed` / `cascadeIncomplete`.
    pub fn complete_http_request(
        &self,
        id: u64,
        result: ModuleHttpResult,
    ) -> Result<bool, HypenError> {
        let id = HttpRequestId(id);
        let outcome = http_outcome(result);
        self.hosted_call(|state| {
            let mut delivery = None;
            let mut unknown = false;
            state.cascade_call(
                None,
                false,
                |hosted, ctx| match hosted.complete_http(ctx, id, outcome) {
                    Ok(delivered) => {
                        delivery = Some(delivered);
                        Ok(())
                    }
                    Err(HttpCompletionError::UnknownRequest(_)) => {
                        unknown = true;
                        Ok(())
                    }
                    Err(HttpCompletionError::Cascade(error)) => Err(error),
                },
                |error| Fault::new("moduleError", error.to_string()).into(),
            )?;
            if unknown {
                return Err(Fault::new(
                    "unknownHttpRequest",
                    HttpCompletionError::UnknownRequest(id).to_string(),
                )
                .into());
            }
            Ok(delivery == Some(HttpDelivery::Delivered))
        })
    }

    /// Whether the deferred HTTP request in flight under `id` may be sent on
    /// to `url` — the allowlist check to make before following a redirect.
    /// `false` for a URL the module may not request, one that is not a valid
    /// `http(s)` URL, or an id that is not in flight.
    pub fn http_redirect_allowed(&self, id: u64, url: String) -> bool {
        let Ok(url) = HttpUrl::parse(&url) else {
            return false;
        };
        self.state.lock().is_ok_and(|state| {
            matches!(
                state
                    .hosted
                    .modules
                    .http_redirect_check(HttpRequestId(id), &url),
                Some(Ok(()))
            )
        })
    }

    /// How many deferred HTTP requests one hosted module may have in flight.
    pub fn module_http_in_flight_limit(&self) -> u32 {
        self.state.lock().map_or(0, |state| {
            u32::try_from(state.hosted.modules.http_in_flight_limit()).unwrap_or(u32::MAX)
        })
    }

    /// Set the per-module in-flight cap for deferred HTTP (at least 1).
    pub fn set_module_http_in_flight_limit(&self, limit: u32) {
        if let Ok(mut state) = self.state.lock() {
            state
                .hosted
                .modules
                .set_http_in_flight_limit(limit as usize);
        }
    }

    /// The most reducer invocations (the root included) one dispatch,
    /// lifecycle call or state write may cause in hosted modules and
    /// cross-dispatches to in-process handlers.
    pub fn module_dispatch_budget(&self) -> u32 {
        self.state.lock().map_or(0, |state| {
            u32::try_from(state.hosted.modules.dispatch_budget()).unwrap_or(u32::MAX)
        })
    }

    /// Set the dispatch budget (at least 1).
    pub fn set_module_dispatch_budget(&self, budget: u32) {
        if let Ok(mut state) = self.state.lock() {
            state.hosted.modules.set_dispatch_budget(budget as usize);
        }
    }
}
