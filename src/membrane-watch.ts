/**
 * Keeps running membranes in step with the git store layout (sandbox.ts) on a timer.
 *
 * - A worktree whose membrane lost a mount it needs, or whose git admin files changed, is stopped,
 *   brought back in order (worktree-admin.ts) and resumed.
 * - A membrane from an earlier Shepherd version is replaced once its agent rests.
 * - After the last membrane of a worktree has ended, its admin files are checked once.
 */
import { existsSync } from "node:fs";
import { classifyMembrane, findMembranes, type Membrane } from "./membrane-scan";
import type { AdminRecord, WorktreeAdmin } from "./worktree-admin";

export const MEMBRANE_WATCH_INTERVAL_MS = 10_000;
/** How long after opening a record its membrane may still be on its way up. */
const START_GRACE_MS = 60_000;
/** Refused replacements of an outdated membrane before the operator has to act. */
const MAX_REFUSALS = 3;

export interface WatchedSession {
  id: string;
  repoPath: string;
  worktreePath: string;
  isolated: boolean;
  /** The agent runs in a membrane. */
  sandboxed: boolean;
  /** The agent is in the middle of a turn. */
  working: boolean;
  /** Neither a turn nor a background command is running. */
  resting: boolean;
}

export interface MembraneWatchDeps {
  admin: WorktreeAdmin;
  sessions: () => WatchedSession[];
  /** Restart a stopped session; `continueTurn` when it was interrupted mid-turn. */
  resume: (id: string, continueTurn: boolean) => Promise<boolean>;
  /** Replace a resting session's agent; false = refused. */
  replace: (id: string) => Promise<boolean>;
  paused?: () => boolean;
  find?: typeof findMembranes;
  exists?: (path: string) => boolean;
  now?: () => number;
}

interface Watched {
  repoPath: string;
  worktreePath: string;
  isolated: boolean;
  session: WatchedSession | null;
}

/** What a worktree needs. `stop` ends the listed membranes first. */
type Action = "none" | "stop" | "clean" | "replace" | "forget";

export class MembraneWatch {
  private running = false;
  /** Sessions stopped here whose files are not in order yet: resumed once they are. */
  private readonly stopped = new Map<string, WatchedSession>();
  private readonly refusals = new Map<string, number>();
  private readonly failures = new Map<string, string>();
  private readonly deps: MembraneWatchDeps;

  constructor(deps: MembraneWatchDeps) {
    this.deps = deps;
  }

  async tick(): Promise<void> {
    if (this.running || !this.deps.admin.enabled || this.deps.paused?.()) return;
    this.running = true;
    try {
      const watched = await this.watched();
      const found = await this.find(new Set(watched.keys()));
      for (const w of watched.values()) {
        // A start or another check holds the worktree: look again next time.
        if (this.deps.admin.busy(w.worktreePath)) continue;
        try {
          await this.check(w, found.get(w.worktreePath) ?? []);
          this.failures.delete(w.worktreePath);
        } catch (err) {
          this.reportFailure(w.worktreePath, err);
        }
      }
    } catch (err) {
      console.error("[membrane-watch] check failed, will retry:", err);
    } finally {
      this.running = false;
    }
  }

  /** Every run retries; the same failure is logged once. */
  private reportFailure(worktreePath: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (this.failures.get(worktreePath) === message) return;
    this.failures.set(worktreePath, message);
    console.error(`[membrane-watch] ${worktreePath}: check failed, will retry: ${message}`);
  }

  private find(worktrees: ReadonlySet<string>) {
    return (this.deps.find ?? findMembranes)(worktrees);
  }

  /** Every live session's worktree, plus those only a record knows (helper agents). */
  private async watched(): Promise<Map<string, Watched>> {
    const out = new Map<string, Watched>();
    for (const r of await this.deps.admin.records())
      out.set(r.worktreePath, { ...r, isolated: true, session: null });
    for (const s of this.deps.sessions()) {
      // Several non-isolated sessions can share one checkout; the sandboxed one is of interest.
      if (out.get(s.worktreePath)?.session?.sandboxed) continue;
      out.set(s.worktreePath, { ...s, session: s });
    }
    return out;
  }

  /** Decide from the shared scan; act only on what a fresh look under the lock confirms. */
  private async check(w: Watched, membranes: Membrane[]): Promise<void> {
    const { admin } = this.deps;
    if ((await this.decide(w, membranes)) === "none") return;
    let after: (() => Promise<void>) | undefined;
    await admin.locked(w.worktreePath, async () => {
      const now = await admin.membranes(w.worktreePath);
      const action = await this.decide(w, now);
      after = await this.act(w, now, action);
    });
    await after?.(); // outside the lock: a resume takes it itself
  }

  private async decide(w: Watched, membranes: Membrane[]): Promise<Action> {
    const { admin } = this.deps;
    const rec = w.isolated ? await admin.record(w.worktreePath) : null;
    if (w.isolated && membranes.length === 0) return this.decideEnded(w, rec);
    const states = membranes.map((m) =>
      classifyMembrane(m.mounts, { ...w, adminDir: rec?.adminDir ?? null }),
    );
    if (states.includes("lost")) return "stop";
    if (rec && (await admin.inspect(rec)).length > 0) return "stop";
    return states.includes("outdated") ? "replace" : "none";
  }

  private decideEnded(w: Watched, rec: AdminRecord | null): Action {
    const exists = this.deps.exists ?? existsSync;
    // A removal can stop halfway, so either one gone means there is nothing left to check.
    if (rec && !(exists(w.worktreePath) && exists(rec.adminDir))) return "forget";
    if (!exists(w.worktreePath)) return "none";
    if (rec === null) return w.session?.sandboxed ? "clean" : "none";
    if (rec.state === "clean") return "none";
    const starting = (this.deps.now ?? Date.now)() - rec.openedAt < START_GRACE_MS;
    return starting ? "none" : "clean";
  }

  /** Runs under the worktree's lock; returns what to do once it is released. */
  private async act(
    w: Watched,
    membranes: Membrane[],
    action: Action,
  ): Promise<(() => Promise<void>) | undefined> {
    const { admin } = this.deps;
    switch (action) {
      case "none":
        return;
      case "forget":
        this.stopped.delete(w.worktreePath);
        await admin.forget(w.worktreePath);
        return;
      case "clean":
        return this.cleanAndResume(w);
      case "stop":
        return this.stop(w, membranes);
      case "replace":
        return this.replaceOutdated(w, membranes);
    }
  }

  private async clean(w: Watched): Promise<boolean> {
    const problems = await this.deps.admin.clean(
      await this.deps.admin.current(w.repoPath, w.worktreePath),
    );
    return problems.length === 0;
  }

  private async stop(w: Watched, membranes: Membrane[]) {
    console.warn(`[membrane-watch] ${w.worktreePath}: sandbox out of step, stopping it`);
    if (w.session && membranes.some((m) => m.kind === "agent"))
      this.stopped.set(w.worktreePath, w.session);
    await this.deps.admin.stop(membranes);
    return this.cleanAndResume(w);
  }

  /** Check the files; a session stopped here goes on only when nothing had to be replaced. When the
   *  check itself fails, the next run repeats it. */
  private async cleanAndResume(w: Watched): Promise<(() => Promise<void>) | undefined> {
    // A non-isolated session has no record to compare the repo's own `.git` with.
    const unchanged = w.isolated && (await this.clean(w));
    const session = this.stopped.get(w.worktreePath);
    this.stopped.delete(w.worktreePath);
    if (!session) return;
    if (!unchanged) {
      console.error(
        `[membrane-watch] session ${session.id} stays stopped: ` +
          (w.isolated
            ? "its git admin files had changed. Look at the restored files named above, then resume it."
            : `look at ${w.worktreePath}/.git (config, hooks), then resume it.`),
      );
      return;
    }
    return async () => {
      if (!(await this.deps.resume(session.id, session.working)))
        console.error(`[membrane-watch] session ${session.id} was stopped but could not resume`);
    };
  }

  private async replaceOutdated(w: Watched, membranes: Membrane[]) {
    const previews = membranes.filter((m) => m.kind === "preview");
    const outdated = previews.filter(
      (m) => classifyMembrane(m.mounts, { ...w, adminDir: null }) === "outdated",
    );
    if (outdated.length > 0) await this.deps.admin.stop(outdated);
    const { session } = w;
    // A helper agent without a session is short-lived: it finishes in the old layout.
    if (!session?.resting || previews.length === membranes.length) return;
    const refused = this.refusals.get(session.id) ?? 0;
    if (refused >= MAX_REFUSALS) return;
    return async () => {
      const replaced = await this.deps.replace(session.id).catch((err: unknown) => {
        console.warn(`[membrane-watch] session ${session.id}: restart failed:`, err);
        return false;
      });
      if (replaced) {
        this.refusals.delete(session.id);
        return;
      }
      this.refusals.set(session.id, refused + 1);
      if (refused + 1 === MAX_REFUSALS)
        console.error(
          `[membrane-watch] session ${session.id} still runs in an earlier sandbox layout and ` +
            "could not be restarted; resume it by hand",
        );
    };
  }
}
