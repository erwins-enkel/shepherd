import type { BlockReason } from "./blocked";
import type { HoldCode, HoldParams, HoldReason } from "./types";
import type { MergeWaitCode } from "./automerge-core";

// ── blockReasonToHoldCode ─────────────────────────────────────────────────────

/** Map a BlockReason to a HoldCode, matching blockSummary()'s switch in push.ts exactly. */
export function blockReasonToHoldCode(block: BlockReason): HoldCode {
  switch (block.shape) {
    case "menu":
      return "blocked-menu";
    case "yes-no":
      return "blocked-yes-no";
    case "awaiting-input":
      return "blocked-awaiting-input";
    case "stall":
      return "blocked-stall";
    case "quota":
      switch (block.quotaKind) {
        case "rework":
          return "quota-rework";
        case "review":
          return "quota-review";
        case "error":
          return "quota-error";
        case "plan":
          return "quota-plan";
        default:
          return "blocked-generic";
      }
    default:
      return "blocked-generic";
  }
}

// ── renderHold ────────────────────────────────────────────────────────────────

/** Locale-formatted clock time of a window reset, matching push.ts resetTimeLabel. */
function resetTimeLabel(resetAt: number | undefined, locale: "en" | "de"): string | null {
  if (resetAt === undefined) return null;
  return new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(resetAt));
}

/** Short reason per operator-owned merge-train wait code (OPERATOR_HOLD_WAIT_CODES), for the
 *  automerge-held line. Partial: a code outside the set falls back to the generic line. */
type WaitReasons = Partial<Record<MergeWaitCode, string>>;

const WAIT_REASON_EN: WaitReasons = {
  checks_absent: "no CI checks reported for 10 minutes; CI apparently doesn't run for this PR",
  no_ci: "no workflow in this repo runs on pull requests",
  protection_blocked: "branch protection blocks the merge, e.g. a required approval",
  approval_pending: "the Claude Approvals check waits on a human approval",
  critic_error: "the critic returned no verdict",
  merge_backoff: "merging failed repeatedly",
  stacked: "the PR is part of a stack; land it from the Backlog",
  migrations: "the PR touches database migrations; merge it by hand",
  protected_paths: "the PR touches protected paths; sign off its current head",
  signoff: "the PR needs sign-off",
  steward_behind: "the PR is behind its base while PR Steward watches it",
};

const WAIT_REASON_DE: WaitReasons = {
  checks_absent: "seit 10 Minuten keine CI-Checks; CI läuft für diesen PR offenbar nicht",
  no_ci: "in diesem Repo läuft kein Workflow bei Pull Requests",
  protection_blocked: "Branch-Schutz blockiert den Merge, z. B. eine Pflicht-Freigabe",
  approval_pending: "der Claude-Approvals-Check wartet auf eine menschliche Freigabe",
  critic_error: "der Kritiker hat kein Urteil geliefert",
  merge_backoff: "Mergen ist wiederholt fehlgeschlagen",
  stacked: "der PR ist Teil eines Stacks; lande ihn aus dem Backlog",
  migrations: "der PR ändert Datenbank-Migrationen; merge ihn von Hand",
  protected_paths: "der PR ändert geschützte Pfade; gib seinen aktuellen Stand frei",
  signoff: "der PR braucht eine Freigabe",
  steward_behind: "der PR liegt hinter seiner Basis, während PR Steward ihn beobachtet",
};

/** `<lead> (PR #n): <reason>.` — the PR and reason parts drop out when unknown. */
function automergeHeldLine(p: HoldParams, lead: string, reasons: WaitReasons): string {
  const reason = p.waitCode ? reasons[p.waitCode] : undefined;
  const pr = p.pr !== undefined ? ` (PR #${p.pr})` : "";
  return reason ? `${lead}${pr}: ${reason}.` : `${lead}${pr}.`;
}

type CopyMap = Record<HoldCode, (params: HoldParams, locale: "en" | "de") => string>;

const EN: CopyMap = {
  "halted-error": () => "Halted on an error — needs you.",
  "halted-usage": (p, locale) => {
    const time = resetTimeLabel(p.resetAt, locale);
    return time ? `Paused at the usage limit — resumes at ${time}.` : "Paused at the usage limit.";
  },
  "autopilot-paused": (p) =>
    p.question && p.question.trim() ? p.question : "Autopilot paused for your input.",
  "blocked-menu": () => "Waiting on a menu choice.",
  "blocked-yes-no": () => "Waiting on a yes/no.",
  "blocked-awaiting-input": () => "Waiting on your input.",
  "blocked-stall": () => "Quiet — no recent activity; may be stuck.",
  "blocked-generic": () => "Waiting on your input.",
  "quota-rework": () => "Auto-fix hit its limit — open findings still need you.",
  "quota-review": () => "Critic keeps finding issues — auto-review paused.",
  "quota-error": () => "Critic can't review this PR — needs you.",
  "quota-plan": () => "Plan review stuck — keeps requesting changes.",
  "plan-rework": (p) =>
    `Plan review wants changes (round ${p.round ?? "?"}/${p.cap ?? "?"}) — your call.`,
  "plan-question": () => "The plan has questions waiting on your answer.",
  "login-request": (p) =>
    p.host ? `Wants you to log in at ${p.host}.` : "Wants you to log in in the Shared Browser.",
  "gh-permission-request": (p) =>
    `Asks for the GitHub \`${p.permission ?? "workflows"}\` permission to push — grant or deny.`,
  "shared-repo-request": (p) =>
    p.access === "create_issues"
      ? `Asks to create issues in the GitHub repository ${p.repo ?? "?"} — grant or deny.`
      : p.repo
        ? `Asks to read the GitHub repository ${p.repo} — grant or deny.`
        : "Asks to read another GitHub repository — grant or deny.",
  "critic-rework": (p) =>
    p.findings !== undefined
      ? `Critic requested changes (${p.findings} open) — steered back to the agent.`
      : "Critic requested changes — steered back to the agent.",
  "ci-red": (p) => `CI is failing${p.pr !== undefined ? ` on PR #${p.pr}` : ""} — needs a fix.`,
  "pr-conflict": (p) =>
    `${p.pr !== undefined ? `PR #${p.pr} has` : "The PR has"} merge conflicts — CI can't run until it's rebased.`,
  "awaiting-merge": (p) =>
    `Ready and handed to a merger${p.pr !== undefined ? ` (PR #${p.pr})` : ""}.`,
  "train-error": (p) =>
    `Merge train hit an error${p.pr !== undefined ? ` on PR #${p.pr}` : ""} — needs you.`,
  stalled: () => "Quiet — no recent activity; may be stuck.",
  "recap-attention": () => "Recap flagged this for your attention.",
  "misrouted-target": (p) =>
    `This ticket targets ${p.target ?? "another repo"} — its code doesn't belong here. Start it there.`,
  merging: (p) => `In the merge train${p.pr !== undefined ? ` (PR #${p.pr})` : ""}.`,
  "merge-rebasing": (p) => `Rebasing in the merge train (attempt ${p.rebaseCount ?? "?"}).`,
  "ready-merge": (p) =>
    `Ready to merge${p.pr !== undefined ? ` (PR #${p.pr})` : ""} — waiting on you.`,
  "manual-steps": (p) =>
    `${p.steps ?? 1} manual step${(p.steps ?? 1) === 1 ? "" : "s"} to do before merge — ack to proceed.`,
  "automerge-held": (p) => automergeHeldLine(p, "Full auto-merge waits on you", WAIT_REASON_EN),
  "epic-run-stopped": (p) =>
    `Waiting on epic run #${p.epic ?? "?"} — ${p.pr !== undefined ? `PR #${p.pr}` : "the PR"} is ready, but ${p.leadEpic !== undefined ? `epic #${p.leadEpic} is paused` : "the run is stopped"}.`,
};

const DE: CopyMap = {
  "halted-error": () => "Auf einem Fehler gestoppt — braucht dich.",
  "halted-usage": (p, locale) => {
    const time = resetTimeLabel(p.resetAt, locale);
    return time
      ? `Am Nutzungslimit pausiert — wird um ${time} fortgesetzt.`
      : "Am Nutzungslimit pausiert.";
  },
  "autopilot-paused": (p) =>
    p.question && p.question.trim() ? p.question : "Autopilot pausiert für deine Eingabe.",
  "blocked-menu": () => "Wartet auf eine Menüauswahl.",
  "blocked-yes-no": () => "Wartet auf ein Ja/Nein.",
  "blocked-awaiting-input": () => "Wartet auf deine Eingabe.",
  "blocked-stall": () => "Ruhig — keine Aktivität; möglicherweise hängengeblieben.",
  "blocked-generic": () => "Wartet auf deine Eingabe.",
  "quota-rework": () => "Auto-Fix am Limit — offene Punkte brauchen dich.",
  "quota-review": () => "Kritiker findet weiter Probleme — Auto-Review pausiert.",
  "quota-error": () => "Kritiker kann den PR nicht prüfen — braucht dich.",
  "quota-plan": () => "Plan-Review hängt — fordert weiter Änderungen.",
  "plan-rework": (p) =>
    `Plan-Review fordert Änderungen (Runde ${p.round ?? "?"}/${p.cap ?? "?"}) — deine Entscheidung.`,
  "plan-question": () => "Der Plan hat Fragen, die auf deine Antwort warten.",
  "login-request": (p) =>
    p.host
      ? `Bittet dich, dich bei ${p.host} anzumelden.`
      : "Bittet dich, dich im Shared Browser anzumelden.",
  "gh-permission-request": (p) =>
    `Bittet um die GitHub-Berechtigung \`${p.permission ?? "workflows"}\` zum Pushen — erteilen oder ablehnen.`,
  "shared-repo-request": (p) =>
    p.access === "create_issues"
      ? `Möchte Issues im GitHub-Repository ${p.repo ?? "?"} anlegen — erteilen oder ablehnen.`
      : p.repo
        ? `Bittet um Lesezugriff auf das GitHub-Repository ${p.repo} — erteilen oder ablehnen.`
        : "Bittet um Lesezugriff auf ein weiteres GitHub-Repository — erteilen oder ablehnen.",
  "critic-rework": (p) =>
    p.findings !== undefined
      ? `Kritiker fordert Änderungen (${p.findings} offen) — zurück zum Agenten gesteuert.`
      : "Kritiker fordert Änderungen — zurück zum Agenten gesteuert.",
  "ci-red": (p) =>
    `CI schlägt fehl${p.pr !== undefined ? ` bei PR #${p.pr}` : ""} — braucht eine Korrektur.`,
  "pr-conflict": (p) =>
    `${p.pr !== undefined ? `PR #${p.pr} hat` : "Der PR hat"} Merge-Konflikte — CI kann bis zum Rebase nicht laufen.`,
  "awaiting-merge": (p) =>
    `Bereit und an einen Merger übergeben${p.pr !== undefined ? ` (PR #${p.pr})` : ""}.`,
  "train-error": (p) =>
    `Merge-Train hat einen Fehler${p.pr !== undefined ? ` bei PR #${p.pr}` : ""} — braucht dich.`,
  stalled: () => "Ruhig — keine Aktivität; möglicherweise hängengeblieben.",
  "recap-attention": () => "Recap hat dies für deine Aufmerksamkeit markiert.",
  "misrouted-target": (p) =>
    `Dieses Ticket zielt auf ${p.target ?? "ein anderes Repo"} — sein Code gehört nicht hierher. Starte es dort.`,
  merging: (p) => `Im Merge-Train${p.pr !== undefined ? ` (PR #${p.pr})` : ""}.`,
  "merge-rebasing": (p) => `Rebase im Merge-Train (Versuch ${p.rebaseCount ?? "?"}).`,
  "ready-merge": (p) =>
    `Bereit zum Mergen${p.pr !== undefined ? ` (PR #${p.pr})` : ""} — wartet auf dich.`,
  "manual-steps": (p) =>
    `${p.steps ?? 1} manuelle${(p.steps ?? 1) === 1 ? "r" : ""} Schritt${(p.steps ?? 1) === 1 ? "" : "e"} vor dem Mergen — bestätigen zum Fortfahren.`,
  "automerge-held": (p) => automergeHeldLine(p, "Voll-Auto-Merge wartet auf dich", WAIT_REASON_DE),
  "epic-run-stopped": (p) =>
    `Wartet auf Epic-Lauf #${p.epic ?? "?"} — ${p.pr !== undefined ? `PR #${p.pr}` : "der PR"} ist bereit, aber ${p.leadEpic !== undefined ? `Epic #${p.leadEpic} ist pausiert` : "der Lauf ist gestoppt"}.`,
};

/** Server-side localized copy for a hold reason. Locale "de" → German, else English. */
export function renderHold(hold: HoldReason, locale: string): string {
  const map = locale === "de" ? DE : EN;
  const params: HoldParams = hold.params ?? {};
  const fn = map[hold.code];
  return fn(params, locale === "de" ? "de" : "en");
}
