# Build with plain `tsc`, not `tsup`

Date: 2026-11-30
Status: implemented (2026-11-30)

## Why

`tsup` is the only reason this repository has a bundler. What it actually does for us is
turn 19 source modules into one ESM file — `dist/cli.js`, 134.62 KB, deps left external —
and it arrives with `esbuild` underneath it, which is why `pnpm-workspace.yaml` has to
carry an `allowBuilds: esbuild` entry and why pnpm's `strictDepBuilds` check has anything
to say at all.

Node can already run TypeScript itself, so the obvious question is whether the build can
just go away. Verified on Node v26.13.1 (this machine) and worth recording, because it
decides the shape of the change:

- **Node runs `.ts` unaided.** `node src/cli.ts --help` works with no flag
  (`--no-strip-types` exists, so stripping is default-on). Default-on since Node 22.18 /
  23.6.
- **It does not resolve `./x.js` to `x.ts`.** A file importing `./b.js` next to `b.ts`
  still dies with `ERR_MODULE_NOT_FOUND`. Every relative import in this repo is written
  NodeNext-style (`./auth.js`), so shipping source means rewriting all of them to `.ts`
  and adding `allowImportingTsExtensions` to the tsconfig.
- **The source is otherwise already strippable.** On a scratch copy with the specifiers
  rewritten, `tsc --erasableSyntaxOnly --verbatimModuleSyntax` reports zero errors: no
  `enum`, no `namespace`, no parameter properties, and every type-only import is marked
  `import type`.
- **Stripping costs startup.** `--help`, three runs each: `dist/cli.js` 33–45 ms, the
  stripped source 71–84 ms. About 40 ms per invocation, re-stripped on every run.
- **`engines.node` is already fiction.** It says `>=18`; `commander` 15 itself requires
  `>=22.12.0`.

So: dropping the *bundler* is a clear win, and dropping the *build* entirely is a
different, more expensive change. This spec takes the first and, on the user's call,
raises the floor to `>=22.18.0`.

## Approaches

**A. Ship TypeScript source, no build at all.** `bin` → `./src/cli.ts`, `files` → `src`,
delete `build`/`prepack`/`dist` entirely, `engines >=22.18.0`. Fewest moving parts of the
three, and the tarball would ship exactly what a reader can audit. **Rejected — Node will
not run it.** Type stripping is refused for anything under `node_modules`, and every npm
install lands there (global installs, `npx`'s `~/.npm/_npx/<hash>/node_modules`, pi's
`~/.pi/agent/npm/node_modules`). A tarball built from a trial conversion, installed with
`npm install -g --prefix /tmp/…` and invoked, fails with:

```
Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]: Stripping types is currently
unsupported for files under node_modules, for "file:///tmp/…/node_modules/@yandy0725/
mediagen-cli/src/cli.ts"
```

`--experimental-strip-types` does not lift it, and the same files copied outside
`node_modules` run fine — the path is the whole problem. A launcher that transpiles at
install or run time would put the toolchain back into the shipped package, which is the
thing this change exists to remove. It also costs 40 ms of start-up and forces the
`.js` → `.ts` rewrite of every specifier.

**B. Keep `dist/`, drop the bundler: `tsc` emits the tree.** `tsc -p tsconfig.build.json`
with `rootDir: "src"`, `outDir: "dist"` produces `dist/cli.js` plus `dist/api/*.js` and
friends, imports intact, so `bin`, `files`, the `../package.json` and `../skills/` lookups,
and the whole entry test keep working unchanged in shape. Chosen.

**C. Keep `tsup`.** Rejected: it is the only remaining consumer of `esbuild`, and nothing
it does (bundling 19 first-party modules) is worth a bundler plus an install-script
allow-list entry.

Within B, the build is one script rather than a shell one-liner: `scripts/build.mjs`
(`rm -rf dist` → `tsc -p tsconfig.build.json` → `chmod 755 dist/cli.js` → assert the
shebang still leads the file, exit non-zero if not). The chmod and the shebang assertion
are not decoration — `tests/cli.entry.test.ts` asserts both, `tsc` preserves the shebang
but writes 0644, and a POSIX-only step hidden in a package.json script is exactly what
nobody finds when the build breaks on another machine. Every step is a Node call, so the
script does not depend on a shell, `rm`, or a package manager being on `PATH` — that is
also how the entry test can run it.

## What changes

Source code under `src/` is not touched, except where the shebang/exec-bit assumptions are
commented on. `.js` specifiers stay.

1. **`tsconfig.build.json`** (new) — `extends: "./tsconfig.json"`, and overrides only
   `noEmit: false`, `rootDir: "src"`, `outDir: "dist"`, `include: ["src"]`. `tsconfig.json`
   keeps `noEmit` and `include: ["src", "tests"]` for `pnpm typecheck`. `rootDir: "src"` is
   what makes the output flat (`dist/cli.js`, not `dist/src/cli.js`).
2. **`scripts/build.mjs`** (new) — the four steps above, with `process.execPath` and
   `node_modules/typescript/bin/tsc` resolved from the repo root so it works without a
   `PATH` entry. Failure surfaces `tsc`'s own stderr.
3. **`package.json`**
   - `"build": "node scripts/build.mjs"`.
   - `"dev": "node scripts/build.mjs && node dist/cli.js"` — `tsx` is gone, and
     `node --experimental-strip-types src/cli.ts` is not an option for the reason in *Why*.
   - `prepack` stays `pnpm run build`.
   - Remove `tsup` and `tsx` from `devDependencies`.
   - `engines.node` → `">=22.18.0"`. On the user's call: `>=18` was already false
     (`commander` 15 wants `>=22.12`), and 22.18 is the release where Node runs `.ts`
     unaided, so the published floor finally matches a version whose behavior we can state
     in one sentence.
   - `bin`, `files`, `publishConfig` unchanged — `files` still ships `dist` and `skills`.
4. **`pnpm-workspace.yaml`** — delete the `allowBuilds: esbuild` block and its comment.
   With `tsup` gone nothing in the tree declares a build script (`vitest` 5 → `vite` 8 uses
   rolldown, not esbuild). The file may end up unnecessary; it stays for now as the place a
   future allow-list entry would go, unless the clean install shows it empty and pointless,
   in which case it is deleted too.
5. **`tests/cli.entry.test.ts`** — `ensureBuilt()` already re-builds only when `dist/cli.js`
   is missing or older than the newest `src/**/*.ts`; only the command changes, from
   `node_modules/tsup/dist/cli-default.js …` to `node scripts/build.mjs`. The comment that
   explains *why* it asserts on the artifact rather than a `tsx` run gets rewritten around
   the new build. Assertions themselves are unchanged.
6. **`README.md` / `README.zh-CN.md`** — `pnpm build # tsup -> dist/cli.js` becomes
   `pnpm build # tsc -> dist/`, and the requirements line `Node >= 18` becomes
   `Node >= 22.18`. The Node-24 proxy note stays as-is.
7. **`pnpm-lock.yaml`** — regenerated. `esbuild` must disappear from it, which needs
   `rm -rf node_modules pnpm-lock.yaml` first: pnpm reuses the resolution state of an
   existing `node_modules`, so a plain `pnpm install` after removing `tsup` keeps esbuild
   around and keeps the `allowBuilds` entry "necessary".
8. **CI** — `.github/workflows/test.yml` and `publish.yml` need no edit: `pnpm build` is
   still the build, and the tarball assertion still looks for `dist/cli.js` and
   `skills/mediagen/SKILL.md`.

## Goals

- `pnpm build` produces `dist/cli.js` with `#!/usr/bin/env node` on line 1 and mode 0755,
  and `./dist/cli.js --version` prints `0.4.0` through the kernel's shebang handling.
- `pnpm typecheck` and the full suite stay green, `tests/cli.entry.test.ts` included — it
  builds through the new script and its shebang/exec-bit/symlink assertions still pass.
- `tsup`, `tsx` are absent from `package.json`; no `esbuild` package is installed or
  resolved in `pnpm-lock.yaml` (it survives only as `vite` 8's optional peer declaration);
  `pnpm install` emits no `ERR_PNPM_IGNORED_BUILDS` and no ignored-build warning.
- `pnpm pack` still carries `dist/cli.js` and `skills/mediagen/SKILL.md`.
- Startup is unchanged: `node dist/cli.js --help` in the same 30–50 ms band as before.

## Non-goals

- Shipping `.ts` source (approach A). No `allowImportingTsExtensions`, no `.ts`
  specifiers, no change to `bin` or `files`.
- Any other toolchain swap: `vitest` stays, `typescript` 7 (tsgo) stays, no new bundler.
- `dist/` in git, sourcemaps, `declaration`, or minification.
- Rewriting historical specs under `docs/superpowers/` — they record what was true then,
  including the `allowBuilds` entry this change removes.
- Windows CI. The entry test's `0o111` assertion and the build script's `chmod` are POSIX
  facts; `release.md` already explains why Windows is not in the matrix.

## Anti-goals (would make this a failure even if it ships)

- Keeping `tsup`/`tsx` in `devDependencies` "just in case", which keeps `esbuild` in the
  lockfile and the `allowBuilds` entry alive.
- A build that silently ships `dist/cli.js` without the exec bit or without the shebang,
  made green by weakening `tests/cli.entry.test.ts` instead of fixing the script.
- `chmod` failure swallowed (`try/catch` around it) so the build passes on a filesystem
  where the bit did not stick.
- A regenerated lockfile that still installs `esbuild`, or `allowBuilds` deleted while an
  install still flags a script.

## Verification

Local, in this branch:

1. `rm -rf node_modules pnpm-lock.yaml && pnpm install` — no ignored-build error;
   `pnpm why esbuild` empty, `ls node_modules/.pnpm | grep esbuild` → 0, `pnpm install --frozen-lockfile` clean afterwards.
2. `pnpm typecheck && pnpm test` — whole suite green, entry test rebuilt `dist/` itself.
3. `pnpm build` then: `head -1 dist/cli.js`, `stat -c %a dist/cli.js` → `755`,
   `./dist/cli.js --version` → `0.4.0`.
4. `pnpm pack --out /tmp/packed.tgz && tar -tzf /tmp/packed.tgz` — carries `dist/cli.js`
   and `skills/mediagen/SKILL.md`.
5. `git grep -n -E "tsup|tsx\b|esbuild" -- ':!docs/superpowers' ':!pnpm-lock.yaml'` — only
   historical prose (`scripts/build.mjs`'s comment compares the tree to the old bundle);
   no command, script or dependency line.
6. Startup sanity, three runs of `node dist/cli.js --help` against the numbers in *Why*.

CI is the final proof: `test.yml` unchanged, so a green PR is the same check as before,
now on a `tsc`-built `dist/`.

## Left to the builder

- The exact `tsc` path: `node_modules/typescript/bin/tsc` versus
  `node_modules/.bin/tsc`. Typescript 7 is `tsgo`-based; confirm what that bin is and that
  `node <path> -p …` works before hard-coding it.
- Whether `tsc` emits the shebang verbatim or needs the build script to re-prepend it —
  verify by inspecting the output, do not assume.
- Whether `pnpm-workspace.yaml` is deleted outright once `allowBuilds` has nothing left in
  it, or kept as a placeholder.
- README wording for the `>=22.18` line, and whether the top-of-README requirements line
  should name `commander`'s floor too.

## Decisions taken during implementation

- `node_modules/typescript/bin/tsc` — a JS ESM shim (`#!/usr/bin/env node` plus
  `import "../lib/tsc.js"`) in TypeScript 7, so `node <path> -p …` works and no `PATH`
  entry is needed.
- `tsc` preserves the shebang verbatim but writes the entry `0644`, so the `chmod` is
  required; the build script fails if the bit does not stick or if line 1 is not the
  shebang.
- `pnpm-workspace.yaml` was deleted. `esbuild` survives in `pnpm-lock.yaml` only as
  `vite` 8's *optional peer declaration*; `pnpm why esbuild` is empty and nothing esbuild
  is installed, so there is no build script left to allow-list.
- The READMEs' `pnpm dev -- image generate --help` lost its `--`: pnpm forwards the literal
  `--`, commander reads it as end-of-options, and the flags after it became operands (a
  pre-existing bug, identical with `tsx`). `pnpm dev image generate --help` works.
