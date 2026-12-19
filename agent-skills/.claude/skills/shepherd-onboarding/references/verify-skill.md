# Stage 2b: verify skill

Shepherd's unattended drain sessions run without Claude Code's built-in skills, so the
built-in `/verify` is gone there. A repo that wants its changes checked by **running the
project** ships its own `.claude/skills/verify/SKILL.md`. This file is the template for it.

**You don't write it in this session.** An epic-authoring session edits no files, so this
works like the CLAUDE.md check:

- If `.claude/skills/verify/SKILL.md` exists and covers the four points below, leave it alone.
- Otherwise fill the template from what you surveyed: the real install, start and test-data
  commands from the manifest, its scripts, the CI workflows and the README. Never guess a
  command. Put the draft in a child slice that **writes** the file, in the same slice as the
  CLAUDE.md fix if there is one. Its acceptance criteria: the skill is followed once from a
  fresh clone, every step that fails is fixed, and anything slow or flaky is reported.
- Greenfield with nothing runnable yet: give that slice `blockedBy` the first product slice.

The four points the skill must cover:

1. It works from a **fresh clone**, with **no screen**, on **test data only**.
2. It **exercises the part that changed**, the way a user would reach it.
3. It tries **one case that should fail**, and checks that it does.
4. It **shows the output or a screenshot** as evidence.

Point at Shepherd's shipped skills by name instead of copying their content: `shepherd-preview`
for exposing a dev server (the `.shepherd-preview` port file) and `shared-browser` for a
logged-in browser. Every Claude session loads both. Drop the surfaces the repo doesn't have.

## Template

````markdown
---
name: verify
description: Check a change by really running <project>, the way a user would — from a fresh clone, headless, on test data. Load before committing or opening a pull request for any change to behavior.
---

# Verify a change by running it

Tests and type checks are not enough: run the project and use the part you changed. Do this
before you commit or open a pull request.

## Ground rules

- **Fresh clone.** Rely only on this checkout and the commands below, not on state left from
  earlier runs or on anything installed by hand.
- **No screen.** Everything runs headless. Use a headless browser for UI changes.
- **Test data only.** Use <throwaway database / state directory / seed command>. Never point at
  production, the operator's data or real accounts, and never export real credentials.

## 1. Install

```bash
<install commands, per package>
```

## 2. Start with test data

```bash
<start command with test-data environment, run in the background>
<seed command, if any>
```

A dev server you want the operator to see goes through the `shepherd-preview` skill (write its
port to `.shepherd-preview`).

## 3. Exercise the part that changed

- **API:** <request against the changed route, e.g. curl>
- **UI:** open it in a headless browser, go through the changed screen, take a screenshot.
  When it needs the operator's logins, use the `shared-browser` skill.
- **CLI:** <run the changed command>
- **Library:** <call the changed function from a scratch script>

## 4. Try one case that should fail

<an example: invalid input, a wrong password, a missing permission> — and check that it fails
the way it should.

## 5. Show the evidence

Paste the command output, or the screenshot path, into the pull request's testing section. Say
which steps you ran and which you couldn't, and why.

## 6. Tear down

Stop everything you started and delete the test data.

If a step is slow or flaky, say so in your report.
````
