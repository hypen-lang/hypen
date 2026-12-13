//! Admission of actions received from a remote client.
//!
//! A Remote UI client is a thin renderer on someone else's device: whatever
//! it puts in a `dispatchAction` message is untrusted. The engine's
//! `dispatch_action` is the same-trust-domain entry — it runs a registered
//! `__hypen_scoped:<scope>:<name>` as given, a bare name one module
//! handles, and a bare `__hypen_bind` to an arbitrary state path — so wire
//! input never goes to it directly. It is admitted here first (the Rust
//! port of `hypen-web/packages/core/src/remote/client-action.ts` and
//! `hypen-golang/remote/client_action.go`, same semantics):
//!
//! - a `__hypen_dispatch` envelope is authorised by the engine's client
//!   entry (`Engine::dispatch_client_action`): the addressed node must be
//!   live, attached, and itself declare the action (`.onClick(@actions.x)`,
//!   `.bind(...)` for the reserved writes);
//! - every other `__hypen_*` name (a pre-scoped name, a bare reserved
//!   write) is refused;
//! - a bare application name is refused unless the server listed it with
//!   [`RemoteSession::allow_unbound_client_actions`] (or accepts any with
//!   [`RemoteSession::allow_any_unbound_client_actions`]) — the escape hatch
//!   for actions a client legitimately sends with no node behind them (a
//!   web client's `navigation.backAction`, a custom client's command). The
//!   four router actions are always admitted: navigation is bounded by the
//!   route table, and URL sync sends them.
//!
//! [`RemoteSession::allow_unbound_client_actions`]: super::RemoteSession::allow_unbound_client_actions
//! [`RemoteSession::allow_any_unbound_client_actions`]: super::RemoteSession::allow_any_unbound_client_actions

use std::fmt;

/// The envelope a renderer wraps a node's action in.
pub(crate) const UI_ACTION_ENVELOPE: &str = hypen_engine::action_routing::UI_ACTION;

const RESERVED_PREFIX: &str = "__hypen_";
const SCOPED_PREFIX: &str = "__hypen_scoped:";

/// The bare names a client may always send.
const ROUTER_ACTIONS: [&str; 4] = [
    "router.push",
    "router.replace",
    "router.back",
    "router.forward",
];

/// A server's policy for bare action names a client sends with no node
/// behind them. The default is strict: only the four `router.*` actions are
/// accepted by name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UnboundClientActions {
    /// Accept exactly these names (besides `router.*`). Empty = strict.
    Names(Vec<String>),
    /// Accept every application name — any name exactly one module handles,
    /// the behaviour before admission existed. Never admits a `__hypen_*`
    /// name outside an envelope.
    Any,
}

impl Default for UnboundClientActions {
    fn default() -> Self {
        Self::Names(Vec::new())
    }
}

/// A client action the server will not run. It never reaches a handler; the
/// session logs it and drops the message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientActionRefused {
    /// The action the client named (the inner name, for an envelope).
    pub action: String,
    /// Why it was refused.
    pub reason: String,
}

impl fmt::Display for ClientActionRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "client action {:?} refused ({})",
            self.action, self.reason
        )
    }
}

impl std::error::Error for ClientActionRefused {}

fn refused(action: &str, reason: &str) -> ClientActionRefused {
    ClientActionRefused {
        action: action.to_string(),
        reason: reason.to_string(),
    }
}

/// Whether a non-envelope name from the wire may be dispatched as given.
pub(crate) fn admit_unbound_client_action(
    name: &str,
    policy: &UnboundClientActions,
) -> Result<(), ClientActionRefused> {
    if name.is_empty() {
        return Err(refused(name, "malformed action name"));
    }
    if name.starts_with(SCOPED_PREFIX) {
        return Err(refused(name, "pre-scoped name"));
    }
    if name.starts_with(RESERVED_PREFIX) {
        return Err(refused(name, "reserved name outside an envelope"));
    }
    if ROUTER_ACTIONS.contains(&name) {
        return Ok(());
    }
    match policy {
        UnboundClientActions::Any => Ok(()),
        UnboundClientActions::Names(names) if names.iter().any(|allowed| allowed == name) => Ok(()),
        UnboundClientActions::Names(_) => Err(refused(
            name,
            "not sent from a node that declares it; list it with \
             `allow_unbound_client_actions` to accept it by name",
        )),
    }
}

/// The `action` an envelope names, for log lines.
pub(crate) fn envelope_inner_action(payload: Option<&serde_json::Value>) -> &str {
    payload
        .and_then(|envelope| envelope.get("action"))
        .and_then(serde_json::Value::as_str)
        .filter(|inner| !inner.is_empty())
        .unwrap_or(UI_ACTION_ENVELOPE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(list: &[&str]) -> UnboundClientActions {
        UnboundClientActions::Names(list.iter().map(ToString::to_string).collect())
    }

    #[test]
    fn strict_by_default_admits_only_the_router_actions() {
        let strict = UnboundClientActions::default();
        for name in ROUTER_ACTIONS {
            assert!(admit_unbound_client_action(name, &strict).is_ok(), "{name}");
        }
        for name in ["increment", "router.reset", "Router.push", "back"] {
            let refused = admit_unbound_client_action(name, &strict).unwrap_err();
            assert_eq!(refused.action, name);
            assert!(refused.reason.contains("allow_unbound_client_actions"));
        }
        assert_eq!(
            admit_unbound_client_action("", &strict).unwrap_err().reason,
            "malformed action name"
        );
    }

    #[test]
    fn a_listed_name_is_admitted_exactly() {
        let policy = names(&["back", "refresh"]);
        assert!(admit_unbound_client_action("back", &policy).is_ok());
        assert!(admit_unbound_client_action("refresh", &policy).is_ok());
        assert!(admit_unbound_client_action("Back", &policy).is_err());
        assert!(admit_unbound_client_action("backx", &policy).is_err());
    }

    #[test]
    fn no_policy_admits_a_reserved_or_pre_scoped_name() {
        let listed = names(&[
            "__hypen_bind",
            "__hypen_pin",
            "__hypen_scoped:cart:clear",
            "__hypen_dispatch",
        ]);
        for policy in [UnboundClientActions::Any, listed] {
            for name in [
                "__hypen_bind",
                "__hypen_reorder",
                "__hypen_pin",
                "__hypen_anything",
                "__hypen_",
            ] {
                assert_eq!(
                    admit_unbound_client_action(name, &policy)
                        .unwrap_err()
                        .reason,
                    "reserved name outside an envelope",
                    "{name}"
                );
            }
            for name in ["__hypen_scoped:cart:clear", "__hypen_scoped::increment"] {
                assert_eq!(
                    admit_unbound_client_action(name, &policy)
                        .unwrap_err()
                        .reason,
                    "pre-scoped name",
                    "{name}"
                );
            }
        }
        assert!(admit_unbound_client_action("anything", &UnboundClientActions::Any).is_ok());
    }

    #[test]
    fn the_inner_name_of_an_envelope_is_what_gets_logged() {
        let envelope = serde_json::json!({ "node": "1", "action": "increment" });
        assert_eq!(envelope_inner_action(Some(&envelope)), "increment");
        assert_eq!(envelope_inner_action(None), UI_ACTION_ENVELOPE);
        assert_eq!(
            envelope_inner_action(Some(&serde_json::json!({ "action": 3 }))),
            UI_ACTION_ENVELOPE
        );
    }
}
