# Review policy

Shepherd-specific rules for the PR critic and the plan reviewer. They add to the built-in review
contract and never replace it. Both read this file from the base commit, so an edit takes effect
only after it merges.

## What failure means here

Treat these as important (blocking), whatever the size of the change:

- **Sync work on the server loop.** The server is one Bun event loop that also pumps every web
  terminal. `execFileSync`, `spawnSync`, `execGitSync` or an unbounded `readFileSync` on a request,
  WebSocket, poller or timer path freezes typing for all sessions. Use `execFileAsync` /
  `timedAsync` (`src/instrument.ts`). Boot-time code, scripts and tests are exempt.
- **Auth or membrane bypass.** An HTTP route or WebSocket outside the operator-auth gate
  (`src/operator-auth.ts`); a widened loopback agent ingress; a spawn that skips the membrane
  (`src/spawn-membrane.ts`) or `apiKeyFailClosed`; an unattended role that ingests untrusted input
  without `dontAsk` and scoped tools; server-side git not routed through `src/safe-git.ts`.
- **Untrusted text read as instructions.** Issue, PR or comment bodies, commit subjects, PTY output
  or agent-written files embedded in a prompt outside `fenceUntrusted()` (`src/untrusted.ts`), or
  with the fence stripped. Only base-committed repo policy like this file rides unfenced.
- **Agent-side merges.** Any agent prompt, role or code path that merges, approves or arms
  auto-merge on a pull request. Only the operator or the server's merge train merges.
- **Missing EN+DE copy.** A user-facing string (UI, tooltip, server notification or push payload)
  that is hardcoded or not in both `ui/messages/{en,de}.json` (or `extension/messages/`).
  Agent-facing prompts and generated artifacts are exempt.
- **Contract drift.** A server route or payload shape changed without the matching
  `contracts/openapi.yaml` edit, or a contract edit without regenerated derived specs and the
  synced native copy.

## Evidence

- Every finding cites `path:line` and names the rule above (or the built-in pass) it breaks.
- Verify before raising: read the code path. A suspicion you could not confirm goes in the review
  body as a limitation, not in the findings.
- Plan reviews cite the plan section and the code by path and symbol.

## Skip

CI and the git hooks already check these. Do not raise them:

- Formatting (Prettier), ESLint, type errors (`tsc`, `svelte-check`).
- EN/DE catalog key parity. A string that never reached a catalog is still a finding above.
- fallow findings: dead code, duplication, complexity.
- Branch hygiene, rebase state, commit message format.
- Derived-contract regeneration checks (`check:contract-swift`, `check:contract-rust`,
  `sync-contract.sh --check`).
- Whether tests pass. CI runs the suites.

## Nits

- At most 5 per review, never blocking.
- Pick the ones worth reading: a misleading name or comment, copy that breaks the hover-text rule
  (`.claude/rules/ui-design-system.md` rule 6), a dead branch the diff introduced.
