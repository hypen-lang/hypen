//! A remote client's `dispatchAction` is untrusted input: what a
//! `RemoteSession` runs, and what it drops.
//!
//! Same rules as the TypeScript and Go servers (`client-action.ts`,
//! `client_action.go`): a `__hypen_dispatch` envelope goes through the
//! engine's client entry (the node must be live and itself declare the
//! action), the four `router.*` actions are accepted by name, and any other
//! bare name only when the server listed it. A `__hypen_*` name outside an
//! envelope is never accepted.

use std::sync::Arc;

use hypen_server::prelude::*;
use hypen_server::remote::{ModuleSessionConfig, RemoteSession, UnboundClientActions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
struct AppState {
    count: i32,
    name: String,
    secret: String,
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
struct CartState {
    items: i32,
}

const APP_UI: &str = r#"module App {
    Column {
        Button { Text("+") }.onClick(@actions.increment)
        Text("Count: @{state.count}")
        Input(placeholder: "Name").bind(@state.name)
        Cart()
    }
}"#;

const CART_UI: &str = r#"module Cart {
    Row {
        Button { Text("add") }.onClick(@actions.add)
        Text("Items: @{state.items}")
    }
}"#;

fn app() -> Arc<ModuleDefinition<AppState>> {
    Arc::new(
        HypenApp::module::<AppState>("App")
            .state(AppState::default())
            .ui(APP_UI)
            .on_action::<()>("increment", |state, _, _| state.count += 1)
            // Handled, but no node declares it.
            .on_action::<()>("reset", |state, _, _| state.count = -100)
            .build(),
    )
}

fn cart() -> Arc<ModuleDefinition<CartState>> {
    Arc::new(
        HypenApp::module::<CartState>("Cart")
            .state(CartState::default())
            .on_action::<()>("add", |state, _, _| state.items += 1)
            .on_action::<()>("clear", |state, _, _| state.items = -100)
            .build(),
    )
}

/// A session after hello, with the wire ids of the nodes a client can see.
struct Rig {
    session: RemoteSession,
    /// `(element type, id)` of every created node, in creation order.
    nodes: Vec<(String, String)>,
}

impl Rig {
    fn new(configure: impl FnOnce(RemoteSession) -> RemoteSession) -> Self {
        let mut components = ComponentRegistry::new();
        components.register("Cart", CART_UI, None);
        let session = configure(RemoteSession::from_definition_with_state(
            app(),
            components,
            AppState::default(),
            vec![ModuleSessionConfig::from_definition(cart())],
        ));
        let nodes = session
            .handle_hello(None)
            .iter()
            .map(|message| serde_json::from_str::<Value>(message).unwrap())
            .filter(|message| message["type"] == "initialTree")
            .flat_map(|message| message["patches"].as_array().cloned().unwrap())
            .filter(|patch| patch["type"] == "create")
            .map(|patch| {
                (
                    patch["elementType"].as_str().unwrap().to_string(),
                    patch["id"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        Self { session, nodes }
    }

    fn strict() -> Self {
        Self::new(|session| session)
    }

    /// The id of the `nth` created node of type `element`.
    fn node(&self, element: &str, nth: usize) -> &str {
        self.nodes
            .iter()
            .filter(|(kind, _)| kind == element)
            .nth(nth)
            .map(|(_, id)| id.as_str())
            .unwrap_or_else(|| panic!("no {element} #{nth} in {:?}", self.nodes))
    }

    fn send(&self, action: &str, payload: Option<Value>) -> Vec<String> {
        let mut message = json!({ "type": "dispatchAction", "module": "App", "action": action });
        if let Some(payload) = payload {
            message["payload"] = payload;
        }
        self.session.handle_message(&message.to_string())
    }

    fn envelope(&self, node: &str, action: &str, payload: Option<Value>) -> Vec<String> {
        let mut envelope = json!({ "node": node, "action": action });
        if let Some(payload) = payload {
            envelope["payload"] = payload;
        }
        self.send("__hypen_dispatch", Some(envelope))
    }

    fn app_state(&self) -> Value {
        self.session.get_state()
    }

    fn cart_items(&self) -> Value {
        self.session
            .get_state_at(Some("Cart"), Some("items"))
            .unwrap_or(Value::Null)
    }

    /// Assert that `send` ran nothing and produced no traffic.
    #[track_caller]
    fn assert_dropped(&self, what: &str, send: impl FnOnce(&Self) -> Vec<String>) {
        let (app, cart, revision) = (self.app_state(), self.cart_items(), self.session.revision());
        let replies = send(self);
        assert!(replies.is_empty(), "{what}: replied {replies:?}");
        assert_eq!(self.app_state(), app, "{what}: App state changed");
        assert_eq!(self.cart_items(), cart, "{what}: Cart state changed");
        assert_eq!(self.session.revision(), revision, "{what}: revision moved");
    }
}

#[test]
fn an_envelope_from_the_node_that_declares_the_action_runs_it() {
    let rig = Rig::strict();
    assert_eq!(
        rig.session.unbound_client_actions(),
        &UnboundClientActions::default()
    );

    let replies = rig.envelope(rig.node("Button", 0), "increment", None);
    assert_eq!(rig.app_state()["count"], 1);
    assert_eq!(rig.session.revision(), 1);
    assert!(
        replies.iter().any(|m| m.contains("\"type\":\"patch\"")),
        "{replies:?}"
    );

    // The nested module's button reaches the nested module's handler.
    rig.envelope(rig.node("Button", 1), "add", None);
    assert_eq!(rig.cart_items(), 1);
    assert_eq!(rig.app_state()["count"], 1);
}

#[test]
fn a_bare_application_name_is_dropped_unless_the_server_listed_it() {
    let rig = Rig::strict();
    rig.assert_dropped("bare increment", |rig| rig.send("increment", None));
    rig.assert_dropped("bare reset", |rig| rig.send("reset", None));
    rig.assert_dropped("bare nested add", |rig| rig.send("add", None));
    rig.assert_dropped("empty name", |rig| rig.send("", None));

    let rig = Rig::new(|session| session.allow_unbound_client_actions(["reset"]));
    rig.send("reset", None);
    assert_eq!(rig.app_state()["count"], -100);
    assert_eq!(rig.session.revision(), 1);
    // Listing one name admits that name only.
    rig.assert_dropped("bare increment", |rig| rig.send("increment", None));
    rig.assert_dropped("bare clear", |rig| rig.send("clear", None));
}

#[test]
fn an_envelope_cannot_name_an_action_its_node_does_not_declare() {
    let rig = Rig::strict();
    // A handler exists for `reset`, and the button belongs to the module
    // that has it — ownership is not enough for a client.
    rig.assert_dropped("reset from the + button", |rig| {
        rig.envelope(rig.node("Button", 0), "reset", None)
    });
    // A node that declares nothing.
    rig.assert_dropped("increment from a Text", |rig| {
        rig.envelope(rig.node("Text", 1), "increment", None)
    });
    // The other module's action through this module's node, and back.
    rig.assert_dropped("clear from the + button", |rig| {
        rig.envelope(rig.node("Button", 0), "clear", None)
    });
    rig.assert_dropped("add from the + button", |rig| {
        rig.envelope(rig.node("Button", 0), "add", None)
    });
    rig.assert_dropped("increment from the cart button", |rig| {
        rig.envelope(rig.node("Button", 1), "increment", None)
    });
    // Nodes that do not exist.
    for node in ["999999", "not-a-node", ""] {
        rig.assert_dropped("stale node", |rig| rig.envelope(node, "increment", None));
    }
    // Malformed envelopes.
    rig.assert_dropped("no payload", |rig| rig.send("__hypen_dispatch", None));
    rig.assert_dropped("no action", |rig| {
        rig.send(
            "__hypen_dispatch",
            Some(json!({ "node": rig.node("Button", 0) })),
        )
    });
    // An envelope may not smuggle a pre-scoped or reserved name either.
    for inner in [
        "__hypen_scoped::reset",
        "__hypen_scoped:cart:clear",
        "__hypen_dispatch",
        "__hypen_unknown",
    ] {
        rig.assert_dropped(inner, |rig| {
            rig.envelope(rig.node("Button", 0), inner, None)
        });
    }
}

#[test]
fn reserved_and_pre_scoped_names_are_never_accepted_by_name() {
    let bind = json!({ "path": "secret", "value": "overwritten" });
    let scoped = [
        "__hypen_scoped::reset",
        "__hypen_scoped::increment",
        "__hypen_scoped:cart:clear",
        "__hypen_scoped::__hypen_bind",
    ];
    let listed: Vec<&str> = scoped
        .iter()
        .copied()
        .chain(["__hypen_bind", "__hypen_reorder", "__hypen_pin"])
        .collect();
    let policies: [(&str, Box<dyn Fn(RemoteSession) -> RemoteSession>); 3] = [
        ("strict", Box::new(|session| session)),
        (
            "any",
            Box::new(RemoteSession::allow_any_unbound_client_actions),
        ),
        (
            "listed",
            Box::new(move |session| session.allow_unbound_client_actions(listed.clone())),
        ),
    ];
    for (policy, configure) in policies {
        let rig = Rig::new(configure);
        for name in scoped {
            rig.assert_dropped(&format!("{policy}: {name}"), |rig| {
                rig.send(name, Some(bind.clone()))
            });
        }
        for name in [
            "__hypen_bind",
            "__hypen_reorder",
            "__hypen_pin",
            "__hypen_x",
        ] {
            rig.assert_dropped(&format!("{policy}: bare {name}"), |rig| {
                rig.send(name, Some(bind.clone()))
            });
        }
    }
}

#[test]
fn any_mode_accepts_application_names_only() {
    let rig = Rig::new(RemoteSession::allow_any_unbound_client_actions);
    assert_eq!(
        rig.session.unbound_client_actions(),
        &UnboundClientActions::Any
    );
    rig.send("increment", None);
    rig.send("add", None);
    assert_eq!(rig.app_state()["count"], 1);
    assert_eq!(rig.cart_items(), 1);
    // Envelopes are still authorised against the node.
    rig.assert_dropped("reset from the + button", |rig| {
        rig.envelope(rig.node("Button", 0), "reset", None)
    });
}

#[test]
fn a_bind_write_is_authorised_by_the_nodes_own_bind() {
    let rig = Rig::strict();
    let input = rig.node("Input", 0).to_string();

    rig.envelope(
        &input,
        "__hypen_bind",
        Some(json!({ "path": "name", "value": "Ada" })),
    );
    assert_eq!(rig.app_state()["name"], "Ada");

    // The same node cannot write a path it is not bound to…
    rig.assert_dropped("bind to another path", |rig| {
        rig.envelope(
            &input,
            "__hypen_bind",
            Some(json!({ "path": "secret", "value": "x" })),
        )
    });
    // …and a node without `.bind` cannot write at all.
    rig.assert_dropped("bind from a button", |rig| {
        rig.envelope(
            rig.node("Button", 0),
            "__hypen_bind",
            Some(json!({ "path": "name", "value": "x" })),
        )
    });
    assert_eq!(rig.app_state()["secret"], "");
}

#[test]
fn the_router_actions_are_always_accepted_by_name() {
    let rig = Rig::strict();
    let router = Arc::clone(rig.session.router());
    rig.send("router.push", Some(json!({ "to": "/a" })));
    assert_eq!(router.current_path(), "/a");
    rig.send("router.replace", Some(json!({ "to": "/b" })));
    assert_eq!(router.current_path(), "/b");
    // Nothing that merely looks like one.
    rig.assert_dropped("router.reset", |rig| rig.send("router.reset", None));
}
