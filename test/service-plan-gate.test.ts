import { expect, test } from "bun:test";
import {
  composeSystemPrompt,
  PLAN_GATE_DIRECTIVE_INTERACTIVE,
  PLAN_GATE_DIRECTIVE_AUTO,
  planBlockInstructions,
} from "../src/service";

test("plan-gate interactive directive replaces autopilot directive", () => {
  const p = composeSystemPrompt(true, { planGate: "interactive" });
  expect(p).toContain("plan-gate-directive");
  expect(p).toContain(".shepherd-plan.md");
  expect(p).not.toContain("autopilot-directive"); // suppressed during planning
});
test("plan-gate auto variant skips human Q&A", () => {
  const p = composeSystemPrompt(true, { planGate: "auto" });
  expect(p).toContain(PLAN_GATE_DIRECTIVE_AUTO.slice(0, 24));
  expect(p).not.toContain("autopilot-directive");
});
test("no plan gate → unchanged autopilot behavior", () => {
  const p = composeSystemPrompt(true);
  expect(p).toContain("autopilot-directive");
  expect(p).not.toContain("plan-gate-directive");
});
test("interactive directive references both reviewer and not-implementing-yet", () => {
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE).toContain("reviewer");
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE.toLowerCase()).toContain("aligned");
});
test("#1812 B/H: both plan-gate directives list Out-of-Scope + testing-seams schema sections", () => {
  // Content assertions on the RENDERED directive text (NOT the self-referential
  // planGateDirective*("claude") === constant guard, which stays green regardless).
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    expect(d).toContain("out of scope");
    expect(d).toContain("testing seams + decisions");
    // pre-existing schema sections still present (additive change, nothing dropped)
    expect(d).toContain("success criteria");
  }
});
test("interactive directive makes the agent ask actively, not park questions in the plan", () => {
  // names AskUserQuestion as the choice-style mechanism (but not the exclusive channel)
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE).toContain("AskUserQuestion");
  // forbids parking open/unresolved questions in the plan file
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE.toLowerCase()).toContain("unresolved");
  // but explicitly still permits stated assumptions / resolved decisions
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE.toLowerCase()).toContain("assumption");
});

// ─── planBlockInstructions helper ───────────────────────────────────────────

test("planBlockInstructions(AUTO) contains question-form and sidecar filename", () => {
  const t = planBlockInstructions({ allowQuestionForm: true });
  expect(t).toContain("question-form");
  expect(t).toContain(".shepherd-plan-blocks.json");
});

test("planBlockInstructions(INTERACTIVE) has no question-form, has same-turn coupling + no-park phrase", () => {
  const t = planBlockInstructions({ allowQuestionForm: false });
  expect(t).not.toContain("question-form");
  expect(t).toContain(".shepherd-plan-blocks.json");
  // same-turn write coupling — load-bearing
  expect(t).toContain("same turn");
  // questions asked live, not parked
  expect(t.toLowerCase()).toContain("ask questions live");
});

test("PLAN_GATE_DIRECTIVE_INTERACTIVE does NOT contain question-form", () => {
  expect(PLAN_GATE_DIRECTIVE_INTERACTIVE).not.toContain("question-form");
});

test("PLAN_GATE_DIRECTIVE_AUTO DOES contain question-form", () => {
  expect(PLAN_GATE_DIRECTIVE_AUTO).toContain("question-form");
});

test("both directives contain sidecar filename and same-turn coupling phrase", () => {
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    expect(d).toContain(".shepherd-plan-blocks.json");
    expect(d).toContain("same turn");
  }
});

test("planBlockInstructions instructs against diff and code blocks (no-diff-blocks guard)", () => {
  // both variants share the same no-diff guidance
  for (const allowQuestionForm of [true, false]) {
    const t = planBlockInstructions({ allowQuestionForm });
    // must say not to use diff/code blocks
    expect(t.toLowerCase()).toContain("do not use");
    expect(t).toContain("diff");
    expect(t).toContain("annotated-code");
  }
});

// ─── Provider-aware directive delivery (TASK-413) ────────────────────────────

test("agentProvider:'claude' is byte-identical to the default (Claude regression)", () => {
  // The new opt must NOT perturb any existing Claude caller's system prompt.
  for (const opts of [
    { research: true },
    { planGate: "interactive" as const },
    { planGate: "auto" as const },
    {},
  ]) {
    expect(composeSystemPrompt(true, { ...opts, agentProvider: "claude" })).toBe(
      composeSystemPrompt(true, opts),
    );
  }
});

test("codex research directive drops the 'sub-agents' phrasing; claude keeps it", () => {
  const codex = composeSystemPrompt(false, { research: true, agentProvider: "codex" });
  const claude = composeSystemPrompt(false, { research: true, agentProvider: "claude" });
  expect(codex).toContain("<research-directive>");
  expect(codex).toContain("attended RESEARCH task");
  expect(codex).not.toContain("sub-agents");
  expect(claude).toContain("sub-agents");
});

test("codex interactive plan-gate hardens the stop clause and omits AskUserQuestion", () => {
  const codex = composeSystemPrompt(false, {
    planGate: "interactive",
    agentProvider: "codex",
  });
  expect(codex).toContain("<plan-gate-directive>");
  expect(codex).toContain("Do NOT write or modify ANY code this turn");
  expect(codex).not.toContain("AskUserQuestion");
  expect(codex).toContain("Once all concrete questions are answered");
  expect(codex).toContain("do not ask for a generic final confirmation");
  expect(codex).toContain("write `.shepherd-plan.md` in the same turn");
  // Claude keeps the original AskUserQuestion phrasing and has no extra stop clause.
  const claude = composeSystemPrompt(false, {
    planGate: "interactive",
    agentProvider: "claude",
  });
  expect(claude).toContain("AskUserQuestion");
  expect(claude).not.toContain("generic final confirmation");
});

test("codex auto plan-gate also gets the hardened stop clause (unattended path, no human backstop)", () => {
  const codex = composeSystemPrompt(false, { planGate: "auto", agentProvider: "codex" });
  expect(codex).toContain("<plan-gate-directive>");
  expect(codex).toContain("running unattended");
  expect(codex).toContain("Do NOT write or modify ANY code this turn");
  // Claude's auto variant keeps the original phrasing — no extra stop clause.
  expect(composeSystemPrompt(false, { planGate: "auto", agentProvider: "claude" })).not.toContain(
    "Do NOT write or modify ANY code this turn",
  );
});

test("planBlockInstructions(INTERACTIVE) drops AskUserQuestion for codex, keeps it for claude", () => {
  expect(planBlockInstructions({ allowQuestionForm: false, agentProvider: "codex" })).not.toContain(
    "AskUserQuestion",
  );
  expect(planBlockInstructions({ allowQuestionForm: false, agentProvider: "claude" })).toContain(
    "AskUserQuestion",
  );
});

// ─── operator-language injection (Task 4, issue #1586) ──────────────────────

test("en is byte-identical: composeSystemPrompt with/without explicit operatorLanguage:'en'", () => {
  const representativeOpts = [
    { planGate: "interactive" as const },
    { planGate: "auto" as const },
    {},
    { agentProvider: "codex" as const },
    { planGate: "interactive" as const, agentProvider: "codex" as const },
  ];
  for (const opts of representativeOpts) {
    const withoutLang = composeSystemPrompt(false, opts);
    const withEnLang = composeSystemPrompt(false, { ...opts, operatorLanguage: "en" });
    expect(withEnLang).toBe(withoutLang);
    expect(withoutLang).not.toContain("operator-language");
    expect(withEnLang).not.toContain("operator-language");
  }
});

test("en is byte-identical: planBlockInstructions with/without explicit operatorLanguage:'en'", () => {
  for (const allowQuestionForm of [true, false]) {
    const withoutLang = planBlockInstructions({ allowQuestionForm });
    const withEnLang = planBlockInstructions({ allowQuestionForm, operatorLanguage: "en" });
    expect(withEnLang).toBe(withoutLang);
  }
});

test("import-time PLAN_GATE_DIRECTIVE constants render as 'en' regardless of env (import-time-constant trap)", () => {
  // These are computed at module-import time with the literal "en" default — never config.operatorLanguage.
  // This documents the contract: they must never carry the German directive or field-discipline text,
  // even when SHEPHERD_OPERATOR_LANGUAGE=de is set in the environment.
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    expect(d).not.toContain("operator-language");
    // visualBlockLanguageLine("de")'s distinctive marker — must never appear in the "en"-rendered constant.
    expect(d).not.toContain("write ONLY these natural-language fields");
  }
});

test("de injects <operator-language> naming German, for both claude and codex", () => {
  const claude = composeSystemPrompt(false, { operatorLanguage: "de" });
  const codex = composeSystemPrompt(false, {
    operatorLanguage: "de",
    agentProvider: "codex",
  });
  for (const p of [claude, codex]) {
    expect(p).toContain("<operator-language>");
    expect(p).toContain("German");
  }
});

test("de plan sidecar instructions carry the field-discipline verbatim-fields line", () => {
  const t = planBlockInstructions({ allowQuestionForm: true, operatorLanguage: "de" });
  for (const field of [
    "type",
    "id",
    "tone",
    "change",
    "path",
    "mermaid.source",
    "method",
    "surface",
    "kind",
  ]) {
    expect(t).toContain(field);
  }
});

// Worktree git-stash safety notice (#1632) — a global git-mechanism invariant. Since #2002 a
// Claude spawn gets it as a PreToolUse DENIAL instead (scripts/tool-guard.mjs, pinned in
// test/tool-guard.test.ts); the block still rides every spawn variant the guard cannot reach —
// Codex, and any install with SHEPHERD_TOOL_GUARD=0 — regardless of research /
// plan-gate / autopilot state.
const NO_GUARD = { toolGuard: false } as const;
test("worktree-stash-notice rides every spawn variant the guard cannot reach", () => {
  const variants = [
    composeSystemPrompt(false, NO_GUARD), // plain code spawn
    composeSystemPrompt(true, NO_GUARD), // autopilot
    composeSystemPrompt(false, { ...NO_GUARD, research: true }), // research
    composeSystemPrompt(true, { ...NO_GUARD, planGate: "interactive" }), // plan gate
    composeSystemPrompt(false, { agentProvider: "codex" }), // codex: no hook mechanism
  ];
  for (const p of variants) {
    expect(p).toContain("<worktree-stash-notice>");
    expect(p).toContain("refs/stash");
  }
  // And it is GONE where the deny reaches — never both.
  expect(composeSystemPrompt(false)).not.toContain("<worktree-stash-notice>");
});

test("worktree-stash-notice recommends read-only + create/apply, never store or bare stash", () => {
  const p = composeSystemPrompt(false, NO_GUARD);
  // Read-only inspection is the primary safe path.
  expect(p).toContain("git show <ref>:<path>");
  expect(p).toContain("git diff <ref>");
  expect(p).toContain("git worktree add");
  // Safe shelve = create (tracked-only, prints a SHA) + apply <sha>.
  expect(p).toContain("git stash create");
  expect(p).toContain("git stash apply <sha>");
  // `git stash store` writes the shared stack — only ever named as the thing NOT to do.
  expect(p).toContain("never `git stash store`");
  expect(p).not.toContain("use `git stash store`");
  // Bare stash/pop explicitly prohibited.
  expect(p).toContain("never bare `git stash`");
});

test("both plan-gate directives tell the planner to reference code by path + symbol", () => {
  // The reviewer is barred from raising location findings, so a planner still emitting line
  // numbers produces noise that cannot be acted on. Both directives must carry the rule.
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    expect(d).toContain("FILE PATH + SYMBOL");
    expect(d).toContain("never by line number");
    // The stripping claim must stay QUALIFIED: stripPlanLineRefs only removes refs bound to an
    // extension-bearing path, so `Makefile:88` and `foo.ts (line 411)` survive (pinned in
    // plan-gate-prompt.test.ts). An unqualified "line numbers are stripped" would promise a
    // guarantee the code does not make.
    expect(d).toContain("path-attached line refs are stripped");
    expect(d).not.toContain("line numbers are stripped");
  }
});

// tmpfs inode safety (#1862) — like the stash notice, a host-filesystem invariant that must ride
// EVERY spawn on EVERY provider. Provider divergence here is wording only, never suppression: an
// exhausted inode table bricks the session regardless of which agent caused it.
test("tmpfs-worktree-notice rides every spawn variant the guard cannot reach", () => {
  const variants = [
    composeSystemPrompt(false, NO_GUARD), // plain code spawn
    composeSystemPrompt(true, NO_GUARD), // autopilot
    composeSystemPrompt(false, { ...NO_GUARD, research: true }), // research
    composeSystemPrompt(true, { ...NO_GUARD, planGate: "interactive" }), // plan gate
    composeSystemPrompt(false, { agentProvider: "codex" }), // codex
    composeSystemPrompt(true, { agentProvider: "codex" }), // codex + autopilot
  ];
  for (const p of variants) {
    expect(p).toContain("<tmpfs-worktree-notice>");
    // Both prohibitions ride every variant — the provider split is framing only.
    expect(p).toContain("git worktree add");
    expect(p).toContain("pnpm install");
  }
  expect(composeSystemPrompt(false)).not.toContain("<tmpfs-worktree-notice>");
});

test("tmpfs-worktree-notice narrows the scratchpad instruction for claude, stands alone for codex", () => {
  const claude = composeSystemPrompt(false, NO_GUARD);
  // Claude receives the harness "Scratchpad Directory" block, so the notice must NARROW it rather
  // than contradict it — an agent handed two conflicting absolutes picks one arbitrarily.
  expect(claude).toContain("Scratchpad Directory instruction stands for ordinary temporary files");

  // Codex never receives that block, so referencing it would name something the agent never saw.
  const codex = composeSystemPrompt(false, { agentProvider: "codex" });
  expect(codex).not.toContain("Scratchpad Directory");
  expect(codex).toContain("hard inode cap");
});

test("tmpfs-worktree-notice tells claude to carry the constraint into sub-agent prompts", () => {
  // Load-bearing: a dispatched sub-agent receives Claude Code's scratchpad block but NONE of this
  // composed prompt, so without this clause the notice misses the likeliest actor entirely.
  const claude = composeSystemPrompt(false, NO_GUARD);
  expect(claude).toContain("Sub-agents do NOT inherit this instruction");
  expect(claude).toContain("restate this constraint in that sub-agent's prompt");

  // Codex spawns don't dispatch sub-agents, so the clause would be noise there.
  const codex = composeSystemPrompt(false, { agentProvider: "codex" });
  expect(codex).not.toContain("Sub-agents do NOT inherit");
});

test("tmpfs-worktree-notice explains the inode failure mode, not just the prohibition", () => {
  // The whole reason this is hard to diagnose: bytes look fine, inodes are gone.
  const p = composeSystemPrompt(false, NO_GUARD);
  expect(p).toContain("ENOSPC");
  expect(p).toContain("df -i");
});

test("#1947 both plan-gate directives carry the density budget", () => {
  // The mandated section list is a floor with no ceiling, so a planner satisfies it by padding
  // (observed: 32.6 KB, 28 success criteria, three "why not X" sections, an addressed-findings
  // ledger). planSteerText says the same thing but only on REWORK rounds — these directives are
  // the only reach into round 1.
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    expect(d).toContain("success criteria are verifiable checks");
    expect(d).toContain("record decisions rather than the arguments for them");
    expect(d).toContain('"why not X" essay');
    expect(d).toContain("no ledger of which finding each change answers");
    // The budget must never license dropping a mandated section — the section list stands.
    expect(d).toContain("testing seams + decisions");
  }
});

test("#1947 the density budget states no numeric size cap", () => {
  // Deliberate: a byte/count target is arbitrary and unverifiable, and a planner up against a cap
  // trims substance (out of scope, risks) rather than padding. Guard against one creeping in.
  // Scoped to the budget paragraph itself (it is one line, terminated by its own newline) so an
  // unrelated number elsewhere in the directive cannot fail this with a misleading message.
  for (const d of [PLAN_GATE_DIRECTIVE_INTERACTIVE, PLAN_GATE_DIRECTIVE_AUTO]) {
    const start = d.indexOf("Keep the plan dense:");
    expect(start).toBeGreaterThan(-1);
    const budget = d.slice(start, d.indexOf("\n", start));
    expect(budget).not.toMatch(/\d/);
    expect(budget.toLowerCase()).not.toContain("at most");
    expect(budget.toLowerCase()).not.toContain("no more than");
  }
});

test("Codex delivers one question directive across attended task modes", () => {
  for (const opts of [
    {},
    { planGate: "interactive" as const },
    { research: true },
    { epicAuthoring: "shape" },
  ]) {
    const prompt = composeSystemPrompt(false, { agentProvider: "codex", ...opts });
    expect(prompt.match(/request_user_input_async/g)).toHaveLength(1);
  }
  expect(composeSystemPrompt(true, { agentProvider: "codex" })).not.toContain(
    "request_user_input_async",
  );
});
