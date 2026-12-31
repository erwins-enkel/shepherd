// #4782: what an open menu or (y/n) prompt asks, and whether it can be answered through the API.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyBlocked,
  promptAnswerable,
  promptFingerprint,
  promptText,
  type UnidentifiedBlock,
} from "../src/blocked";

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures/fullscreen", name), "utf8");

function read(pane: string): UnidentifiedBlock {
  const reason = classifyBlocked(pane);
  return { ...reason, prompt: promptText(pane, reason) ?? undefined };
}

const RULE = "─".repeat(54);
const permission = (command: string[]) =>
  [
    "● Bash(deploy)",
    "  ⎿  Running… (4s)",
    RULE,
    " Bash command",
    ...command.map((l) => `   ${l}`),
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    " Esc to cancel · Tab to amend",
  ].join("\n");

test("a captured menu asks what stands between its own rule and option 1", () => {
  const block = read(fixture("fullscreen-menu.txt"));
  expect(block.prompt?.partial).toBe(false);
  expect(block.prompt?.text[0]).toBe(" Create file");
  expect(block.prompt?.text.at(-1)).toBe(" Do you want to create notes.txt?");
  expect(promptAnswerable(block)).toBe(true);
  expect(read(fixture("classic-menu.txt")).prompt?.text[0]).toBe(" Create file");
});

test("a rule inside the command stays part of the prompt", () => {
  const block = read(permission(["rm -rf /srv", RULE, "echo done"]));
  expect(block.prompt).toEqual({
    text: [
      " Bash command",
      "   rm -rf /srv",
      `   ${RULE}`,
      "   echo done",
      " Do you want to proceed?",
    ],
    partial: false,
  });
  const other = read(permission(["ls /srv", RULE, "echo done"]));
  expect(promptFingerprint(other)).not.toBe(promptFingerprint(block));
});

test("a command longer than the tail is kept whole", () => {
  const command = Array.from({ length: 30 }, (_, i) => `step ${i}`);
  expect(read(permission(command)).prompt?.text).toHaveLength(command.length + 2);
});

test("the caret and what runs above the dialog don't make another prompt; options do", () => {
  const pane = permission(["ls"]);
  const same = promptFingerprint(read(pane));
  const moved = pane.replace("❯ 1. Yes", "  1. Yes").replace("  2. No", "❯ 2. No");
  expect(promptFingerprint(read(moved))).toBe(same);
  expect(promptFingerprint(read(pane.replace("(4s)", "(9s)")))).toBe(same);
  expect(promptFingerprint(read(pane.replace("2. No", "2. Never")))).not.toBe(same);
});

test("without its rule in view a prompt is partial and shows everything above option 1", () => {
  const pane = fixture("tall-ask-dialog.txt");
  const { prompt } = read(pane);
  const above = pane.slice(0, pane.indexOf("❯ 1.")).split("\n");
  expect(prompt?.partial).toBe(true);
  expect(prompt?.text).toEqual(above.map((l) => l.trimEnd()).filter(Boolean));
});

test("a menu without options shows its text and can't be answered", () => {
  const block = read("Pick a file\n  a.txt\n  b.txt\nEnter to select · ↑/↓ to navigate");
  expect(block.shape).toBe("menu");
  expect(block.prompt).toEqual({ text: ["Pick a file", "  a.txt", "  b.txt"], partial: true });
  expect(promptAnswerable(block)).toBe(false);
});

test("a tenth option makes a menu unanswerable: its first digit would answer", () => {
  const menu = (n: number) =>
    ["Pick", ...Array.from({ length: n }, (_, i) => `❯ ${i + 1}. Option ${i + 1}`)].join("\n");
  expect(promptAnswerable(read(menu(9)))).toBe(true);
  expect(promptAnswerable(read(menu(10)))).toBe(false);
});

test.each(["Proceed? (y/n)", "Proceed? [y/N]:", "Proceed? (y/n) [default: n] ", "Go on [Y/n]?"])(
  "%p waits for its answer",
  (line) => {
    const block = read(`building\n${line}`);
    expect(block.prompt).toEqual({ text: ["building", line.trimEnd()], partial: false });
    expect(promptAnswerable(block)).toBe(true);
  },
);

test.each([
  "Proceed? (y/n) y",
  "Proceed? (y/n) y\ninstalling…",
  "Proceed? (y/n)\ninstalling…",
  "Continue? (y/n) › yes",
])("%p can't be answered", (pane) => {
  const block = read(pane);
  expect(block.shape).toBe("yes-no");
  expect(promptAnswerable(block)).toBe(false);
});

test("an open question has its own route", () => {
  const block = read(permission(["ls"]));
  const ask = { toolUseId: "t", questions: [] };
  expect(promptAnswerable({ ...block, ask })).toBe(false);
  expect(promptAnswerable({ ...block, asks: [ask] })).toBe(false);
  expect(promptAnswerable({ ...block, recheckAsks: [ask] })).toBe(false);
});

test("other blocks ask nothing", () => {
  expect(promptText("hello", classifyBlocked("hello"))).toBeNull();
});
