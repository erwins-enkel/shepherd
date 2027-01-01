# iOS ↔ PWA parity issues

The iOS app lags the PWA, so every PWA change raises the question of what iOS needs.
`.github/workflows/ios-parity.yml` turns that into GitHub issues labelled `parity`,
`ios-app` and `requires-macos`. The same run files the
[Android issues](#android). All logic lives in `scripts/ios-parity.ts`.

- **New PWA feature → one issue.** A push to `main` that adds a What's-New catalog
  entry (`ui/src/lib/feature-announcements/entries/`) opens `iOS-Parität: <title>`
  with the DE/EN catalog text, the source PR and a decision checklist. The entry is
  already mandatory for every user-facing `feat`, so nothing extra is declared.
- **Other PWA changes → weekly digest.** Every Monday, one issue lists the past seven
  days' `ui/src` commits that added no catalog entry (skipping `docs`, `test`, `ci`
  and `build` commits).
- **Backlog → one-time catch-up.** `bun scripts/ios-parity.ts backfill` lists every
  existing catalog feature in issues of up to 90 features, grouped by release line,
  and links them as sub-issues of an `Epic: iOS ↔ PWA Feature-Parität`.

Each issue carries an `<!-- ios-parity:… -->` marker, so re-runs never duplicate.
Every mode takes `--dry-run`. The workflow's manual dispatch can rerun the digest or a
`features` range.

A user-facing feature merged as `fix:` gets no catalog entry and therefore no
feature issue. It only appears in the weekly digest.

> **The workflow can be switched off on GitHub**, and then files nothing for either app. Check with
> `gh workflow list --all`; `gh workflow enable ios-parity.yml` turns it back on.

## Working the issues

Two stages, so only real iOS work costs a Mac session:

1. **Triage, daily.** A Shepherd schedule runs the repo skill `/ios-parity-triage`
   (`.claude/skills/ios-parity-triage/SKILL.md`). Each run makes up to 20 decisions: feature
   issues first (oldest first), then unchecked digest lines, then unchecked backlog lines (newest
   release line first). It reads the source PR and searches the iOS code under `native/`:
   - **iOS already has it** → comment with the iOS file as evidence, close as completed.
   - **No iOS surface** (server-only, desktop-only, PWA plumbing) → comment with the reason,
     close as not planned.
   - **iOS needs it** → comment with an implementation brief, add `shepherd:auto`.
   - **Product question** → comment with the question and what building it would mean, add
     `parity:decide`.

   Backlog and digest lines are ticked with a short note. A line that needs work or a decision
   gets its own `parity` issue, linked from the line. A collection issue with every line ticked is
   closed, and the epic closes with the last backlog issue. The run closes itself
   (`schedule_noop`) unless a write failed or was rate-limited. `/ios-parity-triage dry-run`
   reports without changing anything.

2. **Implementation, auto-drain.** Issues with `shepherd:auto` are worked one at a time by the
   repo's auto-drain. Their `requires-macos` label sends each one to a connected Mac with Xcode
   (see [machines](../../docs/machines.md#epic-children-on-another-machine)). The PR goes through
   critic and merge like any task and closes the issue.

**Answering a product question.** Filter issues by `parity:decide`. Yes: remove
`parity:decide` and add `shepherd:auto`. The triage comment is the brief the drain session
reads. No: close the issue with a one-line reason.

**Schedule settings.** In the repo's **Repo settings → Schedules**: prompt
`/ios-parity-triage`, daily at 08:00 server time (after the Monday digest), agent Claude
(needed for `schedule_noop`), autopilot on, plan gate off, research off, default model and
effort. Recommended usage limit: up to 80 %, skip when exceeded. Auto-drain must be on for the
repo, with the drain label `shepherd:auto`.

## Android

The Android app gets the same questions, as issues of its own. They never mix with the iOS ones.

|                   | iOS                                   | Android                                                 |
| ----------------- | ------------------------------------- | ------------------------------------------------------- |
| Title             | `iOS-Parität: …`                      | `Android-Parität: …`                                    |
| Labels            | `parity`, `ios-app`, `requires-macos` | `parity:android`, `android-app`, `requires-android-sdk` |
| Marker            | `<!-- ios-parity:… -->`               | `<!-- android-parity:… -->`                             |
| New feature       | one issue per catalog entry           | the same                                                |
| Weekly digest     | one issue                             | one issue, only changes from 2027-01-01 on              |
| Backlog           | `backfill`                            | none                                                    |
| Product questions | `parity:decide`                       | `parity:decide`                                         |

- **No old backlog.** Android was compared with the iPhone app once (#4798). Tracking starts with what
  came after that. What was still missing then is in `android/parity/` and has issues of its own.
- **Triage** is the same schedule and the same skill, `/ios-parity-triage`, with one quota for both apps.
- **The terminal is deliberately left out.** The Android app is chat only, and its terminal opens in the
  browser (`android/parity/terminal.json`). A feature that exists only in the terminal is closed as not
  planned. One that also shows in the chat, a list or a setting is judged on that part.
- **Implementation:** `requires-android-sdk` sends the issue to a machine with the Android SDK. If none
  has it, the drain waits and says so, also when no other machine is registered (see
  [machines](../../docs/machines.md#epic-children-on-another-machine)).

### After the Android app landed on main (Operator, once)

Until then `main` ran the old script, so features merged between the comparison and the landing have no
Android issue yet.

1. Turn the workflow on if it is off. This also resumes the iOS issues:

   ```bash
   gh workflow enable ios-parity.yml
   ```

2. File what came after the comparison. Look at the log of the dry run first, then start it again with
   `dry_run=false`. Existing issues are skipped:

   ```bash
   gh workflow run ios-parity.yml -f mode=features \
     -f base=7c0a055f01afb09922f93d9f3270d993d18cd67c -f dry_run=true
   ```

3. Only if Mondays have passed since 2027-01-01 without a run: file each missed week from an up-to-date
   `main`, with the Monday after it. Try it with `--dry-run` first:

   ```bash
   bun scripts/ios-parity.ts digest --now 2027-01-04
   ```

The first Play build from `main` has its own list: [Google Play](../../android/PLAYSTORE.md).
