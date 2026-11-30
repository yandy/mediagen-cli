# Give the repo a linter, and stop testing the build against itself

Date: 2026-11-30
Status: awaiting approval

## Why

Three things, in the order they hurt:

1. **Nothing enforces formatting or lint.** There is no `eslint`, `prettier`, `biome`,
   `.editorconfig`, and no `check` step in `.github/workflows/test.yml`. 6205 lines under
   `src/` and 9950 under `tests/` are held to one style by whoever last edited the file.
   `tsc --noEmit` catches types, not the class of mistake a linter catches (unused
   bindings, `==`, unreachable code, `const` that is never read).

2. **Nine tests assert what the build just wrote.** `tests/build.script.test.ts` (110
   lines) tests the 83-line build script: that `fs.rmSync` removes a directory, that a
   missing compiler produces an error message containing "TypeScript". `tests/cli.entry.test.ts`
   asserts `fs.statSync(entry).mode & 0o111`, that the first line of the emitted file is
   the shebang the source already starts with, that `package.json`'s `bin` field says what
   `package.json` says, and that a `files` array contains the string it contains. A green
   run of those says the two lines did not change. It cost us more than that: the build
   script test cannot run in the repository (it deletes `dist/`, which races the entry
   test's parallel workers — recorded at the time as 6 red entry tests), so it builds in a
   temporary copy with `node_modules` symlinked in.

3. **`scripts/build.mjs` exists to serve (2).** Of its four steps, exactly one does
   something `tsc` does not: clean `dist/`. `chmod 755` and the shebang assertion were kept
   because the assertions in (2) asserted them. With (2) gone, the script is glue holding
   two lines that a `package.json` script can hold.

**Supersedes part of `2026-11-30-bare-tsc-build-design.md`.** That spec's compiler decision
— bare `tsc`, no bundler, `dist/` is a tree of 19 modules — stands untouched, as does
`tsconfig.build.json`. Its paragraph *"Within B, the build is one script rather than a shell
one-liner"* is reversed here, and the reversal is the point of this document: the reason it
gave for the script ("the chmod and the shebang assertion are not decoration —
`tests/cli.entry.test.ts` asserts both") is exactly the reason it can now go.

## Evidence

Everything below was measured on this machine (Node 24, TS 7.0.2) while writing this spec,
not assumed:

| Claim | Measurement |
|---|---|
| npm fixes the exec bit on install | packed a package whose `cli.js` is `0644`; after `npm install -g`, the target in `lib/node_modules/…` is `0755` and `.bin/<name>` (a symlink to it) runs |
| pnpm does not need it | `pnpm add ./pkg.tgz` writes `.bin/<name>` as a 4659-byte `/bin/sh` **shim** (not a symlink) that execs `node <target>`; the target's mode is irrelevant |
| a `0644` file cannot be run directly | `bash: …/link-plain: Permission denied`, exit 126 |
| the source cannot be executed at all | `node src/cli.ts --version` → `ERR_MODULE_NOT_FOUND: Cannot find module '…/src/auth.js'` (Node does not map `./x.js` onto `x.ts`; this is why every process-level test runs `dist/`) |
| line-width cost of the formatter | 1661 lines in `src/` + `tests/` exceed 80 columns, 217 exceed 100, 50 exceed 120 (longest: 368) |
| current suite | 20 files, 690 tests, 2.36 s; `pnpm typecheck` clean |

## Approaches

### 1. Formatter and linter: `biome`

*Rejected — `eslint` + `prettier`:* two tools, two configs, and a plugin dependency tree for
a CLI with two runtime dependencies. *Rejected — nothing:* that is the status quo this
change exists to end. *Chosen — `biome` 2.x:* one binary for format and lint, one config
file, and the identical shape to the sibling repository `pi-feishu-cli` (whose config is
copied, minus its `global` scripts).

Policy, because the rule set matters more than the tool:

- Formatter on, `indentWidth: 2`, `quoteStyle: double`, `lineWidth: 100`. At the biome
  default of 80, 1661 lines are rewritten for no reader's benefit; at 100 the diff is the
  lines that genuinely need it. Biome cannot reflow comments or string literals, so the
  368-column line in `tests/cli.test.ts` stays long either way — line width is a formatting
  decision, not a rewriting one.
- `linter.recommended` on. **No** `assist.organizeImports` in this change: reordering
  imports across 20 test files is a different kind of edit and does not belong in a commit
  whose diff is already mechanical.
- `vcs.useIgnoreFile: true`, so `dist/` and `.worktrees/` are never scanned.
- **Precedence, so the builder does not have to guess:** a recommended rule that fires on
  existing code gets (a) the trivial, behaviour-preserving fix in the same commit, or
  (b) `off` in `biome.json` with a one-line comment naming the file that motivated it.
  Never `biome check --write --unsafe` over the repository, and never a blanket `off`.
- `files.includes` covers `src/**/*.ts`, `tests/**/*.ts`, `vitest.config.ts`,
  `vitest.sandbox.ts`. `docs/` and `.github/` are out of scope.

### 2. Delete the artifact-contract assertions

*Rejected — keep them:* each one restates a line that sits a few lines away; the only
failure they can report is "you edited both lines differently". *Rejected — keep just the
shebang check:* `tsc` has preserved a leading shebang for as long as anyone has relied on
it, and if it ever stopped, the installed bin would still run — npm's symlink target and
pnpm's shim both supply the interpreter. *Chosen — delete.*

| Deleted | Where | Lines |
|---|---|---|
| the build script's own contract | `tests/build.script.test.ts` (whole file) | 110 |
| exec bit + shebang first line | `tests/cli.entry.test.ts:141-156` | 16 |
| `bin` field restated | `tests/cli.entry.test.ts:196-204` | 9 |
| invoked by real path (duplicate of the symlink case) | `tests/cli.entry.test.ts:114-125` | 12 |
| `files` array contains `"skills"` | `tests/cli.entry.test.ts:206-222` | 17 |
| `ensureBuilt()` — a full build on every test run | `tests/cli.entry.test.ts:41-60` | 20 |

`ensureBuilt()` is replaced by a `pretest` script: `pnpm test` builds once, through the same
command a human runs, instead of assembling one from a hard-coded path inside a test.

**Three assertions stay**, and the file is renamed `tests/cli.entry.test.ts` →
`tests/cli.process.test.ts` because they test process behaviour, not the artifact:

- the command runs when invoked through a symlink (the `import.meta.url` vs
  `process.argv[1]` guard: break it and an installed CLI exits 0 printing nothing);
- a non-zero exit code propagates through the symlink;
- `--version` prints the version from the `package.json` beside `dist/cli.js`.

They must spawn a process, and `dist/` is the only form of this program that can be
spawned (`node src/cli.ts` does not start — see Evidence). `dist/` is the vehicle there, not
the subject.

### 3. Delete `scripts/build.mjs`, and let `package.json` hold the build

```json
"clean":   "node -e \"require('node:fs').rmSync('dist',{recursive:true,force:true})\"",
"build":   "pnpm run clean && tsc -p tsconfig.build.json",
"pretest": "pnpm run build",
"dev":     "pnpm run build && node dist/cli.js",
"prepack": "pnpm run build"
```

`clean` stays a `node -e` one-liner rather than `rm -rf`, for the reason the deleted script
gave: no shell, no `rm`, no assumption about the platform. The exit codes the script
distinguished (`1` for a compiler error, `2` for "no compiler / no shebang") collapse into
"the failing command's own exit code", which for a `tsc` failure is still `1`.

**The shipped `dist/cli.js` becomes `0644`.** Under `npm i -g` / `npx` / `pnpm` the installed
bin runs regardless (Evidence). What is given up is a hand-extracted tarball or a
`COPY --from=build dist/` being executable without a `chmod` — this package has no such
consumer, and if one appears, one `chmod` belongs in that consumer's Dockerfile, not in the
publisher's build.

## What changes

1. **`biome.json`** (new) — the config described above.
2. **`package.json`**
   - `scripts`: `lint`, `format`, `clean`, `build`, `pretest`, `dev`, `prepack` as above;
     `typecheck` and `test` unchanged.
   - `devDependencies`: `@biomejs/biome` pinned to the version whose schema `biome.json`
     names.
   - `bin`, `files`, `publishConfig`, `engines`, `packageManager` unchanged.
3. **`scripts/build.mjs`** — deleted; `scripts/` disappears.
4. **`tests/build.script.test.ts`** — deleted.
5. **`tests/cli.entry.test.ts` → `tests/cli.process.test.ts`** — nine assertions removed,
   `ensureBuilt()` removed, header comment rewritten to say what the file covers and why a
   process is required. The sandbox/`tempDir`/symlink fixtures stay.
6. **`.github/workflows/test.yml`** — `pnpm typecheck && pnpm test` becomes
   `pnpm run lint && pnpm typecheck && pnpm test`. The `pnpm build` and `pnpm pack` steps
   stay as they are: the tarball assertion is a release gate (a `files` array that drops a
   module ships an empty package, and a published version cannot be reused), not a test of
   the build script.
7. **`.git-blame-ignore-revs`** (new) — the format commit's sha, with a two-line comment
   saying GitHub applies it automatically and a local clone needs
   `git config blame.ignoreRevsFile .git-blame-ignore-revs`.
8. **`README.md` / `README.zh-CN.md`** — the development sections gain `pnpm run lint` next
   to `pnpm typecheck`/`pnpm test`, and `pnpm build`'s comment stays `tsc -> dist/`
   (already true). No mention of `scripts/build.mjs` exists in either file.
9. **`docs/guides/release.md`** — step 1 gains `pnpm run lint`.

## Verification

Run in the worktree, in this order, and read each output:

1. `pnpm run lint` — clean.
2. `pnpm typecheck` — clean.
3. `pnpm test` — **681 tests** (9 fewer than 690), 20 files, all pass.
4. `pnpm build` — `dist/cli.js` exists, first line is `#!/usr/bin/env node`, mode is `0644`
   (this is the accepted change, not a defect).
5. `pnpm pack --out /tmp/packed.tgz && tar -tzf /tmp/packed.tgz | grep -c 'dist/.*\.js'` —
   19, plus `skills/mediagen/SKILL.md`; the CI assertion is unchanged and still passes.
6. Install the tarball for real and run it, which is the one claim this change rests on:
   `npm i -g --prefix /tmp/mediagen-install /tmp/packed.tgz` then
   `/tmp/mediagen-install/bin/mediagen --version` prints `0.4.0`. Repeat with
   `pnpm add --dir /tmp/mediagen-pnpm /tmp/packed.tgz` and
   `/tmp/mediagen-pnpm/node_modules/.bin/mediagen --version`.
7. `node dist/cli.js --version` from a clean shell — works with or without the exec bit,
   since the interpreter is named explicitly.

## Risks, and what is accepted

- **The format commit is most of the diff.** It is mechanical and reviewable by `biome
  check --write` being a no-op afterwards. `.git-blame-ignore-revs` keeps `git blame`
  useful on GitHub; local clones need the one config line, which is why it is documented in
  the file itself.
- **`pnpm test` now builds first** (~1 s on 19 files with TS 7). The previous arrangement
  also built on every run — inside `ensureBuilt()` — so this is not a new cost, only a
  visible one.
- **Coverage given up:** the exec bit, the shebang first line, the `bin` literal, the
  `files` array (still covered for real at publish time by CI's `tar -tzf`), and the deleted
  script's `abort()` messages (the script is deleted, so nothing can emit them).
- **A linter can be tuned into noise.** The rule about `off` needing a comment naming the
  motivating file is what keeps that from happening silently.

## Not in this change

Deferred to their own specs: splitting `src/cli.ts` (1583 lines, 25 % of `src/`), a
Windows CI matrix, an install-from-tarball smoke in CI, an `engines` matrix (22.18 + 24), a
watch-mode `dev`, coverage, the stale `marimo`/`streamlit` lines in `.gitignore`,
`dependabot_security_updates`, and the `skipLibCheck` trade-off.

## Left to the builder

- The exact `biome.json` rule exceptions, decided by reading the first
  `pnpm run lint` output rather than by guessing which rules fire.
- Whether the format commit lands before, inside, or after the test deletions — the spec
  fixes the *content* of the change, not the commit split. Three commits (format, delete
  tests, delete script) is the shape this document argues for.
