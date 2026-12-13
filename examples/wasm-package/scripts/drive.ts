/**
 * Drive the running example over its real protocol, like a renderer would:
 * connect a WebSocket, say hello, read the initial tree, click buttons by
 * sending `__hypen_dispatch` envelopes, and print what the server streams.
 *
 *   bun ../../hypen-cli/bin/hypen.ts dev --port 3000     # in one terminal
 *   bun scripts/drive.ts ws://localhost:3000             # in another
 */

type Patch = { type: string; id?: string; elementType?: string; props?: Record<string, unknown>; value?: unknown; semantics?: { name?: string } };

const url = process.argv[2] ?? "ws://localhost:3000";
const socket = new WebSocket(url);
const patches: Patch[] = [];
let waiting: (() => void) | null = null;

socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data)) as { type: string; patches?: Patch[] };
  if (message.type === "initialTree" || message.type === "patch") {
    patches.push(...(message.patches ?? []));
    for (const patch of message.patches ?? []) {
      if (message.type === "patch" && patch.type === "setProp" && typeof patch.value === "string") {
        console.log(`    <- ${patch.value}`);
      }
    }
  }
  waiting?.();
});

const settle = (ms = 300) => new Promise<void>((done) => setTimeout(done, ms));
const nextMessage = () => new Promise<void>((done) => (waiting = done));

function button(label: string): string {
  const found = patches.find((p) => p.type === "create" && p.elementType === "Button" && p.semantics?.name === label);
  if (!found?.id) throw new Error(`no button "${label}"`);
  return found.id;
}

/** The current text of every Text node, in tree order. */
function texts(): string[] {
  const byNode = new Map<string, string>();
  for (const p of patches) {
    if (p.type === "create" && p.elementType === "Text" && typeof p.props?.["0"] === "string") byNode.set(p.id!, p.props["0"] as string);
    if (p.type === "setProp" && byNode.has(p.id!) && typeof p.value === "string") byNode.set(p.id!, p.value);
  }
  return [...byNode.values()];
}

async function click(label: string, action: string): Promise<void> {
  console.log(`\n  click "${label}"`);
  socket.send(JSON.stringify({ type: "dispatchAction", module: "App", action: "__hypen_dispatch", payload: { node: button(label), action, payload: {} } }));
  await settle();
}

await new Promise<void>((done, fail) => {
  socket.addEventListener("open", () => done());
  socket.addEventListener("error", () => fail(new Error(`cannot connect to ${url}`)));
});
socket.send(JSON.stringify({ type: "hello" }));
while (!patches.length) await nextMessage();
await settle();

const show = (title: string) => {
  console.log(`\n  ${title}`);
  for (const line of texts().filter((t) => /^(Saved for later|Checkout items|Checkout discount|Subtotal|Total|Order|Orders placed|Last order|No order)/.test(t))) {
    console.log(`    ${line}`);
  }
};

show("initial tree");
// The app's own Cart: the package's Cart does not move.
await click("Save one for later", "save");
// The package's internal Cart; its sibling Pricing follows it.
await click("Add coffee ($4.50)", "addCoffee");
// Crosses $50: Pricing reads the package's Cart and dispatches applyDiscount to it.
await click("Add grinder ($48.00)", "addGrinder");
// The package's root: reads Pricing, dispatches to the APP's Orders, clears the package's Cart.
await click("Place order", "placeOrder");
show("final state");
socket.close();
