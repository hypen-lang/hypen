import { app } from "@hypen-space/core";

// The module the checkout package expects its host app to provide: its
// root dispatches `placed` here when an order goes through (the package
// declares it `"external": ["Orders"]` and requests `dispatches` on it).
// It arrives as an ordinary action; `action.sender` is the module that sent it.
export default app
  .module("Orders")
  .defineState({ count: 0, last: "No orders yet." })
  .onAction<{ total: string }>("placed", ({ action, state }) => {
    state.count += 1;
    state.last = `Last order: ${action.payload?.total ?? "?"} (from the "${action.sender}" module)`;
  })
  .build();
