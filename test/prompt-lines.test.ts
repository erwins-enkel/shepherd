import { expect, test } from "bun:test";
import { renderPromptLines, verbatim } from "../src/prompt-lines";

test("renderPromptLines joins builder and verbatim lines with newlines, unchanged", () => {
  const lines = ["You must read this.", verbatim("Operator says: DO NOT TOUCH X"), "", "Then act."];
  expect(renderPromptLines(lines)).toBe(
    "You must read this.\nOperator says: DO NOT TOUCH X\n\nThen act.",
  );
});
