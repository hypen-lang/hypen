// The WASI surface a Hypen module may link. A module gets NO ambient
// authority from it, exactly like the native host's empty `WasiCtx` (no
// environment, no arguments, no preopens, no inherited stdio):
//
//   wasi:cli/environment   empty environment, no arguments, no cwd
//   wasi:cli/exit          traps the guest (throws ModuleExit); never the
//                          host process's exit
//   wasi:cli/stdin         a closed stream
//   wasi:cli/stdout|stderr line-buffered, bounded, handed to the host's
//                          `onModuleOutput` hook; dropped when there is none.
//                          Never the host process's stdio.
//   wasi:cli/terminal-*    "not a terminal"
//   wasi:filesystem        an EMPTY filesystem (no preopened directories): a
//                          descriptor can only be reached through a preopen,
//                          so a module has no file access
//   wasi:clocks, wasi:random, wasi:io
//                          @bytecodealliance/preview2-shim (time, randomness
//                          and the stream/poll resource types: no authority)
//   wasi:http              preview2-shim, linked only when the manifest
//                          grants http (see buildImportMap)
//   wasi:sockets           never linked
//
// preview2-shim's own `cli` and `filesystem` are never loaded: on Node/Bun
// they are passthroughs to the host process (process.env, argv, cwd,
// process.exit, fds 0-2, the real filesystem). The toolchains whose runtimes
// import these interfaces unconditionally (Rust std, TinyGo `wasip2`,
// componentize-js) still link and run.
//
// Keep the shim version aligned with jco-transpile's (its bindings are
// written against this shim generation). Loaded lazily (first prepare()), so
// hosts that only use registerPrepared() never load the shim — its Node build
// starts an I/O worker thread on import. The cached value is a set of
// immutable module namespaces, not host state.

/** Which of a module's output streams a line came from. */
export type ModuleOutputStream = "stdout" | "stderr";

/**
 * Receives what a module writes to its WASI stdout / stderr, one line at a
 * time (without the line terminator), each at most
 * {@link MAX_MODULE_OUTPUT_LINE} characters.
 */
export type ModuleOutputSink = (stream: ModuleOutputStream, line: string) => void;

/** Longest line handed to a {@link ModuleOutputSink}; the rest of a longer line is cut. */
export const MAX_MODULE_OUTPUT_LINE = 8192;

/**
 * Thrown into a module that calls `wasi:cli/exit`: the guest call in
 * progress ends as a trap and the component instance is dead, as after any
 * trap. The host process is never exited.
 */
export class ModuleExit extends Error {
  /** The status the module asked to exit with. */
  readonly code: number;
  constructor(code: number) {
    super(`module called wasi:cli/exit (status ${code}); a hosted module cannot exit its host`);
    this.name = "ModuleExit";
    this.code = code;
  }
}

/** The WASI interfaces a module is linked against (see the header of this file). */
export interface WasiImports {
  /** Always-linked interfaces with no per-module state (clocks, io, random, the empty filesystem). */
  base: Record<string, unknown>;
  /**
   * `wasi:cli/*` for one module: nothing of the host process in it. `sink`
   * receives the module's stdout / stderr lines; without one they are dropped.
   */
  cli(sink?: ModuleOutputSink): Record<string, unknown>;
  /** wasi:http/* — linked only for `http: true` manifests. */
  http: Record<string, unknown>;
}

let cached: Promise<WasiImports> | null = null;

/**
 * `wasi:filesystem/{preopens,types}` with nothing in it. `getDirectories()`
 * is empty and a descriptor can only be reached through a preopen, so the
 * resource classes exist only for jco's bindings to link against.
 */
export function emptyFilesystem(): Record<string, unknown> {
  class Descriptor {}
  class DirectoryEntryStream {}
  return {
    "wasi:filesystem/preopens": { getDirectories: (): [] => [] },
    "wasi:filesystem/types": {
      Descriptor,
      DirectoryEntryStream,
      // `option<error-code>`: an io error never comes from this filesystem.
      filesystemErrorCode: (): undefined => undefined,
    },
  };
}

type Ns = Record<string, unknown>;
type Ctor = new () => object;

const symbolDispose: symbol = (Symbol as { dispose?: symbol }).dispose ?? Symbol.for("dispose");
const closed = (): never => {
  throw { tag: "closed" };
};

/**
 * The sandboxed `wasi:cli/*` interfaces. The stream resources subclass the
 * linked `wasi:io/streams` classes (the bindings check `instanceof`) and
 * override every method, so nothing of the shim's own stream machinery — on
 * Node a worker bound to the process's fds — is reached.
 */
export function sandboxedCli(io: Ns, clocks: Ns, sink?: ModuleOutputSink): Record<string, unknown> {
  const { InputStream, OutputStream } = io.streams as { InputStream: Ctor; OutputStream: Ctor };
  // An always-ready pollable of the linked `wasi:io/poll` type.
  const ready = (): unknown =>
    (clocks.monotonicClock as { subscribeDuration(d: bigint): unknown }).subscribeDuration(0n);

  class ClosedInput extends InputStream {
    read(): never {
      return closed();
    }
    blockingRead(): never {
      return closed();
    }
    skip(): never {
      return closed();
    }
    blockingSkip(): never {
      return closed();
    }
    subscribe(): unknown {
      return ready();
    }
    [symbolDispose](): void {}
  }

  class LineOutput extends OutputStream {
    #stream: ModuleOutputStream;
    #decoder = new TextDecoder();
    #pending = "";
    /** The rest of the current line is past the cap: skip to the next terminator. */
    #cut = false;
    constructor(stream: ModuleOutputStream) {
      super();
      this.#stream = stream;
    }
    #emit(line: string): void {
      if (!sink) return;
      try {
        sink(this.#stream, line.endsWith("\r") ? line.slice(0, -1) : line);
      } catch {
        // A throwing log hook must not become a guest-visible error.
      }
    }
    #take(text: string): void {
      let rest = text;
      for (;;) {
        const nl = rest.indexOf("\n");
        const piece = nl === -1 ? rest : rest.slice(0, nl);
        if (!this.#cut) {
          this.#pending += piece.slice(0, MAX_MODULE_OUTPUT_LINE - this.#pending.length);
          if (this.#pending.length >= MAX_MODULE_OUTPUT_LINE && nl === -1) {
            this.#emit(this.#pending);
            this.#pending = "";
            this.#cut = true;
          }
        }
        if (nl === -1) return;
        if (!this.#cut) this.#emit(this.#pending);
        this.#pending = "";
        this.#cut = false;
        rest = rest.slice(nl + 1);
      }
    }
    /** Hand over a partial last line. */
    end(): void {
      if (this.#pending) this.#emit(this.#pending);
      this.#pending = "";
    }
    checkWrite(): bigint {
      return 1_000_000n;
    }
    write(buf: Uint8Array): void {
      if (!sink) return;
      this.#take(this.#decoder.decode(buf, { stream: true }));
    }
    blockingWriteAndFlush(buf: Uint8Array): void {
      this.write(buf);
    }
    flush(): void {}
    blockingFlush(): void {}
    writeZeroes(): void {}
    blockingWriteZeroesAndFlush(): void {}
    splice(): never {
      return closed();
    }
    blockingSplice(): never {
      return closed();
    }
    subscribe(): unknown {
      return ready();
    }
    // The one stream is handed out on every get-stdout: dropping a handle
    // ends a write, not the stream.
    [symbolDispose](): void {
      this.end();
    }
  }

  class TerminalInput {}
  class TerminalOutput {}
  const stdin = new ClosedInput();
  const stdout = new LineOutput("stdout");
  const stderr = new LineOutput("stderr");
  const exit = (code: number): never => {
    // Whatever the module had buffered is its last words.
    stdout.end();
    stderr.end();
    throw new ModuleExit(code);
  };
  return {
    "wasi:cli/environment": {
      getEnvironment: (): [] => [],
      getArguments: (): [] => [],
      initialCwd: (): undefined => undefined,
    },
    "wasi:cli/exit": {
      exit: (status: { tag?: string } | undefined): never => exit(status?.tag === "err" ? 1 : 0),
      exitWithCode: (code: number): never => exit(code),
    },
    "wasi:cli/stdin": { getStdin: (): unknown => stdin },
    "wasi:cli/stdout": { getStdout: (): unknown => stdout },
    "wasi:cli/stderr": { getStderr: (): unknown => stderr },
    "wasi:cli/terminal-input": { TerminalInput },
    "wasi:cli/terminal-output": { TerminalOutput },
    // `option<terminal-*>`: none of the streams is a terminal.
    "wasi:cli/terminal-stdin": { getTerminalStdin: (): undefined => undefined },
    "wasi:cli/terminal-stdout": { getTerminalStdout: (): undefined => undefined },
    "wasi:cli/terminal-stderr": { getTerminalStderr: (): undefined => undefined },
  };
}

/** Load the shim-backed interfaces once (lazily: the shim starts a worker on Node). */
export function loadWasiImports(): Promise<WasiImports> {
  cached ??= (async () => {
    const [io, clocks, random, http] = (await Promise.all([
      import("@bytecodealliance/preview2-shim/io"),
      import("@bytecodealliance/preview2-shim/clocks"),
      import("@bytecodealliance/preview2-shim/random"),
      import("@bytecodealliance/preview2-shim/http"),
    ])) as unknown as [Ns, Ns, Ns, Ns];
    const base: Record<string, unknown> = {
      "wasi:clocks/monotonic-clock": clocks.monotonicClock,
      "wasi:clocks/wall-clock": clocks.wallClock,
      "wasi:io/error": io.error,
      "wasi:io/poll": io.poll,
      "wasi:io/streams": io.streams,
      "wasi:random/random": random.random,
      "wasi:random/insecure": random.insecure,
      "wasi:random/insecure-seed": random.insecureSeed,
      ...emptyFilesystem(),
    };
    const httpMap: Record<string, unknown> = {
      "wasi:http/types": http.types,
      "wasi:http/outgoing-handler": http.outgoingHandler,
    };
    for (const [k, v] of Object.entries({ ...base, ...httpMap })) {
      if (v === undefined) throw new Error(`preview2-shim does not export ${k}`);
    }
    return { base, http: httpMap, cli: (sink) => sandboxedCli(io, clocks, sink) };
  })();
  cached.catch(() => {
    cached = null; // allow retry after a failed load
  });
  return cached;
}
