/**
 * A client's `updateState` message replaces module state wholesale. It is a
 * development-tool message (Hypen Studio's state editor, time travel), so a
 * server applies it only after `allowClientStateUpdates()`: otherwise any
 * connected client could write state no node on its screen is bound to —
 * around the admission of client actions entirely.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { HypenApp } from "../packages/core/src/app";
import { RemoteServer } from "../packages/server/src/remote/server";
import { connect, flush, hasServerEngine, type Client } from "./hosted-modules-harness";

const UI = `module Admin {
  Column {
    Text("Wiped: @{state.wiped}")
    If(@state.isAdmin) {
      Button { Text("Wipe") }.onClick(@actions.wipe)
    }
  }
}`;

function server(): RemoteServer {
  const app = new HypenApp();
  const admin = app
    .module("Admin")
    .defineState({ isAdmin: false, wiped: 0 })
    .onAction("wipe", ({ state }) => {
      state.wiped += 1;
    })
    .ui(UI);
  return new RemoteServer().app(app).module("Admin", admin);
}

const clients: Client[] = [];
afterEach(async () => {
  while (clients.length) await clients.pop()!.close();
});

async function open(remote: RemoteServer): Promise<Client> {
  const client = await connect(remote);
  clients.push(client);
  return client;
}

const update = async (client: Client, message: Record<string, unknown>): Promise<void> => {
  await client.session.receive({ type: "updateState", module: "Admin", ...message } as never);
  await flush();
};

describe.skipIf(!hasServerEngine)("a client's updateState", () => {
  test("is refused by default: neither form writes state, and the gated action stays out of reach", async () => {
    const remote = server();
    await remote.prepare();
    const client = await open(remote);
    await update(client, { state: { isAdmin: true, wiped: 99 } });
    await update(client, { state: {}, modules: { admin: { isAdmin: true, wiped: 99 } } });
    expect(client.state("admin")).toEqual({ isAdmin: false, wiped: 0 });
    expect(() => client.button("Wipe")).toThrow();
    expect(client.texts()).toContain("Wiped: 0");
  });

  test("is applied after allowClientStateUpdates()", async () => {
    const remote = server().allowClientStateUpdates();
    await remote.prepare();
    const client = await open(remote);
    await update(client, { state: {}, modules: { admin: { isAdmin: true, wiped: 3 } } });
    expect(client.state("admin")).toEqual({ isAdmin: true, wiped: 3 });
    expect(client.texts()).toContain("Wiped: 3");
    remote.allowClientStateUpdates(false);
    await update(client, { state: { wiped: 50 } });
    expect(client.state<{ wiped: number }>("admin").wiped).toBe(3);
  });

  test("with syncActions, a refused update reaches no other session either", async () => {
    const remote = server().syncActions();
    await remote.prepare();
    const attacker = await open(remote);
    const victim = await open(remote);
    await update(attacker, { state: { isAdmin: true } });
    expect(victim.state("admin")).toEqual({ isAdmin: false, wiped: 0 });
    expect(attacker.state("admin")).toEqual({ isAdmin: false, wiped: 0 });
  });
});
