import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CODEX_LAST_MESSAGE_FILE, readRoleResultText } from "./codex-last-message";
import { CODEX_ROLE_OUTPUT_SCHEMAS } from "./codex-role-output-schema";
import type { MergedPr } from "./forge/types";
import type { HerdrDriver } from "./herdr";
import {
  PRS_FILE,
  TIERS_FILE,
  classifierInput,
  classifierPrompt,
  parseTiers,
  type Tier,
} from "./protected-path-proposals-core";
import { apiKeyFailClosed, apiKeyPassthroughEnv } from "./spawn-auth";
import { buildTransientAgentArgv } from "./transient-agent-argv";
import {
  cleanupHelperDir,
  makeHelperTmpDir,
  reapHelperRun,
  realSleep,
} from "./transient-helper-lifecycle";
import type { AgentProvider } from "./types";

/**
 * Sorting merged PRs into risk tiers with a transient helper (#4599) — a subscription spawn in a
 * herdr pane, never `claude -p`. The PR list (numbers, titles, paths; untrusted, fenced) is staged
 * in a fresh temp dir the helper reads with its only tools, Read and Write; no `--add-dir`, so it
 * never sees the repository. Its answer is read strictly against the PR numbers and the tier
 * vocabulary. Never throws.
 */

/** Label prefix of the helper's herdr tab (`protect-paths <hex>`). Space-prefixed so a session slug
 *  can never collide; registered with the tab reaper and boot-reaped in index.ts. */
export const PROTECT_PROPOSE_LABEL = "protect-paths ";

export type TierClassification =
  | { status: "ok"; tiers: Map<number, Tier> }
  | { status: "failed"; cause: "unavailable" | "timeout" };

export interface TierClassifierDeps {
  herdr: Pick<HerdrDriver, "start" | "stop">;
  provider?: AgentProvider;
  model?: string | null;
  effort?: string | null;
  signal?: AbortSignal;
  makeTmpDir?: () => string;
  stage?: (cwd: string, text: string) => void;
  readAnswer?: (cwd: string) => string | null;
  cleanup?: (cwd: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

const UNAVAILABLE: TierClassification = { status: "failed", cause: "unavailable" };
const TIMEOUT: TierClassification = { status: "failed", cause: "timeout" };

const defaultMakeTmpDir = (): string => makeHelperTmpDir("shepherd-protect-");
const defaultStage = (cwd: string, text: string): void =>
  writeFileSync(join(cwd, PRS_FILE), text, { mode: 0o600 });
/** The answer file first, Codex's `-o` last message when the helper answered in chat instead. */
const defaultReadAnswer = (cwd: string): string | null =>
  readRoleResultText(cwd, TIERS_FILE, CODEX_LAST_MESSAGE_FILE);

interface PollOpts {
  readAnswer: (cwd: string) => string | null;
  known: ReadonlySet<number>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  pollMs: number;
  signal?: AbortSignal;
}

/** Poll until the answer parses. An answer that never parses is malformed — no tiers, not an
 *  error; no answer at all is a timeout. */
async function pollForTiers(cwd: string, o: PollOpts): Promise<TierClassification> {
  const start = o.now();
  let last: string | null = null;
  while (o.now() - start <= o.timeoutMs && !o.signal?.aborted) {
    const text = o.readAnswer(cwd);
    if (text !== null) {
      const tiers = parseTiers(text, o.known);
      if (tiers) return { status: "ok", tiers };
      last = text; // partial write; try again next poll
    }
    await o.sleep(o.pollMs);
  }
  return last !== null ? { status: "ok", tiers: new Map() } : TIMEOUT;
}

/** Each PR's tier, read by a transient helper; `failed` when it can't start or never answers. */
export async function classifyMergedPrsViaAgent(
  prs: readonly MergedPr[],
  deps: TierClassifierDeps,
  label: string,
): Promise<TierClassification> {
  const {
    provider = "claude",
    model = "haiku",
    effort = null,
    makeTmpDir = defaultMakeTmpDir,
    stage = defaultStage,
    readAnswer = defaultReadAnswer,
    cleanup = cleanupHelperDir,
    now = Date.now,
    sleep = realSleep,
    // Up to 100 PRs of paths: well above a cold start plus one long-ish turn.
    timeoutMs = 180_000,
    pollMs = 1_000,
    signal,
  } = deps;

  // Fail closed: in api-key mode without a key, a Claude helper must not bill the subscription.
  if (apiKeyFailClosed(provider)) return UNAVAILABLE;

  let cwd: string | null = null;
  let terminalId: string | null = null;
  try {
    cwd = makeTmpDir();
    stage(cwd, classifierInput(prs));
    try {
      const { argv } = buildTransientAgentArgv("writer-ro", {
        provider,
        model,
        effort,
        prompt: classifierPrompt(),
        captureLastMessage: true,
        outputSchemaFile: CODEX_ROLE_OUTPUT_SCHEMAS.prTiers,
      });
      terminalId = (await deps.herdr.start(label, cwd, argv, apiKeyPassthroughEnv(false)))
        .terminalId;
    } catch {
      return UNAVAILABLE; // herdr or the CLI is not there
    }
    const known = new Set(prs.map((p) => p.number));
    return await pollForTiers(cwd, { readAnswer, known, now, sleep, timeoutMs, pollMs, signal });
  } catch {
    return UNAVAILABLE;
  } finally {
    await reapHelperRun(deps.herdr, terminalId, cwd, cleanup);
  }
}
