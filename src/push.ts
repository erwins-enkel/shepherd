import * as webpush from "web-push";
import { createHash } from "node:crypto";
import { config } from "./config";
import type { SessionStore, PushSubInput, StoredPushSub } from "./store";
import type { EventHub } from "./events";
import type { BlockReason } from "./blocked";
import type { ChecksState, GitState } from "./forge/types";
import { blockReasonToHoldCode, renderHold } from "./hold";
import { isOperatorAssistant } from "./operator-assistant-core";
import { isShelved } from "./shelve";
import { isDeadToken, parseApnsEndpoint, type ApnsSender } from "./apns";
import { instanceId } from "./remote-instances/identity";
import type { HoldReason, Session } from "./types";

/** Sessions parked for the operator's next command or blocked on their reaction. Shelved
 *  sessions are out of play and never count, and neither does a clean terminal: a bare shell
 *  sits idle from creation without waiting on anyone. */
export function awaitingOperatorCount(
  sessions: readonly Pick<Session, "status" | "shelved" | "terminal">[],
): number {
  return sessions.filter(
    (s) => !isShelved(s) && s.terminal !== true && (s.status === "blocked" || s.status === "idle"),
  ).length;
}

export interface PushPayload {
  title: string;
  body: string;
  sessionId: string;
  kind:
    | "blocked"
    | "done"
    | "review"
    | "ci"
    | "review-human"
    | "autopilot"
    | "autopilot-done"
    | "merge_attention"
    | "usage_limit"
    | "extra_credits"
    | "manual_steps"
    | "ready"
    | "backup_stale"
    | "onboarding_stale"
    | "landing_conflict"
    | "epic_base_conflict"
    | "judge_ceiling"
    | "login_request"
    | "bootstrap_next"
    | "steering_report"
    | "automerge_held"
    // Settings → Notifications "send test message" (#2696); never produced by notify().
    | "test";
  tag: string;
  /** The server whose session this is (`GET /api/instance` there): this one's own for a local
   *  session, a connected machine's for one relayed from it (#3058). The app opens the session in
   *  that server's connection. */
  instanceId: string;
  badge?: number;
}

/** User-facing notification categories — coarser than the internal kinds. */
type PushCategory = "agent" | "reviews" | "ci";

/** Maps each internal kind to the category a device toggles. Single source of truth. */
const KIND_CATEGORY: Record<NotifyInput["kind"], PushCategory> = {
  blocked: "agent",
  done: "agent",
  autopilot: "agent",
  "autopilot-done": "agent",
  review: "reviews",
  "review-human": "reviews",
  ci: "ci",
  merge_attention: "ci",
  usage_limit: "agent",
  extra_credits: "agent",
  manual_steps: "ci",
  ready: "agent",
  // Host-global operational alert; ride the "agent" toggle like usage_limit/extra_credits.
  backup_stale: "agent",
  // Same shape as backup_stale: a host-global operational alert.
  onboarding_stale: "agent",
  // Epic-global merge/land attention; ride the "ci" toggle like merge_attention/manual_steps.
  landing_conflict: "ci",
  // #3101: a running epic's integration branch can't follow the default branch; same toggle.
  epic_base_conflict: "ci",
  // Host-global spend alert (#2369); rides the "agent" toggle like usage_limit/extra_credits.
  judge_ceiling: "agent",
  // An agent waiting on the operator's Handoff Login (#2882) — a needs-you, like blocked.
  login_request: "agent",
  // A bootstrap phase advanced (#3112): the next attended session is the operator's to start.
  bootstrap_next: "agent",
  // Host-global weekly digest (#4176); rides the "agent" toggle like the other host alerts.
  steering_report: "agent",
  // #3832: the merge train holds a full-auto PR on a code only the operator clears.
  automerge_held: "ci",
};

/** A notification described by intent, not text — localized per device at send time. */
export interface NotifyInput {
  kind:
    | "blocked"
    | "done"
    | "review"
    | "ci"
    | "review-human"
    | "autopilot"
    | "autopilot-done"
    | "merge_attention"
    | "usage_limit"
    | "extra_credits"
    | "manual_steps"
    | "ready"
    | "backup_stale"
    | "onboarding_stale"
    | "landing_conflict"
    | "epic_base_conflict"
    | "judge_ceiling"
    | "login_request"
    | "bootstrap_next"
    | "steering_report"
    | "automerge_held";
  sessionId: string;
  tag: string;
  name: string;
  reason?: BlockReason;
  /** For kind "review": which critic verdict, selecting the body copy. */
  decision?: "changes_requested" | "commented";
  /** For kind "ci": the new rollup state, selecting the body copy. */
  ciState?: ChecksState;
  /** For kind "review-human": the human review state, selecting the body copy. */
  reviewState?: "approved" | "changes_requested" | "commented";
  /** For kind "autopilot"/"autopilot-done": the classifier's hand-back summary (verbatim). */
  summary?: string;
  /** For kind "merge_attention": the automerge state ("merge_error" | "rebase_cap"). */
  mergeState?: "merge_error" | "rebase_cap";
  /** For kind "merge_attention": the desig of the session that needs attention. */
  desig?: string;
  /** For kind "usage_limit": which window crossed the threshold (default "5h"). */
  window?: "5h" | "week";
  /** For kind "usage_limit": percent of the window already used. */
  pct?: number;
  /** For kind "usage_limit": epoch ms when the window resets. */
  resetAt?: number;
  /** For kind "extra_credits": paid extra-credit overage spent this window. */
  creditSpent?: number;
  /** For kind "extra_credits": the extra-credit cap for this window. */
  creditCap?: number;
  /** For kind "extra_credits": currency symbol/prefix for the amounts. */
  currency?: string;
  /** For kinds "backup_stale" / "onboarding_stale": whole hours since the newest
   *  snapshot / completed run (for the body copy). For "landing_conflict": set only on a stale
   *  re-escalation (#1841) — whole hours the conflict pause has stood unresolved. */
  staleHours?: number;
  /** For kinds "landing_conflict"/"epic_base_conflict": the epic's parent issue number. */
  epicNumber?: number;
  /** For kind "landing_conflict": the epic's landing PR number (subject of the body). */
  landingPr?: number;
  /** For kind "judge_ceiling": USD spent today, and the ceiling that stopped further calls. */
  judgeSpentUsd?: number;
  judgeCeilingUsd?: number;
  /** For kind "login_request": host of the page to log in on, and the agent's one-line reason. */
  loginHost?: string;
  loginReason?: string;
  /** For kind "bootstrap_next": the repo's new bootstrap phase (3, 4 or 5). `name` = the repo. */
  bootstrapPhase?: number;
  /** For kind "steering_report": the report's headline finding (LLM-written, capped here), and
   *  how many sessions it read (the fallback body when there is no finding). */
  headline?: string;
  sessionsReviewed?: number;
  /** For kind "automerge_held": the session's hold, rendered as the body (#3832). */
  hold?: HoldReason;
  /** Overrides the cooldown key (default `${kind}:${sessionId}`, or `${kind}:${instanceId}:${sessionId}`
   *  for a relayed session). */
  cooldownKey?: string;
  /** Set when the session belongs to a connected machine (#3058): that machine's instance ID. Such
   *  a notification only reaches devices that want relayed ones and are not registered with that
   *  machine themselves. Absent for this server's own notifications. */
  instanceId?: string;
  /** The connected machine's display name, put in front of the session name in the title. */
  hostName?: string;
}

export type SendResult = { statusCode?: number };
export type SendFn = (sub: PushSubInput, payload: string) => Promise<SendResult>;
type GenKeys = () => { publicKey: string; privateKey: string };

/** Kinds that are allowed through even when reducedPushMode is on. */
const REDUCED_ALLOWED = new Set<NotifyInput["kind"]>([
  "ready",
  "usage_limit",
  "extra_credits",
  "backup_stale",
  "onboarding_stale",
]);

/** High urgency: a sleeping Android phone holds normal messages back until it next wakes up. */
const defaultSend: SendFn = (sub, payload) =>
  webpush.sendNotification(sub as webpush.PushSubscription, payload, {
    urgency: "high",
  }) as Promise<SendResult>;

// Notification copy lives server-side (the UI's Paraglide catalog isn't reachable
// from the server package). Keep EN+DE in sync with ui/messages by hand — it's a
// handful of strings. Locale comes from the subscribing device (push_subscriptions.locale).
type NotifyLocale = "en" | "de";
const NOTIFY_TEXT = {
  en: {
    doneTitle: (name: string) => `${name} — waiting`,
    doneBody: "Agent finished its turn.",
    blockedTitle: (name: string) => `${name} — needs you`,
    other: "Waiting on your input.",
    reviewTitle: (name: string) => `${name} — review`,
    reviewBody: "Critic requested changes on the PR.",
    reviewCommentBody: "Critic left a comment on the PR.",
    ciTitle: (name: string) => `${name} — CI`,
    ciPending: "CI running.",
    ciSuccess: "CI passed.",
    ciFailure: "CI failed.",
    humanReviewTitle: (name: string) => `${name} — review`,
    humanApproved: "A reviewer approved your PR.",
    humanChanges: "A reviewer requested changes.",
    humanCommented: "A reviewer left a comment.",
    autopilotTitle: (name: string) => `${name} — needs you`,
    autopilotFallback: "Autopilot paused for your input.",
    autopilotDoneTitle: (name: string) => `${name} — complete`,
    autopilotDoneFallback: "Autopilot finished — task complete, nothing to open as a PR.",
    mergeErrorTitle: "Merge failed",
    mergeErrorBody: (desig: string) => `${desig}: the merge train needs your help`,
    rebaseCapTitle: "Rebase limit reached",
    rebaseCapBody: (desig: string) => `${desig}: too many rebase attempts — over to you`,
    usageLimitTitle: (pct: number) => `5-hour limit at ${pct}%`,
    usageLimitBody: (time: string | null) =>
      time ? `Approaching the usage cap — resets at ${time}.` : "Approaching the usage cap.",
    usageLimitWeekTitle: (pct: number) => `Weekly limit at ${pct}%`,
    usageLimitWeekBody: (day: string | null) =>
      day ? `Approaching the weekly cap — resets ${day}.` : "Approaching the weekly cap.",
    extraCreditsTitle: "Extra credits in use",
    extraCreditsBody: (amount: string) => `Now spending paid extra usage — ${amount} this period.`,
    readyTitle: (name: string) => `${name} — your turn`,
    readyBody: "Waiting on you for 5s — your turn.",
    manualStepsTitle: (name: string) => `${name} — manual steps`,
    manualStepsBody: "Ready to merge, but held until you ack the manual steps it needs.",
    autoMergeHeldTitle: (name: string) => `${name} — merge waits on you`,
    backupStaleTitle: "Backups stale",
    backupStaleBody: (h: number | null) =>
      h !== null
        ? `No successful DB backup in ~${h}h — the backup timer may be failing.`
        : "No successful DB backup yet — the backup timer may be failing.",
    onboardingStaleTitle: "Onboarding harness stale",
    onboardingStaleBody: (h: number | null) =>
      h !== null
        ? `No onboarding harness run in ~${h}h — the nightly may not be running.`
        : "The onboarding harness has never completed a run — the nightly may not be running.",
    landingConflictTitle: "Landing needs rework",
    landingConflictBody: (epic: number, pr: number | null) =>
      pr !== null
        ? `Epic #${epic}'s landing PR #${pr} has a conflict with the default branch — over to you.`
        : `Epic #${epic}'s landing PR has a conflict with the default branch — over to you.`,
    landingConflictStaleBody: (epic: number, pr: number | null, h: number) =>
      pr !== null
        ? `Epic #${epic}'s landing PR #${pr} is still conflicted after ~${h}h — over to you.`
        : `Epic #${epic}'s landing PR is still conflicted after ~${h}h — over to you.`,
    epicBaseConflictTitle: "Epic base needs rework",
    epicBaseConflictBody: (epic: number) =>
      `Epic #${epic}'s integration branch conflicts with the default branch — no new children start until it is resolved.`,
    judgeCeilingTitle: "Judge daily limit reached",
    judgeCeilingBody: (spent: string, ceiling: string) =>
      `The stop classifier spent ${spent} of its ${ceiling} daily limit and is back on the agent spawn. Nothing is blocked.`,
    bootstrapNextTitle: (repo: string) => `${repo} — next bootstrap step`,
    bootstrapNextBody: (phase: number) =>
      phase === 3
        ? "The scaffold landed. Start the P3 gap sweep from the Backlog."
        : phase === 4
          ? "The decisions landed. Draft the backlog epic (P4) from the Backlog."
          : "The backlog exists. Readiness now checks the exit — see the Backlog.",
    loginRequestTitle: (name: string) => `${name} — log in for it`,
    loginRequestBody: (host: string, reason: string) =>
      host
        ? `Log in at ${host} in the Shared Browser: ${reason}`
        : `Log in in the Shared Browser: ${reason}`,
    steeringReportTitle: "Weekly steering report ready",
    steeringReportFallback: (n: number) =>
      `Reviewed ${n} ${n === 1 ? "session" : "sessions"} — open Usage → Steering.`,
    testTitle: "Shepherd test message",
    testBody: "Push notifications reach this device.",
    onHost: (host: string, name: string) => `${host} · ${name}`,
  },
  de: {
    doneTitle: (name: string) => `${name} — wartet`,
    doneBody: "Agent hat seinen Zug beendet.",
    blockedTitle: (name: string) => `${name} — braucht dich`,
    other: "Wartet auf deine Eingabe.",
    reviewTitle: (name: string) => `${name} — Review`,
    reviewBody: "Kritiker fordert Änderungen am PR an.",
    reviewCommentBody: "Kritiker hat den PR kommentiert.",
    ciTitle: (name: string) => `${name} — CI`,
    ciPending: "CI läuft.",
    ciSuccess: "CI bestanden.",
    ciFailure: "CI fehlgeschlagen.",
    humanReviewTitle: (name: string) => `${name} — Review`,
    humanApproved: "Ein Reviewer hat deinen PR genehmigt.",
    humanChanges: "Ein Reviewer fordert Änderungen an.",
    humanCommented: "Ein Reviewer hat einen Kommentar hinterlassen.",
    autopilotTitle: (name: string) => `${name} — braucht dich`,
    autopilotFallback: "Autopilot pausiert für deine Eingabe.",
    autopilotDoneTitle: (name: string) => `${name} — fertig`,
    autopilotDoneFallback: "Autopilot fertig — Aufgabe erledigt, kein PR zu öffnen.",
    mergeErrorTitle: "Merge fehlgeschlagen",
    mergeErrorBody: (desig: string) => `${desig}: der Merge-Train braucht deine Hilfe`,
    rebaseCapTitle: "Rebase-Limit erreicht",
    rebaseCapBody: (desig: string) => `${desig}: zu viele Rebase-Versuche — du bist dran`,
    usageLimitTitle: (pct: number) => `5-Stunden-Limit bei ${pct} %`,
    usageLimitBody: (time: string | null) =>
      time ? `Limit fast erreicht — Reset um ${time}.` : "Limit fast erreicht.",
    usageLimitWeekTitle: (pct: number) => `Wochenlimit bei ${pct} %`,
    usageLimitWeekBody: (day: string | null) =>
      day ? `Wochenlimit fast erreicht — Reset ${day}.` : "Wochenlimit fast erreicht.",
    extraCreditsTitle: "Zusatzguthaben aktiv",
    extraCreditsBody: (amount: string) =>
      `Kostenpflichtige Zusatznutzung läuft — ${amount} in diesem Zeitraum.`,
    readyTitle: (name: string) => `${name} — du bist dran`,
    readyBody: "Wartet seit 5s auf dich — du bist dran.",
    manualStepsTitle: (name: string) => `${name} — manuelle Schritte`,
    manualStepsBody:
      "Bereit zum Mergen, aber zurückgehalten, bis du die manuellen Schritte bestätigst.",
    autoMergeHeldTitle: (name: string) => `${name} — Merge wartet auf dich`,
    backupStaleTitle: "Backups veraltet",
    backupStaleBody: (h: number | null) =>
      h !== null
        ? `Seit ~${h}h kein erfolgreiches DB-Backup — der Backup-Timer könnte fehlschlagen.`
        : "Noch kein erfolgreiches DB-Backup — der Backup-Timer könnte fehlschlagen.",
    onboardingStaleTitle: "Onboarding-Harness veraltet",
    onboardingStaleBody: (h: number | null) =>
      h !== null
        ? `Seit ~${h}h kein Onboarding-Harness-Lauf — der nächtliche Job läuft womöglich nicht.`
        : "Der Onboarding-Harness hat noch nie einen Lauf abgeschlossen — der nächtliche Job läuft womöglich nicht.",
    landingConflictTitle: "Landing braucht Überarbeitung",
    landingConflictBody: (epic: number, pr: number | null) =>
      pr !== null
        ? `Der Landing-PR #${pr} von Epic #${epic} hat einen Konflikt mit dem Standard-Branch — du bist dran.`
        : `Der Landing-PR von Epic #${epic} hat einen Konflikt mit dem Standard-Branch — du bist dran.`,
    landingConflictStaleBody: (epic: number, pr: number | null, h: number) =>
      pr !== null
        ? `Der Landing-PR #${pr} von Epic #${epic} hat seit ~${h}h einen ungelösten Konflikt — du bist dran.`
        : `Der Landing-PR von Epic #${epic} hat seit ~${h}h einen ungelösten Konflikt — du bist dran.`,
    epicBaseConflictTitle: "Epic-Basis braucht Überarbeitung",
    epicBaseConflictBody: (epic: number) =>
      `Der Integrationsbranch von Epic #${epic} hat einen Konflikt mit dem Standard-Branch — bis zur Lösung starten keine neuen Kinder.`,
    judgeCeilingTitle: "Judge-Tageslimit erreicht",
    judgeCeilingBody: (spent: string, ceiling: string) =>
      `Der Stop-Klassifikator hat ${spent} von ${ceiling} Tagesbudget verbraucht und läuft wieder über den Agent-Spawn. Es ist nichts blockiert.`,
    bootstrapNextTitle: (repo: string) => `${repo} — nächster Bootstrap-Schritt`,
    bootstrapNextBody: (phase: number) =>
      phase === 3
        ? "Das Gerüst ist gemergt. Starte den P3-Lückenabgleich im Backlog."
        : phase === 4
          ? "Die Entscheidungen sind gemergt. Entwirf das Backlog-Epic (P4) im Backlog."
          : "Das Backlog steht. Readiness prüft jetzt den Abschluss — siehe Backlog.",
    loginRequestTitle: (name: string) => `${name} — Anmeldung nötig`,
    loginRequestBody: (host: string, reason: string) =>
      host
        ? `Melde dich im Shared Browser bei ${host} an: ${reason}`
        : `Melde dich im Shared Browser an: ${reason}`,
    steeringReportTitle: "Wöchentlicher Steuerungsbericht bereit",
    steeringReportFallback: (n: number) =>
      `${n} ${n === 1 ? "Sitzung" : "Sitzungen"} ausgewertet — öffne Nutzung → Steuerung.`,
    testTitle: "Shepherd-Testnachricht",
    testBody: "Push-Benachrichtigungen erreichen dieses Gerät.",
    onHost: (host: string, name: string) => `${host} · ${name}`,
  },
} as const;

type NotifyText = (typeof NOTIFY_TEXT)[NotifyLocale];

function asLocale(l: string | undefined): NotifyLocale {
  return l === "de" ? "de" : "en";
}

/** CI notification body for a rollup state (anything but success/failure reads as running). */
function ciBody(t: NotifyText, state: NotifyInput["ciState"]): string {
  if (state === "success") return t.ciSuccess;
  if (state === "failure") return t.ciFailure;
  return t.ciPending;
}

/** Human-review body for a review state (default: changes-requested copy). */
function humanReviewBody(t: NotifyText, state: NotifyInput["reviewState"]): string {
  if (state === "approved") return t.humanApproved;
  if (state === "commented") return t.humanCommented;
  return t.humanChanges;
}

/** Short human line describing why an agent is blocked, for the notification body. */
export function blockSummary(reason: BlockReason, locale: string = "en"): string {
  return renderHold({ code: blockReasonToHoldCode(reason) }, locale);
}

/** Autopilot body: the agent's summary when present, else the locale fallback line. */
function autopilotBody(summary: string | undefined, fallback: string): string {
  return summary && summary.trim() ? summary : fallback;
}

/** Host-global staleness title/body — a timer that should have run and did not.
 *  Both kinds carry the same shape (one age in whole hours, `null` when the thing
 *  has never once succeeded), so they share an arm rather than duplicating it. */
function stalenessParts(t: NotifyText, input: NotifyInput): { title: string; body: string } {
  const hours = input.staleHours ?? null;
  return input.kind === "onboarding_stale"
    ? { title: t.onboardingStaleTitle, body: t.onboardingStaleBody(hours) }
    : { title: t.backupStaleTitle, body: t.backupStaleBody(hours) };
}

/** Cap on the steering headline in a push body: a banner shows a line or two, not a paragraph. */
export const STEERING_HEADLINE_PUSH_CHARS = 160;

/** Weekly steering digest: the headline finding, else how many sessions the report read. */
function steeringReportParts(t: NotifyText, input: NotifyInput): { title: string; body: string } {
  const headline = input.headline?.trim();
  const body = headline
    ? headline.length > STEERING_HEADLINE_PUSH_CHARS
      ? `${headline.slice(0, STEERING_HEADLINE_PUSH_CHARS - 1).trimEnd()}…`
      : headline
    : t.steeringReportFallback(input.sessionsReviewed ?? 0);
  return { title: t.steeringReportTitle, body };
}

/** Merge-attention title/body: rebase-cap copy when capped, else the generic merge-error copy. */
function mergeAttentionParts(t: NotifyText, input: NotifyInput): { title: string; body: string } {
  const desig = input.desig ?? input.name;
  if (input.mergeState === "rebase_cap") {
    return { title: t.rebaseCapTitle, body: t.rebaseCapBody(desig) };
  }
  return { title: t.mergeErrorTitle, body: t.mergeErrorBody(desig) };
}

/** Landing-conflict title/body: the epic + landing-PR numbers the operator must rework. */
function landingConflictParts(t: NotifyText, input: NotifyInput): { title: string; body: string } {
  return {
    title: t.landingConflictTitle,
    body:
      input.staleHours !== undefined
        ? t.landingConflictStaleBody(
            input.epicNumber ?? 0,
            input.landingPr ?? null,
            input.staleHours,
          )
        : t.landingConflictBody(input.epicNumber ?? 0, input.landingPr ?? null),
  };
}

/** Judge daily-ceiling title/body. Four decimals: the amounts are fractions of a cent, and
 *  `toFixed(2)` would render both the spend and a small ceiling as "$0.00". */
function judgeCeilingParts(t: NotifyText, input: NotifyInput): { title: string; body: string } {
  const usd = (n: number): string => `$${n.toFixed(4)}`;
  return {
    title: t.judgeCeilingTitle,
    body: t.judgeCeilingBody(usd(input.judgeSpentUsd ?? 0), usd(input.judgeCeilingUsd ?? 0)),
  };
}

/** Extra-credits body: the spent/cap amount formatted with the optional currency prefix. */
function extraCreditsBody(t: NotifyText, input: NotifyInput): string {
  const cur = input.currency ?? "";
  const amount = `${cur}${(input.creditSpent ?? 0).toFixed(2)} / ${cur}${(input.creditCap ?? 0).toFixed(2)}`;
  return t.extraCreditsBody(amount);
}

/** Locale-formatted clock time of a window reset, or null without an anchor. */
function resetTimeLabel(resetAt: number | undefined, locale: NotifyLocale): string | null {
  if (resetAt === undefined) return null;
  return new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(resetAt));
}

/** Weekday + clock time of a reset days away ("Tue 9:30 PM"), or null without an anchor. */
function resetDayLabel(resetAt: number | undefined, locale: NotifyLocale): string | null {
  if (resetAt === undefined) return null;
  return new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(resetAt));
}

/** Usage-warning title/body: the weekly window resets days away, so its label names the day. */
function usageLimitParts(t: NotifyText, input: NotifyInput, locale: NotifyLocale) {
  const pct = input.pct ?? 0;
  if (input.window === "week") {
    return {
      title: t.usageLimitWeekTitle(pct),
      body: t.usageLimitWeekBody(resetDayLabel(input.resetAt, locale)),
    };
  }
  return {
    title: t.usageLimitTitle(pct),
    body: t.usageLimitBody(resetTimeLabel(input.resetAt, locale)),
  };
}

/**
 * Kinds whose whole payload is `{title, body}` built from the input by one helper. Collected into a
 * lookup rather than left as seven identical `case` arms — the arms carried no information beyond
 * "call this function", and each new one pushed {@link buildPayload} further past the complexity
 * gate. A kind belongs here as soon as its arm is exactly `{...base, ...somethingParts(t, input)}`.
 */
const PARTS_BY_KIND: Partial<
  Record<
    NotifyInput["kind"],
    (t: NotifyText, input: NotifyInput, locale: NotifyLocale) => { title: string; body: string }
  >
> = {
  merge_attention: mergeAttentionParts,
  backup_stale: stalenessParts,
  onboarding_stale: stalenessParts,
  landing_conflict: landingConflictParts,
  epic_base_conflict: (t, input) => ({
    title: t.epicBaseConflictTitle,
    body: t.epicBaseConflictBody(input.epicNumber ?? 0),
  }),
  judge_ceiling: judgeCeilingParts,
  bootstrap_next: (t, input) => ({
    title: t.bootstrapNextTitle(input.name),
    body: t.bootstrapNextBody(input.bootstrapPhase ?? 0),
  }),
  steering_report: steeringReportParts,
  automerge_held: (t, input, locale) => ({
    title: t.autoMergeHeldTitle(input.name),
    body: renderHold(input.hold ?? { code: "automerge-held" }, locale),
  }),
  login_request: (t, input) => ({
    title: t.loginRequestTitle(input.name),
    body: t.loginRequestBody(input.loginHost ?? "", input.loginReason ?? ""),
  }),
};

/** Build the device-facing payload for a notification in the subscriber's locale. `instanceId` is
 *  the input's; {@link PushService.notify} always sets it before delivery. */
export function buildPayload(input: NotifyInput, locale: string): PushPayload {
  const t = NOTIFY_TEXT[asLocale(locale)];
  // A connected machine's session (#3058) is named with its machine, as the herd shows it.
  if (input.hostName) input = { ...input, name: t.onHost(input.hostName, input.name) };
  const base = {
    sessionId: input.sessionId,
    kind: input.kind,
    tag: input.tag,
    instanceId: input.instanceId ?? "",
  };
  const parts = PARTS_BY_KIND[input.kind];
  if (parts) return { ...base, ...parts(t, input, asLocale(locale)) };
  switch (input.kind) {
    case "done":
      return { ...base, title: t.doneTitle(input.name), body: t.doneBody };
    case "review":
      return {
        ...base,
        title: t.reviewTitle(input.name),
        body: input.decision === "commented" ? t.reviewCommentBody : t.reviewBody,
      };
    case "ci":
      return { ...base, title: t.ciTitle(input.name), body: ciBody(t, input.ciState) };
    case "review-human":
      return {
        ...base,
        title: t.humanReviewTitle(input.name),
        body: humanReviewBody(t, input.reviewState),
      };
    case "autopilot":
      return {
        ...base,
        title: t.autopilotTitle(input.name),
        body: autopilotBody(input.summary, t.autopilotFallback),
      };
    case "autopilot-done":
      return {
        ...base,
        title: t.autopilotDoneTitle(input.name),
        body: autopilotBody(input.summary, t.autopilotDoneFallback),
      };
    case "usage_limit":
      return { ...base, ...usageLimitParts(t, input, asLocale(locale)) };
    case "extra_credits":
      return { ...base, title: t.extraCreditsTitle, body: extraCreditsBody(t, input) };
    case "ready":
      return { ...base, title: t.readyTitle(input.name), body: t.readyBody };
    case "manual_steps":
      return { ...base, title: t.manualStepsTitle(input.name), body: t.manualStepsBody };
    default:
      return {
        ...base,
        title: t.blockedTitle(input.name),
        body: input.reason ? blockSummary(input.reason, locale) : t.other,
      };
  }
}

/** What one test push came to; `reason` is the push service's own word (`BadDeviceToken`). */
export interface PushTestResult {
  delivered: boolean;
  status: number | null;
  reason: string | null;
}

/** The push service's reason for a failed send: APNs and Apple's Web Push answer
 *  `{"reason": "…"}`; anything else is cut to a line so a stray HTML error page stays readable. */
function errorReason(err: unknown): string | null {
  const body = (err as { body?: unknown })?.body;
  if (typeof body === "string" && body) {
    try {
      const reason = (JSON.parse(body) as { reason?: unknown }).reason;
      if (typeof reason === "string") return reason;
    } catch {
      /* best-effort: not JSON — fall through to the message */
    }
  }
  const msg = (err as Error)?.message;
  return typeof msg === "string" && msg ? msg.split("\n")[0]!.slice(0, 200) : null;
}

/** Stable, opaque id for a device in the settings list, so the list never echoes endpoints
 *  (a Web Push endpoint is a capability URL). */
export function pushDeviceId(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
}

/** The cooldown key of a notification: the caller's, else per kind and session — and, for a
 *  connected machine's session (#3058), per machine too. */
function cooldownKey(input: NotifyInput & { instanceId: string }, relayed: boolean): string {
  if (input.cooldownKey) return input.cooldownKey;
  return relayed
    ? `${input.kind}:${input.instanceId}:${input.sessionId}`
    : `${input.kind}:${input.sessionId}`;
}

/** Whether a device receives this notification. */
function wantsPush(
  row: StoredPushSub,
  input: NotifyInput & { instanceId: string },
  relayed: boolean,
): boolean {
  // A connected machine's session (#3058): only devices that want relayed notifications and
  // are not registered with that machine themselves — those hear it from the machine.
  if (relayed && (!row.relayRemote || row.coveredInstances.includes(input.instanceId))) {
    return false;
  }
  // Honor the device's category selection: a sub that muted this category
  // never receives the push (filtered server-side so it works app-closed).
  // Exception: "ready" bypasses the category filter unconditionally — it must
  // reach all devices regardless of their agent/reviews/ci selection.
  return input.kind === "ready" || row.cats[KIND_CATEGORY[input.kind]];
}

export class PushService {
  private pub: string;
  /** Last *successful-send* timestamp per cooldown key, for cooldown debouncing. */
  private lastNotified = new Map<string, number>();
  private badgeSource: (() => number) | null = null;
  private badgeRegistration: (() => void) | null = null;

  constructor(
    private store: SessionStore,
    private send: SendFn = defaultSend,
    genKeys: GenKeys = () => webpush.generateVAPIDKeys(),
    private now: () => number = () => Date.now(),
    /** True while a window is actively in use; such pushes are suppressed. */
    private isActive: () => boolean = () => false,
    /** Delivers to native iOS devices (`apns:` endpoints); null leaves them unreachable. */
    private apns:
      (Pick<ApnsSender, "enabled" | "send"> & Partial<Pick<ApnsSender, "sendBadge">>) | null = null,
  ) {
    let pub = config.vapidPublic ?? store.getSetting("vapidPublic");
    let priv = config.vapidPrivate ?? store.getSetting("vapidPrivate");
    if (!pub || !priv) {
      const k = genKeys();
      pub = k.publicKey;
      priv = k.privateKey;
      store.setSetting("vapidPublic", pub);
      store.setSetting("vapidPrivate", priv);
    }
    this.pub = pub;
    const subject = config.vapidSubject;
    if (subject.includes("localhost") || !/^(mailto:|https:\/\/)/.test(subject)) {
      console.warn(
        `[push] VAPID subject ${JSON.stringify(subject)} is invalid — Apple/iOS will ` +
          "reject pushes with HTTP 403 BadJwtToken. Set SHEPHERD_VAPID_SUBJECT to a " +
          "valid https: or mailto: URL (e.g. https://example.com or mailto:you@example.com).",
      );
    }
    try {
      webpush.setVapidDetails(subject, pub, priv);
    } catch (err) {
      console.warn("[push] setVapidDetails failed:", err);
    }
  }

  publicKey(): string {
    return this.pub;
  }

  /** Whether native iOS devices can be reached on this server at all. */
  apnsEnabled(): boolean {
    return this.apns?.enabled ?? false;
  }

  subscribe(sub: PushSubInput, ua: string): void {
    this.store.putPushSub(sub, ua);
    if (parseApnsEndpoint(sub.endpoint)) this.badgeRegistration?.();
  }

  setBadgeSource(source: () => number): void {
    this.badgeSource = source;
  }

  /** Re-registering a phone also repairs a badge changed by another connected server. */
  onBadgeRegistration(handler: (() => void) | null): void {
    this.badgeRegistration = handler;
  }

  /** Badge state bypasses every alert gate and never arms the alert cooldown. */
  async sendBadge(count: number): Promise<void> {
    if (!this.apns?.enabled || !this.apns.sendBadge) return;
    for (const row of this.store.listPushSubs()) {
      const target = parseApnsEndpoint(row.endpoint);
      if (!target) continue;
      await this.sendApns(row, () =>
        this.apns!.sendBadge!(target.environment, target.token, count),
      );
    }
  }

  unsubscribe(endpoint: string): void {
    this.store.deletePushSub(endpoint);
  }

  /** Returns true when at least one device actually received the push. */
  async notify(input: NotifyInput): Promise<boolean> {
    // Suppress while the app is actively in use: the live UI already surfaces
    // every status change, so an OS banner is pure noise. Decided server-side —
    // by simply not sending — because a service worker can't reliably drop a
    // push under userVisibleOnly:true (Android substitutes its own banner). We
    // don't touch the cooldown clock here: nothing was sent.
    if (this.isActive()) return false;
    // A shelved session is fully quiet: no per-session banner of any kind.
    if (input.sessionId && isShelved(this.store.get(input.sessionId))) return false;
    if (config.reducedPushMode && !REDUCED_ALLOWED.has(input.kind)) return false;
    const own = instanceId(this.store);
    const resolved = { ...input, instanceId: input.instanceId ?? own };
    const relayed = resolved.instanceId !== own;
    const cooldownMs = config.pushCooldownMs;
    const key = cooldownKey(resolved, relayed);
    const t = this.now();
    if (this.withinCooldown(key, t, cooldownMs)) return false;
    let sent = false;
    for (const row of this.store.listPushSubs()) {
      if (!wantsPush(row, resolved, relayed)) continue;
      if (await this.deliver(row, resolved)) sent = true;
    }
    if (sent && cooldownMs > 0) this.lastNotified.set(key, t);
    return sent;
  }

  /** True when a prior send under `key` still falls inside the cooldown window.
   *  Suppresses repeats within the window of the last send that actually fired; a
   *  sustained flap stays suppressed until a full quiet window passes. Distinct
   *  kinds (done vs blocked) live under separate keys and never collapse. */
  private withinCooldown(key: string, t: number, cooldownMs: number): boolean {
    if (cooldownMs <= 0) return false;
    const last = this.lastNotified.get(key);
    return last !== undefined && t - last < cooldownMs;
  }

  /** Send one notification; prune dead subs, log diagnostics. Returns true if delivered. */
  private async deliver(row: StoredPushSub, input: NotifyInput): Promise<boolean> {
    const apnsTarget = parseApnsEndpoint(row.endpoint);
    if (apnsTarget) return this.deliverApns(row, apnsTarget, input);
    const sub: PushSubInput = {
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    };
    const data = JSON.stringify(buildPayload(input, row.locale));
    try {
      const code = (await this.send(sub, data))?.statusCode;
      if (code === 404 || code === 410) {
        this.store.deletePushSub(row.endpoint);
        return false;
      }
      return true;
    } catch (err) {
      this.onSendError(row.endpoint, (err as { statusCode?: number })?.statusCode, err);
      return false;
    }
  }

  /** Native iOS delivery. A token APNs calls dead is pruned like a 410 Web Push sub; the
   *  phone registers again on its next launch. */
  private async deliverApns(
    row: StoredPushSub,
    target: NonNullable<ReturnType<typeof parseApnsEndpoint>>,
    input: NotifyInput,
  ): Promise<boolean> {
    if (!this.apns?.enabled) return false;
    const payload = buildPayload(input, row.locale);
    if (this.badgeSource) payload.badge = this.badgeSource();
    return this.sendApns(row, () => this.apns!.send(target.environment, target.token, payload));
  }

  private async sendApns(
    row: StoredPushSub,
    send: () => ReturnType<ApnsSender["send"]>,
  ): Promise<boolean> {
    try {
      const result = await send();
      if (result.status === 200) return true;
      if (isDeadToken(result)) this.store.deletePushSub(row.endpoint);
      else console.warn(`[push] APNs ${result.status} ${result.reason ?? ""} for an iOS device`);
      return false;
    } catch (err) {
      console.warn("[push] APNs send failed:", err);
      return false;
    }
  }

  /** Settings → Notifications "send test message" (#2696): one push to one device, deliberately
   *  past presence, cooldown, reduced mode and categories, reporting what the push service said.
   *  Nothing is pruned — the operator is looking at this device and should see why it failed. */
  async testSend(row: StoredPushSub): Promise<PushTestResult> {
    const t = NOTIFY_TEXT[asLocale(row.locale)];
    const payload: PushPayload = {
      title: t.testTitle,
      body: t.testBody,
      sessionId: "",
      kind: "test",
      tag: "test",
      instanceId: instanceId(this.store),
    };
    const apnsTarget = parseApnsEndpoint(row.endpoint);
    if (apnsTarget) {
      if (!this.apns?.enabled) return { delivered: false, status: null, reason: "not_configured" };
      if (this.badgeSource) payload.badge = this.badgeSource();
      try {
        const r = await this.apns.send(apnsTarget.environment, apnsTarget.token, payload);
        return { delivered: r.status === 200, status: r.status, reason: r.reason ?? null };
      } catch (err) {
        return { delivered: false, status: null, reason: errorReason(err) };
      }
    }
    try {
      const { statusCode } = await this.send(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        JSON.stringify(payload),
      );
      return { delivered: true, status: statusCode ?? null, reason: null };
    } catch (err) {
      const e = err as { statusCode?: number; body?: unknown };
      return { delivered: false, status: e?.statusCode ?? null, reason: errorReason(err) };
    }
  }

  /** Prune gone subs (404/410); surface the 403 BadJwtToken misconfig distinctly. */
  private onSendError(endpoint: string, code: number | undefined, err: unknown): void {
    if (code === 404 || code === 410) {
      this.store.deletePushSub(endpoint);
    } else if (code === 403) {
      console.warn(
        `[push] 403 for ${endpoint} — likely an invalid VAPID subject ` +
          `(Apple BadJwtToken). Check SHEPHERD_VAPID_SUBJECT (currently ` +
          `${JSON.stringify(config.vapidSubject)}); it must be a valid https: ` +
          "or mailto: URL with no localhost.",
      );
    } else {
      console.warn(`[push] send failed for ${endpoint}:`, code ?? err);
    }
  }
}

/** Re-read the store after a quiet window; even delayed status events carry no stale state here. */
export function attachBadgePush(
  events: EventHub,
  store: Pick<SessionStore, "list">,
  push: PushService,
  debounceMs = 1_500,
): () => void {
  const source = () => awaitingOperatorCount(store.list({ activeOnly: true }));
  push.setBadgeSource(source);
  let lastSent: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending = Promise.resolve();
  let disposed = false;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      // Serialize batches so a slow delivery cannot put an older count behind a newer one.
      pending = pending.then(async () => {
        if (disposed) return;
        const count = source();
        if (count === lastSent) return;
        lastSent = count;
        await push.sendBadge(count);
      });
    }, debounceMs);
    timer.unref();
  };
  push.onBadgeRegistration(() => {
    lastSent = null;
    schedule();
  });
  const unsubscribe = events.subscribe((event) => {
    // Create and unarchive both emit session:new; removal emits session:archived.
    if (
      [
        "session:status",
        "session:block",
        "session:archived",
        "session:new",
        "session:shelved",
      ].includes(event)
    ) {
      schedule();
    }
  });
  schedule();
  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
    push.onBadgeRegistration(null);
  };
}

/** Push when the critic posts a verdict (changes-requested or comment) — an attention signal. */
export function attachReviewPush(events: EventHub, store: SessionStore, push: PushService): void {
  events.subscribe((event, data) => {
    if (event !== "session:review") return;
    const { id, review } = data as {
      id: string;
      review: { decision: string; dismissed?: boolean } | null;
    };
    if (review?.decision !== "changes_requested" && review?.decision !== "commented") return;
    // A dismissed verdict is the operator taking over a stalled rework — clearStallState re-emits
    // session:review with the (unchanged) changes_requested decision, which must NOT re-notify.
    if (review.dismissed) return;
    const name = store.get(id)?.name ?? id;
    void push.notify({
      kind: "review",
      sessionId: id,
      tag: `review:${id}`,
      name,
      decision: review.decision,
    });
  });
}

/**
 * Send the "agent finished its turn" push for one session.
 *
 * Two callers reach the same turn end by different routes and MUST produce the same payload —
 * same kind, same tag, same cooldown key — or a recovered push would land as a second, separate
 * notification instead of the one the operator missed:
 *   - {@link attachPush}, on the real `session:status` = `done` edge (the fast path), and
 *   - TurnEndBackstopService, when herdr never reported `done` because the operator had the pane
 *     open as the turn ended (#2267).
 *
 * Returns the notify promise so the backstop can see a rejection; {@link attachPush} voids it.
 */
export function notifySessionDone(
  push: PushService,
  store: Pick<SessionStore, "get">,
  id: string,
  /** True while the session waits for the heavy-check slot: it keeps working, so a "finished"
   *  push would mislead (#3551). */
  isWaitingOnSlot?: (id: string) => boolean,
): Promise<boolean> {
  const s = store.get(id);
  if (isWaitingOnSlot?.(id)) return Promise.resolve(false);
  // The Operator Assistant never pushes: the operator is talking to it in its panel (#1446).
  if (isOperatorAssistant(s)) return Promise.resolve(false);
  return push.notify({ kind: "done", sessionId: id, tag: id, name: s?.name ?? id });
}

/** Push bodies get truncated by the OS anyway; keep the agent's reason to one line's worth. */
export const LOGIN_REASON_PUSH_CHARS = 160;

/** Bridge F3 state events to push notifications. Both events are already edge-triggered. The
 *  Operator Assistant never pushes: the operator is talking to it in its panel (#1446). */
export function attachPush(
  events: EventHub,
  store: SessionStore,
  push: PushService,
  isWaitingOnSlot?: (id: string) => boolean,
): void {
  events.subscribe((event, data) => {
    if (event === "session:status") {
      const { id, status } = data as { id: string; status: string };
      if (status !== "done") return;
      void notifySessionDone(push, store, id, isWaitingOnSlot);
    } else if (event === "session:block") {
      const { id, block } = data as { id: string; block: BlockReason | null };
      if (!block) return;
      const s = store.get(id);
      if (isOperatorAssistant(s)) return;
      const name = s?.name ?? id;
      void push.notify({ kind: "blocked", sessionId: id, tag: id, name, reason: block });
    } else if (event === "session:login-request") {
      const { id, request } = data as {
        id: string;
        request: { id: string; url: string; reason: string } | null;
      };
      if (!request) return;
      void push.notify({
        kind: "login_request",
        sessionId: id,
        tag: id,
        name: store.get(id)?.name ?? id,
        loginHost: URL.canParse(request.url) ? new URL(request.url).host : "",
        loginReason: request.reason.slice(0, LOGIN_REASON_PUSH_CHARS),
        // Per request: a fresh ask is never swallowed by the previous one's cooldown.
        cooldownKey: `login_request:${request.id}`,
      });
    }
  });
}

/** Bridge automerge:status attention states to push notifications. */
export function attachMergePush(events: EventHub, push: PushService): void {
  events.subscribe((event, data) => {
    if (event !== "automerge:status") return;
    const { repoPath, state, detail, sessionId } = data as {
      repoPath: string;
      enabled: boolean;
      state: string | null;
      detail: string | null;
      sessionId: string | null;
    };
    // A green, up-to-date, otherwise-ready PR held ONLY on un-acked manual operator steps (#1060):
    // the "don't let auto-merge eat this" nudge. computeMerge emits this state only for a PR that
    // is ready except for the gate, so it never fires for a red/draft PR. Per-session tag +
    // cooldown key; the cooldown stamp is set inside notify() only on a successful send (house rule
    // — optimistic stamping drops the signal).
    if (state === "manual_steps") {
      const desig = detail ?? repoPath;
      const target = sessionId ?? repoPath;
      void push
        .notify({
          kind: "manual_steps",
          sessionId: target,
          tag: `manual_steps:${target}`,
          name: desig,
          cooldownKey: `manual_steps:${target}`,
        })
        .catch((err) => console.warn("[push] manual_steps notify failed:", err));
      return;
    }
    if (state !== "merge_error" && state !== "rebase_cap") return;
    const desig = detail ?? repoPath;
    // Deep-link to the affected session when known; fall back to repoPath.
    const target = sessionId ?? repoPath;
    // Key the tag AND cooldown by the affected session (not the repo): two sessions in the
    // same repo hitting the same attention state must each surface (and not replace each
    // other on the device), rather than the second being collapsed/suppressed.
    void push
      .notify({
        kind: "merge_attention",
        sessionId: target,
        tag: `merge_attention:${target}`,
        name: desig,
        mergeState: state,
        desig,
        cooldownKey: `${state}:${target}`,
      })
      .catch((err) => console.warn("[push] merge_attention notify failed:", err));
  });
}

/** #3832: push when a session's hold turns into `automerge-held` — the merge train holds its
 *  full-auto PR on a code only the operator clears. HoldReasonService emits `session:hold` only on
 *  a change, so a standing hold pushes once; the per-session-and-code cooldown absorbs a session
 *  flapping between running and idle. */
export function attachAutoMergeHoldPush(
  events: EventHub,
  store: SessionStore,
  push: PushService,
): void {
  events.subscribe((event, data) => {
    if (event !== "session:hold") return;
    const { id, hold } = data as { id: string; hold: HoldReason | null };
    if (hold?.code !== "automerge-held") return;
    const key = `automerge_held:${id}:${hold.params?.waitCode ?? ""}`;
    void push
      .notify({
        kind: "automerge_held",
        sessionId: id,
        tag: key,
        name: store.get(id)?.name ?? id,
        hold,
        cooldownKey: key,
      })
      .catch((err) => console.warn("[push] automerge_held notify failed:", err));
  });
}

/** Warn when a usage window (5-hour or weekly) crosses this percentage. */
export const USAGE_WARN_PCT = 80;

type UsageWindow = { pct: number; resetAt: number } | null | undefined;

/** Per-window warning identity; the 5h marker key predates the weekly warning and stays as is. */
const USAGE_WARN_WINDOWS = [
  { field: "session5h", window: "5h", warnedKey: "usageWarnedResetAt5h", tag: "usage-5h" },
  { field: "week", window: "week", warnedKey: "usageWarnedResetAtWk", tag: "usage-wk" },
] as const;

/** Push once per window (5-hour and weekly, independently) when usage crosses the threshold. */
export function attachUsagePush(
  events: EventHub,
  store: SessionStore,
  push: PushService,
  now: () => number = () => Date.now(),
): void {
  for (const spec of USAGE_WARN_WINDOWS) {
    // The warned marker is read sync but persisted in notify's .then, so an emit
    // landing while a notify is still in flight would re-read the stale marker and
    // could double-warn the same window. Emits are ~30s apart, far wider than push
    // delivery — but don't rely on that spacing: skip while one is pending.
    let inFlight = false;
    events.subscribe((event, data) => {
      if (event !== "usage:limits") return;
      const w = (data as Record<string, UsageWindow>)[spec.field];
      if (!w || w.pct < USAGE_WARN_PCT) return;
      // One warning per window: the stored resetAt marks the window already warned.
      // Persisted (not in-memory) so the post-merge redeploys don't re-announce it.
      const warned = Number(store.getSetting(spec.warnedKey) ?? 0);
      if (inFlight || now() < warned) return;
      inFlight = true;
      void push
        .notify({
          kind: "usage_limit",
          sessionId: "",
          tag: spec.tag,
          name: spec.window,
          window: spec.window,
          pct: w.pct,
          resetAt: w.resetAt,
          cooldownKey: `usage_limit:${spec.window}`,
        })
        .then((sent) => {
          // Only mark the window once a device heard it: a push suppressed while
          // the app is active retries next tick and fires when the user steps away.
          if (sent) store.setSetting(spec.warnedKey, String(w.resetAt));
        })
        .catch((err) => console.warn("[push] usage_limit notify failed:", err))
        .finally(() => {
          inFlight = false;
        });
    });
  }
}

/** Setting key holding the year-month bucket of the credit window already warned about. */
const CREDITS_WARNED_KEY = "usage_credits_warned";

/** A snapshot of the paid extra-credit (pay-as-you-go overage) window, off usage:limits. */
interface CreditWindowLike {
  spent: number;
  cap: number;
  currency: string;
  resetAt: number | null;
  stale: boolean;
}

/** Year-month bucket ("YYYY-MM") identifying the credit window via its upcoming reset month. */
function creditBucket(resetAt: number | null, now: number): string {
  const d = new Date(resetAt ?? now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Push once per monthly credit window the first time paid extra-credit spend exceeds 0. */
export function attachCreditsPush(
  events: EventHub,
  store: SessionStore,
  push: PushService,
  now: () => number = () => Date.now(),
): void {
  // Same in-flight discipline as attachUsagePush: the warned bucket is read sync
  // but persisted in notify's .then, so an emit landing mid-delivery would re-read
  // the stale marker and could double-warn the same window. Skip while one pends.
  let inFlight = false;
  events.subscribe((event, data) => {
    if (event !== "usage:limits") return;
    const { credits } = data as { credits: CreditWindowLike | null };
    // Gate on freshness (a stale snapshot is data the app disregards) and key off
    // spent: pct rounds to 0 while real money is being spent.
    if (!credits || credits.stale || credits.spent <= 0) return;
    // One warning per monthly window, keyed by the bucket (stable per window,
    // survives redeploys) — NOT the raw resetAt epoch, which could shift/mis-roll.
    const bucket = creditBucket(credits.resetAt, now());
    const warned = store.getSetting(CREDITS_WARNED_KEY);
    if (inFlight || warned === bucket) return;
    inFlight = true;
    void push
      .notify({
        kind: "extra_credits",
        sessionId: "",
        tag: "usage-credits",
        name: "credits",
        creditSpent: credits.spent,
        creditCap: credits.cap,
        currency: credits.currency,
        cooldownKey: "usage_limit:credits",
      })
      .then((sent) => {
        // Only mark the window once a device heard it: a push suppressed while
        // the app is active retries next tick and fires when the user steps away.
        if (sent) store.setSetting(CREDITS_WARNED_KEY, bucket);
      })
      .catch((err) => console.warn("[push] extra_credits notify failed:", err))
      .finally(() => {
        inFlight = false;
      });
  });
}

/** Bridge session:git changes to push: every CI transition + each newer human review. */
export function attachGitPush(events: EventHub, store: SessionStore, push: PushService): void {
  const primed = new Set<string>();
  const lastChecks = new Map<string, ChecksState>();
  const lastReviewTs = new Map<string, number>();
  events.subscribe((event, data) => {
    if (event === "session:archived") {
      const { id } = data as { id: string };
      primed.delete(id);
      lastChecks.delete(id);
      lastReviewTs.delete(id);
      return;
    }
    if (event !== "session:git") return;
    const { id, git } = data as { id: string; git: GitState };

    // First sighting of a session (process start, or a PR first appearing): seed
    // the dedup state from what's already true and DON'T notify. Otherwise a
    // restart — the in-memory maps start empty, and a redeploy happens after
    // every merge — would re-announce CI/review status that settled long ago as
    // if it were a fresh transition. Only state present *now* is primed: a review
    // that lands later still notifies (its ts beats the unset -Infinity sentinel).
    if (!primed.has(id)) {
      primed.add(id);
      lastChecks.set(id, git.checks);
      if (git.latestReview) lastReviewTs.set(id, git.latestReview.submittedAt);
      return;
    }

    const name = store.get(id)?.name ?? id;

    // CI: notify on any transition into a meaningful state (skip "none").
    if (git.checks !== lastChecks.get(id)) {
      lastChecks.set(id, git.checks);
      if (git.checks !== "none") {
        void push.notify({
          kind: "ci",
          sessionId: id,
          tag: `ci:${id}`,
          name,
          ciState: git.checks,
          cooldownKey: `ci:${id}:${git.checks}`,
        });
      }
    }

    // Human review: notify when a strictly newer review lands.
    const r = git.latestReview;
    if (r && r.submittedAt > (lastReviewTs.get(id) ?? -Infinity)) {
      lastReviewTs.set(id, r.submittedAt);
      void push.notify({
        kind: "review-human",
        sessionId: id,
        tag: `review-human:${id}`,
        name,
        reviewState: r.state,
        cooldownKey: `review-human:${id}:${r.submittedAt}`,
      });
    }
  });
}
