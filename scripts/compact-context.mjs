#!/usr/bin/env node
// Shepherd's compact-context hook (issue #4590): the `SessionStart` command hook (matcher
// `compact`) of a Claude task session. A compaction summarizes the operator's pasted steers away;
// this hands the ones the operator marked lasting back to Claude as `additionalContext`.
//
// Claude Code's `SessionStart` takes only `command` (and `mcp_tool`) hooks, so an http hook can't
// do this. Plain `.mjs` for the same reason as the tool guard: it runs under the node binary the
// membrane already binds. It reaches Shepherd over the agent ingress with the session's key header
// file (`ingressConfig`, shared with the heavy-check runner and the stop gate).
//
// Every failure FAILS OPEN: exit 0, nothing on stdout — the session just goes on without the block.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ingressConfig } from "./heavy-slot.mjs";

const REQUEST_TIMEOUT_MS = 5_000;

/** The hook body Claude Code sends on stdin (we only want its `source`). */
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

/** The hook's stdout for a context string, or "" when there is nothing to add. */
export function hookOutput(additionalContext) {
  if (typeof additionalContext !== "string" || !additionalContext) return "";
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
  });
}

/** The whole hook; returns what to print (possibly ""). Never throws. */
export async function main(env = process.env, stdin = process.stdin) {
  try {
    const input = await readHookInput(stdin);
    // Belt and braces with the `compact` matcher: startup/resume/clear stay untouched.
    if (input.source !== "compact") return "";
    const cfg = ingressConfig(env, undefined, "lasting-context");
    if (!cfg) return "";
    const res = await fetch(cfg.endpoint, {
      redirect: "error",
      headers: { [cfg.header[0]]: cfg.header[1] },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return "";
    const body = await res.json();
    return hookOutput(body?.additionalContext);
  } catch {
    return "";
  }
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
  const out = await main();
  if (out) process.stdout.write(`${out}\n`);
  process.exit(0);
}
