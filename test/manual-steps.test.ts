import { test, expect, describe } from "bun:test";
import {
  addsBlockingStep,
  parseManualSteps,
  parseManualStepChecklist,
  tickStepsInBody,
} from "../src/manual-steps";
import { MANUAL_STEPS_NOTICE } from "../src/service";

const block = (lines: string) => "Some PR prose.\n\n```shepherd:manual-steps\n" + lines + "\n```\n";

describe("parseManualSteps — manual-operator-step carrier parsing (#1059)", () => {
  test("empty / falsy body → []", () => {
    expect(parseManualSteps("")).toEqual([]);
    expect(parseManualSteps("just prose, no carrier")).toEqual([]);
  });

  test("fenced block: each task line → a step, order preserved", () => {
    const body = block(
      "- [ ] Set FLOWAGENT_WORKER_CONCURRENCY=4 in prod env\n- [ ] Run `bun run backfill` once after deploy",
    );
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "Set FLOWAGENT_WORKER_CONCURRENCY=4 in prod env", postMerge: false },
      { id: "ms2", text: "Run `bun run backfill` once after deploy", postMerge: false },
    ]);
  });

  test("POST-MERGE prefix (case-insensitive) sets postMerge + is stripped", () => {
    const body = block(
      "- [ ] POST-MERGE: rotate the webhook secret\n- [ ] post-merge: restart worker",
    );
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "rotate the webhook secret", postMerge: true },
      { id: "ms2", text: "restart worker", postMerge: true },
    ]);
  });

  test("non-list lines inside the fence are ignored", () => {
    const body = block("Here are the steps:\n- [ ] do the thing\nthanks!");
    expect(parseManualSteps(body)).toEqual([{ id: "ms1", text: "do the thing", postMerge: false }]);
  });

  test("empty task line (no text) is skipped", () => {
    const body = block("- [ ] \n- [ ] real step");
    expect(parseManualSteps(body)).toEqual([{ id: "ms1", text: "real step", postMerge: false }]);
  });

  test("Manual-Step: trailer lines (column-0 anchored) are parsed", () => {
    const body =
      "PR body\n\nManual-Step: set the env var\nManual-Step: POST-MERGE: flip the flag\n";
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "set the env var", postMerge: false },
      { id: "ms2", text: "flip the flag", postMerge: true },
    ]);
  });

  test("quoted / indented / blockquoted Manual-Step: lines must NOT match", () => {
    const body = [
      "Note: a reviewer wrote `Manual-Step: do X` inline.",
      "> Manual-Step: this is quoted in a blockquote",
      "   Manual-Step: this is indented",
      "see Manual-Step: in the middle of a sentence",
    ].join("\n");
    expect(parseManualSteps(body)).toEqual([]);
  });

  test("merge + dedupe across both sources in normalized space; postMerge OR-ed", () => {
    const body =
      block("- [ ] Restart the   worker") + "\nManual-Step: POST-MERGE: restart the worker\n"; // same step, whitespace + post-merge differ
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "Restart the   worker", postMerge: true },
    ]);
  });

  test("malformed: unclosed fence still reads task lines to end of body", () => {
    const body = "intro\n\n```shepherd:manual-steps\n- [ ] orphaned step\n- [ ] second";
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "orphaned step", postMerge: false },
      { id: "ms2", text: "second", postMerge: false },
    ]);
  });

  test("block + distinct trailer steps both appear, in order", () => {
    const body = block("- [ ] block step") + "\nManual-Step: trailer step\n";
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "block step", postMerge: false },
      { id: "ms2", text: "trailer step", postMerge: false },
    ]);
  });

  // Drift guard (#1257): the carrier example embedded in the agent-facing MANUAL_STEPS_NOTICE must
  // stay parseable by THIS parser. If a wording edit breaks the fence-open line, a checkbox line, or
  // the POST-MERGE prefix, agents would emit non-parsing carriers and the Owed lens would silently
  // never populate. Pinning the notice's own example to parseManualSteps catches that at CI time.
  test("MANUAL_STEPS_NOTICE's embedded example parses to the documented steps (incl. POST-MERGE)", () => {
    expect(parseManualSteps(MANUAL_STEPS_NOTICE)).toEqual([
      { id: "ms1", text: "Set the FEATURE_X env var in production", postMerge: false },
      { id: "ms2", text: "Run the data backfill once the PR is live", postMerge: true },
    ]);
  });
});

describe("parseManualStepChecklist — keeps checkbox state (#3103)", () => {
  test("[x] / [X] → done, [ ] and trailers → not done; parseManualSteps keeps only the open ones", () => {
    const body =
      block("- [x] ticked\n- [ ] open\n- [X] POST-MERGE: upper ticked") +
      "\nManual-Step: trailer\n";
    expect(parseManualStepChecklist(body)).toEqual([
      { id: "ms1", text: "ticked", postMerge: false, done: true },
      { id: "ms2", text: "open", postMerge: false, done: false },
      { id: "ms3", text: "upper ticked", postMerge: true, done: true },
      { id: "ms4", text: "trailer", postMerge: false, done: false },
    ]);
    expect(parseManualSteps(body)).toEqual([
      { id: "ms1", text: "open", postMerge: false },
      { id: "ms2", text: "trailer", postMerge: false },
    ]);
  });

  test("a duplicate ticked anywhere marks the deduped step done", () => {
    const body =
      block("- [ ] same step") + "\nManual-Step: Same  Step\n" + block("- [x] same step");
    expect(parseManualStepChecklist(body)).toEqual([
      { id: "ms1", text: "same step", postMerge: false, done: true },
    ]);
  });
});

test("addsBlockingStep: only a new non-POST-MERGE step counts", () => {
  const step = (text: string, postMerge = false) => ({ id: "x", text, postMerge });
  expect(addsBlockingStep([step("a")], [step(" A ")])).toBe(false);
  expect(addsBlockingStep([step("a"), step("b")], [step("b")])).toBe(false);
  expect(addsBlockingStep([step("a")], [step("a"), step("later", true)])).toBe(false);
  expect(addsBlockingStep([step("a")], [step("a"), step("b")])).toBe(true);
  // a step that moved from after to before the merge was never acknowledged as blocking
  expect(addsBlockingStep([step("a", true)], [step("a")])).toBe(true);
});

describe("tickStepsInBody", () => {
  const body = [
    "Intro",
    "- [ ] Set FLAG",
    "```shepherd:manual-steps",
    "- [ ] Set FLAG",
    "* [ ] POST-MERGE: Run [x] the backfill",
    "```",
    "Manual-Step: Rotate key",
    "",
  ].join("\n");

  test("ticks only the fenced checkbox, and un-ticking restores the body", () => {
    const ticked = tickStepsInBody(body, new Map([["set flag", true]]))!;
    expect(ticked).toBe(body.replace("steps\n- [ ] Set", "steps\n- [x] Set"));
    expect(tickStepsInBody(ticked, new Map([["set flag", false]]))).toBe(body);
  });

  test("matches a POST-MERGE step and leaves brackets in its text alone", () => {
    const ticked = tickStepsInBody(body, new Map([["run [x] the backfill", true]]));
    expect(ticked).toBe(body.replace("* [ ]", "* [x]"));
  });

  test("keeps CRLF line endings", () => {
    const crlf = body.replaceAll("\n", "\r\n");
    expect(tickStepsInBody(crlf, new Map([["set flag", true]]))).toBe(
      crlf.replace("steps\r\n- [ ] Set", "steps\r\n- [x] Set"),
    );
  });

  test("sets every duplicate, so un-ticking really reopens the step", () => {
    const dup = block("- [x] same") + "\n" + block("- [x] Same");
    const out = tickStepsInBody(dup, new Map([["same", false]]))!;
    expect(parseManualSteps(out).map((s) => s.text)).toEqual(["same"]);
  });

  test("null when nothing changes: trailer step, unknown step, already in that state", () => {
    expect(tickStepsInBody(body, new Map([["rotate key", true]]))).toBeNull();
    expect(tickStepsInBody(body, new Map([["nope", true]]))).toBeNull();
    expect(tickStepsInBody(body, new Map([["set flag", false]]))).toBeNull();
  });
});
