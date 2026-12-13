/**
 * `hypen add` against hostile or awkward input: archives built to hurt the
 * machine, specs built to become package-manager options, a manifest whose
 * name is a path, hypen.json files that are not what a formatter would
 * write, and files that change under a command while it waits for an answer.
 *
 * Toolchain-free: components are the committed engine fixtures.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gzipSync } from "zlib";
import {
  BuildError,
  PACKAGE_MANIFEST_FILE,
  addCommand,
  addPackage,
  classifySpec,
  extractTarball,
  parseWasmConfig,
  removeJsonPath,
  removePackage,
  scriptedPrompter,
  setJsonPath,
  tarballOf,
} from "../src/build-wasm";
import { extractionDirName } from "../src/modules/add";
import { isYarnBerry, removeCommand } from "../src/modules/pm";
import { TARBALL_LIMITS } from "../src/modules/tar";
import { countersPackage, haveFixtures, write, writeApp, writePackage } from "./helpers/module-package";

const skip = !haveFixtures("counter_module.wasm", "mirror_module.wasm");

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hypen-hardening-"));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
const fresh = (tag: string): string => {
  const dir = join(root, `${tag}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const silent = () => scriptedPrompter([], false);

async function failure(run: () => unknown): Promise<BuildError> {
  try {
    await run();
  } catch (err) {
    if (err instanceof BuildError) return err;
    throw err;
  }
  throw new Error("expected a BuildError");
}

/** A tarball of the counters package, its manifest patched by `edit`. */
function packageTarball(dir: string, edit: (manifest: Record<string, unknown>) => void = () => {}): string {
  const src = fresh("tar-src");
  writePackage(src, countersPackage({ npm: true }));
  const manifestFile = join(src, PACKAGE_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  edit(manifest);
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const files = readdirSync(src).map((f) => ({ path: `package/${f}`, data: new Uint8Array(readFileSync(join(src, f))) }));
  const path = join(dir, "pkg.tgz");
  writeFileSync(path, tarballOf(files));
  return path;
}

describe("tarballs: bounded", () => {
  test("a gzip bomb is refused at the cap, not inflated", async () => {
    const dir = fresh("bomb");
    // ~0.5 MB on disk, well past the unpacked cap once inflated.
    const chunk = gzipSync(new Uint8Array(64 * 1024 * 1024));
    const members = Math.ceil(TARBALL_LIMITS.unpackedBytes / (64 * 1024 * 1024)) + 1;
    const bomb = join(dir, "bomb.tgz");
    // gzip members concatenate into one stream.
    writeFileSync(bomb, Buffer.concat(Array.from({ length: members }, () => chunk)));
    const err = await failure(() => extractTarball(bomb, join(dir, "out")));
    expect(err.code).toBe("TARBALL_UNSAFE");
    expect(err.message).toContain("unpacks to more than");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  test("an archive of very many entries is refused before anything is written", async () => {
    const dir = fresh("many");
    const path = join(dir, "many.tgz");
    writeFileSync(
      path,
      tarballOf(Array.from({ length: TARBALL_LIMITS.entries + 1 }, (_, i) => ({ path: `package/f${i}`, data: "" })))
    );
    const err = await failure(() => extractTarball(path, join(dir, "out")));
    expect(err.code).toBe("TARBALL_UNSAFE");
    expect(err.message).toContain("entries");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  test("device files, FIFOs and hard links are refused", async () => {
    const dir = fresh("special");
    for (const type of ["1", "3", "4", "6"]) {
      const path = join(dir, `t${type}.tgz`);
      writeFileSync(path, tarballOf([{ path: "package/x", data: "", type: type as "1", link: "/etc/passwd" }]));
      expect(await failure(() => extractTarball(path, join(dir, `out${type}`)))).toMatchObject({ code: "TARBALL_UNSAFE" });
      expect(existsSync(join(dir, `out${type}`))).toBe(false);
    }
  });

  test("a file entry that is also another entry's directory is a clean error with nothing left behind", async () => {
    const dir = fresh("clash");
    const path = join(dir, "clash.tgz");
    writeFileSync(path, tarballOf([{ path: "package/a", data: "file" }, { path: "package/a/b", data: "child" }]));
    const err = await failure(() => extractTarball(path, join(dir, "out")));
    expect(err.code).toBe("TARBALL_INVALID");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
});

describe.skipIf(skip)("tarballs: the package's name is untrusted", () => {
  test('a manifest named ".." cannot make the extraction replace the project', async () => {
    const app = fresh("dotdot");
    writeApp(app);
    write(join(app, "precious.txt"), "do not delete");
    for (const name of ["..", ".", "../..", "@/", "./-"]) {
      const tgz = packageTarball(app, (m) => void (m.name = name));
      const err = await failure(() => addPackage({ projectDir: app, spec: tgz, yes: true, prompter: silent() }));
      expect(["MANIFEST_INVALID", "TARBALL_UNSAFE"]).toContain(err.code);
      expect(readFileSync(join(app, "precious.txt"), "utf8")).toBe("do not delete");
      expect(existsSync(join(app, "hypen.json"))).toBe(true);
      // No scratch directory is left behind.
      expect(readdirSync(join(app, "hypen_modules"))).toEqual([]);
    }
  });

  test("the directory is one plain segment under hypen_modules/", () => {
    expect(extractionDirName("@acme/checkout")).toBe("acme-checkout");
    expect(extractionDirName("..hidden")).toBe("hidden");
    expect(extractionDirName("a/../../b")).toBe("a-..-..-b");
    expect(extractionDirName(".extract-x/..")).toBe("extract-x");
    expect(() => extractionDirName("..")).toThrow(BuildError);
    expect(() => extractionDirName("///")).toThrow(BuildError);
    for (const name of ["@acme/checkout", "..hidden", "a/../../b", "x\\..\\y", "C:\\evil"]) {
      const segment = extractionDirName(name);
      expect(segment).not.toMatch(/[\\/]/);
      expect(segment.startsWith(".")).toBe(false);
    }
  });
});

describe("specs: never an option, never a shell", () => {
  const config = parseWasmConfig(undefined);

  test("an option-like spec is refused before any package manager runs", async () => {
    const dir = fresh("optspec");
    for (const spec of ["--registry=http://evil.example", "-g", "--", "-"]) {
      const err = await failure(() => classifySpec(spec, dir, config));
      expect(err.code).toBe("SPEC_NOT_FOUND");
      expect(err.message).toContain("looks like an option");
    }
    // The command builder refuses too, whatever calls it.
    for (const pm of ["bun", "npm", "pnpm", "yarn"] as const) {
      expect(() => addCommand(pm, "--ignore-scripts=false", dir)).toThrow(BuildError);
      expect(() => addCommand(pm, "left-pad --registry=http://evil.example", dir)).toThrow(BuildError);
      expect(() => removeCommand(pm, "--global")).toThrow(BuildError);
    }
  });

  test("shell metacharacters stay one literal argument", () => {
    const dir = fresh("meta");
    const spec = "left-pad;touch${IFS}pwned";
    // Not a path that exists → an npm spec, passed as ONE argv element.
    expect(classifySpec(spec, dir, config)).toEqual({ kind: "npm", spec });
    const command = addCommand("npm", spec, dir);
    expect(command[command.length - 1]).toBe(spec);
    expect(command.filter((a) => a === spec)).toHaveLength(1);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });

  test("whitespace: a path that exists is a path; anything else is not an npm spec", async () => {
    const dir = fresh("space");
    mkdirSync(join(dir, "my modules/checkout ü"), { recursive: true });
    expect(classifySpec("./my modules/checkout ü", dir, config)).toEqual({ kind: "dir", path: join(dir, "my modules/checkout ü") });
    expect(await failure(() => classifySpec("left-pad --save", dir, config))).toMatchObject({ code: "SPEC_NOT_FOUND" });
    expect(await failure(() => classifySpec("a\nb", dir, config))).toMatchObject({ code: "SPEC_NOT_FOUND" });
  });

  test("every package manager is told not to run lifecycle scripts", () => {
    const dir = fresh("pm");
    expect(addCommand("bun", "x", dir)).toContain("--ignore-scripts");
    expect(addCommand("npm", "x", dir)).toContain("--ignore-scripts");
    expect(addCommand("pnpm", "x", dir)).toContain("--ignore-scripts");
    expect(addCommand("yarn", "x", dir)).toContain("--ignore-scripts"); // classic
  });

  test("yarn berry is recognised by packageManager, .yarnrc.yml or the lockfile format", () => {
    const classic = fresh("yarn1");
    write(join(classic, "package.json"), JSON.stringify({ packageManager: "yarn@1.22.22" }));
    write(join(classic, ".yarnrc.yml"), ""); // a stray file does not outrank the declared version
    expect(isYarnBerry(classic)).toBe(false);
    expect(addCommand("yarn", "x", classic)).toContain("--ignore-scripts");

    const declared = fresh("yarn4");
    write(join(declared, "package.json"), JSON.stringify({ packageManager: "yarn@4.5.0" }));
    expect(addCommand("yarn", "x", declared)).toEqual(["yarn", "add", "--mode=skip-build", "x"]);

    const byLock = fresh("yarn-lock");
    write(join(byLock, "yarn.lock"), `# This file is generated by running "yarn install"\n\n__metadata:\n  version: 8\n`);
    expect(isYarnBerry(byLock)).toBe(true);

    const classicLock = fresh("yarn-lock1");
    write(join(classicLock, "yarn.lock"), `# yarn lockfile v1\n\n`);
    expect(isYarnBerry(classicLock)).toBe(false);
  });
});

describe("hypen.json as text", () => {
  test("a key written twice: the edit lands on the one the loader reads (the last)", () => {
    const text = `{\n  "wasm": { "packages": { "old": {} } },\n  "entry": "App",\n  "wasm": {\n    "language": "ts"\n  }\n}\n`;
    const out = setJsonPath(text, ["wasm", "packages", "./p"], { grants: {} });
    expect(JSON.parse(out).wasm).toEqual({ language: "ts", packages: { "./p": { grants: {} } } });
    expect(removeJsonPath(out, ["wasm", "packages", "./p"], 1)).toBe(text);
  });

  test("CRLF files stay CRLF, and add → remove is byte-identical", () => {
    const text = `{\r\n  "components": "./src/components",\r\n  "entry": "App"\r\n}\r\n`;
    const out = setJsonPath(text, ["wasm", "packages", "@acme/x"], { only: ["A"], grants: { A: { reads: ["B"] } } });
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(JSON.parse(out).wasm.packages["@acme/x"].grants.A.reads).toEqual(["B"]);
    expect(removeJsonPath(out, ["wasm", "packages", "@acme/x"], 0)).toBe(text);
  });

  test("tabs, no trailing newline, and a `__proto__` key survive an edit", () => {
    const text = `{\n\t"entry": "App",\n\t"__proto__": { "x": 1 }\n}`;
    const out = setJsonPath(text, ["wasm", "packages", "__proto__"], {});
    expect(out).toContain(`\t"wasm": {\n\t\t"packages": {\n\t\t\t"__proto__": {}`);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(removeJsonPath(out, ["wasm", "packages", "__proto__"], 0)).toBe(text);
  });
});

describe.skipIf(skip)("files that change while a command waits", () => {
  function app(tag: string): string {
    const dir = fresh(tag);
    writeApp(dir, `Mirror {}`);
    writePackage(join(dir, "vendor/counters"), countersPackage());
    return dir;
  }

  test("hypen.json edited during the consent prompt is not overwritten", async () => {
    const dir = app("race");
    const file = join(dir, "hypen.json");
    const edited = readFileSync(file, "utf8").replace(`"port": 3000`, `"port": 4321`);
    const prompter = scriptedPrompter(["a"]);
    const ask = prompter.ask.bind(prompter);
    // The user saves the file in their editor while the question is open.
    prompter.ask = (question) => {
      writeFileSync(file, edited);
      return ask(question);
    };
    const err = await failure(() => addPackage({ projectDir: dir, spec: "./vendor/counters", prompter }));
    expect(err.code).toBe("CONFIG_CHANGED");
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect(existsSync(join(dir, "hypen.lock.json"))).toBe(false);
    // Running it again starts from the file as it is now.
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ port: 4321, wasm: { packages: { "./vendor/counters": {} } } });
  });

  test("add → remove leaves hypen.json byte-identical and no lock file", async () => {
    const dir = app("roundtrip");
    const file = join(dir, "hypen.json");
    const before = readFileSync(file, "utf8");
    await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, prompter: silent() });
    expect(readFileSync(file, "utf8")).not.toBe(before);
    await removePackage({ projectDir: dir, target: "./vendor/counters", prompter: silent() });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(join(dir, "hypen.lock.json"))).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe.skipIf(skip)("consent: nothing by default", () => {
  function app(tag: string): string {
    const dir = fresh(tag);
    writeApp(dir, `Mirror {}`);
    writePackage(join(dir, "vendor/counters"), countersPackage());
    return dir;
  }

  test("pressing Enter (or input ending) grants nothing and writes nothing", async () => {
    const dir = app("enter");
    const before = readFileSync(join(dir, "hypen.json"), "utf8");
    for (const answer of ["", "   ", "y", "yes"]) {
      const err = await failure(() => addPackage({ projectDir: dir, spec: "./vendor/counters", prompter: scriptedPrompter([answer]) }));
      expect(err.code).toBe("CANCELLED");
    }
    expect(readFileSync(join(dir, "hypen.json"), "utf8")).toBe(before);
    expect(existsSync(join(dir, "hypen.lock.json"))).toBe(false);
  });

  test("per-capability: Enter on each question withholds it", async () => {
    const dir = app("percap");
    const result = await addPackage({ projectDir: dir, spec: "./vendor/counters", prompter: scriptedPrompter(["c", "", "", "", ""]) }).catch(
      (err: unknown) => err
    );
    // Either every capability is withheld, or the package cannot start
    // without one of them — never a grant.
    if (result instanceof BuildError) expect(result.code).toBe("UNGRANTED_IMPORT");
    else expect((result as { granted: unknown[] }).granted).toEqual([]);
  });

  test("--deny beats --yes, and a non-interactive run never asks", async () => {
    const dir = app("deny");
    const prompter = silent();
    const result = await addPackage({ projectDir: dir, spec: "./vendor/counters", yes: true, deny: ["all"], prompter }).catch((err: unknown) => err);
    if (result instanceof BuildError) expect(result.code).toBe("UNGRANTED_IMPORT");
    else expect((result as { granted: unknown[] }).granted).toEqual([]);
    expect(prompter.screen.join("\n")).not.toContain("Grant:");

    const undecided = await failure(() => addPackage({ projectDir: app("ci"), spec: "./vendor/counters", prompter: silent() }));
    expect(undecided.code).toBe("CONSENT_REQUIRED");
  });
});
