// Repo-scoped PreToolUse(Bash) hook (#4579): refuse an unqualified `bun test` in this repo.
//
// Plain `bun test` discovers the wrong file set here (UI/extension tests need Vitest), so CLAUDE.md
// → Verify forbids it. A `permissions.deny` would bind under skip-permissions (#4578) but carries no
// message and matches only the literal command, hence a hook. Registered in `.claude/settings.json`,
// NOT in the global `scripts/tool-guard.mjs`: that guard runs in every managed repo, where plain
// `bun test` may be right. Interpreter is `bun`: without it on PATH, `bun test` can't run either.
//
// Fails open like the tool guard, whose quote/heredoc-aware `segments()` this reuses: a mention as
// data (commit message, heredoc, `echo`) or an unparseable command yields no decision.
import {
  hookOutput,
  segments,
  type ToolGuardDenial,
  type ToolGuardEvent,
} from "../../scripts/tool-guard.mjs";

export const BARE_BUN_TEST_REASON =
  "Unqualified `bun test` is refused in this repo: it discovers the wrong file set (UI/extension " +
  "tests need Vitest). Name the files: `bun test ./test/<file>.test.ts`. See CLAUDE.md → Verify.";

/** `bun test` flags whose value may follow as the next word (`-t foo`, `--timeout 5000`). */
const VALUE_FLAGS = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "--seed",
  "--coverage-reporter",
  "--coverage-dir",
  "--reporter",
  "--reporter-outfile",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--shard",
  "--timings",
  "--parallel-delay",
  "--preload",
]);

/** Drop leading `VAR=x` assignments, `env` and `timeout <duration>`. */
function commandWords(segment: string): string[] {
  const w = segment.split(/\s+/).filter(Boolean);
  let i = 0;
  for (;;) {
    const c = w[i];
    if (c === undefined) return [];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(c) || c === "env") i++;
    else if (c === "timeout") i += 2;
    else return w.slice(i);
  }
}

/** Does this `bun test` argument list name no path or filter? */
function isUnqualified(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (/^\d*[<>]/.test(a)) {
      if (/^\d*[<>]+&?$/.test(a)) i++; // bare redirection operator: skip its target too
      continue;
    }
    if (a.startsWith("-")) {
      if (!a.includes("=") && VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return false;
  }
  return true;
}

export function decideBareBunTest(
  event: ToolGuardEvent | null | undefined,
): ToolGuardDenial | null {
  if (event?.tool_name !== "Bash") return null;
  const command = event.tool_input?.command;
  if (typeof command !== "string") return null;
  for (const segment of segments(command)) {
    const w = commandWords(segment);
    if (w[0] === "bun" && w[1] === "test" && isUnqualified(w.slice(2))) {
      return { permissionDecision: "deny", permissionDecisionReason: BARE_BUN_TEST_REASON };
    }
  }
  return null;
}

if (import.meta.main) {
  try {
    const out = hookOutput(decideBareBunTest(JSON.parse(await Bun.stdin.text())));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // fail open on malformed input
  }
}
