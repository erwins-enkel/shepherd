// Repo-defined agent config (#4596): what a repo itself configures for the agents Shepherd runs in
// it — hooks, `permissions.allow`, `sandbox` overrides and MCP servers. Task agents load the repo's
// own `.claude/settings.json`, so a cloned repo's hooks run inside the agent (on the host, on the
// trusted tier). Shown when a repo is added and in Readiness.
//
// Read-only and bounded: files are size-capped, never followed through a symlink, parsed as JSON
// and never executed. A file that can't be read or parsed is reported as unparseable, not hidden.
// All I/O is `node:fs/promises` (the server runs on one loop).

import { constants, lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

const AGENT_CONFIG_FILES = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".mcp.json",
] as const;
export type AgentConfigPath = (typeof AGENT_CONFIG_FILES)[number];

/** Files larger than this are reported as `too_large` without being read. */
export const MAX_CONFIG_BYTES = 256 * 1024;
/** Per-list item cap and per-string length cap; `truncated` says either cut something. */
export const MAX_ITEMS = 100;
export const MAX_STRING = 500;

export type UnparseableReason =
  "too_large" | "invalid_json" | "not_object" | "not_regular" | "unreadable";

export interface AgentHook {
  event: string;
  matcher: string | null;
  /** The handler type (`command`, `http`, `mcp_tool`, `prompt`, `agent`, or an unknown one). */
  type: string;
  /** What runs: the command line, URL, `server/tool` or prompt. An unknown type shows its
   *  `command` when it has a string one, else `""`. */
  detail: string;
}

export interface AgentMcpServer {
  name: string;
  /** `stdio`, `http`, `sse`, `ws`, … — or `unknown` when the entry names neither. */
  transport: string;
  /** Command line (stdio) or URL. Never `env` or `headers`, which may hold secrets. */
  detail: string;
}

export interface AgentMcpSettings {
  enableAll: boolean | null;
  enabled: string[];
  disabled: string[];
}

export interface AgentConfigParsed {
  path: AgentConfigPath;
  status: "ok";
  hooks: AgentHook[];
  allow: string[];
  /** Flattened `sandbox` overrides, `key.path: <JSON value>`. */
  sandbox: string[];
  mcpServers: AgentMcpServer[];
  mcpSettings: AgentMcpSettings | null;
  /** Top-level keys present with an unexpected shape (shown, never silently dropped). */
  malformed: string[];
  truncated: boolean;
}

export interface AgentConfigUnparseable {
  path: AgentConfigPath;
  status: "unparseable";
  reason: UnparseableReason;
}

export type AgentConfigFile = AgentConfigParsed | AgentConfigUnparseable;

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Collects findings for one file under the item/length caps. */
class Bounded {
  truncated = false;
  readonly malformed: string[] = [];

  str(s: string): string {
    if (s.length <= MAX_STRING) return s;
    this.truncated = true;
    return `${s.slice(0, MAX_STRING)}…`;
  }

  push<T>(list: T[], item: T): void {
    if (list.length >= MAX_ITEMS) this.truncated = true;
    else list.push(item);
  }

  bad(key: string): void {
    if (!this.malformed.includes(key)) this.malformed.push(key);
  }
}

// ── reading ─────────────────────────────────────────────────────────────────

type ReadResult = { text: string } | { reason: UnparseableReason } | null;

/** True when `p` exists as anything other than a plain directory/file we may read; null = absent. */
async function lstatKind(p: string): Promise<"file" | "dir" | "other" | null> {
  try {
    const st = await lstat(p);
    if (st.isSymbolicLink()) return "other";
    if (st.isDirectory()) return "dir";
    return st.isFile() ? "file" : "other";
  } catch {
    return null;
  }
}

/** Reads `rel` under `dir`: null when absent, a reason when it can't be read safely. */
async function readConfig(dir: string, rel: AgentConfigPath): Promise<ReadResult> {
  if (rel.startsWith(".claude/")) {
    const parent = await lstatKind(join(dir, ".claude"));
    if (parent === null) return null;
    if (parent !== "dir") return { reason: "not_regular" };
  }
  const kind = await lstatKind(join(dir, rel));
  if (kind === null) return null;
  if (kind !== "file") return { reason: "not_regular" };
  return readCapped(join(dir, rel));
}

async function readCapped(file: string): Promise<ReadResult> {
  let fh: FileHandle | undefined;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) return { reason: "not_regular" };
    if (st.size > MAX_CONFIG_BYTES) return { reason: "too_large" };
    const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_CONFIG_BYTES) return { reason: "too_large" };
    return { text: buf.toString("utf8", 0, bytesRead) };
  } catch {
    return { reason: "unreadable" };
  } finally {
    // best-effort: a failed close of a read-only fd loses nothing; the result already stands.
    await fh?.close().catch(() => {});
  }
}

// ── extraction ──────────────────────────────────────────────────────────────

function commandLine(command: unknown, args: unknown): string {
  const head = typeof command === "string" ? command : "";
  const tail = Array.isArray(args) ? args.filter((a) => typeof a === "string") : [];
  return [head, ...tail].join(" ").trim();
}

function hookDetail(h: Json): string {
  switch (h.type) {
    case "command":
      return commandLine(h.command, h.args);
    case "http":
      return typeof h.url === "string" ? h.url : "";
    case "mcp_tool":
      return `${String(h.server ?? "")}/${String(h.tool ?? "")}`;
    case "prompt":
    case "agent":
      return typeof h.prompt === "string" ? h.prompt : "";
    default:
      return typeof h.command === "string" ? h.command : "";
  }
}

function collectGroup(event: string, group: unknown, out: AgentHook[], b: Bounded): void {
  if (!isObject(group) || !Array.isArray(group.hooks)) return b.bad("hooks");
  const matcher = typeof group.matcher === "string" && group.matcher !== "" ? group.matcher : null;
  for (const h of group.hooks) {
    if (!isObject(h)) {
      b.bad("hooks");
      continue;
    }
    const type = typeof h.type === "string" ? h.type : "unknown";
    b.push(out, {
      event: b.str(event),
      matcher: matcher === null ? null : b.str(matcher),
      type: b.str(type),
      detail: b.str(hookDetail(h)),
    });
  }
}

function extractHooks(v: unknown, b: Bounded): AgentHook[] {
  const out: AgentHook[] = [];
  if (v === undefined) return out;
  if (!isObject(v)) {
    b.bad("hooks");
    return out;
  }
  for (const [event, groups] of Object.entries(v)) {
    if (!Array.isArray(groups)) {
      b.bad("hooks");
      continue;
    }
    for (const g of groups) collectGroup(event, g, out, b);
  }
  return out;
}

function stringList(v: unknown, key: string, b: Bounded): string[] {
  const out: string[] = [];
  if (v === undefined) return out;
  if (!Array.isArray(v)) {
    b.bad(key);
    return out;
  }
  for (const s of v) {
    if (typeof s === "string") b.push(out, b.str(s));
    else b.bad(key);
  }
  return out;
}

function extractAllow(v: unknown, b: Bounded): string[] {
  if (v === undefined) return [];
  if (!isObject(v)) {
    b.bad("permissions");
    return [];
  }
  return stringList(v.allow, "permissions", b);
}

function flatten(prefix: string, v: unknown, out: string[], b: Bounded): void {
  if (isObject(v) && Object.keys(v).length > 0) {
    for (const [k, inner] of Object.entries(v))
      flatten(prefix ? `${prefix}.${k}` : k, inner, out, b);
    return;
  }
  b.push(out, b.str(`${prefix}: ${JSON.stringify(v)}`));
}

function extractSandbox(v: unknown, b: Bounded): string[] {
  const out: string[] = [];
  if (v === undefined) return out;
  if (!isObject(v)) {
    b.bad("sandbox");
    return out;
  }
  flatten("", v, out, b);
  return out;
}

function extractMcpSettings(s: Json, b: Bounded): AgentMcpSettings | null {
  const {
    enableAllProjectMcpServers: all,
    enabledMcpjsonServers: en,
    disabledMcpjsonServers: dis,
  } = s;
  if (all === undefined && en === undefined && dis === undefined) return null;
  if (all !== undefined && typeof all !== "boolean") b.bad("enableAllProjectMcpServers");
  return {
    enableAll: typeof all === "boolean" ? all : null,
    enabled: stringList(en, "enabledMcpjsonServers", b),
    disabled: stringList(dis, "disabledMcpjsonServers", b),
  };
}

function mcpServer(name: string, e: Json): AgentMcpServer {
  const type = typeof e.type === "string" ? e.type : null;
  if (type === null && typeof e.command === "string") {
    return { name, transport: "stdio", detail: commandLine(e.command, e.args) };
  }
  const detail = typeof e.url === "string" ? e.url : commandLine(e.command, e.args);
  return { name, transport: type ?? "unknown", detail };
}

function extractMcpServers(v: unknown, b: Bounded): AgentMcpServer[] {
  const out: AgentMcpServer[] = [];
  if (v === undefined) return out;
  if (!isObject(v)) {
    b.bad("mcpServers");
    return out;
  }
  for (const [name, entry] of Object.entries(v)) {
    if (!isObject(entry)) {
      b.bad("mcpServers");
      continue;
    }
    const s = mcpServer(name, entry);
    b.push(out, { name: b.str(s.name), transport: b.str(s.transport), detail: b.str(s.detail) });
  }
  return out;
}

/** Extracts the agent-relevant findings from one parsed file (pure). */
function extractAgentConfig(path: AgentConfigPath, root: Json): AgentConfigParsed {
  const b = new Bounded();
  const isMcpFile = path === ".mcp.json";
  // Property order matters: `malformed`/`truncated` are read after every extractor ran.
  return {
    path,
    status: "ok",
    hooks: isMcpFile ? [] : extractHooks(root.hooks, b),
    allow: isMcpFile ? [] : extractAllow(root.permissions, b),
    sandbox: isMcpFile ? [] : extractSandbox(root.sandbox, b),
    mcpServers: isMcpFile ? extractMcpServers(root.mcpServers, b) : [],
    mcpSettings: isMcpFile ? null : extractMcpSettings(root, b),
    malformed: b.malformed,
    truncated: b.truncated,
  };
}

function hasFindings(f: AgentConfigParsed): boolean {
  return (
    f.hooks.length > 0 ||
    f.allow.length > 0 ||
    f.sandbox.length > 0 ||
    f.mcpServers.length > 0 ||
    f.mcpSettings !== null ||
    f.malformed.length > 0
  );
}

async function scanFile(dir: string, path: AgentConfigPath): Promise<AgentConfigFile | null> {
  const read = await readConfig(dir, path);
  if (read === null) return null;
  if ("reason" in read) return { path, status: "unparseable", reason: read.reason };
  let root: unknown;
  try {
    root = JSON.parse(read.text);
  } catch {
    return { path, status: "unparseable", reason: "invalid_json" };
  }
  if (!isObject(root)) return { path, status: "unparseable", reason: "not_object" };
  const parsed = extractAgentConfig(path, root);
  return hasFindings(parsed) ? parsed : null;
}

/**
 * The repo's agent-config findings: one entry per file that defines something relevant or can't
 * be parsed; absent and irrelevant files are omitted. Never throws.
 */
export async function scanRepoAgentConfig(dir: string): Promise<AgentConfigFile[]> {
  const files = await Promise.all(
    AGENT_CONFIG_FILES.map((p) =>
      scanFile(dir, p).catch((): AgentConfigFile => ({
        path: p,
        status: "unparseable",
        reason: "unreadable",
      })),
    ),
  );
  return files.filter((f): f is AgentConfigFile => f !== null);
}
