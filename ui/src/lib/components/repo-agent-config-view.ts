// View helpers for repo-defined agent config (#4596): shared by the clone/fork review step and the
// Readiness section.
import { getRepoAgentConfig } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import type {
  AgentConfigFile,
  AgentConfigUnparseableReason,
  AgentMcpSettings,
  RepoAgentConfig,
} from "#lib/types.js";

// Explicit switch (not m[`…${reason}`]) keeps the keys statically analysable.
export function unparseableText(reason: AgentConfigUnparseableReason): string {
  switch (reason) {
    case "too_large":
      return m.repoagentcfg_reason_too_large();
    case "invalid_json":
      return m.repoagentcfg_reason_invalid_json();
    case "not_object":
      return m.repoagentcfg_reason_not_object();
    case "not_regular":
      return m.repoagentcfg_reason_not_regular();
    case "unreadable":
      return m.repoagentcfg_reason_unreadable();
  }
}

/** Warn when something repo-defined would run unsandboxed. */
export function showTrustedWarning(cfg: RepoAgentConfig): boolean {
  return cfg.tier === "trusted" && cfg.files.length > 0;
}

/** What the add dialog shows after a clone/fork: the findings, a scan error, or null = nothing,
 *  continue straight on. Never rejects, so the add is never blocked. */
export type AddReview = { kind: "config"; config: RepoAgentConfig } | { kind: "error" };

export async function loadAddReview(
  repoPath: string,
  fetchConfig: (path: string) => Promise<RepoAgentConfig> = getRepoAgentConfig,
): Promise<AddReview | null> {
  try {
    const config = await fetchConfig(repoPath);
    return config.files.length > 0 ? { kind: "config", config } : null;
  } catch {
    return { kind: "error" };
  }
}

/** One row of a section: a muted mono label (`meta`), a verbatim value (`code`) and/or chrome
 *  text (`text`). */
export interface ConfigRow {
  meta?: string;
  code?: string;
  text?: string;
}
export interface ConfigSection {
  label: string;
  rows: ConfigRow[];
}

type ParsedFile = Extract<AgentConfigFile, { status: "ok" }>;

function mcpSettingRows(s: AgentMcpSettings): ConfigRow[] {
  const rows: ConfigRow[] = [];
  if (s.enableAll !== null)
    rows.push({
      text: s.enableAll ? m.repoagentcfg_mcp_enable_all() : m.repoagentcfg_mcp_enable_all_off(),
    });
  if (s.enabled.length)
    rows.push({ text: m.repoagentcfg_mcp_enabled({ names: s.enabled.join(", ") }) });
  if (s.disabled.length)
    rows.push({ text: m.repoagentcfg_mcp_disabled({ names: s.disabled.join(", ") }) });
  return rows;
}

/** The labelled, non-empty sections of a parsed file, in display order. */
export function fileSections(f: ParsedFile): ConfigSection[] {
  const sections: ConfigSection[] = [
    {
      label: m.repoagentcfg_hooks(),
      rows: f.hooks.map((h) => ({
        meta: `${h.event} · ${h.matcher ?? m.repoagentcfg_any_tool()} · ${h.type}`,
        code: h.detail || undefined,
      })),
    },
    { label: m.repoagentcfg_allow(), rows: f.allow.map((code) => ({ code })) },
    { label: m.repoagentcfg_sandbox(), rows: f.sandbox.map((code) => ({ code })) },
    {
      label: m.repoagentcfg_mcp_servers(),
      rows: f.mcpServers.map((s) => ({
        meta: `${s.name} · ${s.transport}`,
        code: s.detail || undefined,
      })),
    },
    {
      label: m.repoagentcfg_mcp_settings(),
      rows: f.mcpSettings ? mcpSettingRows(f.mcpSettings) : [],
    },
  ];
  return sections.filter((s) => s.rows.length > 0);
}

/** Muted notes under a file: the unparseable reason, or malformed keys and truncation. */
export function fileNotes(f: AgentConfigFile): string[] {
  if (f.status === "unparseable") return [unparseableText(f.reason)];
  const notes: string[] = [];
  if (f.malformed.length) notes.push(m.repoagentcfg_malformed({ keys: f.malformed.join(", ") }));
  if (f.truncated) notes.push(m.repoagentcfg_truncated());
  return notes;
}
