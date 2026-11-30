/**
 * Process-level coverage of the CLI: the things a child process can do and an
 * in-process call to `main()` cannot.
 *
 * `tests/cli.test.ts` drives `main(argv, deps)` directly — 600-odd tests' worth — but it
 * never exercises the invoked-as-script guard, the argv slicing, or the `process.exit`
 * wiring, and it cannot: those only run when the file is the entry point of a real Node
 * process. This file spawns one.
 *
 * What it therefore runs is `dist/cli.js`, and that is a constraint rather than a subject:
 * `node src/cli.ts` does not start (`ERR_MODULE_NOT_FOUND` — Node does not map a `./x.js`
 * specifier onto `x.ts`), so the built file is the only spawnable form of this program.
 * `pnpm test` builds it first, through `pretest`.
 *
 * The guard compares `import.meta.url` against `process.argv[1]`. Node resolves the main
 * module through `realpath` unless `--preserve-symlinks-main` is given, so a naive
 * `pathToFileURL(process.argv[1]).href` comparison is false when the CLI is invoked through
 * npm's symlink: `main()` never runs and the process exits 0 with no output. Every
 * assertion below that requires *non-empty* stdout exists to catch exactly that.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
/** What `package.json` `bin.mediagen` points at. */
const entry = path.join(repoRoot, "dist", "cli.js");

const SPAWN_TIMEOUT_MS = 30_000;
const isWindows = process.platform === "win32";

/** Fails with the child's own diagnostics instead of a bare `null` status. */
function expectRan(result: SpawnSyncReturns<string>): void {
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `expected exit 0, got ${String(result.status)} (signal ${String(result.signal)})\n` +
        `stdout: ${JSON.stringify(result.stdout)}\nstderr: ${JSON.stringify(result.stderr)}`,
    );
  }
}

let tempDir: string;
let configDir: string;
/** The bin an install would put in `.bin`, per platform. */
let bin: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  if (!fs.existsSync(entry)) {
    throw new Error(
      `${entry} is missing — run \`pnpm run build\` (or \`pnpm test\`, whose pretest builds)`,
    );
  }

  // realpath so the expected config path matches even where /tmp is itself a link.
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mediagen-process-")));
  configDir = path.join(tempDir, "config");
  fs.mkdirSync(configDir, { recursive: true });

  bin = path.join(tempDir, "bin", isWindows ? "mediagen.cmd" : "mediagen");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  if (isWindows) {
    // What npm writes on Windows: a .cmd shim whose target is relative to the shim itself.
    // Across drives there is no relative path — GitHub's windows runners check the repo out
    // on D: with TEMP on C: — and npm never meets that case, because node_modules always
    // sits beside the package. Absolute then, relative whenever it exists.
    const hop = path.relative(path.dirname(bin), entry);
    const target = path.isAbsolute(hop) ? hop : `%~dp0${hop.split(path.sep).join("\\")}`;
    fs.writeFileSync(bin, `@node "${target}" %*\r\n`);
  } else {
    // What npm writes on POSIX: a symlink to the file `bin.mediagen` names.
    fs.symlinkSync(entry, bin);
  }

  env = {
    ...process.env,
    MEDIAGEN_CLI_CONFIG_DIR: configDir,
    MEDIAGEN_CLI_STATE_DIR: path.join(tempDir, "state"),
  };
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_STATE_HOME;
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/**
 * Runs the bin the way an installer's launcher does.
 *
 * POSIX: `node <bin>` — argv[1] is still the symlink, so the realpath guard sees exactly
 * what `npm i -g` hands it. Not `./bin` with no interpreter: whether the file is executable
 * is the packer's and the installer's business (`pnpm pack` marks a `bin` target 0755,
 * npm chmods the linked target, pnpm's `.bin` entry is a shim that names `node`), so
 * asserting it here would be asserting pnpm.
 * Windows: cmd.exe runs the `.cmd` shim npm writes, whose target is `%~dp0`-relative. That
 * covers argv handling and exit codes on Windows; it cannot cover the realpath guard,
 * which needs a symlink in the path.
 */
function runBin(args: string[]): SpawnSyncReturns<string> {
  if (isWindows) {
    return spawnSync(bin, args, {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
      shell: true,
    });
  }
  return spawnSync(process.execPath, [bin, ...args], {
    env,
    encoding: "utf8",
    timeout: SPAWN_TIMEOUT_MS,
  });
}

describe("the CLI as an installed process", () => {
  it("runs the command through the bin, and prints something", () => {
    const result = runBin(["config", "path"]);

    expectRan(result);
    // The non-empty assertion is the whole point: exit 0 with no output is the bug.
    expect(result.stdout.trim().length).toBeGreaterThan(0);
    expect(result.stdout.trim()).toBe(path.join(configDir, "config.toml"));
    expect(result.stderr).toBe("");
  });

  it("propagates a non-zero exit code through the bin", () => {
    const result = runBin(["image", "edit", "x"]);

    // `image edit` without `--image` is a usage error: exit 2, message on stderr.
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toMatch(/--image/);
  });

  it("reads the version from the package.json beside the build", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      version: string;
    };

    // This is the one assertion that proves the built artifact can still reach
    // `../package.json` from wherever `tsc` put it.
    const result = runBin(["--version"]);

    expectRan(result);
    expect(result.stdout.trim()).toBe(pkg.version);
    expect(result.stderr).toBe("");
  });

  it("does nothing when imported instead of run", async () => {
    // `node -e` leaves `process.argv[1]` undefined, and the import is not the main module
    // either: both must keep `main()` from running (this is what makes the in-process
    // suite in cli.test.ts safe).
    const script =
      `const m = await import(${JSON.stringify(pathToFileURL(entry).href)});` +
      `if (typeof m.main !== "function") throw new Error("main is not exported");` +
      `console.log("imported-without-running");`;

    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    expectRan(result);
    expect(result.stdout.trim()).toBe("imported-without-running");
    expect(result.stdout).not.toContain("config.toml");
    expect(result.stdout).not.toContain("Usage: mediagen");
  });
});
