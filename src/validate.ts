import { MAX_SHARED_REPOS, normalizeSharedRepo, sameRepo } from "./shared-repos";
import { statSync, realpathSync } from "node:fs";
import { resolve, sep, join } from "node:path";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { timingSafeEqual, randomUUID } from "node:crypto";
import {
  AGENT_PROVIDERS,
  CODEX_MODELS,
  codexModelFamily,
  MODELS,
  EFFORTS,
  type AgentProvider,
  type CreateSessionInput,
  type IssueRef,
  type LaunchUiState,
  type RelaunchOverrides,
  type Steer,
  type BuildStepInput,
  type BuildStepStatus,
  type EpicDraftContent,
  type EpicDraftChild,
  type SessionContinuation,
} from "./types";
import { modelCompatibleWithProvider } from "./default-model";
import { stagingDir } from "./uploads";
import { parseRemote } from "./forge/remote";
import {
  isRepoSandboxSetting,
  isSandboxProfile,
  SANDBOX_PROFILES,
  type SandboxProfile,
} from "./sandbox";
import {
  AUTO_FIX_CAUSE_CODES,
  AUTO_FIX_OPTION_IDS,
  type AutoFixCauseCode,
  type AutoFixOptionId,
  type EpicAutoFixState,
} from "./auto-blockers";
import { type Capability, parseRequirements } from "./remote-instances/capabilities";
import { type Placement, parsePlacementRecord } from "./remote-instances/placement";
import type { TaskText } from "./requirements-classify-core";
import type { EpicLanding } from "./epic-core";
import { normalizeEgressEntry, normalizeHost } from "./egress";
import { normalizeMutedEntry } from "./egress-settings";

/** Expand a leading `~` / `~/` to the user's home dir (the UI suggests `~/<repo>/…`). */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

type Ok = { ok: true; value: CreateSessionInput };
type Err = { ok: false; error: string };
type Result = Ok | Err;
export type HandoffMode = "resume" | "summarize";

const err = (error: string): Err => ({ ok: false, error });

const BRANCH_RE = /^(?!-)[A-Za-z0-9._/-]{1,200}$/;
const ALLOWED_KEYS = new Set([
  "repoPath",
  "baseBranch",
  "prompt",
  "agentProvider",
  "model",
  "effort",
  "executionEffort",
  "images",
  "attachmentNames",
  "issueRef",
  "launchUiState",
  "planGateEnabled",
  "autopilotEnabled",
  "sandboxProfile",
  "research",
  "epicAuthoring",
  "plain",
  "bootstrap",
  "mergeTrainPrs",
  "baseCommit",
  "afterSession",
  "queue",
  "requirements",
  "placement",
  "continuation",
  "force", // transport-only: bypass hold gate; not forwarded to CreateSessionInput
]);

/** Max staged attachments per spawn. Bounds the attach list (and the relaunch merge of
 *  carried-over originals + supplied overrides) so a spawn's prompt stays sane. */
export const MAX_IMAGES = 10;

// The issue body rides separately into the agent prompt, with its own generous cap.
// Title/URL bounded to sane sizes.
const ISSUE_TITLE_MAX = 500;
const ISSUE_URL_MAX = 2048;
const ISSUE_BODY_MAX = 100_000;

/** A field-validation helper either fails with an error or yields a parsed value. */
type FieldErr = { ok: false; error: string };
type FieldOk<T> = { ok: true; value: T };
type Field<T> = FieldOk<T> | FieldErr;

const field = <T>(value: T): FieldOk<T> => ({ ok: true, value });

/** prompt — required non-empty string, trimmed. Long tasks use file delivery. */
function validatePrompt(value: unknown): Field<string> {
  if (typeof value !== "string") return err("prompt must be a string");
  const prompt = value.trim();
  if (prompt.length === 0) return err("prompt must not be empty");
  return field(prompt);
}

/** baseBranch — required string matching the safe branch pattern. */
function validateBaseBranch(value: unknown): Field<string> {
  if (typeof value !== "string") return err("baseBranch must be a string");
  if (!BRANCH_RE.test(value)) return err("baseBranch contains invalid characters");
  return field(value);
}

function validateAgentProvider(value: unknown): Field<AgentProvider | undefined> {
  if (value == null) return field(undefined);
  if (!(AGENT_PROVIDERS as readonly unknown[]).includes(value)) {
    return err("agentProvider must be one of: claude, codex");
  }
  return field(value as AgentProvider);
}

/** model — optional; absent/null/"default" → null (provider default, no --model flag). */
function validateModel(value: unknown, agentProvider?: AgentProvider): Field<string | null> {
  if (value == null || value === "default") return field(null);
  if (typeof value !== "string") return err("model must be a string");
  if (agentProvider) {
    if (modelCompatibleWithProvider(value, agentProvider)) return field(value);
    return agentProvider === "codex" ? err("invalid codex model") : err("unknown model");
  }
  if (
    (MODELS as readonly string[]).includes(value) ||
    (CODEX_MODELS as readonly string[]).includes(value) ||
    codexModelFamily(value)
  ) {
    return field(value);
  }
  return err("unknown model");
}

/** effort — optional; absent/null/"default" → null (provider default, no effort flag). A present
 *  value must be an EFFORTS tier and passes through unchanged; model support is decided by the CLI. */
function validateEffort(value: unknown): Field<string | null> {
  if (value == null || value === "default") return field(null);
  if (typeof value !== "string") return err("effort must be a string");
  if ((EFFORTS as readonly string[]).includes(value)) return field(value);
  return err(`effort must be one of: ${EFFORTS.join(", ")}`);
}

function validateHandoffMode(value: unknown): Field<HandoffMode> {
  if (value == null) return field("resume");
  if (value === "resume" || value === "summarize") return field(value);
  return err("handoffMode must be one of: resume, summarize");
}

/**
 * Validate a `{ agentProvider?, model? }` body for the variant / comparison spawn endpoints.
 * `agentProvider` is optional (absent → caller falls back to the original's / config default);
 * `model` is validated against the supplied provider (absent/null/"default" → provider default).
 * Mirrors validateCreate's `{ ok, error }` contract so routes return the same 400 shape.
 */
export function validateModelChoice(body: unknown):
  | {
      ok: true;
      value: { agentProvider?: AgentProvider; model: string | null; effort: string | null };
    }
  | { ok: false; error: string } {
  const obj = body == null ? {} : (body as Record<string, unknown>);
  if (typeof obj !== "object" || Array.isArray(obj)) return err("body must be a non-null object");
  const provider = validateAgentProvider(obj.agentProvider);
  if (!provider.ok) return provider;
  const model = validateModel(obj.model, provider.value);
  if (!model.ok) return model;
  const effort = validateEffort(obj.effort);
  if (!effort.ok) return effort;
  return {
    ok: true,
    value: { agentProvider: provider.value, model: model.value, effort: effort.value },
  };
}

/** Validate the in-place continuation payload for `/api/sessions/:id/replace`. */
export function validateReplaceAgentChoice(body: unknown):
  | {
      ok: true;
      value: {
        requestId?: string;
        agentProvider?: AgentProvider;
        model: string | null;
        handoffMode: HandoffMode;
        effort: string | null;
      };
    }
  | { ok: false; error: string } {
  const base = validateModelChoice(body);
  if (!base.ok) return base;
  const obj = body == null ? {} : (body as Record<string, unknown>);
  if (
    obj.requestId !== undefined &&
    (typeof obj.requestId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(obj.requestId))
  )
    return err("invalid requestId");
  const handoffMode = validateHandoffMode(obj.handoffMode);
  if (!handoffMode.ok) return handoffMode;
  return {
    ok: true,
    value: {
      ...base.value,
      handoffMode: handoffMode.value,
      ...(obj.requestId !== undefined ? { requestId: obj.requestId as string } : {}),
    },
  };
}

const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Validate a `POST /api/sessions/:id/move` body: the replace choice plus the machine to move to. */
export function validateSessionMove(body: unknown):
  | {
      ok: true;
      value: {
        target: { instanceId: string };
        agentProvider?: AgentProvider;
        model: string | null;
        handoffMode: HandoffMode;
        effort: string | null;
      };
    }
  | { ok: false; error: string } {
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return err("body must be a non-null object");
  const { target, ...rest } = body as Record<string, unknown>;
  if (target === null || typeof target !== "object" || Array.isArray(target))
    return err("target must be an object");
  const instanceId = (target as Record<string, unknown>).instanceId;
  if (typeof instanceId !== "string" || !INSTANCE_ID_RE.test(instanceId))
    return err("target.instanceId must be an instance ID");
  const choice = validateReplaceAgentChoice(rest);
  if (!choice.ok) return choice;
  return { ok: true, value: { target: { instanceId }, ...choice.value } };
}

/** repoPath resolved and confined to the repoRoot — without touching the filesystem. */
function confineRepoPath(value: unknown, root: string): Field<string> {
  if (typeof value !== "string" || value.length === 0) {
    return err("repoPath must be a non-empty string");
  }
  const resolved = resolve(expandHome(value));
  const inside = resolved === root || resolved.startsWith(root + sep);
  if (!inside) return err("repoPath must be inside the configured repoRoot");
  return field(resolved);
}

/** repoPath — required non-empty string, confined to repoRoot, existing directory. */
function validateRepoPath(value: unknown, root: string): Field<string> {
  const confined = confineRepoPath(value, root);
  if (!confined.ok) return confined;
  const resolved = confined.value;
  try {
    if (!statSync(resolved).isDirectory()) return err("repoPath must be a directory");
  } catch {
    return err("repoPath does not exist");
  }
  return field(resolved);
}

/** A single attachment entry — must resolve inside the staging dir and be a file. */
function validateImageEntry(it: unknown, stagingReal: string): Field<string> {
  if (typeof it !== "string") return err("each attachment must be a string path");
  let real: string;
  try {
    real = realpathSync(resolve(it));
  } catch {
    return err("attachment does not exist");
  }
  const inside = real === stagingReal || real.startsWith(stagingReal + sep);
  if (!inside) return err("attachment must be inside the staging dir");
  try {
    if (!statSync(real).isFile()) return err("attachment must be a file");
  } catch {
    return err("attachment does not exist");
  }
  return field(real);
}

/** issueRef — optional attached issue; absent → undefined. */
function validateIssueRef(value: unknown): Field<IssueRef | undefined> {
  if (value == null) return field(undefined);
  if (typeof value !== "object" || Array.isArray(value)) return err("issueRef must be an object");
  const o = value as Record<string, unknown>;
  if (typeof o.number !== "number" || !Number.isInteger(o.number) || o.number <= 0) {
    return err("issueRef.number must be a positive integer");
  }
  if (typeof o.title !== "string" || o.title.length > ISSUE_TITLE_MAX) {
    return err("issueRef.title must be a string ≤ 500 chars");
  }
  if (typeof o.url !== "string" || o.url.length > ISSUE_URL_MAX || !/^https?:\/\//.test(o.url)) {
    return err("issueRef.url must be an http(s) URL");
  }
  if (typeof o.body !== "string" || o.body.length > ISSUE_BODY_MAX) {
    return err("issueRef.body must be a string ≤ 100000 chars");
  }
  return field({ number: o.number, title: o.title, url: o.url, body: o.body });
}

/** images — optional array of staged attachment paths, confined to the staging dir. */
function validateImages(value: unknown, root: string): Field<string[]> {
  const images: string[] = [];
  if (value == null) return field(images);
  if (!Array.isArray(value)) return err("attachments must be an array");
  if (value.length > MAX_IMAGES) return err(`attachments must be ≤ ${MAX_IMAGES} entries`);
  // an empty list needs no confinement — don't require a staging dir to exist
  // (the staging dir is created lazily on first upload; a fresh repoRoot has none)
  if (value.length === 0) return field(images);

  let stagingReal: string;
  try {
    stagingReal = realpathSync(stagingDir(root));
  } catch {
    return err("no staged uploads exist");
  }
  for (const it of value) {
    const entry = validateImageEntry(it, stagingReal);
    if (!entry.ok) return entry;
    images.push(entry.value);
  }
  if (new Set(images).size !== images.length) return err("duplicate attachment paths");
  return field(images);
}

function sanitizeAttachmentName(value: string, fallback: string): string {
  const clean = value
    .replace(/[/\\]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/^\.+/, "")
    .trim();
  return clean.slice(0, 160) || fallback;
}

function validateAttachmentNames(value: unknown, imageCount: number): Field<string[] | undefined> {
  if (value === undefined) return field(undefined);
  if (!Array.isArray(value)) return err("attachmentNames must be an array");
  if (value.length !== imageCount) return err("attachmentNames length must match images");
  const names: string[] = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") return err(`attachmentNames[${i}] must be a string`);
    names.push(sanitizeAttachmentName(value[i], `Attachment ${i + 1}`));
  }
  return field(names);
}

// ── validateNewProject ────────────────────────────────────────────────────────

/**
 * Slug regex for new project names, and the idea cap (trimmed length).
 * Mirror pair: ui/src/lib/components/new-project/project-rules.ts — locked by test/validate.test.ts.
 */
export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;
export const PROJECT_IDEA_MAX = 8000;

export type NewProjectInput = {
  name: string;
  idea: string;
  createRemote: boolean;
  visibility: "private" | "public";
  owner: string;
};

const NEW_PROJECT_ALLOWED_KEYS = new Set(["name", "idea", "createRemote", "visibility", "owner"]);

/**
 * GitHub login/org slug: 1–39 chars, alphanumeric with single internal hyphens,
 * no leading/trailing hyphen. Empty is allowed and means "personal account".
 */
const GH_OWNER_RE = /^[a-zA-Z0-9](?:-?[a-zA-Z0-9])*$/;

/**
 * Validate and normalize a project name against slug rules.
 * Returns the trimmed name on success or an error code on failure.
 * Defense-in-depth: the regex already blocks most unsafe chars, but extra
 * checks guard against traversal and git-reserved names.
 */
function validateProjectSlug(
  value: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof value !== "string") return err("newproject_failed_slug");
  const name = value.trim();
  if (!PROJECT_SLUG_RE.test(name)) return err("newproject_failed_slug");
  if (name.includes("..")) return err("newproject_failed_slug");
  if (name === "." || name === "..") return err("newproject_failed_slug");
  if (name.endsWith(".git")) return err("newproject_failed_slug");
  if (name.includes("/") || name.includes("\\")) return err("newproject_failed_slug");
  return { ok: true, name };
}

/** idea — optional string ≤ PROJECT_IDEA_MAX chars, trimmed, default "". */
function parseIdeaField(value: unknown): Field<string> {
  if (value === undefined) return field("");
  if (typeof value !== "string") return err("newproject_failed_generic");
  const idea = value.trim();
  if (idea.length > PROJECT_IDEA_MAX) return err("newproject_failed_idea_too_long");
  return field(idea);
}

/** createRemote — optional boolean, default false. */
function parseCreateRemoteField(value: unknown): Field<boolean> {
  if (value === undefined) return field(false);
  if (typeof value !== "boolean") return err("newproject_failed_generic");
  return field(value);
}

/** visibility — optional "private" | "public", default "private". */
function parseVisibilityField(value: unknown): Field<"private" | "public"> {
  if (value === undefined) return field("private");
  if (value !== "private" && value !== "public") return err("newproject_failed_generic");
  return field(value);
}

/** owner — optional GitHub login/org slug, default "" (personal account). */
function parseOwnerField(value: unknown): Field<string> {
  if (value === undefined || value === "") return field("");
  if (typeof value !== "string") return err("newproject_failed_generic");
  const owner = value.trim();
  if (owner === "") return field("");
  if (owner.length > 39 || !GH_OWNER_RE.test(owner)) return err("newproject_failed_generic");
  return field(owner);
}

/**
 * Validate a POST /api/projects request body.
 * Returns `{ ok: true; value: NewProjectInput }` on success or `{ ok: false; error: string }`
 * with a stable `newproject_failed_*` code. Never throws.
 * Does NOT check whether the target directory exists — that is done in createProject.
 */
export function validateNewProject(
  body: unknown,
  repoRoot: string,
): { ok: true; value: NewProjectInput } | { ok: false; error: string } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return err("newproject_failed_generic");
  }

  const obj = body as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!NEW_PROJECT_ALLOWED_KEYS.has(key)) return err("newproject_failed_generic");
  }

  const slugResult = validateProjectSlug(obj.name);
  if (!slugResult.ok) return slugResult;
  const name = slugResult.name;

  const ideaResult = parseIdeaField(obj.idea);
  if (!ideaResult.ok) return ideaResult;

  const createRemoteResult = parseCreateRemoteField(obj.createRemote);
  if (!createRemoteResult.ok) return createRemoteResult;

  const visibilityResult = parseVisibilityField(obj.visibility);
  if (!visibilityResult.ok) return visibilityResult;

  const ownerResult = parseOwnerField(obj.owner);
  if (!ownerResult.ok) return ownerResult;

  // Containment guard: target must resolve inside repoRoot.
  // The slug regex already blocks separators, but this is defense-in-depth (mirrors cloneRepo).
  const root = resolve(expandHome(repoRoot));
  const target = join(root, name);
  if (!(target === root || target.startsWith(root + sep))) return err("newproject_failed_outside");

  return {
    ok: true,
    value: {
      name,
      idea: ideaResult.value,
      createRemote: createRemoteResult.value,
      visibility: visibilityResult.value,
      owner: ownerResult.value,
    },
  };
}

const CLONE_URL_MAX = 2048;

/**
 * Validate a clone URL submitted by the user.
 * Accepts https://, http://, and scp-style git@ URLs that parseRemote can parse.
 * Derives the target folder name from the last path segment of the slug.
 * Returns `{ url: trimmedUrl, name }` on success.
 */
export function validateCloneUrl(value: unknown): Field<{ url: string; name: string }> {
  if (typeof value !== "string") return err("clonerepo_failed_url");
  const url = value.trim();
  if (url.length === 0 || url.length > CLONE_URL_MAX) return err("clonerepo_failed_url");

  // Only permit http(s):// and scp-style git@ forms; reject ftp://, file://, etc.
  const isHttps = /^https?:\/\//i.test(url);
  const isScp = /^[^@]+@[^:/]+:/.test(url) && !url.includes("://");
  if (!isHttps && !isScp) return err("clonerepo_failed_url");

  const parsed = parseRemote(url);
  if (parsed === null) return err("clonerepo_failed_url");

  // Reject slugs containing any traversal segment
  if (parsed.slug.split("/").some((s) => s === "..")) {
    return err("clonerepo_failed_outside");
  }

  // Derive folder name from the last segment of the slug (e.g. "owner/repo" → "repo")
  const segments = parsed.slug.split("/");
  const last = segments[segments.length - 1] ?? "";
  // Strip a trailing .git suffix
  const name = last.replace(/\.git$/i, "").trim();

  if (name.length === 0) return err("clonerepo_failed_url");

  // Reject name-level traversal or separator characters
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    return err("clonerepo_failed_outside");
  }

  // Reject names that would become a git flag
  if (name.startsWith("-")) return err("clonerepo_failed_url");

  return field({ url, name });
}

// Bare `owner/repo` shorthand for `gh repo fork` (exactly two safe segments).
const OWNER_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Resolve a fork input into the gh `repo` argument and its `owner/repo` slug, or
 * null if the form is unrecognized. Accepts the same URL forms as
 * {@link validateCloneUrl} (https://, http://, scp-style git@) plus the bare
 * `owner/repo` shorthand that `gh repo fork` understands.
 */
function parseForkInput(input: string): { repo: string; slug: string } | null {
  const isHttps = /^https?:\/\//i.test(input);
  const isScp = /^[^@]+@[^:/]+:/.test(input) && !input.includes("://");
  if (isHttps || isScp) {
    const parsed = parseRemote(input);
    return parsed ? { repo: input, slug: parsed.slug } : null; // full URL → gh
  }
  if (OWNER_REPO_RE.test(input)) {
    const slug = input.replace(/\.git$/i, "");
    return { repo: slug, slug }; // normalized owner/repo → gh
  }
  return null;
}

/**
 * Validate a fork target submitted by the user. Derives the target folder name
 * from the last slug segment. Returns `{ repo, name }` where `repo` is the
 * argument passed to `gh repo fork` and `name` is the destination folder.
 */
export function validateForkTarget(value: unknown): Field<{ repo: string; name: string }> {
  if (typeof value !== "string") return err("forkrepo_failed_url");
  const input = value.trim();
  if (input.length === 0 || input.length > CLONE_URL_MAX) return err("forkrepo_failed_url");

  const parsed = parseForkInput(input);
  if (!parsed) return err("forkrepo_failed_url");
  const { repo, slug } = parsed;

  // Reject slugs containing any traversal segment
  if (slug.split("/").some((s) => s === "..")) return err("forkrepo_failed_outside");

  // Derive folder name from the last slug segment (e.g. "owner/repo" → "repo")
  const name = (slug.split("/").at(-1) ?? "").replace(/\.git$/i, "").trim();
  if (name.length === 0) return err("forkrepo_failed_url");
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    return err("forkrepo_failed_outside");
  }
  // Reject values that would be interpreted as a git/gh flag
  if (name.startsWith("-") || repo.startsWith("-")) return err("forkrepo_failed_url");

  return field({ repo, name });
}

/** Pure validator — no side-effects beyond fs.statSync for the repoPath check. */
export function validateCreate(
  body: unknown,
  repoRoot: string,
  opts: { remote?: boolean } = {},
): Result {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return err("body must be a non-null object");
  }

  const obj = body as Record<string, unknown>;
  // Clean-terminal union arm (TerminalCreateInput): branch BEFORE the standard allowlist —
  // the terminal payload has its own, stricter key set, and the standard arm keeps its
  // required prompt/baseBranch untouched (no weakening of ordinary creates).
  if (obj.terminal !== undefined) return validateTerminalCreate(obj, repoRoot, opts.remote);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) return err(`unknown key: ${key}`);
  }

  const prompt = validatePrompt(obj.prompt);
  if (!prompt.ok) return prompt;

  const baseBranch = validateBaseBranch(obj.baseBranch);
  if (!baseBranch.ok) return baseBranch;

  const agentProvider = validateAgentProvider(obj.agentProvider);
  if (!agentProvider.ok) return agentProvider;

  const model = validateModel(obj.model, agentProvider.value);
  if (!model.ok) return model;

  const effort = validateEffort(obj.effort);
  if (!effort.ok) return effort;

  // #3434: same tier space as effort; null = inherit (no mid-session switch at Go).
  const executionEffort = validateEffort(obj.executionEffort);
  if (!executionEffort.ok) return executionEffort;

  const root = resolve(expandHome(repoRoot));
  const launch = validateCreateLaunchFields(obj, root, opts.remote === true);
  if (!launch.ok) return launch;

  const options = validateCreateOptions(obj);
  if (!options.ok) return options;

  return {
    ok: true,
    value: {
      repoPath: launch.value.repoPath,
      baseBranch: baseBranch.value,
      prompt: prompt.value,
      agentProvider: agentProvider.value,
      model: model.value,
      effort: effort.value,
      executionEffort: executionEffort.value,
      images: launch.value.images,
      attachmentNames: launch.value.attachmentNames,
      issueRef: launch.value.issueRef,
      launchUiState: launch.value.launchUiState,
      // mergeTrainPrs is number[] | undefined; consumers read it via truthiness /
      // `?? null`, so an explicit undefined is equivalent to omitting the key.
      ...options.value,
    },
  };
}

const CONTINUATION_KEYS = new Set([
  "branch",
  "headCommit",
  "handoffMode",
  "from",
  "amendments",
  "missingFiles",
]);
const CONTINUATION_FROM_KEYS = new Set(["machine", "desig", "provider"]);
const MAX_CONTINUATION_AMENDMENTS = 20;
const CONTINUATION_AMENDMENT_MAX = 4000;
const CONTINUATION_FILE_MAX = 255;

/** A bounded list of non-empty strings, or the error naming `key`. */
function boundedStrings(value: unknown, key: string, maxItems: number, maxLen: number) {
  if (value === undefined) return field<string[] | undefined>(undefined);
  if (
    !Array.isArray(value) ||
    value.length > maxItems ||
    !value.every((v) => typeof v === "string" && v.length > 0 && v.length <= maxLen)
  )
    return err(`continuation.${key} must be ≤ ${maxItems} non-empty strings ≤ ${maxLen} chars`);
  return field<string[] | undefined>(value as string[]);
}

/** The options of a create plus its `continuation`, which no held or chained kind can carry. */
function validateCreateOptions(obj: Record<string, unknown>): Field<
  Extract<ReturnType<typeof validateOptions>, { ok: true }>["value"] & {
    continuation: SessionContinuation | undefined;
  }
> {
  const options = validateOptions(obj);
  if (!options.ok) return options;
  const continuation = validateContinuation(obj.continuation);
  if (!continuation.ok) return continuation;
  const o = options.value;
  if (continuation.value && (o.bootstrap || o.mergeTrainPrs || o.afterSessionId || o.baseCommit))
    return err(
      "continuation cannot be combined with bootstrap, mergeTrainPrs, afterSession or baseCommit",
    );
  return field({ ...o, continuation: continuation.value });
}

/** An object with only `keys`, or the error naming the stray one under `path`. */
function plainObject(value: unknown, path: string, keys: ReadonlySet<string>) {
  if (value == null || typeof value !== "object" || Array.isArray(value))
    return err(`${path} must be an object`);
  const o = value as Record<string, unknown>;
  const stray = Object.keys(o).find((k) => !keys.has(k));
  if (stray !== undefined) return err(`unknown key: ${path}.${stray}`);
  return field(o);
}

function boundedName(value: unknown, path: string, max: number): Field<string> {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    return err(`${path} must be a string ≤ ${max} chars`);
  return field(value);
}

/** continuation.from — the machine and session the work comes from. */
function validateContinuationFrom(value: unknown): Field<SessionContinuation["from"]> {
  const from = plainObject(value, "continuation.from", CONTINUATION_FROM_KEYS);
  if (!from.ok) return from;
  const machine = boundedName(from.value.machine, "continuation.from.machine", 128);
  if (!machine.ok) return machine;
  const desig = boundedName(from.value.desig, "continuation.from.desig", 64);
  if (!desig.ok) return desig;
  const provider = validateAgentProvider(from.value.provider);
  if (!provider.ok) return provider;
  if (!provider.value) return err("continuation.from.provider is required");
  return field({ machine: machine.value, desig: desig.value, provider: provider.value });
}

/** continuation's branch, pushed head and handoff mode. */
function validateContinuationHead(
  o: Record<string, unknown>,
): Field<Pick<SessionContinuation, "branch" | "headCommit" | "handoffMode">> {
  if (typeof o.branch !== "string" || !BRANCH_RE.test(o.branch))
    return err("continuation.branch must be a valid branch name");
  if (typeof o.headCommit !== "string" || !COMMIT_RE.test(o.headCommit))
    return err("continuation.headCommit must be a full lowercase hex commit id");
  if (o.handoffMode !== "resume" && o.handoffMode !== "summarize")
    return err("continuation.handoffMode must be one of: resume, summarize");
  return field({ branch: o.branch, headCommit: o.headCommit, handoffMode: o.handoffMode });
}

/** continuation — a session moved here from another machine (see `SessionContinuation`). */
function validateContinuation(value: unknown): Field<SessionContinuation | undefined> {
  if (value == null) return field(undefined);
  const o = plainObject(value, "continuation", CONTINUATION_KEYS);
  if (!o.ok) return o;
  const head = validateContinuationHead(o.value);
  if (!head.ok) return head;
  const from = validateContinuationFrom(o.value.from);
  if (!from.ok) return from;
  const amendments = boundedStrings(
    o.value.amendments,
    "amendments",
    MAX_CONTINUATION_AMENDMENTS,
    CONTINUATION_AMENDMENT_MAX,
  );
  if (!amendments.ok) return amendments;
  const missingFiles = boundedStrings(
    o.value.missingFiles,
    "missingFiles",
    MAX_IMAGES,
    CONTINUATION_FILE_MAX,
  );
  if (!missingFiles.ok) return missingFiles;
  return field({
    ...head.value,
    from: from.value,
    ...(amendments.value && { amendments: amendments.value }),
    ...(missingFiles.value && { missingFiles: missingFiles.value }),
  });
}

const PLACEMENT_PREVIEW_KEYS = new Set(["repoPath", "requirements", "useRepoDefault"]);

/** A `POST /api/placement` body (#2772), its `target` already split off: one of this machine's
 *  repos and the task's optional requirements — the two inputs the machine choice reads. */
export function validatePlacementPreview(
  body: unknown,
  repoRoot: string,
):
  | { ok: true; value: { repoPath: string; requirements: Capability[]; useRepoDefault?: boolean } }
  | Err {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return err("body must be a non-null object");
  }
  const obj = body as Record<string, unknown>;
  const unknown = Object.keys(obj).find((key) => !PLACEMENT_PREVIEW_KEYS.has(key));
  if (unknown !== undefined) return err(`unknown key: ${unknown}`);
  const repoPath = validateRepoPath(obj.repoPath, resolve(expandHome(repoRoot)));
  if (!repoPath.ok) return repoPath;
  const requirements = parseRequirements(obj.requirements);
  if (requirements && "error" in requirements) return err(requirements.error);
  if (obj.useRepoDefault !== undefined && typeof obj.useRepoDefault !== "boolean")
    return err("useRepoDefault must be a boolean");
  return {
    ok: true,
    value: {
      repoPath: repoPath.value,
      requirements: requirements ?? [],
      ...(obj.useRepoDefault && { useRepoDefault: true }),
    },
  };
}

const DERIVE_KEYS = new Set(["repoPath", "prompt", "issue", "images"]);
const DERIVE_ISSUE_KEYS = new Set(["title", "body"]);

/** A `POST /api/requirements/derive` body (#2773): one of this machine's repos and the task text
 *  as New Task would send it — the prompt and the attached issue's title and body, bounded like a
 *  create's. Either the prompt or the issue title must say something. */
export function validateRequirementsDerive(
  body: unknown,
  repoRoot: string,
): { ok: true; value: { repoPath: string; task: TaskText } } | Err {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return err("body must be a non-null object");
  }
  const obj = body as Record<string, unknown>;
  const unknown = Object.keys(obj).find((key) => !DERIVE_KEYS.has(key));
  if (unknown !== undefined) return err(`unknown key: ${unknown}`);
  const root = resolve(expandHome(repoRoot));
  const repoPath = validateRepoPath(obj.repoPath, root);
  if (!repoPath.ok) return repoPath;
  if (typeof obj.prompt !== "string" || obj.prompt.length > 8000) {
    return err("prompt must be a string ≤ 8000 chars");
  }
  const issue = validateDeriveIssue(obj.issue);
  if (!issue.ok) return issue;
  // The task's staged attachments, confined to the staging dir like a create's.
  const images = validateImages(obj.images, root);
  if (!images.ok) return images;
  if (!obj.prompt.trim() && !issue.value?.title.trim() && images.value.length === 0) {
    return err("prompt, issue.title or images must not be empty");
  }
  const task = {
    prompt: obj.prompt,
    issue: issue.value,
    ...(images.value.length > 0 && { images: images.value }),
  };
  return { ok: true, value: { repoPath: repoPath.value, task } };
}

/** The derive body's optional `issue`: `{ title, body? }`, bounded like a create's `issueRef`. */
function validateDeriveIssue(raw: unknown): { ok: true; value: TaskText["issue"] } | Err {
  if (raw === undefined) return { ok: true, value: null };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return err("issue must be an object");
  }
  const fields = raw as Record<string, unknown>;
  const stray = Object.keys(fields).find((key) => !DERIVE_ISSUE_KEYS.has(key));
  if (stray !== undefined) return err(`unknown key: issue.${stray}`);
  if (typeof fields.title !== "string" || fields.title.length > 500) {
    return err("issue.title must be a string ≤ 500 chars");
  }
  const { body } = fields;
  if (body !== undefined && (typeof body !== "string" || body.length > 100000)) {
    return err("issue.body must be a string ≤ 100000 chars");
  }
  return { ok: true, value: { title: fields.title, ...(body !== undefined && { body }) } };
}

const TERMINAL_ALLOWED_KEYS = new Set(["repoPath", "terminal"]);

/** The clean-terminal arm of the create union: exactly `{ repoPath, terminal: true }` — a stray
 *  `prompt`/`baseBranch`/anything else is an unknown-key rejection, never a silently-ignored
 *  field (the arm has no such members to carry it in). */
function validateTerminalCreate(
  obj: Record<string, unknown>,
  repoRoot: string,
  remote = false,
): Result {
  if (obj.terminal !== true) return err("terminal must be true when present");
  if (remote) return err("a clean terminal runs on this machine only");
  for (const key of Object.keys(obj)) {
    if (!TERMINAL_ALLOWED_KEYS.has(key)) return err(`unknown key: ${key}`);
  }
  const repoPath = validateRepoPath(obj.repoPath, resolve(expandHome(repoRoot)));
  if (!repoPath.ok) return repoPath;
  return { ok: true, value: { terminal: true, repoPath: repoPath.value } };
}

/**
 * `remote` (#2763): the task runs on a connected machine, which checks paths itself. `repoPath`
 * then names THIS machine's checkout only to identify the project, so it is confined to repoRoot
 * but not required to exist. Attachments are THIS machine's staged files, checked like any create's
 * (#2766): the dispatcher uploads them to the machine right before it sends the task.
 */
function validateCreateLaunchFields(
  obj: Record<string, unknown>,
  root: string,
  remote: boolean,
): Field<{
  repoPath: string;
  images: string[];
  attachmentNames: string[] | undefined;
  issueRef: IssueRef | undefined;
  launchUiState: LaunchUiState | undefined;
}> {
  const repoPath = remote
    ? confineRepoPath(obj.repoPath, root)
    : validateRepoPath(obj.repoPath, root);
  if (!repoPath.ok) return repoPath;

  const images = validateImages(obj.images, root);
  if (!images.ok) return images;

  const attachmentNames = validateAttachmentNames(obj.attachmentNames, images.value.length);
  if (!attachmentNames.ok) return attachmentNames;

  const issueRef = validateIssueRef(obj.issueRef);
  if (!issueRef.ok) return issueRef;

  const launchUiState = validateLaunchUiState(obj.launchUiState);
  if (!launchUiState.ok) return launchUiState;

  return field({
    repoPath: repoPath.value,
    images: images.value,
    attachmentNames: attachmentNames.value,
    issueRef: issueRef.value,
    launchUiState: launchUiState.value,
  });
}

/** Optional create-time overrides, bundled so validateCreate stays flat (below the
 *  complexity gate). Validator order is preserved, so first-error precedence is
 *  identical to inlining these. */
function validateOptions(obj: Record<string, unknown>): Field<{
  planGateEnabled: boolean | null | undefined;
  autopilotEnabled: boolean | null | undefined;
  sandboxProfile: SandboxProfile | null | undefined;
  research: boolean;
  epicAuthoring: boolean;
  plain: boolean;
  bootstrap: boolean;
  mergeTrainPrs: number[] | undefined;
  baseCommit: string | undefined;
  afterSessionId: string | undefined;
  queue: boolean | undefined;
  requirements: Capability[] | undefined;
  placement: Placement | undefined;
}> {
  const planGateEnabled = validatePlanGateEnabled(obj.planGateEnabled);
  if (!planGateEnabled.ok) return planGateEnabled;

  const autopilotEnabled = validateAutopilotEnabled(obj.autopilotEnabled);
  if (!autopilotEnabled.ok) return autopilotEnabled;

  const sandboxProfile = validateSandboxProfile(obj.sandboxProfile);
  if (!sandboxProfile.ok) return sandboxProfile;

  const research = validateResearch(obj.research);
  if (!research.ok) return research;

  const epicAuthoring = validateEpicAuthoring(obj.epicAuthoring);
  if (!epicAuthoring.ok) return epicAuthoring;

  const plain = validatePlain(obj.plain);
  if (!plain.ok) return plain;

  const bootstrap = validateBootstrap(obj.bootstrap, [research, epicAuthoring, plain]);
  if (!bootstrap.ok) return bootstrap;

  const mergeTrainPrs = validateMergeTrainPrs(obj.mergeTrainPrs);
  if (!mergeTrainPrs.ok) return mergeTrainPrs;

  const baseCommit = validateBaseCommit(obj.baseCommit);
  if (!baseCommit.ok) return baseCommit;
  const afterSessionId = validateAfterSession(obj.afterSession);
  if (!afterSessionId.ok) return afterSessionId;
  const queue = validateQueue(obj.queue, afterSessionId.value);
  if (!queue.ok) return queue;
  const requirements = parseRequirements(obj.requirements);
  if (requirements && "error" in requirements) return err(requirements.error);
  const placement = parsePlacementRecord(obj.placement);
  if (placement && "error" in placement) return err(placement.error);

  return field({
    planGateEnabled: planGateEnabled.value,
    autopilotEnabled: autopilotEnabled.value,
    sandboxProfile: sandboxProfile.value,
    research: research.value,
    epicAuthoring: epicAuthoring.value,
    plain: plain.value,
    bootstrap: bootstrap.value,
    mergeTrainPrs: mergeTrainPrs.value,
    baseCommit: baseCommit.value,
    afterSessionId: afterSessionId.value,
    queue: queue.value,
    requirements,
    placement,
  });
}

/** A full SHA-1 or SHA-256 object id, lowercase — abbreviations are ambiguous by design. */
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** baseCommit — optional explicit base commit (#2761); absent/null → resolved from baseBranch. */
function validateBaseCommit(value: unknown): Field<string | undefined> {
  if (value == null) return field(undefined);
  if (typeof value !== "string" || !COMMIT_RE.test(value))
    return err("baseCommit must be a full lowercase hex commit id");
  return field(value);
}

/** afterSession — optional predecessor (#2589), a session id or designation (TASK-07). Carried as
 *  `afterSessionId` UNRESOLVED; the create route resolves it to the session id before holding. */
function validateAfterSession(value: unknown): Field<string | undefined> {
  if (value == null) return field(undefined);
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(value))
    return err("afterSession must be a session id or designation");
  return field(value);
}

/** queue — optional: hold the task until the host has room. A predecessor is the other way to wait,
 *  so the two exclude each other. false is the same as absent. */
function validateQueue(value: unknown, after: string | undefined): Field<boolean | undefined> {
  if (value === undefined || value === false) return field(undefined);
  if (value !== true) return err("queue must be a boolean or absent");
  if (after) return err("queue cannot be combined with afterSession");
  return field(true);
}

/** planGateEnabled — optional per-task override; absent/null → inherit the repo default. */
function validatePlanGateEnabled(value: unknown): Field<boolean | null | undefined> {
  if (value === undefined) return field(undefined);
  if (value === null || typeof value === "boolean") return field(value);
  return err("planGateEnabled must be a boolean, null, or absent");
}

/** autopilotEnabled — optional per-task override; absent/null → inherit the repo default. */
function validateAutopilotEnabled(value: unknown): Field<boolean | null | undefined> {
  if (value === undefined) return field(undefined);
  if (value === null || typeof value === "boolean") return field(value);
  return err("autopilotEnabled must be a boolean, null, or absent");
}

/** research — optional plain boolean; absent/undefined → false; null or non-boolean rejected. */
function validateResearch(value: unknown): Field<boolean> {
  if (value === undefined) return field(false);
  if (typeof value === "boolean") return field(value);
  return err("research must be a boolean or absent");
}

/** epicAuthoring — optional plain boolean; absent/undefined → false; null or non-boolean rejected. */
function validateEpicAuthoring(value: unknown): Field<boolean> {
  if (value === undefined) return field(false);
  if (typeof value === "boolean") return field(value);
  return err("epicAuthoring must be a boolean or absent");
}

/** plain — optional plain boolean; absent/undefined → false; null or non-boolean rejected. */
function validatePlain(value: unknown): Field<boolean> {
  if (value === undefined) return field(false);
  if (typeof value === "boolean") return field(value);
  return err("plain must be a boolean or absent");
}

const BOOTSTRAP_KIND_CONFLICT =
  "bootstrap cannot be combined with research, epicAuthoring or plain";

/** The task kinds a bootstrap session must not share. */
type TaskKinds = {
  bootstrap?: boolean;
  research?: boolean;
  epicAuthoring?: boolean;
  plain?: boolean;
};

/** Bootstrap (#3109) carries its own directive, so it is exclusive with the other task kinds.
 *  Returns the error, or null. Shared by create and relaunch (which checks the MERGED kinds). */
export function taskKindConflict(k: TaskKinds): string | null {
  return k.bootstrap && (k.research || k.epicAuthoring || k.plain) ? BOOTSTRAP_KIND_CONFLICT : null;
}

/** The kinds a relaunch spawns: each present override replaces the original's flag. */
export function relaunchKinds(original: TaskKinds, o: RelaunchOverrides | null): TaskKinds {
  return {
    bootstrap: o?.bootstrap ?? original.bootstrap,
    research: o?.research ?? original.research,
    epicAuthoring: o?.epicAuthoring ?? original.epicAuthoring,
    plain: o?.plain ?? original.plain,
  };
}

/** bootstrap (#3109) — optional plain boolean like `plain`; exclusive with `others` (research,
 *  epicAuthoring, plain — see {@link taskKindConflict}). */
function validateBootstrap(value: unknown, others: Field<boolean>[] = []): Field<boolean> {
  if (value === undefined) return field(false);
  if (typeof value !== "boolean") return err("bootstrap must be a boolean or absent");
  if (value && others.some((o) => o.ok && o.value)) return err(BOOTSTRAP_KIND_CONFLICT);
  return field(value);
}

/** launchUiState keys: the three original booleans are required, the newer ones optional. */
const LAUNCH_UI_REQUIRED = ["researchChecked", "planGateChecked", "autopilotChecked"];
const LAUNCH_UI_OPTIONAL = ["epicAuthoringChecked", "plainChecked", "bootstrapChecked"];
const LAUNCH_UI_KEYS = [...LAUNCH_UI_REQUIRED, ...LAUNCH_UI_OPTIONAL];

function validateLaunchUiState(value: unknown): Field<LaunchUiState | undefined> {
  if (value === undefined) return field(undefined);
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return err("launchUiState must be an object or absent");
  const obj = value as Record<string, unknown>;
  const unknownKey = Object.keys(obj).find((key) => !LAUNCH_UI_KEYS.includes(key));
  if (unknownKey !== undefined) return err(`launchUiState unknown key: ${unknownKey}`);
  // An optional flag (absent on legacy/most rows) is validated only when present.
  const bad = LAUNCH_UI_KEYS.find(
    (key) =>
      (obj[key] !== undefined || LAUNCH_UI_REQUIRED.includes(key)) && typeof obj[key] !== "boolean",
  );
  if (bad !== undefined) return err(`launchUiState.${bad} must be a boolean`);
  const out: Record<string, boolean> = {};
  for (const key of LAUNCH_UI_KEYS) if (obj[key] !== undefined) out[key] = obj[key] as boolean;
  return field(out as unknown as LaunchUiState);
}

/** mergeTrainPrs — optional array of positive integers; absent → undefined (store defaults null). */
function validateMergeTrainPrs(value: unknown): Field<number[] | undefined> {
  if (value === undefined) return field(undefined);
  if (!Array.isArray(value)) return err("mergeTrainPrs must be an array of integers");
  for (let i = 0; i < value.length; i++) {
    const n = value[i];
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0)
      return err(`mergeTrainPrs[${i}] must be an integer`);
  }
  return field(value as number[]);
}

type RelaunchResult = { ok: true; value: RelaunchOverrides } | { ok: false; error: string };

const RELAUNCH_ALLOWED_KEYS = new Set([
  "repoPath",
  "baseBranch",
  "prompt",
  "agentProvider",
  "model",
  "effort",
  "executionEffort",
  "planGateEnabled",
  "autopilotEnabled",
  "sandboxProfile",
  "research",
  "epicAuthoring",
  "plain",
  "bootstrap",
  "images",
  "attachmentNames",
  "launchUiState",
]);

/**
 * Validate a POST /api/sessions/:id/relaunch override body — the SAME fields create
 * validates, but every one is OPTIONAL (an absent field inherits the original session's
 * already-validated value, so it is NOT re-checked). Closes the create/relaunch asymmetry:
 * a present `repoPath`/`baseBranch`/`model`/`images` is run through the identical validator
 * `validateCreate` uses, and unknown keys are rejected — so an override can never reach
 * `worktree.create` / the `--model` spawn flag unguarded. Pure (only `validateRepoPath` /
 * `validateImages` touch the fs); never throws. Mirrors `validateCreate`'s `{ ok, error }`
 * contract so the route can return the same 400 body. `null` → no overrides (quick relaunch).
 */
export function validateRelaunchOverrides(body: unknown, repoRoot: string): RelaunchResult {
  if (body === null) return { ok: true, value: {} };
  if (typeof body !== "object" || Array.isArray(body)) {
    return err("body must be a non-null object");
  }

  const obj = body as Record<string, unknown>;
  const unknown = rejectUnknownRelaunchKeys(obj);
  if (unknown) return unknown;

  const root = resolve(expandHome(repoRoot));
  // model: an explicit `null` is legal ("default", no --model flag); only an absent key
  // inherits the original's model, so each validator runs whenever its key is present
  // (incl. null). Each row maps a present field through the SAME validator create uses,
  // writing the typed value onto `out`; the first failure short-circuits.
  const out: RelaunchOverrides = {};
  // agentProvider runs BEFORE model so model can validate against the (overridden) provider —
  // e.g. an override switching to codex lets a codex-only alias through. The session-blind
  // pair check here is best-effort; the service re-checks against the EFFECTIVE provider
  // (override ?? original) and resets a carried incompatible model.
  const fields: { key: keyof RelaunchOverrides; apply: () => Field<unknown> }[] = [
    { key: "prompt", apply: () => validatePrompt(obj.prompt) },
    { key: "baseBranch", apply: () => validateBaseBranch(obj.baseBranch) },
    { key: "agentProvider", apply: () => validateAgentProvider(obj.agentProvider) },
    { key: "model", apply: () => validateModel(obj.model, out.agentProvider) },
    { key: "effort", apply: () => validateEffort(obj.effort) },
    { key: "executionEffort", apply: () => validateEffort(obj.executionEffort) },
    { key: "planGateEnabled", apply: () => validatePlanGateEnabled(obj.planGateEnabled) },
    { key: "autopilotEnabled", apply: () => validateAutopilotEnabled(obj.autopilotEnabled) },
    { key: "sandboxProfile", apply: () => validateSandboxProfile(obj.sandboxProfile) },
    { key: "research", apply: () => validateResearch(obj.research) },
    { key: "epicAuthoring", apply: () => validateEpicAuthoring(obj.epicAuthoring) },
    { key: "plain", apply: () => validatePlain(obj.plain) },
    { key: "bootstrap", apply: () => validateBootstrap(obj.bootstrap) },
    { key: "repoPath", apply: () => validateRepoPath(obj.repoPath, root) },
    { key: "images", apply: () => validateImages(obj.images, root) },
    {
      key: "attachmentNames",
      apply: () =>
        obj.images === undefined
          ? err("attachmentNames requires images")
          : validateAttachmentNames(obj.attachmentNames, (out.images ?? []).length),
    },
    { key: "launchUiState", apply: () => validateLaunchUiState(obj.launchUiState) },
  ];
  for (const { key, apply } of fields) {
    if (obj[key] === undefined) continue;
    const r = apply();
    if (!r.ok) return r;
    (out as Record<string, unknown>)[key] = r.value;
  }

  return { ok: true, value: out };
}

/** Reject any key not in the relaunch override allow-list; null when all keys are allowed. */
function rejectUnknownRelaunchKeys(obj: Record<string, unknown>): RelaunchResult | null {
  for (const key of Object.keys(obj)) {
    if (!RELAUNCH_ALLOWED_KEYS.has(key)) return err(`unknown key: ${key}`);
  }
  return null;
}

/** sandboxProfile — per-spawn override; absent/null → inherit the repo default. */
function validateSandboxProfile(value: unknown): Field<SandboxProfile | null | undefined> {
  if (value === undefined) return field(undefined);
  if (value === null) return field(null);
  if (isSandboxProfile(value)) return field(value);
  return err(`sandboxProfile must be one of: ${SANDBOX_PROFILES.join(", ")}, null, or absent`);
}

const HOSTNAME_RULE =
  "≥2 dot-separated labels, lowercase alphanum/hyphen, no leading/trailing hyphen or empty label";

/**
 * A per-repo hostname list. Absent → default []. Each entry is validated AND normalized with the
 * SAME gate the consumer uses (`normalize`, from egress.ts), so an entry that validates is
 * exactly one that will be enforced — and the stored value is the normalized form, eliminating
 * the "persisted but silently dropped at spawn" skew.
 */
function validateHostList(
  name: string,
  value: unknown,
  normalize: (raw: string) => string | null,
  rule: string,
): Field<string[]> {
  if (value === undefined || value === null) return field([]);
  if (!Array.isArray(value)) return err(`${name} must be an array of hostname strings`);
  const normalized: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const h = value[i];
    if (typeof h !== "string") return err(`${name}[${i}]: must be a string`);
    const n = normalize(h);
    if (n === null) return err(`${name}[${i}]: "${h}" is not a valid ${rule}`);
    normalized.push(n);
  }
  return field(normalized);
}

/** egressExtraHosts — per-repo extra allowlisted entries for the autonomous egress firewall. */
export function validateEgressExtraHosts(value: unknown): Field<string[]> {
  return validateHostList(
    "egressExtraHosts",
    value,
    normalizeEgressEntry,
    `entry: [*.]host[:port] (host ${HOSTNAME_RULE}; port 1-65535)`,
  );
}

/** sharedRepos — other GitHub repos a repo's sandboxed sessions may read; stored as `owner/name`,
 *  without duplicates. */
export function validateSharedRepos(value: unknown): Field<string[]> {
  if (!Array.isArray(value)) return err("sharedRepos must be an array of owner/name strings");
  const out: string[] = [];
  for (const [i, raw] of value.entries()) {
    const repo = typeof raw === "string" ? normalizeSharedRepo(raw) : null;
    if (repo === null) return err(`sharedRepos[${i}]: not a GitHub owner/name`);
    if (!out.some((r) => sameRepo(r, repo))) out.push(repo);
  }
  if (out.length > MAX_SHARED_REPOS)
    return err(`sharedRepos: at most ${MAX_SHARED_REPOS} repositories`);
  return field(out);
}

/** egressStandardHosts — the global standard allowed hosts repos opt into (same grammar). */
export function validateEgressStandardHosts(value: unknown): Field<string[]> {
  return validateHostList(
    "egressStandardHosts",
    value,
    normalizeEgressEntry,
    `entry: [*.]host[:port] (host ${HOSTNAME_RULE}; port 1-65535)`,
  );
}

/** egressMutedHosts — global hosts the firewall still blocks but never reports; no port. */
export function validateEgressMutedHosts(value: unknown): Field<string[]> {
  return validateHostList(
    "egressMutedHosts",
    value,
    normalizeMutedEntry,
    `entry: [*.]host, no port (host ${HOSTNAME_RULE})`,
  );
}

/** browserAllowedHosts — per-repo hosts an autonomous Browser Attach may reach (#2883). */
export function validateBrowserAllowedHosts(value: unknown): Field<string[]> {
  const r = validateHostList(
    "browserAllowedHosts",
    value,
    normalizeHost,
    `hostname (${HOSTNAME_RULE})`,
  );
  if (!r.ok) return r;
  // The hostname regex admits dotted-quad IPv4; the browser proxy refuses IP literals at connect.
  const i = r.value.findIndex((h) => isIP(h) !== 0);
  if (i !== -1) return err(`browserAllowedHosts[${i}]: "${r.value[i]}" is an IP literal`);
  return r;
}

/**
 * pluginAllowlist / skillAllowlist (#3780) — the plugin ids / personal skill names a repo's spawns
 * keep. `null` → no allowlist (untouched); otherwise an array of non-empty strings, trimmed and
 * deduped, bounded so a bad client cannot bloat every spawn's `--settings` overlay.
 */
export function validateNameAllowlist(name: string, value: unknown): Field<string[] | null> {
  if (value === null) return field(null);
  if (!Array.isArray(value)) return err(`${name} must be an array of strings or null`);
  if (value.length > MAX_ALLOWLIST_ENTRIES)
    return err(`${name} must have at most ${MAX_ALLOWLIST_ENTRIES} entries`);
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const v = value[i];
    if (typeof v !== "string") return err(`${name}[${i}]: must be a string`);
    const t = v.trim();
    if (t.length === 0 || t.length > MAX_ALLOWLIST_ENTRY_CHARS)
      return err(`${name}[${i}]: must be 1–${MAX_ALLOWLIST_ENTRY_CHARS} characters`);
    if (!out.includes(t)) out.push(t);
  }
  return field(out);
}
const MAX_ALLOWLIST_ENTRIES = 200;
const MAX_ALLOWLIST_ENTRY_CHARS = 200;

/**
 * Timing-safe token check.
 * Returns true when token config is null (auth disabled) or header matches.
 */
export function isAuthorized(
  headerValue: string | null | undefined,
  token: string | null,
): boolean {
  if (token === null) return true;
  if (!headerValue) return false;
  const prefix = "Bearer ";
  if (!headerValue.startsWith(prefix)) return false;
  const provided = headerValue.slice(prefix.length);
  // Guard length before timingSafeEqual (it throws on unequal-length buffers)
  if (provided.length !== token.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(token));
}

/**
 * Parse + clamp terminal dimensions from untrusted query params.
 * Garbage / out-of-range falls back to 100×30 (herdr's default attach size). A size below
 * 20×5 is a client that measured a hidden mount (iOS: 13×6), not a real terminal; attaching at it
 * would resize the agent's pane to it, so the whole pair falls back.
 */
export function parseTermDims(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const dims = { cols: clampDim(cols, 100), rows: clampDim(rows, 30) };
  return dims.cols < 20 || dims.rows < 5 ? { cols: 100, rows: 30 } : dims;
}

function clampDim(v: unknown, fallback: number): number {
  const n = typeof v === "string" || typeof v === "number" ? Math.floor(Number(v)) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 1000);
}

/** Returns true when the attach target is safe to pass to spawn args. Accepts both a herdr
 *  `terminal_id` (≤0.7.4 attach target) and a `pane_id` of the form `workspaceId:paneId`
 *  (the 0.7.5 attach target — #1890), each segment `[A-Za-z0-9_-]{1,64}`. */
export function isValidTerminalId(id: string): boolean {
  return (
    typeof id === "string" &&
    /^[A-Za-z0-9_-]{1,64}(:[A-Za-z0-9_-]{1,64})?$/.test(id) &&
    !id.startsWith("-")
  );
}

/** Resolve a repo path, confined to repoRoot and required to be an existing directory. null if invalid. */
export function safeRepoDir(repoPathRaw: string, repoRoot: string): string | null {
  if (typeof repoPathRaw !== "string" || repoPathRaw.length === 0) return null;
  // realpath both sides so a symlink inside repoRoot can't escape the containment check
  let resolvedReal: string;
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(expandHome(repoRoot)));
    resolvedReal = realpathSync(resolve(expandHome(repoPathRaw)));
  } catch {
    return null; // non-existent path (realpath throws) → reject
  }
  const inside = resolvedReal === rootReal || resolvedReal.startsWith(rootReal + sep);
  if (!inside) return null;
  try {
    return statSync(resolvedReal).isDirectory() ? resolvedReal : null;
  } catch {
    return null;
  }
}

/** Verdict for an incoming CSRF origin check: allowed, rejected because it's a
 *  preview-port origin, or rejected because its host isn't allowlisted. The two
 *  rejection reasons let the caller surface distinct copy (issue #1645 Fix 3): a
 *  genuine preview app is "read-only", while an un-allowlisted HUD host should
 *  point the operator at SHEPHERD_ALLOWED_HOSTS instead of blaming the preview. */
export type OriginVerdict = "allow" | "preview-port" | "host-not-allowed";

/**
 * Classify an incoming Origin for the CSRF guard (see {@link originAllowed} for the
 * boolean shorthand). Preserves the historical edges: an absent/empty Origin
 * (curl/CLI, no browser) is `"allow"`; a malformed Origin is `"host-not-allowed"`.
 *
 * When `previewRange` is supplied, any Origin whose port falls in
 * [base, base + count) is `"preview-port"` even if its hostname is allowlisted —
 * a preview app running on that port shares the HUD's hostname and could otherwise
 * forge `/api` mutations (CSRF via blind cross-origin POST). This check runs BEFORE
 * the hostname check so a previewed app can never be reclassified as an allowed host.
 *
 * When `requestHosts` is supplied (the request's `Host`, plus any `X-Forwarded-Host`), an
 * http(s) Origin must also BE the origin it is talking to: its host[:port] must equal one of
 * them. The session cookie is SameSite, which is per site, not per origin — so any other port on
 * an allowlisted hostname (a dev server, another local user's service) is same-site and would
 * otherwise ride the operator's cookie (audit F13). Non-http(s) origins (the Capture extension's
 * `chrome-extension://<id>`) are already exact by their allowlisted id.
 */
export function classifyOrigin(
  originHeader: string | null | undefined,
  allowedHosts: string[],
  previewRange?: { base: number; count: number },
  requestHosts?: readonly string[],
): OriginVerdict {
  if (!originHeader) return "allow"; // no-browser client (curl, CLI)
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return "host-not-allowed"; // malformed origin
  }

  // Reject preview-port origins before the hostname check so a previewed app
  // can never forge state-changing requests against the HUD's API, even when its
  // hostname is in the allowlist.
  if (previewRange) {
    const { base, count } = previewRange;
    // URL.port is "" when the URL uses its scheme's default port (80/443).
    // A missing port means HTTPS default (443) or HTTP default (80) — neither
    // should be in a preview range; treat "" as the default (not a preview port).
    if (parsed.port !== "") {
      const port = Number(parsed.port);
      if (port >= base && port < base + count) {
        return "preview-port"; // preview-port origin → reject
      }
    }
  }

  if (!allowedHosts.includes(parsed.hostname)) return "host-not-allowed";
  if (requestHosts && /^https?:$/.test(parsed.protocol)) {
    return requestHosts.some((h) => sameHost(parsed, h)) ? "allow" : "host-not-allowed";
  }
  return "allow";
}

/** True when a `Host`-style value names `origin`'s host[:port], default port elided as URL does. */
function sameHost(origin: URL, host: string): boolean {
  try {
    return new URL(`${origin.protocol}//${host.trim()}`).host === origin.host;
  } catch {
    return false;
  }
}

/**
 * Returns true when the request should be allowed through the CSRF origin check.
 * Thin boolean wrapper over {@link classifyOrigin}; CLI / curl clients (no Origin
 * header) are always allowed through.
 */
export function originAllowed(
  originHeader: string | null | undefined,
  allowedHosts: string[],
  previewRange?: { base: number; count: number },
  requestHosts?: readonly string[],
): boolean {
  return classifyOrigin(originHeader, allowedHosts, previewRange, requestHosts) === "allow";
}

const STEER_LABEL_MAX = 60;
const STEER_TEXT_MAX = 4000;
/** Max saved steers per list; loadSteers' migration honors the same cap. */
export const STEER_MAX = 40;

/** Single displayable emoji/glyph: ≤8 code points (covers ZWJ sequences), no control chars. */
function isValidEmoji(emoji: string): boolean {
  const codePoints = [...emoji];
  if (codePoints.length > 8) return false;
  return !codePoints.some((c) => (c.codePointAt(0) ?? 0x20) < 0x20);
}

/** Trimmed optional steer emoji: undefined when absent/blank, null on violation. */
function validateSteerEmoji(v: unknown): string | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return null;
  const emoji = v.trim();
  if (emoji.length === 0) return undefined;
  return isValidEmoji(emoji) ? emoji : null;
}

/** Optional surface flag: fallback when absent, null when present but not a boolean. */
function validateSteerScope(v: unknown, fallback: boolean): boolean | null {
  if (v === undefined) return fallback;
  return typeof v === "boolean" ? v : null;
}

/** Optional steer repo-allowlist: undefined when absent; null on violation; else a
 *  trimmed, de-duplicated, capped list of non-empty repo-name strings. */
function validateSteerRepos(v: unknown): string[] | undefined | null {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > STEER_MAX) return null;
  const seen = new Set<string>();
  for (const it of v) {
    if (typeof it !== "string") return null;
    const name = it.trim();
    if (name.length === 0 || name.length > 255) return null;
    seen.add(name);
  }
  return seen.size === 0 ? undefined : [...seen];
}

function validateSteerAgentProviders(v: unknown): AgentProvider[] | undefined | null {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return null;
  const out: AgentProvider[] = [];
  for (const p of v) {
    if (!(AGENT_PROVIDERS as readonly unknown[]).includes(p)) return null;
    if (!out.includes(p as AgentProvider)) out.push(p as AgentProvider);
  }
  if (out.length === 0 || out.length === AGENT_PROVIDERS.length) return undefined;
  return out;
}

/** Validate a steer's required label + text strings. Returns null on any violation. */
function validateSteerLabelText(
  o: Record<string, unknown>,
): { label: string; text: string } | null {
  if (typeof o.label !== "string" || typeof o.text !== "string") return null;
  const label = o.label.trim();
  const text = o.text.trim();
  if (label.length === 0 || label.length > STEER_LABEL_MAX) return null;
  if (text.length === 0 || text.length > STEER_TEXT_MAX) return null;
  return { label, text };
}

/** Validate a steer's surface flags + the "must render somewhere" guard. Null on violation.
 *  Legacy payloads predate the surfaces: they were steer-bar-only chips. */
function validateSteerSurfaces(
  o: Record<string, unknown>,
): { inSteerBar: boolean; onIssues: boolean } | null {
  const inSteerBar = validateSteerScope(o.inSteerBar, true);
  const onIssues = validateSteerScope(o.onIssues, false);
  if (inSteerBar === null || onIssues === null) return null;
  // both surfaces off → the steer renders nowhere; mirror the SteersEditor guard
  if (!inSteerBar && !onIssues) return null;
  return { inSteerBar, onIssues };
}

/** Validate + normalize a single steer item. Returns null on any violation. */
function validateSteerItem(it: unknown): Steer | null {
  if (it === null || typeof it !== "object" || Array.isArray(it)) return null;
  const o = it as Record<string, unknown>;
  const labelText = validateSteerLabelText(o);
  const surfaces = validateSteerSurfaces(o);
  if (labelText === null || surfaces === null) return null;
  const emoji = validateSteerEmoji(o.emoji);
  const repos = validateSteerRepos(o.repos);
  const agentProviders = validateSteerAgentProviders(o.agentProviders);
  if (emoji === null || repos === null || agentProviders === null) return null;
  const id = typeof o.id === "string" && o.id.length > 0 ? o.id : randomUUID();
  return {
    id,
    label: labelText.label,
    text: labelText.text,
    ...(emoji !== undefined ? { emoji } : {}),
    inSteerBar: surfaces.inSteerBar,
    onIssues: surfaces.onIssues,
    ...(repos !== undefined ? { repos } : {}),
    ...(agentProviders !== undefined ? { agentProviders } : {}),
  };
}

/** Validate + normalize a PUT /api/steers payload. Returns null on any violation. */
export function validateSteers(body: unknown): Steer[] | null {
  if (!Array.isArray(body) || body.length > STEER_MAX) return null;
  const out: Steer[] = [];
  for (const it of body) {
    const item = validateSteerItem(it);
    if (item === null) return null;
    out.push(item);
  }
  return out;
}

/** Validate a PUT /api/project-icons patch. `emoji === ""` means "clear". Returns null on violation. */
export function validateIconPatch(body: unknown): { path: string; emoji: string } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (typeof o.path !== "string" || typeof o.emoji !== "string") return null;
  const path = o.path.trim();
  if (path.length === 0 || path.length > 1024) return null;
  const emoji = o.emoji.trim();
  if (emoji.length > 0 && !isValidEmoji(emoji)) return null;
  return { path, emoji };
}

// ── build-queue validators ────────────────────────────────────────────────────

export const BUILD_STEP_STATUSES = ["pending", "active", "done", "skipped"] as const;

const STEP_TITLE_MAX = 200;
const STEP_DETAIL_MAX = 4000;
const STEP_ID_MAX = 200;
const STEPS_MAX = 100;

/** A trimmed string within [min,max] length, or null when not a string / out of range. */
function boundedString(v: unknown, max: number, allowEmpty: boolean): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length > max || (!allowEmpty && t.length === 0)) return null;
  return t;
}

/** Validate + normalize a single queue-step input. Returns null on any violation. */
function validateBuildStepItem(it: unknown): BuildStepInput | null {
  if (it === null || typeof it !== "object" || Array.isArray(it)) return null;
  const s = it as Record<string, unknown>;
  const title = boundedString(s.title, STEP_TITLE_MAX, false);
  if (title === null) return null;
  const step: BuildStepInput = { title };
  if (s.detail !== undefined) {
    const detail = boundedString(s.detail, STEP_DETAIL_MAX, true);
    if (detail === null) return null;
    step.detail = detail;
  }
  if (s.id !== undefined) {
    const id = boundedString(s.id, STEP_ID_MAX, false);
    if (id === null) return null;
    step.id = id;
  }
  if (s.status !== undefined) {
    if (!(BUILD_STEP_STATUSES as readonly string[]).includes(s.status as string)) return null;
    step.status = s.status as BuildStepStatus;
  }
  return step;
}

/** Validate + normalize a PUT /api/sessions/:id/queue body. Returns null on any violation. */
export function validateBuildSteps(body: unknown): BuildStepInput[] | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (!Array.isArray(o.steps) || o.steps.length > STEPS_MAX) return null;
  const out: BuildStepInput[] = [];
  const seenIds = new Set<string>();
  for (const it of o.steps) {
    const step = validateBuildStepItem(it);
    if (step === null) return null;
    // Explicit ids are stored verbatim and must be unique within a queue (the composite PK
    // (sessionId, id) would otherwise throw on insert) — reject duplicates as an invalid body.
    if (step.id !== undefined) {
      if (seenIds.has(step.id)) return null;
      seenIds.add(step.id);
    }
    out.push(step);
  }
  return out;
}

/** Validate a POST /api/sessions/:id/queue/steps/:stepId body. Returns null on any violation. */
export function validateBuildStepStatus(body: unknown): BuildStepStatus | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (!(BUILD_STEP_STATUSES as readonly string[]).includes(o.status as string)) return null;
  return o.status as BuildStepStatus;
}

// Caps for the epic-draft PUT body — bound the structural size (issue creation limits + abuse guard).
const EPIC_DRAFT_TITLE_MAX = 200; // matches the /api/issues create title cap
const EPIC_DRAFT_BODY_MAX = 16000; // matches the /api/issues create body cap
const EPIC_DRAFT_CHILDREN_MAX = 50;
const EPIC_DRAFT_LIST_MAX = 30; // acceptanceCriteria / nonGoals / blockedBy entries
const EPIC_DRAFT_KEY_MAX = 64;
const EPIC_DRAFT_TOUCH_MAX = 200;

/** Coerce an optional string[] field: absent → []; reject a non-array or non-string/oversized item. */
function stringArrayField(value: unknown, itemMax: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > EPIC_DRAFT_LIST_MAX) return null;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string" || v.length > itemMax) return null;
    out.push(v);
  }
  return out;
}

function validateEpicDraftChild(value: unknown): EpicDraftChild | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.key !== "string" || o.key.length === 0 || o.key.length > EPIC_DRAFT_KEY_MAX)
    return null;
  if (typeof o.title !== "string" || o.title.length > EPIC_DRAFT_TITLE_MAX) return null;
  const body = o.body === undefined ? "" : o.body;
  if (typeof body !== "string" || body.length > EPIC_DRAFT_BODY_MAX) return null;
  const acceptanceCriteria = stringArrayField(o.acceptanceCriteria, EPIC_DRAFT_BODY_MAX);
  if (acceptanceCriteria === null) return null;
  const blockedBy = stringArrayField(o.blockedBy, EPIC_DRAFT_KEY_MAX);
  if (blockedBy === null) return null;
  const touches = stringArrayField(o.touches, EPIC_DRAFT_TOUCH_MAX);
  if (touches === null) return null;
  const child: EpicDraftChild = { key: o.key, title: o.title, body, acceptanceCriteria, blockedBy };
  if (touches.length) child.touches = touches;
  return child;
}

/** Structurally validate the draft's parent object (types + size caps), or null on violation. */
function validateEpicDraftParent(value: unknown): EpicDraftContent["parent"] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const parent = value as Record<string, unknown>;
  if (typeof parent.title !== "string" || parent.title.length > EPIC_DRAFT_TITLE_MAX) return null;
  const body = parent.body === undefined ? "" : parent.body;
  if (typeof body !== "string" || body.length > EPIC_DRAFT_BODY_MAX) return null;
  const acceptanceCriteria = stringArrayField(parent.acceptanceCriteria, EPIC_DRAFT_BODY_MAX);
  if (acceptanceCriteria === null) return null;
  const nonGoals = stringArrayField(parent.nonGoals, EPIC_DRAFT_BODY_MAX);
  if (nonGoals === null) return null;
  return { title: parent.title, body, acceptanceCriteria, nonGoals };
}

/**
 * Validate the PUT /api/sessions/:id/epic-draft body into a typed {@link EpicDraftContent}.
 * STRUCTURAL only (types + size caps); semantic checks (dependency cycles, unknown/self edges,
 * empty parent title, zero children) are `validateEpicDraft` in epic-author.ts, run by the handler.
 * Returns null on any structural violation.
 */
export function validateEpicDraftBody(body: unknown): EpicDraftContent | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  const parent = validateEpicDraftParent(o.parent);
  if (parent === null) return null;
  if (!Array.isArray(o.children) || o.children.length > EPIC_DRAFT_CHILDREN_MAX) return null;
  const children: EpicDraftChild[] = [];
  for (const c of o.children) {
    const child = validateEpicDraftChild(c);
    if (child === null) return null;
    children.push(child);
  }
  return { parent, children };
}

/** Validate a PATCH body for PUT /api/epic. Returns null on any violation. */
export type EpicRunPatch = {
  mode?: "auto" | "attended";
  status?: "idle" | "running" | "paused";
  agentProvider?: AgentProvider | null;
  model?: string | null;
  effort?: string | null;
  ignoreUsageCeiling?: boolean;
  landing?: EpicLanding;
  /** The machine (instance ID) the epic's children run on; null = automatic. */
  machine?: string | null;
};

/** Upper bound of an instance ID in a patch (placement records bound theirs the same way). */
const EPIC_MACHINE_MAX = 128;

const EPIC_RUN_PATCH_KEYS = [
  "mode",
  "status",
  "agentProvider",
  "model",
  "effort",
  "ignoreUsageCeiling",
  "landing",
  "machine",
] as const;
const EPIC_RUN_PATCH_KEY_SET = new Set(EPIC_RUN_PATCH_KEYS);
type EpicRunPatchKey = (typeof EPIC_RUN_PATCH_KEYS)[number];
type EpicRunPatchFieldValidator = (value: unknown, out: EpicRunPatch) => boolean;

function parseEpicRunMode(v: unknown): EpicRunPatch["mode"] | null {
  return v === "auto" || v === "attended" ? v : null;
}

function parseEpicRunStatus(v: unknown): EpicRunPatch["status"] | null {
  return v === "idle" || v === "running" || v === "paused" ? v : null;
}

/** An epic landing mode (#3191), or null for anything else. */
export function parseEpicLanding(v: unknown): EpicLanding | null {
  return v === "integration" || v === "incremental" ? v : null;
}

function parseEpicRunAgentProvider(v: unknown): AgentProvider | null | undefined {
  if (v === null) return null;
  return (AGENT_PROVIDERS as readonly unknown[]).includes(v) ? (v as AgentProvider) : undefined;
}

const EPIC_RUN_PATCH_FIELD_VALIDATORS: Record<EpicRunPatchKey, EpicRunPatchFieldValidator> = {
  mode(value, out) {
    const mode = parseEpicRunMode(value);
    if (mode === null) return false;
    out.mode = mode;
    return true;
  },
  status(value, out) {
    const status = parseEpicRunStatus(value);
    if (status === null) return false;
    out.status = status;
    return true;
  },
  agentProvider(value, out) {
    const agentProvider = parseEpicRunAgentProvider(value);
    if (agentProvider === undefined) return false;
    out.agentProvider = agentProvider;
    return true;
  },
  model(value, out) {
    const model = validateModel(value, out.agentProvider ?? undefined);
    if (!model.ok) return false;
    out.model = model.value;
    return true;
  },
  effort(value, out) {
    const effort = validateEffort(value);
    if (!effort.ok) return false;
    out.effort = effort.value;
    return true;
  },
  ignoreUsageCeiling(value, out) {
    if (typeof value !== "boolean") return false;
    out.ignoreUsageCeiling = value;
    return true;
  },
  landing(value, out) {
    const landing = parseEpicLanding(value);
    if (landing === null) return false;
    out.landing = landing;
    return true;
  },
  machine(value, out) {
    if (value === null) {
      out.machine = null;
      return true;
    }
    if (typeof value !== "string" || !value.trim() || value.length > EPIC_MACHINE_MAX) return false;
    out.machine = value;
    return true;
  },
};

export function validateEpicRunPatch(v: unknown): EpicRunPatch | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((key) => !EPIC_RUN_PATCH_KEY_SET.has(key as EpicRunPatchKey)))
    return null;
  const out: EpicRunPatch = {};
  for (const key of EPIC_RUN_PATCH_KEYS) {
    if (key in o && !EPIC_RUN_PATCH_FIELD_VALIDATORS[key](o[key], out)) return null;
  }
  return out;
}

/** POST /api/epic/auto-fix body (#3453): apply a fix the model offers, apply one cause's own fix
 *  (#3456), or write back the `previous` state a fix answered (Undo). */
export type EpicAutoFixRequest =
  { option: AutoFixOptionId } | { cause: AutoFixCauseCode } | { restore: EpicAutoFixState };

const EPIC_AUTO_FIX_CLI_KEYS = new Set(["agentProvider", "model", "effort"]);

/** Validate a POST /api/epic/auto-fix body: exactly one of `option` / `cause` / `restore`.
 *  Returns null on any violation, an empty restore included. */
export function validateEpicAutoFixRequest(v: unknown): EpicAutoFixRequest | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== 1) return null;
  if ("option" in o)
    return (AUTO_FIX_OPTION_IDS as readonly unknown[]).includes(o.option)
      ? { option: o.option as AutoFixOptionId }
      : null;
  if ("cause" in o)
    return (AUTO_FIX_CAUSE_CODES as readonly unknown[]).includes(o.cause)
      ? { cause: o.cause as AutoFixCauseCode }
      : null;
  if (!("restore" in o)) return null;
  const restore = validateEpicAutoFixState(o.restore);
  return restore ? { restore } : null;
}

function validateEpicAutoFixState(v: unknown): EpicAutoFixState | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const { sandboxProfile, ...cli } = v as Record<string, unknown>;
  if (sandboxProfile !== undefined && !isRepoSandboxSetting(sandboxProfile)) return null;
  if (Object.keys(cli).some((key) => !EPIC_AUTO_FIX_CLI_KEYS.has(key))) return null;
  // The epic's CLI fields go through the PUT /api/epic rules (a model checked against its CLI).
  const patch = validateEpicRunPatch(cli);
  if (patch === null) return null;
  const state: EpicAutoFixState = {
    ...(sandboxProfile !== undefined ? { sandboxProfile } : {}),
    ...(patch as Pick<EpicRunPatch, "agentProvider" | "model" | "effort">),
  };
  return Object.keys(state).length > 0 ? state : null;
}

function validateTextToIds(body: unknown): { text: string; ids: string[] } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (typeof o.text !== "string") return null;
  const text = o.text.trim();
  if (text.length === 0 || text.length > STEER_TEXT_MAX) return null;
  if (!Array.isArray(o.ids)) return null;
  const ids: string[] = [];
  for (const id of o.ids) {
    if (typeof id !== "string" || id.length === 0) return null;
    ids.push(id);
  }
  return { text, ids };
}

/** Validate a POST /api/broadcast payload. Returns null on any violation. */
export function validateBroadcast(body: unknown): { text: string; ids: string[] } | null {
  return validateTextToIds(body);
}

/** Validate a POST /api/retry payload. Returns null on any violation. */
export function validateRetry(body: unknown): { text: string; ids: string[] } | null {
  return validateTextToIds(body);
}
