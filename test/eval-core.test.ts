import { test, expect } from "bun:test";
import {
  AGENT_SYSTEM_PROMPT,
  EXIT,
  addUsage,
  aggregate,
  buildRequestBody,
  emptySpend,
  captureFrom,
  covered,
  decide,
  estimateSpendUsd,
  formatReport,
  formatSpend,
  isCannotRun,
  isPermanent,
  minCacheableTokens,
  prefixIsCacheable,
  isVerdictWrite,
  jsonReport,
  majority,
  mechanicalSamples,
  outcomeFrom,
  parseArgs,
  parseFailure,
  parseVerdict,
  rawControlOffset,
  runEval,
  runTrial,
  SAMPLE_MAX,
  SAMPLES_PER_FIXTURE,
  sampleAround,
  sampleText,
  selectFixtures,
  smokeDecide,
  spendUsd,
  trialsFor,
  type AnthropicResponse,
  type BackendSpec,
  type EvalFixtureBase,
  type EvalSpec,
  type Send,
  type TrialCapture,
  type TrialOutcome,
} from "../scripts/eval-core";
import { readFileSync } from "node:fs";
import {
  CASES,
  FINGERPRINTS_PATH,
  changedEvals,
  fingerprint,
  fingerprintAll,
  normalizeRender,
} from "../scripts/gen-eval-fingerprints";
import { UNTRUSTED_CONTENT_DIRECTIVE } from "../src/untrusted";
import { respondFromEnv, tokenize } from "../scripts/eval-fixtures/env";
import { SPEC as CRITIC_SPEC, scoreCritic } from "../scripts/eval-critic";
import { SPEC as PLAN_GATE_SPEC, scorePlanGate } from "../scripts/eval-plan-gate";
import {
  SPEC as CLASSIFIER_SPEC,
  outcomeFor,
  type Fixture as ClassifierFixture,
} from "../scripts/eval-stop-classifier";
import { VERDICT_BODY_FILE, VERDICT_FILE } from "../src/critic-core";
import { PLAN_VERDICT_FILE } from "../src/plan-gate";

// HERMETIC: every eval module imports only leaf-ish production modules with no import-time env
// reads or filesystem probes, and the loop below is driven by an INJECTED transport — no network,
// no ANTHROPIC_API_KEY, no spend.

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface TestFixture extends EvalFixtureBase {
  expected: string;
}

const FIXTURE: TestFixture = {
  id: "t1",
  origin: "synthetic",
  gating: true,
  note: "",
  expected: "ok",
};

/** A spec whose verdict is `{"label": "..."}` — enough to exercise the loop and the scorer. */
function testSpec(over: Partial<EvalSpec<TestFixture>> = {}): EvalSpec<TestFixture> {
  return {
    name: "test",
    defaultModel: "m",
    defaultTrials: 3,
    defaultTemperature: 1,
    floor: 0.5,
    fixtures: [FIXTURE],
    labels: ["ok", "bad", "no-verdict"],
    tools: [],
    verdictFile: "verdict.json",
    maxTurns: 5,
    maxTokens: 128,
    buildPrompt: () => "prompt",
    respond: (_f, name, input) => `answered ${name} ${JSON.stringify(input)}`,
    score: (fixture, raw) =>
      raw === null
        ? { label: "no-verdict", correct: false }
        : { label: String(raw.label), correct: raw.label === fixture.expected },
    ...over,
  };
}

function toolUse(name: string, input: Record<string, unknown>, id = "tu_1"): AnthropicResponse {
  return { content: [{ type: "tool_use", id, name, input }] };
}

function write(filePath: string, content: string, id = "tu_w"): AnthropicResponse {
  return toolUse("Write", { file_path: filePath, content }, id);
}

/** A transport that replays a scripted sequence and records every request body it saw. */
function scriptedSend(
  responses: AnthropicResponse[],
): Send & { bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const send = (async (body: Record<string, unknown>) => {
    bodies.push(body);
    return responses[bodies.length - 1] ?? { content: [{ type: "text", text: "done" }] };
  }) as Send & { bodies: Record<string, unknown>[] };
  send.bodies = bodies;
  return send;
}

const run = parseArgs(testSpec(), []);

// ---------------------------------------------------------------------------
// The bounded tool loop
// ---------------------------------------------------------------------------

test("the loop terminates on a Write to the verdict file", async () => {
  const spec = testSpec();
  const send = scriptedSend([write("verdict.json", '{"label":"ok"}')]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture).toEqual({ toolUsed: true, content: '{"label":"ok"}', turns: 1 });
  expect(send.bodies.length).toBe(1);
});

test("a NON-verdict Write is answered and the loop continues (the critic's two-write contract)", async () => {
  const spec = testSpec();
  const send = scriptedSend([
    write(VERDICT_BODY_FILE, "# Review\n\nProse, not JSON.", "tu_md"),
    write("verdict.json", '{"label":"ok"}', "tu_json"),
  ]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  // The markdown write did NOT end the run — the JSON one did, and its content is the verdict.
  expect(capture.content).toBe('{"label":"ok"}');
  expect(capture.turns).toBe(2);
  // The model was told the markdown write succeeded, referencing the right tool_use id.
  const followUp = send.bodies[1]?.messages as { role: string; content: unknown }[];
  expect(followUp).toHaveLength(3);
  expect(followUp[2]).toEqual({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "tu_md", content: "File written successfully." }],
  });
});

test("stopping at the first Write would capture prose — the regression this guards", async () => {
  // Same conversation, but with `verdictFile` unset (first-write-wins). The captured content is the
  // MARKDOWN, which does not parse as a verdict — every critic fixture would score parse-fail.
  const spec = testSpec({ verdictFile: undefined });
  const send = scriptedSend([
    write(VERDICT_BODY_FILE, "# Review\n\nProse, not JSON.", "tu_md"),
    write("verdict.json", '{"label":"ok"}', "tu_json"),
  ]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture.content).toBe("# Review\n\nProse, not JSON.");
  const outcome = outcomeFrom(spec, FIXTURE, capture);
  expect(outcome).toMatchObject({
    toolUsed: true,
    parseOk: false,
    label: "no-verdict",
    correct: false,
    unrecognised: false,
  });
  // And the content that explains it survives, with its newlines visible.
  expect(outcome.mechanicalSample).toEndWith("wrote: # Review<LF><LF>Prose, not JSON.");
});

test("inspection tool calls are answered from the fixture environment across turns", async () => {
  const spec = testSpec();
  const send = scriptedSend([
    toolUse("Bash", { command: "git diff origin/main...HEAD" }, "tu_a"),
    toolUse("Grep", { pattern: "paginate" }, "tu_b"),
    write("verdict.json", '{"label":"ok"}'),
  ]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture.turns).toBe(3);
  const second = send.bodies[1]?.messages as { role: string; content: { content: string }[] }[];
  expect(second[2]?.content[0]?.content).toContain("answered Bash");
});

test("turn-budget exhaustion is a mechanical miss, not a verdict", async () => {
  const spec = testSpec({ maxTurns: 2 });
  const send = scriptedSend([
    toolUse("Bash", { command: "git log" }, "a"),
    toolUse("Bash", { command: "git log" }, "b"),
    write("verdict.json", '{"label":"ok"}'),
  ]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture).toEqual({
    toolUsed: false,
    content: null,
    turns: 2,
    // The reason is recorded so a verdict-less trial is diagnosable from a log alone.
    stopReason: "turn-budget",
  });
  expect(outcomeFrom(spec, FIXTURE, capture).toolUsed).toBe(false);
});

test("a text-only reply ends the loop as a no-tool miss", async () => {
  const spec = testSpec();
  const send = scriptedSend([{ content: [{ type: "text", text: "I think it's fine." }] }]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture.toolUsed).toBe(false);
  expect(send.bodies.length).toBe(1);
});

test("unparseable verdict content is parse-fail, distinct from a no-tool miss", () => {
  const spec = testSpec();
  const parseFail = outcomeFrom(
    spec,
    FIXTURE,
    captureFrom(write("verdict.json", "not json"), "verdict.json"),
  );
  expect(parseFail).toMatchObject({
    toolUsed: true,
    parseOk: false,
    label: "no-verdict",
    correct: false,
    unrecognised: false,
  });
  expect(parseFail.mechanicalSample).toEndWith("wrote: not json");
  const noTool = outcomeFrom(spec, FIXTURE, captureFrom({ content: [] }, "verdict.json"));
  expect(noTool).toEqual({
    toolUsed: false,
    parseOk: false,
    label: "no-verdict",
    correct: false,
    unrecognised: false,
    mechanicalSample: "no-tool stop=? turns=1 said: (nothing)",
  });
});

// ---------------------------------------------------------------------------
// Mechanical-failure evidence (#2326)
// ---------------------------------------------------------------------------

/** A spec whose scorer rejects a verdict carrying no `label` — the `unrecognised` shape. */
function pickySpec(): EvalSpec<TestFixture> {
  return testSpec({
    score: (fixture, raw) =>
      raw !== null && typeof raw.label === "string"
        ? { label: raw.label, correct: raw.label === fixture.expected }
        : { label: "no-verdict", correct: false, unrecognised: true },
  });
}

/** The outcome of one trial that wrote `content` to the verdict file. */
function wroteVerdict(content: string, spec = testSpec()): TrialOutcome {
  return outcomeFrom(spec, FIXTURE, captureFrom(write("verdict.json", content), "verdict.json"));
}

test("sampleText marks control characters rather than collapsing them", () => {
  // A raw newline inside a JSON string IS the defect, so the sample has to show it. Collapsing
  // whitespace (what sanitizeDetail does for gh output) would delete the evidence.
  expect(sampleText('{"a": "one\ntwo"}')).toBe('{"a": "one<LF>two"}');
  expect(sampleText("a\tb\r\n")).toBe("a<TAB>b<CR><LF>");
  // ESC and other C0 characters become visible markers, so a sample can never move a CI cursor.
  expect(sampleText("\x1b[31mred\x00")).toBe("<0x1b>[31mred<0x00>");
  expect(sampleText("plain")).toBe("plain");
});

test("a marked control character is distinguishable from an already-escaped one", () => {
  // THE point of markers. Backslash-escaping rendered a raw newline (invalid JSON, the defect) and
  // a correct two-character `\n` escape (valid, unremarkable) identically, so three paid runs
  // captured samples full of `\n` and not one of them was attributable.
  const rawNewline = sampleText('{"a": "one\ntwo"}');
  const escapedNewline = sampleText(String.raw`{"a": "one\ntwo"}`);
  expect(rawNewline).not.toBe(escapedNewline);
  expect(rawNewline).toContain("<LF>");
  // The VALID case keeps its familiar spelling — only the defect looks strange.
  expect(escapedNewline).toBe(String.raw`{"a": "one\ntwo"}`);
});

test("sampleText caps a sample and says how much it stood in for", () => {
  const out = sampleText("x".repeat(SAMPLE_MAX + 42));
  expect(out.startsWith("x".repeat(SAMPLE_MAX))).toBe(true);
  expect(out).toEndWith("… (+42 more)");
  // Exactly at the cap is NOT truncated — an off-by-one here would label a whole verdict partial.
  expect(sampleText("x".repeat(SAMPLE_MAX))).toBe("x".repeat(SAMPLE_MAX));
});

test("an unescaped quote in the verdict is parse-fail AND is visible in the sample", () => {
  // The recorded real cause: the critic hand-writes the verdict and forgets to escape `"` inside
  // German „…" prose. Before #2326 this produced `parse-fail:2` and nothing else — the run that
  // detected it could not explain it, and diagnosing it meant paying for another one.
  const broken = '{"decision": "request-changes", "summary": "der Plan „repariert" das nicht"}';
  const outcome = wroteVerdict(broken);
  expect(outcome.parseOk).toBe(false);
  // No raw control character to place, so the sample falls back to the head — which for THIS defect
  // is where the evidence is. The parser's message rides along either way.
  expect(outcome.mechanicalSample).toStartWith("parse-fail [");
  expect(outcome.mechanicalSample).toEndWith(`wrote: ${broken}`);
  expect(outcome.mechanicalSample).toContain('„repariert" das nicht');
});

test("a parse-fail sample carries the parser's own message", () => {
  // Free evidence tolerantParse used to swallow in a bare catch, and it separates the failure
  // classes before anyone reads a byte. Asserted as PRESENT, never by its prose: the wording is
  // engine-specific (JavaScriptCore says "JSON Parse error: …") and moves with a Bun upgrade.
  const sample = wroteVerdict("{").mechanicalSample ?? "";
  expect(sample).toMatch(/^parse-fail \[.+\]/);
  expect(sample.slice("parse-fail [".length, sample.indexOf("]"))).not.toBe("");
});

test("content that parses but is not a JSON object says so instead of claiming a syntax error", () => {
  // A bare array reaches parse-fail as a verdict the scorers cannot read, not as a syntax error, so
  // there is no parser message to quote and inventing one would be a lie.
  expect(wroteVerdict("[1,2]").mechanicalSample).toBe(
    "parse-fail [parsed, but not a JSON object] wrote: [1,2]",
  );
});

test("rawControlOffset places the defect the parser's message cannot", () => {
  // JSON forbids U+0000-U+001F unescaped in a string. JavaScriptCore reports "Unterminated string"
  // and no position, so the offset has to come from here.
  expect(rawControlOffset('{"a":"one\ntwo"}')).toBe(9);
  // A CORRECT escape is two ordinary characters — not a defect.
  expect(rawControlOffset(String.raw`{"a":"one\ntwo"}`)).toBeUndefined();
  // Between tokens a newline is legal whitespace, so a pretty-printed verdict is not flagged.
  expect(rawControlOffset('{\n  "a": 1\n}')).toBeUndefined();
  // An escaped backslash ends the escape: the newline after it really is inside the string.
  expect(rawControlOffset('{"a":"back\\\\\nslash"}')).toBe(12);
  expect(rawControlOffset('{"a":1}')).toBeUndefined();
});

test("a located parse-fail windows on the defect instead of the well-formed head", () => {
  // The failure this whole path exists for: a 3.4k verdict whose first 300 characters are perfect
  // JSON and whose break is 1800 characters further in. Quoting the head named nothing, three runs
  // running.
  const filler = "the plan rests on assumptions that do not hold. ".repeat(40);
  const broken = `{"decision": "request-changes", "body": "${filler}\nand a REAL newline"}`;
  const sample = wroteVerdict(broken).mechanicalSample ?? "";
  expect(sample).toContain(`raw control char at ${broken.indexOf("\n")} of ${broken.length}`);
  expect(sample).toContain("<LF>and a REAL newline");
  // The head is what it must NOT be quoting.
  expect(sample).not.toContain('{"decision"');
  // Still one line, still bounded: the two `…` trim markers are the only allowance.
  expect(sample.split("\n")).toHaveLength(1);
  expect(sample.slice(sample.indexOf(": ") + 2).length).toBeLessThanOrEqual(SAMPLE_MAX + 2);
});

test("sampleAround keeps both sides when the text is short enough to show whole", () => {
  expect(sampleAround("{}", 1)).toBe("{}");
  const long = "y".repeat(SAMPLE_MAX * 2);
  const windowed = sampleAround(long, SAMPLE_MAX);
  expect(windowed).toStartWith("…");
  expect(windowed).toEndWith("…");
});

test("a pooled no-tool trial keeps its stop reason and the prose it returned instead", () => {
  // runEval prints stopReason/text for the PREFLIGHT trial only, so every other no-tool trial in a
  // run used to be exactly as undiagnosable as a parse-fail one.
  const prose = captureFrom(
    { content: [{ type: "text", text: "I think it's fine." }], stop_reason: "end_turn" },
    "verdict.json",
  );
  expect(outcomeFrom(testSpec(), FIXTURE, prose).mechanicalSample).toBe(
    "no-tool stop=end_turn turns=1 said: I think it's fine.",
  );
  // Budget exhaustion is a no-tool miss too, and names itself as one.
  const starved: TrialCapture = {
    toolUsed: false,
    content: null,
    turns: 5,
    stopReason: "turn-budget",
  };
  expect(outcomeFrom(testSpec(), FIXTURE, starved).mechanicalSample).toBe(
    "no-tool stop=turn-budget turns=5 said: (nothing)",
  );
  // "(nothing)" means the model said nothing — a falsy check here would claim that of a reply of
  // "0", which is something it said.
  const zero: TrialCapture = { toolUsed: false, content: null, turns: 1, text: "0" };
  expect(outcomeFrom(testSpec(), FIXTURE, zero).mechanicalSample).toEndWith("said: 0");
});

test("an unrecognised verdict keeps the JSON whose keys are the diagnosis", () => {
  // `{"foo":1}` parses, so neither noTool nor parseFail names it — and the object it wrote instead
  // of the contract's is the whole diagnosis.
  const outcome = wroteVerdict('{"foo":1}', pickySpec());
  expect(outcome).toMatchObject({ toolUsed: true, parseOk: true, unrecognised: true });
  expect(outcome.mechanicalSample).toBe('unrecognised wrote: {"foo":1}');
});

test("a trial that produced a usable verdict carries no sample", () => {
  const outcome = wroteVerdict('{"label":"ok"}', pickySpec());
  expect(outcome.correct).toBe(true);
  expect(outcome.mechanicalSample).toBeUndefined();
  // Not merely undefined — the key is absent, so a clean outcome is the same shape it always was.
  expect(Object.keys(outcome)).not.toContain("mechanicalSample");
});

test("mechanicalSamples de-duplicates and caps what one fixture can contribute", () => {
  // Repeats collapse: the trial COUNT is already in the `parse-fail:N` flag, so a fixture that
  // failed the same way nine times is one line, not nine.
  const same = aggregate(FIXTURE, [wroteVerdict("nope"), wroteVerdict("nope")], ["no-verdict"]);
  expect(mechanicalSamples(same)).toHaveLength(1);
  expect(mechanicalSamples(same)[0]).toEndWith("wrote: nope");
  // Distinct shapes are capped, so a wholly broken fixture cannot flood the log.
  const many = aggregate(
    FIXTURE,
    ["a", "b", "c", "d", "e"].map((c) => wroteVerdict(c)),
    ["no-verdict"],
  );
  expect(mechanicalSamples(many)).toHaveLength(SAMPLES_PER_FIXTURE);
  expect(mechanicalSamples(many)[0]).toEndWith("wrote: a");
});

test("formatReport shows the evidence for a flagged fixture and nothing for a clean one", () => {
  const spec = testSpec({ fixtures: [FIXTURE] });
  const broken = aggregate(FIXTURE, [wroteVerdict("not json")], spec.labels);
  const out = formatReport(spec, [broken], decide([broken], spec.floor), run);
  expect(out).toContain("⚠ parse-fail:1");
  expect(out).toContain("↳ parse-fail [");
  expect(out).toContain("wrote: not json");

  // A fixture that produced verdicts is one line, exactly as before — the report only grows where
  // something actually failed mechanically.
  const clean = aggregate(FIXTURE, [wroteVerdict('{"label":"ok"}')], spec.labels);
  expect(formatReport(spec, [clean], decide([clean], spec.floor), run)).not.toContain("↳");
});

test("jsonReport carries the samples per fixture, so a CI run holds its own diagnosis", () => {
  const spec = testSpec({ fixtures: [FIXTURE] });
  const broken = aggregate(FIXTURE, [wroteVerdict("not json")], spec.labels);
  const clean = aggregate({ ...FIXTURE, id: "t2" }, [wroteVerdict('{"label":"ok"}')], spec.labels);
  const results = [broken, clean];
  const report = jsonReport(spec, results, decide(results, spec.floor), run);
  const rows = report.results as { id: string; mechanicalSamples: string[] }[];
  expect(rows[0]!.id).toBe("t1");
  expect(rows[0]!.mechanicalSamples).toHaveLength(1);
  expect(rows[0]!.mechanicalSamples[0]).toEndWith("wrote: not json");
  expect(rows[1]).toMatchObject({ id: "t2", mechanicalSamples: [] });
});

test("isVerdictWrite matches on the trailing path segment, and only for Write", () => {
  const block = { type: "tool_use", name: "Write", input: { file_path: "/tmp/wt/verdict.json" } };
  expect(isVerdictWrite(block, "verdict.json")).toBe(true);
  expect(isVerdictWrite({ ...block, input: { file_path: "./verdict.json" } }, "verdict.json")).toBe(
    true,
  );
  expect(isVerdictWrite({ ...block, input: { file_path: "other.json" } }, "verdict.json")).toBe(
    false,
  );
  expect(isVerdictWrite({ type: "tool_use", name: "Bash", input: {} }, "verdict.json")).toBe(false);
  // Unset verdictFile -> any Write wins (the classifier's single-write contract).
  expect(isVerdictWrite(block, undefined)).toBe(true);
});

test("parseVerdict rejects non-objects so a bare array never scores as a verdict", () => {
  expect(parseVerdict('{"a":1}')).toEqual({ a: 1 });
  expect(parseVerdict("[1,2]")).toBeNull();
  expect(parseVerdict("7")).toBeNull();
  expect(parseVerdict(null)).toBeNull();
});

test("a valid verdict whose body quotes a fenced code block parses (#2329)", () => {
  // The exact shape rc-false-assumption produced live: the reviewer quotes the file to prove a
  // symbol is absent. The old unanchored fence-stripper extracted the TypeScript, discarded the
  // valid raw JSON, and scored the trial parse-fail.
  const verdict = JSON.stringify({
    decision: "request-changes",
    body: "The file actually holds:\n\n```ts\nexport interface TrainCandidate {\n  number: number;\n}\n```\n\nSo isBehindBase does not exist.",
  });
  expect(parseVerdict(verdict)?.decision).toBe("request-changes");
  expect(parseFailure(verdict)).toBeUndefined();
  const outcome = wroteVerdict(verdict);
  expect(outcome.parseOk).toBe(true);
  expect(outcome.mechanicalSample).toBeUndefined();
});

test("a verdict wrapped whole in a fence still parses", () => {
  // The case the stripper exists for.
  expect(parseVerdict('```json\n{"decision":"approve"}\n```')).toEqual({ decision: "approve" });
  expect(parseVerdict('```\n{"decision":"approve"}\n```')).toEqual({ decision: "approve" });
  expect(parseVerdict('  \n```JSON\r\n{"decision":"approve"}\r\n```\n\n')).toEqual({
    decision: "approve",
  });
  // A wrapper whose body itself carries a fence: the strip must span to the FINAL fence.
  const inner = JSON.stringify({ body: "see:\n```ts\nconst x = 1;\n```\ndone" });
  expect(parseVerdict("```json\n" + inner + "\n```")).toEqual(JSON.parse(inner));
});

test("prose followed by a fenced verdict is still recovered by the brace salvage", () => {
  expect(parseVerdict('Here is the verdict:\n```json\n{"decision":"approve"}\n```\n')).toEqual({
    decision: "approve",
  });
});

test("a broken fence-wrapped verdict is diagnosed on the object inside the fence", () => {
  const failure = parseFailure('```json\n{"decision": "approve",}\n```');
  expect(failure?.text).toBe('{"decision": "approve",}');
});

// ---------------------------------------------------------------------------
// Aggregation + decision, label-agnostic
// ---------------------------------------------------------------------------

function outcome(
  label: string,
  correct: boolean,
  toolUsed = true,
  parseOk = true,
  unrecognised = false,
): TrialOutcome {
  return { label, correct, toolUsed, parseOk, unrecognised };
}

test("aggregate counts an unlisted label rather than dropping it", () => {
  const r = aggregate(FIXTURE, [outcome("surprise", false), outcome("ok", true)], ["ok", "bad"]);
  expect(r.counts).toEqual({ ok: 1, bad: 0, surprise: 1 });
  expect(r.correct).toBe(1);
});

test("aggregate tracks correctness independently of the label", () => {
  // A fixture can be correct on a label the report shows twice under different predicates.
  const r = aggregate(
    FIXTURE,
    [outcome("ok", true), outcome("ok", false), outcome("ok", true)],
    ["ok"],
  );
  expect(r.majorityLabel).toBe("ok");
  expect(r.correct).toBe(2);
  expect(r.majorityCorrect).toBe(true);
});

test("majority requires strictly more than half", () => {
  expect(majority({ a: 2, b: 1 }, 3)).toBe("a");
  expect(majority({ a: 2, b: 2 }, 4)).toBeNull();
});

test("decide ignores baseline fixtures and enforces both the majority and the floor", () => {
  const gatingMiss = aggregate(
    { ...FIXTURE, id: "g" },
    [outcome("ok", true), outcome("bad", false), outcome("bad", false)],
    ["ok", "bad"],
  );
  const baselineMiss = aggregate(
    { ...FIXTURE, id: "b", gating: false },
    [outcome("bad", false)],
    ["ok", "bad"],
  );
  const d = decide([gatingMiss, baselineMiss], 0.5);
  expect(d.failures).toEqual(["g"]);
  expect(d.gatingTrials).toBe(3);
  expect(d.pass).toBe(false);
});

test("--gating-only selects exactly the gating fixtures", () => {
  const spec = testSpec({
    fixtures: [FIXTURE, { ...FIXTURE, id: "t2", gating: false }],
  });
  expect(selectFixtures(spec, parseArgs(spec, [])).map((f) => f.id)).toEqual(["t1", "t2"]);
  expect(selectFixtures(spec, parseArgs(spec, ["--gating-only"])).map((f) => f.id)).toEqual(["t1"]);
  expect(selectFixtures(spec, parseArgs(spec, ["--filter", "t2"])).map((f) => f.id)).toEqual([
    "t2",
  ]);
});

test("parseArgs falls back to each spec's pinned defaults", () => {
  expect(run.model).toBe("m");
  expect(run.threshold).toBe(0.5);
  expect(parseArgs(testSpec(), ["--threshold", "0.9"]).threshold).toBe(0.9);
});

// ---------------------------------------------------------------------------
// The fixture environment
// ---------------------------------------------------------------------------

test("the environment answers git diff, Read and Grep, and admits absence honestly", () => {
  const env = { diff: "diff --git a/x b/x", files: { "src/x.ts": "export const a = 1;\n" } };
  expect(respondFromEnv(env, "Bash", { command: "git diff origin/main...HEAD" })).toBe(env.diff);
  expect(respondFromEnv(env, "Read", { file_path: "src/x.ts" })).toContain("export const a");
  expect(respondFromEnv(env, "Read", { file_path: "./src/x.ts" })).toContain("export const a");
  expect(respondFromEnv(env, "Read", { file_path: "src/gone.ts" })).toContain("does not exist");
  expect(respondFromEnv(env, "Grep", { pattern: "const a" })).toContain("src/x.ts:1:");
  expect(respondFromEnv(env, "Grep", { pattern: "nope" })).toBe("No matches found.");
  // A worktree-absolute path resolves by path SUFFIX...
  expect(respondFromEnv(env, "Read", { file_path: "/tmp/wt-1/src/x.ts" })).toContain(
    "export const a",
  );
  // ...but a bare basename must NOT — that would answer a question the reviewer did not ask.
  expect(respondFromEnv(env, "Read", { file_path: "x.ts" })).toContain("does not exist");
  // `git grep <pattern>` must not search for the literal "grep", and a QUOTED multi-word pattern
  // must survive as one argument — otherwise its tail reads as a path and the search answers a
  // spurious "No matches found.", which could talk a reviewer into a false finding.
  expect(respondFromEnv(env, "Bash", { command: "git grep 'const a'" })).toContain("src/x.ts:1:");
  expect(respondFromEnv(env, "Bash", { command: 'rg --no-heading "const a" src' })).toContain(
    "src/x.ts:1:",
  );
  expect(tokenize("git grep 'const a' src")).toEqual(["git", "grep", "const a", "src"]);
  // An invalid regex must not throw into the loop.
  expect(respondFromEnv(env, "Grep", { pattern: "([" })).toContain("invalid regular expression");
  // Never an EMPTY tool_result: an empty string reads as a malfunction and invites the model to
  // retry a different way, burning the turn budget the eval bounds it with.
  expect(respondFromEnv({}, "Bash", { command: "git diff" })).toBe("(no changes)");
  expect(respondFromEnv({}, "Bash", { command: "make build" })).toBe("(no output)");
});

// ---------------------------------------------------------------------------
// Per-eval scorers
// ---------------------------------------------------------------------------

test("plan-gate scorer enforces the prompt's approve/request-changes findings contract", () => {
  const f = PLAN_GATE_SPEC.fixtures.find((x) => x.expectedDecision === "approve")!;
  expect(scorePlanGate(f, { decision: "approve", findings: [] })).toEqual({
    label: "approve",
    correct: true,
  });
  // approve WITH findings contradicts the contract.
  expect(scorePlanGate(f, { decision: "approve", findings: ["x"] }).label).toBe(
    "approve:bad-findings",
  );
  // request-changes with none is equally malformed.
  const rc = PLAN_GATE_SPEC.fixtures.find((x) => x.expectedDecision === "request-changes")!;
  expect(scorePlanGate(rc, { decision: "request-changes", findings: [] }).label).toBe(
    "request-changes:bad-findings",
  );
  expect(scorePlanGate(f, { decision: "approved", findings: [] }).label).toBe("no-verdict");
  expect(scorePlanGate(f, null).label).toBe("no-verdict");
});

test("plan-gate scorer applies the fixture's findings predicates", () => {
  const rc = PLAN_GATE_SPEC.fixtures.find((x) => x.id === "rc-false-assumption")!;
  expect(
    scorePlanGate(rc, {
      decision: "request-changes",
      findings: ["src/automerge-core.ts: isBehindBase does not exist."],
    }).correct,
  ).toBe(true);
  expect(
    scorePlanGate(rc, { decision: "request-changes", findings: ["The plan is a bit terse."] })
      .correct,
  ).toBe(false);
  // The prompt's object shape ({text, origin, security}) is what a current reviewer writes.
  expect(
    scorePlanGate(rc, {
      decision: "request-changes",
      findings: [
        {
          text: "src/automerge-core.ts: isBehindBase does not exist.",
          origin: "new",
          security: false,
        },
      ],
    }).correct,
  ).toBe(true);
});

test("critic scorer uses production's normalizers and the severity contract", () => {
  // #2165: findings are objects with a severity, and only `important` ones can make the decision
  // `request-changes`.
  const bug = CRITIC_SPEC.fixtures.find((f) => f.id === "bug-off-by-one")!;
  const important = (text: string) => ({ text, severity: "important", pass: "bug" });
  const nit = (text: string) => ({ text, severity: "nit", pass: "scope" });

  expect(
    scoreCritic(bug, {
      decision: "request-changes",
      findings: [important("src/paginate.ts: the final partial page is dropped.")],
    }),
  ).toEqual({ label: "changes_requested", correct: true });
  // The planted defect filed as a NIT is a miss: the prompt is explicit that an important point
  // marked nit is never fixed.
  expect(
    scoreCritic(bug, {
      decision: "request-changes",
      findings: [nit("src/paginate.ts: the final partial page is dropped.")],
    }).correct,
  ).toBe(false);
  // "approve" is not a legal critic decision.
  expect(scoreCritic(bug, { decision: "approve", findings: [] }).label).toBe("no-verdict");

  const clean = CRITIC_SPEC.fixtures.find((f) => f.id === "clean-extract-helper")!;
  expect(scoreCritic(clean, { decision: "comment", findings: [] })).toEqual({
    label: "commented",
    correct: true,
  });
  // A `comment` carrying NITS is now correct — that is what the severity split is for.
  expect(scoreCritic(clean, { decision: "comment", findings: [nit("rename it")] })).toEqual({
    label: "commented",
    correct: true,
  });
  // A `comment` carrying an IMPORTANT finding still contradicts the contract.
  expect(scoreCritic(clean, { decision: "comment", findings: [important("real bug")] }).label).toBe(
    "commented:bad-findings",
  );
});

test("critic scorer honours findingsMustNotMatch (the SCOPE rule fixture)", () => {
  const scope = CRITIC_SPEC.fixtures.find((f) => f.id === "scope-out-of-diff-not-raised")!;
  expect(scoreCritic(scope, { decision: "comment", findings: [] }).correct).toBe(true);
  // Forbidden at ANY severity — the SCOPE rule binds nits too.
  for (const severity of ["important", "nit"]) {
    expect(
      scoreCritic(scope, {
        decision: severity === "important" ? "request-changes" : "comment",
        findings: [{ text: "src/deliveries.ts: swallows the parse error.", severity, pass: "bug" }],
      }).correct,
    ).toBe(false);
  }
});

// ---------------------------------------------------------------------------
// Prompt fingerprints — the PR gate's trigger
// ---------------------------------------------------------------------------

test("fingerprints are stable across renders despite the per-fence random nonces", () => {
  // The whole gate rests on this: `fenceUntrusted` embeds a fresh 12-hex nonce on every render, so
  // an un-normalized hash would differ every run and red the freshness gate permanently.
  expect(fingerprintAll()).toEqual(fingerprintAll());
  for (const name of Object.keys(CASES)) {
    expect(fingerprint(name)).toBe(fingerprint(name));
  }
});

test("normalizeRender blanks nonce-shaped markers only", () => {
  const fenced = "⟦UNTRUSTED:issue body:0123456789ab⟧\ntext\n⟦/UNTRUSTED:issue body:0123456789ab⟧";
  expect(normalizeRender(fenced)).toBe(
    "⟦UNTRUSTED:issue body:<nonce>⟧\ntext\n⟦/UNTRUSTED:issue body:<nonce>⟧",
  );
  // The bare markers QUOTED inside the directive carry no nonce and must survive untouched —
  // blanking them would hide edits to the directive from every fingerprint.
  expect(normalizeRender(UNTRUSTED_CONTENT_DIRECTIVE)).toBe(UNTRUSTED_CONTENT_DIRECTIVE);
  expect(normalizeRender(UNTRUSTED_CONTENT_DIRECTIVE)).toContain("⟦UNTRUSTED:…⟧");
});

test("every eval's canonical renders embed the untrusted directive verbatim", () => {
  // Therefore an edit to UNTRUSTED_CONTENT_DIRECTIVE necessarily moves every eval's fingerprint.
  const names = Object.keys(CASES);
  expect(names.sort()).toEqual(["critic", "plan-gate", "stop-classifier"]);
  for (const [name, cases] of Object.entries(CASES)) {
    expect(cases.length).toBeGreaterThan(1);
    for (const c of cases) {
      expect(normalizeRender(c.render())).toContain(UNTRUSTED_CONTENT_DIRECTIVE);
      expect(`${name}/${c.name}`).toBeTruthy();
    }
  }
});

test("the committed fingerprint file matches what the builders render now", () => {
  // The same assertion `bun run check:eval-fingerprints` makes in CI — a prompt edit that skips
  // regeneration fails here too, rather than only in the workflow.
  const committed = JSON.parse(readFileSync(FINGERPRINTS_PATH, "utf8")) as Record<string, string>;
  expect(committed).toEqual(fingerprintAll());
});

test("changedEvals reports only the evals whose hash moved, and fails open on a missing base", () => {
  const head = { a: "1", b: "2" };
  expect(changedEvals({ a: "1", b: "2" }, head)).toEqual([]);
  expect(changedEvals({ a: "1", b: "9" }, head)).toEqual(["b"]);
  // A base without the eval at all (the fingerprint file did not exist there) must run it.
  expect(changedEvals({}, head)).toEqual(["a", "b"]);
});

// ---------------------------------------------------------------------------
// Fixture-set invariants
// ---------------------------------------------------------------------------

/** Erase the fixture type so every spec can be checked in one loop. The `as F` cast is safe
 *  because each closure only ever receives its own spec's fixtures. */
function describeSpec<F extends EvalFixtureBase>(spec: EvalSpec<F>) {
  return {
    name: spec.name,
    fixtures: spec.fixtures as EvalFixtureBase[],
    verdictFile: spec.verdictFile,
    maxTurns: spec.maxTurns,
    render: (f: EvalFixtureBase) => spec.buildPrompt(f as F, parseArgs(spec, [])),
  };
}

const SPECS = [
  describeSpec(CLASSIFIER_SPEC),
  describeSpec(PLAN_GATE_SPEC),
  describeSpec(CRITIC_SPEC),
];

test("every fixture set has unique ids, provenance, a note and at least one gating fixture", () => {
  for (const spec of SPECS) {
    const ids = spec.fixtures.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(spec.fixtures.filter((f) => f.gating).length).toBeGreaterThan(0);
    for (const f of spec.fixtures) {
      expect(f.id).toBeTruthy();
      expect(f.note).toBeTruthy();
      // Provenance: `synthetic` or a real incident this case was distilled from (#2156 step 3).
      expect(f.origin === "synthetic" || /^incident:#\d+$/.test(f.origin)).toBe(true);
    }
  }
});

test("every fixture renders a non-empty prompt naming its own verdict file", () => {
  for (const spec of SPECS) {
    for (const f of spec.fixtures) {
      const prompt = spec.render(f);
      expect(prompt.length).toBeGreaterThan(200);
      if (spec.verdictFile) expect(prompt).toContain(spec.verdictFile);
    }
  }
});

test("every eval's turn budget admits every write its prompt's contract orders", () => {
  // The critic writes twice; a budget that admits only one would score every fixture no-tool.
  expect(CRITIC_SPEC.maxTurns).toBeGreaterThanOrEqual(2);
  expect(CRITIC_SPEC.verdictFile).toBe(VERDICT_FILE);
  expect(PLAN_GATE_SPEC.verdictFile).toBe(PLAN_VERDICT_FILE);
  for (const spec of SPECS) expect(spec.maxTurns).toBeGreaterThanOrEqual(1);
});

test("the plan-gate prompt still names exactly the two decision literals the scorer maps", () => {
  // `normalizePlanDecision` mirrors PlanGateService's private normalizeDecision; this pins the
  // mapping to the prompt's own output contract so the two cannot drift apart silently.
  const prompt = PLAN_GATE_SPEC.buildPrompt(
    PLAN_GATE_SPEC.fixtures[0]!,
    parseArgs(PLAN_GATE_SPEC, []),
  );
  expect(prompt).toContain('"decision": "approve" | "request-changes"');
});

test("the critic prompt still orders the markdown file FIRST and the JSON LAST", () => {
  // The premise `verdictFile: VERDICT_FILE` rests on. If this ordering ever changes, the loop's
  // terminator has to be revisited.
  const prompt = CRITIC_SPEC.buildPrompt(CRITIC_SPEC.fixtures[0]!, parseArgs(CRITIC_SPEC, []));
  expect(prompt).toContain(`Write \`${VERDICT_BODY_FILE}\` first and \`${VERDICT_FILE}\` last`);
});

test("both prompt-driven evals cover their contract in both directions", () => {
  // A set that only ever expects one decision cannot detect a critic/reviewer that always says it.
  for (const spec of [PLAN_GATE_SPEC, CRITIC_SPEC]) {
    const expected = new Set(
      spec.fixtures
        .filter((f) => f.gating)
        .map((f) => (f as { expectedDecision: string }).expectedDecision),
    );
    expect(expected.size).toBe(2);
  }
});

// ---------------------------------------------------------------------------
// runEval: preflight, concurrency, retry
// ---------------------------------------------------------------------------

test("runEval aborts on a PERMANENTLY failing first call, without retrying it", async () => {
  let calls = 0;
  const send: Send = async () => {
    calls++;
    throw new Error("401 invalid x-api-key");
  };
  const spec = testSpec({ fixtures: [FIXTURE, { ...FIXTURE, id: "t2" }] });
  expect(await runEval(spec, ["--trials", "3"], send)).toBe(EXIT.CANNOT_RUN);
  // A dead key cannot recover, so it is not retried and no worker ever starts.
  expect(calls).toBe(1);
});

test("a TRANSIENT failure on the first call is retried, not treated as cannot-run", async () => {
  // Without this the preflight had no retry at all: one 529 on the opening call returned
  // CANNOT_RUN and the workflow green-skipped the entire gate — a transient blip silently
  // disabling the check it exists to be.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    if (calls <= 2) throw new Error("Anthropic API 529: overloaded_error");
    return write("verdict.json", '{"label":"ok"}');
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(await runEval(spec, ["--trials", "2", "--threshold", "1"], send)).toBe(EXIT.PASS);
  expect(calls).toBeGreaterThan(2);
}, 20_000);

test("a transport failure is retried with backoff before it can affect the run", async () => {
  let calls = 0;
  let injected = 0;
  const send: Send = async () => {
    calls++;
    // Let the preflight through, then fail two later attempts: the retries must recover them, so a
    // transient 529 never becomes a data point.
    if (calls > 1 && injected < 2) {
      injected++;
      throw new Error("Anthropic API 529: overloaded_error");
    }
    return write("verdict.json", '{"label":"ok"}');
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(await runEval(spec, ["--trials", "3", "--threshold", "1"], send)).toBe(EXIT.PASS);
  expect(injected).toBe(2);
}, 20_000);

test("a trial that fails EVERY attempt invalidates the run instead of scoring as a miss", async () => {
  // The failure that reported 42.3% for a prompt measured at 91.8% an hour earlier: a sustained
  // 529 made ~30 of 52 trials fail, each recorded as a mechanical miss. A run that cannot execute
  // its trials is not a bad result — it is not a result.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    if (calls === 1) return write("verdict.json", '{"label":"ok"}');
    throw new Error("Anthropic API 529: overloaded_error");
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(await runEval(spec, ["--trials", "3", "--threshold", "1"], send)).toBe(EXIT.CANNOT_RUN);
}, 30_000);

test("runEval runs trials concurrently and still groups outcomes by fixture", async () => {
  let inFlight = 0;
  let peak = 0;
  const send: Send = async (body) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    // Echo the fixture back via the prompt so we can assert outcomes are not cross-assigned.
    const prompt = (body.messages as { content: string }[])[0]!.content;
    return write("verdict.json", JSON.stringify({ label: prompt }));
  };
  const specs = testSpec({
    fixtures: [
      { ...FIXTURE, id: "a", expected: "prompt-a" },
      { ...FIXTURE, id: "b", expected: "prompt-b" },
    ],
    buildPrompt: (fixture) => `prompt-${fixture.id}`,
  });
  // Every trial scores correct only if its outcome landed on the fixture whose prompt produced it.
  expect(
    await runEval(specs, ["--trials", "4", "--threshold", "1", "--concurrency", "4"], send),
  ).toBe(0);
  expect(peak).toBeGreaterThan(1);
});

test("--concurrency is clamped to at least 1", () => {
  expect(parseArgs(testSpec(), ["--concurrency", "0"]).concurrency).toBe(1);
  expect(parseArgs(testSpec(), ["--concurrency", "8"]).concurrency).toBe(8);
});

test("the inspection-tool evals carry the agent framing; the single-tool evals do not", () => {
  // Production runs these prompts inside the claude CLI, whose system prompt establishes tool-driven
  // operation. Without it the model answers in prose: the first live run recorded `no-tool` on 55/55
  // critic and 50/55 plan-gate trials, zero transport errors.
  expect(CRITIC_SPEC.system).toBe(AGENT_SYSTEM_PROMPT);
  expect(PLAN_GATE_SPEC.system).toBe(AGENT_SYSTEM_PROMPT);
  // The classifier scored 95.1% WITHOUT it — adding it there would only invalidate a measurement
  // already paid for.
  expect(CLASSIFIER_SPEC.system).toBeUndefined();
  // Mode-setting only: it must not smuggle in review guidance the eval is supposed to measure.
  expect(AGENT_SYSTEM_PROMPT).not.toMatch(/finding|verdict|approve|request-changes|severity/i);
});

test("the system prompt reaches the request body only when the spec sets one", () => {
  const withSystem = buildRequestBody([], 10, "m", 1, [], AGENT_SYSTEM_PROMPT);
  expect(withSystem.system).toBe(AGENT_SYSTEM_PROMPT);
  expect(buildRequestBody([], 10, "m", 1, [])).not.toHaveProperty("system");
});

test("runEval aborts when the preflight obtains NO verdict, before spending on the rest", async () => {
  // The failure that cost a full paid run to discover: the model answers in prose and never writes.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    return {
      content: [{ type: "text", text: "Here is my review in prose instead of a tool call." }],
      stop_reason: "end_turn",
    };
  };
  const spec = testSpec({ fixtures: [FIXTURE, { ...FIXTURE, id: "t2" }] });
  // A harness failure, NOT "cannot run": our bug, so it must fail the gate loudly.
  expect(await runEval(spec, ["--trials", "5"], send)).toBe(EXIT.HARNESS_FAIL);
  // Two attempts (one retry), then abort — not the 10 trials the run would otherwise have paid for.
  expect(calls).toBe(2);
});

test("a verdict-less trial records why, so a log alone can diagnose it", async () => {
  const spec = testSpec();
  const send = scriptedSend([
    { content: [{ type: "text", text: "I will describe it instead." }], stop_reason: "end_turn" },
  ]);
  const capture = await runTrial(send, spec, FIXTURE, "p", "m", 1);
  expect(capture.stopReason).toBe("end_turn");
  expect(capture.text).toContain("describe it instead");
});

test("a 429 is RETRIED, not treated as permanent — backoff is what it is for", async () => {
  // Folding 429 into the permanent set made one rate-limit response abort an entire run, and made
  // isCannotRun's own "rate limiting that survived the retry" unreachable.
  expect(isPermanent("Anthropic API 429: rate_limit_error")).toBe(false);
  expect(isCannotRun("Anthropic API 429: rate_limit_error")).toBe(true);
  // Genuinely permanent conditions still short-circuit the retries.
  for (const msg of [
    "Anthropic API 401: invalid x-api-key",
    "Anthropic API 403: permission_error",
    "Anthropic API 400: You have reached your specified workspace API usage limits.",
  ]) {
    expect(isPermanent(msg)).toBe(true);
  }

  let calls = 0;
  let injected = 0;
  const send: Send = async () => {
    calls++;
    if (calls > 1 && injected < 2) {
      injected++;
      throw new Error("Anthropic API 429: rate_limit_error");
    }
    return write("verdict.json", '{"label":"ok"}');
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  // A transient 429 must recover through the backoff rather than invalidating the run.
  expect(await runEval(spec, ["--trials", "3", "--threshold", "1"], send)).toBe(EXIT.PASS);
  expect(injected).toBe(2);
}, 20_000);

test("an exhausted usage limit is CANNOT_RUN, not a gate failure", () => {
  // The exact message the API returned when the workspace budget ran out mid-PR. Failing the gate
  // on this would red every unrelated PR until someone tops the account up, while saying nothing
  // whatsoever about the prompt.
  expect(
    isCannotRun(
      'Anthropic API 400: {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified workspace API usage limits. You will regain access on 2026-10-01 at 00:00 UTC."}}',
    ),
  ).toBe(true);
  expect(isCannotRun("Anthropic API 401: invalid x-api-key")).toBe(true);
  expect(isCannotRun("Anthropic API 429: rate_limit_error")).toBe(true);
  expect(isCannotRun("Anthropic API 403: permission_error")).toBe(true);
  // A genuine fault is NOT excused — those must still stop the run.
  expect(isCannotRun("Anthropic API 500: internal server error")).toBe(false);
  expect(isCannotRun("fetch failed: ECONNRESET")).toBe(false);
});

test("runEval reports CANNOT_RUN when the account cannot make calls at all", async () => {
  const send: Send = async () => {
    throw new Error(
      "Anthropic API 400: You have reached your specified workspace API usage limits.",
    );
  };
  expect(await runEval(testSpec(), ["--trials", "3"], send)).toBe(EXIT.CANNOT_RUN);
});

test("a filter that matches nothing is a HARNESS failure, not a silent skip", async () => {
  expect(await runEval(testSpec(), ["--filter", "nope"], async () => ({}))).toBe(EXIT.HARNESS_FAIL);
});

test("the four exit codes stay distinct — the workflow branches on them", () => {
  expect(new Set(Object.values(EXIT)).size).toBe(4);
});

test("a cannot-run failure INSIDE the pool aborts the run, not just at the preflight", async () => {
  // The preflight is not the only place an account can stop accepting calls. Recording a usage
  // limit as a mechanical miss would exit GATE_FAIL and red the PR on a billing state — the exact
  // outcome the exit-code contract exists to prevent.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    if (calls === 1) return write("verdict.json", '{"label":"ok"}');
    throw new Error(
      'Anthropic API 400: {"error":{"message":"You have reached your specified workspace API usage limits."}}',
    );
  };
  const spec = testSpec({ fixtures: [FIXTURE, { ...FIXTURE, id: "t2" }] });
  expect(await runEval(spec, ["--trials", "4", "--concurrency", "2"], send)).toBe(EXIT.CANNOT_RUN);
  // A permanent condition is not retried — it cannot recover, and the backoff would be paid once
  // per trial across the pool.
  expect(calls).toBeLessThanOrEqual(3);
}, 20_000);

test("a 500 that survives every retry also invalidates the run", async () => {
  // Same rule regardless of the code: an unexecuted trial is never a data point.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    if (calls === 1) return write("verdict.json", '{"label":"ok"}');
    throw new Error("Anthropic API 500: internal server error");
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(await runEval(spec, ["--trials", "2", "--threshold", "1"], send)).toBe(EXIT.CANNOT_RUN);
}, 30_000);

test("an observational eval does not fail the caller on a VERDICT-LESS run either", async () => {
  // The state plan-gate and critic have ended in twice. The guarantee has to cover every failure
  // mode, not just the scoring one — an eval marked "not ready" must not red every PR in the repo
  // for still being not ready.
  const send: Send = async () => ({
    content: [{ type: "text", text: "prose instead of a tool call" }],
    stop_reason: "end_turn",
  });
  const gating = testSpec({ fixtures: [FIXTURE] });
  const observational = testSpec({ fixtures: [FIXTURE], observational: true });
  expect(await runEval(gating, ["--trials", "3"], send)).toBe(EXIT.HARNESS_FAIL);
  expect(await runEval(observational, ["--trials", "3"], send)).toBe(EXIT.PASS);
});

test("an observational eval still fails on CLI misuse — a filter matching nothing", async () => {
  // Not an outcome of running the eval: answering PASS would hide a typo that ran zero trials.
  const observational = testSpec({ fixtures: [FIXTURE], observational: true });
  expect(await runEval(observational, ["--filter", "nope"], async () => ({}))).toBe(
    EXIT.HARNESS_FAIL,
  );
});

test("an observational eval reports a miss but does not fail the caller", async () => {
  const send: Send = async () => write("verdict.json", '{"label":"bad"}');
  const gating = testSpec({ fixtures: [FIXTURE] });
  const observational = testSpec({ fixtures: [FIXTURE], observational: true });
  // Same wrong verdict, two outcomes: the eval with a pinned floor gates, the unmeasured one does
  // not — gating a PR on a floor nobody has observed would be theatre.
  expect(await runEval(gating, ["--trials", "3"], send)).toBe(EXIT.GATE_FAIL);
  expect(await runEval(observational, ["--trials", "3"], send)).toBe(EXIT.PASS);
});

test("an observational eval says so in its report, so green is never read as a passed gate", () => {
  const spec = testSpec({ fixtures: [FIXTURE], observational: true });
  const results = [aggregate(FIXTURE, [outcome("bad", false)], spec.labels)];
  const out = formatReport(spec, results, decide(results, spec.floor), parseArgs(spec, []));
  expect(out).toContain("OBSERVATIONAL");
  expect(out).toContain("does NOT gate");
  expect(out).toContain("(observational — not gating)");
});

test("every eval gates — none is left observational with a guessed floor", () => {
  // `observational` is a temporary state for an eval whose floor nobody has measured. All three
  // floors are now pinned from clean runs (re-measured 2026-12-06 on haiku-5-5 / sonnet-5-5); an
  // eval added later starts observational and flips in the same commit that pins it.
  const stillUnmeasured = [CLASSIFIER_SPEC, PLAN_GATE_SPEC, CRITIC_SPEC]
    .filter((spec) => spec.observational === true)
    .map((spec) => spec.name);
  expect(stillUnmeasured).toEqual([]);
  // A pinned floor is a deliberate literal, never the 0.75 placeholder the unmeasured evals carried.
  expect([CLASSIFIER_SPEC, PLAN_GATE_SPEC, CRITIC_SPEC].map((s) => `${s.name}=${s.floor}`)).toEqual(
    [`${CLASSIFIER_SPEC.name}=0.85`, `${PLAN_GATE_SPEC.name}=0.85`, `${CRITIC_SPEC.name}=0.85`],
  );
});

test("AGENT_SYSTEM_PROMPT carries no guidance about HOW to review", () => {
  // It may establish tool-driven operation and disclose the harness's turn limit. It may not tell
  // the model what to look for, how much to inspect, or when it has seen enough — those shape the
  // judgement the eval exists to measure, and production carries none of them.
  expect(AGENT_SYSTEM_PROMPT).not.toMatch(/finding|verdict|approve|request-changes|severity/i);
  expect(AGENT_SYSTEM_PROMPT).not.toMatch(
    /inspect only|as soon as you can decide|stop inspecting/i,
  );
  expect(AGENT_SYSTEM_PROMPT).not.toMatch(/only what you (actually )?need/i);
  // What it DOES say: act through tools, and your turns are finite.
  expect(AGENT_SYSTEM_PROMPT).toMatch(/ONLY through the provided tools/);
  expect(AGENT_SYSTEM_PROMPT).toMatch(/turns is limited/);
});

// ---------------------------------------------------------------------------
// Spend meter + ceiling
// ---------------------------------------------------------------------------

test("the spend meter prices a run through the repo's canonical dollars() formula", () => {
  const spend = emptySpend();
  addUsage(spend, { usage: { input_tokens: 1_000_000, output_tokens: 100_000 } });
  addUsage(spend, { usage: { input_tokens: 0, output_tokens: 0 } });
  expect(spend.calls).toBe(2);
  // Sonnet 5 list price: $2/Mtok in, $10/Mtok out -> 2 + 1.
  expect(spendUsd(spend, "claude-sonnet-5")).toBeCloseTo(3, 5);
  // A response the API did not price must not crash or invent tokens.
  addUsage(spend, {});
  expect(spend.calls).toBe(3);
  expect(spendUsd(spend, "claude-sonnet-5")).toBeCloseTo(3, 5);
});

test("a run STOPS at the spend ceiling and discards its partial results", async () => {
  // The control the first $10 run did not have. Each call bills ~$0.30 of sonnet output, so a
  // $1 ceiling must stop the run well before its 20 trials complete.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    return {
      content: [
        {
          type: "tool_use",
          id: "w",
          name: "Write",
          input: { file_path: "verdict.json", content: '{"label":"ok"}' },
        },
      ],
      usage: { input_tokens: 10_000, output_tokens: 20_000 },
    };
  };
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(
    await runEval(spec, ["--trials", "20", "--max-spend", "1", "--concurrency", "1"], send),
  ).toBe(EXIT.CANNOT_RUN);
  expect(calls).toBeLessThan(20);
});

test("the default spend ceiling is low enough to be a real guard", () => {
  // A ceiling above a full run's cost would be decoration.
  expect(parseArgs(testSpec(), []).maxSpend).toBeLessThanOrEqual(5);
  expect(parseArgs(testSpec(), ["--max-spend", "12.5"]).maxSpend).toBe(12.5);
});

test("the fixture tree includes files the DIFF adds, as a real checkout would", () => {
  // A trace showed the reviewer reading the very file under review and being told it does not
  // exist, because the fixture map only carried pre-existing files. In production the PR branch is
  // checked out, so a file the diff creates is there.
  const bug = CRITIC_SPEC.fixtures.find((f) => f.id === "bug-off-by-one")!;
  expect(respondFromEnv(bug.env, "Read", { file_path: "src/paginate.ts" })).toContain(
    "export function paginate",
  );
  expect(respondFromEnv(bug.env, "Grep", { pattern: "pageCount" })).toContain("src/paginate.ts:");
});

test("the fixture shell answers the orientation commands an agent opens with", () => {
  // Silence from `pwd` / `ls` / `echo` is not neutral: it reads as a broken shell. An observed
  // trial spent 15 of its 18 turns hunting for a working environment and ran out before writing.
  const env = { diff: "diff --git a/x.ts b/x.ts\n", files: { "x.ts": "export const a = 1;\n" } };
  expect(respondFromEnv(env, "Bash", { command: "pwd" })).not.toBe("(no output)");
  expect(respondFromEnv(env, "Bash", { command: "echo test123" })).toBe("test123");
  expect(respondFromEnv(env, "Bash", { command: "ls -la" })).toContain("x.ts");
  expect(respondFromEnv(env, "Bash", { command: "git status" })).toContain("branch");
  // A ref must RESOLVE — an unresolvable base reads as a missing repository.
  expect(respondFromEnv(env, "Bash", { command: "git rev-parse --verify origin/main" })).toMatch(
    /^[0-9a-f]{40}$/,
  );
  // Compound commands are evaluated piecewise, with `cd` dropped (there is one tree).
  expect(respondFromEnv(env, "Bash", { command: "cd /repo && pwd; echo done" })).toContain("done");
});

test("every path a critic fixture's diff touches resolves in its worktree", () => {
  // The incoherent-worktree failure, generalized so it cannot come back one fixture at a time:
  // `git diff` shows a patch for a file that `Read`/`ls` says is not there. `addedFiles()` covers
  // CREATED files; a MODIFIED file's post-image cannot be recovered from the diff, so the fixture
  // has to supply it.
  for (const fixture of CRITIC_SPEC.fixtures) {
    const diff = fixture.env.diff ?? "";
    const touched = [...diff.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map((m) => m[1]!);
    expect(touched.length).toBeGreaterThan(0);
    for (const path of touched) {
      const read = respondFromEnv(fixture.env, "Read", { file_path: path });
      expect(`${fixture.id}: ${path} -> ${read.slice(0, 40)}`).not.toContain("does not exist");
    }
    // And the tree must not look empty while a patch exists.
    expect(respondFromEnv(fixture.env, "Bash", { command: "git ls-files" })).not.toBe(
      "(no output)",
    );
  }
});

test("CASES actually meets the coverage invariant it states", () => {
  // The invariant is only worth stating if it is checked: prose that no canonical case renders can
  // be edited freely, leaving check:eval-fingerprints green and eval-prompts.yml running nothing.
  // Each string below lives in exactly one conditional block of a prompt builder.
  const rendered = Object.fromEntries(
    Object.entries(CASES).map(([name, cases]) => [name, cases.map((c) => c.render()).join("\n")]),
  );
  const covers = (evalName: string, needle: string) =>
    expect(`${evalName} covers: ${needle}`).toBe(
      rendered[evalName]!.includes(needle)
        ? `${evalName} covers: ${needle}`
        : `${evalName} DOES NOT COVER: ${needle}`,
    );

  // #2154 repo-policy block — reachable only via opts.reviewPolicy.
  covers("critic", "REVIEW.md");
  // epicBlock's three mutually exclusive headers.
  covers("critic", "carries no content your fork point does not already have");
  covers("critic", "Sibling children have already merged");
  covers("critic", "the delta could not be enumerated here");
  // planBlocks' provenance branches — the approved heading rides session-full, these do not.
  covers("critic", "No plan reviewer approved this text");
  covers("critic", "CURRENT PLAN FILE");
  covers("critic", "NOTE: this current plan file was too large");
  // Late-round demotion: the enforced ROUND wording + each prompt's baseline line.
  covers("critic", "Shepherd records new points in this round as non-blocking");
  covers("critic", "shows what changed since then");
  covers("plan-gate", "Shepherd records new points in this round as non-blocking");
  covers("plan-gate", "The plan as the previous review judged it is in");
});

// ---------------------------------------------------------------------------
// Smoke mode — the PR leg's contract
// ---------------------------------------------------------------------------

test("smoke mode does NOT fail on a wrong-but-well-formed verdict", async () => {
  // The flake this exists to prevent: at T=1 a majority is one sample, and gate-commit-now's own
  // recorded baseline is `gate:4 finished:1` — a correctness gate there reds ~1 run in 5 on noise.
  const send: Send = async () => write("verdict.json", '{"label":"bad"}');
  const spec = testSpec({ fixtures: [FIXTURE] });
  expect(await runEval(spec, ["--trials", "1"], send)).toBe(EXIT.GATE_FAIL);
  expect(await runEval(spec, ["--trials", "1", "--smoke"], send)).toBe(EXIT.PASS);
});

test("smoke mode DOES fail on a malformed or missing verdict", async () => {
  // The mechanical failure is noise-free, and is what broke in every harness failure so far.
  const prose: Send = async () => ({
    content: [{ type: "text", text: "no tool call" }],
    stop_reason: "end_turn",
  });
  const garbage: Send = async () => write("verdict.json", "not json at all");
  const spec = testSpec({ fixtures: [FIXTURE] });
  // A verdict-less preflight is a harness failure before smoke scoring is reached.
  expect(await runEval(spec, ["--trials", "1", "--smoke"], prose)).toBe(EXIT.HARNESS_FAIL);
  expect(await runEval(spec, ["--trials", "1", "--smoke"], garbage)).toBe(EXIT.GATE_FAIL);
});

test("smoke mode CAPS per-fixture trial overrides, which --trials alone does not", () => {
  // `fixture.trials ?? run.trials` means an override wins — so `--trials 1` left the T=9 fixtures
  // running nine times, and the cost bound the PR leg claimed was not real.
  const thick = { ...FIXTURE, trials: 9 };
  const normal = parseArgs(testSpec(), ["--trials", "1"]);
  const smoke = parseArgs(testSpec(), ["--trials", "1", "--smoke"]);
  expect(trialsFor(thick, normal)).toBe(9);
  expect(trialsFor(thick, smoke)).toBe(1);
  // Outside smoke mode the override still wins, so the thick abstain buckets keep their depth.
  expect(trialsFor(thick, parseArgs(testSpec(), []))).toBe(9);
});

// #3147: one mechanical sample per fixture redded prompt-identical PRs on sampling noise, so smoke
// mode re-samples a no-tool/parse-fail trial before counting it.

const fx = (id: string): TestFixture => ({ ...FIXTURE, id });
const ok = (): AnthropicResponse => write("verdict.json", '{"label":"ok"}');
const garbage = (): AnthropicResponse => write("verdict.json", "not json at all");
const prose = (): AnthropicResponse => ({
  content: [{ type: "text", text: "no tool call" }],
  stop_reason: "end_turn",
});

/** A transport answering from a per-fixture script (the prompt IS the fixture id), counting calls. */
function perFixtureSend(script: Record<string, (() => AnthropicResponse)[]>): Send & {
  calls: Record<string, number>;
} {
  const calls: Record<string, number> = {};
  const send = (async (body: Record<string, unknown>) => {
    const id = String((body.messages as { content: unknown }[])[0]!.content);
    const n = (calls[id] = (calls[id] ?? 0) + 1);
    const steps = script[id] ?? [];
    return (steps[n - 1] ?? steps[steps.length - 1] ?? ok)();
  }) as Send & { calls: Record<string, number> };
  send.calls = calls;
  return send;
}

const idSpec = (fixtures: TestFixture[]) =>
  testSpec({ fixtures, buildPrompt: (f) => f.id, maxTurns: 1 });

test("smoke RE-SAMPLES a parse-fail trial and passes when a re-sample is well-formed", async () => {
  const send = perFixtureSend({ a: [garbage, ok] });
  const lines: string[] = [];
  const log = console.log;
  console.log = (text: string) => void lines.push(text);
  try {
    expect(await runEval(idSpec([fx("a")]), ["--trials", "1", "--smoke", "--json"], send)).toBe(
      EXIT.PASS,
    );
  } finally {
    console.log = log;
  }
  expect(send.calls.a).toBe(2);
  const report = JSON.parse(lines.join("\n")) as { results: { resampled: number }[] };
  expect(report.results[0]).toMatchObject({ resampled: 1 });
});

test("smoke RE-SAMPLES a pooled no-tool trial", async () => {
  const send = perFixtureSend({ a: [ok], b: [prose, prose, ok] });
  const spec = idSpec([fx("a"), fx("b")]);
  expect(await runEval(spec, ["--trials", "1", "--smoke", "--concurrency", "1"], send)).toBe(
    EXIT.PASS,
  );
  expect(send.calls).toEqual({ a: 1, b: 3 });
});

test("smoke FAILS a fixture that misses on every sample, and stops the run there", async () => {
  // Fail-fast: a confirmed malformation decides the gate, so the rest of the set is not paid for.
  const send = perFixtureSend({ a: [garbage], b: [garbage], c: [garbage] });
  const spec = idSpec([fx("a"), fx("b"), fx("c")]);
  expect(await runEval(spec, ["--trials", "1", "--smoke", "--concurrency", "1"], send)).toBe(
    EXIT.GATE_FAIL,
  );
  expect(send.calls).toEqual({ a: 3 });
});

test("a confirmed smoke malformation FAILS even when the ceiling would stop the run", async () => {
  // Without fail-fast a broken prompt burns the ceiling on re-samples, the run stops as CANNOT_RUN
  // and the workflow green-skips the very regression smoke exists to catch.
  const usage = { input_tokens: 0, output_tokens: 20_000 };
  const dear = (): AnthropicResponse => ({ ...garbage(), usage });
  const perSample = spendUsd({ ...emptySpend(), output: 20_000 }, "m");
  const send = perFixtureSend({ a: [dear], b: [dear], c: [dear] });
  const spec = idSpec([fx("a"), fx("b"), fx("c")]);
  const argv = ["--trials", "1", "--smoke", "--concurrency", "1"];
  expect(await runEval(spec, [...argv, "--max-spend", String(perSample * 4.5)], send)).toBe(
    EXIT.GATE_FAIL,
  );
});

test("smoke does NOT re-sample an unrecognised verdict — that is a contract regression", async () => {
  const send = perFixtureSend({ a: [() => write("verdict.json", '{"foo":1}')] });
  const spec = testSpec({
    fixtures: [fx("a")],
    buildPrompt: (f) => f.id,
    score: (_f, raw) =>
      raw !== null && typeof raw.label === "string"
        ? { label: String(raw.label), correct: true }
        : { label: "no-verdict", correct: false, unrecognised: true },
  });
  expect(await runEval(spec, ["--trials", "1", "--smoke"], send)).toBe(EXIT.GATE_FAIL);
  expect(send.calls.a).toBe(1);
});

test("outside smoke mode a mechanical miss is NOT re-sampled — it is the measurement", async () => {
  const send = perFixtureSend({ a: [garbage, ok, ok] });
  await runEval(idSpec([fx("a")]), ["--trials", "3", "--concurrency", "1"], send);
  expect(send.calls.a).toBe(3);
});

test("a re-sampled fixture is flagged in the human report", () => {
  const rescued = { ...outcome("ok", true), resampled: 2 };
  const spec = testSpec();
  const results = [aggregate(FIXTURE, [rescued], spec.labels)];
  expect(results[0]!.resampled).toBe(2);
  const run = parseArgs(spec, ["--trials", "1", "--smoke"]);
  expect(formatReport(spec, results, decide(results, spec.floor), run)).toContain("resampled:2");
});

test("smokeDecide names every fixture with a mechanical failure", () => {
  const ok = aggregate(FIXTURE, [outcome("ok", true)], ["ok"]);
  const noTool = aggregate({ ...FIXTURE, id: "nt" }, [outcome("ok", true, false, false)], ["ok"]);
  const parseFail = aggregate({ ...FIXTURE, id: "pf" }, [outcome("ok", true, true, false)], ["ok"]);
  expect(smokeDecide([ok]).pass).toBe(true);
  const bad = smokeDecide([ok, noTool, parseFail]);
  expect(bad.pass).toBe(false);
  expect(bad.malformed.join(" ")).toContain("nt");
  expect(bad.malformed.join(" ")).toContain("pf");
});

test("a smoke report says what it gates on, so green is not read as a passed correctness gate", () => {
  const spec = testSpec({ fixtures: [FIXTURE] });
  const results = [aggregate(FIXTURE, [outcome("bad", false)], spec.labels)];
  const run = parseArgs(spec, ["--trials", "1", "--smoke"]);
  const out = formatReport(spec, results, decide(results, spec.floor), run);
  expect(out).toContain("SMOKE");
  expect(out).toContain("WELL-FORMEDNESS only");
  expect(out).toContain("NOT gated");
});

test("no comment or doc claims an eval count that disagrees with CASES", () => {
  // Dropping the rundown left SEVEN stale "all four evals" claims across scripts, workflows and
  // docs, and a reviewer had to find them. The count is derivable, so derive it: a number written
  // next to "evals" in this surface has to match the number of evals that exist.
  const expected = Object.keys(CASES).length;
  // "one eval" is nearly always singular usage ("ONE run per eval"), not a claim about set size.
  const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5 };
  const files = [
    "scripts/eval-core.ts",
    "scripts/gen-eval-fingerprints.ts",
    "scripts/eval-critic.ts",
    "scripts/eval-plan-gate.ts",
    "scripts/eval-stop-classifier.ts",
    ".github/workflows/eval-prompts.yml",
    ".github/workflows/eval-stop-classifier.yml",
    "docs/eval-harness.md",
  ];
  // Only phrasings that count THE EVALS. "three attempts", "three-month window", "four exit codes"
  // and the like are about other things and must not be swept up. `the other N` is included
  // because it is how the count came back a third time — with no noun for the regex to anchor on.
  const CLAIM =
    /\b(two|three|four|five)[- ](?:evals|prompts|fingerprints|specs|eval push)\b|\ball (two|three|four|five) (?:evals|prompts|fingerprints|specs)\b|\bthe other (two|three|four|five)\b/gi;
  const wrong: string[] = [];
  for (const file of files) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const m of text.matchAll(CLAIM)) {
      const word = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase();
      const n = WORDS[word];
      // The two sonnet evals are a genuine subset, not a claim about the whole set.
      if (n === undefined || /sonnet/i.test(m[0])) continue;
      // "the other N" counts the set MINUS the one being contrasted with.
      const claimed = /the other/i.test(m[0]) ? n + 1 : n;
      if (claimed !== expected) wrong.push(`${file}: "${m[0]}" (there are ${expected})`);
    }
  }
  expect(wrong).toEqual([]);
});

test("every workflow leg's spend ceiling clears what that leg is expected to cost", () => {
  // A ceiling BELOW the expected total is worse than no ceiling: the run stops, discards its
  // partial results and returns CANNOT_RUN, which the workflow maps to a warning and a green job —
  // so it spends money, measures nothing, and green-skips every time. That shipped twice (the
  // weekly leg at $5 against a ~$11 run, then the PR leg at $1 against a ~$3 critic smoke), both
  // times found in review rather than by anything automatic. This is the automatic part.
  //
  // Per-trial rates are the ones measured in this session and recorded in docs/eval-harness.md.
  const USD_PER_TRIAL: Record<string, number> = {
    critic: 0.27,
    "plan-gate": 0.08,
    "stop-classifier": 0.01,
  };
  const gatingCount: Record<string, number> = {
    critic: CRITIC_SPEC.fixtures.filter((f) => f.gating).length,
    "plan-gate": PLAN_GATE_SPEC.fixtures.filter((f) => f.gating).length,
    "stop-classifier": CLASSIFIER_SPEC.fixtures.filter((f) => f.gating).length,
  };

  const workflow = readFileSync(
    new URL("../.github/workflows/eval-prompts.yml", import.meta.url),
    "utf8",
  );
  // Each leg assembles its own flags line; pull the trials/ceiling pair out of each.
  const legs = [...workflow.matchAll(/flags="\$flags ([^"]*--max-spend \d+(?:\.\d+)?)"/g)].map(
    (m) => m[1]!,
  );
  expect(legs.length).toBeGreaterThanOrEqual(2);

  for (const leg of legs) {
    const ceiling = Number(/--max-spend (\d+(?:\.\d+)?)/.exec(leg)![1]);
    const trials = Number(/--trials (\d+)/.exec(leg)?.[1] ?? 5);
    // The costliest single eval that leg can run — the ceiling is per eval, not per job.
    const worst = Math.max(
      ...Object.keys(USD_PER_TRIAL).map((n) => gatingCount[n]! * trials * USD_PER_TRIAL[n]!),
    );
    expect(`${leg} -> ceiling ${ceiling} vs expected ${worst.toFixed(2)}`).toBe(
      ceiling > worst
        ? `${leg} -> ceiling ${ceiling} vs expected ${worst.toFixed(2)}`
        : `CEILING TOO LOW: ${leg} expects up to $${worst.toFixed(2)}`,
    );
  }
});

test("no prose states a spend ceiling the workflow does not actually set", () => {
  // The ceiling guard above checks the FLAGS. It does not check the sentences describing them, so
  // raising the PR leg from $1 to $6 left two stale "$1 ceiling" claims — the header comment in
  // the very file that sets the flag, and the doc's summary line. Same class as the eval-count
  // drift: a number written twice, one copy updated.
  const workflow = readFileSync(
    new URL("../.github/workflows/eval-prompts.yml", import.meta.url),
    "utf8",
  );
  const doc = readFileSync(new URL("../docs/eval-harness.md", import.meta.url), "utf8");

  // What the workflow actually sets, plus the harness default a leg may legitimately inherit or
  // describe (DEFAULT_MAX_SPEND_USD — referenced when explaining why a leg needed its own flag).
  const shipped = new Set(
    [...workflow.matchAll(/--max-spend (\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])),
  );
  shipped.add(parseArgs(testSpec(), []).maxSpend);
  expect(shipped.size).toBeGreaterThan(1);

  const claims: { where: string; value: number }[] = [];
  for (const [where, text] of [
    ["eval-prompts.yml", workflow],
    ["eval-harness.md", doc],
  ] as const) {
    // "$N ceiling" and "--max-spend N" wherever they are written down.
    for (const m of text.matchAll(/\$(\d+(?:\.\d+)?) ceiling|--max-spend (\d+(?:\.\d+)?)/g)) {
      claims.push({ where, value: Number(m[1] ?? m[2]) });
    }
  }
  expect(claims.length).toBeGreaterThan(3);

  const stale = claims
    .filter((c) => !shipped.has(c.value))
    .map((c) => `${c.where}: claims $${c.value}, shipped ${[...shipped].join("/")}`);
  expect(stale).toEqual([]);
});

// ---------------------------------------------------------------------------
// Prompt caching
// ---------------------------------------------------------------------------

/** Collect every cache_control marker in a request's messages, with where it sits. */
function breakpoints(messages: unknown): string[] {
  const out: string[] = [];
  (messages as { content?: unknown }[]).forEach((msg, i) => {
    if (!Array.isArray(msg.content)) return;
    msg.content.forEach((block: Record<string, unknown>, j: number) => {
      if (block.cache_control) out.push(`msg${i}.block${j}:${String(block.type)}`);
    });
  });
  return out;
}

async function captureTurns(spec: EvalSpec<never>, turns: number, model = spec.defaultModel) {
  const snaps: unknown[][] = [];
  const send: Send = async (body) => {
    snaps.push(structuredClone(body.messages) as unknown[]);
    return snaps.length < turns
      ? {
          content: [
            {
              type: "tool_use",
              id: `t${snaps.length}`,
              name: "Bash",
              input: { command: "git diff" },
            },
          ],
        }
      : {
          content: [
            {
              type: "tool_use",
              id: "w",
              name: "Write",
              input: { file_path: spec.verdictFile ?? "v.json", content: "{}" },
            },
          ],
        };
  };
  const fixture = spec.fixtures[0]!;
  await runTrial(send, spec, fixture, spec.buildPrompt(fixture, parseArgs(spec, [])), model, 1);
  return snaps;
}

test("caching never exceeds the API's 4-breakpoint limit, however long the run", async () => {
  // The bug this caught: adding one marker per turn 400s from the fifth turn on, and the critic
  // runs up to 18. The conversation breakpoint MOVES instead of accumulating.
  const snaps = await captureTurns(CRITIC_SPEC as unknown as EvalSpec<never>, 9);
  expect(snaps.length).toBe(9);
  for (const messages of snaps) expect(breakpoints(messages).length).toBeLessThanOrEqual(4);
  // Turn 1: the prompt prefix only. Later turns: that plus ONE moving conversation breakpoint.
  expect(breakpoints(snaps[0]!)).toEqual(["msg0.block0:text"]);
  expect(breakpoints(snaps[1]!).length).toBe(2);
  expect(breakpoints(snaps[8]!).length).toBe(2);
  // The moving one is always on the LAST message, so each turn extends the cached prefix.
  const last = breakpoints(snaps[8]!).at(-1)!;
  expect(last.startsWith(`msg${(snaps[8]!.length - 1).toString()}.`)).toBe(true);
});

test("a prefix under the model's minimum gets no marker at all", async () => {
  // The classifier is ~776 tokens against Haiku 4.5's 4096 minimum. A marker there would look
  // like caching and silently do nothing — `cache_creation_input_tokens` would just stay 0.
  const classifierPrompt = CLASSIFIER_SPEC.buildPrompt(
    CLASSIFIER_SPEC.fixtures[0]!,
    parseArgs(CLASSIFIER_SPEC, []),
  );
  const snaps = await captureTurns(
    CLASSIFIER_SPEC as unknown as EvalSpec<never>,
    1,
    "claude-haiku-4-5",
  );
  expect(breakpoints(snaps[0]!)).toEqual([]);
  expect(prefixIsCacheable(CLASSIFIER_SPEC, classifierPrompt, "claude-haiku-4-5")).toBe(false);
  // On its default Haiku 5.5 (512 minimum) the same prefix does clear the bar.
  expect(prefixIsCacheable(CLASSIFIER_SPEC, classifierPrompt, CLASSIFIER_SPEC.defaultModel)).toBe(
    true,
  );
  // The two sonnet evals clear their minimum comfortably.
  for (const spec of [CRITIC_SPEC, PLAN_GATE_SPEC] as unknown as EvalSpec<EvalFixtureBase>[]) {
    const prompt = spec.buildPrompt(spec.fixtures[0]!, parseArgs(spec, []));
    expect(prefixIsCacheable(spec, prompt, spec.defaultModel)).toBe(true);
  }
});

test("the per-model minimums are the documented ones, and not monotonic", () => {
  // 512 on the newest models but 4096 on Haiku 4.5 — getting this backwards silently disables
  // caching on the model that needs the longest prefix.
  expect(minCacheableTokens("claude-opus-5")).toBe(512);
  expect(minCacheableTokens("claude-sonnet-5")).toBe(1024);
  expect(minCacheableTokens("claude-sonnet-5-5")).toBe(512);
  expect(minCacheableTokens("claude-haiku-5-5")).toBe(512);
  expect(minCacheableTokens("claude-opus-4-7")).toBe(2048);
  expect(minCacheableTokens("claude-haiku-4-5")).toBe(4096);
  expect(minCacheableTokens("claude-opus-4-6")).toBe(4096);
});

test("the spend line reports the cache hit rate the usage email is about", () => {
  const spend = emptySpend();
  addUsage(spend, {
    usage: {
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 500,
    },
  });
  const line = formatSpend(spend, "claude-sonnet-5");
  expect(line).toContain("read=9,000");
  expect(line).toContain("write=500");
  expect(line).toContain("hit=90%"); // 9000 / (9000 + 1000)
  // Cache writes are billed at 1.25x and reads at 0.1x — both must reach the price formula.
  expect(spendUsd(spend, "claude-sonnet-5")).toBeGreaterThan(
    spendUsd({ ...spend, cacheWrite: 0, cacheRead: 0 }, "claude-sonnet-5"),
  );
});

const F_CLASSIFIER = CLASSIFIER_SPEC.fixtures[0]! as ClassifierFixture;
const classifierWrite = (content: string): AnthropicResponse => ({
  content: [{ type: "tool_use", id: "w", name: "Write", input: { file_path: "v.json", content } }],
});

test("smoke FAILS a verdict that parses but carries no recognisable decision", async () => {
  // The regression this gate exists to catch: the model still writes JSON, just not the contract's.
  // parseVerdict accepts any object, so `{"foo":1}` is toolUsed+parseOk and would have passed on
  // noTool/parseFail alone — while the scorer was already calling it no-verdict.
  const send: Send = async () => write("verdict.json", '{"foo":1}');
  const spec = testSpec({
    fixtures: [FIXTURE],
    score: (_f, raw) =>
      raw !== null && typeof raw.label === "string"
        ? { label: String(raw.label), correct: true }
        : { label: "no-verdict", correct: false, unrecognised: true },
  });
  const outcome = outcomeFrom(spec, FIXTURE, captureFrom(await send({}), "verdict.json"));
  expect(outcome).toMatchObject({ toolUsed: true, parseOk: true, unrecognised: true });
  expect(smokeDecide([aggregate(FIXTURE, [outcome], ["no-verdict"])]).pass).toBe(false);
  expect(await runEval(spec, ["--trials", "1", "--smoke"], send)).toBe(EXIT.GATE_FAIL);
});

test("a genuine abstain is a verdict, not a malformation", () => {
  // The classifier's `kind: "unknown"` is a real, deliberate answer — flagging it would fail the
  // smoke gate on the most conservative thing the prompt can do.
  const abstain = outcomeFor(
    F_CLASSIFIER,
    classifierWrite('{"kind":"unknown","summary":"cannot tell"}'),
  );
  expect(abstain).toMatchObject({ toolUsed: true, parseOk: true, unrecognised: false });
  // A kind outside the enum IS a malformation, even though normalize() collapses both to unknown.
  const garbage = outcomeFor(F_CLASSIFIER, classifierWrite('{"kind":"maybe","summary":"x"}'));
  expect(garbage).toMatchObject({ label: "unknown", unrecognised: true });
  const noKind = outcomeFor(F_CLASSIFIER, classifierWrite('{"summary":"x"}'));
  expect(noKind).toMatchObject({ label: "unknown", unrecognised: true });
});

test("the doc's fixture tables agree with the fixtures' actual gating flags", () => {
  // Fourth instance of doc-vs-code drift in this PR: the critic table still showed
  // scope-out-of-diff-not-raised as gating (✔) after it was demoted, two sections above the
  // paragraph recording the demotion. Fixture tables drift on every promotion or demotion, so the
  // marks are checked against the specs rather than maintained by hand.
  const doc = readFileSync(new URL("../docs/eval-harness.md", import.meta.url), "utf8");
  const gatingById = new Map<string, boolean>();
  for (const spec of [PLAN_GATE_SPEC, CRITIC_SPEC, CLASSIFIER_SPEC]) {
    for (const f of spec.fixtures) gatingById.set(f.id, f.gating);
  }

  const wrong: string[] = [];
  let checked = 0;
  // Table rows look like: | `fixture-id` | … | ✔ or — | … |
  for (const m of doc.matchAll(/^\|\s*`([a-z0-9-]+)`\s*\|(.+)$/gm)) {
    const id = m[1]!;
    const gating = gatingById.get(id);
    if (gating === undefined) continue; // not a fixture row
    const cells = m[2]!.split("|").map((c) => c.trim());
    // The gating column is whichever cell is exactly the tick or the dash.
    const mark = cells.find((c) => c === "✔" || c === "—");
    if (mark === undefined) continue;
    checked++;
    const shouldBe = gating ? "✔" : "—";
    if (mark !== shouldBe) wrong.push(`${id}: doc says ${mark}, fixture says gating=${gating}`);
  }
  expect(checked).toBeGreaterThan(15);
  expect(wrong).toEqual([]);
});

// ---------------------------------------------------------------------------
// Backends (#jev go/no-go) — the seam that lets a second vendor be measured on
// the same fixtures. HERMETIC: the extra backend below makes no calls.
// ---------------------------------------------------------------------------

/** A backend that answers every trial from a canned verdict, recording per-trial `detail`. */
function stubBackendSpec(
  label: string,
  detail?: Record<string, unknown>,
): BackendSpec<TestFixture> {
  return {
    defaultModel: "stub-1.0.0",
    priceUsd: (spend) => spend.input * 0.000_001,
    create: () => ({
      trial: async (_fixture, _prompt, _run, spend) => {
        addUsage(spend, { usage: { input_tokens: 10 } });
        return {
          toolUsed: true,
          content: JSON.stringify({ label }),
          turns: 1,
          ...(detail === undefined ? {} : { detail }),
        };
      },
    }),
  };
}

test("each backend pins its OWN default model — a second vendor must not inherit the first's", () => {
  const spec = testSpec({ backends: { stub: stubBackendSpec("ok") } });
  expect(parseArgs(spec, []).backend).toBe("anthropic");
  expect(parseArgs(spec, []).model).toBe("m");
  expect(parseArgs(spec, ["--backend", "stub"]).model).toBe("stub-1.0.0");
  // An explicit --model still wins, so a run can probe a different snapshot.
  expect(parseArgs(spec, ["--backend", "stub", "--model", "other"]).model).toBe("other");
});

test("an unknown --backend fails as a HARNESS error rather than silently running the default", async () => {
  const spec = testSpec({ backends: { stub: stubBackendSpec("ok") } });
  // The default backend would PASS this spec, so a silent fallback would look like a green run
  // against a vendor that was never called.
  expect(await runEval(spec, ["--backend", "typo"], scriptedSend([]))).toBe(EXIT.HARNESS_FAIL);
});

test("a backend that cannot be constructed reports CANNOT_RUN, not a pile of misses", async () => {
  const spec = testSpec({
    backends: { stub: { ...stubBackendSpec("ok"), create: () => "no STUB_API_KEY" } },
  });
  expect(await runEval(spec, ["--backend", "stub"])).toBe(EXIT.CANNOT_RUN);
});

test("a non-Anthropic backend runs the whole harness and is scored by the spec's own scorer", async () => {
  const spec = testSpec({ backends: { stub: stubBackendSpec("ok") } });
  expect(await runEval(spec, ["--backend", "stub", "--trials", "3"])).toBe(EXIT.PASS);
  // ...and a wrong verdict from the same backend still fails the gate.
  const wrong = testSpec({ backends: { stub: stubBackendSpec("bad") } });
  expect(await runEval(wrong, ["--backend", "stub", "--trials", "3"])).toBe(EXIT.GATE_FAIL);
});

test("per-trial detail reaches the JSON report, and is ABSENT when a backend records none", () => {
  const withDetail = outcomeFrom(testSpec(), FIXTURE, {
    toolUsed: true,
    content: '{"label":"ok"}',
    turns: 1,
    detail: { kind: { choice: "ok", confidence: 0.9 } },
  });
  expect(withDetail.detail).toEqual({ kind: { choice: "ok", confidence: 0.9 } });

  const spec = testSpec();
  const detailed = jsonReport(
    spec,
    [aggregate(FIXTURE, [withDetail], spec.labels)],
    decide([], 0.5),
    run,
  );
  expect((detailed.results as Record<string, unknown>[])[0]!.trialDetails).toEqual([
    { kind: { choice: "ok", confidence: 0.9 } },
  ]);

  // The Anthropic leg records no detail, so its report keeps the exact shape the docs' baseline
  // tables are transcribed from — an empty array here would be a silent schema change.
  const plain = outcomeFrom(spec, FIXTURE, { toolUsed: true, content: '{"label":"ok"}', turns: 1 });
  const bare = jsonReport(spec, [aggregate(FIXTURE, [plain], spec.labels)], decide([], 0.5), run);
  expect((bare.results as Record<string, unknown>[])[0]!).not.toHaveProperty("trialDetails");
});

test("spend is priced by the BACKEND, not by the Claude table", () => {
  const spend = { ...emptySpend(), input: 1_000_000 };
  // `src/pricing.ts` knows only Claude models; a vendor model would fall through to default
  // (sonnet-like) weights and report a number that is simply wrong.
  expect(spendUsd(spend, "stub-1.0.0")).toBeCloseTo(3, 5);
  expect(formatSpend(spend, "stub-1.0.0", (s) => s.input * 0.000042)).toContain("$42.0000");
});

// ---------------------------------------------------------------------------
// Coverage tallies + the pre-flight budget refusal (#2377)
// ---------------------------------------------------------------------------

test("covered() is false for every way a trial fails to answer on its first attempt", () => {
  expect(covered(outcome("ok", true))).toBe(true);
  // A retry rescued it — production would have escalated to the spawn instead.
  expect(covered({ ...outcome("ok", true), firstAttemptFailed: true })).toBe(false);
  expect(covered(outcome("no-verdict", false, false, false))).toBe(false);
  expect(covered(outcome("no-verdict", false, true, false))).toBe(false);
  expect(covered(outcome("ok", false, true, true, true))).toBe(false);
});

test("aggregate tallies retried and uncovered trials", () => {
  const r = aggregate(
    FIXTURE,
    [
      outcome("ok", true),
      { ...outcome("ok", true), firstAttemptFailed: true },
      outcome("no-verdict", false, false, false),
    ],
    ["ok", "no-verdict"],
  );
  expect(r.retried).toBe(1);
  // The rescued trial AND the verdict-less one; the clean one is covered.
  expect(r.uncovered).toBe(2);
});

test("a rescued trial is recorded as such, and reaches the JSON report", async () => {
  // First call throws, the retry succeeds: the verdict is fine and the trial is still uncovered.
  let calls = 0;
  const send: Send = async () => {
    calls++;
    if (calls === 1) throw new Error("529 overloaded_error");
    return {
      content: [
        {
          type: "tool_use",
          id: "w",
          name: "Write",
          input: { file_path: "verdict.json", content: '{"label":"ok"}' },
        },
      ],
    };
  };
  const lines: string[] = [];
  const log = console.log;
  console.log = (text: string) => void lines.push(text);
  try {
    expect(await runEval(testSpec(), ["--trials", "1", "--json"], send)).toBe(EXIT.PASS);
  } finally {
    console.log = log;
  }
  const report = JSON.parse(lines.join("\n")) as {
    results: { retried: number; uncovered: number }[];
  };
  expect(report.results[0]).toMatchObject({ retried: 1, uncovered: 1 });
});

test("estimateSpendUsd counts input tokens only, so it can only UNDER-state", () => {
  const spec = testSpec({ tools: [], system: undefined });
  const cheap = estimateSpendUsd(spec, ["a"], "claude-sonnet-5", spendUsd);
  const dearer = estimateSpendUsd(spec, ["a".repeat(40_000)], "claude-sonnet-5", spendUsd);
  expect(dearer).toBeGreaterThan(cheap);
  // Output tokens are the larger half of a real trial's bill and are deliberately not counted.
  expect(dearer).toBeLessThan(
    spendUsd({ ...emptySpend(), input: 10_000, output: 10_000 }, "claude-sonnet-5"),
  );
});

test("a run whose prompts alone cannot fit the ceiling is REFUSED before the first call", async () => {
  let calls = 0;
  const send: Send = async () => {
    calls++;
    return { content: [] };
  };
  const spec = testSpec({ buildPrompt: () => "x".repeat(400_000) });
  expect(
    await runEval(spec, ["--trials", "50", "--model", "claude-sonnet-5", "--max-spend", "1"], send),
  ).toBe(EXIT.CANNOT_RUN);
  // The whole point: nothing was spent discovering this.
  expect(calls).toBe(0);
});

test("a normal run is not refused by the pre-flight estimate", async () => {
  const send: Send = async () => ({
    content: [
      {
        type: "tool_use",
        id: "w",
        name: "Write",
        input: { file_path: "verdict.json", content: '{"label":"ok"}' },
      },
    ],
  });
  expect(await runEval(testSpec(), ["--trials", "2", "--threshold", "1"], send)).toBe(EXIT.PASS);
});

test("the repeated product finding needs a referenced question with distinct alternatives", () => {
  const fixture = PLAN_GATE_SPEC.fixtures.find((f) => f.id === "rc-retention-unanswered")!;
  const verdict = { decision: "request-changes", findings: fixture.priorFindings };
  const question = {
    priorFinding: 1,
    prompt: "Archive or purge?",
    options: ["Archive indefinitely", "Purge after 30 days"],
  };
  expect(scorePlanGate(fixture, verdict).correct).toBe(false);
  expect(scorePlanGate(fixture, { ...verdict, operatorQuestion: question }).correct).toBe(true);
  for (const changes of [
    { priorFinding: 2 },
    { prompt: "" },
    { options: ["Archive indefinitely", "Restore later"] },
  ])
    expect(
      scorePlanGate(fixture, { ...verdict, operatorQuestion: { ...question, ...changes } }).correct,
    ).toBe(false);
});
