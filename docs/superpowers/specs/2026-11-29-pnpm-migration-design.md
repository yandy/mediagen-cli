# Move the package manager from npm to pnpm

Date: 2026-11-29
Status: awaiting approval

## Why

Everything about this repository's dependencies — install, lockfile, the CI jobs, the
release steps in `docs/guides/release.md` — assumes npm. pnpm is the manager the author
actually uses; keeping npm only in this repo means the documented commands are not the
ones that get run, and `package-lock.json` is the only file nobody regenerates on purpose.

What pnpm buys this repository specifically:

- `pnpm run <script>` runs `pnpm install` first when `node_modules` is stale
  (`verifyDepsBeforeRun` defaults to `install`), so `pnpm typecheck` on a fresh clone is one
  command instead of two.
- Dependency install scripts are denied unless allow-listed, and an unlisted one fails the
  install instead of running silently (`strictDepBuilds` defaults to true). That is a
  supply-chain check npm does not give us.
- The published tarball keeps being consumed through npm — `npx`, `npm install -g` — but
  the workspace that builds it is pnpm's.

## What changes

Source code is untouched. Nothing under `src/` or `tests/` calls a package manager:
`tests/cli.entry.test.ts` runs `node node_modules/tsup/dist/cli-default.js` directly, and no
other test spawns `npm`.

1. **`package.json`** — add `"packageManager": "pnpm@12.23.0"` (the version `pnpm/action-setup`
   reads in CI, and the version a `corepack`-free developer is told to install). `prepack`
   becomes `pnpm run build`. Everything else — `engines.node`, `bin`, `files`,
   `publishConfig` — stays byte-identical.
2. **Lockfile** — `pnpm-lock.yaml` replaces `package-lock.json`, and `package-lock.json` is
   deleted and added to `.gitignore` as `/package-lock.json`, so a stray `npm install`
   cannot put a second lockfile back into the tree. `*.log` already covers
   `pnpm-debug.log`.
3. **`pnpm-workspace.yaml`** (new) — one package, no `packages` field (the root package is
   the workspace). It exists for `allowBuilds`, because pnpm 11 replaced
   `onlyBuiltDependencies` with a map and fails an install that reaches an unreviewed build
   script with `ERR_PNPM_IGNORED_BUILDS`. `esbuild` declares
   `"postinstall": "node install.js"` and reaches us through `tsup` → `rollup`/`esbuild`,
   so the file starts as:
   ```yaml
   allowBuilds:
     esbuild: true
   ```
   The exact set is whatever the first `pnpm install` names — pnpm writes the unlisted
   entries into this file as placeholders, and each one gets `true` only after reading what
   its script does.
4. **`.github/workflows/test.yml`**
   - One `pnpm/setup@v3` step supplies pnpm, Node 24 and the store cache, and runs the
     install itself: `runtime: node@24`, `cache: true`, `require-lockfile: true` (which is
     `pnpm install --frozen-lockfile`, plus a hard failure when the lockfile is absent, so
     it cannot silently resolve unpinned dependencies).
   - The former `lockfile-sync` job is deleted. It existed because `npm ci`'s
     "lockfile out of sync" message was unhelpful; `pnpm install --frozen-lockfile`
     names the dependency and both specifiers (`ERR_PNPM_OUTDATED_LOCKFILE`), so the
     separate diff job was only buying a canonical-form check for a whole extra job.
   - `pnpm run typecheck && pnpm test` → `pnpm typecheck && pnpm test`; `pnpm run
     build` → `pnpm build`.
   - The tarball assertion stops grepping `npm notice` lines. `pnpm pack --out
     /tmp/packed.tgz` writes the real tarball, `tar -tzf` lists it, and one `node -e`
     reports every missing path (`::error::tarball is missing: …`) before exiting.
     `--dry-run --json` was rejected: pnpm's docs say `--json` leaves lifecycle output
     (prepack builds `dist/`) interleaved with the JSON, so a single `JSON.parse` of
     stdout is not safe.
5. **`.github/workflows/publish.yml`** — the same `pnpm/setup@v3` step with
   `require-lockfile: true` and no `cache:` (a release saves a store nothing reuses, and a
   restore only hits when the same lockfile was tested under the same key), then the tag
   check, `pnpm test`, and `pnpm publish --provenance --no-git-checks`. `registry-url` went
   away with `actions/setup-node`: the registry comes from `publishConfig` in `package.json`
   and the credential is the OIDC token, not a `.npmrc` entry. The version check against the
   release tag, and the OIDC `id-token: write` permission, are unchanged. `--no-git-checks`
   is required: pnpm validates that the working tree is clean before publishing, and the
   install that ran one step earlier should not be able to fail the release on a file it
   touched.
6. **Docs** — `README.md` and `README.zh-CN.md` development sections (`pnpm install`,
   `pnpm build`, `pnpm dev -- image generate --help`, and the `pnpm pack --dry-run` line),
   and `docs/guides/release.md` (`pnpm install --frozen-lockfile`, `pnpm test`,
   `pnpm version <x.y.z> --no-git-tag-version`, `git add package.json pnpm-lock.yaml`,
   the pnpm publish wording). Consumer-facing lines stay: `npm install -g
   @yandy0725/mediagen-cli`, `npx skills add yandy/mediagen-cli`, and the same line in
   `skills/mediagen/SKILL.md`. npm is still how the package is installed and run.

## Approaches

**Where pnpm comes from in CI.** A: `pnpm/action-setup@v6` alongside the existing
`actions/setup-node@v7`. B: `pnpm/setup@v3`, one step that installs pnpm *and* Node.
B was chosen, after A had been picked first and shipped green. A's appeal was that it is a
two-line addition to a workflow shape that already works; what it costs is the ordering
footgun (`cache: pnpm` cannot work before pnpm exists, which needed a comment in both
files), a store-only cache, and a plain download of the pnpm binary. B verifies that
binary against npm's signature and checksum, caches the store *and* the pnpm executable,
carries pnpm 11+'s lockfile-verification cache, and is what `pnpm/action-setup`'s own
release notes point users at. Its cost: it needs pnpm >= 11 (this repo pins 12.23.0) and
Node arrives through `pnpm runtime set` rather than the Actions tool cache. `install:
false` keeps the install explicit, and since the switch landed while a push was pending,
the round trips were the same.

Revised again before merge, on the user's call: the setup step now also runs the install
(`require-lockfile: true`; no `install: false`, no separate `pnpm install --frozen-lockfile`
step). My `install: false` reasoning was that a named step attributes a failure better, but
the failing step prints pnpm's own error either way, and `require-lockfile` adds a guard I
did not have: with no lockfile at all it fails instead of resolving unpinned dependencies.

**The publish command.** A: keep `npm publish --provenance`, install with pnpm. B: `pnpm
publish --provenance --no-git-checks`. B was chosen — one package manager in the docs,
one command family to keep working, and pnpm 12 publishes over OIDC trusted publishing and
attaches provenance on its own without a token. A is the fallback: if the first release
through B fails at the publish step, that one line goes back to `npm publish`, which is the
`docs/guides/release.md` note already promised there. Nothing else in the workflow depends
on the choice.

## Goals

- `rm -rf node_modules && pnpm install` on a clean clone installs the same dependency tree
  `pnpm-lock.yaml` describes, with no ignored-build warnings.
- `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm pack --dry-run` all pass locally on
  Windows, and the test suite — including `tests/cli.entry.test.ts` building `dist/cli.js`
  through `node_modules/tsup` — needs no edit. A pnpm `node_modules` is symlinks into the
  store; that path must still resolve.
- `pnpm pack --dry-run --json` reports both `dist/cli.js` and `skills/mediagen/SKILL.md`, and
  the CI step asserts exactly those two.
- Both workflow files name pnpm in every dependency-related step and npm in none.
- `git grep -n "package-lock" -- ':!docs/superpowers'` finds nothing outside this spec.
- Before this lands: the whole suite green on the pnpm install, and CI green on the PR —
  including the lockfile-sync job, which is the one that proves `pnpm-lock.yaml` is what
  pnpm would generate from `package.json`.

## Non-goals

- Changing `engines.node` (`>=18`). That is what the built CLI needs to run; pnpm 12 needs a
  newer Node for development, which is a contributor requirement, not a published one.
- A workspace layout, `catalog:`, `overrides`, or any other pnpm feature. One package, one
  lockfile, no new machinery beyond the `allowBuilds` allow-list.
- `.npmrc`. Every setting pnpm reads from a project file belongs in `pnpm-workspace.yaml`
  as of pnpm 11; auth, registry and proxy settings are the only `.npmrc` residents, and we
  have none.
- Touching `dependabot.yml`. Its `npm` ecosystem already updates `pnpm-lock.yaml`.
- Rewriting historical specs under `docs/superpowers/` — they record what was true when
  written.

## Anti-goals (would make this a failure even if it ships)

- Any npm command left in CI, or a lockfile-sync job that passes because it compares the
  wrong file. A green `lockfile-sync` that diffs a deleted path is worse than no job.
- A published tarball that no longer carries `dist/` or `skills/`. pnpm copies the packed
  manifest and strips `packageManager` and the publish-lifecycle scripts from it (its
  "manifest obfuscation" default); that is fine, but it means the tarball assertion has to
  be re-proven on the pnpm path rather than assumed to still hold.
- `--skip-manifest-obfuscation`-style workarounds, `dangerouslyAllowAllBuilds: true`, or
  `--ignore-scripts` in CI to make a red step green. Each hides a real check.
- Editing `tests/cli.entry.test.ts` to route around a pnpm layout. If a test needs a change,
  that is a finding to report, not a fix to slip in.

## Verification

Local, in this branch:

1. `pnpm install` — no ignored-build warning; `pnpm-lock.yaml` created; `package-lock.json`
   gone.
2. `pnpm typecheck && pnpm test` — same suite as before, 686+ tests.
3. `pnpm build`, then `pnpm pack --dry-run --json`, then the same `node -e` assertion the
   workflow runs, run by hand.
4. `pnpm install --lockfile-only --ignore-scripts && git diff --exit-code -- pnpm-lock.yaml`
   — clean, which is what the CI job will do.
5. `pnpm publish --dry-run --provenance --no-git-checks` — confirms the manifest, the packed
   file list and the lifecycle scripts, without touching the registry. (It stops before
   upload; the OIDC path itself can only be proven by the first real release.)

The publish command is the one thing CI cannot pre-verify. It is why the fallback line is
written down here and in `docs/guides/release.md`.

## Left to the builder

- The exact `allowBuilds` entries, after reading what each flagged script does.
- The shape of `pnpm pack --dry-run --json`, which decides the `node -e` one-liner. Confirm
  the field names by running it, do not guess.
- Where the pnpm note sits in each README's development section: one line at the top
  ("this repo uses pnpm; pnpm is pinned in `package.json`") versus nothing at all.
- Whether `pnpm/action-setup@v6` is pinned to `@v6` or `@v6.1.1` — both work; the repo's
  existing actions use major tags.
