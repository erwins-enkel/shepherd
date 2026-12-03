import { execFileSync } from "./instrument";

export type CodexSpeed = "codex" | "standard" | "fast";
export type CodexSpeedReason = "version" | "login" | "disabled" | "model" | "sandboxed" | "unknown";
export type CodexFastAvailability = { tier: string } | { reason: CodexSpeedReason };

export interface CodexSpeedTarget {
  cwd: string;
  model?: string | null;
  provider?: string;
}

export interface CodexSpeedLaunch {
  applied: CodexSpeed;
  reason: CodexSpeedReason | null;
  startedAt: number;
}

export interface CodexSpeedObservation {
  tier: string | null;
  at: number;
}

export function isCodexSpeed(value: unknown): value is CodexSpeed {
  return value === "codex" || value === "standard" || value === "fast";
}

/** The tagged 0.172 CLI explicitly applies the Standard sentinel on start and resume. */
export function codexStandardSupported(binary: string, cwd: string): boolean {
  try {
    const version = execFileSync(binary, ["--version"], {
      cwd,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const minor = /^codex-cli 0\.(\d+)\.\d+\s*$/.exec(version)?.[1];
    return minor !== undefined && Number(minor) >= 172;
  } catch {
    return false;
  }
}

/**
 * Pins a Codex launch to Standard (#4245): with both speed features off, Codex drops a persisted
 * `service_tier` (`/fast`, `/ultrafast`) and its managed Fast default alike — the TUI and core both
 * filter the effective tier through these gates. Fast-off alone leaves a persisted Ultrafast running.
 * A non-strict Codex ignores an unknown key, so this works on every version; `--strict-config`
 * launches use {@link codexStrictStandardPin}. Reused by the task-session Standard slice.
 */
export const CODEX_STANDARD_PIN: readonly string[] = [
  "-c",
  "features.fast_mode=false",
  "-c",
  "features.ultrafast_mode=false",
];

/**
 * The Standard pin for a `--strict-config` launch, chosen from `codex --version` output.
 * `--strict-config` rejects an unknown `-c` key, and Codex 0.1.x–0.161.x has no `ultrafast_mode`
 * (and so no Ultrafast to pin off): those get the Fast pair only. Every other release — including
 * `0.0.x` source builds — gets the full pin. Throws on unrecognized output so the caller fails closed
 * instead of launching with a pin its CLI may reject or that misses Ultrafast.
 */
export function codexStrictStandardPin(version: string): string[] {
  const match = /^codex-cli (\d+)\.(\d+)\.\d+/.exec(version.trim());
  if (!match) throw new Error("unrecognized Codex version");
  const [major, minor] = [Number(match[1]), Number(match[2])];
  const noUltrafast = major === 0 && minor >= 1 && minor < 162;
  return CODEX_STANDARD_PIN.slice(0, noUltrafast ? 2 : 4);
}

export const CODEX_STANDARD_UNAVAILABLE = "codex-standard-unavailable";
export const CODEX_STANDARD_SANDBOXED = "codex-standard-sandboxed";
