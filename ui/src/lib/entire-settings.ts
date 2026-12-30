// The logic behind Settings → Workspace → Entire (#4763), apart from its components.
import { m } from "#lib/paraglide/messages.js";
import type { EntireError, EntireRepo } from "#lib/types.js";

/** What `entire service-account secret create` uses without `--expires-in-days`. */
export const ENTIRE_DEFAULT_DAYS = 90;
export const ENTIRE_MAX_DAYS = 365;

export function entireErrorText(e: EntireError): string {
  switch (e.error) {
    case "host_invalid":
      return m.settings_entire_err_host();
    case "secret_invalid":
      return m.settings_entire_err_secret();
    case "validity_invalid":
      return m.settings_entire_err_validity();
    case "login_refused":
      return e.reason
        ? m.settings_entire_err_refused({ reason: e.reason })
        : m.settings_entire_err_refused_plain();
    case "unreachable":
      return m.settings_entire_err_unreachable();
    case "repos_failed":
      return m.settings_entire_err_repos();
    case "forges_unreadable":
      return m.settings_entire_err_forges();
    case "write_failed":
      return m.settings_entire_err_write();
    case "git_config_failed":
      return m.settings_entire_err_git();
    case "not_found":
      return m.settings_entire_err_not_found();
  }
}

/** When a secret created at `createdAt` ends, or null when `days` can't be its lifetime. */
export function entireExpiry(createdAt: number, days: number | null, now = Date.now()) {
  if (days === null || !Number.isInteger(days) || days < 1 || days > ENTIRE_MAX_DAYS) return null;
  const at = createdAt + days * 86_400_000;
  return at > now ? at : null;
}

/** What the repo list says about the entered host: nothing reachable, all repos on other hosts,
 *  some on it that agents can't push to, or fine. */
export type RepoFindings =
  | { kind: "none" }
  | { kind: "elsewhere"; hosts: string[] }
  | { kind: "readonly"; slugs: string[] }
  | { kind: "ok" };

export function repoFindings(repos: EntireRepo[], host: string): RepoFindings {
  if (repos.length === 0) return { kind: "none" };
  const here = repos.filter((r) => r.host === host.trim().toLowerCase());
  if (here.length === 0)
    return { kind: "elsewhere", hosts: [...new Set(repos.flatMap((r) => r.host ?? []))] };
  const slugs = here.filter((r) => r.permission === "read").map((r) => r.slug);
  return slugs.length > 0 ? { kind: "readonly", slugs } : { kind: "ok" };
}

/** `name` when it is safe to paste into a shell command, else the placeholder. */
const word = (name: string, placeholder: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name.trim()) ? name.trim() : placeholder;

export function setupCommands(project: string, repo: string): string[] {
  const p = `et/${word(project, "PROJECT")}`;
  return [
    `entire service-account create ${p} shepherd`,
    `entire service-account grant ${p}/shepherd --repo ${word(repo, "REPO")} --role writer`,
    `entire service-account secret create ${p}/shepherd --expires-in-days ${ENTIRE_DEFAULT_DAYS}`,
  ];
}

export function renewCommands(accountId: string): string[] {
  const account = `svc_${accountId}`;
  return [
    `entire service-account secret create ${account} --expires-in-days ${ENTIRE_DEFAULT_DAYS}`,
    `entire service-account secret list ${account}`,
    `entire service-account secret delete ${account} SECRET_ID`,
  ];
}
