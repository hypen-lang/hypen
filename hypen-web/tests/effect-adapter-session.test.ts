/**
 * A module made with @hypen-space/effect behind a listening RemoteServer:
 * a client disconnects, resumes its session over a new WebSocket, and finds
 * the Model it left.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { RemoteEngine, type SessionInfo } from "../packages/core/src/remote/client";
import { Hypen } from "../packages/effect/src/index";
import { RemoteServer } from "../packages/server/src/remote/server";

const Message = UiSchema.TaggedEnum({ ClickedIncrement: {}, Started: {}, Loaded: {} });
const Start = Command.make("Start", {}, () => Effect.succeed(Message.Started()));
const Load = Command.make("Load", {}, () => Effect.succeed(Message.Loaded()));
const Counter = Hypen.component(
  Component.define({
    name: "Counter",
    model: Schema.Struct({
      count: Schema.Number,
      since: Schema.Date,
      starts: Schema.Number,
      loads: Schema.Number,
    }),
    message: Message,
  }).logic({
    init: ($) =>
      $.set({ count: 0, since: new Date("2026-01-01T00:00:00.000Z"), starts: 0, loads: 0 }).run(
        Command.skipOnRestore(Start.make()),
        Load.make()
      ),
    update: {
      ClickedIncrement: ($) => $.evolve({ count: (n) => n + 1 }),
      Started: ($) => $.evolve({ starts: (n) => n + 1 }),
      Loaded: ($) => $.evolve({ loads: (n) => n + 1 }),
    },
  })
).make({
  view: ({ h, state, actions }) => h`
    Column {
      Text("Count: ${state.count} since ${state.since}")
      Button { Text("+") }.onClick(${actions.ClickedIncrement})
    }`,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let server: RemoteServer;
let url = "";

beforeAll(async () => {
  server = new RemoteServer().module("Counter", Counter).ui(Counter.template!).config({ webClient: false });
  await server.listen(0);
  url = `ws://127.0.0.1:${(server as unknown as { server: { port: number } }).server.port}/ws`;
});
afterAll(() => {
  (server as unknown as { stop?: () => void }).stop?.();
});

async function connect(session?: { id: string; resumeToken?: string }) {
  const engine = new RemoteEngine(url, { autoReconnect: false, ...(session ? { session } : {}) });
  let latest: Record<string, unknown> = {};
  engine.onStateUpdate((s) => {
    latest = (s ?? {}) as Record<string, unknown>;
  });
  const established = new Promise<SessionInfo>((resolve) => engine.onSessionEstablished(resolve));
  const res = await engine.connect();
  if (!res.ok) throw new Error("connect failed");
  engine.subscribeState();
  const info = await established;
  const count = async (expected: number) => {
    const deadline = Date.now() + 3000;
    while (latest.count !== expected && Date.now() < deadline) await sleep(10);
    return latest;
  };
  return { engine, info, count };
}

describe("@hypen-space/effect over Remote UI", () => {
  test("a client's updateState is ignored unless the module opts in", async () => {
    const client = await connect();
    await client.count(0);
    client.engine.updateState({ count: 99, starts: 50 });
    await sleep(80);
    client.engine.dispatchAction("ClickedIncrement");
    // Still the Model's own count: the override never reached it.
    expect(await client.count(1)).toMatchObject({ count: 1, starts: 1 });
    client.engine.dispose();

    const accepting = new RemoteServer()
      .module("Counter", Hypen.component(Counter.logic).make({ clientState: "accept", view: Counter.template! }))
      .ui(Counter.template!)
      .config({ webClient: false });
    await accepting.listen(0);
    const saved = url;
    url = `ws://127.0.0.1:${(accepting as unknown as { server: { port: number } }).server.port}/ws`;
    try {
      const traveller = await connect();
      await traveller.count(0);
      traveller.engine.updateState({ count: 99 });
      expect((await traveller.count(99)).count).toBe(99);
      traveller.engine.dispose();
      await sleep(50); // let the session finish tearing down before its server goes
    } finally {
      url = saved;
      (accepting as unknown as { stop?: () => void }).stop?.();
    }
  });


  test("a resumed session gets its Model back", async () => {
    const first = await connect();
    expect(await first.count(0)).toMatchObject({ count: 0, since: "2026-01-01T00:00:00.000Z" });
    first.engine.dispatchAction("ClickedIncrement");
    first.engine.dispatchAction("ClickedIncrement");
    expect((await first.count(2)).count).toBe(2);
    const { sessionId, resumeToken } = first.info;
    first.engine.dispose();
    await sleep(50);

    const resumed = await connect({ id: sessionId, ...(resumeToken ? { resumeToken } : {}) });
    expect(resumed.info.sessionId).toBe(sessionId);
    expect(resumed.info.isRestored).toBe(true);
    // Mounted once, from the saved Model: init's Command ran again (one
    // more load), the skipOnRestore one did not, and nothing ran twice.
    expect(await resumed.count(2)).toMatchObject({ count: 2, starts: 1, loads: 2 });
    resumed.engine.dispatchAction("ClickedIncrement");
    expect((await resumed.count(3)).count).toBe(3);
    resumed.engine.dispose();
  });
});
