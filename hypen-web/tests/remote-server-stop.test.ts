/**
 * `RemoteServer.stop()` cleans up after itself: its sessions are closed and
 * torn down, open WebSockets are closed, and the hosted definitions it put
 * in the app's module registry are taken out again — idempotently, and
 * harmlessly next to a caller that already did some of it by hand.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { HypenApp } from "../packages/core/src/app";
import { RemoteServer } from "../packages/server/src/remote/server";
import { HOSTED_FEATURES, wasmModule } from "../packages/server/src/hosted";
import type { OutgoingMessage, SessionTransport } from "../packages/server/src/remote/session";
import { fixture, flush, hasFixtures, hasServerEngine } from "./hosted-modules-harness";

const UI = `module App { Column { Text("Count: @{state.count}") } }`;

function appWith(onDisconnect?: () => void) {
  const app = new HypenApp();
  const builder = app.module("App").defineState({ count: 0 });
  if (onDisconnect) builder.onDisconnect(() => onDisconnect());
  return { app, entry: builder.ui(UI) };
}

let server: RemoteServer | null = null;
afterEach(() => {
  server?.stop();
  server = null;
});

describe.skipIf(!hasServerEngine)("RemoteServer.stop()", () => {
  test("is announced to tooling as the stop-cleanup feature", () => {
    expect(HOSTED_FEATURES).toContain("stop-cleanup");
  });

  test("leaves a createSession() session to the transport's owner, and can be called twice", async () => {
    const { app, entry } = appWith();
    server = new RemoteServer().app(app).module("App", entry);
    await server.prepare();
    const closes: unknown[] = [];
    const sent: OutgoingMessage[] = [];
    const transport: SessionTransport = { send: (m) => sent.push(m), close: (...args) => closes.push(args) };
    const session = server.createSession(transport, { helloGraceMs: null });
    await session.receive({ type: "hello" } as never);
    await session.ready;

    server.stop();
    expect(() => server!.stop()).not.toThrow();
    await flush(30);
    expect(closes).toEqual([]);
    expect(session.isDestroyed).toBe(false);
  });

  test("closes WebSockets that are still open and tears their sessions down", async () => {
    let disconnects = 0;
    const { app, entry } = appWith(() => void (disconnects += 1));
    server = new RemoteServer().app(app).module("App", entry);
    await server.listen(0);
    const { port } = (server as unknown as { server: { port: number } }).server;
    const ws = new WebSocket(`ws://localhost:${port}`);
    const closed = new Promise<number>((resolve) => (ws.onclose = (e) => resolve(e.code)));
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "hello" }));
        resolve();
      };
      ws.onerror = reject;
    });
    await new Promise<void>((resolve) => (ws.onmessage = () => resolve()));
    expect(server.getClientCount()).toBe(1);

    server.stop();
    const code = await Promise.race([closed, flush(2000).then(() => -1)]);
    expect(code).not.toBe(-1);
    expect(ws.readyState).toBe(WebSocket.CLOSED);
    await flush(30);
    expect(server.getClientCount()).toBe(0);
    expect(disconnects).toBe(1);
    // Again, and after the caller's own cleanup: nothing left to do, nothing thrown.
    expect(() => server!.stop()).not.toThrow();
    await flush();
    expect(disconnects).toBe(1);
  });

  test.skipIf(!hasFixtures("seeded_module.wasm"))(
    "takes its hosted definitions out of a shared app registry, and puts them back on a restart",
    async () => {
      const { app, entry } = appWith();
      const seeded = wasmModule({ name: "Seeded", component: fixture("seeded_module.wasm"), ui: `Text("s")` });
      server = new RemoteServer().app(app).module("App", entry).wasmModules(seeded);
      await server.prepare();
      expect(app.has("Seeded")).toBe(true);

      server.stop();
      expect(app.has("Seeded")).toBe(false);
      // The app's own modules are not this server's to remove.
      expect(app.has("App")).toBe(true);

      // A caller that already cleaned up by hand, or re-registered the name:
      // stop() removes only what it put there itself.
      await server.prepare();
      expect(app.has("Seeded")).toBe(true);
      const theirs = app.module("Seeded").defineState({ mine: true }).build();
      (app.components as Map<string, unknown>).set("Seeded", theirs);
      server.stop();
      expect(app.components.get("Seeded")).toBe(theirs);
      server.stop();
      expect(app.components.get("Seeded")).toBe(theirs);
    }
  );
});
