# Attended spawns: what operator plugins cost, and a proposed A/B arm for superpowers

**Measured:** 2026-12-09, window 2026-11-09 → 2026-12-09 · **Claude Code:** as installed on the host

**Result.** Attended spawns carry the operator's full global plugin set, which drain spawns have
not carried since #499. On this machine that set adds **≈ 8.5k tokens of resident context per
turn**. That is ≈ 5% of all attended tokens and ≈ 8–9% of attended cost, a lower bound because
cache rewrites after an idle gap are not counted. The superpowers plugin, whose SessionStart hook
injects a "you MUST invoke a skill before any response" booster, accounts for ≈ 1.3k of those
tokens (≈ 1.3% of cost). The other ≈ 7k come from plugins that ship large MCP tool catalogs.

Existing data **cannot** say whether the plugins change outcomes. "Trimmed" and "untrimmed" are the
same split as drain versus attended, so the plugin effect is mixed up with the session mode. No
repo has a plugin allowlist (#3780) set, so attended sessions offer no comparison of their own.
The answer needs an opt-in randomized arm, proposed below. No default changes.

## Resident cost per plugin

Read from one attended session's transcript: the `skill_listing`, `mcp_instructions_delta` and
SessionStart hook attachments, plus the deferred MCP tool names. Tokens ≈ chars/4.

| plugin                  | resident chars | ≈ tokens/turn | what it adds                                             |
| ----------------------- | -------------: | ------------: | -------------------------------------------------------- |
| vercel                  |         18,565 |        ~5,000 | 296 deferred MCP tool names, 43 skills, MCP instructions |
| sentry                  |          5,563 |        ~1,500 | 78 deferred MCP tool names, 8 skills, MCP instructions   |
| superpowers             |          5,069 |        ~1,300 | 3.7k-char SessionStart booster, 15 skills                |
| context7                |          2,160 |          ~550 | MCP instructions, 1 skill                                |
| two more (1 skill each) |           ~780 |          ~200 | skill entries                                            |
| security-guidance       |              0 |             0 | hook only; fires on edits, nothing resident              |
| **total**               |   **≈ 32,000** |   **≈ 8,500** |                                                          |

Median first-turn prefix: 54k tokens untrimmed versus 35k trimmed. That gap also contains the
bundled and personal skill catalogs and the directive differences between drain and attended, so
it is not all plugins.

## What the plugins are used for

837 attended Claude sessions across all repos in the window:

| plugin      | sessions that used it                                                                    |
| ----------- | ---------------------------------------------------------------------------------------- |
| superpowers | 68 (8%) invoked a superpowers skill: brainstorming 31, systematic-debugging 31, others 9 |
| context7    | 55 (7%) called its MCP tools                                                             |
| vercel      | 48 (6%) called its MCP tools, 1 of them in this repo (211 sessions)                      |
| sentry      | 23 (3%) called its MCP tools, none in this repo                                          |

The vercel and sentry catalogs pay for themselves only in a few repos. That case is already covered
by the per-repo plugin allowlist (#3780) and needs no code.

The superpowers booster is mostly ignored: 92% of attended sessions never invoke one of its skills.
**28 of the 31 brainstorming calls were in plan-gated sessions**, where they duplicate the plan
gate's own grill.

## Outcomes by cohort (descriptive, not causal)

| cohort                                   |   n | median tokens | subagents/session | critic rounds/PR (mean) | first CI green |
| ---------------------------------------- | --: | ------------: | ----------------: | ----------------------: | -------------: |
| plugins on, no superpowers skill invoked | 769 |          4.0M |              0.39 |                    1.73 |            76% |
| plugins on, superpowers skill invoked    |  68 |         13.8M |              1.97 |                    2.00 |            71% |
| plugins off (drain trim)                 | 781 |          9.7M |              0.05 |                    1.47 |            86% |

Sessions that invoke systematic-debugging or brainstorming are the harder tasks, so the middle row
is selection-biased. The last row differs from the others in mode (unattended, autopilot), not only
in plugins. Neither comparison isolates the plugin.

## Proposed A/B arm (not built yet)

**Status: blocked on #4442.** The arm needs the generic prompt-experiment seam from #4442: the
experiment registry, the `prompt_experiment_arms` table, the Settings → Session toggle and
`bun run experiment-report`. None of these is on `main` yet, so nothing below is in the code. The arm is planned as experiment `superpowers-off-attended`, off until the operator enables it.

- **Enrolled:** attended Claude task spawns (not drain-trimmed) where superpowers is enabled and
  the repo allowlist doesn't already exclude it. A session would be enrolled once, at create, with
  a 50/50 deterministic arm.
- **Treatment:** the spawn overlay would also switch off every `superpowers@*` plugin, removing
  the SessionStart booster and its skills. No notice would tell the agent, since a notice is a
  confound of its own. Control stays byte-identical to today.
- **Resume / restore:** they would re-apply the frozen arm and never enroll. Turning the toggle off
  would stop new enrollment only.
- **Readout:** through the seam's report (`bun run experiment-report superpowers-off-attended`). At current volume that is
  about 420 sessions per arm per month; read it after four weeks or more. The 1.3% resident-context
  saving is below the noise floor on its own. The signals that matter are session cost (including
  subagents), critic rounds, first-CI-green, plan-gate rounds and time to PR.

## Method and caveats

- Transcripts are `~/.claude/projects/*/<claudeSessionId>.jsonl`, joined to `session_usage`,
  `delivery_facts` and `reviewer_spawns` through the session id (all read-only). Plugin presence is
  classified per session by the superpowers SessionStart attachment in the transcript, not by the
  `auto` flag, which archived rows no longer carry.
- Cost shares price every turn at Opus 5.5 rates: one 1h cache write, then cache reads.
- **Machine-specific:** the figures scale with the operator's own plugins. Re-measure rather than
  quote them.
- **CLI-version-specific:** deferred MCP tool loading keeps tool _schemas_ out of the prefix, but
  the tool _names_ are still listed, which is why a 300-tool plugin still costs ≈ 5k tokens.
