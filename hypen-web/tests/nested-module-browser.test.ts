/**
 * Nested modules through the browser orchestrator (`Hypen` in
 * `@hypen-space/web-engine`) on the REAL browser engine build
 * (`packages/web-engine/wasm-browser`), rendered into a JSDOM document:
 * App -> Wrap -> Inner, each a module with its own `count`, and an action
 * on the innermost one. The server-side counterpart is
 * `nested-module-actions.test.ts`.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";
import { HypenApp } from "../packages/core/src/app";

const WASM_DIR = resolve(import.meta.dir, "../packages/web-engine/wasm-browser");
const hasBrowserEngine = existsSync(resolve(WASM_DIR, "hypen_engine.js")) && existsSync(resolve(WASM_DIR, "hypen_engine_bg.wasm"));
// A private copy of the glue: other test files replace the module at its
// real path with a fake (`mock.module`), which outlives them.
const copyDir = mkdtempSync(join(tmpdir(), "hypen-wasm-browser-"));
if (hasBrowserEngine) {
  for (const file of ["hypen_engine.js", "hypen_engine_bg.wasm", "package.json"]) {
    copyFileSync(resolve(WASM_DIR, file), join(copyDir, file));
  }
}
const engineUrls = {
  jsUrl: join(copyDir, "hypen_engine.js"),
  wasmUrl: pathToFileURL(join(copyDir, "hypen_engine_bg.wasm")).href,
};

const GLOBALS = [
  "window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement",
  "HTMLSelectElement", "Event", "CustomEvent", "MouseEvent", "KeyboardEvent", "MutationObserver", "getComputedStyle",
] as const;

const settle = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe.skipIf(!hasBrowserEngine)("nested modules in the browser orchestrator (wasm-browser)", () => {
  let dom: JSDOM;
  const saved = new Map<string, PropertyDescriptor | undefined>();

  beforeAll(() => {
    dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`, { url: "http://localhost" });
    for (const key of GLOBALS) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
    }
  });

  const mounted: Array<{ unmount(): Promise<void> }> = [];
  afterEach(async () => {
    while (mounted.length) await mounted.pop()!.unmount().catch(() => {});
    dom.window.document.body.innerHTML = "";
  });

  afterAll(async () => {
    rmSync(copyDir, { recursive: true, force: true });
    // The browser engine installed its portable helpers into core; put the
    // suite-wide wasm-node ones (tests/_preload.ts) back. (A query string
    // makes Bun evaluate the module again.)
    const reinstall = "../packages/server/src/install-portable.ts?restore-after-nested-module-browser";
    await import(reinstall);
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  });

  function components() {
    const app = new HypenApp();
    const counter = (name: string, start: number) =>
      app
        .module(name)
        .defineState({ count: start })
        .onAction("increment", ({ state }) => {
          state.count += 1;
        })
        .build();
    return {
      App: { module: counter("App", 1), template: `module App { Column { Text("App: @{state.count}") Wrap() } }` },
      Wrap: { module: counter("Wrap", 10), template: `module Wrap { Column { Text("Wrap: @{state.count}") Inner() } }` },
      Inner: {
        module: counter("Inner", 100),
        template: `module Inner { Column { Text("Inner: @{state.count}") Button { Text("incInner") }.onClick(@actions.increment) } }`,
      },
    };
  }

  const texts = (root: Element): string[] =>
    [...root.querySelectorAll('[data-hypen-type="text"]')].map((el) => el.textContent ?? "");
  const click = (root: Element, label: string): void => {
    const button = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
    if (!button) throw new Error(`no button ${label}`);
    (button as unknown as { click(): void }).click();
  };

  test("Hypen: each module renders its own state, and Inner's action changes only Inner", async () => {
    const { Hypen } = await import("../packages/web-engine/src/hypen");
    const root = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(root);
    const hypen = new Hypen(engineUrls);
    await hypen.init();
    for (const [name, { module, template }] of Object.entries(components())) {
      hypen.registerComponent(name, module, template);
    }
    await hypen.render("App", root as unknown as HTMLElement);
    mounted.push(hypen);
    await settle();
    expect(texts(root)).toEqual(["App: 1", "Wrap: 10", "Inner: 100", "incInner"]);

    click(root, "incInner");
    await settle();
    expect(texts(root)).toEqual(["App: 1", "Wrap: 10", "Inner: 101", "incInner"]);
    click(root, "incInner");
    await settle();
    expect(texts(root)).toEqual(["App: 1", "Wrap: 10", "Inner: 102", "incInner"]);

    const context = hypen.getGlobalContext();
    expect(context.getModule("Inner").getState()).toEqual({ count: 102 });
    expect(context.getModule("Wrap").getState()).toEqual({ count: 10 });
    expect(context.getModule("App").getState()).toEqual({ count: 1 });
  });

  test("renderWithComponents: a named module keeps its `module Name { }` scope", async () => {
    const { renderWithComponents } = await import("../packages/web-engine/src/hypen");
    const root = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(root);
    const hypen = await renderWithComponents(components(), "App", root as unknown as HTMLElement, engineUrls);
    mounted.push(hypen);
    await settle();
    expect(texts(root)).toEqual(["App: 1", "Wrap: 10", "Inner: 100", "incInner"]);
    click(root, "incInner");
    await settle();
    expect(texts(root)).toEqual(["App: 1", "Wrap: 10", "Inner: 101", "incInner"]);
  });

  test("renderWithComponents: unnamed definitions still render from their bare template", async () => {
    const { renderWithComponents } = await import("../packages/web-engine/src/hypen");
    const { app } = await import("../packages/core/src/app");
    const root = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(root);
    const module = app
      .defineState({ count: 5 })
      .onAction("increment", ({ state }) => {
        state.count += 1;
      })
      .build();
    const hypen = await renderWithComponents(
      { Solo: { module, template: `module Solo { Column { Text("Solo: @{state.count}") Button { Text("incSolo") }.onClick(@actions.increment) } }` } },
      "Solo",
      root as unknown as HTMLElement,
      engineUrls
    );
    mounted.push(hypen);
    await settle();
    expect(texts(root)).toEqual(["Solo: 5", "incSolo"]);
    click(root, "incSolo");
    await settle();
    expect(texts(root)).toEqual(["Solo: 6", "incSolo"]);
  });
});
