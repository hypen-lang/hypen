// Pricing — INTERNAL to the checkout package: prices the package's Cart.
//
// It reads its sibling ("cart": `reads`), follows it through a subscription
// and tells it which discount applies ("cart": `dispatches`). The name
// "cart" is the one this code was written with; wherever the package is
// installed it means the package's own Cart, never a module of the app that
// happens to be called Cart.
//
//   on-activated     subscribe to cart.count -> "recalculate"
//   "recalculate"    read the cart, price it, tell the cart its discount

wit_bindgen::generate!({
    world: "module-x",
    path: "wit",
    generate_all,
});

use hypen::engine::state as engine;
use serde_json::{json, Value};

struct Module;

/// Orders of $50.00 or more get 10% off.
const DISCOUNT_THRESHOLD_CENTS: i64 = 5_000;
const DISCOUNT_PERCENT: i64 = 10;

fn money(cents: i64) -> String {
    format!("${}.{:02}", cents / 100, cents % 100)
}

fn encode(subtotal: i64, discount: i64) -> Vec<u8> {
    let total = subtotal * (100 - discount) / 100;
    json!({
        "subtotalCents": subtotal,
        "totalCents": total,
        "discountPercent": discount,
        "subtotal": money(subtotal),
        "total": money(total),
    })
    .to_string()
    .into_bytes()
}

fn nothing() -> ReducerOutput {
    ReducerOutput { state: None, effects: vec![], emit: vec![] }
}

fn price_cart() -> Result<ReducerOutput, String> {
    let bytes = engine::read("cart").map_err(|e| format!("read cart: {e:?}"))?;
    let cart: Value = serde_json::from_slice(&bytes).map_err(|e| format!("cart state: {e}"))?;
    let subtotal: i64 = cart["items"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|item| item["priceCents"].as_i64().unwrap_or(0) * item["qty"].as_i64().unwrap_or(0))
                .sum()
        })
        .unwrap_or(0);
    let discount = if subtotal >= DISCOUNT_THRESHOLD_CENTS { DISCOUNT_PERCENT } else { 0 };
    if cart["discountPercent"].as_i64().unwrap_or(0) != discount {
        engine::dispatch(
            "cart",
            &engine::Action {
                name: "applyDiscount".into(),
                payload: json!({ "percent": discount }).to_string().into_bytes(),
            },
        )
        .map_err(|e| format!("dispatch cart.applyDiscount: {e:?}"))?;
    }
    Ok(ReducerOutput { state: Some(encode(subtotal, discount)), effects: vec![], emit: vec![] })
}

impl Guest for Module {
    fn init(_config: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(encode(0, 0))
    }

    fn dispatch(_state: Vec<u8>, action: Action) -> Result<ReducerOutput, String> {
        match action.name.as_str() {
            "recalculate" => price_cart(),
            other => Err(format!("unknown action: {other}")),
        }
    }

    fn on_activated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        // Every change of the cart's item count re-runs "recalculate" here.
        engine::subscribe("cart", "count", "recalculate").map_err(|e| format!("subscribe cart.count: {e:?}"))?;
        Ok(nothing())
    }

    fn on_deactivated(_state: Vec<u8>) -> Result<ReducerOutput, String> {
        Ok(nothing())
    }

    fn on_destroyed(_state: Vec<u8>) -> Result<(), String> {
        Ok(())
    }

    fn actions() -> Vec<String> {
        vec!["recalculate".into()]
    }
}

export!(Module);
