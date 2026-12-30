import { expect, test } from "bun:test";
import {
  buildQueueDirective,
  composeSystemPrompt,
  composeSystemPromptBlocks,
  type ComposeSystemPromptOptions,
} from "../src/service";
import {
  CHARS_PER_TOKEN,
  PROMPT_BLOCK_SEPARATOR,
  estimateTokens,
  joinPromptBlocks,
  measurePromptBlocks,
} from "../src/prompt-budget";
import { SessionStore } from "../src/store";

/** The spawn shapes the instrument has to cover. Every flag the composer branches on appears at
 *  least once, both providers appear, both plan-gate variants appear, and both operator languages
 *  appear — so a block that silently stopped being emitted fails the reconstruction assertion. */
const MATRIX: {
  label: string;
  autopilot: boolean;
  opts: ComposeSystemPromptOptions;
}[] = [
  { label: "attended, bare", autopilot: false, opts: {} },
  { label: "autopilot", autopilot: true, opts: {} },
  { label: "research", autopilot: false, opts: { research: true } },
  {
    label: "epic authoring",
    autopilot: true,
    opts: { epicAuthoring: "draft the epic" },
  },
  { label: "landing repair", autopilot: true, opts: { landingRepair: true } },
  { label: "plain", autopilot: false, opts: { plain: true } },
  {
    label: "plan gate interactive",
    autopilot: true,
    opts: { planGate: "interactive" },
  },
  { label: "plan gate auto", autopilot: true, opts: { planGate: "auto" } },
  {
    label: "build queue + preview + draft + trim",
    autopilot: false,
    opts: { buildQueue: "PUT the steps", previewHint: true, draftMode: true, trimmed: true },
  },
  { label: "epic intent", autopilot: false, opts: { epicIntent: true } },
  {
    label: "codex attended",
    autopilot: false,
    opts: { agentProvider: "codex" },
  },
  {
    label: "codex autopilot + build queue",
    autopilot: true,
    opts: { agentProvider: "codex", buildQueue: "PUT the steps" },
  },
  {
    label: "operator language de",
    autopilot: false,
    opts: { operatorLanguage: "de" },
  },
  // #2002: the mechanism-off shapes. A block leaves the prompt only when the mechanism that
  // replaces it reaches the spawn, so both fallbacks have to stay measurable.
  { label: "tool guard off", autopilot: false, opts: { toolGuard: false } },
  { label: "agent skills off", autopilot: false, opts: { agentSkills: false } },
  {
    label: "no mechanism at all",
    autopilot: true,
    opts: { toolGuard: false, agentSkills: false, previewHint: true, branchRename: true },
  },
  {
    label: "branch rename possible",
    autopilot: false,
    opts: { branchRename: true },
  },
];

// ── the acceptance invariant: the meter cannot drift from what is sent ───────────────────────────

test("#1999 blocks + separators reconstruct the exact emitted payload", () => {
  for (const c of MATRIX) {
    const payload = composeSystemPrompt(c.autopilot, c.opts);
    const blocks = composeSystemPromptBlocks(c.autopilot, c.opts);

    // 1. The parts really do join back into the byte-identical payload.
    expect(joinPromptBlocks(blocks)).toBe(payload);

    // 2. And the RECORDED sizes reconcile to it — per-block sizes plus the separators between them.
    const measured = measurePromptBlocks(blocks);
    const summedChars = measured.blocks.reduce((s, b) => s + b.chars, 0);
    const summedBytes = measured.blocks.reduce((s, b) => s + b.bytes, 0);
    const separators = (blocks.length - 1) * PROMPT_BLOCK_SEPARATOR.length;

    expect(measured.separatorChars).toBe(separators);
    expect(summedChars + separators).toBe(payload.length);
    expect(measured.totalChars).toBe(payload.length);
    expect(summedBytes + separators).toBe(Buffer.byteLength(payload, "utf8"));
    expect(measured.totalBytes).toBe(Buffer.byteLength(payload, "utf8"));
  }
});

test("#1999 every block is named after the tag wrapping it, and names are unique", () => {
  for (const c of MATRIX) {
    const blocks = composeSystemPromptBlocks(c.autopilot, c.opts);
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      expect(b.name).not.toBe("");
      // The instrument's whole value is that a measurement maps back to its text.
      expect(b.text.startsWith(`<${b.name}>`)).toBe(true);
      expect(b.text.endsWith(`</${b.name}>`)).toBe(true);
    }
    expect(new Set(blocks.map((b) => b.name)).size).toBe(blocks.length);
  }
});

// ── the baseline the epic's deletion slices are scored against ───────────────────────────────────

test("#1999 reproduces the epic's measured spawn-payload baseline (chars)", () => {
  // Issue #1999 / epic #2005 state these in CHARACTERS. Bytes are larger (these blocks are em-dash
  // dense), which is exactly why the instrument records both — see the byte assertions below.
  // #2002 moved the situational blocks out: the hazards are denied at the call site by the
  // PreToolUse guard, the PR-time pair and the preview hint load from Shepherd's own skills, and
  // the posture block keeps only its always-on core. The epic's scoreboard therefore moves — these
  // are the numbers it moved TO, against the 8,389 / 9,347 / 13,171 / 6,320 it started from.
  // Plan-gate interactive was 7,130 / 7,198 before #1947 added the density budget to both
  // plan-gate directives (+321 chars) — a deliberate spend that exists to shrink a far larger
  // artifact, the plan itself. Every shape then gained 657 chars / 667 bytes when the
  // steer-provenance notice joined the floor (TASK-2614: pasted steers were being refused).
  // Autopilot then gained 128 chars for rebase-before-every-push (stale pushes burned CI + review).
  // Every shape then gained 552 chars / 558 bytes for the GitHub rate-limit notice (#2860: agents
  // followed Claude Code's `gh api rate_limit` reminder, which misreports on this account).
  // Every shape then gained 209 chars / 211 bytes when the research-first notice stopped letting
  // framework majors pass as "well-established" (#3108).
  // Every shape then gained 324 chars / 326 bytes for the CI-wait notice (#2852: agents polled CI
  // Shepherd already tracks), and 134 chars / 134 bytes more when it said deploy runs stay watchable.
  // Every shape then gained 329 chars / 329 bytes for the operator-files notice (#3997: agents
  // linked reports saved outside the worktree/scratchpad, which the operator cannot open).
  // Research gained 568 chars / 568 bytes for verified GitHub publishing and its fallback (#4358).
  // Every shape then gained 410 chars / 410 bytes for the resource-signals notice, and autopilot
  // shapes the problem-report notice on top (`self_status.resources` / `report_problem`).
  // Every shape then gained 64 chars / 64 bytes when the CI-wait notice named `gh event listen` and
  // told agents to ignore `gh`'s hint to run it (#4704).
  // Every Claude shape then lost 56 chars / 58 bytes, and autopilot 299 / 303 in all, when the
  // self-review clauses became Codex-only (docs/research/self-review-ablation.md).
  const baseline: [string, number, string][] = [
    ["attended Claude", 4771, "4815"],
    ["+ autopilot", 5907, "5957"],
    ["plan-gate interactive", 10367, "10459"],
    ["research", 6148, "6196"],
  ];
  const payloads = [
    composeSystemPrompt(false),
    composeSystemPrompt(true),
    composeSystemPrompt(true, { planGate: "interactive" }),
    composeSystemPrompt(false, { research: true }),
  ];
  payloads.forEach((payload, i) => {
    const [label, chars, bytes] = baseline[i]!;
    const measured = measurePromptBlocks(
      composeSystemPromptBlocks(
        [false, true, true, false][i]!,
        [{}, {}, { planGate: "interactive" as const }, { research: true }][i]!,
      ),
    );
    expect(`${label}: ${measured.totalChars}`).toBe(`${label}: ${chars}`);
    expect(`${label}: ${measured.totalBytes}`).toBe(`${label}: ${bytes}`);
    expect(measured.totalChars).toBe(payload.length);
  });
});

test("#1999 kitchen sink: build queue + preview + draft + trim", () => {
  // The epic quotes 12,042 chars for this shape, but that number is NOT reproducible from the issue:
  // it depends on the (since retired, #3139) house-rules text and on the build-queue directive, whose length
  // varies with the session id / base URL / token baked into its curl commands. So this pins the
  // measurement to an EXPLICIT fixture instead — reproducible from this test forever after.
  const buildQueue = buildQueueDirective({
    sessionId: "00000000-0000-4000-8000-000000000000",
    baseUrl: "http://127.0.0.1:7331",
    autopilot: false,
    agentProvider: "claude",
  });
  const blocks = composeSystemPromptBlocks(false, {
    buildQueue,
    previewHint: true,
    draftMode: true,
    trimmed: true,
  });
  const measured = measurePromptBlocks(blocks);
  // 13,408 before #2001 reworded the context-trim notice (the trim keeps the repo's own skills now,
  // so the notice has to say which skills are gone rather than "all of them"); 13,600 before #2003
  // replaced the build-queue curl tutorial with the queue_write / queue_step tools (10,577), and
  // before #2002 moved the situational blocks behind the guard + skills (3,813); +657 for the
  // steer-provenance notice; +552 for the GitHub rate-limit notice (#2860); +209 for the
  // research-first notice's framework-major clause (#3108); -64 for the retired house-rules block
  // (#3139); +324 for the CI-wait notice (#2852), +134 when it said deploy runs stay watchable;
  // +410 for the resource-signals notice; +64 for `gh event listen` in the CI-wait notice (#4704);
  // -56 when the posture's verify clause became Codex-only (docs/research/self-review-ablation.md).
  expect(measured.totalChars).toBe(6372);
  expect(measured.totalChars).toBe(
    composeSystemPrompt(false, {
      buildQueue,
      previewHint: true,
      draftMode: true,
      trimmed: true,
    }).length,
  );
});

test("#1999 the unconditional floor is every spawn's standing notices", () => {
  // Research is the leanest spawn shape there is; whatever survives it is the floor the epic's
  // progressive-disclosure slice is aiming at.
  const names = composeSystemPromptBlocks(false, { research: true }).map((b) => b.name);
  expect(names).toEqual([
    "engineering-posture",
    "untrusted-content-boundary",
    "steer-provenance-notice",
    "research-first-notice",
    "github-rate-limit-notice",
    "ci-wait-notice",
    "operator-files-notice",
    "resource-signals-notice",
    "research-directive",
  ]);
});

// ── the estimator ────────────────────────────────────────────────────────────────────────────────

test("#1999 token estimate is chars/CHARS_PER_TOKEN, rounded up", () => {
  expect(estimateTokens("")).toBe(0);
  expect(estimateTokens("a")).toBe(1);
  expect(estimateTokens("a".repeat(CHARS_PER_TOKEN))).toBe(1);
  expect(estimateTokens("a".repeat(CHARS_PER_TOKEN + 1))).toBe(2);
  // Totals are the sum of the per-block estimates, not a re-estimate of the joined string.
  const budget = measurePromptBlocks([
    { name: "a", text: "x".repeat(8) },
    { name: "b", text: "y".repeat(4) },
  ]);
  expect(budget.totalTokens).toBe(3);
});

test("#1999 measuring nothing spends nothing", () => {
  expect(measurePromptBlocks([])).toEqual({
    totalChars: 0,
    totalBytes: 0,
    totalTokens: 0,
    separatorChars: 0,
    blocks: [],
  });
});

test("#1999 multi-byte text is counted as chars AND bytes", () => {
  const budget = measurePromptBlocks([{ name: "a", text: "— — —" }]);
  expect(budget.totalChars).toBe(5);
  expect(budget.totalBytes).toBe(11); // three 3-byte em-dashes + two spaces
});

// ── persistence ──────────────────────────────────────────────────────────────────────────────────

const sessionInput = (id: string, desig: string) => ({
  id,
  name: desig,
  prompt: "p",
  repoPath: "/repo",
  baseBranch: "main",
  branch: null,
  worktreePath: "/wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_a",
});

const budgetFor = (sessionId: string, createdAt: number, totalChars: number) => ({
  sessionId,
  delivery: "append-system-prompt" as const,
  totalChars,
  totalBytes: totalChars,
  totalTokens: Math.ceil(totalChars / CHARS_PER_TOKEN),
  blocks: [{ name: "engineering-posture", chars: totalChars, bytes: totalChars, tokens: 1 }],
  createdAt,
});

test("#1999 store: upsert replaces, read joins the session", () => {
  const store = new SessionStore(":memory:");
  const s = store.create(sessionInput("s-1", "TASK-1"));

  store.putSessionPromptBudget(budgetFor(s.id, 1000, 8389));
  store.putSessionPromptBudget(budgetFor(s.id, 2000, 6320)); // a relaunch re-measures

  const read = store.getSessionPromptBudget(s.id);
  expect(read?.totalChars).toBe(6320); // replaced, not accumulated
  expect(read?.createdAt).toBe(2000);
  expect(read?.desig).toBe(s.desig);
  expect(read?.repoPath).toBe("/repo");
  expect(read?.agentProvider).toBe("claude");
  expect(read?.auto).toBe(false);
  expect(read?.blocks).toEqual([
    { name: "engineering-posture", chars: 6320, bytes: 6320, tokens: 1 },
  ]);
  expect(store.listSessionPromptBudgets(50).length).toBe(1);
});

test("#1999 store: list is newest-first and hides measurements with no session", () => {
  const store = new SessionStore(":memory:");
  const a = store.create(sessionInput("s-a", "TASK-A"));
  const b = store.create(sessionInput("s-b", "TASK-B"));
  store.putSessionPromptBudget(budgetFor(a.id, 1000, 100));
  store.putSessionPromptBudget(budgetFor(b.id, 2000, 200));
  // A spawn that was assembled and then refused: measured, but no sessions row ever written.
  store.putSessionPromptBudget(budgetFor("never-spawned", 3000, 300));

  const list = store.listSessionPromptBudgets(50);
  expect(list.map((r) => r.sessionId)).toEqual([b.id, a.id]);
  expect(store.getSessionPromptBudget("never-spawned")).toBeNull();
  expect(store.listSessionPromptBudgets(1).map((r) => r.sessionId)).toEqual([b.id]);
});

// ── #2002: per-family composition ────────────────────────────────────────────────────────────────

/** The blocks whose home moved in #2002, with the mechanism each one moved to. */
const MOVED = [
  "worktree-stash-notice",
  "tmpfs-worktree-notice",
  "single-pr-invariant",
  "manual-steps-notice",
] as const;

const namesFor = (opts: ComposeSystemPromptOptions) =>
  composeSystemPromptBlocks(false, opts).map((b) => b.name);

test("#2002 Claude drops the moved blocks only when the mechanism reaches the spawn", () => {
  const claude = namesFor({ previewHint: true });
  for (const name of MOVED)
    expect(`claude has ${name}: ${claude.includes(name)}`).toBe(`claude has ${name}: false`);
  expect(claude).not.toContain("preview-hint-notice");
});

test("#2002 the guard's kill switch puts BOTH hazard notices back", () => {
  // Fail-safe: SHEPHERD_TOOL_GUARD=0 must never leave a session with neither the deny nor the text.
  const off = namesFor({ toolGuard: false });
  expect(off).toContain("worktree-stash-notice");
  expect(off).toContain("tmpfs-worktree-notice");
  // The PR pair needs BOTH mechanisms, so it comes back too — the backstop lives in the guard.
  expect(off).toContain("single-pr-invariant");
  expect(off).toContain("manual-steps-notice");
});

test("#2002 each row is gated on ITS OWN mechanism, not on a shared one", () => {
  // The rows do not share a gate, so the guard's kill switch must NOT be read as "everything comes
  // back": the preview hint is the skill's alone and stays gone while the skills dir is present.
  const guardOff = namesFor({ toolGuard: false, previewHint: true });
  expect(guardOff).toContain("worktree-stash-notice"); // guard-gated → back
  expect(guardOff).toContain("single-pr-invariant"); // guard AND skills → back
  expect(guardOff).not.toContain("preview-hint-notice"); // skills-gated → still delivered
  // And symmetrically: losing the skills dir does not resurrect the guard's hazard notices.
  const skillsOff = namesFor({ agentSkills: false, previewHint: true });
  expect(skillsOff).toContain("preview-hint-notice");
  expect(skillsOff).not.toContain("tmpfs-worktree-notice");
});

test("#2002 an install without the skills dir keeps the disclosure-backed blocks", () => {
  const off = namesFor({ agentSkills: false, previewHint: true });
  expect(off).toContain("single-pr-invariant");
  expect(off).toContain("manual-steps-notice");
  expect(off).toContain("preview-hint-notice");
  // The hazards are the guard's alone, so they stay denied rather than resident.
  expect(off).not.toContain("worktree-stash-notice");
});

test("#2002 Codex keeps every moved block — it has neither hooks nor skills", () => {
  const attended = namesFor({ agentProvider: "codex", previewHint: true });
  for (const name of MOVED.filter((n) => n !== "manual-steps-notice"))
    expect(`codex has ${name}: ${attended.includes(name)}`).toBe(`codex has ${name}: true`);
  expect(attended).toContain("preview-hint-notice");
  // Pre-existing #1257 divergence, unchanged by #2002: manual-steps rides Codex on autopilot only.
  expect(attended).not.toContain("manual-steps-notice");
  expect(composeSystemPromptBlocks(true, { agentProvider: "codex" }).map((b) => b.name)).toContain(
    "manual-steps-notice",
  );
  // Even asked for, the Claude-only mechanisms cannot switch a Codex block off.
  expect(namesFor({ agentProvider: "codex", toolGuard: true, agentSkills: true })).toContain(
    "worktree-stash-notice",
  );
});

test("#2002 the branch-rename notice rides only where a rename can land", () => {
  expect(namesFor({})).not.toContain("branch-rename-notice");
  expect(namesFor({ branchRename: true })).toContain("branch-rename-notice");
});

test("#2002 the epic-authoring notice survives the PR blocks moving out", () => {
  // It is not part of the PR-time pair: it answers a direct operator epic ask, and no skill or
  // hook replaced it.
  expect(namesFor({ epicIntent: true })).toContain("epic-authoring-notice");
});
