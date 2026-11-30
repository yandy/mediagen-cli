import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const entry = path.join("dist", "cli.js");
/**
 * `tsc` over 19 files, once or twice per test. Generous but finite: the suite must not
 * hang on a build that never returns.
 */
const BUILD_TIMEOUT_MS = 180_000;

/**
 * A throwaway copy of the build's inputs: `src/`, `package.json`, both tsconfigs, the
 * script itself, and a link to the real `node_modules` (the compiler and `@types/node`
 * are all it needs).
 *
 * Every test builds here rather than in the checkout. `tests/cli.entry.test.ts` builds
 * and spends `dist/` of the real repository, and the two files run in parallel workers;
 * a build script test that deleted the shared `dist/` would pull it out from under the
 * entry test's child processes. Isolation also makes the "no compiler" case a matter of
 * not creating the link, instead of breaking a real install.
 */
function makeWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mediagen-build-"));
  fs.cpSync(path.join(repoRoot, "src"), path.join(root, "src"), { recursive: true });
  // `package.json` carries `"type": "module"`, which is what makes `tsc` emit ESM
  // here; without it every `import.meta` in the sources is a CommonJS error.
  for (const file of ["package.json", "tsconfig.json", "tsconfig.build.json"]) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync(
    path.join(repoRoot, "scripts", "build.mjs"),
    path.join(root, "scripts", "build.mjs"),
  );
  fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(root, "node_modules"), "dir");
  return root;
}

function runBuild(workspace: string, cwd = workspace) {
  return spawnSync(process.execPath, [path.join(workspace, "scripts", "build.mjs")], {
    cwd,
    encoding: "utf8",
    timeout: BUILD_TIMEOUT_MS,
  });
}

const workspaces: string[] = [];
function workspace(): string {
  const root = makeWorkspace();
  workspaces.push(root);
  return root;
}

afterAll(() => {
  for (const root of workspaces) fs.rmSync(root, { recursive: true, force: true });
});

describe("the build script", () => {
  it("creates dist/ when nothing has been built yet", () => {
    const root = workspace();

    const result = runBuild(root);

    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(root, entry))).toBe(true);
  });

  it("removes what an earlier build left behind", () => {
    const root = workspace();
    // A tree, not a bundle: the api/ subdirectory is what proves the difference, so a
    // leftover inside it is the case a `--clean`-less build would ship.
    const stale = path.join(root, "dist", "api", "stale.js");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "// left over from a previous build\n");

    const result = runBuild(root);

    expect(result.status).toBe(0);
    expect(fs.existsSync(stale)).toBe(false);
  });

  it("builds its own repository when run from another directory", () => {
    const root = workspace();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "mediagen-build-cwd-"));
    // Registered for cleanup up front: an assertion that throws before the last line
    // would otherwise leave the temporary directory behind.
    workspaces.push(elsewhere);

    const result = runBuild(root, elsewhere);

    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(root, entry))).toBe(true);
  });

  it("names the missing compiler instead of failing silently", () => {
    const root = workspace();
    // What a contributor who never ran `pnpm install` has: the sources, no dependencies.
    fs.rmSync(path.join(root, "node_modules"), { force: true });

    const result = runBuild(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pnpm install");
  });
});
