#!/usr/bin/env bun
/**
 * Android ↔ iPhone parity table. `android/parity/<area>.json` lists every iPhone feature with the
 * Swift files that build it (relative to {@link IOS_SOURCES}) and how far Android is:
 *
 *   done      works like on the iPhone
 *   partial   works in part; `reason` says what is missing
 *   missing   not built yet
 *   omitted   deliberately left out; `reason` says why
 *
 * Prints the table and fails on a gap: an iPhone source file no feature names, a named file that is
 * gone, a duplicate id, or an entry with a bad status or without its reason. A `missing` feature is
 * not a gap: it is recorded.
 *
 * Usage: bun run check:android-parity
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PARITY_DIR = "android/parity";
export const IOS_SOURCES = "native/Apps/ShepherdIOS/Sources";
const STATUSES = ["done", "partial", "missing", "omitted"] as const;
const NEEDS_REASON = new Set<unknown>(["partial", "omitted"]);

type Feature = {
  id?: unknown;
  feature?: unknown;
  ios?: unknown;
  status?: unknown;
  reason?: unknown;
};
export type Area = { file: string; area?: unknown; features?: unknown };

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const featuresOf = (area: Area) => (Array.isArray(area.features) ? area.features : []) as Feature[];
const filesOf = (f: Feature) => (Array.isArray(f.ios) ? f.ios : []) as unknown[];

function featureGaps(f: Feature, iosFiles: ReadonlySet<string>): string[] {
  const gaps: string[] = [];
  if (!isText(f.id)) gaps.push("has no id");
  if (!isText(f.feature)) gaps.push("has no feature text");
  if (!STATUSES.some((s) => s === f.status)) gaps.push(`has the unknown status "${f.status}"`);
  if (NEEDS_REASON.has(f.status) && !isText(f.reason)) gaps.push(`is ${f.status} without a reason`);
  if (!Array.isArray(f.ios)) gaps.push("has no ios file list");
  for (const file of filesOf(f))
    if (!iosFiles.has(String(file))) gaps.push(`names ${file}, which is not in ${IOS_SOURCES}`);
  return gaps;
}

/** Everything wrong with the parity files, given the iPhone app's Swift files. */
export function parityGaps(areas: Area[], iosFiles: string[]): string[] {
  const known = new Set(iosFiles);
  const covered = new Set<unknown>();
  const ids = new Set<unknown>();
  const gaps: string[] = [];
  if (iosFiles.length === 0) gaps.push(`no Swift file found in ${IOS_SOURCES}`);
  for (const area of areas) {
    if (!isText(area.area)) gaps.push(`${area.file}: has no area name`);
    if (featuresOf(area).length === 0) gaps.push(`${area.file}: lists no features`);
    for (const f of featuresOf(area)) {
      gaps.push(...featureGaps(f, known).map((g) => `${area.file}: ${f.id ?? "?"} ${g}`));
      if (ids.has(f.id)) gaps.push(`${area.file}: ${f.id} is listed twice`);
      ids.add(f.id);
      for (const file of filesOf(f)) covered.add(file);
    }
  }
  for (const file of iosFiles)
    if (!covered.has(file)) gaps.push(`${file} belongs to no feature: add it to ${PARITY_DIR}`);
  return gaps;
}

/** The table as Markdown, with totals counted from the entries. */
export function renderTable(areas: Area[]): string {
  const rows = areas.flatMap((area) =>
    featuresOf(area).map((f) => [area.area, f.feature, f.status, f.reason ?? ""]),
  );
  const totals = STATUSES.map((s) => `${rows.filter((r) => r[2] === s).length} ${s}`).join(", ");
  return [
    "| Area | Feature | Android | Note |",
    "| --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "",
    `${rows.length} features: ${totals}`,
  ].join("\n");
}

export function loadAreas(root: string): Area[] {
  const dir = join(root, PARITY_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((file) => ({ ...JSON.parse(readFileSync(join(dir, file), "utf8")), file }));
}

export function iosSwiftFiles(root: string): string[] {
  const cwd = join(root, IOS_SOURCES);
  return existsSync(cwd) ? [...new Bun.Glob("**/*.swift").scanSync({ cwd })].sort() : [];
}

if (import.meta.main) {
  const root = process.argv[2] ?? join(import.meta.dir, "..");
  const areas = loadAreas(root);
  console.log(renderTable(areas));
  const gaps = parityGaps(areas, iosSwiftFiles(root));
  if (gaps.length > 0) {
    console.error(`\n✗ android parity:\n${gaps.map((g) => `  ${g}`).join("\n")}`);
    process.exit(1);
  }
}
