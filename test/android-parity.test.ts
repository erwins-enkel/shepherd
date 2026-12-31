import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Area,
  iosSwiftFiles,
  loadAreas,
  parityGaps,
  renderTable,
} from "../scripts/android-parity";

const ROOT = join(import.meta.dir, "..");
const area = (...features: object[]): Area => ({ file: "a.json", area: "A", features });
const chat = { id: "chat", feature: "Chat", ios: ["Chat.swift"], status: "missing" };

test("a recorded missing feature is no gap", () => {
  expect(parityGaps([area(chat)], ["Chat.swift"])).toEqual([]);
});

test("an iPhone file no feature names is a gap", () => {
  expect(parityGaps([area(chat)], ["Chat.swift", "New.swift"])).toEqual([
    "New.swift belongs to no feature: add it to android/parity",
  ]);
});

test.each([
  [{ ...chat, status: "later" }, 'has the unknown status "later"'],
  [{ ...chat, status: "partial" }, "is partial without a reason"],
  [{ ...chat, status: "omitted", reason: " " }, "is omitted without a reason"],
  [{ ...chat, ios: ["Chat.swift", "Gone.swift"] }, "names Gone.swift"],
  [{ ...chat, feature: "" }, "has no feature text"],
])("a broken entry is a gap: %o", (entry, message) => {
  const gaps = parityGaps([area(entry)], ["Chat.swift"]);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]).toContain(message);
});

test("duplicate ids, empty areas and an empty iPhone app are gaps", () => {
  expect(parityGaps([area(chat, chat)], ["Chat.swift"])).toEqual(["a.json: chat is listed twice"]);
  expect(parityGaps([area()], ["Chat.swift"])).toContain("a.json: lists no features");
  expect(parityGaps([], [])).not.toEqual([]);
});

test("the table counts what it lists", () => {
  const table = renderTable([area(chat, { ...chat, id: "b", status: "done" })]);
  expect(table).toContain("| A | Chat | missing |  |");
  expect(table).toEndWith("2 features: 1 done, 0 partial, 1 missing, 0 omitted");
});

test("this repository has no gaps, and removing an entry makes one", () => {
  const areas = loadAreas(ROOT);
  const files = iosSwiftFiles(ROOT);
  expect(parityGaps(areas, files)).toEqual([]);
  const [first, ...rest] = areas;
  const fewer = { ...first!, features: (first!.features as object[]).slice(1) };
  expect(parityGaps([fewer, ...rest], files)).not.toEqual([]);
});
