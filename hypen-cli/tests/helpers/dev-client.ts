/**
 * A minimal Remote UI client for dev-server tests: connects, says hello,
 * collects patches, and clicks buttons by their accessible name.
 */

type Patch = Record<string, any>;

export interface DevClient {
  /** The text of every Text node received so far (latest value per node). */
  texts(): string[];
  /** Retry `check` until it stops throwing (or `timeout` ms pass). */
  until(check: () => void, timeout?: number): Promise<void>;
  /** Dispatch `action` from the button whose accessible name is `label`. */
  click(label: string, action: string): void;
  /** Whether the server has closed the connection. */
  closed(): boolean;
  close(): void;
}

export async function until(check: () => void, timeout = 8000): Promise<void> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return check();
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export async function devClient(port: number, entry = "App"): Promise<DevClient> {
  const socket = new WebSocket(`ws://localhost:${port}`);
  const patches: Patch[] = [];
  const types: string[] = [];
  let closed = false;
  socket.addEventListener("close", () => (closed = true));
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    types.push(message.type);
    if (message.type === "initialTree" || message.type === "patch") patches.push(...message.patches);
  });
  await new Promise<void>((done, fail) => {
    socket.addEventListener("open", () => done());
    socket.addEventListener("error", () => fail(new Error(`could not connect to ws://localhost:${port}`)));
  });
  socket.send(JSON.stringify({ type: "hello" }));
  const texts = (): string[] => {
    const byNode = new Map<string, string>();
    for (const p of patches) {
      if (p.type === "create" && typeof p.props?.["0"] === "string") byNode.set(p.id, p.props["0"]);
      if (p.type === "setProp" && typeof p.value === "string") byNode.set(p.id, p.value);
      if (p.type === "remove") byNode.delete(p.id);
    }
    return [...byNode.values()];
  };
  await until(() => {
    if (!types.includes("initialTree")) throw new Error(`no initialTree yet (got: ${types.join(", ") || "nothing"})`);
  });
  return {
    texts,
    until,
    closed: () => closed,
    click(label, action) {
      const button = [...patches]
        .reverse()
        .find((p) => p.type === "create" && p.elementType === "Button" && p.semantics?.name === label);
      if (!button) throw new Error(`no button named ${JSON.stringify(label)}`);
      socket.send(
        JSON.stringify({ type: "dispatchAction", module: entry, action: "__hypen_dispatch", payload: { node: button.id, action, payload: {} } })
      );
    },
    close: () => socket.close(),
  };
}

/** Capture console output while `dev()` runs; returns the lines and a restore function. */
export function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const { log, error, warn } = console;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
  return {
    lines,
    restore: () => {
      console.log = log;
      console.error = error;
      console.warn = warn;
    },
  };
}
