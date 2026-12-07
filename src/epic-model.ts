import { parseEpicBody } from "./epic-parse";
import {
  deriveChildState,
  type Epic,
  type EpicChild,
  type EpicChildElsewhere,
  type EpicChildRemoteSettle,
  type EpicRun,
} from "./epic-core";
import { requirementsFromLabels } from "./drain-placement";
import { epicIntegrationBranch } from "./epic-branch";
import type { SubIssueRef } from "./forge/types";
import type { DeliveryFact, Session } from "./types";
import { sessionIssue } from "./target-repo";

const ACTIVE_LABEL = "shepherd:active"; // mirror src/drain-core.ts

/** The markdown 200-cap / premature-spawn warning assembleEpic emits (resolveMarkdown). Exported so
 *  the epic-diagnosis passthrough filter can de-dupe it against its structured `truncated-open-list`
 *  finding without string-duplication. */
export const MARKDOWN_TRUNCATION_WARNING =
  "markdown epic: open-issue list truncated at 200 — closed-state of children beyond the cap may be wrong (premature-spawn risk); add native sub-issue links to make gating safe";

export interface AssembleSession {
  id: string;
  issueNumber: number | null;
  prNumber: number | null;
}
/** Per-member resolved facts, sourced natively (sub-issues) or from capped listIssues (markdown). */
interface Resolved {
  title: string;
  url: string;
  body: string;
  closed: boolean;
  claimed: boolean;
  labels: string[];
}
export interface AssembleInput {
  repoPath: string;
  run: EpicRun;
  /** `url`: the parent issue's forge URL; absent or empty when the parent couldn't be read. */
  parent: { number: number; title: string; body: string; url?: string };
  /** The parent issue's labels: a label that calls for a capability (`requires-macos`) applies to
   *  every child. Absent = none. */
  parentLabels?: string[];
  /** Children the drain sent to another machine, by issue number (see EpicChild.elsewhere). */
  elsewhere?: ReadonlyMap<number, EpicChildElsewhere>;
  subIssues: SubIssueRef[]; // native: carries closed/labels/body per child
  blockedBy: Map<number, number[]>;
  openIssues: { number: number; title: string; url: string; body: string; labels: string[] }[]; // markdown fallback only (200-capped)
  openIssuesTruncated: boolean; // listIssues() hit the 200 cap
  sessions: AssembleSession[];
  /** Child #s whose PR was squash-merged into the epic integration branch (persisted
   *  by the drain). Satisfies dependencies even though the issue is still open. */
  integrated: Set<number>;
  /** #645 divergence detection inputs (all pure — the drain reads forge/store and passes
   *  them in; assembleEpic does NO I/O). */

  /** The pinned canonical integration-branch name (`epic_run.integrationBranch`). Drives
   *  signals (a)/(b)/(c): a freshly-derived name, a child's recorded merge base, or a stray
   *  host branch is "divergent" iff it differs from this. Null for an incremental epic (#3191),
   *  which has no integration branch — none of the branch warnings apply. */
  persistedBranch: string | null;
  /** Per integrated-child recorded merge base (`epic_integrated.mergedBase`). A child whose
   *  base is non-null and `!== persistedBranch` merged into the WRONG epic branch → warn (b).
   *  Null/absent entries (legacy rows) never fire. */
  integratedBases?: Map<number, string>;
  /** Stray `epic/*` host branches that reference the parent number but are NOT the pinned
   *  branch (computed + throttled in drain.buildEpic). Each surfaces a warning (c). */
  divergentBranches?: string[];
  /** (Task 2) children parked at retire because their PR targets a base other than the pinned
   *  epic branch (`epic_base_mismatch`, read in drain.buildEpic). Each surfaces an actionable,
   *  remedy-naming warning — the epic is BLOCKED until the operator re-targets the PR. */
  baseMismatches?: { childNumber: number; actualBase: string; prNumber: number | null }[];
  /** #2070: stacks this epic lost a middle layer of. GitHub has no reorder or drop-one endpoint, so
   *  the drain dissolved the stack outright; the layers above the lost one keep their branches and
   *  are stuck until an operator acts. Each entry surfaces a BLOCKING warning. */
  stackWedges?: { childNumber: number; stranded: number[] }[];
  /** #3102: children whose PR merged OUT OF BAND into a branch other than the pinned epic branch
   *  (a landed sibling's head, say). Nothing was integrated and the issue stays open, so the epic
   *  cannot complete — each entry surfaces a BLOCKING warning naming the branch it was based on. */
  offEpicMerges?: { childNumber: number; spawnBase: string }[];
  /** #1757: false when the repo's forge cannot create branches (no `ensureBranch` — Gitea, local).
   *  Such an epic runs WITHOUT an integration branch: every child bases on the default branch and
   *  merges straight into it, one at a time (the epic still progresses — a merged child closes its
   *  issue, and done-ness is `integrationMerged || issueClosed` — but there is no atomic epic
   *  landing PR). That degrade used to be a server-side console.warn only; surface it so the
   *  operator can see the epic is not running the way the epic model implies. Undefined/true ⇒ no
   *  warning (GitHub, and every existing caller/test). */
  integrationBranchSupported?: boolean;
}

/** #1757 — see {@link AssembleInput.integrationBranchSupported}. Server-authored epic warning text,
 *  like the other strings in this file (not UI chrome; surfaced verbatim in the epic payload). */
export const NO_INTEGRATION_BRANCH_WARNING =
  "This forge cannot create branches, so this epic is running WITHOUT an integration branch: each child is based on the default branch and merges directly into it (no atomic epic landing PR).";

interface ResolvedGraph {
  order: number[];
  resolved: Map<number, Resolved>;
  edges: Map<number, number[]>;
  warnings: string[];
}

function resolveNative(input: AssembleInput): ResolvedGraph {
  const order = input.subIssues.map((s) => s.number);
  const resolved = new Map<number, Resolved>();
  for (const s of input.subIssues) {
    resolved.set(s.number, {
      title: s.title,
      url: s.url,
      body: s.body,
      closed: s.closed,
      claimed: s.labels.includes(ACTIVE_LABEL),
      labels: s.labels,
    });
  }
  const edges = new Map<number, number[]>(input.blockedBy);
  return { order, resolved, edges, warnings: [] };
}

function resolveMarkdown(input: AssembleInput): ResolvedGraph {
  const parsed = parseEpicBody(input.parent.body);
  const openByNum = new Map(input.openIssues.map((i) => [i.number, i]));
  const resolved = new Map<number, Resolved>();
  for (const n of parsed.members) {
    const o = openByNum.get(n);
    // markdown: a member absent from the (capped) open list is treated closed
    resolved.set(n, {
      title: o?.title ?? `#${n}`,
      url: o?.url ?? "",
      body: o?.body ?? "",
      closed: !o,
      claimed: !!o?.labels.includes(ACTIVE_LABEL),
      labels: o?.labels ?? [],
    });
  }
  const edges = new Map<number, number[]>();
  for (const e of parsed.edges)
    edges.set(e.dependent, [...(edges.get(e.dependent) ?? []), e.blocker]);
  const warnings = input.openIssuesTruncated ? [MARKDOWN_TRUNCATION_WARNING] : [];
  return { order: parsed.order, resolved, edges, warnings };
}

export function assembleEpic(input: AssembleInput): Epic {
  const native = input.subIssues.length > 0;
  const graph = native ? resolveNative(input) : resolveMarkdown(input);
  // Defense-in-depth: children are keyed by number in EpicPanel's {#each}, so a duplicate in
  // `order` (from any source) would throw each_key_duplicate and crash the panel on mount. The
  // markdown parser already dedupes members; this guards the native path (repeated subIssue
  // number) and any future source. First-seen wins; `members`/`done` derive from `order` below.
  const { resolved, edges } = graph;
  const order = [...new Set(graph.order)];
  const warnings = [...graph.warnings];

  const members = new Set(order);
  const done = new Set(
    order.filter((n) => resolved.get(n)?.closed === true || input.integrated.has(n)),
  );
  const sessByIssue = new Map<number, AssembleSession>();
  for (const s of input.sessions) if (s.issueNumber != null) sessByIssue.set(s.issueNumber, s);

  const children: EpicChild[] = order.map((number, idx) => {
    const blockedBy = (edges.get(number) ?? []).filter((b) => {
      if (b === number) {
        warnings.push(`#${number} blocked_by itself — ignored`);
        return false;
      }
      if (!members.has(b)) {
        warnings.push(`#${number} blocked_by #${b} is outside the epic — ignored`);
        return false;
      }
      return true;
    });
    const r = resolved.get(number)!;
    const sess = sessByIssue.get(number) ?? null;
    const requirements = requirementsFromLabels([...(input.parentLabels ?? []), ...r.labels]);
    const elsewhere = sess ? undefined : input.elsewhere?.get(number);
    const child: EpicChild = {
      number,
      title: r.title,
      url: r.url,
      order: idx,
      body: r.body,
      blockedBy,
      state: "blocked",
      sessionId: sess?.id ?? null,
      prNumber: sess?.prNumber ?? null,
      issueClosed: r.closed,
      integrationMerged: input.integrated.has(number),
      claimed: r.claimed,
      ...(requirements.length > 0 && { requirements }),
      ...(elsewhere && { elsewhere }),
    };
    child.state = deriveChildState(child, done);
    return child;
  });

  warnings.push(...divergenceWarnings(input));
  // #1757: forge can't create branches → this epic has no integration branch at all. Explicitly
  // `=== false` so every existing caller (which omits the flag) is unaffected.
  if (input.integrationBranchSupported === false) warnings.push(NO_INTEGRATION_BRANCH_WARNING);

  // Zero-edges legibility signal (#1447): ≥2 ready children and no surviving dependency
  // edges (post-filter, so self-loop / outside-epic edges — already warned above — don't
  // count as ordering) → every open child derives to `ready` and drains in parallel.
  const readyCount = children.filter((c) => c.state === "ready").length;
  const totalEdges = children.reduce((sum, c) => sum + c.blockedBy.length, 0);
  const noDependencyEdges = readyCount >= 2 && totalEdges === 0;

  return {
    repoPath: input.repoPath,
    parentIssueNumber: input.parent.number,
    parentTitle: input.parent.title,
    ...(input.parent.url ? { parentUrl: input.parent.url } : {}),
    source: native ? "native" : "markdown",
    children,
    warnings,
    noDependencyEdges,
    run: input.run,
  };
}

/** #645 epic-branch divergence warnings (pure — the drain reads forge/store and passes the inputs
 *  in). (a) live title now derives a different canonical name than the pinned branch; (b) an
 *  integrated child squash-merged into a non-pinned base; (c) a stray host `epic/*` ref references
 *  this epic; (Task 2) a child parked at retire because its PR targets the wrong base — the warning
 *  names the exact remedy (`gh pr edit … --base <pinned>`) and the epic is blocked until fixed. */
function divergenceWarnings(input: AssembleInput): string[] {
  const out: string[] = [];
  const pinned = input.persistedBranch;
  if (pinned == null) return out;
  // (a) title drift
  const canonical = epicIntegrationBranch(input.parent.number, input.parent.title);
  if (canonical !== pinned) {
    out.push(
      `epic branch pinned to \`${pinned}\`; current title derives \`${canonical}\` (title edited — children stay on the pinned branch)`,
    );
  }
  // (b) integrated-child drift
  for (const [n, base] of input.integratedBases ?? []) {
    if (base && base !== pinned) {
      out.push(`child #${n} merged into \`${base}\`, not the pinned \`${pinned}\``);
    }
  }
  // (c) host-branch drift
  for (const b of input.divergentBranches ?? []) {
    out.push(
      `divergent epic branch \`${b}\` references epic #${input.parent.number} but is not the pinned \`${pinned}\``,
    );
  }
  // (#2070) mid-stack loss, and the children it stranded.
  const wedges = input.stackWedges ?? [];
  const stranded = new Set(wedges.flatMap((w) => w.stranded));
  out.push(...wedges.map((w) => stackWedgeWarning(w, pinned)));
  // (#3102) a child's PR merged somewhere its work never reaches the epic.
  out.push(...(input.offEpicMerges ?? []).map((o) => offEpicMergeWarning(o, pinned)));
  // (Task 2) base-mismatch. A stranded child ALSO trips the base gate (its session was spawned on a
  // branch that is no longer part of any stack), but the generic remedy is wrong for it — see
  // stackWedgeWarning — so the wedge warning replaces it rather than sitting next to it.
  out.push(
    ...(input.baseMismatches ?? [])
      .filter((mm) => !stranded.has(mm.childNumber))
      .map((mm) => baseMismatchWarning(mm, pinned)),
  );
  return out;
}

/** (#2070) One blocking mid-stack-loss warning.
 *
 *  The remedy deliberately does NOT say "re-target the PR": Shepherd decides an epic child's merge
 *  base from the SESSION's spawn base, which is not updated after create (unless its spawn branch
 *  itself landed — #3102) — so `gh pr edit --base` leaves the child just as un-retirable as before. The two things that do restore progress are
 *  abandoning the stranded children (each re-spawns onto the pinned branch) and merging their PRs
 *  by hand onto the pinned branch, which the merge-teardown path records as an integration. */
function stackWedgeWarning(w: { childNumber: number; stranded: number[] }, pinned: string): string {
  const one = w.stranded.length === 1;
  const list = w.stranded.length ? `#${w.stranded.join(", #")}` : "the other layers";
  return `stacked child #${w.childNumber} lost its pull request, so the whole stack was dissolved (GitHub cannot drop one layer) — ${list} ${one ? "is" : "are"} left on a sibling's branch that will never land; abandon ${one ? "it" : "them"} to re-spawn on \`${pinned}\`, or merge ${one ? "its PR" : "their PRs"} onto \`${pinned}\` yourself — epic blocked until fixed`;
}

/** (#3102) One blocking off-epic-merge warning. Re-targeting cannot help any more — the PR is
 *  merged — so the remedy is landing the work on the epic branch by hand. */
function offEpicMergeWarning(
  o: { childNumber: number; spawnBase: string },
  pinned: string,
): string {
  return `child #${o.childNumber}'s PR merged outside the epic branch \`${pinned}\` (its session was based on \`${o.spawnBase}\`) — its work never reached the epic; land it on \`${pinned}\` yourself, then close #${o.childNumber} — epic blocked until fixed`;
}

/** (Task 2) One actionable base-mismatch warning: names the wrong base + the exact `gh pr edit`
 *  remedy (omitted when the PR number is unknown) and that the epic is blocked until re-targeted. */
function baseMismatchWarning(
  mm: { childNumber: number; actualBase: string; prNumber: number | null },
  pinned: string,
): string {
  const pr = mm.prNumber != null ? ` #${mm.prNumber}` : "";
  const edit =
    mm.prNumber != null ? ` — re-target it (gh pr edit ${mm.prNumber} --base ${pinned})` : "";
  const target = mm.actualBase ? `targets \`${mm.actualBase}\`` : "targets an unknown base";
  return `child #${mm.childNumber} PR${pr} ${target}, not the epic branch \`${pinned}\`${edit} — epic blocked until fixed`;
}

/** For each unfinished child without live work, select its latest archived session before
 *  consulting delivery or forge data. A replacement session supersedes its predecessor's PR. */
export function archivedReviewSessions(
  epic: Epic,
  sessions: readonly Session[],
): Map<number, Session> {
  const eligible = new Set(
    epic.children
      .filter((c) => !c.issueClosed && !c.integrationMerged && !c.sessionId && !c.elsewhere)
      .map((c) => c.number),
  );
  const newest = new Map<number, Session>();
  for (const session of sessions) {
    const issue = sessionIssue(session);
    if (issue?.repoPath !== epic.repoPath || !eligible.has(issue.number)) continue;
    if (session.status !== "archived") {
      eligible.delete(issue.number);
      newest.delete(issue.number);
      continue;
    }
    const previous = newest.get(issue.number);
    if (
      !previous ||
      session.createdAt > previous.createdAt ||
      (session.createdAt === previous.createdAt &&
        session.desig.localeCompare(previous.desig, "en", { numeric: true }) > 0)
    ) {
      newest.set(issue.number, session);
    }
  }
  return newest;
}

/** #3423: attach {@link EpicChild.retiredPrNumber} — for a session-less `in-review` child, the PR of
 *  its newest session the drain retired (`retiredSessions`: ids archived with reason "drain") whose
 *  delivery fact records a PR and no merge. Pure; children it doesn't apply to are untouched. */
export function withRetiredPrs(
  epic: Epic,
  retiredSessions: ReadonlySet<string>,
  facts: DeliveryFact[],
): Epic {
  const newest = new Map<number, DeliveryFact>();
  for (const f of facts) {
    if (f.issueNumber == null || f.prNumber == null || f.mergedAt != null) continue;
    if (!retiredSessions.has(f.sessionId)) continue;
    const seen = newest.get(f.issueNumber);
    if (!seen || f.createdAt > seen.createdAt) newest.set(f.issueNumber, f);
  }
  if (newest.size === 0) return epic;
  const children = epic.children.map((c) => {
    const pr = newest.get(c.number)?.prNumber;
    return c.state === "in-review" && c.sessionId == null && pr != null
      ? { ...c, retiredPrNumber: pr }
      : c;
  });
  return { ...epic, children };
}

/** #3016: attach {@link EpicChild.integratedPrNumber} from the epic's integration records and
 *  {@link EpicChild.remoteSettle} for an integrated child whose session on another machine is still
 *  to settle. Pure; children without either are untouched. */
export function withIntegrationFacts(
  epic: Epic,
  integrated: readonly { childNumber: number; prNumber: number | null }[],
  remoteSettle: ReadonlyMap<number, EpicChildRemoteSettle>,
): Epic {
  if (integrated.length === 0) return epic;
  const prs = new Map(integrated.map((d) => [d.childNumber, d.prNumber]));
  const children = epic.children.map((c) => {
    if (!prs.has(c.number)) return c;
    const settle = remoteSettle.get(c.number);
    return {
      ...c,
      integratedPrNumber: prs.get(c.number)!,
      ...(settle && { remoteSettle: settle }),
    };
  });
  return { ...epic, children };
}
