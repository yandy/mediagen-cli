# Engineering hygiene: lint, a build that is not tested against itself, CI that tells the truth

Date: 2026-11-30
Status: approved — one PR, twelve items, branch `feat/engineering-hygiene`

## Why

The list this spec came from has twelve items, and they ship as **one PR** by the user's
call. Three of them rewrite the whole repository's whitespace, one deletes a third of the
entry test, four exist only inside `.github/`, and one moves 1583 lines between files. The
consequence to live with is that the format commit is most of the diff; it is mitigated by
landing it first and alone, so every later commit reads against a uniformly formatted tree.

Commit order inside the branch, `main` green at every point:

| # | Item | Commit | Why here |
|---|---|---|---|
| 1 | biome: config, dependency, `lint`/`format`, format commit | 1 | Everything after it is then held to the same rules |
| 2 | delete the nine artifact-contract assertions; `cli.entry` → `cli.process` | 2 | The rewritten fixture is what item 5 needs |
| 3 | delete `scripts/build.mjs`; `build`/`clean`/`pretest`/`prepack`; `dev:build`/`dev:run` (item 8); `.gitignore` (item 10) | 3 | Follows from item 2; item 6 builds on the new commands |
| 9 | coverage: dependency, config, measured thresholds | 4 | Needs the suite in its final shape (682 tests) |
| 5, 6, 7 | CI: 2×2 matrix, lint step, install-from-tarball smoke | 5 | All four items edit `.github/workflows/test.yml` |
| 4 | split `src/cli.ts` into `src/commands/*` | 6 | Largest move of the twelve; last, on a linted tree |
| 11 | `dependabot_security_updates` | — | A repository setting, outside git: see *Needs your hand* |
| 12 | `skipLibCheck` trade-off | — | A ruling, not a change: see *Rulings* |

**Supersedes part of `2026-11-30-bare-tsc-build-design.md`.** That spec's compiler decision —
bare `tsc`, no bundler, `dist/` is a tree of 19 modules — stands untouched, as does
`tsconfig.build.json`. Its paragraph *"Within B, the build is one script rather than a shell
one-liner"* is reversed here, and the reversal is the point: the reason it gave for the
script ("the chmod and the shebang assertion are not decoration — `tests/cli.entry.test.ts`
asserts both") is exactly the reason it can now go.

## Evidence

Measured on this machine (Node 24, TS 7.0.2) while writing this spec, not assumed:

| Claim | Measurement |
|---|---|
| npm fixes the exec bit on install | packed a package whose `cli.js` is `0644`; after `npm install -g` the target in `lib/node_modules/…` is `0755`, and `.bin/<name>` (a symlink to it) runs |
| pnpm does not need it | `pnpm add ./pkg.tgz` writes `.bin/<name>` as a 4659-byte `/bin/sh` **shim** (not a symlink) that execs `node <target>`; the target's mode is irrelevant |
| a `0644` file cannot be run directly | `bash: …/link-plain: Permission denied`, exit 126 |
| the source cannot be executed at all | `node src/cli.ts --version` → `ERR_MODULE_NOT_FOUND: Cannot find module '…/src/auth.js'` (Node does not map `./x.js` onto `x.ts`), which is why every process-level test runs `dist/` |
| line width, if the formatter defaulted to 80 | 1661 lines in `src/` + `tests/` exceed 80 columns, 217 exceed 100, 50 exceed 120 (longest: 368) |
| current suite, on a clean worktree | 20 files, 690 tests, 2.36 s, `pnpm typecheck` clean |

# Commit 1 — mechanical hygiene (items 1, 2, 3, 8, 10, 12)

## 1. Formatter and linter: `biome`

*Rejected — `eslint` + `prettier`:* two tools, two configs, and a plugin tree for a CLI with
two runtime dependencies. *Rejected — nothing:* that is the status quo this change exists to
end. *Chosen — `biome` 2.x:* one binary for format and lint, one config file, and the same
shape as the sibling repository `pi-feishu-cli`.

Policy, because the rule set matters more than the tool:

- Formatter on, `indentWidth: 2`, `quoteStyle: double`, `lineWidth: 100`. At biome's default
  of 80, 1661 lines are rewritten for no reader's benefit; at 100 the diff is the lines that
  genuinely need it. Biome cannot reflow comments or string literals, so the 368-column line
  in `tests/cli.test.ts` stays long either way.
- `linter.rules.preset: "recommended"` on (`biome migrate` renamed it; `recommended: true`
  is deprecated in 2.6). **No** `assist.organizeImports` here: reordering imports across 20
  test files is a different kind of edit and does not belong in a commit whose diff is
  already mechanical.
- **`biome.json` cannot carry comments** (it is parsed as strict JSON, verified), so the two
  rule exceptions this change needs are recorded here instead, in `overrides`:
  - `src/http.ts` + `tests/http.test.ts` → `suspicious/noControlCharactersInRegex: off`.
    That module exists to strip ANSI CSI/OSC and C0/DEL/C1 bytes; its regexes are made of
    control escapes on purpose, and the tests assert those same bytes are gone from echoed
    strings. The rule would be fighting the module's reason to exist.
  - `tests/skill-install.test.ts` → `style/noNonNullAssertion: off`. `installed[0]!` follows
    `expect(installed).toHaveLength(1)`; a null there fails the same test on the next line,
    as a TypeError instead of an assertion message, which is the whole of what `!` buys.
- `vcs.useIgnoreFile: true`, so `dist/` and `.worktrees/` are never scanned.
- **Precedence, so the builder does not guess:** a recommended rule that fires on existing
  code gets (a) the trivial, behaviour-preserving fix in this commit, or (b) `off` in
  `biome.json` with a one-line comment naming the file that motivated it. Never
  `--write --unsafe` over the repository, never a blanket `off`.
- `files.includes`: `src/**/*.ts`, `tests/**/*.ts`, `vitest.config.ts`, `vitest.sandbox.ts`.
  `docs/` and `.github/` are out of scope.

## 2. Delete the artifact-contract assertions

*Rejected — keep them:* each restates a line sitting a few lines away; the only failure they
can report is "you edited both lines differently". *Rejected — keep just the shebang check:*
`tsc` has preserved a leading shebang as long as anyone has relied on it, and if it stopped,
the installed bin would still run — npm's symlink target and pnpm's shim both supply the
interpreter. *Chosen — delete.*

| Deleted | Where | Lines |
|---|---|---|
| the build script's own contract | `tests/build.script.test.ts` (whole file) | 110 |
| exec bit + shebang first line | `tests/cli.entry.test.ts:141-156` | 16 |
| `bin` field restated | `tests/cli.entry.test.ts:196-204` | 9 |
| invoked by real path (duplicate of the symlink case) | `tests/cli.entry.test.ts:114-125` | 12 |
| `files` array contains `"skills"` | `tests/cli.entry.test.ts:206-222` | 17 |
| `ensureBuilt()` — a full build on every test run | `tests/cli.entry.test.ts:41-60` | 20 |

`ensureBuilt()` becomes a `pretest` script: `pnpm test` builds once, through the same command
a human runs, instead of assembling one from a hard-coded path inside a test.

**Four assertions stay**, and the file is renamed `tests/cli.entry.test.ts` →
`tests/cli.process.test.ts` because they test process behaviour, not the artifact: the command
runs when invoked through a symlink (the `import.meta.url` vs `process.argv[1]` guard — break
it and an installed CLI exits 0 printing nothing), a non-zero exit code propagates, and
`--version` reads the `package.json` beside `dist/cli.js`, and importing the module does not
run `main()` (the guard that makes the 600-test in-process suite safe — behaviour, not an
artifact claim). POSIX spawns them as `node <bin>`, not `./bin`: argv[1] is still the
symlink, so the guard sees what `npm i -g` hands it, while the exec bit stays the
installer's business and nothing here asserts it. They must spawn a process, and
`dist/` is the only spawnable form of this program. `dist/` is the vehicle there, not the
subject.

## 3. Delete `scripts/build.mjs`; `package.json` holds the build

```json
"clean":   "node -e \"require('node:fs').rmSync('dist',{recursive:true,force:true})\"",
"build":   "pnpm run clean && tsc -p tsconfig.build.json",
"pretest": "pnpm run build",
"dev":     "pnpm run build && node dist/cli.js",
"prepack": "pnpm run build"
```

`clean` stays a `node -e` one-liner rather than `rm -rf`, for the reason the deleted script
gave: no shell, no `rm`, no assumption about the platform. The script's `abort()` exit code
`2` disappears; a `tsc` failure keeps `tsc`'s own `1`.

**`tsc` writes `dist/cli.js` `0644`, and that mode does not reach a user.** Corrected after
review, with the measurement in hand: `pnpm pack` marks the target of `bin` `0755` inside the
tarball (`tar -tvzf packed.tgz` → `-rwxr-xr-x package/dist/cli.js`) even though the file on
disk is `0644`. npm's packer does the same, so a hand-extracted tarball is executable too, and
npm, `npx`, `pnpm add` and `pnpm dlx` all run it (measured on a fixture forced to `0644`).

What is actually given up is `COPY --from=build dist/` — copying the build output instead of
the tarball — being executable without a `chmod`. This package has no such consumer, and if
one appears the `chmod` belongs in that consumer's Dockerfile, not in the publisher's build.

## 8. Watch-mode `dev`

`dev` above stays the one-shot build-and-run. Add two scripts, not a watcher dependency:

```json
"dev:build": "tsc -w -p tsconfig.build.json",
"dev:run":   "node --watch dist/cli.js"
```

Two terminals. `concurrently`/`npm-run-all` is one more dependency for a two-process loop.

## 10. `.gitignore`

`.gitignore:1-7` is `# Marimo` / `# Streamlit` — a template's leftovers in a Node CLI. Delete
those two blocks (`marimo/_static/`, `marimo/_lsp/`, `__marimo__/`, `.streamlit/secrets.toml`).
The Node, worktree, tarball and `.superpowers/` blocks stay.

## 12. `skipLibCheck` — ruling, no change

**Ruling: leave it off.** Turning it on trades "upstream `.d.ts` noise cannot break our build"
for "a library's wrong types cannot be caught". The one incident this protects against — the
vitest 2→5 chain that dropped `@types/node` from the program — was caused by an implicit
dependency, and the fix that landed (`"types": ["node"]` in `tsconfig.json`) removes the
implicit dependency itself. Adding `skipLibCheck` on top would hide the next one instead of
surfacing it. Cost if wrong: a future major upgrade fails with library-internal type errors
that look like our bug; the recovery is the one line this ruling declines to write.

# Commit 5 — CI (items 5, 6, 7, 9, 11)

The matrix and the smoke belong in one PR because all four code items edit
`.github/workflows/test.yml` and the two test fixtures, and because nothing can be verified
locally — the first honest signal is the CI run that this PR creates.

## 5. Windows in the matrix

The blocker is not the matrix, it is the fixture: `tests/cli.process.test.ts` creates a
symlink (`fs.symlinkSync`) and runs it without `node`. On Windows a symlink needs developer
mode or elevation, and there is no exec bit.

*Rejected — `test.skipIf(win32)` on the symlink cases:* that leaves Windows covering one
test out of four, which is not coverage. *Chosen — make the fixture platform-specific:* the
`link` variable becomes "the file an install would put in `.bin`":

- POSIX: a symlink to `dist/cli.js`, exactly as today.
- Windows: a `.cmd` shim, in npm's own form — a `%~dp0`-relative target rather than an
  absolute path — which is what npm writes there. The relative hop is computed from the
  fixture's own layout, so it stays correct if that layout changes.
  What Windows still does **not** cover is the realpath guard: with no symlink in the path,
  `argv[1]` and `import.meta.url` agree trivially. That regression is POSIX-only, and the
  spec says so rather than implying parity.

All assertions then run unchanged on both platforms, including the argv/exit-code path, and
the Windows job stops being decorative. `fs.chmodSync`-dependent assertions are already gone
with item 2, so nothing else blocks it.

Matrix: `os: [ubuntu-latest, windows-latest]`.

## 6. Install-from-tarball smoke

`docs/guides/release.md` currently tells a human to install from the registry after
publishing. Move that into CI, on the tarball CI already packs:

```
pnpm pack --out /tmp/packed.tgz
npm i -g --prefix /tmp/mediagen-smoke /tmp/packed.tgz
/tmp/mediagen-smoke/bin/mediagen --version
/tmp/mediagen-smoke/bin/mediagen skills install --dir /tmp/mediagen-smoke/skills
```

The last line is the point of the exercise: it proves `skills/` travelled in the tarball *and*
that the installed CLI can find it through `../skills/`. `--version` proves the `package.json`
lookup. Ubuntu only; the Windows job already runs the CLI through the shim item 5 builds, and
a Windows `.cmd`-prefix install is a third thing that would need its own assertion.

## 7. `engines` floor in the matrix

`engines.node` says `>=22.18.0` and has never been tested — CI runs Node 24 only.

Matrix: `node-version: [22.18, 24]` crossed with the two OSes. Four jobs. The floor is real:
`commander` 15 requires `>=22.12.0`, and 22.18 is where Node strips types unaided.

## 9. Coverage, with a threshold

`@vitest/coverage-v8` is added, `"coverage": "vitest run --coverage"`, and
`vitest.config.ts` gains `coverage: { provider: "v8", include: ["src/**/*.ts"], reporter:
["text-summary"], thresholds: { … } }`.

Threshold policy: run it once on this branch, then set each of the four thresholds to the
measured value rounded **down** to the nearest integer minus one point of slack. Measured on
2026-11-30 over `src/**/*.ts`: statements 94.9, branches 89.05, functions 96.06, lines 96.63
→ thresholds 93 / 88 / 95 / 95. No
aspirational numbers — a threshold that requires new tests to be written before any refactor
lands is a threshold that gets lowered the first time it blocks something. CI runs
`pnpm run coverage` in place of `pnpm test` on the ubuntu/24 job only (one job measures;
four jobs duplicating the number cost time and say nothing new).

## 11. `dependabot_security_updates` — needs your hand

`gh api repos/yandy/mediagen-cli --jq .security_and_analysis.dependabot_security_updates.status`
reports `disabled`. This is a repository setting, not a file: it cannot ship in a PR, and I am
not going to flip a security setting on your repository as a side effect of a code change.
Either you enable it under Settings → Code security, or say the word and I run the one `gh api`
call in this branch's final step.

## What the first Windows run found

Twenty failures in seven files, every one of them an assumption that had never been executed
because the suite had only ever run on ubuntu. Recorded here because the next person to touch
this matrix should know the four shapes:

- **`os.homedir()` reads `USERPROFILE` on Windows, not `HOME`.** `vitest.sandbox.ts` moved
  only `HOME`, so isolation held on one platform and read the developer's real profile on the
  other. It now moves both, and the five tests that swap `HOME` for a fake one set both.
  `tests/sandbox.test.ts` had asserted `homedir() !== os.userInfo().homedir`, which is
  vacuous there (both read `USERPROFILE`); it asserts `homedir()` is inside the sandbox now.
- **A Windows path is not a TOML basic string.** `C:\Users` is an invalid `\U` escape, so a
  test that interpolated a path into `config.toml` wrote a file `loadConfig` refused. Fixed
  by using the product's own `tomlBasicString`, which is the only escaper in the repo.
- **POSIX modes have no Windows equivalent.** `0600`/`0700` assertions and a `chmod 0555`
  "cannot write" test are `skipIf(win32)`, with the reason beside them — not deleted, since
  they are real guarantees on the platforms that have modes.
- **A hard-coded `/` is absolute on POSIX only.** One video-output regex and five
  `resolveOutDir` fixtures used literal POSIX absolutes; they are built from `path.sep` and
  `path.parse(cwd).root` now.

Two more, in the machinery rather than the assertions:

- **`%~dp0` only resolves within a drive.** The Windows `.cmd` fixture targets the checkout
  with `%~dp0`-relative paths when the hop stays on one drive and falls back to an absolute
  target when it does not — GitHub's windows runners check the repo out on `D:` with `TEMP`
  on `C:`, and npm never meets the case because `node_modules` sits beside the package.
- **biome writes LF; a Windows checkout materialises CRLF.** Lint then reports one formatting
  error per file (49 of them). `.gitattributes` carries `* text=auto eol=lf`.

# Commit 6 — split `src/cli.ts` (item 4)

1583 lines, 25 % of `src/`, holding: commander wiring, every subcommand, every flag parser,
help text for four commands, the error reporter, and the version lookup. The suite covers its
behaviour (682 tests after commit 2), which is what makes a mechanical split safe to verify.

Target layout — by subject, not by layer:

| File | Holds | From `cli.ts` |
|---|---|---|
| `src/cli.ts` | `main`, `createProgram`, `requestsHelpOrVersion`, `CliDeps`, `ProgramOptions`, `emit`/`writeLine`/`writeErrLine`, `reportError`, `reportCommanderError`, `packageVersion`, `moduleUrl` | the module's public surface, target ≤ 300 lines |
| `src/commands/image.ts` | `addImageOptions`, `imageHelpText`, `runImage`, `toGenerateOptions`, `collectImage`, `registerImage(program, deps)` | ~330 lines |
| `src/commands/video.ts` | `videoHelpText`, `videoStatusHelpText`, `addVideoOptions`, `toVideoOptions`, `runVideo`, `runVideoStatusCommand`, `registerVideo(program, deps)` | ~340 lines |
| `src/commands/auth.ts` | `runLogin`, `runLogout`, `runAuthStatus`, `resolveLoginKey`, `readSecretFromTerminal`, `describeKeySource`, `assertKnownProvider` | ~200 lines |
| `src/commands/config.ts` | `runConfigShow`, `runConfigPath`, and the views they print (`show`, `buildProviderView`, `keyStatus`, `originBaseUrl`, …) | ~350 |
| `src/commands/config-add.ts` | `runConfigAdd`, `ConfigAddFlags`, and the TOML-rewrite helpers that keep the file faithful (`appendProviderTable`, `assertFaithfulRewrite`, `tableAt`, `isPreserved`, `sameInstant`) | ~275 |
| `src/commands/skills.ts` | `runSkillsInstall` | ~60 lines |
| `src/commands/flags.ts` | `parseBool`, `parseInteger`, `parseChoice`, `collectImage` if shared | ~60 lines |

Rules for the move:

- **Move, do not rewrite.** Each function lands byte-identical except for imports/exports. The
  only allowed edits are the `export` keyword where a neighbour now imports it, and the import
  list at the top of each file. A rename or a signature change is a different PR.
- Each `register…(program, deps)` takes the program and returns nothing, so `createProgram`
  becomes a list of six calls. Command order in `--help` must not change: register in the
  current order (login, logout, auth, config, skills, image, video).
- Commander's `program.name()`/`.description()` setup stays in `cli.ts` (the comment at
  `cli.ts:485` explains why it must precede any `.command()` call).
- Verify by diffing behaviour, not by reading: 682 tests green before and after, `--help` for
  every command byte-identical (capture both, `diff`), `pnpm typecheck` clean.

# Verification, per commit

**Commits 1-4** (run in the worktree, read every output):

1. `pnpm run lint` — clean.
2. `pnpm typecheck` — clean.
3. `pnpm test` — **682 tests** (8 fewer than 690), 19 files, all pass.
4. `pnpm build` — `dist/cli.js` exists, starts with `#!/usr/bin/env node`, mode `0644` on
   disk; `tar -tvzf` on the packed tarball shows it as `0755` there.
5. `pnpm pack --out /tmp/packed.tgz && tar -tzf /tmp/packed.tgz | grep -c 'dist/.*\.js'` — 19,
   plus `skills/mediagen/SKILL.md`; CI's existing assertion still passes.
6. Install the tarball for real — the one claim this PR rests on:
   `npm i -g --prefix /tmp/mi /tmp/packed.tgz && /tmp/mi/bin/mediagen --version` → `0.4.0`;
   then the same via `pnpm add --dir /tmp/mp /tmp/packed.tgz` and
   `/tmp/mp/node_modules/.bin/mediagen --version`.

**Commits 5:** the matrix itself (both OSes, both Node versions green), the smoke step's four
commands printed in the log, and `pnpm run coverage` reporting a number at or above each
threshold.

**Commit 6:** 682 tests green, `pnpm typecheck` clean, `--help`/`--json` outputs byte-identical
before and after, no file in `src/` above 350 lines, `src/cli.ts` ≤ 300.

# Risks, and what is accepted

- **Commit 1's format commit is most of its diff.** Mechanical, and reviewable by
  `biome check --write` being a no-op afterwards. **`git blame` takes the hit, by the user's
  call:** a `.git-blame-ignore-revs` file was written, and removed on request — blame
  attributes the reformatted lines to the format commit. Recoverable later by writing the
  same file with the full 40-character sha (an abbreviated one makes git fail with
  `fatal: invalid object name`, which is how the first version of the file turned out to be
  inert).
- **`pnpm test` now builds first** (~1 s on 19 files with TS 7). The old arrangement also
  built on every run, inside `ensureBuilt()`; this is not a new cost, only a visible one.
- **Coverage given up in commit 2:** the exec bit, the shebang first line, the `bin` literal, the
  `files` array (still covered for real by commit 5's smoke and by CI's `tar -tzf`), and the
  deleted script's `abort()` messages (the script is deleted, so nothing can emit them).
- **Commit 5 runs four jobs where there was one.** Cost: roughly 4× CI minutes on a suite that
  takes 3 s. Acceptable; it is the only way the `engines` floor and Windows stop being claims.
- **Commit 6 is a 1583-line move.** Its risk is a missed `export`, which `pnpm typecheck` catches,
  and a changed command order, which the `--help` diff catches.

# Needs your hand

- **Item 11** (`dependabot_security_updates`): a repository setting. Enable it in Settings →
  Code security, or tell me to run the `gh api` call.
- **Commit 5's first CI run** is the first Windows/Node-22 signal this repository has ever had. If
  it is red, the failure is new information, not a defect in the PR — expect one iteration.

# Left to the builder

- The exact `biome.json` rule exceptions, decided by reading the first `pnpm run lint` output
  rather than guessing which rules fire.
- Whether commits 1-3 land as three commits (format, delete tests, delete script) or four — the
  spec fixes the content, not the commit split. Three is the shape this document argues for.
- The measured coverage numbers, which do not exist until the tool has run once.
- The exact `.cmd` shim text for commit 2's Windows fixture — copy what npm writes, do not invent
  a variant.
