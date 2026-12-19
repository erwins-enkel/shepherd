import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BARE_BUN_TEST_REASON, decideBareBunTest } from "../.claude/hooks/refuse-bare-bun-test";

const root = join(import.meta.dir, "..");
const hookPath = join(root, ".claude/hooks/refuse-bare-bun-test.ts");
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

describe("refuse-bare-bun-test hook (#4579)", () => {
  it.each([
    "bun test",
    "bun test --bail",
    "bun test -t foo",
    "bun test --timeout 5000",
    "bun test --timeout=5000",
    "cd ui && bun test",
    "FOO=1 bun test",
    "bun test 2>&1 | tail -20",
    "bun test > out.txt",
    "timeout 600 bun test",
  ])("denies %p", (command) => {
    expect(decideBareBunTest(bash(command))).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: BARE_BUN_TEST_REASON,
    });
  });

  it.each([
    "bun test ./test/a.test.ts",
    "bun test test/a.test.ts --timeout 9000",
    "bun test -t foo ./test/a.test.ts",
    "bun test ./test/a.test.ts 2>&1 | tail",
    "bun run test",
    'git commit -m "bun test"',
    "echo bun test",
    "cat <<EOF\nbun test\nEOF",
  ])("allows %p", (command) => {
    expect(decideBareBunTest(bash(command))).toBeNull();
  });

  it("ignores other tools and malformed input", () => {
    expect(
      decideBareBunTest({ tool_name: "Read", tool_input: { command: "bun test" } }),
    ).toBeNull();
    expect(decideBareBunTest({ tool_name: "Bash" })).toBeNull();
    expect(decideBareBunTest(null)).toBeNull();
  });

  it("points the refusal at CLAUDE.md → Verify", () => {
    expect(BARE_BUN_TEST_REASON).toContain("CLAUDE.md → Verify");
  });

  const run = (stdin: string) => {
    const p = Bun.spawnSync(["bun", hookPath], { stdin: Buffer.from(stdin) });
    return { code: p.exitCode, out: p.stdout.toString() };
  };

  it("emits the deny envelope as a hook process", () => {
    const { code, out } = run(JSON.stringify(bash("bun test")));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: BARE_BUN_TEST_REASON,
      },
    });
  });

  it("stays silent for an allowed command and for malformed input", () => {
    expect(run(JSON.stringify(bash("bun test ./test/a.test.ts")))).toEqual({ code: 0, out: "" });
    expect(run("not json")).toEqual({ code: 0, out: "" });
  });

  it("is registered as a project PreToolUse(Bash) hook", () => {
    const settings = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    const bashHooks = settings.hooks.PreToolUse.filter(
      (h: { matcher?: string }) => h.matcher === "Bash",
    );
    const commands = bashHooks.flatMap((h: { hooks: { command: string }[] }) =>
      h.hooks.map((x) => x.command),
    );
    expect(commands).toContain('bun "$CLAUDE_PROJECT_DIR/.claude/hooks/refuse-bare-bun-test.ts"');
  });
});
