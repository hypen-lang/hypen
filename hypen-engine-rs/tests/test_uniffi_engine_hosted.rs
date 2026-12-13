//! Hosted (WASM-component) modules inside the UniFFI `HypenEngine` — the
//! exact API Kotlin and Swift call, driven natively with the committed
//! fixture components. The UniFFI counterpart of
//! `hypen-web/packages/module-host/tests/e2e-engine.test.ts`.
//!
//! Run with:
//! `cargo test --features "uniffi,module-loader" --test test_uniffi_engine_hosted`

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use hypen_engine::uniffi::{
    hosted_features, HostedModuleStatus, HypenEngine, HypenError, ModuleConfig, ModuleEffect,
    ModuleEffectHandler, ModuleHttpFailureKind, ModuleHttpHeader, ModuleHttpResult, Patch,
};
use serde_json::{json, Value};

const COUNTER: &[u8] = include_bytes!("fixtures/counter_module.wasm");
const ASYNC_COUNTER: &[u8] = include_bytes!("fixtures/async_counter_module.wasm");
const MIRROR: &[u8] = include_bytes!("fixtures/mirror_module.wasm");
const EFFECTS: &[u8] = include_bytes!("fixtures/effects_module.wasm");
const DEFERRED_HTTP: &[u8] = include_bytes!("fixtures/deferred_http_module.wasm");
const SEEDED: &[u8] = include_bytes!("fixtures/seeded_module.wasm");
const LIMITS: &[u8] = include_bytes!("fixtures/limits_module.wasm");
const COUNTER_UI: &str = include_str!("fixtures/counter_ui.hypen");

/// The counter imports `hypen:storage/cloud`.
const COUNTER_GRANTS: &str = r#"{"storage": ["cloud"]}"#;

// ── helpers ─────────────────────────────────────────────────────────────────

fn engine() -> Arc<HypenEngine> {
    engine_with("")
}

fn engine_with(host_config: &str) -> Arc<HypenEngine> {
    let engine = HypenEngine::new().unwrap();
    engine.register_default_primitives();
    engine.enable_module_host(host_config.into()).unwrap();
    engine
}

/// Register a hosted module from bytes, component name = scope.
fn host(engine: &HypenEngine, scope: &str, bytes: &[u8], manifest: &str) {
    engine
        .register_hosted_module(
            scope.into(),
            None,
            Some(bytes.to_vec()),
            Some(manifest.into()),
            None,
            None,
            None,
        )
        .unwrap_or_else(|e| panic!("register {scope}: {e}"));
}

fn state(engine: &HypenEngine, scope: &str) -> Value {
    let json = engine
        .get_module_state(scope.into())
        .unwrap_or_else(|| panic!("no state under '{scope}'"));
    serde_json::from_str(&json).unwrap()
}

fn act(engine: &HypenEngine, scope: &str, name: &str, payload: Value) -> Result<(), HypenError> {
    engine.dispatch_module_action(scope.into(), name.into(), Some(payload.to_string()))
}

/// The fields of a hosted-module failure.
struct Failure {
    code: String,
    detail: String,
    scope: Option<String>,
    stage: Option<String>,
    report: Option<Value>,
}

fn failure<T: std::fmt::Debug>(result: Result<T, HypenError>) -> Failure {
    match result {
        Err(HypenError::Module {
            code,
            detail,
            scope,
            stage,
            report_json,
        }) => Failure {
            code,
            detail,
            scope,
            stage,
            report: report_json.map(|json| serde_json::from_str(&json).unwrap()),
        },
        other => panic!("expected a module error, got {other:?}"),
    }
}

fn report(engine: &HypenEngine) -> Option<Value> {
    engine
        .last_module_cascade_report()
        .map(|json| serde_json::from_str(&json).unwrap())
}

/// Whether any patch of the batch carries `needle` in a prop or text.
fn mentions(patches: &[Patch], needle: &str) -> bool {
    patches.iter().any(|p| {
        [&p.props_json, &p.value_json, &p.text]
            .into_iter()
            .flatten()
            .any(|text| text.contains(needle))
    })
}

/// The wire id of the first created node of `element_type`.
fn created(patches: &[Patch], element_type: &str) -> String {
    patches
        .iter()
        .find(|p| {
            p.element_type
                .as_deref()
                .is_some_and(|t| t.eq_ignore_ascii_case(element_type))
        })
        .unwrap_or_else(|| panic!("no {element_type} in {patches:?}"))
        .id
        .clone()
}

fn in_process(engine: &HypenEngine, name: &str, actions: &[&str], initial: Value) {
    engine.register_module(ModuleConfig {
        name: name.into(),
        actions: actions.iter().map(ToString::to_string).collect(),
        state_keys: vec![],
        initial_state_json: initial.to_string(),
    });
    for action in actions {
        engine.register_action(format!("__hypen_scoped:{}:{action}", name.to_lowercase()));
    }
}

type Reaction = Box<dyn Fn(&str, &ModuleEffect) + Send + Sync>;

/// An effect handler that records what it is given and can run a closure
/// per effect (with the engine, to exercise re-entrancy).
#[derive(Default)]
struct Recorder {
    seen: Mutex<Vec<(String, ModuleEffect)>>,
    on_effect: Mutex<Option<Reaction>>,
    busy: AtomicBool,
    overlapped: AtomicBool,
}

impl Recorder {
    fn seen(&self) -> Vec<(String, ModuleEffect)> {
        self.seen.lock().unwrap().clone()
    }

    fn react(&self, f: impl Fn(&str, &ModuleEffect) + Send + Sync + 'static) {
        *self.on_effect.lock().unwrap() = Some(Box::new(f));
    }
}

impl ModuleEffectHandler for Recorder {
    fn on_effect(&self, scope: String, effect: ModuleEffect) -> Result<(), HypenError> {
        if self.busy.swap(true, Ordering::SeqCst) {
            self.overlapped.store(true, Ordering::SeqCst);
        }
        self.seen
            .lock()
            .unwrap()
            .push((scope.clone(), effect.clone()));
        if let Some(react) = self.on_effect.lock().unwrap().as_ref() {
            react(&scope, &effect);
        }
        self.busy.store(false, Ordering::SeqCst);
        Ok(())
    }
}

fn recorder(engine: &HypenEngine) -> Arc<Recorder> {
    let recorder = Arc::new(Recorder::default());
    engine.set_module_effect_handler(Some(recorder.clone()));
    recorder
}

// ── (a) render + client action ──────────────────────────────────────────────

/// Envelope → strict admission → hosted reducer → patches, through the entry
/// a Remote UI server feeds wire input to.
#[test]
fn a_hosted_module_renders_and_handles_a_client_action() {
    let engine = engine();
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);

    let patches = engine.render_source(COUNTER_UI.into()).unwrap();
    assert!(mentions(&patches, "Count: 0"), "{patches:?}");
    let button = created(&patches, "Button");

    let envelope = json!({ "node": button, "action": "increment", "payload": {} });
    engine
        .dispatch_client_action("__hypen_dispatch".into(), Some(envelope.to_string()))
        .unwrap();
    assert_eq!(state(&engine, "counter")["count"], 1);
    let patches = engine.take_module_patches();
    assert!(mentions(&patches, "Count: 1"), "{patches:?}");
    assert!(
        engine.take_module_patches().is_empty(),
        "the queue is drained"
    );
    assert!(
        engine.get_pending_actions().is_empty(),
        "a hosted action is not queued for the SDK"
    );

    // What a client may not send: a bare name, a pre-scoped name, an action
    // the node does not declare.
    for (name, payload) in [
        ("increment", None),
        ("__hypen_scoped:counter:increment", None),
        (
            "__hypen_dispatch",
            Some(json!({ "node": button, "action": "sync", "payload": {} }).to_string()),
        ),
    ] {
        let refused = engine.dispatch_client_action(name.into(), payload);
        assert!(
            matches!(refused, Err(HypenError::ActionError(_))),
            "{name}: {refused:?}"
        );
    }
    assert_eq!(state(&engine, "counter")["count"], 1, "nothing ran");

    // The same-trust-domain entry takes the envelope and the bare name.
    engine
        .dispatch_action("__hypen_dispatch".into(), Some(envelope.to_string()))
        .unwrap();
    engine.dispatch_action("increment".into(), None).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 3);
    assert!(mentions(&engine.take_module_patches(), "Count: 3"));
}

// ── (b) both kinds of module in one engine ──────────────────────────────────

#[test]
fn an_in_process_module_and_a_hosted_module_coexist() {
    let engine = engine();
    in_process(&engine, "App", &["save"], json!({ "title": "hello" }));
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);

    let _ = engine.render_source(COUNTER_UI.into()).unwrap();

    // The in-process action is queued for the SDK exactly as without hosted
    // modules; the hosted one runs.
    engine
        .dispatch_action("save".into(), Some("{\"x\":1}".into()))
        .unwrap();
    engine.dispatch_action("increment".into(), None).unwrap();
    let pending = engine.get_pending_actions();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert_eq!(pending[0].name, "__hypen_scoped:app:save");
    assert_eq!(pending[0].payload_json.as_deref(), Some("{\"x\":1}"));
    assert_eq!(pending[0].sender, None);
    assert_eq!(state(&engine, "counter")["count"], 1);

    // The SDK's handler writes state back; both states live in one engine.
    engine
        .update_state("app".into(), json!({ "title": "saved" }).to_string())
        .unwrap();
    assert_eq!(state(&engine, "app")["title"], "saved");
    assert_eq!(state(&engine, "APP")["title"], "saved", "any letter case");

    assert!(engine.is_hosted_module("Counter".into()));
    assert!(!engine.is_hosted_module("app".into()));
    let modules = engine.hosted_modules();
    assert_eq!(modules.len(), 1);
    assert_eq!(modules[0].scope, "counter");
    assert_eq!(modules[0].component, "counter");
    assert_eq!(modules[0].actions, ["increment", "sync"]);
    assert!(!modules[0].wildcard);

    // An external (agent) dispatch of a hosted action drives the module.
    let listed = engine.list_external_actions();
    assert!(listed.contains("increment"), "{listed}");
    engine.dispatch_external("increment".into(), None).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 2);
    assert!(engine.get_pending_actions().is_empty());

    // Unregistering a hosted scope is the full teardown.
    engine.unregister_module("counter".into());
    assert!(!engine.is_hosted_module("counter".into()));
    assert!(engine.get_module_state("counter".into()).is_none());
    assert!(engine.hosted_modules().is_empty());
}

/// Without a hosted module the dispatch entries behave exactly as before.
#[test]
fn without_hosted_modules_nothing_changes() {
    let plain = HypenEngine::new().unwrap();
    in_process(&plain, "App", &["save"], json!({}));
    plain.dispatch_action("save".into(), None).unwrap();
    assert_eq!(plain.get_pending_actions().len(), 1);
    assert!(plain.take_module_patches().is_empty());
    assert!(plain.last_module_cascade_report().is_none());
    assert!(!plain.has_module_host());
    assert!(plain.hosted_modules().is_empty());
    assert!(plain.hosted_module_status("app".into()).is_none());
    assert_eq!(plain.denied_capabilities("x".into()), "[]");

    let no_host = failure(plain.register_hosted_module(
        "counter".into(),
        None,
        Some(COUNTER.to_vec()),
        None,
        None,
        None,
        None,
    ));
    assert_eq!(no_host.code, "noModuleHost");
    assert_eq!(
        failure(plain.register_module_component("c".into(), COUNTER.to_vec(), None)).code,
        "noModuleHost"
    );
}

// ── (c)–(e) the cross-boundary directions ───────────────────────────────────

#[test]
fn a_hosted_module_reads_in_process_state_only_under_a_grant() {
    let engine = engine();
    in_process(&engine, "counter", &["increment"], json!({ "count": 41 }));

    host(&engine, "mirror", MIRROR, r#"{"reads": ["counter"]}"#);
    act(&engine, "mirror", "pull", json!({})).unwrap();
    assert_eq!(state(&engine, "mirror")["seen"], 41);

    // No grant: the read is refused, the reducer fails, nothing is applied.
    host(&engine, "blind", MIRROR, "{}");
    let denied = failure(act(&engine, "blind", "pull", json!({})));
    assert_eq!(denied.code, "moduleCallFailed");
    assert_eq!(denied.scope.as_deref(), Some("blind"));
    let report = denied.report.expect("the report rides the error");
    assert_eq!(report["rootFailed"], true);
    assert_eq!(report["failures"][0]["cause"]["code"], "host");
    assert_eq!(state(&engine, "blind")["seen"], 0);
}

#[test]
fn a_hosted_module_cross_dispatches_to_an_in_process_handler_under_a_grant() {
    let engine = engine();
    in_process(&engine, "counter", &["increment"], json!({ "count": 0 }));
    host(
        &engine,
        "mirror",
        MIRROR,
        r#"{"reads": ["counter"], "dispatches": ["counter"]}"#,
    );

    act(&engine, "mirror", "bump", json!({})).unwrap();
    // Accepted by the cascade, queued for the SDK with the sending scope.
    let pending = engine.get_pending_actions();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert_eq!(pending[0].name, "__hypen_scoped:counter:increment");
    assert_eq!(pending[0].payload_json.as_deref(), Some("{}"));
    assert_eq!(pending[0].sender.as_deref(), Some("mirror"));
    assert!(report(&engine).is_none());

    // No `dispatches` grant: refused where the module asks, so its reducer
    // fails and nothing is queued.
    host(&engine, "mute", MIRROR, r#"{"reads": ["counter"]}"#);
    assert_eq!(
        failure(act(&engine, "mute", "bump", json!({}))).code,
        "moduleCallFailed"
    );
    assert!(engine.get_pending_actions().is_empty());
}

/// A cross-dispatch the cascade cannot deliver is reported as data: the
/// root ran, the follow-up is in the report, and the report is the error's.
#[test]
fn a_refused_cross_dispatch_is_reported_as_data() {
    let engine = engine();
    // `counter` is an in-process module that registered no `increment`
    // handler: there is nothing to deliver to.
    in_process(&engine, "counter", &[], json!({ "count": 0 }));
    host(
        &engine,
        "mirror",
        MIRROR,
        r#"{"reads": ["counter"], "dispatches": ["counter"]}"#,
    );

    let refused = failure(act(&engine, "mirror", "bump", json!({})));
    assert_eq!(refused.code, "cascadeIncomplete");
    assert_eq!(refused.scope.as_deref(), Some("mirror"));
    let from_error = refused.report.expect("report");
    assert_eq!(Some(&from_error), report(&engine).as_ref());
    assert_eq!(
        from_error["root"],
        json!({ "kind": "dispatch", "scope": "mirror", "action": "bump" })
    );
    assert_eq!(from_error["rootFailed"], false);
    assert_eq!(from_error["failureCount"], 1);
    let entry = &from_error["failures"][0];
    assert_eq!(entry["scope"], "counter");
    assert_eq!(entry["action"], "increment");
    assert_eq!(entry["isRoot"], false);
    assert_eq!(
        entry["origin"],
        json!({ "kind": "crossDispatch", "from": "mirror" })
    );
    assert_eq!(entry["cause"]["code"], "notAccepted");
    assert!(engine.get_pending_actions().is_empty());

    // The next clean cascade clears the report.
    act(&engine, "mirror", "pull", json!({})).unwrap();
    assert!(report(&engine).is_none());

    // The trusted entry's own refusals.
    let ghost = failure(act(&engine, "ghost", "x", json!(null)));
    assert_eq!(
        (ghost.code.as_str(), ghost.scope.as_deref()),
        ("unknownModule", Some("ghost"))
    );
    assert_eq!(
        failure(act(&engine, "counter", "increment", json!(null))).code,
        "unknownModule",
        "an in-process scope hosts nothing"
    );
    assert_eq!(
        failure(act(&engine, "mirror", "nope", json!(null))).code,
        "actionNotAccepted"
    );
    assert_eq!(
        failure(engine.dispatch_module_action("mirror".into(), "pull".into(), Some("{".into())))
            .code,
        "invalidArgument"
    );
}

#[test]
fn a_hosted_subscription_fires_on_a_host_state_write() {
    let engine = engine();
    in_process(&engine, "counter", &[], json!({ "count": 0 }));
    host(&engine, "mirror", MIRROR, r#"{"reads": ["counter"]}"#);
    let _ = engine
        .render_source(r#"module mirror { Text("Seen: @{state.seen}") }"#.into())
        .unwrap();

    // `on_activated` subscribes to counter.count.
    assert!(engine.activate_hosted_module("mirror".into()).unwrap());

    let patches = engine
        .update_state("counter".into(), json!({ "count": 5 }).to_string())
        .unwrap();
    assert_eq!(state(&engine, "mirror")["seen"], 5);
    assert!(
        mentions(&patches, "Seen: 5"),
        "the write returns the patches its notifications caused: {patches:?}"
    );
    assert!(engine.take_module_patches().is_empty());

    let patches = engine
        .update_state_sparse(
            "counter".into(),
            json!(["count"]).to_string(),
            json!({ "count": 6 }).to_string(),
        )
        .unwrap();
    assert_eq!(state(&engine, "mirror")["seen"], 6);
    assert!(mentions(&patches, "Seen: 6"), "{patches:?}");

    // A write that changes nothing watched notifies nobody.
    engine
        .update_state("counter".into(), json!({ "other": 1 }).to_string())
        .unwrap();
    assert_eq!(state(&engine, "mirror")["seen"], 6);
}

#[test]
fn hosted_modules_reach_each_other() {
    let engine = engine();
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    host(
        &engine,
        "mirror",
        MIRROR,
        r#"{"reads": ["counter"], "dispatches": ["counter"]}"#,
    );
    engine.activate_hosted_module("mirror".into()).unwrap();

    // bump → counter.increment → mirror's subscription → pull.
    act(&engine, "mirror", "bump", json!({})).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 1);
    assert_eq!(state(&engine, "mirror")["seen"], 1);
    assert!(engine.get_pending_actions().is_empty());
}

// ── effects ─────────────────────────────────────────────────────────────────

#[test]
fn effects_reach_the_handler_which_may_call_the_engine() {
    let engine = engine();
    host(&engine, "fx", EFFECTS, "{}");

    // No handler: the effects are dropped, the dispatch succeeds.
    act(&engine, "fx", "go", json!({})).unwrap();

    let recorder = recorder(&engine);
    act(&engine, "fx", "go", json!({})).unwrap();
    assert_eq!(
        recorder.seen(),
        [(
            "fx".to_string(),
            ModuleEffect::Navigate {
                path: "/next".into()
            }
        )]
    );

    // Re-entrancy: the handler performs the delay at once, by calling the
    // engine from inside the callback. No deadlock, no refusal.
    let weak: Weak<HypenEngine> = Arc::downgrade(&engine);
    recorder.react(move |scope, effect| {
        if let ModuleEffect::Delay { then, .. } = effect {
            let engine = weak.upgrade().unwrap();
            engine
                .dispatch_module_action(scope.into(), then.clone(), None)
                .unwrap();
            // Reads work from inside the callback too.
            assert!(engine.get_module_state(scope.into()).is_some());
        }
    });
    act(&engine, "fx", "debounce", json!({})).unwrap();
    assert_eq!(state(&engine, "fx")["count"], 1);
    assert_eq!(
        recorder.seen()[1],
        (
            "fx".to_string(),
            ModuleEffect::Delay {
                ms: 120,
                then: "tick".into()
            }
        )
    );

    // Removed again: nothing more is delivered.
    engine.set_module_effect_handler(None);
    act(&engine, "fx", "go", json!({})).unwrap();
    assert_eq!(recorder.seen().len(), 2);

    assert_eq!(engine.module_dispatch_budget(), 1024);
    engine.set_module_dispatch_budget(0);
    assert_eq!(engine.module_dispatch_budget(), 1, "clamped");
}

/// Effects a handler's own re-entrant call produces are queued behind the
/// one being handled: delivered after the handler returns, never nested.
#[test]
fn effects_of_a_reentrant_call_are_delivered_after_the_handler_returns() {
    let engine = engine();
    host(&engine, "fx", EFFECTS, "{}");
    let recorder = recorder(&engine);
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let weak = Arc::downgrade(&engine);
    let sink = Arc::clone(&log);
    recorder.react(move |scope, effect| {
        let engine = weak.upgrade().unwrap();
        match effect {
            ModuleEffect::Delay { .. } => {
                sink.lock().unwrap().push("delay: enter".into());
                // Two more effects, produced inside this callback.
                act(&engine, scope, "go", json!({})).unwrap();
                act(&engine, scope, "go", json!({})).unwrap();
                sink.lock().unwrap().push("delay: exit".into());
            }
            ModuleEffect::Navigate { .. } => sink.lock().unwrap().push("navigate".into()),
            ModuleEffect::Http { .. } => unreachable!(),
        }
    });
    act(&engine, "fx", "debounce", json!({})).unwrap();
    assert_eq!(
        *log.lock().unwrap(),
        ["delay: enter", "delay: exit", "navigate", "navigate"]
    );
    assert!(!recorder.overlapped.load(Ordering::SeqCst));
}

/// An admitted HTTP request whose handler is gone by the time it would be
/// delivered is completed to the module as `denied`, so it cannot hold its
/// in-flight slot for good.
#[test]
fn an_http_effect_with_no_handler_left_is_completed_as_denied() {
    let engine = engine();
    host(&engine, "fx", EFFECTS, "{}");
    host(&engine, "net", DEFERRED_HTTP, r#"{"http": true}"#);
    let recorder = recorder(&engine);
    let weak = Arc::downgrade(&engine);
    recorder.react(move |_, effect| {
        if let ModuleEffect::Navigate { .. } = effect {
            let engine = weak.upgrade().unwrap();
            // Queue a request behind this effect, then remove the handler.
            act(
                &engine,
                "net",
                "get",
                json!({ "url": "https://api.example.com/x", "tag": "orphan" }),
            )
            .unwrap();
            engine.set_module_effect_handler(None);
        }
    });
    act(&engine, "fx", "go", json!({})).unwrap();

    assert_eq!(recorder.seen().len(), 1, "the request was never delivered");
    let net = state(&engine, "net");
    assert_eq!(net["completions"], 1, "{net}");
    assert_eq!(net["last"]["ok"], false);
    assert_eq!(net["last"]["error"], "denied");
    assert_eq!(net["last"]["tag"], "orphan");
}

/// A handler that fails — an error, or a panic (what an unexpected foreign
/// exception would be without UniFFI's mapping) — costs that effect only.
#[test]
fn a_failing_effect_handler_breaks_nothing() {
    struct Flaky {
        calls: AtomicUsize,
    }
    impl ModuleEffectHandler for Flaky {
        fn on_effect(&self, _scope: String, _effect: ModuleEffect) -> Result<(), HypenError> {
            match self.calls.fetch_add(1, Ordering::SeqCst) {
                0 => Err(HypenError::ActionError("thrown by the embedder".into())),
                1 => panic!("the embedder's handler panicked"),
                _ => Ok(()),
            }
        }
    }
    let engine = engine();
    host(&engine, "fx", EFFECTS, "{}");
    let flaky = Arc::new(Flaky {
        calls: AtomicUsize::new(0),
    });
    engine.set_module_effect_handler(Some(flaky.clone()));

    for _ in 0..3 {
        act(&engine, "fx", "go", json!({})).unwrap();
    }
    assert_eq!(flaky.calls.load(Ordering::SeqCst), 3, "delivery went on");
    act(&engine, "fx", "tick", json!({})).unwrap();
    assert_eq!(state(&engine, "fx")["count"], 1, "the engine is intact");
}

// ── deferred HTTP ───────────────────────────────────────────────────────────

#[test]
fn deferred_http_round_trips_through_complete_http_request() {
    let engine = engine();
    host(
        &engine,
        "net",
        DEFERRED_HTTP,
        r#"{"http": true, "httpHosts": ["api.example.com"]}"#,
    );

    // No effect handler: the request cannot be performed; the module is
    // told `denied` in the same cascade and the refusal is in the report.
    let refused = failure(act(
        &engine,
        "net",
        "get",
        json!({ "url": "https://api.example.com/a" }),
    ));
    assert_eq!(refused.code, "cascadeIncomplete");
    assert_eq!(
        refused.report.unwrap()["failures"][0]["cause"]["code"],
        "httpUnavailable"
    );
    assert_eq!(state(&engine, "net")["last"]["ok"], false);

    let recorder = recorder(&engine);
    act(
        &engine,
        "net",
        "get",
        json!({
            "url": "https://api.example.com/items",
            "method": "POST",
            "headers": { "x-a": "1" },
            "body": "hello",
            "tag": "t1",
        }),
    )
    .unwrap();
    let seen = recorder.seen();
    let (scope, ModuleEffect::Http { request }) = &seen[0] else {
        panic!("expected an http effect: {seen:?}");
    };
    assert_eq!(scope, "net");
    assert_eq!(request.method, "POST");
    assert_eq!(request.url, "https://api.example.com/items");
    assert!(request.headers.contains(&ModuleHttpHeader {
        name: "x-a".into(),
        value: "1".into()
    }));
    assert_eq!(request.body.as_deref(), Some(b"hello".as_slice()));
    assert_eq!(request.then, "fetched");
    assert_eq!(request.tag.as_deref(), Some("t1"));
    assert_eq!(
        request.allowed_hosts.as_deref(),
        Some(["api.example.com".to_string()].as_slice())
    );
    assert!(request.timeout_ms > 0);

    // The per-hop redirect check.
    assert!(engine.http_redirect_allowed(request.id, "https://api.example.com/moved".into()));
    assert!(!engine.http_redirect_allowed(request.id, "https://evil.example.net/".into()));
    assert!(!engine.http_redirect_allowed(request.id, "not a url".into()));
    assert!(!engine.http_redirect_allowed(request.id + 1000, "https://api.example.com/".into()));

    let completions = state(&engine, "net")["completions"].as_i64().unwrap_or(0);
    let delivered = engine
        .complete_http_request(
            request.id,
            ModuleHttpResult::Response {
                status: 201,
                headers: vec![ModuleHttpHeader {
                    name: "content-type".into(),
                    value: "text/plain".into(),
                }],
                body: b"created".to_vec(),
            },
        )
        .unwrap();
    assert!(delivered);
    let net = state(&engine, "net");
    assert_eq!(net["completions"], completions + 1);
    assert_eq!(net["last"]["ok"], true, "{net}");
    assert_eq!(net["last"]["status"], 201);
    assert_eq!(net["last"]["tag"], "t1");

    // Exactly once.
    let again = failure(engine.complete_http_request(
        request.id,
        ModuleHttpResult::Failure {
            kind: ModuleHttpFailureKind::Network,
            message: "late".into(),
        },
    ));
    assert_eq!(again.code, "unknownHttpRequest");

    // A failure outcome, completed from inside the effect handler.
    let weak = Arc::downgrade(&engine);
    recorder.react(move |_, effect| {
        if let ModuleEffect::Http { request } = effect {
            let delivered = weak
                .upgrade()
                .unwrap()
                .complete_http_request(
                    request.id,
                    ModuleHttpResult::Failure {
                        kind: ModuleHttpFailureKind::Timeout,
                        message: "too slow".into(),
                    },
                )
                .unwrap();
            assert!(delivered);
        }
    });
    act(
        &engine,
        "net",
        "get",
        json!({ "url": "https://api.example.com/slow" }),
    )
    .unwrap();
    let net = state(&engine, "net");
    assert_eq!(net["last"]["ok"], false, "{net}");
    assert_eq!(net["last"]["error"], "timeout");

    // A host outside the allowlist never reaches the handler.
    let before = recorder.seen().len();
    let _ = act(
        &engine,
        "net",
        "get",
        json!({ "url": "https://evil.example.net/" }),
    );
    assert_eq!(recorder.seen().len(), before);

    // A module destroyed while a request is in flight: the late completion
    // is dropped, not an error.
    recorder.react(|_, _| {});
    act(
        &engine,
        "net",
        "get",
        json!({ "url": "https://api.example.com/late" }),
    )
    .unwrap();
    let Some((_, ModuleEffect::Http { request })) = recorder.seen().pop() else {
        panic!("expected an http effect");
    };
    assert!(engine.destroy_hosted_module("net".into()).unwrap());
    let delivered = engine
        .complete_http_request(
            request.id,
            ModuleHttpResult::Response {
                status: 200,
                headers: vec![],
                body: vec![],
            },
        )
        .unwrap();
    assert!(!delivered);

    assert_eq!(engine.module_http_in_flight_limit(), 32);
    engine.set_module_http_in_flight_limit(0);
    assert_eq!(engine.module_http_in_flight_limit(), 1, "clamped");
}

// ── registration: resume, reload, lifecycle, bad paths ──────────────────────

#[test]
fn a_module_is_resumed_with_its_state_and_init_does_not_run() {
    let engine = engine();
    // `init` would seed 7 from the config; a resumed module keeps its state.
    let resumed = engine
        .register_hosted_module(
            "seeded".into(),
            None,
            Some(SEEDED.to_vec()),
            None,
            Some(r#"{"start": 7}"#.into()),
            None,
            Some(r#"{"count":40}"#.into()),
        )
        .unwrap();
    assert_eq!(resumed.scope, "seeded");
    assert_eq!(state(&engine, "seeded"), json!({ "count": 40 }));
    act(&engine, "seeded", "increment", json!({})).unwrap();
    assert_eq!(state(&engine, "seeded")["count"], 41);

    // A new module runs `init` with its config.
    engine
        .register_hosted_module(
            "fresh".into(),
            Some("seeded".into()),
            None,
            None,
            Some(r#"{"start": 7}"#.into()),
            None,
            None,
        )
        .unwrap();
    assert_eq!(state(&engine, "fresh")["count"], 7);

    // Anything but a JSON object is refused before the host is asked.
    for bad in ["[1]", "7", "null", "{"] {
        let refused = failure(engine.register_hosted_module(
            "bad".into(),
            Some("seeded".into()),
            None,
            None,
            None,
            None,
            Some(bad.into()),
        ));
        assert_eq!(refused.code, "invalidState", "{bad}");
        assert_eq!(refused.stage.as_deref(), Some("resume"));
        assert_eq!(refused.scope.as_deref(), Some("bad"));
        assert!(!engine.is_hosted_module("bad".into()));
        assert!(engine.get_module_state("bad".into()).is_none());
    }
    assert!(hosted_features().contains(&"resume-state".to_string()));
}

#[test]
fn one_component_runs_under_several_scopes() {
    let engine = engine();
    engine
        .register_module_component(
            "counter".into(),
            COUNTER.to_vec(),
            Some(COUNTER_GRANTS.into()),
        )
        .unwrap();
    for scope in ["a", "b"] {
        let module = engine
            .register_hosted_module(
                scope.into(),
                Some("counter".into()),
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        assert_eq!(module.component, "counter");
    }
    act(&engine, "a", "increment", json!({})).unwrap();
    act(&engine, "a", "increment", json!({})).unwrap();
    act(&engine, "b", "increment", json!({})).unwrap();
    assert_eq!(state(&engine, "a")["count"], 2);
    assert_eq!(state(&engine, "b")["count"], 1);
    let ids: Vec<u64> = engine
        .hosted_modules()
        .iter()
        .map(|m| m.instance_id)
        .collect();
    assert_ne!(ids[0], ids[1]);

    // A manifest belongs to a registration: it cannot ride without bytes.
    let refused = failure(engine.register_hosted_module(
        "c".into(),
        Some("counter".into()),
        None,
        Some(COUNTER_GRANTS.into()),
        None,
        None,
        None,
    ));
    assert_eq!(refused.code, "invalidArgument");
    let unknown = failure(engine.register_hosted_module(
        "c".into(),
        Some("nothing".into()),
        None,
        None,
        None,
        None,
        None,
    ));
    assert_eq!(unknown.code, "unknownComponent");
    assert!(!engine.is_hosted_module("c".into()));
}

#[test]
fn reload_keeps_the_state_and_swaps_the_instance() {
    let engine = engine();
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    act(&engine, "counter", "increment", json!({})).unwrap();
    act(&engine, "counter", "increment", json!({})).unwrap();
    let old = engine.hosted_modules()[0].instance_id;

    // The same component again.
    let reloaded = engine
        .reload_hosted_module("counter".into(), None, None, None, None)
        .unwrap();
    assert_ne!(reloaded.instance_id, old);
    assert_eq!(state(&engine, "counter")["count"], 2, "init did not run");
    act(&engine, "counter", "increment", json!({})).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 3);

    // New code (the other ABI, even) behind the same scope and state.
    let swapped = engine
        .reload_hosted_module(
            "Counter".into(),
            None,
            Some(ASYNC_COUNTER.to_vec()),
            Some(r#"{"storage": ["cloud"], "http": true}"#.into()),
            None,
        )
        .unwrap();
    assert!(swapped.actions.contains(&"tick".to_string()), "{swapped:?}");
    act(&engine, "counter", "increment", json!({})).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 4);

    // A failed reload leaves the old instance in charge.
    let before = engine.hosted_modules()[0].instance_id;
    let failed = failure(engine.reload_hosted_module(
        "counter".into(),
        None,
        Some(b"not wasm".to_vec()),
        None,
        None,
    ));
    assert_eq!(failed.code, "hostError");
    assert_eq!(failed.stage.as_deref(), Some("register"));
    assert_eq!(engine.hosted_modules()[0].instance_id, before);
    act(&engine, "counter", "increment", json!({})).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 5);

    assert_eq!(
        failure(engine.reload_hosted_module("ghost".into(), None, None, None, None)).code,
        "unknownModule"
    );
}

#[test]
fn lifecycle_calls_and_teardown() {
    let engine = engine();
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    assert!(engine.activate_hosted_module("Counter".into()).unwrap());
    assert!(engine.deactivate_hosted_module("counter".into()).unwrap());
    assert!(!engine.activate_hosted_module("ghost".into()).unwrap());
    assert!(!engine.deactivate_hosted_module("ghost".into()).unwrap());
    assert_eq!(
        engine.hosted_module_status("counter".into()),
        Some(HostedModuleStatus::Live)
    );

    assert!(engine.destroy_hosted_module("counter".into()).unwrap());
    assert!(!engine.destroy_hosted_module("counter".into()).unwrap());
    assert!(!engine.is_hosted_module("counter".into()));
    assert!(engine.get_module_state("counter".into()).is_none());
    assert!(engine.hosted_module_status("counter".into()).is_none());
    // Nobody handles the action any more: dropped, as the binding always
    // did for an unregistered name.
    engine.dispatch_action("increment".into(), None).unwrap();
    assert!(engine.get_pending_actions().is_empty());

    // The scope is free again.
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    assert_eq!(state(&engine, "counter")["count"], 0);
}

#[test]
fn bad_paths_leave_nothing_wired_and_name_the_stage() {
    let engine = engine();
    let register = |scope: &str, bytes: &[u8], manifest: Option<&str>| {
        engine.register_hosted_module(
            scope.into(),
            None,
            Some(bytes.to_vec()),
            manifest.map(Into::into),
            None,
            None,
            None,
        )
    };

    // Not a component.
    let garbage = failure(register("junk", b"\0asm nope", None));
    assert_eq!(garbage.code, "hostError");
    assert_eq!(garbage.stage.as_deref(), Some("register"));
    assert_eq!(garbage.scope.as_deref(), Some("junk"));

    // An ungranted import: refused at instantiation, and which grant is
    // missing is data.
    let denied = failure(register("counter", COUNTER, None));
    assert_eq!(denied.code, "hostError");
    assert_eq!(denied.stage.as_deref(), Some("instantiate"));
    assert!(denied.detail.contains("cloud"), "{}", denied.detail);
    let missing: Value =
        serde_json::from_str(&engine.denied_capabilities("counter".into())).unwrap();
    assert_eq!(missing[0]["grant"], "storage");
    assert_eq!(missing[0]["scope"], "cloud");
    assert!(!engine.is_hosted_module("counter".into()));
    assert!(engine.get_module_state("counter".into()).is_none());

    // Granted: it works, and the denial list is empty.
    register("counter", COUNTER, Some(COUNTER_GRANTS)).unwrap();
    assert_eq!(engine.denied_capabilities("counter".into()), "[]");

    assert_eq!(
        failure(register("counter", COUNTER, Some(COUNTER_GRANTS))).code,
        "alreadyRegistered"
    );
    in_process(&engine, "App", &[], json!({}));
    assert_eq!(
        failure(register("app", COUNTER, Some(COUNTER_GRANTS))).code,
        "scopeInUse"
    );
    assert_eq!(
        failure(register("bad:scope", COUNTER, Some(COUNTER_GRANTS))).code,
        "invalidName"
    );
    for manifest in ["[]", "{", r#"{"httpHosts": ["not a host!"]}"#] {
        assert_eq!(
            failure(register("m", COUNTER, Some(manifest))).code,
            "invalidArgument",
            "{manifest}"
        );
    }
    // A forced action list with a reserved name cannot be wired; the
    // instance made for it is destroyed again.
    let reserved = failure(engine.register_hosted_module(
        "m".into(),
        Some("counter".into()),
        None,
        None,
        None,
        Some(vec!["__hypen_bind".into(), "has:colon".into()]),
        None,
    ));
    assert_eq!(reserved.code, "invalidName", "{}", reserved.detail);
    assert!(!engine.is_hosted_module("m".into()));

    // The host cannot be swapped under live modules; its config is checked.
    assert_eq!(
        failure(engine.enable_module_host(String::new())).code,
        "modulesRegistered"
    );
    let fresh = HypenEngine::new().unwrap();
    assert_eq!(
        failure(fresh.enable_module_host("{".into())).code,
        "invalidArgument"
    );
    fresh.enable_module_host(String::new()).unwrap();
    fresh.enable_module_host(String::new()).unwrap();
    assert!(fresh.has_module_host());
}

// ── crashes ─────────────────────────────────────────────────────────────────

#[test]
fn a_crashed_module_is_dead_with_a_reason_and_can_be_recovered() {
    let engine = engine();
    host(&engine, "limits", LIMITS, r#"{"storage": ["app"]}"#);
    act(&engine, "limits", "noop", json!({})).unwrap();
    let before = state(&engine, "limits");

    let crashed = failure(act(&engine, "limits", "trap", json!({})));
    assert_eq!(crashed.code, "moduleCallFailed");
    let report = crashed.report.unwrap();
    assert_eq!(report["failures"][0]["cause"]["code"], "host");
    assert_eq!(report["failures"][0]["cause"]["host"]["code"], "trap");

    // Crash, not a reducer error: the host says so without a probing call.
    let Some(HostedModuleStatus::Dead { reason }) = engine.hosted_module_status("limits".into())
    else {
        panic!("expected a dead instance");
    };
    let reason = reason.expect("the host kept the reason");
    assert!(reason.contains("limits"), "{reason}");
    assert_eq!(state(&engine, "limits"), before, "nothing was applied");
    assert_eq!(
        failure(act(&engine, "limits", "noop", json!({}))).code,
        "moduleCallFailed",
        "a dead instance stays dead"
    );

    // Recovery keeping the state: a fresh instance behind the scope.
    engine
        .reload_hosted_module("limits".into(), None, None, None, None)
        .unwrap();
    assert_eq!(
        engine.hosted_module_status("limits".into()),
        Some(HostedModuleStatus::Live)
    );
    act(&engine, "limits", "noop", json!({})).unwrap();
    assert_eq!(state(&engine, "limits"), before);

    // Recovery from scratch: destroy (the dead instance fails its hook, the
    // teardown completes anyway) and register again.
    let _ = failure(act(&engine, "limits", "trap", json!({})));
    let torn_down = failure(engine.destroy_hosted_module("limits".into()));
    assert_eq!(torn_down.code, "hostError");
    assert_eq!(torn_down.stage.as_deref(), Some("onDestroyed"));
    assert!(!engine.is_hosted_module("limits".into()));
    engine
        .register_hosted_module("limits".into(), None, None, None, None, None, None)
        .unwrap();
    act(&engine, "limits", "noop", json!({})).unwrap();

    // A reducer that merely returns an error kills nothing.
    host(&engine, "fx", EFFECTS, "{}");
    engine
        .reload_hosted_module("fx".into(), None, None, None, Some(vec!["*".into()]))
        .unwrap();
    assert_eq!(
        failure(act(&engine, "fx", "nope", json!({}))).code,
        "moduleCallFailed"
    );
    assert_eq!(
        engine.hosted_module_status("fx".into()),
        Some(HostedModuleStatus::Live)
    );
}

// ── threads ─────────────────────────────────────────────────────────────────

/// Several threads on one engine: every call is atomic, nothing deadlocks,
/// and effects are delivered serially, each exactly once.
#[test]
fn concurrent_dispatch_from_several_threads_is_sound() {
    const THREADS: usize = 4;
    const ROUNDS: usize = 25;

    let engine = engine();
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    host(&engine, "fx", EFFECTS, "{}");
    in_process(&engine, "App", &["save"], json!({ "n": 0 }));
    let recorder = recorder(&engine);
    // The handler re-enters the engine on every effect, from whichever
    // thread happens to be delivering.
    let weak = Arc::downgrade(&engine);
    recorder.react(move |scope, effect| {
        if let ModuleEffect::Delay { then, .. } = effect {
            weak.upgrade()
                .unwrap()
                .dispatch_module_action(scope.into(), then.clone(), None)
                .unwrap();
        }
    });

    let workers: Vec<_> = (0..THREADS)
        .map(|worker| {
            let engine = Arc::clone(&engine);
            std::thread::spawn(move || {
                for round in 0..ROUNDS {
                    act(&engine, "counter", "increment", json!({})).unwrap();
                    act(&engine, "fx", "debounce", json!({})).unwrap();
                    engine.dispatch_action("save".into(), None).unwrap();
                    engine
                        .update_state(
                            "app".into(),
                            json!({ "n": worker * 1000 + round }).to_string(),
                        )
                        .unwrap();
                    let _ = engine.take_module_patches();
                    let _ = engine.get_module_state("counter".into());
                    let _ = engine.hosted_modules();
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().expect("no worker panicked");
    }
    // A last call flushes anything a delivering thread had not got to.
    act(&engine, "fx", "go", json!({})).unwrap();

    let total = THREADS * ROUNDS;
    assert_eq!(state(&engine, "counter")["count"], total);
    let delays = recorder
        .seen()
        .iter()
        .filter(|(_, effect)| matches!(effect, ModuleEffect::Delay { .. }))
        .count();
    assert_eq!(delays, total, "every effect delivered exactly once");
    assert_eq!(state(&engine, "fx")["count"], total, "and acted on");
    assert!(
        !recorder.overlapped.load(Ordering::SeqCst),
        "the handler is never called concurrently"
    );
    assert_eq!(engine.get_pending_actions().len(), total);
}

// ── execution strategy ──────────────────────────────────────────────────────

/// `interpreter: true` (Pulley — what iOS needs) through the engine.
#[test]
fn the_interpreter_strategy_runs_hosted_modules() {
    let engine = engine_with(r#"{"interpreter": true}"#);
    host(&engine, "counter", COUNTER, COUNTER_GRANTS);
    host(
        &engine,
        "mirror",
        MIRROR,
        r#"{"reads": ["counter"], "dispatches": ["counter"]}"#,
    );
    act(&engine, "mirror", "bump", json!({})).unwrap();
    act(&engine, "mirror", "pull", json!({})).unwrap();
    assert_eq!(state(&engine, "counter")["count"], 1);
    assert_eq!(state(&engine, "mirror")["seen"], 1);
}

/// `dataDir` reaches the engine's own host: module storage survives the
/// engine.
#[test]
fn the_host_config_is_the_module_hosts() {
    let dir = tempfile::tempdir().unwrap();
    let config = json!({ "dataDir": dir.path(), "maxCallMs": 5000 }).to_string();
    {
        let engine = engine_with(&config);
        host(&engine, "counter", COUNTER, COUNTER_GRANTS);
        act(&engine, "counter", "increment", json!({})).unwrap();
        assert!(engine.destroy_hosted_module("counter".into()).unwrap());
    }
    assert!(
        dir.path().join("storage.json").exists(),
        "the counter persisted to local storage"
    );
    assert!(hosted_features().contains(&"component-bytes".to_string()));
}
