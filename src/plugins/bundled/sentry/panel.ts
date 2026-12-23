// Settings page of the Sentry plugin (#2464): switch and poll status in the header, repo mappings
// (confirmed + suggested + manual add), the triage rejected list, and the connection settings.
// EN + DE copy; the UI picks the language.

import type { PluginRepo, PluginUIHeader, PluginUINode, PluginUIView } from "../../types";
import { form, pollHeader, section, type Locale } from "../shared";
import { DAILY_CAP } from "./rules";
import type { Mapping, PollStatus, Settings, Suggestion } from "./state";
import { rejectedPanelNode, type TriageRecord } from "./triage";

/** Row caps keep the view under the host's node budget (256). */
const MAX_MAPPING_ROWS = 20;
const MAX_SUGGESTION_ROWS = 10;
/** Host cap on any props array is 500. */
const MAX_REPO_OPTIONS = 400;

export const STRINGS = {
  en: {
    title: "Sentry",
    rejectedTab: "Rejected",
    statusOff: "Off. Nothing is checked until you switch it on.",
    statusWaiting: "On. The first check hasn’t finished yet.",
    repos: "Repositories",
    settings: "Settings",
    needsSetup: "Add your organization and token under Settings first.",
    intro:
      "Files a GitHub issue (label “sentry”) for new, escalating or regressed high-priority errors in mapped repos, after a read-only agent checks them. Turn Seer off for these projects in Sentry.",
    host: "Sentry host",
    org: "Organization slug",
    token: "Internal-integration token",
    tokenSet: "Saved — leave empty to keep",
    tokenUnset: "Scopes: org:read project:read event:read event:write",
    pollMinutes: "Poll every (minutes)",
    minTimesSeen: "Minimum events (times_seen >)",
    save: "Save settings",
    lastPoll: "Last check",
    backoff: "Rate-limited by Sentry until",
    pollNow: "Check now",
    noMappings: "No repo is mapped to a Sentry project yet.",
    project: "Project",
    filedToday: "Filed today",
    autoDrain: "Auto-drain",
    on: "on",
    off: "off",
    enableAutoDrain: "Auto-drain Sentry issues",
    disableAutoDrain: "Stop auto-draining",
    remove: "Remove",
    confirmRemove: "Remove this mapping? Already filed issues stay.",
    suggestions: "Suggested mappings",
    noSuggestions: "No suggestions. Run detection or add a mapping manually.",
    detect: "Detect mappings",
    confirm: "Confirm",
    orgMismatch: "Configured for a different organization",
    add: "Add mapping manually",
    repo: "Repository",
    addButton: "Add mapping",
    // route responses
    saved: "Saved.",
    invalidHost: "Host must be an https URL.",
    invalidOrg: "Organization must be a Sentry slug.",
    invalidProject: "Project must be a Sentry slug.",
    invalidRepo: "Unknown or local-only repository.",
    pickRepo: "Pick a repository.",
    unknownMapping: "No such mapping.",
    detected: "Detection finished.",
    pollStarted: "Check started.",
  },
  de: {
    title: "Sentry",
    rejectedTab: "Abgelehnt",
    statusOff: "Aus. Es wird nichts geprüft, bis du es einschaltest.",
    statusWaiting: "An. Die erste Prüfung ist noch nicht abgeschlossen.",
    repos: "Repositories",
    settings: "Einstellungen",
    needsSetup: "Trage zuerst unter Einstellungen deine Organisation und dein Token ein.",
    intro:
      "Legt ein GitHub-Issue an (Label „sentry“) für neue, eskalierende oder wiederaufgetretene Fehler hoher Priorität in zugeordneten Repos, nachdem ein Agent mit reinem Lesezugriff sie geprüft hat. Schalte Seer für diese Projekte in Sentry ab.",
    host: "Sentry-Host",
    org: "Organisations-Slug",
    token: "Token der internen Integration",
    tokenSet: "Gespeichert — leer lassen zum Beibehalten",
    tokenUnset: "Scopes: org:read project:read event:read event:write",
    pollMinutes: "Abfrage alle (Minuten)",
    minTimesSeen: "Mindestanzahl Ereignisse (times_seen >)",
    save: "Einstellungen speichern",
    lastPoll: "Letzte Prüfung",
    backoff: "Von Sentry begrenzt bis",
    pollNow: "Jetzt prüfen",
    noMappings: "Noch kein Repo ist einem Sentry-Projekt zugeordnet.",
    project: "Projekt",
    filedToday: "Heute angelegt",
    autoDrain: "Auto-Drain",
    on: "an",
    off: "aus",
    enableAutoDrain: "Sentry-Issues automatisch abarbeiten",
    disableAutoDrain: "Automatisches Abarbeiten beenden",
    remove: "Entfernen",
    confirmRemove: "Diese Zuordnung entfernen? Bereits angelegte Issues bleiben bestehen.",
    suggestions: "Vorgeschlagene Zuordnungen",
    noSuggestions: "Keine Vorschläge. Erkennung starten oder Zuordnung manuell hinzufügen.",
    detect: "Zuordnungen erkennen",
    confirm: "Bestätigen",
    orgMismatch: "Für eine andere Organisation konfiguriert",
    add: "Zuordnung manuell hinzufügen",
    repo: "Repository",
    addButton: "Zuordnung hinzufügen",
    saved: "Gespeichert.",
    invalidHost: "Host muss eine https-URL sein.",
    invalidOrg: "Organisation muss ein Sentry-Slug sein.",
    invalidProject: "Projekt muss ein Sentry-Slug sein.",
    invalidRepo: "Unbekanntes oder rein lokales Repository.",
    pickRepo: "Wähle ein Repository aus.",
    unknownMapping: "Keine solche Zuordnung.",
    detected: "Erkennung abgeschlossen.",
    pollStarted: "Prüfung gestartet.",
  },
} as const satisfies Record<Locale, Record<string, string>>;

export type Strings = (typeof STRINGS)[Locale];

export interface PanelInput {
  settings: Settings;
  hasToken: boolean;
  status: PollStatus;
  mappings: Record<string, Mapping>;
  suggestions: Suggestion[];
  /** Forge-backed repos under the repo root. */
  repos: PluginRepo[];
  filedToday: (repo: string) => number;
  rejected: TriageRecord[];
}

const text = (value: string, extra: Record<string, unknown> = {}): PluginUINode => ({
  type: "text",
  props: { value, ...extra },
});
const heading = (value: string) => text(value, { weight: "bold" });
const button = (
  label: string,
  path: string,
  extra: Record<string, unknown> = {},
): PluginUINode => ({
  type: "action-button",
  props: { label, route: { method: "POST", path }, ...extra },
});
const row = (children: PluginUINode[]): PluginUINode => ({
  type: "stack",
  props: { direction: "horizontal" },
  children,
});

function settingsForm(p: PanelInput, t: Strings): PluginUINode[] {
  const s = p.settings;
  return [
    { type: "text-input", props: { name: "host", label: t.host, value: s.host } },
    { type: "text-input", props: { name: "org", label: t.org, value: s.org } },
    {
      type: "text-input",
      props: {
        name: "token",
        label: t.token,
        secret: true,
        placeholder: p.hasToken ? t.tokenSet : t.tokenUnset,
      },
    },
    { type: "number", props: { name: "pollMinutes", label: t.pollMinutes, value: s.pollMinutes } },
    {
      type: "number",
      props: { name: "minTimesSeen", label: t.minTimesSeen, value: s.minTimesSeen },
    },
    button(t.save, "settings", { submit: true }),
  ];
}

/** A poll that stopped at the missing setup checked nothing. Once the setup is there (else
 *  `statusOverride` speaks), the first check is still to come. */
function pollState(p: PanelInput): PollStatus {
  return p.status.lastError === "not-configured" ? { ...p.status, lastPollAt: 0 } : p.status;
}

/** Setup gaps and rate limits outrank the last poll, which would only name a code for them. */
function statusOverride(p: PanelInput, t: Strings): PluginUIHeader["status"] {
  if (!p.settings.org || !p.hasToken) return { text: t.needsSetup, tone: "warn" };
  if (p.settings.enabled && p.status.backoffUntil > Date.now())
    return { text: t.backoff, tone: "warn", at: p.status.backoffUntil };
  return undefined;
}

/** Picker/heading label: forge `owner/repo`, else the directory name. */
function repoLabel(r: PluginRepo): string {
  return r.slug ?? r.name;
}

function repoName(p: PanelInput, path: string): string {
  const r = p.repos.find((x) => x.path === path);
  return r ? repoLabel(r) : path;
}

function mappingRows(p: PanelInput, t: Strings): PluginUINode[] {
  const entries = Object.entries(p.mappings).sort(([a], [b]) => a.localeCompare(b));
  const out: PluginUINode[] = [];
  if (entries.length === 0) out.push(text(t.noMappings, { tone: "muted" }));
  for (const [repo, m] of entries.slice(0, MAX_MAPPING_ROWS)) {
    out.push(
      row([
        {
          type: "key-value",
          props: {
            pairs: [
              { key: repoName(p, repo), value: `${t.project}: ${m.project} (${m.source})` },
              { key: t.filedToday, value: `${p.filedToday(repo)}/${DAILY_CAP}` },
              { key: t.autoDrain, value: m.autoDrain ? t.on : t.off },
            ],
          },
        },
        button(m.autoDrain ? t.disableAutoDrain : t.enableAutoDrain, "mapping/auto-drain", {
          body: { repo, autoDrain: !m.autoDrain },
        }),
        button(t.remove, "mapping/remove", { body: { repo }, confirm: t.confirmRemove }),
      ]),
    );
  }
  return out;
}

function suggestionRows(p: PanelInput, t: Strings): PluginUINode[] {
  const out: PluginUINode[] = [heading(t.suggestions), button(t.detect, "detect")];
  if (p.suggestions.length === 0) out.push(text(t.noSuggestions, { tone: "muted" }));
  for (const sg of p.suggestions.slice(0, MAX_SUGGESTION_ROWS)) {
    const mismatch = sg.org !== null && p.settings.org !== "" && sg.org !== p.settings.org;
    const pairs = [
      { key: repoName(p, sg.repo), value: `${t.project}: ${sg.project} (${sg.source})` },
    ];
    if (mismatch) pairs.push({ key: t.orgMismatch, value: sg.org ?? "" });
    out.push(
      row([
        { type: "key-value", props: { pairs } },
        button(t.confirm, "mapping/confirm", { body: { repo: sg.repo, project: sg.project } }),
      ]),
    );
  }
  return out;
}

function addRow(p: PanelInput, t: Strings): PluginUINode[] {
  const unmapped = p.repos
    .filter((r) => !p.mappings[r.path])
    .sort((a, b) =>
      repoLabel(a).localeCompare(repoLabel(b), "en", { sensitivity: "base", numeric: true }),
    );
  if (unmapped.length === 0) return [];
  return [
    heading(t.add),
    {
      type: "select",
      props: {
        name: "mapRepo",
        label: t.repo,
        searchable: true,
        mono: true,
        options: unmapped
          .slice(0, MAX_REPO_OPTIONS)
          .map((r) => ({ value: r.path, label: repoLabel(r) })),
      },
    },
    { type: "text-input", props: { name: "mapProject", label: t.project } },
    button(t.addButton, "mapping/add", { submit: true }),
  ];
}

export function buildView(p: PanelInput, locale: Locale = "en"): PluginUIView {
  const t = STRINGS[locale];
  return {
    schemaVersion: 1,
    slot: "settings-panel",
    title: t.title,
    header: pollHeader(p.settings.enabled, pollState(p), t, statusOverride(p, t)),
    root: {
      type: "stack",
      children: [
        section("repos", t.repos, [
          { type: "stack", children: mappingRows(p, t) },
          { type: "stack", children: suggestionRows(p, t) },
          form(addRow(p, t)),
        ]),
        section(
          "rejected",
          t.rejectedTab,
          [rejectedPanelNode(p.rejected, locale)],
          p.rejected.length,
        ),
        section("settings", t.settings, [form(settingsForm(p, t))]),
      ],
    },
  };
}
