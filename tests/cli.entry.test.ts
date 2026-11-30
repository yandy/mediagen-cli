/**
 * Regression coverage for the *packaged* entry point: `dist/cli.js` as npm
 * installs it, reached through the symlink that `bin.mediagen` creates.
 *
 * `tests/cli.test.ts` drives `main()` in-process, which never executes the shebang,
 * the invoked-as-script guard, the argv slicing or the `process.exit` wiring. This
 * file spawns real child processes against the real build artifact so those four
 * lines are covered too. It lives in its own file so the fast in-process suite
 * stays fast (this one builds once and forks a process per test).
 *
 * The guard compares `import.meta.url` against `process.argv[1]`. Node resolves the
 * main module through `realpath` unless `--preserve-symlinks-main` is given, so a
 * naive `pathToFileURL(process.argv[1]).href` comparison is false when the CLI is
 * invoked through npm's symlink: `main()` never runs and the process exits 0 with
 * no output. Every assertion below that requires *non-empty* stdout exists to catch
 * exactly that failure mode.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
/** What `package.json` `bin.mediagen` points at, i.e. the file npm symlinks into `.bin`. */
const entry = path.join(repoRoot, "dist", "cli.js");

const SPAWN_TIMEOUT_MS = 30_000;
const BUILD_TIMEOUT_MS = 180_000;

/**
 * Asserts against the real build artifact rather than the source run directly,
 * because the artifact is what ships: the shebang and the exec bit only exist there.
 * Builds on every run rather than watching mtimes: the inputs are `src/`, the two
 * tsconfigs, `package.json` and `scripts/build.mjs`, and a stale `dist/` that still looks
 * newer than `src/` would silently test the previous build. `tsc` on 19 files is cheap.
 * Same entry point as `package.json`'s `build` script, spawned by path so the test does
 * not depend on a package manager being on PATH.
 */
function ensureBuilt(): void {
  const buildScript = path.join(repoRoot, "scripts", "build.mjs");
  const result = spawnSync(process.execPath, [buildScript], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: BUILD_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    throw new Error(
      `scripts/build.mjs failed (status ${String(result.status)}):\n${result.stderr ?? ""}\n${result.stdout ?? ""}`,
    );
  }
}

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
/** A symlink to `entry`, standing in for the `mediagen` binary npm creates. */
let link: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  ensureBuilt();
}, BUILD_TIMEOUT_MS + 5_000);

beforeEach(() => {
  // realpath so the expected config path matches even where /tmp is itself a link.
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mediagen-entry-")));
  configDir = path.join(tempDir, "config");
  fs.mkdirSync(configDir, { recursive: true });

  link = path.join(tempDir, "bin", "mediagen");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(entry, link);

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

describe("packaged entry point", () => {
  it("runs the command when invoked through a symlink, and prints something", () => {
    const result = spawnSync(process.execPath, [link, "config", "path"], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    expectRan(result);
    // The non-empty assertion is the whole point: exit 0 with no output is the bug.
    expect(result.stdout.trim().length).toBeGreaterThan(0);
    expect(result.stdout.trim()).toBe(path.join(configDir, "config.toml"));
    expect(result.stderr).toBe("");
  });

  it("runs the command when invoked by its real path, and prints something", () => {
    const result = spawnSync(process.execPath, [entry, "config", "path"], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    expectRan(result);
    expect(result.stdout.trim().length).toBeGreaterThan(0);
    expect(result.stdout.trim()).toBe(path.join(configDir, "config.toml"));
    expect(result.stderr).toBe("");
  });

  it("propagates a non-zero exit code through the symlink", () => {
    const result = spawnSync(process.execPath, [link, "image", "edit", "x"], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    // `image edit` without `--image` is a usage error: exit 2, message on stderr.
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stdout.trim()).toBe("");
    expect(result.stderr).toMatch(/--image/);
  });

  it("is executable through the shebang, as an installed bin", () => {
    expect(fs.readFileSync(entry, "utf8").startsWith("#!/usr/bin/env node")).toBe(true);
    expect(fs.statSync(entry).mode & 0o111).not.toBe(0);

    // No `node` prefix: the kernel resolves the shebang, exactly like `mediagen config path`.
    const result = spawnSync(link, ["config", "path"], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    expectRan(result);
    expect(result.stdout.trim().length).toBeGreaterThan(0);
    expect(result.stdout.trim()).toBe(path.join(configDir, "config.toml"));
  });

  it("does nothing when imported instead of run", async () => {
    // `node -e` leaves `process.argv[1]` undefined, and the import is not the main
    // module either: both must keep `main()` from running (this is what makes the
    // in-process suite in cli.test.ts safe).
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

  it("reports the packaged version through the symlink", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      version: string;
    };

    // The version lives in the package.json that sits beside dist/cli.js: this is the
    // one assertion that proves the built artifact can still reach it after the build.
    const result = spawnSync(process.execPath, [link, "--version"], {
      env,
      encoding: "utf8",
      timeout: SPAWN_TIMEOUT_MS,
    });

    expectRan(result);
    expect(result.stdout.trim()).toBe(pkg.version);
    expect(result.stderr).toBe("");
  });

  it("is the file package.json publishes as the mediagen binary", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    ) as { bin: Record<string, string> };

    expect(pkg.bin.mediagen).toBe("./dist/cli.js");
    expect(path.resolve(repoRoot, pkg.bin.mediagen)).toBe(entry);
  });
});

describe("published tarball", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    files?: string[];
  };

  // `mediagen skills install` copies the skill out of the installed package, so the
  // skill must travel in the tarball: a `files` array that drops `skills/` ships a
  // package whose install command has nothing to copy. CI greps the packed tarball
  // for the same file; this is the offline half of that check.
  it("ships the bundled skill that `mediagen skills install` copies", () => {
    const skill = path.join(repoRoot, "skills", "mediagen", "SKILL.md");

    expect(pkg.files).toContain("skills");
    expect(fs.existsSync(skill)).toBe(true);
    expect(fs.readFileSync(skill, "utf8")).toContain("name: mediagen");
  });
});
