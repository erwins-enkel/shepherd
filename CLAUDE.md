# Shepherd

Five Bun/Node packages, each with its own deps and lockfile: root (herdr/server, `bun`), `ui/`
(SvelteKit), `extension/`, `docs-site/` (Astro Starlight, docs.shepherd.run) and `site/` (Astro,
the marketing site). Plus `native/`, a Swift package (`ShepherdKit`) generated from
`contracts/openapi.swift.yaml` (derived from `contracts/openapi.yaml` by
`bun run gen:contract-swift`) — build and test it with `swift build --package-path native` and
targeted `swift test --package-path native --filter <test>`, never with `bun`. See `native/README.md`. And `cli/`, the Rust
`shepherd` CLI (Cargo crate), whose client is generated at build time from
`contracts/openapi.rust.yaml` — see `docs/cli.md`. And `android/`, the Android app (Gradle, Kotlin) —
see [Android](#android).

> Conventions for UI, i18n, feature announcements and the glossary live in `.claude/rules/` and
> load automatically when you touch the files they govern. They are published under
> **Reference** on the docs site.

**Every iOS build distributed through TestFlight must include build-specific release notes in
App Store Connect's `What to Test` field**, readable in the TestFlight app. This applies to
nightly, after-merge, manual and preview uploads. Summarize changes since the previous
distributed build, fixes and relevant testing instructions; a GitHub changelog or CI artifact
alone does not satisfy this requirement. Verify the notes on the matching version/build before
considering the release complete. See [the TestFlight release checklist](native/docs/testflight-ios.md#release-notes-required-for-every-build).

## Verify

**Locally, run only affected tests with explicit file paths or test filters.** Select tests
for the changed behavior, its callers and regressions; when server + UI are affected, select
tests in both packages. Leave full suites (including browser suites) and `clippy --all-targets`
to GitHub CI unless the user explicitly requests a full local run. To check a behavior change by
running the app, follow `.claude/skills/verify/SKILL.md`. For documentation-only
changes, relevant static checks suffice. Report which tests ran and which checks remain in CI.

| Package      | Targeted local test command (replace placeholders)                         |
| ------------ | -------------------------------------------------------------------------- |
| Root         | `bun test ./test/<file>.test.ts` (multiple explicit files allowed)         |
| `ui/`        | `bun run test <path>` from `ui/`; optionally `--project node` or `browser` |
| `extension/` | `bun run test <path>` from `extension/`                                    |
| `native/`    | `swift test --package-path native --filter <TestClass/testMethod>`         |
| `cli/`       | `cargo test --locked --manifest-path cli/Cargo.toml <testfilter>`          |
| `android/`   | `./gradlew :app:testDebugUnitTest --tests '*<TestClass>'` from `android/`  |

Never run unqualified `bun test`: it discovers the wrong file set, and UI/extension tests
require Vitest. Do not use root `bun run test <file>` to narrow a run: that script already
includes all of `./test`. In UI/extension, `bun run test <path>` forwards the selection to
`vitest run`. Check the runner output to confirm the intended tests actually ran.

Run relevant lint/check commands for changed code: scope ESLint and Prettier to changed files;
use `bun run typecheck` at root or `bun run check` in UI/extension when type checks are needed.
`native/` is Swift: use `swift build --package-path native` and filtered Swift tests, never Bun.
`cli/` is Rust: use Cargo, never Bun; Rust contract changes need relevant CLI checks too.
`bash scripts/check-cli.sh` is the full CI gate (fmt, all-target clippy, full tests), not the
local default. The `Shepherd.app` shell has its own scripts under `native/scripts/`; see
`native/README.md`.

The pre-push hook runs lint, type/build and consistency checks, but no test suites or full
CLI gate. Run affected tests explicitly before pushing; CI supplies full coverage. Keep the
hook enabled and do not treat a successful push as proof that the CI suite passed.

Deps for root, `ui/` and `extension/` install themselves — the `ensure-deps.sh` SessionStart hook runs
`bun install` in root, `ui/` and `extension/` when `node_modules` is absent. It does **not**
cover `docs-site/` or `site/`: run `bun install` there by hand before building or checking
either.

## Android

`android/` is a native Kotlin app (`run.shepherd.android`, Android 10+) in Jetpack Compose, modelled
on the iPhone app and chat only: no terminal, no `/pty` connection. Build and test it with
`./gradlew`, never with Bun. See `android/README.md`.

- **Nothing about the server is hand-typed.** `:client` is generated at build time from
  `contracts/openapi.kotlin.yaml` (derived from `contracts/openapi.yaml` by
  `bun run gen:contract-kotlin`).
- **No text is hard-coded.** `R.string.*` comes from `ui/messages/*.json` at build time. Add a new
  text there, in both languages.
- **Tests:** `:app:testDebugUnitTest`, `:client:test` and `:build-logic:test`, narrowed with
  `--tests`. Run `:app:lintDebug` for changed app code. Port the Swift test cases along with a rule.
- **Parity:** a change to an Android feature updates its entry in `android/parity/`. A new Swift file
  in the iPhone app needs one too. `bun run check:android-parity` prints the table and fails on gaps.
- **Release notes:** a `feat`, `fix` or `perf` pull request that changes the app adds
  `android/release-notes/<topic>.json` with one sentence for testers, `en` and `de`, at most 110
  characters each. CI fails without it.
- **Builds for testers** come from `.github/workflows/android-play.yml`; see `android/PLAYSTORE.md`.

## Before you stop

- Run `bash scripts/check.sh` and fix every failure before you stop. _Why:_ it is this repo's
  gate; in unattended sessions Shepherd's stop gate runs the same command and blocks the stop
  while it is red.

## What the guardrails can't catch

- **Fail closed.** Render error/unreachable paths as explicit failures; never let a swallowed
  error, empty result, or zero count masquerade as success. A swallowed-error lint rule catches
  only empty `catch {}` / `.catch(() => {})`; every other swallow is on you. _Why:_ a failure
  that reads as success raises no alarm until something breaks.
- **Single source of truth.** Derive counts, totals, and dimensions from the data (array length,
  column count) — never hardcode a magic number. _Why:_ a hardcoded number drifts silently when
  the data changes, and no check fails.
- **Keep names and comments honest.** When you change a function's behavior, update its name,
  doc comment, and inline comments to match. _Why:_ the next agent trusts a stale comment over
  the code and builds on the wrong behavior.

## Always work in a worktree

The main checkout stays on a clean `main`: never edit, commit, build or test there. Every task
gets its own git worktree on its own branch — create one under `.claude/worktrees/<name>`
(gitignored) with `git worktree add -b <branch> .claude/worktrees/<name> origin/main`. A session
that already starts inside a worktree (Shepherd-spawned, `claude --worktree`, Codex) stays in it.
Parallel agents never share a worktree. Remove it (`git worktree remove`) once its PR is merged.

## Branch hygiene

Cut every branch from **`origin/main`**, one feature per branch. CI's `branch-hygiene` job
(`scripts/check-branch-hygiene.sh`) refuses merge commits, so rebase to update; it can't catch a
linear branch cut from another feature branch.

## Locale-catalog merge conflicts are real

`ui/messages/*.json` and `extension/messages/*.json` go through a union merge driver
(`scripts/json-union-merge.mjs`) that merges them **by key**, so the usual additive tail
collisions resolve silently during rebase. If you _do_ see a conflict in one of these files, it
is a genuine one — two branches gave the **same** key different values. Resolve it on the merits;
don't just take one side.
