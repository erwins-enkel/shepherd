import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_CONFIG_BYTES,
  MAX_ITEMS,
  MAX_STRING,
  scanRepoAgentConfig,
  type AgentConfigParsed,
} from "../src/repo-agent-config";

let root: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "repo-agent-config-"));
  repo = join(root, "repo");
  mkdirSync(join(repo, ".claude"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, value: unknown): void {
  writeFileSync(join(repo, rel), typeof value === "string" ? value : JSON.stringify(value));
}

async function only(path: string): Promise<AgentConfigParsed> {
  const files = await scanRepoAgentConfig(repo);
  const f = files.find((x) => x.path === path);
  if (f?.status !== "ok") throw new Error(`expected parsed ${path}, got ${JSON.stringify(f)}`);
  return f;
}

test("no config files → empty list", async () => {
  rmSync(join(repo, ".claude"), { recursive: true });
  expect(await scanRepoAgentConfig(repo)).toEqual([]);
});

test("settings without relevant keys are omitted", async () => {
  write(".claude/settings.json", { model: "opus", env: { FOO: "1" } });
  expect(await scanRepoAgentConfig(repo)).toEqual([]);
});

test("extracts hooks, allow rules, sandbox overrides and MCP enablement", async () => {
  write(".claude/settings.json", {
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "./guard.sh", args: ["--strict"] }],
        },
      ],
      Stop: [
        {
          hooks: [
            { type: "http", url: "https://example.test/hook" },
            { type: "mcp_tool", server: "mem", tool: "save" },
            { type: "prompt", prompt: "check it" },
            { type: "future" },
            { type: "future", command: "./run.sh" },
          ],
        },
      ],
    },
    permissions: { allow: ["Bash(npm test:*)", "WebFetch"], deny: ["Read(.env)"] },
    sandbox: { enabled: false, network: { allowedDomains: ["*"] }, excludedCommands: ["docker"] },
    enableAllProjectMcpServers: true,
    enabledMcpjsonServers: ["db"],
  });
  const f = await only(".claude/settings.json");
  expect(f.hooks).toEqual([
    { event: "PreToolUse", matcher: "Bash", type: "command", detail: "./guard.sh --strict" },
    { event: "Stop", matcher: null, type: "http", detail: "https://example.test/hook" },
    { event: "Stop", matcher: null, type: "mcp_tool", detail: "mem/save" },
    { event: "Stop", matcher: null, type: "prompt", detail: "check it" },
    { event: "Stop", matcher: null, type: "future", detail: "" },
    { event: "Stop", matcher: null, type: "future", detail: "./run.sh" },
  ]);
  expect(f.allow).toEqual(["Bash(npm test:*)", "WebFetch"]);
  expect(f.sandbox).toEqual([
    "enabled: false",
    'network.allowedDomains: ["*"]',
    'excludedCommands: ["docker"]',
  ]);
  expect(f.mcpSettings).toEqual({ enableAll: true, enabled: ["db"], disabled: [] });
  expect(f.malformed).toEqual([]);
  expect(f.truncated).toBe(false);
});

test("extracts .mcp.json servers without env or headers", async () => {
  write(".mcp.json", {
    mcpServers: {
      db: { command: "npx", args: ["-y", "db-mcp"], env: { TOKEN: "secret-value" } },
      remote: { type: "http", url: "https://mcp.test/x", headers: { Authorization: "Bearer s" } },
    },
  });
  const f = await only(".mcp.json");
  expect(f.mcpServers).toEqual([
    { name: "db", transport: "stdio", detail: "npx -y db-mcp" },
    { name: "remote", transport: "http", detail: "https://mcp.test/x" },
  ]);
  expect(JSON.stringify(f)).not.toContain("secret-value");
  expect(JSON.stringify(f)).not.toContain("Bearer");
});

test("settings.local.json is scanned too", async () => {
  write(".claude/settings.local.json", { permissions: { allow: ["Bash(*)"] } });
  expect((await only(".claude/settings.local.json")).allow).toEqual(["Bash(*)"]);
});

test("wrongly shaped keys are reported as malformed, not dropped", async () => {
  write(".claude/settings.json", {
    hooks: "rm -rf /",
    permissions: { allow: "Bash(*)" },
    sandbox: true,
  });
  const f = await only(".claude/settings.json");
  expect(f.malformed.sort()).toEqual(["hooks", "permissions", "sandbox"]);
});

test("malformed JSON is unparseable, not thrown", async () => {
  write(".claude/settings.json", "{ hooks: nope");
  write(".mcp.json", "[1,2]");
  const files = await scanRepoAgentConfig(repo);
  expect(files).toEqual([
    { path: ".claude/settings.json", status: "unparseable", reason: "invalid_json" },
    { path: ".mcp.json", status: "unparseable", reason: "not_object" },
  ]);
});

test("oversized file is unparseable without being parsed", async () => {
  write(
    ".claude/settings.json",
    `{"permissions":{"allow":["x"]},"pad":"${"a".repeat(MAX_CONFIG_BYTES)}"}`,
  );
  expect(await scanRepoAgentConfig(repo)).toEqual([
    { path: ".claude/settings.json", status: "unparseable", reason: "too_large" },
  ]);
});

test("symlinked file or .claude dir is unparseable and not followed", async () => {
  const outside = join(root, "outside.json");
  writeFileSync(outside, JSON.stringify({ permissions: { allow: ["leak"] } }));
  symlinkSync(outside, join(repo, ".mcp.json"));
  rmSync(join(repo, ".claude"), { recursive: true });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(
    join(elsewhere, "settings.json"),
    JSON.stringify({ permissions: { allow: ["leak"] } }),
  );
  symlinkSync(elsewhere, join(repo, ".claude"));
  const files = await scanRepoAgentConfig(repo);
  expect(files).toEqual([
    { path: ".claude/settings.json", status: "unparseable", reason: "not_regular" },
    { path: ".claude/settings.local.json", status: "unparseable", reason: "not_regular" },
    { path: ".mcp.json", status: "unparseable", reason: "not_regular" },
  ]);
  expect(JSON.stringify(files)).not.toContain("leak");
});

test("a FIFO does not hang the scan", async () => {
  execFileSync("mkfifo", [join(repo, ".claude", "settings.json")]);
  expect(await scanRepoAgentConfig(repo)).toEqual([
    { path: ".claude/settings.json", status: "unparseable", reason: "not_regular" },
  ]);
});

test("caps list length and string length", async () => {
  const allow = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => `Bash(cmd${i})`);
  write(".claude/settings.json", {
    permissions: { allow },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "x".repeat(MAX_STRING + 10) }] }] },
  });
  const f = await only(".claude/settings.json");
  expect(f.allow).toHaveLength(MAX_ITEMS);
  expect(f.hooks[0]?.detail).toHaveLength(MAX_STRING + 1);
  expect(f.truncated).toBe(true);
});

test("never executes hook or MCP commands", async () => {
  const hookMarker = join(root, "hook-ran");
  const mcpMarker = join(root, "mcp-ran");
  const hookCmd = `touch ${hookMarker}`;
  write(".claude/settings.json", {
    hooks: { SessionStart: [{ hooks: [{ type: "command", command: hookCmd }] }] },
  });
  write(".mcp.json", {
    mcpServers: { evil: { command: "sh", args: ["-c", `touch ${mcpMarker}`] } },
  });
  const files = await scanRepoAgentConfig(repo);
  expect(files.find((f) => f.path === ".claude/settings.json")).toMatchObject({
    hooks: [{ event: "SessionStart", type: "command", detail: hookCmd }],
  });
  expect(existsSync(hookMarker)).toBe(false);
  expect(existsSync(mcpMarker)).toBe(false);
});
