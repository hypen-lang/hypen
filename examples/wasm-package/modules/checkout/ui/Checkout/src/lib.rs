// Checkout — the ROOT of the checkout package and the one name it exports.
// Its template places the package's two internal modules, Cart and Pricing;
// its one action, "placeOrder", ties them to the app around the package:
//
//   reads      "pricing"   a sibling: what the order costs
//   dispatches "orders"    NOT a module of this package: one the installing
//                          app provides (hypen.json `"external": ["Orders"]`).
//                          An app whose module is called something else
//                          points the name at it: --map Checkout.Orders=Sales
//   dispatches "cart"      a sibling: empty it once the order is placed

wit_bindgen::generate!({
    world: "module-x",
    path: "wit",
    generate_all,
});

use hypen::engine::state as engine;
use serde_json::{json, Value};

struct Module;

fn encode(placed: i64, status: &str) -> Vec<u8> {
    json!({ "placed": placed, "status": status }).to_string().into_bytes()
}

fn nothing() -> ReducerOutput {
    ReducerOutput { state: None, effects: vec![], emit: vec![] }
}

fn place_order(state: &Value) -> Result<ReducerOutput, String> {
    let placed = state["placed"].as_i64().unwrap_or(0);
    let bytes = engine::read("pricing").map_err(|e| format!("read pricing: {e:?}"))?;
    let pricing: Value = serde_json::from_slice(&bytes).map_err(|e| format!("pricing state: {e}"))?;
    let total_cents = pricing["totalCents"].as_i64().unwrap_or(0);
    if total_cents == 0 {
        let status = "Nothing to order yet: add something first.";
        return Ok(ReducerOutput { state: Some(encode(placed, status)), effects: vec![], emit: vec![] });
    }
    let total = pricing["total"].as_str().unwrap_or("?").to_string();

    // Package -> app: hand the order to the module the app provides.
    engine::dispatch(
        "orders",
        &engine::Action {
            name: "placed".into(),
            payload: json!({ "total": total, "totalCents": total_cents }).to_string().into_bytes(),
        },
    )
    .map_err(|e| format!("dispatch orders.placed: {e:?}"))?;

    // Root -> internal sibling.
    engine::dispatch("cart", &engine::Action { name: "clear".into(), payload: b"{}".to_vec() })
        .map_err(|e| format!("dispatch cart.clear: {e:?}"))?;

    let status = format!("Order {} placed for {}.", placed + 1, total);
    Ok(ReducerOutput { state: Some(encode(placed + 1, &status)), effects: vec![], emit: vec![] })
}

impl Guest for Module {
    fn init(_config: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(encode(0, "No order placed yet."))
    }

    fn dispatch(state: Vec<u8>, action: Action) -> Result<ReducerOutput, String> {
        let state: Value = serde_json::from_slice(&state).map_err(|e| format!("state: {e}"))?;
        match action.name.as_str() {
            "placeOrder" => place_order(&state),
            other => Err(format!("unknown action: {other}")),
        }
    }

    fn on_activated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        Ok(nothing())
    }

    fn on_deactivated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        Ok(nothing())
    }

    fn on_destroyed(_state: Vec<u8>) -> Result<(), String> {
        Ok(())
    }

    fn actions() -> Vec<String> {
        vec!["placeOrder".into()]
    }
}

export!(Module);
