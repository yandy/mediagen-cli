#!/usr/bin/env node
/**
 * The build, end to end: clean `dist/`, run the TypeScript compiler over `src/`, then
 * do the three things `tsc` will not do by itself.
 *
 * `tsc` emits a tree (19 modules, imports untouched), not a bundle, so `dist/cli.js`
 * reaches `../package.json` and `../skills/` exactly as the tsup bundle did. What it
 * also does is write the entry `0644` and leave the shebang to the source — the mode
 * has to be fixed here, or the file npm symlinks into `.bin` is not runnable, and the
 * shebang has to be *checked* here, because nothing else would notice its loss until
 * an installed copy was invoked.
 *
 * Every step is a Node call, resolved from this file's own URL: no shell, no `rm`, and
 * no package manager on `PATH` — which is also what lets `tests/cli.entry.test.ts`
 * run it as-is.
 *
 * Why the package ships this output rather than `src/` itself: Node refuses to strip
 * types for any file under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`),
 * and every npm install lands there. A source-only package runs in the checkout and
 * fails on every machine that installs it. The rest of the reasoning, and the trial
 * that proved it, is in `docs/superpowers/specs/2026-11-30-bare-tsc-build-design.md`.
 *
 * Exit codes: 0 built, tsc's own code when the compiler fails, 2 for anything this
 * script itself could not do (no compiler to run, no shebang, no exec bit).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHEBANG = "#!/usr/bin/env node";
/** Two levels up from `scripts/build.mjs`, regardless of the caller's cwd. */
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const distDir = path.join(repoRoot, "dist");
const entry = path.join(distDir, "cli.js");
const tsc = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
const tsconfig = path.join(repoRoot, "tsconfig.build.json");

/** A failure of the script's own preconditions, not of the compilation. */
function abort(message) {
  process.stderr.write(`build: ${message}\n`);
  process.exit(2);
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

if (!fs.existsSync(tsc)) {
  abort(`no TypeScript compiler at ${tsc} — run \`pnpm install\` first`);
}

// Clean first: a tree of modules leaves files behind that a bundle never did, and a
// stale dist/api/*.js surviving a rename is how the published package drifts.
try {
  fs.rmSync(distDir, { recursive: true, force: true });
} catch (error) {
  abort(`could not clean ${distDir}: ${messageOf(error)}`);
}

const compiled = spawnSync(process.execPath, [tsc, "-p", tsconfig], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (compiled.error !== undefined) abort(`could not run ${tsc}: ${compiled.error.message}`);
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

if (!fs.existsSync(entry)) abort(`the compiler wrote no ${entry}`);

// The two things `tsc` leaves undone. Both are checked rather than assumed: a chmod that
// silently did not take, or an emit that lost the shebang, produces a `bin` that npm will
// happily symlink and that then fails only on the machine that installed it.
try {
  fs.chmodSync(entry, 0o755);
  if ((fs.statSync(entry).mode & 0o111) === 0) abort(`${entry} is still not executable after chmod`);

  const firstLine = fs.readFileSync(entry, "utf8").split("\n", 1)[0]?.replace(/\r$/, "");
  if (firstLine !== SHEBANG) {
    abort(`${entry} starts with ${JSON.stringify(firstLine)} instead of ${JSON.stringify(SHEBANG)}`);
  }
} catch (error) {
  abort(`could not verify ${entry}: ${messageOf(error)}`);
}
