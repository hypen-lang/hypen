// Cart — INTERNAL to the checkout package: the items being bought.
//
// It asks for nothing (no reads, no dispatches): it only owns state and
// answers actions — its own buttons, `applyDiscount` from its sibling
// Pricing and `clear` from the package's root, Checkout.
//
// An app that installs the package never sees this module's name: it is
// installed under the package's namespace, so the app can have a `Cart`
// module of its own (the example app does).

wit_bindgen::generate!({
    world: "module",
    path: "wit",
    generate_all,
});

use serde_json::{json, Value};

struct Module;

fn encode(coffee: i64, grinder: i64, discount: i64) -> Vec<u8> {
    json!({
        "items": [
            { "name": "Coffee", "priceCents": 450, "qty": coffee },
            { "name": "Grinder", "priceCents": 4800, "qty": grinder },
        ],
        "count": coffee + grinder,
        "discountPercent": discount,
    })
    .to_string()
    .into_bytes()
}

fn output(state: Vec<u8>) -> ReducerOutput {
    ReducerOutput { state: Some(state), effects: vec![], emit: vec![] }
}

fn nothing() -> ReducerOutput {
    ReducerOutput { state: None, effects: vec![], emit: vec![] }
}

impl Guest for Module {
    fn init(_config: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(encode(0, 0, 0))
    }

    fn dispatch(state: Vec<u8>, action: Action) -> Result<ReducerOutput, String> {
        let state: Value = serde_json::from_slice(&state).map_err(|e| format!("state: {e}"))?;
        let coffee = state["items"][0]["qty"].as_i64().unwrap_or(0);
        let grinder = state["items"][1]["qty"].as_i64().unwrap_or(0);
        let discount = state["discountPercent"].as_i64().unwrap_or(0);
        match action.name.as_str() {
            "addCoffee" => Ok(output(encode(coffee + 1, grinder, discount))),
            "addGrinder" => Ok(output(encode(coffee, grinder + 1, discount))),
            "clear" => Ok(output(encode(0, 0, 0))),
            "applyDiscount" => {
                let payload: Value = serde_json::from_slice(&action.payload).unwrap_or(Value::Null);
                Ok(output(encode(coffee, grinder, payload["percent"].as_i64().unwrap_or(0))))
            }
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
        vec!["addCoffee".into(), "addGrinder".into(), "clear".into(), "applyDiscount".into()]
    }
}

export!(Module);
