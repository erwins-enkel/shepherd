/**
 * The CI template a bootstrap session copies into a new project: tested files that ship in
 * `agent-skills/ci-template/`. They sit there, outside `.claude/skills/`, because every sandboxed
 * session of any provider gets `agent-skills/` bound read-only (`agentSkillsMembranePaths`), while a
 * skill would cost prompt space in every session.
 */
import { join } from "node:path";
import { AGENT_SKILLS_DIR } from "./agent-skills";

export const CI_TEMPLATE_DIR = join(AGENT_SKILLS_DIR, "ci-template");

/** A string as one single-quoted shell word. */
function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * The shell commands that put the template into the project at the current directory. The directive
 * prints them and `test/ci-template.test.ts` runs them. No `sed -i`: GNU and BSD sed disagree on it.
 */
export function ciTemplateCommands(opts: { db: boolean; branch?: string }): string[] {
  const sed = [opts.db ? "-e 's/^\\( *\\)#db# /\\1/'" : "-e '/^ *#db#/d'"];
  if (opts.branch && opts.branch !== "main")
    sed.push(`-e ${shellQuote(`s|branches: \\[main\\]|branches: ["${opts.branch}"]|`)}`);
  return [
    `T=${shellQuote(CI_TEMPLATE_DIR)}`,
    "mkdir -p .github/workflows scripts",
    'cp "$T/ci-plan.sh" scripts/ci-plan.sh',
    'cp "$T/vuln-scan.yml" .github/workflows/vuln-scan.yml',
    `sed ${sed.join(" ")} "$T/ci.yml" > .github/workflows/ci.yml`,
    'cat "$T/claude-md.md" >> CLAUDE.md',
  ];
}

/** A rendered `ci.yml` with its commented suite + gate block switched on, as an agent does later. */
export function withSuite(ci: string): string {
  return ci.replace(/^( *)#suite#(?: |$)/gm, "$1");
}
