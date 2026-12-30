import { expect, test } from "bun:test";
import {
  buildOperatorAssistantArgv,
  isOperatorAssistant,
  operatorAssistantBrief,
  operatorAssistantPermissions,
  type OperatorAssistantArgvOpts,
} from "../src/operator-assistant-core";
import { operatorLanguageBlock } from "../src/operator-language";
import { credentialMirrorRoot } from "../src/credential-mirror-path";
import { ASSISTANT_ACTION_GROUPS } from "../src/operator-assistant-permissions";

const BASE: OperatorAssistantArgvOpts = {
  installRoot: "/opt/shepherd",
  resume: false,
  claudeSessionId: "11111111-2222-3333-4444-555555555555",
  settings: '{"s":1}',
  mcpConfig: '{"m":1}',
  brief: "BRIEF",
  model: null,
  effort: null,
};

test("isOperatorAssistant is true only for a flagged row and is null-safe", () => {
  expect(isOperatorAssistant({ operatorAssistant: true })).toBe(true);
  expect(isOperatorAssistant({ operatorAssistant: false })).toBe(false);
  expect(isOperatorAssistant({})).toBe(false);
  expect(isOperatorAssistant(null)).toBe(false);
  expect(isOperatorAssistant(undefined)).toBe(false);
});

test("argv: exact flag order for a fresh conversation, no model/effort flags when unset", () => {
  expect(buildOperatorAssistantArgv(BASE)).toEqual([
    "claude",
    "--add-dir",
    "/opt/shepherd",
    "--session-id",
    BASE.claudeSessionId,
    "--setting-sources",
    "project,local",
    "--settings",
    '{"s":1}',
    "--strict-mcp-config",
    "--mcp-config",
    '{"m":1}',
    "--permission-mode",
    "default",
    "--append-system-prompt",
    "BRIEF",
  ]);
});

test("argv: --add-dir is variadic, so the token after its value is always a flag", () => {
  for (const resume of [false, true]) {
    const argv = buildOperatorAssistantArgv({ ...BASE, resume });
    const i = argv.indexOf("--add-dir");
    expect(i).toBe(1);
    expect(argv[i + 2]!.startsWith("--")).toBe(true);
  }
});

test("argv: resume swaps --session-id for --resume <claudeSessionId> in the same slot", () => {
  const argv = buildOperatorAssistantArgv({ ...BASE, resume: true, claudeSessionId: "abc" });
  expect(argv.slice(3, 5)).toEqual(["--resume", "abc"]);
  expect(argv).not.toContain("--session-id");
});

test("argv: model and effort ride last, only when set; an unknown effort emits nothing", () => {
  expect(buildOperatorAssistantArgv({ ...BASE, model: "opus", effort: "high" }).slice(-4)).toEqual([
    "--model",
    "opus",
    "--effort",
    "high",
  ]);
  expect(buildOperatorAssistantArgv({ ...BASE, effort: "bogus" })).not.toContain("--effort");
});

test("argv: no skip-permissions, no agent skills, no prompt positional", () => {
  const argv = buildOperatorAssistantArgv({ ...BASE, model: "opus", effort: "high" });
  expect(argv).not.toContain("--dangerously-skip-permissions");
  expect(argv).not.toContain("--plugin-dir");
  // Every value follows a flag: the argv is flag/value pairs plus the lone --strict-mcp-config.
  const positional = argv.filter(
    (tok, i) => i > 0 && !tok.startsWith("--") && !argv[i - 1]!.startsWith("--"),
  );
  expect(positional).toEqual([]);
});

test("permissions: exact shape — the read tools by name the only allow, edits and credentials denied", () => {
  expect(operatorAssistantPermissions()).toEqual({
    defaultMode: "default",
    // By name, never the `mcp__shepherd` prefix: that would also allow every action tool. The shell
    // and the action groups live in the dynamic settings.local.json (assistantPermissionRules).
    allow: [
      "mcp__shepherd__herd_status",
      "mcp__shepherd__repo_automation",
      "mcp__shepherd__system_health",
      "mcp__shepherd__logs_tail",
    ],
    ask: [],
    deny: [
      "Edit",
      "Write",
      "NotebookEdit",
      "Read(~/.shepherd/env)",
      "Read(~/.shepherd/*.key)",
      "Read(~/.shepherd/*.db*)",
      "Read(~/.shepherd/forges.json)",
      "Read(~/.shepherd/entire-git/**)",
      "Read(~/.shepherd/backups/**)",
      "Read(~/.shepherd/plugins/**)",
      "Read(~/.shepherd/assistant-spawn/**)",
      "Read(~/.shepherd/assistant/.codex-runtime/**)",
      "Read(~/.config/shepherd/config.toml)",
      "Read(~/.claude.json)",
      "Read(~/.claude/.credentials.json)",
      "Read(~/.codex/auth.json)",
      "Read(~/.config/gh/hosts.yml)",
      "Read(~/.ssh/**)",
      "Read(~/.aws/**)",
      "Read(~/.config/gcloud/**)",
      "Read(~/.azure/**)",
      "Read(~/.netrc)",
      "Read(~/.git-credentials)",
      "Read(~/.docker/config.json)",
      "Read(~/.kube/config)",
      "Read(//proc/**/environ)",
      `Read(/${credentialMirrorRoot()}/**)`,
    ],
  });
});

test("permissions: the state-dir rules follow Shepherd's real state dir, never the whole dir", () => {
  const home = "/home/op";
  const inHome = operatorAssistantPermissions("/home/op/.shepherd-dev/", home).deny;
  expect(inHome).toContain("Read(~/.shepherd-dev/env)");
  expect(inHome).toContain("Read(~/.shepherd-dev/*.db*)");
  const elsewhere = operatorAssistantPermissions("/srv/shepherd", home).deny;
  expect(elsewhere).toContain("Read(//srv/shepherd/env)");
  expect(elsewhere).toContain("Read(//srv/shepherd/backups/**)");
  // Every assistant's ingress key (audit F08) follows its spawn dir, wherever that lives.
  expect(inHome).toContain("Read(~/.shepherd-dev/assistant-spawn/**)");
  expect(
    operatorAssistantPermissions("/srv/shepherd", home, "/opt/sa/assistant-spawn").deny,
  ).toContain("Read(//opt/sa/assistant-spawn/**)");
  // The membrane's OAuth credential mirrors (#4260), wherever the runtime dir is.
  expect(
    operatorAssistantPermissions(
      "/srv/shepherd",
      home,
      undefined,
      undefined,
      "/run/user/9/shepherd/membrane-creds",
    ).deny,
  ).toContain("Read(//run/user/9/shepherd/membrane-creds/**)");
  // The env file stays at ~/.shepherd/env when SHEPHERD_DB moves the db: denied either way.
  expect(inHome).toContain("Read(~/.shepherd/env)");
  expect(elsewhere).toContain("Read(~/.shepherd/env)");
  for (const deny of [inHome, elsewhere, operatorAssistantPermissions().deny]) {
    expect(new Set(deny).size).toBe(deny.length);
  }
  // The install (~/.shepherd/app) is the assistant's grounding: no rule may cover the whole dir.
  for (const rule of operatorAssistantPermissions().deny) {
    expect(rule).not.toMatch(/^Read\(~\/\.shepherd\/\*\*\)$/);
    expect(rule).not.toContain("app");
  }
});

const brief = (language: "en" | "de" = "en") =>
  operatorAssistantBrief({
    installRoot: "/opt/shepherd",
    assistantDir: "/home/op/.shepherd/assistant",
    language,
  });

test("brief names every diagnostic tool", () => {
  for (const tool of ["herd_status", "repo_automation", "system_health", "logs_tail"])
    expect(brief()).toContain(tool);
});

test("brief points at the install root and the docs/source to read there", () => {
  const b = brief();
  expect(b).toContain("/opt/shepherd");
  expect(b).toContain("/home/op/.shepherd/assistant");
  for (const path of ["README.md", "PRD.md", "docs/", "docs-site/src/content/docs/", "src/"])
    expect(b).toContain(path);
});

test("brief covers the five #1446 symptoms", () => {
  const b = brief();
  expect(b).toContain('planPhase "planning"'); // herds stop at the plan gate
  expect(b).toContain("autoDrainEnabled off"); // epic label-drain paused
  expect(b).toContain("code: 127"); // agent died: PATH gap
  expect(b).toContain("ENOENT"); // herdr server not running
  expect(b).toContain("PSI"); // host saturation
  expect(b).toContain("Repo automation settings → Auto-Drain"); // the real UI path
});

test("brief names every action tool and the setting that governs it", () => {
  const b = brief();
  for (const tool of Object.values(ASSISTANT_ACTION_GROUPS).flat()) expect(b).toContain(tool);
  expect(b).toContain("Settings → Assistant");
  expect(b).toContain("issue_create({repo, title, body})");
  expect(b).toContain("shepherd_issue_create({title, body})");
  expect(b).toContain("Do not blindly retry failed or uncertain writes");
});

test("brief lets the assistant manage schedules, but not loosen their sandbox", () => {
  const b = brief();
  expect(b).toContain("schedule_update({scheduleId, …only what changes})");
  expect(b).toContain("schedule_delete({scheduleId})");
  expect(b).toContain("schedule_run({scheduleId})");
  expect(b).toContain("sandbox_override_not_allowed");
  expect(b).not.toContain("Editing, deleting or running a schedule now is the operator's");
});

test("brief carries the guardrails", () => {
  const b = brief();
  expect(b).toContain("File edits are denied");
  expect(b).toContain("Act only when the operator asks");
  expect(b).toContain("Never work around it");
  expect(b).toContain("merge_confirm_required");
  expect(b).toContain("⟦UNTRUSTED:");
  expect(b).toContain("designation");
});

test("brief explains the ⟦VIEW⟧ block and to ask rather than guess (#3161)", () => {
  const b = brief();
  expect(b).toContain("## The operator's view");
  expect(b).toContain("⟦VIEW⟧");
  expect(b).toContain("the current repo is the repo filter when it names one repo");
  expect(b).toContain("never infer from your cwd");
  expect(b).toContain("never carry an older block forward");
});

test("brief contains no environment values", () => {
  const prev = process.env.SHEPHERD_PASSWORD;
  process.env.SHEPHERD_PASSWORD = "planted-secret-7f3a";
  try {
    const b = brief();
    expect(b).not.toContain("planted-secret-7f3a");
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith("SHEPHERD_") && value && value.length >= 8) expect(b).not.toContain(value);
    }
  } finally {
    if (prev === undefined) delete process.env.SHEPHERD_PASSWORD;
    else process.env.SHEPHERD_PASSWORD = prev;
  }
});

test("brief appends the operator-language block only for a non-English operator", () => {
  expect(brief("en")).not.toContain("<operator-language>");
  expect(brief("de").endsWith(operatorLanguageBlock("de")!)).toBe(true);
});

test("brief: the global assistant carries no repo-scope block", () => {
  expect(brief()).not.toContain("<assistant-scope>");
  expect(
    operatorAssistantBrief({
      installRoot: "/opt/shepherd",
      assistantDir: "/home/op/.shepherd/assistant",
      language: "en",
      repo: null,
    }),
  ).toBe(brief());
});

test("brief: a repo-scoped assistant names its repo, the scoped tools and the global fallback", () => {
  const b = operatorAssistantBrief({
    installRoot: "/opt/shepherd",
    assistantDir: "/home/op/.shepherd/assistant",
    language: "de",
    repo: "/home/op/projects/alpha",
  });
  expect(b).toContain("<assistant-scope>");
  expect(b).toContain("alpha (/home/op/projects/alpha)");
  for (const s of ["herd_status", "repo_automation", "global Operator Assistant", "⟦VIEW⟧"])
    expect(b).toContain(s);
  // The scope block rides inside the brief, before the operator-language block.
  expect(b.indexOf("<assistant-scope>")).toBeLessThan(b.indexOf("<operator-language>"));
  expect(b.endsWith(operatorLanguageBlock("de")!)).toBe(true);
});

test("brief requires structured decision questions in both languages (#3179)", () => {
  for (const language of ["en", "de"] as const) {
    const text = brief(language);
    expect(text).toContain("AskUserQuestion");
    expect(text).toContain("multiSelect: false");
    expect(text).toContain("not as a prose-only question");
    expect(text).toContain("Ja/Nein");
  }
});

test("Codex assistant uses the sequential question tool for confirmations", () => {
  const text = operatorAssistantBrief({
    installRoot: "/install",
    assistantDir: "/assistant",
    language: "de",
    agentProvider: "codex",
  });
  expect(text).toContain("request_user_input_async");
  expect(text).toContain("exactly one question");
  expect(text).not.toContain("AskUserQuestion");
});

test("brief teaches a session's CLI and model: precedence, the Codex recipe, no live switch (#3442)", () => {
  const b = brief();
  expect(b).toContain("## A session's CLI and model");
  expect(b).toContain(
    "a running or paused epic's own CLI (for its children), the repo's agentProvider, the global default",
  );
  expect(b).toContain("Running sessions never switch CLI");
  expect(b).toContain('repo_automation_set({repo, agentProvider:"codex", autoDrainEnabled:true})');
  expect(b).toContain("nextDrainStart");
});

test("brief teaches drain issue actions and verification without a shell bypass", () => {
  expect(brief()).toContain("drain_enqueue");
  expect(brief()).toContain("repo_automation({repo, issueNumber})");
  expect(brief()).toContain("Never use Bash or gh to bypass");
});

test("Claude assistants cannot read the private Codex runtime homes", () => {
  expect(
    operatorAssistantPermissions("/state", "/home/test", "/state/spawn", "/custom/assistant").deny,
  ).toContain("Read(//custom/assistant/.codex-runtime/**)");
});
