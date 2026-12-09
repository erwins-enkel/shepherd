/**
 * Treatment-arm wording for the `boosters` prompt experiment.
 *
 * Shepherd's agent-facing prompts stress their rules with ALL-CAPS boosters (NEVER, MUST, ONLY,
 * STOP, …). The unhobbling study calls that an uncalibrated effort signal; this module produces the
 * candidate de-boosted wording so the experiment can measure it against the live text. It runs only
 * for a session in the experiment's treatment arm. Control text never passes through it, so control
 * stays byte-identical by construction.
 *
 * Two parts, applied in order:
 *  - {@link BOOSTER_REWRITES}: a few hand-written edits that drop pure emphasis or say why a rule
 *    exists (until now only in code comments). Each `from` is pinned to its source prompt by a test,
 *    so an upstream wording edit fails CI instead of silently not applying.
 *  - decap: lowercases every remaining ALL-CAPS word, except acronyms and contract tokens a parser
 *    or reader depends on, section labels (kept wherever the prompt names them), and anything in a
 *    protected span: an untrusted fence, a code fence, or inline code.
 *
 * Data is never altered by either part: untrusted fences, the embedded repo review policy, and
 * lines a prompt builder marks {@link verbatim} (operator- or agent-authored text such as the task,
 * a plan or prior findings) pass through as written. Pure and I/O-free. Agent-facing text,
 * so fixed English (no i18n).
 */

/** One hand-written treatment edit: `from` is replaced by `to` wherever it occurs outside a fence. */
export interface BoosterRewrite {
  id: string;
  from: string;
  to: string;
}

export const BOOSTER_REWRITES: readonly BoosterRewrite[] = [
  {
    // SINGLE_PR_INVARIANT: the rule never said why. The session → single-tracked-PR wiring is.
    id: "single-pr-why",
    from: 'never label work "PR 1 of N." This holds',
    to:
      'never label work "PR 1 of N." Shepherd tracks one branch per session, so a second PR is ' +
      "never reviewed, merge-tracked or recapped. This holds",
  },
  {
    // SINGLE_PR_INVARIANT closes by restating its opening sentence.
    id: "single-pr-restatement",
    from: "\nNever split the work across two PRs from this one session.",
    to: "",
  },
  {
    // epicAuthoringDirective(): "HARD RULE" label + three stacked NEVERs for one list.
    id: "epic-draft-no-writes",
    from:
      "- HARD RULE — no GitHub writes: NEVER run `gh issue create`/`gh issue edit`, NEVER call the " +
      "epic import endpoint, NEVER open a pull request.",
    to:
      "- No GitHub writes: don't run `gh issue create`/`gh issue edit`, call the epic import " +
      "endpoint, or open a pull request.",
  },
  {
    // critic-core scopeAndOutputTail(): the path-prefix rule never said what the path is for
    // (scopeFindings drops out-of-diff paths; the Diff tab routes by the same classifier).
    id: "critic-finding-path-why",
    from: '<finding>"). A finding that is genuinely not file-specific',
    to:
      '<finding>"). Shepherd pins each finding in the Diff tab by that leading path and drops a ' +
      "finding whose path is outside the diff. A finding that is genuinely not file-specific",
  },
  {
    // plan-gate findingsRoutingBlock(): the cost of a misrouted finding lived only in a comment.
    id: "plan-findings-why",
    from: 'Non-blocking items NEVER go in "findings" and NEVER make the decision "request-changes".',
    to:
      'Non-blocking items NEVER go in "findings" and NEVER make the decision "request-changes": ' +
      'every entry in "findings" goes back to the planning agent as a full rework round.',
  },
];

const words = (list: string): string[] => list.trim().split(/\s+/);

/** Upper-case words that stay upper-case: acronyms, file stems, and tokens a parser or reader
 *  matches literally. Anything absent here (and not a section label) is treated as emphasis. */
export const DEBOOST_ALLOWLIST: ReadonlySet<string> = new Set([
  // acronyms
  ...words(`
    AI API APIS ARIA ASCII AWS CDP CI CLI CORS CPU CSP CSRF CSS CSV DAG DB DE DNS DOM DR DSN EN
    ENOSPC EOF ERD ESM GIF GPU HTML HTTP HTTPS HUD ID IDE IDS IO IP ISO JPEG JPG JSON JWT LLM LSP
    MCP MIT NUL OK OS PDF PID PNG POSIX PR PRD PTY QA RAM RCE RFC RO RW SDK SHA SQL SSH SSRF SVG
    TBD TCP TL TLDR TLS TOML TTY UDP UI URL URLS UTF UUID UX VS WASM WCAG WIP WS XML XSS YAML
  `),
  // file stems, git and HTTP words
  ...words(
    "AGENTS CHANGELOG CLAUDE GLOSSARY LICENSE README SKILL TODO FIXME HEAD GET POST PUT PATCH DELETE",
  ),
  // SQL the postgres notices quote
  ...words("ADMIN ALTER CREATE DATABASE GRANT LOGIN NOLOGIN OWNER ROLE SCHEMA SELECT TABLE"),
  // contract tokens
  ...words("POST-MERGE CANNOT-VERIFY UNTRUSTED VIEW"),
]);

/** Section labels: structure, not emphasis. Kept upper-case both as a heading and wherever the
 *  prompt refers to them, so a reference never stops matching its heading. A label matches a whole
 *  word only: never inside a hyphenated word, nor followed by another upper-case word ("PLAN GATE"
 *  is prose). Longest first. */
export const DEBOOST_LABELS: readonly string[] = [
  "NOTE ON THE PLAN BELOW",
  "POSSIBLE-SMELLS LENS",
  "LATENT-DEFECT LENS",
  "NOT FOUND VERBATIM",
  "REPO REVIEW POLICY",
  "LOCATION REFERENCES",
  "CURRENT PLAN FILE",
  "ORIGINATING ISSUE",
  "PLAN-DRIFT REPORT",
  "SCOPE-CREEP LENS",
  "SCOPE-CREEP",
  "FINDINGS ROUTING",
  "PLAN PROVENANCE",
  "OPERATOR EDITS",
  "APPROVED PLAN",
  "SCOPE DEMANDS",
  "EPIC CONTEXT",
  "ATTRIBUTION",
  "PLAN FILE",
  "EXCEPTION",
  "EXEMPTION",
  "ROUTING",
  "SLICES",
  "VERIFY",
  "SCOPE",
  "PROSE",
  "ROUND",
  "NOTE",
  "TASK",
  "PLAN",
].sort((a, b) => b.length - a.length);

/** Spans whose content is data, never prompt wording: an untrusted fence, and the repo's own
 *  `REVIEW.md` body, which the critic prompt embeds between BEGIN/END markers. */
const DATA_SPAN_SRC = [
  "⟦UNTRUSTED:[^⟧⟦\\n]*⟧[\\s\\S]*?⟦\\/UNTRUSTED:[^⟧⟦\\n]*⟧",
  "--- BEGIN REPO REVIEW POLICY ---[\\s\\S]*?--- END REPO REVIEW POLICY ---",
].join("|");
const DATA_SPAN_RE = new RegExp(DATA_SPAN_SRC, "g");

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Protected spans first (data span, code fence, inline code, label), then an upper-case word. At any
 *  position the alternation tries the protected forms first, so a word inside a span is never seen. */
const TOKEN_RE = new RegExp(
  [
    `(${DATA_SPAN_SRC}`,
    "```[\\s\\S]*?```",
    "`[^`\\n]+`",
    `(?<![A-Za-z0-9_]-)\\b(?:${DEBOOST_LABELS.map(escapeRe).join("|")})\\b(?!-[A-Za-z0-9]| [A-Z]{2}))`,
    "\\b([A-Z][A-Z0-9_]*(?:-[A-Z0-9_]+)*)\\b",
  ].join("|"),
  "g",
);

/** A word directly attached to a path, variable or file name (`$HOME`, `docs/ADR/x`, `CLAUDE.md`)
 *  is part of an identifier, not prose. A slash between two caps words ("REMOVAL/RENAME") is prose. */
function attachedToIdentifier(full: string, start: number, end: number): boolean {
  const prev = full[start - 1] ?? "";
  const next = full[end] ?? "";
  const pathSlashBefore = prev === "/" && !/[A-Z]/.test(full[start - 2] ?? "");
  const pathSlashAfter = next === "/" && !/[A-Z]/.test(full[end + 1] ?? "");
  return (
    (prev !== "" && "$.~@#\\".includes(prev)) ||
    next === "~" ||
    pathSlashBefore ||
    pathSlashAfter ||
    /^\.[A-Za-z]/.test(full.slice(end))
  );
}

/** Whether the word at `offset` opens a sentence or a list item, so its lower-cased form takes a
 *  capital first letter ("NEVER run" at line start → "Never run"). */
function opensSentence(full: string, offset: number): boolean {
  const linePrefix = full.slice(full.lastIndexOf("\n", offset - 1) + 1, offset);
  return /^\s*(?:(?:[-*]|\d+[.)])\s+)?$/.test(linePrefix) || /[.!?]["'”’)\]]?\s+$/.test(linePrefix);
}

function keepsCase(word: string): boolean {
  return (
    word.length < 2 || /[0-9_]/.test(word) || DEBOOST_ALLOWLIST.has(word) || /^PG[A-Z]+$/.test(word)
  );
}

/** Lower-case every emphasis word outside a protected span. */
function decap(text: string): string {
  return text.replace(
    TOKEN_RE,
    (match, prot: string | undefined, word: string | undefined, offset: number) => {
      if (prot !== undefined || word === undefined) return match;
      if (keepsCase(word) || attachedToIdentifier(text, offset, offset + word.length)) return match;
      const lower = word.toLowerCase();
      return opensSentence(text, offset) ? lower[0]!.toUpperCase() + lower.slice(1) : lower;
    },
  );
}

/** Apply {@link BOOSTER_REWRITES} to the text outside data spans only. */
function applyRewrites(text: string): string {
  let out = "";
  let last = 0;
  const rewrite = (part: string): string =>
    BOOSTER_REWRITES.reduce((acc, r) => acc.replaceAll(r.from, r.to), part);
  for (const m of text.matchAll(DATA_SPAN_RE)) {
    out += rewrite(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + rewrite(text.slice(last));
}

/** The treatment-arm form of `text`: rewrites first, then decap. Idempotent. */
export function deboost(text: string): string {
  return decap(applyRewrites(text));
}

/** A prompt line that must reach the reader exactly as written: operator- or agent-authored text
 *  outside a fence (the task, amendments, a plan, prior findings). */
export interface VerbatimLine {
  verbatim: string;
}
export type PromptLine = string | VerbatimLine;

export const verbatim = (text: string): VerbatimLine => ({ verbatim: text });

/** Join prompt lines with "\n". With `ablated`, each run of builder-owned lines is de-boosted as one
 *  text, so a multi-line protected span stays whole; {@link verbatim} lines pass through untouched.
 *  Without it the output is the plain join, byte for byte. */
export function renderPromptLines(lines: readonly PromptLine[], ablated = false): string {
  if (!ablated) return lines.map((l) => (typeof l === "string" ? l : l.verbatim)).join("\n");
  const out: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length > 0) out.push(deboost(run.join("\n")));
    run = [];
  };
  for (const l of lines) {
    if (typeof l === "string") {
      run.push(l);
    } else {
      flush();
      out.push(l.verbatim);
    }
  }
  flush();
  return out.join("\n");
}
