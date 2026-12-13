//! Engine-side module-host routing, driven with a mock [`ModuleHost`] so it
//! runs under default features (no wasmtime).
//!
//! Covers how `Engine::dispatch_action` layers module routing on top of the
//! UI action envelope (`__hypen_dispatch` → `__hypen_scoped:<scope>:<name>`):
//! envelopes resolve by node ownership and then reach the owning module
//! instance, renderer-controlled input gets no `scope:action` / sender-node
//! shortcut around that, a bare name routes only when a single scope handles
//! it, and closure handlers are unaffected by an installed host. Trusted
//! embedder code addresses a scope with `Engine::dispatch_module_action`.

use hypen_engine::dispatch::Action;
use hypen_engine::ir::{Element, IRNode, Props, Value};
use hypen_engine::module_host::{
    HostAction, HostError, ModuleHost, ModuleInstanceId, ModuleManifest, ReducerOutput,
    SiblingState,
};
use hypen_engine::reactive::Binding;
use hypen_engine::{Engine, EngineError, ModuleGrants, Patch};
use indexmap::indexmap;
use serde_json::json;
use std::sync::{Arc, Mutex};

/// A reducer host where every instance is a counter: `increment` adds the
/// instance's step to `count`. Records `(instance, action)` for each dispatch.
struct CounterHost {
    steps: Vec<i64>,
    calls: Arc<Mutex<Vec<(u64, String)>>>,
}

impl ModuleHost for CounterHost {
    fn register(&mut self, _: &str, _: &[u8], _: ModuleManifest) -> Result<(), HostError> {
        Ok(())
    }
    fn instantiate(&mut self, _: &str) -> Result<ModuleInstanceId, HostError> {
        Ok(ModuleInstanceId(0))
    }
    fn destroy(&mut self, _: ModuleInstanceId) -> Result<(), HostError> {
        Ok(())
    }
    fn init(&mut self, _: ModuleInstanceId, _: &[u8]) -> Result<Vec<u8>, HostError> {
        Ok(b"{\"count\":0}".to_vec())
    }
    fn dispatch(
        &mut self,
        id: ModuleInstanceId,
        state: &[u8],
        action: HostAction,
        _: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        self.calls.lock().unwrap().push((id.0, action.name.clone()));
        let mut state: serde_json::Value = serde_json::from_slice(state).unwrap();
        let count = state["count"].as_i64().unwrap_or(0);
        state["count"] = json!(count + self.steps[id.0 as usize]);
        Ok(ReducerOutput {
            state: Some(serde_json::to_vec(&state).unwrap()),
            ..Default::default()
        })
    }
    fn on_activated(
        &mut self,
        _: ModuleInstanceId,
        _: &[u8],
        _: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        Ok(ReducerOutput::default())
    }
    fn on_deactivated(
        &mut self,
        _: ModuleInstanceId,
        _: &[u8],
    ) -> Result<ReducerOutput, HostError> {
        Ok(ReducerOutput::default())
    }
    fn on_destroyed(&mut self, _: ModuleInstanceId, _: &[u8]) -> Result<(), HostError> {
        Ok(())
    }
    fn actions(&mut self, _: ModuleInstanceId) -> Result<Vec<String>, HostError> {
        Ok(vec!["increment".into()])
    }
}

fn scoped_text(scope: &str) -> Element {
    Element {
        element_type: "Text".to_string(),
        props: Props::from_map(indexmap! {
            "text".to_string() => Value::Binding(Binding::state(vec!["count".to_string()]))
        }),
        ir_children: Vec::new(),
        key: None,
        module_scope: Some(scope.to_string()),
        semantics: None,
        span: None,
        expr_span: None,
    }
}

/// Two module instances (`a` steps by 1, `b` by 10) that both export
/// `increment`, each owning one rendered Text. Returns the engine, the host
/// call log, and the wire ids of `a`'s and `b`'s Text nodes.
fn two_counters() -> (Engine, Arc<Mutex<Vec<(u64, String)>>>, String, String) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let mut engine = Engine::new();
    engine.set_module_host(Box::new(CounterHost {
        steps: vec![1, 10],
        calls: Arc::clone(&calls),
    }));
    for (i, scope) in ["a", "b"].into_iter().enumerate() {
        engine
            .register_module_instance(
                scope,
                ModuleInstanceId(i as u64),
                vec!["increment".to_string()],
                ModuleGrants::none(),
                json!({ "count": 0 }),
            )
            .unwrap();
    }

    let created = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&created);
    engine.set_render_callback(move |patches: &[Patch]| {
        for p in patches {
            if let Patch::Create {
                id, element_type, ..
            } = p
            {
                if element_type == "Text" {
                    sink.lock().unwrap().push(id.to_string());
                }
            }
        }
    });
    engine.render(&Element {
        element_type: "Column".to_string(),
        props: Props::new(),
        ir_children: vec![
            IRNode::Element(scoped_text("a")),
            IRNode::Element(scoped_text("b")),
        ],
        key: None,
        module_scope: None,
        semantics: None,
        span: None,
        expr_span: None,
    });
    let ids = created.lock().unwrap().clone();
    assert_eq!(ids.len(), 2, "expected two Text nodes, got {ids:?}");
    (engine, calls, ids[0].clone(), ids[1].clone())
}

fn envelope(node: &str, action: &str) -> Action {
    Action::new("__hypen_dispatch").with_payload(json!({ "node": node, "action": action }))
}

fn count(engine: &Engine, scope: &str) -> i64 {
    engine.get_module_state(scope).unwrap()["count"]
        .as_i64()
        .unwrap()
}

#[test]
fn ui_envelope_routes_to_the_module_owning_the_node() {
    let (mut engine, calls, node_a, node_b) = two_counters();

    engine
        .dispatch_action(envelope(&node_b, "increment"))
        .unwrap();
    assert_eq!((count(&engine, "a"), count(&engine, "b")), (0, 10));

    engine
        .dispatch_action(envelope(&node_a, "increment"))
        .unwrap();
    assert_eq!((count(&engine, "a"), count(&engine, "b")), (1, 10));

    // The module sees the bare action name, never the scoped wire name.
    assert_eq!(
        *calls.lock().unwrap(),
        vec![(1, "increment".to_string()), (0, "increment".to_string())]
    );
}

#[test]
fn ui_envelope_for_an_action_the_module_does_not_export_fails_closed() {
    let (mut engine, calls, node_a, _) = two_counters();
    let err = engine
        .dispatch_action(envelope(&node_a, "reset"))
        .unwrap_err();
    assert!(matches!(err, EngineError::ActionNotFound(_)), "{err}");
    assert!(calls.lock().unwrap().is_empty());
}

#[test]
fn renderer_input_gets_no_qualifier_or_sender_shortcut() {
    let (mut engine, calls, node_a, _) = two_counters();

    // `scope:action` is just an (unknown) action name on this entry point.
    for name in ["b:increment", "B:increment", "a:b:increment"] {
        let err = engine.dispatch_action(Action::new(name)).unwrap_err();
        assert!(
            matches!(err, EngineError::ActionNotFound(_)),
            "{name}: {err}"
        );
    }

    // A claimed sender node is not a routing authority: the name is still
    // owned by two scopes, so it drives neither. Ownership is only ever
    // established by the `__hypen_dispatch` envelope checks.
    let err = engine
        .dispatch_action(Action::new("increment").with_sender(node_a))
        .unwrap_err();
    assert!(matches!(err, EngineError::ModuleError(_)), "{err}");
    let err = engine
        .dispatch_action(Action::new("increment"))
        .unwrap_err();
    assert!(
        err.to_string()
            .contains("exported by multiple modules (a, b)"),
        "{err}"
    );

    assert!(calls.lock().unwrap().is_empty());
    assert_eq!((count(&engine, "a"), count(&engine, "b")), (0, 0));
}

#[test]
fn bare_and_scoped_names_route_exactly_as_they_do_for_closure_handlers() {
    let (mut engine, calls, _, _) = two_counters();
    engine
        .rewire_module_instance(
            "b",
            ModuleInstanceId(1),
            vec!["increment".to_string(), "only_b".to_string()],
            ModuleGrants::none(),
        )
        .unwrap();

    // A bare name with a single registered owner resolves to it.
    engine.dispatch_action(Action::new("only_b")).unwrap();
    // A registered scoped wire name is accepted as-is; an unregistered one
    // fails closed.
    engine
        .dispatch_action(Action::new("__hypen_scoped:a:increment"))
        .unwrap();
    let err = engine
        .dispatch_action(Action::new("__hypen_scoped:a:only_b"))
        .unwrap_err();
    assert!(matches!(err, EngineError::ActionNotFound(_)), "{err}");

    assert_eq!(
        *calls.lock().unwrap(),
        vec![(1, "only_b".to_string()), (0, "increment".to_string())]
    );
}

#[test]
fn trusted_api_addresses_a_scope_directly() {
    let (mut engine, calls, _, _) = two_counters();

    engine
        .dispatch_module_action("B", "increment", json!({ "by": 1 }))
        .unwrap();
    assert_eq!((count(&engine, "a"), count(&engine, "b")), (0, 10));

    // The name is opaque: no qualifier parsing here either.
    for (scope, name) in [("a", "b:increment"), ("a", "reset"), ("nope", "increment")] {
        let err = engine
            .dispatch_module_action(scope, name, json!(null))
            .unwrap_err();
        assert!(
            matches!(err, EngineError::ActionNotFound(_)),
            "{scope}/{name}: {err}"
        );
    }
    assert_eq!(*calls.lock().unwrap(), vec![(1, "increment".to_string())]);
}

#[test]
fn closure_handlers_are_unaffected_by_a_module_host() {
    let (mut engine, calls, _, _) = two_counters();
    let hits = Arc::new(Mutex::new(0));
    let sink = Arc::clone(&hits);
    engine.on_action("ping", move |_| *sink.lock().unwrap() += 1);

    engine.dispatch_action(Action::new("ping")).unwrap();
    assert_eq!(*hits.lock().unwrap(), 1);
    assert!(calls.lock().unwrap().is_empty());

    let err = engine.dispatch_action(Action::new("nope")).unwrap_err();
    assert!(matches!(err, EngineError::ActionNotFound(_)), "{err}");
}

#[test]
fn rewiring_a_scope_drops_the_actions_it_no_longer_exports() {
    let (mut engine, calls, node_a, _) = two_counters();
    engine
        .rewire_module_instance(
            "a",
            ModuleInstanceId(0),
            vec!["bump".to_string()],
            ModuleGrants::none(),
        )
        .unwrap();

    // `increment` is no longer `a`'s: the envelope fails closed instead of
    // reaching the instance through a stale scoped-handler record.
    let err = engine
        .dispatch_action(envelope(&node_a, "increment"))
        .unwrap_err();
    assert!(matches!(err, EngineError::ActionNotFound(_)), "{err}");
    assert!(calls.lock().unwrap().is_empty());

    engine.dispatch_action(envelope(&node_a, "bump")).unwrap();
    assert_eq!(*calls.lock().unwrap(), vec![(0, "bump".to_string())]);
}

/// A host that records every call it gets, to pin what resuming a module
/// does and does not ask of it.
struct ResumeHost {
    log: Arc<Mutex<Vec<String>>>,
}

impl ModuleHost for ResumeHost {
    fn register(&mut self, _: &str, _: &[u8], _: ModuleManifest) -> Result<(), HostError> {
        self.log.lock().unwrap().push("register".into());
        Ok(())
    }
    fn instantiate(&mut self, _: &str) -> Result<ModuleInstanceId, HostError> {
        self.log.lock().unwrap().push("instantiate".into());
        Ok(ModuleInstanceId(7))
    }
    fn destroy(&mut self, _: ModuleInstanceId) -> Result<(), HostError> {
        Ok(())
    }
    fn init(&mut self, _: ModuleInstanceId, _: &[u8]) -> Result<Vec<u8>, HostError> {
        self.log.lock().unwrap().push("init".into());
        Ok(b"{\"count\":0,\"seen\":[]}".to_vec())
    }
    fn dispatch(
        &mut self,
        _: ModuleInstanceId,
        state: &[u8],
        action: HostAction,
        _: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        self.log
            .lock()
            .unwrap()
            .push(format!("dispatch:{}", action.name));
        let mut state: serde_json::Value = serde_json::from_slice(state).unwrap();
        state["count"] = json!(state["count"].as_i64().unwrap() + 1);
        Ok(ReducerOutput {
            state: Some(serde_json::to_vec(&state).unwrap()),
            ..Default::default()
        })
    }
    fn on_activated(
        &mut self,
        _: ModuleInstanceId,
        state: &[u8],
        _: &[SiblingState],
    ) -> Result<ReducerOutput, HostError> {
        let mut state: serde_json::Value = serde_json::from_slice(state).unwrap();
        self.log
            .lock()
            .unwrap()
            .push(format!("on_activated:{}", state["count"]));
        state["seen"]
            .as_array_mut()
            .unwrap()
            .push(json!("activated"));
        Ok(ReducerOutput {
            state: Some(serde_json::to_vec(&state).unwrap()),
            ..Default::default()
        })
    }
    fn on_deactivated(
        &mut self,
        _: ModuleInstanceId,
        _: &[u8],
    ) -> Result<ReducerOutput, HostError> {
        Ok(ReducerOutput::default())
    }
    fn on_destroyed(&mut self, _: ModuleInstanceId, _: &[u8]) -> Result<(), HostError> {
        Ok(())
    }
    fn actions(&mut self, _: ModuleInstanceId) -> Result<Vec<String>, HostError> {
        Ok(vec!["increment".into()])
    }
}

/// Session resume: a module is wired with the state it already had instead
/// of the state its `init` would produce. `register_module_instance` never
/// calls the host, so `init` does not run; the lifecycle goes on as for any
/// module (`on_activated` on activation, with the resumed state).
#[test]
fn a_module_registered_with_existing_state_is_not_initialised_again() {
    let log = Arc::new(Mutex::new(Vec::new()));
    let mut engine = Engine::new();
    engine.set_module_host(Box::new(ResumeHost {
        log: Arc::clone(&log),
    }));
    let host = engine.module_host_mut().unwrap();
    host.register("cart", &[], ModuleManifest::default())
        .unwrap();
    let id = host.instantiate("cart").unwrap();

    engine
        .register_module_instance(
            "cart",
            id,
            vec!["increment".to_string()],
            ModuleGrants::none(),
            json!({ "count": 41, "seen": [] }),
        )
        .unwrap();
    assert_eq!(count(&engine, "cart"), 41);
    assert_eq!(*log.lock().unwrap(), ["register", "instantiate"]);

    engine.activate_module("cart").unwrap();
    engine
        .dispatch_module_action("cart", "increment", json!(null))
        .unwrap();
    assert_eq!(
        *log.lock().unwrap(),
        [
            "register",
            "instantiate",
            "on_activated:41",
            "dispatch:increment"
        ],
        "init must not run for a resumed module"
    );
    assert_eq!(
        engine.get_module_state("cart").unwrap(),
        &json!({ "count": 42, "seen": ["activated"] })
    );
}

#[test]
fn resuming_with_state_that_is_not_an_object_wires_nothing() {
    let mut engine = Engine::new();
    engine.set_module_host(Box::new(ResumeHost {
        log: Arc::new(Mutex::new(Vec::new())),
    }));
    for bad in [json!(null), json!([1, 2]), json!("state"), json!(3)] {
        let err = engine
            .register_module_instance(
                "cart",
                ModuleInstanceId(7),
                vec!["increment".to_string()],
                ModuleGrants::none(),
                bad.clone(),
            )
            .unwrap_err();
        assert!(matches!(err, EngineError::StateError(_)), "{bad}: {err}");
        assert!(engine.module_instance_id("cart").is_none(), "{bad}");
        assert!(engine.get_module_state("cart").is_none(), "{bad}");
        assert!(engine.hosted_modules().is_empty(), "{bad}");
    }
}
