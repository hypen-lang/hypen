import { app } from "@hypen-space/core";

// The app's OWN module named Cart. The checkout package has an internal
// module that its author also called Cart; the two never meet: the
// package's is installed under the package's namespace, and when the
// package's code says "cart" it means its own.
export default app
  .module("Cart")
  .defineState({ saved: 0 })
  .onAction("save", ({ state }) => {
    state.saved += 1;
  })
  .build();
