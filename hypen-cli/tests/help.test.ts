/**
 * `hypen --help` read as a new user: every command and every flag the
 * argument parser accepts is listed, and each command has its own help.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const CLI = join(import.meta.dir, "..", "bin", "hypen.ts");

async function hypen(...given: Array<string | { cwd: string }>): Promise<{ code: number; out: string }> {
  const cwd = given.find((a): a is { cwd: string } => typeof a !== "string")?.cwd;
  const args = given.filter((a): a is string => typeof a === "string");
  const proc = Bun.spawn({
    cmd: ["bun", CLI, ...args],
    cwd,
    env: { ...process.env, HYPEN_NO_ONBOARDING: "1", NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out + err };
}

const COMMANDS = ["init", "dev", "build", "generate", "run", "add", "remove", "modules", "pack", "check", "a11y", "theme", "studio", "test"];

describe("hypen --help", () => {
  test("lists every command, grouped, and every flag the parser accepts", async () => {
    const { code, out } = await hypen("--help");
    expect(code).toBe(0);
    for (const group of ["Commands:", "    Project\n", "    WASM module packages\n", "    Checks and tools\n"]) expect(out).toContain(group);
    for (const command of COMMANDS) expect(out).toMatch(new RegExp(`^\\s{6}${command}\\b`, "m"));
    // The flags are read from the parser's own option table, so a flag
    // added there without a line in the help fails here.
    const source = readFileSync(CLI, "utf8");
    const table = source.slice(source.indexOf("parsed = parseArgs({"), source.indexOf("allowPositionals: true"));
    const flags = [...table.matchAll(/^\s{6}"?([A-Za-z][\w-]*)"?: \{ type:/gm)].map((m) => m[1] as string);
    expect(flags.length).toBeGreaterThan(20);
    // `open` is on by default: its documented form is the negation.
    for (const flag of flags) expect([flag, out.includes(flag === "open" ? "--no-open" : `--${flag}`)]).toEqual([flag, true]);
    for (const negation of ["--no-minify", "--no-open", "--no-build"]) expect(out).toContain(negation);
    // The package commands have examples.
    for (const example of ["hypen add @acme/checkout", "hypen modules", "hypen remove @acme/checkout", "hypen pack", "hypen build --target wasm"]) {
      expect(out).toContain(`$ ${example}`);
    }
  });

  test.each([...COMMANDS, "list"])("hypen %s --help is that command's own help", async (command) => {
    const { code, out } = await hypen(command, "--help");
    expect(code).toBe(0);
    expect(out).toContain(`hypen ${command === "list" ? "modules" : command}`);
    expect(out).toContain("Usage:");
    // Not the general help.
    expect(out).not.toContain("Checks and tools");
  });

  test("the package commands document their flags and show examples", async () => {
    const add = (await hypen("add", "--help")).out;
    for (const flag of ["--yes", "--grant", "--deny", "--only", "--as", "--map"]) expect(add).toContain(flag);
    expect(add).toContain("Examples:");
    const remove = (await hypen("remove", "--help")).out;
    expect(remove).toContain("--uninstall");
    expect(remove).toContain("Examples:");
    const pack = (await hypen("pack", "--help")).out;
    for (const flag of ["--name", "--only", "--outDir", "--no-build"]) expect(pack).toContain(flag);
    expect(pack).toContain("Examples:");
    expect((await hypen("modules", "--help")).out).toContain("Examples:");
    const build = (await hypen("build", "--help")).out;
    for (const text of ["--target", "--keep-temp", "Go is experimental", "hypen-modules.json"]) expect(build).toContain(text);
    expect((await hypen("dev", "--help")).out).toContain("HYPEN_HOSTED_MANIFEST");
  });

  test("errors share one shape: message, context, code, hint", async () => {
    const missing = await hypen("remove");
    expect(missing.code).toBe(1);
    expect(missing.out).toMatch(/^\s+Error: hypen remove needs the package/m);
    expect(missing.out).toMatch(/^\s+code:\s+NOT_INSTALLED$/m);
    expect(missing.out).toMatch(/^\s+Hint: /m);
    const app = mkdtempSync(join(tmpdir(), "hypen-help-"));
    writeFileSync(join(app, "hypen.json"), `{ "entry": "App" }\n`);
    writeFileSync(join(app, "package.json"), `{ "name": "help-app" }\n`);
    const option = await hypen({ cwd: app }, "add", "--", "--registry=http://x.example");
    rmSync(app, { recursive: true, force: true });
    expect(option.code).toBe(1);
    expect(option.out).toMatch(/^\s+Error: .*looks like an option/m);
    expect(option.out).toMatch(/^\s+code:\s+SPEC_NOT_FOUND$/m);
    expect(option.out).toMatch(/^\s+Hint: /m);
  });
});
