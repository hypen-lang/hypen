/**
 * The WASI surface a module links carries no ambient authority of the host
 * process — what the native host's empty WasiCtx gives: no environment, no
 * arguments, no cwd, no stdin, no host stdio, no filesystem, and an `exit`
 * that traps the guest instead of ending the process.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  JsModuleHost,
  MAX_MODULE_OUTPUT_LINE,
  MemoryStorageBackend,
  ModuleExit,
  type ModuleBindings,
} from "../src/index.ts";
import { hasFixture, readFixture } from "./_fixtures.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const CANARY = "HYPEN_WASI_SANDBOX_CANARY";

type Any = any;

async function linked(options: ConstructorParameters<typeof JsModuleHost>[0] = {}) {
  const host = new JsModuleHost({ storage: new MemoryStorageBackend(), ...options });
  host.register("m", null, { name: "m" });
  return { host, imports: (await host.importMapFor("m")) as Record<string, Any> };
}

afterEach(() => {
  delete process.env[CANARY];
});

describe("wasi:cli is sandboxed", () => {
  test("environment, arguments and cwd are empty", async () => {
    process.env[CANARY] = "secret";
    const { imports } = await linked();
    const env = imports["wasi:cli/environment"];
    expect(env.getEnvironment()).toEqual([]);
    expect(env.getArguments()).toEqual([]);
    expect(env.initialCwd()).toBeUndefined();
  });

  test("exit throws ModuleExit and never reaches process.exit", async () => {
    const exitSpy = spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit was called");
    }) as never);
    try {
      const { imports } = await linked();
      const exit = imports["wasi:cli/exit"];
      expect(() => exit.exit({ tag: "ok", val: undefined })).toThrow(ModuleExit);
      expect(() => exit.exit({ tag: "err", val: undefined })).toThrow(/cannot exit its host/);
      let thrown: unknown;
      try {
        exit.exitWithCode(7);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ModuleExit);
      expect((thrown as ModuleExit).code).toBe(7);
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });

  test("a guest call that exits is a trap: the instance is dead, the host lives", async () => {
    const { host, imports } = await linked();
    const state = enc.encode("{}");
    const bindings = {
      init: () => state,
      actions: () => ["quit"],
      dispatch: () => imports["wasi:cli/exit"].exit({ tag: "err" }),
      onActivated: () => ({ effects: [], emit: [] }),
      onDeactivated: () => ({ effects: [], emit: [] }),
      onDestroyed: () => {},
    } as unknown as ModuleBindings;
    host.registerPrepared("m", bindings, { name: "m" });
    const id = host.instantiate("m");
    expect(() => host.dispatch(id, state, { name: "quit", payload: state }, [])).toThrow(ModuleExit);
    expect(host.deathReason(id)).toMatch(/wasi:cli\/exit/);
    expect(() => host.init(id, state)).toThrow(/dead instance/);
  });

  test("stdin is closed", async () => {
    const { imports } = await linked();
    const stdin = imports["wasi:cli/stdin"].getStdin();
    expect(stdin).toBeInstanceOf(imports["wasi:io/streams"].InputStream);
    for (const call of [() => stdin.read(16n), () => stdin.blockingRead(16n), () => stdin.skip(1n)]) {
      let thrown: Any;
      try {
        call();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toEqual({ tag: "closed" });
    }
  });

  test("stdout / stderr go to onModuleOutput, line by line and bounded — never to the process", async () => {
    const lines: Array<[string, string, string]> = [];
    const out = spyOn(process.stdout, "write");
    const err = spyOn(process.stderr, "write");
    try {
      const { imports } = await linked({ onModuleOutput: (m, s, l) => lines.push([m, s, l]) });
      const stdout = imports["wasi:cli/stdout"].getStdout();
      const stderr = imports["wasi:cli/stderr"].getStderr();
      expect(stdout).toBeInstanceOf(imports["wasi:io/streams"].OutputStream);
      expect(imports["wasi:cli/stdout"].getStdout()).toBe(stdout);

      expect(stdout.checkWrite()).toBeGreaterThan(0n);
      stdout.write(enc.encode("hello "));
      stdout.blockingWriteAndFlush(enc.encode("world\r\nsecond"));
      stdout.blockingFlush();
      stderr.blockingWriteAndFlush(enc.encode("oops\n"));
      // Dropping a handle flushes the partial line; the stream stays usable.
      stdout[Symbol.dispose ?? Symbol.for("dispose")]();
      stdout.write(enc.encode("x".repeat(MAX_MODULE_OUTPUT_LINE + 500) + "\nafter\n"));

      expect(lines).toEqual([
        ["m", "stdout", "hello world"],
        ["m", "stderr", "oops"],
        ["m", "stdout", "second"],
        ["m", "stdout", "x".repeat(MAX_MODULE_OUTPUT_LINE)],
        ["m", "stdout", "after"],
      ]);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  test("without a hook the output is dropped, and a throwing hook is contained", async () => {
    const out = spyOn(process.stdout, "write");
    try {
      const quiet = (await linked()).imports["wasi:cli/stdout"].getStdout();
      quiet.blockingWriteAndFlush(enc.encode("dropped\n"));
      const loud = (
        await linked({
          onModuleOutput: () => {
            throw new Error("hook failed");
          },
        })
      ).imports["wasi:cli/stderr"].getStderr();
      expect(() => loud.blockingWriteAndFlush(enc.encode("line\n"))).not.toThrow();
      expect(out).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
    }
  });

  test("no terminal, no preopened directory, no sockets", async () => {
    const { imports } = await linked();
    expect(imports["wasi:cli/terminal-stdin"].getTerminalStdin()).toBeUndefined();
    expect(imports["wasi:cli/terminal-stdout"].getTerminalStdout()).toBeUndefined();
    expect(imports["wasi:cli/terminal-stderr"].getTerminalStderr()).toBeUndefined();
    expect(imports["wasi:filesystem/preopens"].getDirectories()).toEqual([]);
    // A descriptor is only reachable through a preopen: the class has no way in.
    const { Descriptor } = imports["wasi:filesystem/types"];
    expect(Object.getOwnPropertyNames(Descriptor.prototype)).toEqual(["constructor"]);
    expect(Object.keys(imports).filter((k) => k.startsWith("wasi:sockets"))).toEqual([]);
    // Without the http grant, wasi:http is absent too.
    expect(Object.keys(imports).filter((k) => k.startsWith("wasi:http"))).toEqual([]);
  });

  test("the host process's own cli/filesystem shims are never the linked ones", async () => {
    const { imports } = await linked();
    const cli = (await import("@bytecodealliance/preview2-shim/cli")) as Any;
    expect(imports["wasi:cli/environment"]).not.toBe(cli.environment);
    expect(imports["wasi:cli/exit"]).not.toBe(cli.exit);
    expect(imports["wasi:cli/stdin"]).not.toBe(cli.stdin);
    expect(imports["wasi:cli/stdout"]).not.toBe(cli.stdout);
    expect(imports["wasi:cli/stderr"]).not.toBe(cli.stderr);
  });
});

// Real components whose runtimes import these interfaces unconditionally
// (Rust std: environment + exit + stdio; TinyGo: environment + stdio +
// filesystem; componentize-js: stdio + terminal + filesystem).
const fixtures = [
  { file: "counter_module.wasm", name: "counter", grants: { storage: ["local", "cloud"] } },
  { file: "go_counter_module.wasm", name: "go_counter", grants: {} },
  { file: "ts_counter_module.wasm", name: "ts_counter", grants: { storage: ["local", "app", "cloud"], http: true } },
] as const;

for (const f of fixtures) {
  describe.skipIf(!hasFixture(f.file))(`sandboxed WASI: ${f.file}`, () => {
    test("links against the sandboxed interfaces and runs", async () => {
      process.env[CANARY] = "secret";
      const exitSpy = spyOn(process, "exit");
      try {
        const host = new JsModuleHost({ storage: new MemoryStorageBackend(), onModuleOutput: () => {} });
        await host.prepare(f.name, readFixture(f.file), { name: f.name, ...f.grants } as Any);
        const id = host.instantiate(f.name);
        let state = host.init(id, enc.encode("{}"));
        state = host.dispatch(id, state, { name: "increment", payload: enc.encode("{}") }, []).state ?? state;
        expect(JSON.parse(dec.decode(state)).count).toBe(1);
        expect(exitSpy).not.toHaveBeenCalled();
      } finally {
        exitSpy.mockRestore();
      }
    }, 120_000);
  });
}
