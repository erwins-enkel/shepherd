#!/usr/bin/env node
// Shepherd's stop gate (issue #4583): the `Stop` command hook of an unattended Claude session.
//
// Before the agent may end its turn, ask Shepherd whether to run the repo's check (`begin`): only
// for a session on autopilot at this moment, with a check source, whose worktree changed since the
// last run. Shepherd answers with the command; run it here — inside the membrane, as the agent —
// through the host-wide heavy-check slot (scripts/heavy-slot.mjs, waiting for its turn), and hand
// the result back (`report`). A failure Shepherd says to block on exits 2 with the capped output
// tail on stderr, which Claude Code feeds back to the agent and keeps it working.
//
// Plain `.mjs` for the same reason as the tool guard: it runs under the node binary the membrane
// already binds. It reaches Shepherd over the agent ingress with the session's key header file.
//
// Every failure FAILS OPEN (exit 0): no ingress coordinates, Shepherd unreachable, an answer it
// does not know. A broken gate must never wedge a session. One deadline bounds the whole hook —
// begin, slot wait and run — below the hook's own timeout; a run past it is killed (process group)
// and counts as a failed try.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXIT_QUEUED, ingressConfig } from "./heavy-slot.mjs";

/** Whole-hook budget; the overlay's hook timeout (570 s) sits above it plus the report. */
export const DEADLINE_MS = 540_000;
/** Longest the heavy-check slot may keep the run queued. */
const SLOT_WAIT_MS = 240_000;
/** Time left for the check itself is never cut below this by the slot wait. */
const RUN_RESERVE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 5_000;
export const TAIL_MAX_CHARS = 4_000;
export const TAIL_MAX_LINES = 60;
/** Raw output kept while the check runs (the tail is cut from it). */
const BUFFER_MAX = 64 * 1024;

const here = dirname(fileURLToPath(import.meta.url));

/** Last ≤ 60 lines / ≤ 4000 chars of the output. */
export function tailOf(text) {
  const lines = text.replace(/\s+$/, "").split("\n").slice(-TAIL_MAX_LINES).join("\n");
  return lines.length > TAIL_MAX_CHARS ? lines.slice(-TAIL_MAX_CHARS) : lines;
}

/** `--deadline-ms <n>` and `--runner <path>`: test seams only; the overlay passes neither. */
export function optionsFrom(argv) {
  const opts = { deadlineMs: DEADLINE_MS, runner: join(here, "heavy-slot.mjs") };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--deadline-ms" && Number.isInteger(Number(value)) && Number(value) > 0)
      opts.deadlineMs = Number(value);
    else if (flag === "--runner" && value) opts.runner = value;
  }
  return opts;
}

async function post(cfg, body) {
  const res = await fetch(cfg.endpoint, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", [cfg.header[0]]: cfg.header[1] },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** The hook body Claude Code sends on stdin (we only want its `cwd`). */
async function readHookInput(stdin) {
  if (!stdin || stdin.isTTY) return {};
  let raw = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    raw += chunk;
    if (raw.length > 1_000_000) break;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Run the check through the heavy-check runner in its own process group, keeping the output tail.
 * Resolves `{ code, timedOut, output }`; past `deadline` the group is terminated, then killed.
 */
function runCheck(opts, command, cwd, env, deadline) {
  const waitMs = Math.max(0, Math.min(SLOT_WAIT_MS, deadline - Date.now() - RUN_RESERVE_MS));
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    const keep = (chunk) => {
      output = (output + chunk).slice(-BUFFER_MAX);
    };
    let child;
    try {
      child = spawn(process.execPath, [opts.runner, "--wait-ms", String(waitMs), "--", command], {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ code: 127, timedOut: false, output: String(err?.message ?? err) });
      return;
    }
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    let hardKill;
    const timer = setTimeout(
      () => {
        timedOut = true;
        killGroup("SIGTERM");
        hardKill = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      },
      Math.max(0, deadline - Date.now()),
    );
    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      resolve({ code: 127, timedOut, output: String(err?.message ?? err) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(hardKill);
      killGroup("SIGKILL"); // nothing of the check may outlive the hook
      resolve({ code: code ?? (signal ? 128 : 1), timedOut, output });
    });
  });
}

function outcomeOf(result, deadlineMs) {
  if (result.timedOut) return `timed out after ${Math.round(deadlineMs / 1000)} s`;
  if (result.code === EXIT_QUEUED) return "slot busy, the check did not run";
  return `exit ${result.code}`;
}

/** The whole hook; returns the exit code (0 allow, 2 block). */
export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stderr = process.stderr,
) {
  const opts = optionsFrom(argv);
  const deadline = Date.now() + opts.deadlineMs;
  const input = await readHookInput(stdin);
  const cfg = ingressConfig(env, undefined, "stop-gate");
  if (!cfg) return 0;
  const note = (msg) => stderr.write(`Shepherd stop gate: ${msg}; Stop allowed.\n`);

  let begin;
  try {
    begin = await post(cfg, { op: "begin" });
  } catch (err) {
    note(`unavailable (${err?.message ?? err})`);
    return 0;
  }
  if (begin?.run !== true || typeof begin.command !== "string") {
    if (begin?.block === true && typeof begin.message === "string") {
      stderr.write(`${begin.message}\n`);
      return 2;
    }
    return 0;
  }

  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const result = await runCheck(opts, begin.command, cwd, env, deadline);
  let answer;
  try {
    answer = await post(cfg, {
      op: "report",
      passed: result.code === 0 && !result.timedOut,
      outcome: outcomeOf(result, opts.deadlineMs),
      tail: tailOf(result.output),
    });
  } catch (err) {
    note(`could not report (${err?.message ?? err})`);
    return 0;
  }
  if (answer?.block === true && typeof answer.message === "string") {
    stderr.write(`${answer.message}\n`);
    return 2;
  }
  return 0;
}

/** Same entry-point test as scripts/tool-guard.mjs (realpath both sides; see its comment). */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let code = 0;
  try {
    code = await main();
  } catch (err) {
    process.stderr.write(`Shepherd stop gate: ${err?.message ?? err}; Stop allowed.\n`);
  }
  process.exit(code);
}
