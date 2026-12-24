/**
 * "Harden for unattended" (#4597) — I/O side. Gathers the facts from the Readiness detectors and
 * composes the directive (`harden-core.ts`). Async only (no sync fs on the server loop).
 */
import { basename } from "node:path";
import type { GitForge } from "./forge/types";
import { hardenDirective, hardenRows, type HardenFacts } from "./harden-core";
import { harnessChecks } from "./readiness";
import { diskFiles, type RepoFiles } from "./repo-files";
import { forgeReadiness } from "./readiness-forge";
import { resolveProfile, type SandboxProfile } from "./sandbox";
import { resolveCheckCommand } from "./stop-gate";
import type { RepoConfig } from "./store";

export type HardenRepoConfig = Pick<
  RepoConfig,
  | "checkCommand"
  | "protectedPathsEnabled"
  | "protectedPaths"
  | "sandboxProfile"
  | "egressExtraHosts"
  | "egressIncludeStandard"
  | "autoLabel"
>;

/** The hardening directive for `dir`, judged by `files` (default: its checkout). A failed
 *  forge read marks that row unreadable, never throws. */
export async function hardenPrompt(
  dir: string,
  cfg: HardenRepoConfig,
  forge: GitForge | null,
  defaultTier: () => SandboxProfile,
  files: RepoFiles = diskFiles(dir),
): Promise<string> {
  const [harness, checkCommand, forgeResult] = await Promise.all([
    harnessChecks(dir, cfg, files),
    resolveCheckCommand(cfg.checkCommand, "", async (rel) => (await files.kind(rel)) !== null),
    forgeReadiness(dir, forge, cfg.autoLabel).catch((e: unknown): "error" => {
      console.warn("[harden] forge read failed:", e);
      return "error";
    }),
  ]);
  const facts: HardenFacts = {
    harness,
    tier: resolveProfile(undefined, cfg.sandboxProfile, defaultTier),
    egress: {
      extraHosts: cfg.egressExtraHosts?.length ?? 0,
      includeStandard: cfg.egressIncludeStandard ?? "inherit",
    },
    checkCommand,
    forge: forgeResult,
  };
  return hardenDirective({ repoName: basename(dir), checkCommand, rows: hardenRows(facts) });
}
