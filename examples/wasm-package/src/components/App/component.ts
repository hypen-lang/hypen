import { app } from "@hypen-space/core";

// The entry module. It owns no logic: it lays out the app's own `Cart` and
// `Orders` (TypeScript, in this directory's siblings) and `Checkout` — the
// ONE name the checkout package exports (hypen.json wasm.packages).
export default app.defineState({ title: "A shop with an installed checkout" }).build();
